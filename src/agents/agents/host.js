// One live AHP connection per host, held in RAM only.
//
// Deliberate properties:
//   * nothing on disk, nothing cached between tool calls that a reconnect could
//     not rebuild — the connection is a projection of host state, not a store;
//   * no background timers and no reconnect loop: a tool call establishes the
//     connection, a dropped socket is resumed on the next call;
//   * `reconnect` is used for OUR connection resumption only (clientId +
//     lastSeenServerSeq). The tool-level cursor is the local event ring, because
//     AHP replay is per-connection and cannot serve a caller-chosen position.
//
// Control (Phase 2) is one narrow channel: `dispatchAction` carrying a pending
// message or a turn cancel. Everything an effect needs — is the session ready,
// is this chat one of its chats, is it full-interactivity, is a turn actually
// active — is read from host state immediately before the dispatch, because a
// cached decision is a decision about the past. A dispatched action is never
// retried: AHP has no server-side dedupe, so a retry can deliver the same
// instruction twice.

import crypto from 'node:crypto';
import { openSocket } from './ws.js';
import { RpcClient, CONTROL_ACTIONS, CONTROL_REFUSAL, assertDispatchable } from './rpc.js';
import { resolveToken } from './registry.js';
import { redact, assertNoSecret } from './redact.js';
import { projectSessionState, projectChatState, mergePending, findToolCall, findTurn, projectTask, nativePath, projectWatchCompact, pendingFromChat } from './project.js';
import { normalizeFeedEntry, scopeFeedEvents, projectFeedState } from './feed.js';

const ROOT = 'ahp-root://';
const SESSION_PREFIX = 'ahp-session:/';
const CHAT_PREFIX = 'ahp-chat:/';

// A cursor names the channel pair it was produced for, so a cursor from one
// chat cannot silently drain a sibling chat. Session and chat URIs never
// contain '|', so it is a safe separator inside the single URI-ish token.
const ROOT_SCOPE = 'root';
const NO_CHAT = '-';
const CURSOR = /^v3:(root|[^|]+\|[^|]+):(\d+)$/;

export const DEFAULTS = Object.freeze({
  connectTimeoutMs: 2000,
  requestTimeoutMs: 5000,
  eventRingCapacity: 500,
  maxWatchedSessions: 8,
  maxWatchedChats: 8,
  catalogueScanCap: 500,
  maxCataloguePages: 20,
  dispatchEchoTimeoutMs: 2000,
  maxSendTextBytes: 32768,
  approveVerifyReads: 2,
  approveVerifyDelayMs: 150,
  // A cold provider SDK download makes creation far slower than any read, so it
  // gets its own budget instead of the generic request timeout.
  createTimeoutMs: 120000,
  createReadyTimeoutMs: 15000,
  createReadyPollMs: 250,
  // Privileged opt-in for the normalized feed's diagnostic text (#104). Off by
  // default: raw reasoning, output and tool payloads never leave the host.
  allowDiagnostics: false,
  protocolVersions: ['1.2.0', '1.1.0', '1.0.0'],
});

function chatScope(session, chat) {
  return `${session}|${chat || NO_CHAT}`;
}

function describeScope(scope) {
  if (scope === ROOT_SCOPE) return 'a host watch';
  const separator = scope.indexOf('|');
  const session = scope.slice(0, separator);
  const chat = scope.slice(separator + 1);
  return chat === NO_CHAT ? `session ${session}` : `session ${session} chat ${chat}`;
}

function cursorOf(seq, scope) {
  return `v3:${scope}:${seq}`;
}

// A dispatched action has three observable outcomes and no fourth: the host
// echoed it accepted, the host echoed it rejected, or the echo never arrived.
function outcomeOf(result) {
  if (!result.echoed) {
    return {
      state: 'unconfirmed',
      note:
        result.error ||
        'the host did not echo the action in time; confirm with agents.watch before assuming anything happened',
    };
  }
  if (result.rejected) return { state: 'rejected', rejectionReason: result.rejectionReason };
  return { state: 'confirmed' };
}

// Pending confirmations for one chat are merged in project.js so the task
// projection and approval control share exactly the same approval/input view.

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

// ---------- creation: path, configuration and observation helpers ----------

// One absolute workspace, no second reading of "where". A relative path, a
// separator at either end, or a `.`/`..` segment would leave the host to
// resolve an ambiguity the caller never stated, so each is refused instead.
export function assertWorkspacePath(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`workspace must be a non-empty absolute path (got ${JSON.stringify(value)})`);
  }
  if (value !== value.trim()) {
    throw new Error(`workspace must not carry leading or trailing whitespace (got ${JSON.stringify(value)})`);
  }
  const slashed = value.replace(/\\/g, '/');
  const absolute = /^[a-zA-Z]:[\\/]/.test(value) || slashed.startsWith('/');
  if (!absolute) {
    throw new Error(
      `workspace must be an absolute path (a drive letter, a UNC share or a leading "/"; got ${JSON.stringify(value)})`,
    );
  }
  if (/^(\.\.?)(\/|$)/.test(slashed) || /(^|\/)\.\.?(\/|$)/.test(slashed)) {
    throw new Error(`workspace must not contain "." or ".." segments (got ${JSON.stringify(value)})`);
  }
  if (/[\\/]$/.test(value)) {
    throw new Error(`workspace must not end with a separator (got ${JSON.stringify(value)})`);
  }
  if (!slashed.startsWith('//') && /\/\//.test(slashed)) {
    throw new Error(`workspace must not contain empty path segments (got ${JSON.stringify(value)})`);
  }
  return value;
}

function encodeSegments(text) {
  return text
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

// The inverse of project.js:nativePath. The host's own emitted form is
// `file:///d%3A/DEV/mcp_server` (lowercase drive, encoded colon), so that is
// what we send — matching its canonical output narrows the chance of the host
// treating our URI as a different directory.
export function fileUriOf(workspacePath, pathStyle) {
  const value = assertWorkspacePath(workspacePath);
  if (pathStyle !== 'windows' && pathStyle !== 'posix') {
    throw new Error(
      `cannot convert ${JSON.stringify(value)} to a file URI: the host reported pathStyle ${JSON.stringify(pathStyle)}`,
    );
  }
  const slashed = value.replace(/\\/g, '/');
  if (pathStyle === 'windows') {
    const unc = /^\/\/([^/]+)\/(.+)$/.exec(slashed);
    if (unc) return `file://${unc[1]}/${encodeSegments(unc[2])}`;
    const drive = /^([a-zA-Z]):\/(.+)$/.exec(slashed);
    if (!drive) {
      throw new Error(`workspace must be an absolute Windows path such as D:\\DEV\\project (got ${JSON.stringify(value)})`);
    }
    return `file:///${drive[1].toLowerCase()}%3A/${encodeSegments(drive[2])}`;
  }
  if (!slashed.startsWith('/')) {
    throw new Error(`workspace must be an absolute POSIX path (got ${JSON.stringify(value)})`);
  }
  return `file://${encodeSegments(slashed)}`;
}

function compareKey(value, pathStyle) {
  const text = String(value).replace(/[\\/]+$/, '');
  return pathStyle === 'windows' ? text.toLowerCase().replace(/\//g, '\\') : text;
}

const APPROVAL_KEYS = Object.freeze([
  { key: 'approval', values: { manual: 'manual', assisted: 'assisted', allowAll: 'allowAll' } },
  { key: 'approvalMode', values: { manual: 'manual', assisted: 'assisted', allowAll: 'allow-all' } },
  { key: 'autoApprove', values: { manual: 'default', assisted: 'assisted', allowAll: 'autoApprove' } },
]);

const MODEL_KEYS = Object.freeze(['model', 'modelId']);
const MODE_KEYS = Object.freeze(['mode']);
// Worktree isolation (#107): live VS Code 1.148 exposes `isolation` with enum
// ['folder', 'worktree'] (default 'worktree'). `folder` keeps the session in
// the workspace folder itself — work lands on the repo's current branch. A host
// may instead advertise a plain boolean worktree key.
const WORKTREE_KEYS = Object.freeze(['worktree', 'useWorktree']);
const ISOLATION_KEYS = Object.freeze(['isolation', 'workspaceIsolation']);
const ISOLATION_FOLDER_VALUES = Object.freeze(['folder', 'none', 'master', 'workspace']);
const ISOLATION_WORKTREE_VALUES = Object.freeze(['worktree', 'branch']);
// Observed live on VS Code 1.148 / AHP 1.2.0 (issue #105): the resolveSessionConfig
// schema carries model configuration only under this key, as
// `{ type: 'object', title: 'Runtime Model Configuration', readOnly: true }` —
// a per-chat runtime REPORT, never a selectable input. AHP selects a model per
// message (Message.model = ModelSelection{id}), so createSession cannot pin one.
const MODEL_REPORT_KEY = 'vscode.modelConfiguration';

export const PERMISSION_NOTE =
  'An approval preference can only be requested through the host configuration schema. VS Code applies ' +
  'chat.defaultConfiguration.approvals in its editor client, and the AHP host does not read it, so an ' +
  'external client cannot inherit or verify that setting. Workspace trust is the same: an editor-client ' +
  'behaviour, not enforced by the AHP host, and this agent never reads host files to guess at it.';

function propertiesOf(schema) {
  const properties = schema && typeof schema === 'object' ? schema.properties : null;
  return properties && typeof properties === 'object' ? properties : null;
}

function enumOf(property) {
  return property && Array.isArray(property.enum) ? property.enum : null;
}

function pickFromSchema(properties, keys, preference, label) {
  for (const key of keys) {
    const property = properties[key];
    if (!property) continue;
    // A readOnly property is a host report, not an input: writing into it would
    // be a blind write the host never advertised.
    if (property.readOnly === true) continue;
    const offered = enumOf(property);
    if (offered) {
      if (!offered.includes(preference)) {
        throw new Error(
          `${label} ${JSON.stringify(preference)} is not offered by this host (${key}: ${offered.join(', ')})`,
        );
      }
      return { key, value: preference };
    }
    if (property.type !== undefined && property.type !== 'string') {
      throw new Error(`the host's ${key} property has type ${JSON.stringify(property.type)}, not a string`);
    }
    if (typeof preference !== 'string' || !preference) {
      throw new Error(`${label} must be a non-empty string`);
    }
    return { key, value: preference };
  }
  return null;
}

// A model preference is only ever written into a writable property the host
// advertised. When only `vscode.modelConfiguration` exists (the live shape),
// the refusal names it as a read-only per-chat report and points at the
// supported path — no session is created on the host's default model (#105).
function pickModel(properties, model) {
  const picked = pickFromSchema(properties, MODEL_KEYS, model, 'model');
  if (picked) return picked;
  const seen = Object.keys(properties).join(', ') || 'none';
  const report = Object.hasOwn(properties, MODEL_REPORT_KEY) ? properties[MODEL_REPORT_KEY] : null;
  if (report) {
    throw new Error(
      `cannot set model ${JSON.stringify(model)} on a new session: the host's configuration schema has no writable ` +
        `model property — ${MODEL_REPORT_KEY} is ${JSON.stringify(report && report.title)} with readOnly ` +
        `${report && report.readOnly === true}, a per-chat runtime model report, not a selectable input. ` +
        'AHP selects a model per message (Message.model): create the session without "model" and pass it to ' +
        'agents.send, which validates it against the host\'s advertised model catalogue and verifies the turn carries it. ' +
        `No session was created on the default model (properties: ${seen})`,
    );
  }
  const readOnlyModel = MODEL_KEYS.find((key) => properties[key] && properties[key].readOnly === true);
  if (readOnlyModel) {
    throw new Error(
      `cannot set model ${JSON.stringify(model)} on a new session: the host's ${readOnlyModel} property is readOnly ` +
        `(properties: ${seen})`,
    );
  }
  throw new Error(`the host's configuration schema advertises no model property (properties: ${seen})`);
}

// Message.model is the supported per-turn model selection (ModelSelection{id}).
// The host root advertises the catalogue per provider. The gateway model ids
// the chat app and prime directive use (`deepseek-flash-chat`) reach VS Code
// under the BYOK namespace (`llm-gateway/deepseek-flash-chat`), so that one
// explicit mapping is resolved and reported; anything else must be the exact
// advertised id — never a guess and never a silent default.
function resolveAdvertisedModel(models, requested) {
  const ids = models.map((entry) => entry && entry.id).filter((id) => typeof id === 'string' && id);
  if (ids.includes(requested)) return { id: requested, ids };
  const gateway = `llm-gateway/${requested}`;
  if (ids.includes(gateway)) return { id: gateway, ids };
  const similar = ids.filter((id) => id.endsWith(`/${requested}`));
  const hint = similar.length
    ? `; similar advertised ids: ${similar.map((id) => JSON.stringify(id)).join(', ')}`
    : '';
  throw new Error(
    `model ${JSON.stringify(requested)} is not advertised by this provider (${ids.length} models advertised); ` +
      `pass the exact advertised ModelSelection id${hint}`,
  );
}

function observedModelId(message) {
  return message && message.model && typeof message.model.id === 'string' && message.model.id ? message.model.id : null;
}

function turnMessageModel(chatState, turnId) {
  const active = chatState && chatState.activeTurn;
  if (active && active.id === turnId) return observedModelId(active.message);
  const turns = Array.isArray(chatState && chatState.turns) ? chatState.turns : [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i] && turns[i].id === turnId) return observedModelId(turns[i].message);
  }
  return null;
}

function pickWorktree(properties, worktree) {
  if (typeof worktree !== 'boolean') {
    throw new Error(`worktree must be a boolean (got ${worktree === null ? 'null' : typeof worktree})`);
  }
  for (const key of WORKTREE_KEYS) {
    const property = properties[key];
    if (!property || property.readOnly === true) continue;
    if (property.type === 'boolean') return { key, value: worktree };
    const offered = enumOf(property);
    if (offered && offered.includes(worktree)) return { key, value: worktree };
  }
  for (const key of ISOLATION_KEYS) {
    const property = properties[key];
    if (!property || property.readOnly === true) continue;
    const offered = enumOf(property);
    if (!offered) continue;
    const candidates = worktree ? ISOLATION_WORKTREE_VALUES : ISOLATION_FOLDER_VALUES;
    const value = candidates.find((candidate) => offered.includes(candidate));
    if (value !== undefined) return { key, value };
    throw new Error(
      `the host's ${key} property offers ${offered.join(', ')}, which cannot express worktree ${worktree} ` +
        '(expected a folder/master value for false or a worktree value for true)',
    );
  }
  const seen = Object.keys(properties).join(', ') || 'none';
  throw new Error(
    `the host's configuration schema offers no worktree preference (properties: ${seen}). ` +
      'Nothing was created: instruct the agent in its first message to work directly on master, ' +
      'or turn the worktree default off in the editor\'s agent settings.',
  );
}

function pickApproval(properties, approval) {
  for (const candidate of APPROVAL_KEYS) {
    const property = properties[candidate.key];
    if (!property) continue;
    // A permission value is never written blind: without an advertised enum we
    // cannot know what it means, so the key is not used.
    const offered = enumOf(property);
    if (!offered) continue;
    const value = candidate.values[approval];
    if (!offered.includes(value)) continue;
    return { key: candidate.key, value };
  }
  const seen = Object.keys(properties).join(', ') || 'none';
  throw new Error(
    `the host's configuration schema offers no approval preference accepting ${JSON.stringify(approval)} ` +
      `(properties: ${seen})`,
  );
}

// config is the only preference path: host-resolved `values` first, then the
// caller's validated overrides. Nothing is invented for a key the schema does
// not advertise. `applied` records the exact property/key/value sent, so the
// caller can be told when the host reports something else back.
function buildConfig({ schema, values, model, mode, approval, worktree }) {
  const requested = [];
  const applied = [];
  if (model !== undefined) requested.push('model');
  if (mode !== undefined) requested.push('mode');
  if (approval !== undefined) requested.push('approval');
  if (worktree !== undefined) requested.push('worktree');

  const config = values && typeof values === 'object' ? { ...values } : {};
  if (!requested.length) return { config: Object.keys(config).length ? config : null, requested, applied };

  const properties = propertiesOf(schema);
  if (!properties) {
    throw new Error(
      `cannot apply ${requested.join('/')} because the host returned no configuration schema; ` +
        'refusing to send a preference the host did not advertise',
    );
  }

  if (model !== undefined) {
    const picked = pickModel(properties, model);
    config[picked.key] = picked.value;
    applied.push({ preference: 'model', key: picked.key, value: picked.value });
  }
  if (mode !== undefined) {
    const picked = pickFromSchema(properties, MODE_KEYS, mode, 'mode');
    if (!picked) {
      throw new Error(
        `the host's configuration schema advertises no mode property (properties: ${Object.keys(properties).join(', ') || 'none'})`,
      );
    }
    config[picked.key] = picked.value;
    applied.push({ preference: 'mode', key: picked.key, value: picked.value });
  }
  if (approval !== undefined) {
    const picked = pickApproval(properties, approval);
    config[picked.key] = picked.value;
    applied.push({ preference: 'approval', key: picked.key, value: picked.value });
  }
  if (worktree !== undefined) {
    const picked = pickWorktree(properties, worktree);
    config[picked.key] = picked.value;
    applied.push({ preference: 'worktree', key: picked.key, value: picked.value });
  }
  return { config: Object.keys(config).length ? config : null, requested, applied };
}

// Only what the host actually reports. A requested preference the host did not
// echo is reported as a note by the caller, never assumed applied.
function observedConfiguration(state) {
  const config = state && state.config && typeof state.config === 'object' ? state.config : null;
  const values = config && config.values && typeof config.values === 'object' ? config.values : null;
  if (!values) return null;
  const observed = {};
  for (const key of MODEL_KEYS) {
    if (typeof values[key] === 'string' && values[key]) {
      observed.model = values[key];
      break;
    }
  }
  for (const key of MODE_KEYS) {
    if (typeof values[key] === 'string' && values[key]) {
      observed.mode = values[key];
      break;
    }
  }
  for (const candidate of APPROVAL_KEYS) {
    if (typeof values[candidate.key] === 'string' && values[candidate.key]) {
      observed.approvalKey = candidate.key;
      observed.approvalValue = values[candidate.key];
      break;
    }
  }
  return Object.keys(observed).length ? observed : null;
}

function chatIsEmpty(chatState) {
  const turns = Array.isArray(chatState.turns) ? chatState.turns : [];
  const queued = Array.isArray(chatState.queuedMessages) ? chatState.queuedMessages : [];
  // A cursor means retained history exists outside the window even when the
  // window itself is empty — that is not a new chat.
  const paged = typeof chatState.turnsNextCursor === 'string' && chatState.turnsNextCursor.length > 0;
  return !chatState.activeTurn && !paged && turns.length === 0 && queued.length === 0;
}

function observeToolCall(chatState, turnId, toolCallId) {
  const live = findToolCall(chatState, turnId, toolCallId);
  if (!live) return { found: false, pending: false, status: null };
  return {
    found: true,
    pending: live.status === 'pending-confirmation' || live.status === 'pending-result-confirmation',
    status: live.status,
    confirmed: typeof live.confirmed === 'string' ? live.confirmed : undefined,
    reason: typeof live.reason === 'string' ? live.reason : undefined,
  };
}

const APPROVED_STATUSES = new Set(['running', 'auth-required', 'pending-result-confirmation', 'completed']);

// The decision is only ever "confirmed" when fresh state is consistent with it.
// Everything else is reported as unconfirmed with what was actually observed —
// a concurrent decision in the editor looks identical to a successful one until
// the state says which way it went.
function classifyDecision(decision, denyReason, observed) {
  const view = observed || { found: false };
  if (!view.found) {
    return {
      state: 'unconfirmed',
      observed: { found: false },
      note: 'the tool call is no longer present in chat state; its outcome is not established',
    };
  }
  const seen = {
    status: view.status,
    ...(view.confirmed ? { confirmed: view.confirmed } : {}),
    ...(view.reason ? { reason: view.reason } : {}),
  };

  if (view.status === 'pending-confirmation') {
    return {
      state: 'unconfirmed',
      observed: seen,
      note: 'the host accepted the decision but the call is still awaiting confirmation',
    };
  }

  if (decision === 'approve') {
    if (view.status === 'cancelled') {
      return { state: 'unconfirmed', observed: seen, note: 'the call was cancelled instead of approved — another client decided it' };
    }
    if (!APPROVED_STATUSES.has(view.status)) {
      return { state: 'unconfirmed', observed: seen, note: `observed status ${JSON.stringify(view.status)} does not prove this decision` };
    }
    if (view.confirmed !== undefined && view.confirmed !== 'user-action') {
      return {
        state: 'unconfirmed',
        observed: seen,
        note: `the call left confirmation with ${JSON.stringify(view.confirmed)}, which is not a user approval`,
      };
    }
    return { state: 'confirmed', observed: seen };
  }

  if (view.status === 'cancelled') {
    if (view.reason === denyReason) return { state: 'confirmed', observed: seen };
    return { state: 'unconfirmed', observed: seen, note: `cancelled with reason ${JSON.stringify(view.reason)}` };
  }
  return {
    state: 'unconfirmed',
    observed: seen,
    note: 'the call left pending-confirmation without being cancelled — another client may have approved it',
  };
}

// A chat's retained turns are a bounded, oldest-first tail (`turnsNextCursor`),
// so a delegated turn can age out of live state while the host can still serve
// it. Recovery pages `fetchTurns` a bounded number of times; exhausting the
// budget or the cursor yields `unknown`, never a conclusion.
const TURN_PAGES_MAX = 3;

// A cursor is bound to the session+chat pair it was produced in: the drain
// filters out other channels, so reusing it against another chat would silently
// skip that chat's older events.
export function parseCursor(value) {
  if (value === undefined || value === null) return null;
  const match = CURSOR.exec(String(value));
  if (!match) {
    throw new Error(
      `invalid cursor ${JSON.stringify(String(value))}: pass the cursor returned by a previous agents.watch, ` +
        `agents.send or agents.cancel call (cursors live in RAM and do not survive a workshop restart)`,
    );
  }
  return { scope: match[1], seq: Number(match[2]) };
}

export class Host {
  #descriptor;
  #config;
  #tokenResolver;
  #clientId;
  #rpc = null;
  #connecting = null;
  #token = null;
  #channelStates = new Map();
  #ring = [];
  // Send-time metadata per handle (kind + the steering turn it joined) for
  // steering correlation (#108). RAM-only: after a restart the kind is only
  // known while the entry is still listed in queuedMessages.
  #pendingMeta = new Map();
  #evictedByChannel = new Map();
  #protocolVersion = null;
  #pathStyle = null;
  #clientSeq = 0;

  // Raw action listener: every recorded envelope reaches it, with the session
  // resolved for chat channels so a subscriber never has to guess the mapping.
  onEvent = () => {};

  constructor({ descriptor, config = DEFAULTS, tokenResolver = resolveToken, clientId } = {}) {
    this.#descriptor = descriptor;
    this.#config = { ...DEFAULTS, ...config };
    this.#tokenResolver = tokenResolver;
    this.#clientId = clientId || `workshop-agents-${crypto.randomUUID()}`;
  }

  get id() {
    return this.#descriptor.id;
  }

  get descriptor() {
    return this.#descriptor;
  }

  get protocolVersion() {
    return this.#protocolVersion;
  }

  get pathStyle() {
    return this.#pathStyle;
  }

  get clientSeq() {
    return this.#clientSeq;
  }

  redact(text) {
    return redact(text, this.#token);
  }

  assertClean(text) {
    assertNoSecret(text, this.#token, 'tool result');
    return text;
  }

  async #open() {
    const token = await this.#tokenResolver(this.#descriptor);
    let socket;
    try {
      socket = await openSocket({
        transport: this.#descriptor.transport,
        token,
        timeoutMs: this.#config.connectTimeoutMs,
      });
    } catch (e) {
      throw new Error(redact(e.message, token));
    }
    const rpc = new RpcClient(socket, {
      requestTimeoutMs: this.#config.requestTimeoutMs,
      clientId: this.#clientId,
    });
    rpc.onAction = (envelope) => this.#record(envelope);
    this.#rpc = rpc;
    this.#token = token;
  }

  #record({ seq, channel, action, origin, rejectionReason }) {
    const sequence = typeof seq === 'number' ? seq : (this.#rpc ? this.#rpc.lastSeq : 0);
    // The watermark must follow every accepted action, including replayed ones:
    // otherwise a second reconnect asks the host to resume from an old point.
    if (this.#rpc) this.#rpc.lastSeq = Math.max(this.#rpc.lastSeq, sequence);
    const at = Date.now();
    this.#ring.push({ seq: sequence, at, channel, action, origin, rejectionReason });
    while (this.#ring.length > this.#config.eventRingCapacity) {
      const evicted = this.#ring.shift();
      this.#evictedByChannel.set(
        evicted.channel,
        Math.max(this.#evictedByChannel.get(evicted.channel) || 0, evicted.seq),
      );
    }
    this.onEvent({
      seq: sequence,
      at,
      channel,
      action,
      origin,
      rejectionReason,
      session: this.sessionOf(channel),
    });
  }

  // Chat channels carry no session URI, and an event that cannot name its
  // session exactly must not be emitted. The mapping is read from subscribed
  // session state (chat membership is authoritative there).
  isWatched(uri) {
    return typeof uri === 'string' && this.#channelStates.has(uri);
  }

  sessionOf(channel) {    if (typeof channel !== 'string') return null;
    if (channel.startsWith(SESSION_PREFIX)) return channel;
    if (!channel.startsWith(CHAT_PREFIX)) return null;
    for (const [uri, entry] of this.#channelStates) {
      if (!uri.startsWith(SESSION_PREFIX)) continue;
      const chats = entry.state && Array.isArray(entry.state.chats) ? entry.state.chats : [];
      if (chats.some((chat) => chat && chat.resource === channel)) return uri;
    }
    return null;
  }

  // Releases one subscription and returns the slot. Used by the board when a  // session is unpinned; the local entry is dropped only once the host accepted
  // the unsubscribe (or the connection is already gone), so a failed release
  // cannot be mistaken for a freed slot.
  async release(uri) {
    if (typeof uri !== 'string' || !this.#channelStates.has(uri)) return false;
    if (this.#rpc && !this.#rpc.closed) {
      try {
        await this.#rpc.request('unsubscribe', { channel: uri }, { timeoutMs: 1000 });
      } catch (e) {
        if (e.code !== 'CLOSED') throw e;
      }
    }
    this.#channelStates.delete(uri);
    return true;
  }

  #installSnapshot(snapshot) {
    const entry = { resource: snapshot.resource, state: snapshot.state || {}, fromSeq: snapshot.fromSeq };
    this.#channelStates.set(snapshot.resource, entry);
    if (this.#rpc && typeof snapshot.fromSeq === 'number') {
      this.#rpc.lastSeq = Math.max(this.#rpc.lastSeq, snapshot.fromSeq);
    }
    return entry;
  }

  #subscribedChannels() {
    return [...this.#channelStates.keys()];
  }

  #subscriptionList() {
    return [...new Set([ROOT, ...this.#channelStates.keys()])];
  }

  #watchedSessionCount() {
    return this.#subscribedChannels().filter((uri) => uri.startsWith(SESSION_PREFIX)).length;
  }

  #watchedChatCount() {
    return this.#subscribedChannels().filter((uri) => uri.startsWith(CHAT_PREFIX)).length;
  }

  async #initialize() {
    const initialSubscriptions = this.#subscriptionList();
    const result = await this.#rpc.request('initialize', {
      channel: ROOT,
      protocolVersions: this.#config.protocolVersions,
      clientId: this.#clientId,
      clientInfo: { name: 'mcp_server-agents', version: '1' },
      initialSubscriptions,
    });

    this.#protocolVersion = result.protocolVersion;
    this.#pathStyle = result.environment ? result.environment.pathStyle : null;
    this.#rpc.lastSeq = Math.max(this.#rpc.lastSeq, result.serverSeq || 0);

    this.#channelStates.clear();
    for (const snapshot of Array.isArray(result.snapshots) ? result.snapshots : []) {
      this.#installSnapshot(snapshot);
    }
    for (const uri of initialSubscriptions) {
      if (!this.#channelStates.has(uri)) await this.#subscribeNow(uri);
    }
    return result;
  }

  async ensure() {
    if (this.#rpc && !this.#rpc.closed) return;
    if (!this.#connecting) {
      this.#connecting = this.#connect().finally(() => {
        this.#connecting = null;
      });
    }
    await this.#connecting;
  }

  async #connect() {
    try {
      if (!this.#rpc) {
        await this.#open();
        await this.#initialize();
        return;
      }
      await this.#resume();
    } catch (error) {
      // A half-open socket would keep this process listed as a client of the
      // session, so a failed handshake closes what it opened.
      this.#discard();
      throw error;
    }
  }

  async #resume() {
    const lastSeenServerSeq = this.#rpc.lastSeq;
    this.#discard();
    await this.#open();

    let result;
    try {
      result = await this.#rpc.request('reconnect', {
        channel: ROOT,
        clientId: this.#clientId,
        lastSeenServerSeq,
        subscriptions: this.#subscriptionList(),
      });
    } catch (error) {
      // Only a rejected reconnect falls back to a fresh initialize. A timeout or
      // a transport failure says the host is not answering, and hiding that
      // behind a silent re-handshake would report a healthy-looking session.
      if (error.rpc !== 'error') throw error;
      this.#discard();
      await this.#open();
      await this.#initialize();
      return;
    }

    await this.#applyRecovery(result);
  }

  async #applyRecovery(result) {
    if (!result || typeof result !== 'object') throw new Error('AHP reconnect returned no result');

    const missing = new Set(Array.isArray(result.missing) ? result.missing : []);
    const wanted = this.#subscriptionList().filter((uri) => !missing.has(uri));

    if (result.type === 'replay') {
      for (const envelope of Array.isArray(result.actions) ? result.actions : []) {
        this.#record({
          seq: envelope.serverSeq,
          channel: envelope.channel,
          action: envelope.action,
          origin: envelope.origin,
          rejectionReason: envelope.rejectionReason,
        });
      }
      for (const uri of missing) this.#channelStates.delete(uri);
    } else if (result.type === 'snapshot') {
      // Recovery replaces state: a merge would keep a channel that the host no
      // longer reports, which reads as live when it is stale.
      this.#channelStates.clear();
      for (const snapshot of Array.isArray(result.snapshots) ? result.snapshots : []) {
        this.#installSnapshot(snapshot);
      }
    } else {
      throw new Error(`AHP reconnect returned unknown recovery type ${JSON.stringify(result.type)}`);
    }

    for (const uri of wanted) {
      if (!this.#channelStates.has(uri)) await this.#subscribeNow(uri);
    }
  }
  async request(method, params) {
    await this.ensure();
    try {
      return await this.#rpc.request(method, params);
    } catch (e) {
      if (e.code !== 'CLOSED') throw e;
      await this.#resume();
      return await this.#rpc.request(method, params);
    }
  }

  async #subscribeNow(uri) {
    const result = await this.#rpc.request('subscribe', { channel: uri });
    if (!result || !result.snapshot) throw new Error(`subscribe ${uri} returned no snapshot`);
    return this.#installSnapshot(result.snapshot);
  }

  // Reads the channel from the host every time. `subscribe` on an already
  // subscribed channel returns a fresh snapshot (verified live), and a cached
  // snapshot would report an older turn state alongside newer actions.
  async readChannel(uri) {
    const capacity = this.#capacityFailure(uri);
    if (capacity) throw new Error(capacity);

    await this.ensure();
    try {
      return await this.#subscribeNow(uri);
    } catch (e) {
      if (e.code !== 'CLOSED') throw e;
      await this.#resume();
      return await this.#subscribeNow(uri);
    }
  }

  #capacityFailure(uri) {
    if (
      uri.startsWith(SESSION_PREFIX) &&
      !this.#channelStates.has(uri) &&
      this.#watchedSessionCount() >= this.#config.maxWatchedSessions
    ) {
      return (
        `refusing to watch ${uri}: ${this.#config.maxWatchedSessions} sessions are already subscribed ` +
        `(${this.#subscribedChannels().join(', ')}). Watched sessions are never evicted silently.`
      );
    }
    if (
      uri.startsWith(CHAT_PREFIX) &&
      !this.#channelStates.has(uri) &&
      this.#watchedChatCount() >= this.#config.maxWatchedChats
    ) {
      return (
        `refusing to watch ${uri}: ${this.#config.maxWatchedChats} chats are already subscribed ` +
        `(${this.#subscribedChannels().filter((channel) => channel.startsWith(CHAT_PREFIX)).join(', ')}). ` +
        'Watched chats are never evicted silently.'
      );
    }
    return null;
  }

  // Creation implies a session subscription plus its default chat, and neither
  // is ever evicted to make room. Refusing before the frame is sent is the only
  // honest option: the alternative creates a session this agent cannot observe.
  #assertCreateCapacity() {
    const maxSessions = this.#config.maxWatchedSessions;
    const maxChats = this.#config.maxWatchedChats;
    if (this.#watchedSessionCount() >= maxSessions) {
      throw new Error(
        `cannot create a session: ${maxSessions} sessions are already subscribed ` +
          `(${this.#subscribedChannels().join(', ')}). A created session must stay observable, and ` +
          'watched sessions are never evicted silently.',
      );
    }
    if (this.#watchedChatCount() >= maxChats) {
      throw new Error(
        `cannot create a session: ${maxChats} chats are already subscribed ` +
          `(${this.#subscribedChannels().filter((channel) => channel.startsWith(CHAT_PREFIX)).join(', ')}). ` +
          'A created session\'s chat must stay observable, and watched chats are never evicted silently.',
      );
    }
  }

  rootState() {
    const entry = this.#channelStates.get(ROOT);
    return entry ? entry.state : null;
  }

  // Always asks the host; no catalogue cache survives a call.
  async listSessions() {
    const items = [];
    let cursor = null;
    let pages = 0;

    for (;;) {
      const params = { channel: ROOT };
      if (cursor) params.cursor = cursor;
      const result = await this.request('listSessions', params);

      const page = Array.isArray(result)
        ? result
        : result && Array.isArray(result.items)
          ? result.items
          : null;
      if (!page) throw new Error('listSessions returned an unrecognised payload');

      items.push(...page);
      pages += 1;
      cursor = Array.isArray(result) ? null : result.nextCursor || null;

      if (!cursor) break;
      if (items.length >= this.#config.catalogueScanCap) {
        throw new Error(
          `session catalogue scan stopped at ${items.length} sessions over ${pages} pages while the host ` +
            `still advertised more; raise agents.agents.catalogueScanCap (currently ${this.#config.catalogueScanCap})`,
        );
      }
      if (pages >= this.#config.maxCataloguePages) {
        throw new Error(
          `session catalogue scan stopped after ${pages} pages (${items.length} sessions) while the host ` +
            `still advertised more; raise agents.agents.maxCataloguePages (currently ${this.#config.maxCataloguePages})`,
        );
      }
    }

    return items;
  }

  async health() {
    const root = (await this.readChannel(ROOT)).state || {};
    return {
      host: this.#descriptor.id,
      product: this.#descriptor.product,
      type: this.#descriptor.type,
      pid: this.#descriptor.pid,
      transport: this.#descriptor.transport.kind,
      protocolVersion: this.#protocolVersion || this.#descriptor.protocolVersion || undefined,
      status: 'live',
      activeSessions: root.activeSessions,
      agents: Array.isArray(root.agents) ? root.agents.map((agent) => agent.provider) : [],
      watchedSessions: this.#watchedSessionCount(),
      bufferedEvents: this.#ring.length,
    };
  }

  // Recovers a turn that has aged out of the retained tail. `fetchTurns` is a
  // read-only observation whose result the host inserts into chat state, so the
  // only way to see it is to read the channel again. Bounded by page count, and
  // exhaustion is reported rather than guessed at.
  async recoverTurn(chatUri, turnId, { maxPages = TURN_PAGES_MAX } = {}) {
    let pages = 0;
    let state = (await this.readChannel(chatUri)).state || {};
    for (;;) {
      if (findTurn(state, turnId)) return { turn: findTurn(state, turnId), pages, exhausted: false };
      const cursor = typeof state.turnsNextCursor === 'string' ? state.turnsNextCursor : null;
      if (!cursor) return { turn: null, pages, exhausted: true };
      if (pages >= maxPages) return { turn: null, pages, exhausted: true, budget: maxPages };
      await this.request('fetchTurns', { channel: chatUri, cursor });
      pages += 1;
      state = (await this.readChannel(chatUri)).state || {};
    }
  }

  async watch({ session, chat, since, turnId, pendingId, onTarget, view = 'full' }) {
    if (view !== 'full' && view !== 'compact') {
      throw new Error(`view must be "full" or "compact" (got ${JSON.stringify(view)})`);
    }
    const cursor = parseCursor(since);
    if (turnId !== undefined && (typeof turnId !== 'string' || !turnId)) {
      throw new Error('turnId must be a non-empty string when present');
    }
    if (pendingId !== undefined && (typeof pendingId !== 'string' || !pendingId)) {
      throw new Error('pendingId must be a non-empty string when present');
    }
    if (turnId && pendingId) throw new Error('pass either turnId or pendingId, not both');

    if (session === undefined || session === null) {
      if (turnId || pendingId) {
        throw new Error('turnId/pendingId need a session: a host watch has no chat turn to look up');
      }
      if (cursor && cursor.scope !== ROOT_SCOPE) {
        throw new Error(
          `cursor belongs to ${describeScope(cursor.scope)}, not a host watch; omit "since" to re-base`,
        );
      }
      await this.ensure();
      const root = (await this.readChannel(ROOT)).state || {};
      const payload = {
        host: this.#descriptor.id,
        protocolVersion: this.#protocolVersion || undefined,
        status: 'live',
        activeSessions: root.activeSessions,
        agents: Array.isArray(root.agents) ? root.agents.map((agent) => agent.provider) : [],
      };
      const drain = this.#drain(cursor ? cursor.seq : null, [ROOT], ROOT_SCOPE);
      payload.cursor = drain.cursor;
      payload.events = drain.events;
      payload.truncated = drain.truncated;
      return view === 'compact' ? projectWatchCompact(payload) : payload;
    }

    // Observation only: a read-only worker chat is still observable, so the
    // readiness and interactivity gates that guard writes do not apply here.
    const target = await this.#resolveSessionChat({ session, chat, forControl: false });
    if (typeof onTarget === 'function') {
      onTarget({ host: this.#descriptor.id, session: target.session, chat: target.chat });
    }
    const viewScope = chatScope(target.session, target.chat);
    if (cursor && cursor.scope !== viewScope) {
      throw new Error(
        `cursor belongs to ${describeScope(cursor.scope)}, not ${describeScope(viewScope)}; omit "since" to re-base`,
      );
    }

    const payload = {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      session: projectSessionState(target.sessionState, {
        host: this.#descriptor.id,
        pathStyle: this.#pathStyle,
      }),
    };
    const scope = [target.session];
    if (target.chat) {
      let chatState = target.chatState;
      let chatEntry = target.chatEntry;
      let recovery;
      // A named turn that is not in the retained tail may still be servable:
      // page `fetchTurns` a bounded number of times before calling it unknown.
      if (turnId && !findTurn(chatState, turnId)) {
        const recovered = await this.recoverTurn(target.chat, turnId);
        recovery = {
          pages: recovered.pages,
          exhausted: recovered.exhausted,
          ...(recovered.budget ? { budget: recovered.budget } : {}),
        };
        if (recovered.turn) {
          chatEntry = await this.readChannel(target.chat);
          chatState = chatEntry.state || chatState;
        }
      }
      target.chatState = chatState;
      target.chatEntry = chatEntry;

      payload.chat = projectChatState(target.chatState, { host: this.#descriptor.id });
      scope.push(target.chat);
      // The delegated-task view. Derived from fresh host state on every call, so
      // a fresh watch (no `since`) recovers after a workshop restart; the cursor
      // only decides which action envelopes accompany it. `fromSeq` is included
      // only when the entry actually carries one — never a placeholder.
      payload.task = projectTask({
        host: this.#descriptor.id,
        session: target.session,
        chat: target.chat,
        chatState: target.chatState,
        sessionState: target.sessionState,
        turnId,
        pendingId,
        pendingHint: pendingId ? this.#pendingMeta.get(pendingId) || null : null,
        recovery,
        turnsNextCursor: target.chatState && target.chatState.turnsNextCursor,
        source: cursor
          ? { channel: target.chat, since: cursor.seq }
          : {
              channel: target.chat,
              snapshot: true,
              ...(chatEntry && typeof chatEntry.fromSeq === 'number' ? { fromSeq: chatEntry.fromSeq } : {}),
            },
      });
      // The receiver's terminal invariant lives at this single public seam.
      // projectTask supplies pending as a merged approval/input array; queued
      // user input is separate pendingMessage metadata, never a turn identity.
      payload.task.terminal = ['complete', 'failed', 'cancelled'].includes(payload.task.state);
    } else if (turnId || pendingId) {
      throw new Error(`session ${target.session} has no chat to look a turn up in`);
    }

    const drain = this.#drain(cursor ? cursor.seq : null, scope, viewScope);
    payload.cursor = drain.cursor;
    payload.events = drain.events;
    payload.truncated = drain.truncated;
    return view === 'compact' ? projectWatchCompact(payload) : payload;
  }

  // Scoped, normalized event feed (#104). Same cursor/snapshot contract as
  // watch: a fresh call (no `since`) is a snapshot + cursor; a reconnect passes
  // the cursor and drains only new events for this session+chat. Events are
  // compact projections (started/progress/attention/artifact/terminal) — raw
  // reasoning, output and tool payloads are omitted unless diagnostics is
  // enabled by the privileged config flag, then truncated and redacted.
  async feed({ session, chat, since, turnId, pendingId, diagnostics = false, limit = 200, onTarget } = {}) {
    if (session === undefined || session === null) {
      throw new Error('agents.events needs a session: the feed is always target-scoped');
    }
    if (turnId !== undefined && (typeof turnId !== 'string' || !turnId)) {
      throw new Error('turnId must be a non-empty string when present');
    }
    if (pendingId !== undefined && (typeof pendingId !== 'string' || !pendingId)) {
      throw new Error('pendingId must be a non-empty string when present');
    }
    if (turnId && pendingId) throw new Error('pass either turnId or pendingId, not both');
    if (diagnostics === true && this.#config.allowDiagnostics !== true) {
      throw new Error(
        'agents.events: diagnostics is a privileged opt-in disabled by config (agents.agents.allowDiagnostics: true)',
      );
    }
    const cursor = parseCursor(since);
    const target = await this.#resolveSessionChat({ session, chat, forControl: false });
    if (typeof onTarget === 'function') {
      onTarget({ host: this.#descriptor.id, session: target.session, chat: target.chat });
    }
    if (!target.chat) throw new Error(`session ${target.session} has no chat to read events from`);
    const viewScope = chatScope(target.session, target.chat);
    if (cursor && cursor.scope !== viewScope) {
      throw new Error(
        `cursor belongs to ${describeScope(cursor.scope)}, not ${describeScope(viewScope)}; omit "since" to re-base`,
      );
    }
    const pendingHint = pendingId ? this.#pendingMeta.get(pendingId) || null : null;
    const drain = this.#drain(cursor ? cursor.seq : null, [target.session, target.chat], viewScope);
    const normalized = [];
    for (const entry of drain.events) {
      const events = normalizeFeedEntry({
        host: this.#descriptor.id,
        session: target.session,
        chat: target.chat,
        entry,
        pendingHint,
        includeDiagnostics: diagnostics === true,
        redact: (text) => this.redact(text),
      });
      for (const event of events) normalized.push(event);
    }
    const scoped = scopeFeedEvents(normalized, { turnId, pendingId, pendingHint });
    const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 200;
    const events = scoped.slice(0, max);
    const truncatedByLimit = scoped.length > events.length;
    const lastSeq = events.length ? events[events.length - 1].source.serverSeq : null;
    const outCursor = cursor && lastSeq !== null ? cursorOf(lastSeq, viewScope) : drain.cursor;
    const boundTurnId = turnId
      || (pendingId && (pendingHint?.turnId || events.find((e) => e.type === 'started' && e.pendingId === pendingId)?.turnId))
      || null;
    return {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      session: target.session,
      chat: target.chat,
      scope: {
        host: this.#descriptor.id,
        session: target.session,
        chat: target.chat,
        ...(turnId ? { turnId } : {}),
        ...(pendingId ? { pendingId } : {}),
      },
      snapshot: !cursor,
      ...(!cursor ? { state: projectFeedState(target.chatState) } : {}),
      ...(boundTurnId ? { boundTurnId } : {}),
      cursor: outCursor,
      events,
      truncated: drain.truncated || truncatedByLimit,
      diagnostics: diagnostics === true,
    };
  }

  // Pending confirmations and chat input for one chat — and nothing else: no
  // session state, no chat state, no transcript, no event drain. The cheap
  // surface a caller polls between approvals (#102).
  async pending({ session, chat, onTarget }) {
    const target = await this.#resolveSessionChat({ session, chat, forControl: false });
    if (!target.chat) {
      throw new Error(`session ${target.session} has no chat to read pending confirmations from`);
    }
    if (typeof onTarget === 'function') {
      onTarget({ host: this.#descriptor.id, session: target.session, chat: target.chat });
    }
    const activeTurn = target.chatState && target.chatState.activeTurn;
    return {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      session: target.session,
      chat: target.chat,
      ...(activeTurn && typeof activeTurn.id === 'string' ? { activeTurnId: activeTurn.id } : {}),
      observedAt: new Date().toISOString(),
      cursor: this.#cursorFor(chatScope(target.session, target.chat)),
      pending: mergePending(pendingFromChat(target.chatState), target.sessionState, target.chat),
    };
  }

  // ---------- control: instruct and steer an existing chat ----------

  // The single write primitive. Never retried: AHP dedupes nothing server-side,
  // so a second send of the same instruction would be a second instruction.
  async dispatch(channel, action) {
    const type = action && action.type;
    if (!CONTROL_ACTIONS.includes(type)) {
      throw new Error(`refusing to dispatch "${type}": ${CONTROL_REFUSAL}`);
    }
    // Validated before the connection is touched: a malformed action is a caller
    // error, not an ambiguous delivery, and it must not burn a clientSeq.
    assertDispatchable(action);

    await this.ensure();

    const clientSeq = this.#clientSeq + 1;
    const echo = this.#rpc.waitForEcho(clientSeq, this.#config.dispatchEchoTimeoutMs);
    // Assigned before the write so the value is never reused, even when the
    // write itself fails.
    this.#clientSeq = clientSeq;

    try {
      this.#rpc.notify('dispatchAction', { channel, clientSeq, action });
    } catch (error) {
      // The frame may have reached the socket or not — that ambiguity is
      // reported, never resolved by guessing.
      return { clientSeq, echoed: false, rejected: false, error: this.redact(error.message) };
    }

    const result = await echo;
    if (!result.echoed) {
      return {
        clientSeq,
        echoed: false,
        rejected: false,
        timedOut: result.timedOut === true,
        error: result.closed ? 'the connection closed before the host echoed the action' : undefined,
      };
    }
    const rejected = typeof result.rejectionReason === 'string' && result.rejectionReason.length > 0;
    return { clientSeq, echoed: true, rejected, rejectionReason: rejected ? result.rejectionReason : undefined };
  }

  // Reads the live session and chat immediately before use. Membership is
  // always checked; readiness and interactivity are checked only for control,
  // because a read-only chat stays observable.
  async #resolveSessionChat({ session, chat, forControl }) {
    if (typeof session !== 'string' || !session.startsWith(SESSION_PREFIX)) {
      throw new Error(`session must be an ${SESSION_PREFIX}<uuid> handle from agents.sessions`);
    }

    const sessionEntry = await this.readChannel(session);
    const sessionState = sessionEntry.state || {};
    if (forControl) {
      const described = typeof sessionState.lifecycle === 'string'
        || typeof sessionState.provider === 'string'
        || Array.isArray(sessionState.chats)
        || Array.isArray(sessionState.inputNeeded);
      if (!described) {
        throw new Error(
          `session ${session} is not described by the host snapshot (no lifecycle, provider or chat catalogue); ` +
            'refusing to write into it',
        );
      }
      // `creating` includes provider-deferred sessions whose first send performs
      // materialization. The host's turn admission does not require ready or an
      // active client. Only observed failure is an unconditional refusal.
      if (sessionState.lifecycle === 'failed' || sessionState.creationError) {
        const error = sessionState.creationError;
        throw new Error(
          `session ${session} creation failed (lifecycle ${JSON.stringify(sessionState.lifecycle)}` +
            `${error ? `, ${error.errorType || 'unknown'}: ${error.message || 'no message'}` : ''}); ` +
            'refusing to write into it',
        );
      }
    }

    const chats = Array.isArray(sessionState.chats) ? sessionState.chats : [];
    const explicit = chat !== undefined && chat !== null;
    const wanted = explicit ? chat : sessionState.defaultChat;

    if (wanted === undefined || wanted === null || wanted === '') {
      if (forControl || explicit) {
        throw new Error(`session ${session} has no chat to target; pass chat from agents.watch`);
      }
      // A session with no chat is still observable; the scope records that.
      return { session, chat: null, sessionState, sessionEntry, chatState: null, chatEntry: null };
    }
    if (typeof wanted !== 'string' || !wanted.startsWith(CHAT_PREFIX)) {
      throw new Error(`chat must be an ${CHAT_PREFIX}<uuid> handle from agents.watch (got ${JSON.stringify(chat)})`);
    }

    const listed = chats.map((entry) => entry && entry.resource).filter(Boolean);
    if (!listed.includes(wanted)) {
      throw new Error(
        `chat ${wanted} is not one of ${session}'s chats (${listed.length ? listed.join(', ') : 'none listed'}); ` +
          `chatHandles from agents.watch lists them`,
      );
    }

    const chatEntry = await this.readChannel(wanted);
    const chatState = chatEntry.state || {};
    // Absence means full per the protocol; only an explicit other value refuses.
    if (forControl && chatState.interactivity !== undefined && chatState.interactivity !== 'full') {
      throw new Error(
        `chat ${wanted} has interactivity ${JSON.stringify(chatState.interactivity)}; ` +
          `the workshop only writes to a full-interactivity chat`,
      );
    }

    return { session, chat: wanted, sessionState, sessionEntry, chatState, chatEntry };
  }

  async send({ session, chat, text, mode, model, onTarget } = {}) {
    if (typeof text !== 'string' || text.trim().length === 0) throw new Error('text must be a non-empty string');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.#config.maxSendTextBytes) {
      throw new Error(`text is ${bytes} bytes; the cap is ${this.#config.maxSendTextBytes}`);
    }
    const requested = mode === undefined || mode === null ? 'auto' : mode;
    if (!['auto', 'steer', 'queue'].includes(requested)) {
      throw new Error(`mode must be auto, steer or queue (got ${JSON.stringify(mode)})`);
    }
    if (model !== undefined && (typeof model !== 'string' || !model.trim())) {
      throw new Error('model must be a non-empty string when present');
    }

    const target = await this.#resolveSessionChat({ session, chat, forControl: true });
    if (typeof onTarget === 'function') {
      onTarget({ host: this.#descriptor.id, session: target.session, chat: target.chat });
    }
    const activeTurnId = typeof target.chatState.activeTurn?.id === 'string' ? target.chatState.activeTurn.id : null;

    let kind;
    if (requested === 'steer') {
      // A steering message on an idle chat is retained by the host until some
      // future turn starts — that is a silent no-op, so it is refused here.
      if (!activeTurnId) {
        throw new Error(
          `mode "steer" needs an active turn in ${target.chat}, which is idle; use mode "auto" or "queue"`,
        );
      }
      kind = 'steering';
    } else if (requested === 'queue') {
      kind = 'queued';
    } else {
      kind = activeTurnId ? 'steering' : 'queued';
    }

    // A model is only ever carried by a message that starts a turn. A steering
    // message is injected into a turn already running on another model, so the
    // preference would be silently dropped — refused before anything is sent.
    let resolvedModel = null;
    if (model !== undefined) {
      if (kind === 'steering') {
        throw new Error(
          `model ${JSON.stringify(model)} cannot apply to a steering message: chat ${target.chat} has active turn ` +
            `${activeTurnId} already running; pass mode "queue" so the follow-up turn starts on the requested model`,
        );
      }
      const root = (await this.readChannel(ROOT)).state || {};
      const provider = target.sessionState.provider;
      const agent = Array.isArray(root.agents)
        ? root.agents.find((entry) => entry && entry.provider === provider)
        : null;
      if (!agent) {
        throw new Error(
          `cannot validate model ${JSON.stringify(model)}: the host root advertises no provider ${JSON.stringify(provider)}`,
        );
      }
      const models = Array.isArray(agent.models) ? agent.models : [];
      if (!models.length) {
        throw new Error(
          `cannot validate model ${JSON.stringify(model)}: provider ${JSON.stringify(provider)} advertises ` +
            'no model catalogue at the host root, so the selection cannot be verified',
        );
      }
      const resolved = resolveAdvertisedModel(models, model);
      resolvedModel = { requested: model, id: resolved.id, mapped: resolved.id !== model };
    }

    const handle = `pnd-${crypto.randomUUID()}`;
    const viewScope = chatScope(target.session, target.chat);
    const channelScope = [target.session, target.chat];
    const before = this.#headSeq();
    const cursor = cursorOf(before, viewScope);

    const message = {
      text,
      origin: { kind: 'user' },
      ...(resolvedModel ? { model: { id: resolvedModel.id } } : {}),
    };

    const result = await this.dispatch(target.chat, {
      type: 'chat/pendingMessageSet',
      kind,
      id: handle,
      message,
    });
    if (result.echoed && !result.rejected) {
      this.#pendingMeta.set(handle, { kind, turnId: kind === 'steering' ? activeTurnId : null, at: Date.now() });
      while (this.#pendingMeta.size > 512) this.#pendingMeta.delete(this.#pendingMeta.keys().next().value);
    }

    const modelReport = (reported, source) =>
      resolvedModel
        ? {
            ...resolvedModel,
            reported: reported ?? null,
            source,
            verified: reported === resolvedModel.id,
          }
        : undefined;

    const payload = {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      session: target.session,
      chat: target.chat,
      handle,
      mode: kind === 'steering' ? 'steer' : 'queue',
      clientSeq: result.clientSeq,
      cursor,
      ...(resolvedModel ? { model: resolvedModel } : {}),
    };

    if (!result.echoed) {
      const report = modelReport(null, 'none');
      return {
        ...payload,
        ...(report ? { model: report } : {}),
        state: 'unconfirmed',
        note:
          (result.error ||
            'the host did not echo the action in time; confirm with agents.watch before assuming anything happened') +
          (report ? `; model ${JSON.stringify(report.id)} is not verified` : ''),
      };
    }
    if (result.rejected) {
      const report = modelReport(null, 'none');
      return {
        ...payload,
        ...(report ? { model: report } : {}),
        state: 'rejected',
        rejectionReason: result.rejectionReason,
      };
    }

    // Correlation must be observed, never inferred from "the entry is gone".
    // `chat/pendingMessageRemoved` carries no origin: a user withdrawing the
    // message emits exactly the same removal, so removal alone proves nothing.
    //   1. chat/turnStarted.queuedMessageId === handle → started with its turnId
    //      (the only evidence of consumption the protocol offers)
    //   2. still listed in queuedMessages             → pending
    //   3. otherwise                                   → unconfirmed
    const correlate = () => {
      const events = this.#drain(before, channelScope, viewScope).events;
      const started = events.find(
        (event) =>
          event.channel === target.chat &&
          event.action &&
          event.action.type === 'chat/turnStarted' &&
          event.action.queuedMessageId === handle,
      );
      if (started) return { evidence: 'started', turnId: started.action.turnId, message: started.action.message };
      const removed = events.find(
        (event) =>
          event.channel === target.chat &&
          event.action &&
          event.action.type === 'chat/pendingMessageRemoved' &&
          event.action.id === handle &&
          (event.action.kind || 'queued') === kind,
      );
      return removed ? { evidence: 'removed' } : null;
    };

    const startedResult = async (evidence) => {
      if (!resolvedModel) return { ...payload, state: 'started', turnId: evidence.turnId };
      let reported = observedModelId(evidence.message);
      if (reported === null) {
        const state = (await this.readChannel(target.chat)).state || {};
        reported = turnMessageModel(state, evidence.turnId);
      }
      const report = modelReport(reported, 'turn-message');
      return {
        ...payload,
        state: 'started',
        turnId: evidence.turnId,
        model: report,
        ...(report.verified
          ? {}
          : {
              note:
                `model ${JSON.stringify(report.id)} was requested, but the started turn's message reports ` +
                `${reported === null ? 'no model selection' : JSON.stringify(reported)}; the model is NOT verified — ` +
                'inspect the turn in VS Code before relying on it',
            }),
      };
    };

    let evidence = correlate();
    if (evidence && evidence.evidence === 'started') {
      return await startedResult(evidence);
    }

    // Consumption can land while the state read below is in flight, so the
    // drain is repeated afterwards instead of trusting one snapshot of the ring.
    const after = (await this.readChannel(target.chat)).state || {};
    evidence = correlate() || evidence;
    if (evidence && evidence.evidence === 'started') {
      return await startedResult(evidence);
    }

    const queuedEntry = Array.isArray(after.queuedMessages)
      ? after.queuedMessages.find((entry) => entry && entry.id === handle)
      : null;
    if (queuedEntry) {
      const report = modelReport(observedModelId(queuedEntry.message), 'queued-message');
      return {
        ...payload,
        ...(report ? { model: report } : {}),
        state: 'pending',
        ...(kind === 'steering' && activeTurnId ? { turnId: activeTurnId } : {}),
        ...(report && !report.verified
          ? {
              note:
                `the queued message does not carry model ${JSON.stringify(report.id)} (reported ` +
                `${report.reported === null ? 'no model selection' : JSON.stringify(report.reported)}); ` +
                'the selection is NOT verified',
            }
          : {}),
      };
    }

    if (evidence && evidence.evidence === 'removed') {
      // A steering message is injected into the turn that was already running,
      // so its turn is known — but whether it was consumed or withdrawn is not,
      // because both produce the same removal.
      const report = modelReport(null, 'none');
      return {
        ...payload,
        ...(report ? { model: report } : {}),
        state: 'unconfirmed',
        ...(kind === 'steering' && activeTurnId ? { turnId: activeTurnId } : {}),
        note:
          'the pending entry was removed without a chat/turnStarted carrying this handle. ' +
          'Consumption is unknown: a user withdrawal produces the same removal, so it may have been ' +
          'consumed or withdrawn — check agents.watch' +
          (report ? `; model ${JSON.stringify(report.id)} is not verified` : ''),
      };
    }

    const report = modelReport(null, 'none');
    return {
      ...payload,
      ...(report ? { model: report } : {}),
      state: 'unconfirmed',
      ...(kind === 'steering' && activeTurnId ? { turnId: activeTurnId } : {}),
      note:
        'the pending message is not in chat state and no consumption was observed; check agents.watch' +
        (report ? `; model ${JSON.stringify(report.id)} is not verified` : ''),
    };
  }

  async cancel({ session, chat, turnId, pendingId, onTarget } = {}) {
    const wantsTurn = turnId !== undefined && turnId !== null;
    const wantsPending = pendingId !== undefined && pendingId !== null;
    if (wantsTurn && wantsPending) throw new Error('pass either turnId or pendingId, not both');
    const target = await this.#resolveSessionChat({ session, chat, forControl: true });
    if (typeof onTarget === 'function') {
      onTarget({ host: this.#descriptor.id, session: target.session, chat: target.chat });
    }
    const viewScope = chatScope(target.session, target.chat);
    const cursor = this.#cursorFor(viewScope);
    const activeTurnId = typeof target.chatState.activeTurn?.id === 'string' ? target.chatState.activeTurn.id : null;

    const payload = {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      session: target.session,
      chat: target.chat,
      cursor,
    };

    if (wantsPending) {
      // Any pending id present in live chat state, whoever submitted it — not
      // only a handle this agent minted. The kind must match or the host no-ops
      // the removal.
      const entry = (Array.isArray(target.chatState.queuedMessages) ? target.chatState.queuedMessages : []).find(
        (item) => item && item.id === pendingId,
      );
      if (!entry) {
        return {
          ...payload,
          cancelled: 'pending',
          pendingId,
          state: 'absent',
          ...(activeTurnId ? { turnId: activeTurnId } : {}),
          note: 'no pending message with that id; it was consumed or never accepted — cancel the turn instead if needed',
        };
      }

      // The remove must carry the entry's effective kind, or the host no-ops it.
      const kind = entry.kind === 'steering' ? 'steering' : 'queued';
      const result = await this.dispatch(target.chat, { type: 'chat/pendingMessageRemoved', kind, id: pendingId });

      return {
        ...payload,
        cancelled: 'pending',
        pendingId,
        clientSeq: result.clientSeq,
        ...outcomeOf(result),
      };
    }

    if (!activeTurnId) throw new Error(`${target.chat} has no active turn; nothing to cancel`);
    if (wantsTurn && activeTurnId !== turnId) {
      throw new Error(`turnId ${turnId} is not the active turn ${activeTurnId} in ${target.chat}`);
    }

    // duration is producer-supplied and opaque; we send 0 and never compute it
    // from timestamps.
    const result = await this.dispatch(target.chat, { type: 'chat/turnCancelled', turnId: activeTurnId, duration: 0 });
    const cancelled = {
      ...payload,
      cancelled: 'turn',
      turnId: activeTurnId,
      clientSeq: result.clientSeq,
    };
    if (!result.echoed || result.rejected) return { ...cancelled, ...outcomeOf(result) };

    // An echo is not a cancellation: VS Code echoes an inactive-turn cancel
    // without a rejection and does nothing, so the outcome is settled from
    // state — never from the echo.
    const after = (await this.readChannel(target.chat)).state || {};
    const turns = Array.isArray(after.turns) ? after.turns : [];
    if (turns.some((turn) => turn && turn.id === activeTurnId && turn.state === 'cancelled')) {
      return { ...cancelled, state: 'confirmed' };
    }
    if (!after.activeTurn) {
      return {
        ...cancelled,
        state: 'unconfirmed',
        note: 'the turn is no longer active but the host recorded no cancellation; it may have finished on its own',
      };
    }
    return {
      ...cancelled,
      state: 'unconfirmed',
      note: 'the host accepted the cancellation but the turn is still active; verify with agents.watch',
    };
  }

  // ---------- control: decide one pending tool call ----------

  // Approve or deny ONE tool call that the live host currently parks in a
  // confirmation state. Everything the decision needs is read immediately before
  // the dispatch and re-read afterwards, because the echo only says the host
  // accepted a frame — it never proves what happened to the call.
  async approve({ session, chat, toolCallId, decision, reason, reasonMessage, selectedOptionId, onTarget } = {}) {
    if (decision !== 'approve' && decision !== 'deny') {
      throw new Error(`decision must be "approve" or "deny" (got ${JSON.stringify(decision)})`);
    }
    if (decision === 'approve' && (reason !== undefined || reasonMessage !== undefined)) {
      throw new Error('an approval takes no reason; pass them only with decision "deny"');
    }
    if (reason !== undefined && reason !== 'denied' && reason !== 'skipped') {
      throw new Error(`reason must be "denied" or "skipped" (got ${JSON.stringify(reason)})`);
    }
    if (reasonMessage !== undefined && (typeof reasonMessage !== 'string' || !reasonMessage.trim())) {
      throw new Error('reasonMessage must be a non-empty string when present');
    }

    const target = await this.#resolveSessionChat({ session, chat, forControl: true });
    if (typeof onTarget === 'function') {
      onTarget({ host: this.#descriptor.id, session: target.session, chat: target.chat });
    }
    const viewScope = chatScope(target.session, target.chat);
    const cursor = this.#cursorFor(viewScope);
    const base = {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      session: target.session,
      chat: target.chat,
      decision,
      cursor,
    };

    const candidates = mergePending([], target.sessionState, target.chat).filter(
      (entry) => entry.kind === 'approval',
    );

    if (!candidates.length) {
      return {
        ...base,
        state: 'absent',
        note:
          'no pending tool-call confirmation is published for this chat; ' +
          'a session-level aggregate that the host does not publish is a gap in discovery, not evidence that nothing is waiting',
        discovery: target.sessionState && Array.isArray(target.sessionState.inputNeeded) ? 'inputNeeded' : 'chat-parts',
      };
    }

    if (toolCallId === undefined || toolCallId === null) {
      if (candidates.length > 1) {
        throw new Error(
          `this chat has ${candidates.length} pending confirmations; pass toolCallId to name exactly one ` +
            `(${candidates.map((entry) => entry.toolCallId).join(', ')})`,
        );
      }
      toolCallId = candidates[0].toolCallId;
    }
    if (typeof toolCallId !== 'string' || !toolCallId) {
      throw new Error('toolCallId must be a non-empty string');
    }

    const candidate = candidates.find((entry) => entry.toolCallId === toolCallId);
    if (!candidate) {
      return {
        ...base,
        toolCallId,
        state: 'absent',
        candidates: candidates.map((entry) => ({
          toolCallId: entry.toolCallId,
          turnId: entry.turnId,
          displayName: entry.displayName,
          confirmation: entry.confirmation,
        })),
        note: 'that tool call is not among the pending confirmations this chat publishes',
      };
    }
    if (candidate.confirmation === 'result') {
      throw new Error(
        `tool call ${toolCallId} is waiting for RESULT confirmation; that is chat/toolCallResultConfirmed, ` +
          'which this phase does not send',
      );
    }

    // Live proof, in the exact session+chat+turn: the tool call must still be
    // parked in `pending-confirmation` in the chat's own state.
    const live = findToolCall(target.chatState, candidate.turnId, toolCallId);
    if (!live) {
      return {
        ...base,
        toolCallId,
        turnId: candidate.turnId,
        state: 'absent',
        note: 'the host no longer exposes this tool call in live chat state; nothing was dispatched',
      };
    }
    if (live.status !== 'pending-confirmation') {
      return {
        ...base,
        toolCallId,
        turnId: candidate.turnId,
        state: 'absent',
        observed: { status: live.status, ...(live.confirmed ? { confirmed: live.confirmed } : {}), ...(live.reason ? { reason: live.reason } : {}) },
        note: `the tool call is ${JSON.stringify(live.status)}, not pending-confirmation; nothing was dispatched`,
      };
    }

    const offered = Array.isArray(live.options) ? live.options.map((option) => option && option.id).filter(Boolean) : [];
    if (offered.length && (selectedOptionId === undefined || selectedOptionId === null)) {
      throw new Error(
        `this confirmation offers ${offered.length} option(s) (${offered.join(', ')}); ` +
          'pass selectedOptionId — a plain approve/deny would pick one for you',
      );
    }
    if (selectedOptionId !== undefined && selectedOptionId !== null && !offered.includes(selectedOptionId)) {
      throw new Error(`selectedOptionId ${JSON.stringify(selectedOptionId)} is not one of ${offered.join(', ') || '(none offered)'}`);
    }

    const turnId = candidate.turnId;
    const action =
      decision === 'approve'
        ? {
            type: 'chat/toolCallConfirmed',
            turnId: candidate.turnId,
            toolCallId,
            approved: true,
            confirmed: 'user-action',
            ...(selectedOptionId ? { selectedOptionId } : {}),
          }
        : {
            type: 'chat/toolCallConfirmed',
            turnId: candidate.turnId,
            toolCallId,
            approved: false,
            reason: reason || 'denied',
            ...(reasonMessage ? { reasonMessage } : {}),
            ...(selectedOptionId ? { selectedOptionId } : {}),
          };

    const result = await this.dispatch(target.chat, action);
    const payload = { ...base, toolCallId, turnId, clientSeq: result.clientSeq };

    if (!result.echoed) {
      return {
        ...payload,
        state: 'unconfirmed',
        note:
          result.error ||
          'the host did not echo the decision in time; read agents.watch before assuming anything happened',
      };
    }
    if (result.rejected) return { ...payload, state: 'rejected', rejectionReason: result.rejectionReason };

    // Settled from state. A bounded number of reads, never a poll loop, and no
    // second dispatch: AHP does not dedupe a repeated decision.
    const reads = Math.max(1, this.#config.approveVerifyReads);
    let observed = null;
    for (let attempt = 0; attempt < reads; attempt += 1) {
      if (attempt > 0) await delay(this.#config.approveVerifyDelayMs);
      const after = (await this.readChannel(target.chat)).state || {};
      observed = observeToolCall(after, candidate.turnId, toolCallId);
      if (!observed.pending) break;
    }

    return { ...payload, ...classifyDecision(decision, reason || 'denied', observed) };
  }

  // ---------- creation: one new empty session on an existing host ----------
  //
  // The client chooses the session URI, so the request already carries the only
  // identity this protocol offers. That makes it a reconciliation key and
  // nothing more: `requestedSession` is an observed handle only after a
  // subscribe snapshot names it and the state matches the request. Exactly one
  // createSession frame is ever sent — VS Code answers a duplicate same-URI
  // create rather than refusing it, so a retry would be a second session.
  async create({ workspace, provider, model, mode, approval, worktree } = {}) {
    if (typeof provider !== 'string' || !provider) {
      throw new Error(`provider must be a non-empty string (got ${JSON.stringify(provider)})`);
    }
    if (approval !== undefined && !['manual', 'assisted', 'allowAll'].includes(approval)) {
      throw new Error(`approval must be manual, assisted or allowAll (got ${JSON.stringify(approval)})`);
    }
    if (model !== undefined && (typeof model !== 'string' || !model)) throw new Error('model must be a non-empty string');
    if (mode !== undefined && (typeof mode !== 'string' || !mode)) throw new Error('mode must be a non-empty string');
    if (worktree !== undefined && typeof worktree !== 'boolean') {
      throw new Error(`worktree must be a boolean (got ${worktree === null ? 'null' : typeof worktree})`);
    }

    const workspacePath = assertWorkspacePath(workspace);

    await this.ensure();
    const workingDirectory = fileUriOf(workspacePath, this.#pathStyle);

    const root = (await this.readChannel(ROOT)).state || {};
    const offered = Array.isArray(root.agents)
      ? root.agents.map((entry) => entry && entry.provider).filter(Boolean)
      : [];
    if (!offered.includes(provider)) {
      throw new Error(
        offered.length
          ? `${this.#descriptor.id} does not offer provider ${JSON.stringify(provider)}; advertised: ${offered.join(', ')}`
          : `${this.#descriptor.id} advertises no agent providers at its root; refusing to create a session`,
      );
    }
    this.#assertCreateCapacity();

    // config is the only preference path, so its schema decides what may be
    // sent. A read-only resolve is optional when nothing is requested: a host
    // that cannot resolve defaults still creates a session from its own values.
    let resolved;
    try {
      resolved = await this.request('resolveSessionConfig', { channel: ROOT, provider, workingDirectory });
    } catch (e) {
      if (model !== undefined || mode !== undefined || approval !== undefined || worktree !== undefined) {
        throw new Error(
          `cannot resolve the host's configuration schema for ${provider}, so ${[[model, 'model'], [mode, 'mode'], [approval, 'approval'], [worktree, 'worktree']].filter(([value]) => value !== undefined).map(([, name]) => name).join('/')} cannot be validated: ${this.redact(e.message)}`,
        );
      }
      resolved = { schema: null, values: null, error: this.redact(e.message) };
    }
    const built = buildConfig({
      schema: resolved && resolved.schema ? resolved.schema : null,
      values: resolved && resolved.values ? resolved.values : null,
      model,
      mode,
      approval,
      worktree,
    });

    const requestedSession = `${SESSION_PREFIX}${crypto.randomUUID()}`;
    const progressToken = crypto.randomUUID();

    const rpc = this.#rpc;
    if (!rpc) throw new Error('the host connection closed before createSession could be sent');

    let failure = null;
    try {
      // No `Host.request` here on purpose: that path resends after a close.
      await rpc.createSession(
        {
          channel: requestedSession,
          provider,
          workingDirectories: [workingDirectory],
          ...(built.config ? { config: built.config } : {}),
          progressToken,
        },
        { timeoutMs: this.#config.createTimeoutMs },
      );
    } catch (e) {
      failure = e;
    }

    const payload = {
      host: this.#descriptor.id,
      protocolVersion: this.#protocolVersion || undefined,
      requestId: progressToken,
      requestedSession,
      provider,
      workspace: workspacePath,
      permissionNote: PERMISSION_NOTE,
      workspaceTrust: 'not-observed',
      ...(built.requested.length ? { requestedPreferences: built.requested } : {}),
    };

    const failureView = failure
      ? { error: { code: failure.code, message: this.redact(failure.message) } }
      : {};
    const ambiguous = failure && failure.rpc !== 'error';

    // A host that answered with an error created nothing; that is a fact, not an
    // ambiguity, and reconciling it would invent a session.
    if (failure && !ambiguous) {
      return {
        ...payload,
        state: 'rejected',
        ready: false,
        evidence: 'none',
        ...failureView,
        note: 'the host answered createSession with an error, so this call created no session',
      };
    }

    // Reading the requested channel is the only reconciliation the protocol
    // offers, and it is a read. Nothing below can send a second create.
    let entry = null;
    let readError = null;
    try {
      entry = await this.readChannel(requestedSession);
    } catch (e) {
      readError = e;
    }

    if (!entry) {
      return {
        ...payload,
        state: 'unconfirmed',
        ready: false,
        evidence: 'none',
        ...failureView,
        note:
          `${ambiguous ? 'createSession did not answer conclusively' : 'createSession returned'} and ` +
          `${requestedSession} could not be read (${this.redact(readError.message)}). A real session may exist: ` +
          'check agents.sessions before retrying — a second call creates a second session. Nothing was retried here.',
      };
    }

    const observed = entry.state || {};
    const observedPaths = (Array.isArray(observed.workingDirectories) ? observed.workingDirectories : [])
      .map((uri) => nativePath(uri, this.#pathStyle))
      .filter(Boolean);
    const observedIdentity = Boolean(
      observed.provider || observed.lifecycle || Array.isArray(observed.chats) || Array.isArray(observed.inputNeeded),
    );
    const defaultChat = typeof observed.defaultChat === 'string' && observed.defaultChat ? observed.defaultChat : null;

    const problems = [];
    if (entry.resource !== requestedSession) {
      problems.push(`the host reported session ${JSON.stringify(entry.resource)} instead of the requested URI`);
    } else if (typeof observed.resource === 'string' && observed.resource !== requestedSession) {
      problems.push(`the session state names ${JSON.stringify(observed.resource)} instead of the requested URI`);
    }
    if (!observedIdentity) {
      problems.push('the host returned no session state for it');
    } else {
      if (observed.provider !== provider) {
        problems.push(`it runs provider ${JSON.stringify(observed.provider)}, not ${JSON.stringify(provider)}`);
      }
      const wanted = compareKey(workspacePath, this.#pathStyle);
      if (!observedPaths.some((path) => compareKey(path, this.#pathStyle) === wanted)) {
        problems.push(
          `its working directories (${observedPaths.join(', ') || 'none observed'}) do not include ${JSON.stringify(workspacePath)}`,
        );
      }
      if (!defaultChat) problems.push('it exposes no default chat');
    }

    if (problems.length) {
      return {
        ...payload,
        state: 'unconfirmed',
        ready: false,
        evidence: observedIdentity ? 'partial' : 'none',
        ...(observedIdentity ? { session: requestedSession } : {}),
        ...(observedIdentity && defaultChat ? { chat: defaultChat } : {}),
        ...(observedPaths.length ? { paths: observedPaths } : {}),
        ...failureView,
        note:
          `${ambiguous ? 'createSession did not answer conclusively' : 'createSession answered'}: ` +
          `${problems.join('; ')}. ` +
          `${ambiguous ? 'A real session may exist: check agents.sessions before retrying — a second call creates a second session. ' : ''}` +
          'Nothing was retried.',
      };
    }

    let lifecycle = typeof observed.lifecycle === 'string' ? observed.lifecycle : null;
    const evidence = ambiguous ? 'snapshot-after-ambiguity' : 'snapshot';

    // Identity and lifecycle are separate observations. A provider-deferred
    // session remains creating until its first send materializes it, so ready is
    // not a permission to send. Only observed creation failure blocks control.
    const deadline = Date.now() + this.#config.createReadyTimeoutMs;
    let pollError = null;
    while (lifecycle === 'creating' && Date.now() < deadline) {
      await delay(this.#config.createReadyPollMs);
      try {
        const next = (await this.readChannel(requestedSession)).state || {};
        if (typeof next.lifecycle === 'string') lifecycle = next.lifecycle;
      } catch (e) {
        pollError = this.redact(e.message);
        break;
      }
    }

    if (lifecycle === 'failed') {
      return {
        ...payload,
        state: 'rejected',
        ready: false,
        evidence,
        session: requestedSession,
        chat: defaultChat,
        lifecycle,
        paths: observedPaths,
        ...failureView,
        note: 'the host created the session and reported lifecycle "failed" — that is a real observed failure, not a success',
      };
    }

    let chatState;
    try {
      chatState = (await this.readChannel(defaultChat)).state || {};
    } catch (e) {
      return {
        ...payload,
        state: 'unconfirmed',
        ready: false,
        evidence: 'partial',
        session: requestedSession,
        chat: defaultChat,
        lifecycle: lifecycle || undefined,
        paths: observedPaths,
        ...failureView,
        note: `the session exists, but its default chat ${defaultChat} could not be read (${this.redact(e.message)}), so emptiness is unproven`,
      };
    }
    if (!chatIsEmpty(chatState)) {
      return {
        ...payload,
        state: 'unconfirmed',
        ready: false,
        evidence: 'partial',
        session: requestedSession,
        chat: defaultChat,
        empty: false,
        lifecycle: lifecycle || undefined,
        paths: observedPaths,
        ...failureView,
        note: 'the session exists, but its default chat already holds a turn or queued input, so it is not a new empty session',
      };
    }

    const configuration = observedConfiguration(observed);
    const notes = [];
    if (ambiguous) {
      notes.push(
        `createSession did not answer conclusively (${failure.code || 'no code'}); the session was then observed at ${requestedSession}. Nothing was retried`,
      );
    }
    if (resolved && resolved.error) {
      notes.push(`the host's resolved defaults could not be read (${resolved.error}); no config was sent`);
    }
    const unobserved = built.requested.filter((key) =>
      key === 'approval' ? !(configuration && configuration.approvalValue) : !(configuration && configuration[key]),
    );
    if (unobserved.length) {
      notes.push(
        `requested ${unobserved.join('/')} is not reported in SessionState.config.values, so it is not claimed as applied`,
      );
    }
    // A host may accept a preference and still resolve it differently (fallback,
    // clamp). Saying so is the difference between "asked" and "applied".
    const observedValues = observed.config && observed.config.values ? observed.config.values : null;
    for (const entry of built.applied) {
      const actual = observedValues ? observedValues[entry.key] : undefined;
      if (typeof actual === 'string' && actual !== entry.value) {
        notes.push(
          `requested ${entry.preference} ${JSON.stringify(entry.value)} but the host reports ${entry.key} ${JSON.stringify(actual)}`,
        );
      }
    }
    // A requested model is never merely noted: it must be observed on the new
    // session exactly as requested, or the session is not confirmed on it (#105).
    const appliedModel = built.applied.find((entry) => entry.preference === 'model') || null;
    const reportedModel =
      appliedModel && observedValues && typeof observedValues[appliedModel.key] === 'string' && observedValues[appliedModel.key]
        ? observedValues[appliedModel.key]
        : null;
    const modelVerification = appliedModel
      ? {
          requested: appliedModel.value,
          property: appliedModel.key,
          reported: reportedModel,
          verified: reportedModel === appliedModel.value,
        }
      : undefined;
    // Worktree isolation is verified the same way: a host that silently ignored
    // `worktree: false` and opened a worktree must not answer confirmed (#107).
    const appliedWorktree = built.applied.find((entry) => entry.preference === 'worktree') || null;
    const rawWorktreeValue = appliedWorktree && observedValues ? observedValues[appliedWorktree.key] : undefined;
    const reportedWorktreeValue =
      typeof rawWorktreeValue === 'string' || typeof rawWorktreeValue === 'boolean' ? rawWorktreeValue : null;
    const worktreeVerification = appliedWorktree
      ? {
          requested: worktree,
          property: appliedWorktree.key,
          value: appliedWorktree.value,
          reported: reportedWorktreeValue,
          verified: reportedWorktreeValue === appliedWorktree.value,
        }
      : undefined;
    const creationBase = {
      ...payload,
      evidence,
      session: requestedSession,
      chat: defaultChat,
      empty: true,
      ...(lifecycle ? { lifecycle } : {}),
      paths: observedPaths,
      cursor: cursorOf(this.#headSeq(), chatScope(requestedSession, defaultChat)),
      ...(configuration ? { configuration } : {}),
      ...(modelVerification ? { model: modelVerification } : {}),
      ...(worktreeVerification ? { worktree: worktreeVerification } : {}),
    };
    if (modelVerification && !modelVerification.verified) {
      return {
        ...creationBase,
        state: 'unconfirmed',
        ready: false,
        note:
          `model ${JSON.stringify(modelVerification.requested)} was requested and sent as ${modelVerification.property}, ` +
          `but SessionState.config.values reports ${reportedModel === null ? 'no model value' : JSON.stringify(reportedModel)}: ` +
          'the model is NOT verified, so this session is not confirmed on the requested model. ' +
          'The session exists at the returned handles — do not use it as the requested model. Nothing was retried.' +
          (notes.length ? ` (${notes.join('; ')})` : ''),
      };
    }
    if (worktreeVerification && !worktreeVerification.verified) {
      return {
        ...creationBase,
        state: 'unconfirmed',
        ready: false,
        note:
          `worktree ${JSON.stringify(worktreeVerification.requested)} was requested and sent as ` +
          `${worktreeVerification.property}=${JSON.stringify(worktreeVerification.value)}, ` +
          `but SessionState.config.values reports ${reportedWorktreeValue === null ? 'no value' : JSON.stringify(reportedWorktreeValue)}: ` +
          'the isolation is NOT verified, so this session is not confirmed to work in the workspace folder. ' +
          'The session exists at the returned handles — do not assume it works on the current branch. Nothing was retried.' +
          (notes.length ? ` (${notes.join('; ')})` : ''),
      };
    }
    if (lifecycle !== 'ready') {
      notes.push(
        `lifecycle is ${JSON.stringify(lifecycle)}: the provider backing is deferred until the first turn. ` +
          'The first queued send materializes it and session/ready arrives during that turn; agents.send is allowed now. ' +
          `No active client or editor action is required${
          pollError ? ` (readiness polling stopped: ${pollError})` : ''
        }`,
      );
    }

    return {
      ...creationBase,
      state: 'confirmed',
      ready: lifecycle === 'ready',
      // At this point the host's own provisional predicate is satisfied:
      // lifecycle creating + no active turn + no retained/queued input.
      provisional: lifecycle === 'creating',
      ...(notes.length ? { note: notes.join('; ') } : {}),
    };
  }

  // One watcher sees one session (plus its chat) or the host root — never
  // another session's or sibling chat's traffic that happens to share the
  // connection. Snapshots advance `lastSeq` without recording a ring entry, so
  // the head is the larger of the two: a cursor must never move backwards.
  #headSeq() {
    const tail = this.#ring.length ? this.#ring[this.#ring.length - 1].seq : 0;
    const seen = this.#rpc ? this.#rpc.lastSeq : 0;
    return Math.max(tail, seen);
  }

  #cursorFor(viewScope) {
    return cursorOf(this.#headSeq(), viewScope);
  }

  #drain(sinceSeq, scope, viewScope) {
    const headSeq = this.#headSeq();

    if (sinceSeq === null) {
      return { events: [], cursor: cursorOf(headSeq, viewScope), truncated: false };
    }

    // Truncation is about eviction of in-scope events, not about gaps: a replay
    // reports only the subscribed channels, so serverSeq legitimately skips
    // while the tail is still complete for them.
    const truncated = scope.some((channel) => (this.#evictedByChannel.get(channel) || 0) > sinceSeq);
    const events = this.#ring
      .filter((entry) => entry.seq > sinceSeq && scope.includes(entry.channel))
      .map((entry) => ({
        seq: entry.seq,
        at: entry.at,
        channel: entry.channel,
        action: entry.action,
        ...(entry.origin ? { origin: entry.origin } : {}),
        ...(entry.rejectionReason ? { rejectionReason: entry.rejectionReason } : {}),
      }));

    return { events, cursor: cursorOf(headSeq, viewScope), truncated };
  }

  describeError(error) {
    const described = { message: this.redact(error && error.message ? error.message : String(error)) };
    if (error && error.code !== undefined) described.code = error.code;
    const supported = error && error.data && error.data.supportedVersions;
    if (Array.isArray(supported)) described.supportedVersions = supported.map(String);
    return described;
  }

  #discard() {
    const rpc = this.#rpc;
    this.#rpc = null;
    this.#token = null;
    if (rpc) rpc.close();
  }

  async dispose() {
    const rpc = this.#rpc;
    const channels = this.#subscribedChannels();
    this.#rpc = null;
    if (!rpc) {
      this.#token = null;
      this.#channelStates.clear();
      return;
    }
    for (const uri of channels) {
      try {
        await rpc.request('unsubscribe', { channel: uri }, { timeoutMs: 500 });
      } catch {
        /* the host may already be gone; closing is what matters */
      }
    }
    rpc.close();
    this.#token = null;
    this.#channelStates.clear();
    this.#ring = [];
    this.#pendingMeta.clear();
  }
}
