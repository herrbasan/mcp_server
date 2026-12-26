// Agent Host Protocol client.
//
// Observation: discover local hosts, read root/session/chat channel state, and
// drain the raw action stream — including a stable `task` projection that says
// whether a delegated turn is active, pending, terminal or unknown.
//
// Control: instruct or steer an EXISTING chat (agents.send), cancel a turn or a
// pending message (agents.cancel), and decide ONE parked tool call
// (agents.approve). Every write is one `dispatchAction` notification carrying
// one of four chat actions — pendingMessageSet, pendingMessageRemoved,
// turnCancelled, toolCallConfirmed. Creation (agents.create) is the one mutation
// that is a request instead of a dispatch: the client names a fresh session URI,
// the host creates the session and its default chat, and nothing else. No host
// file, terminal or automation is touched: those methods are not implemented in
// the RPC layer, which refuses anything outside its whitelists.
//
// The /agents board and its SSE stream live beside the tools and share the same
// host connections, so there is one watch budget and one view of each session.

import { getLogger } from '../../utils/logger.js';
import { configure, discover, selectHosts, hostFor, disposeAll } from './hosts.js';
import { projectSessionSummary } from './project.js';
import { redactUrls } from './redact.js';
import { initBoard, shutdownBoard } from './board.js';
import { initAgentsUi } from './ui-api.js';

const logger = getLogger();

const PHASE_PRIORITY = { 'input-needed': 0, 'in-progress': 1, error: 2, unknown: 3, idle: 4 };

let uiRegistered = false;

export async function init(context) {
  const raw = (context && context.config && context.config.agents && context.config.agents.agents) || {};
  const settings = configure(raw);

  initBoard(context);
  uiRegistered = initAgentsUi(context);

  logger.info(
    `Agents (AHP) initialized: observation, chat control, approvals${uiRegistered ? ', board' : ''}`,
    null,
    'Agent:agents',
  );
  return {
    status: 'initialized',
    observation: true,
    control: true,
    approvals: true,
    board: uiRegistered,
    maxWatchedSessions: settings.maxWatchedSessions,
  };
}

export async function shutdown() {
  await shutdownBoard();
  await disposeAll();
}

// ---------- tool handlers ----------

export async function agents_endpoints() {
  try {
    const { descriptors, problems } = discover();
    const warnings = summariseProblems(problems);

    if (descriptors.length === 0) {
      return ok({
        hosts: [],
        note: 'no local agent host is registered for this user; the editor must be VS Code with agent hosting enabled',
        warnings,
      });
    }

    const reported = [];
    for (const descriptor of descriptors) {
      const host = hostFor(descriptor);
      try {
        reported.push(await host.health());
      } catch (e) {
        reported.push({
          host: descriptor.id,
          product: descriptor.product,
          pid: descriptor.pid,
          transport: descriptor.transport.kind,
          status: 'unreachable',
          error: host.describeError(e),
        });
      }
    }
    return ok({ hosts: reported, warnings });
  } catch (e) {
    return fail(redactUrls(e.message));
  }
}

export async function agents_sessions(args) {
  let host = null;
  try {
    const options = args || {};
    const limit = options.limit === undefined ? 20 : options.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error(`limit must be an integer between 1 and 100 (got ${JSON.stringify(options.limit)})`);
    }

    const { descriptors } = discover();
    if (descriptors.length === 0) {
      return ok({ hosts: [], scanned: 0, matched: 0, returned: 0, sessions: [], note: 'no local agent host is registered' });
    }

    const selected = selectHosts(descriptors, options.host);
    const hostReports = [];
    const projected = [];
    let scanned = 0;
    let failures = 0;

    for (const descriptor of selected) {
      host = hostFor(descriptor);
      try {
        const items = await host.listSessions();
        scanned += items.length;
        hostReports.push({ host: descriptor.id, status: 'live', sessions: items.length });
        for (const summary of items) {
          projected.push(projectSessionSummary(summary, { host: descriptor.id, pathStyle: host.pathStyle }));
        }
      } catch (e) {
        failures += 1;
        hostReports.push({ host: descriptor.id, status: 'unreachable', error: host.describeError(e) });
      }
    }

    if (failures === selected.length) {
      const detail = hostReports.map((r) => `${r.host}: ${errorText(r.error)}`).join('; ');
      throw new Error(`every selected host failed: ${detail}`);
    }

    const matched = projected.filter((session) => {
      if (!options.includeArchived && session.flags.archived) return false;
      if (!options.includeIdle && session.phase === 'idle') return false;
      return true;
    });

    matched.sort((a, b) => {
      const byPhase = PHASE_PRIORITY[a.phase] - PHASE_PRIORITY[b.phase];
      if (byPhase !== 0) return byPhase;
      return String(b.modifiedAt || '').localeCompare(String(a.modifiedAt || ''));
    });

    const sessions = matched.slice(0, limit);
    const payload = { hosts: hostReports, scanned, matched: matched.length, returned: sessions.length, sessions };
    const text = JSON.stringify(payload);
    for (const report of hostReports) {
      const known = hostsById(report.host);
      if (known) known.assertClean(text);
    }
    return okText(text, { ui: boardUi({}) });
  } catch (e) {
    return fail(host ? host.redact(e.message) : redactUrls(e.message));
  }
}

export async function agents_watch(args) {
  let host = null;
  try {
    const options = args || {};
    if (options.full !== undefined && typeof options.full !== 'boolean') {
      throw new Error(`full must be a boolean when present (got ${JSON.stringify(options.full)})`);
    }
    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    // Compact by default (#102): status, active turn, task verdict and pending
    // approvals only. The transcript and raw event tail are opt-in via full:true.
    const payload = await host.watch({
      session: options.session,
      chat: options.chat,
      since: options.since,
      turnId: options.turnId,
      pendingId: options.pendingId,
      view: options.full === true ? 'full' : 'compact',
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text, {
      ui: boardUi({
        host: descriptor.id,
        session: payload.session && payload.session.session,
        chat: payload.chat && payload.chat.chat,
      }),
    });
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

export async function agents_pending(args) {
  let host = null;
  try {
    const options = args || {};
    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    const payload = await host.pending({
      session: options.session,
      chat: options.chat,
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text, {
      ui: boardUi({ host: descriptor.id, session: payload.session, chat: payload.chat }),
    });
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

export async function agents_events(args) {
  let host = null;
  try {
    const options = args || {};
    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    const payload = await host.feed({
      session: options.session,
      chat: options.chat,
      since: options.since,
      turnId: options.turnId,
      pendingId: options.pendingId,
      diagnostics: options.diagnostics === true,
      limit: options.limit,
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text);
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

export async function agents_send(args) {
  let host = null;
  try {
    const options = args || {};
    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    const payload = await host.send({
      session: options.session,
      chat: options.chat,
      text: options.text,
      mode: options.mode,
      model: options.model,
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text, { ui: boardUi({ host: descriptor.id, session: payload.session, chat: payload.chat }) });
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

export async function agents_cancel(args) {
  let host = null;
  try {
    const options = args || {};
    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    const payload = await host.cancel({
      session: options.session,
      chat: options.chat,
      turnId: options.turnId,
      pendingId: options.pendingId,
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text, { ui: boardUi({ host: descriptor.id, session: payload.session, chat: payload.chat }) });
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

export async function agents_approve(args) {
  let host = null;
  try {
    const options = args || {};
    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    const payload = await host.approve({
      session: options.session,
      chat: options.chat,
      toolCallId: options.toolCallId,
      decision: options.decision,
      reason: options.reason,
      reasonMessage: options.reasonMessage,
      selectedOptionId: options.selectedOptionId,
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text, {
      ui: boardUi({
        host: descriptor.id,
        session: payload.session,
        chat: payload.chat,
        approve: payload.toolCallId,
      }),
    });
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

// Strict key set: an ignored argument (a permission preference, a title) would
// be a silent lie about what was asked for, so unknown keys are refused.
const CREATE_KEYS = new Set(['host', 'workspace', 'provider', 'model', 'mode', 'approval', 'worktree']);

export async function agents_create(args) {
  let host = null;
  try {
    const options = args || {};
    const unknown = Object.keys(options).filter((key) => !CREATE_KEYS.has(key));
    if (unknown.length) {
      throw new Error(
        `unknown argument ${unknown.map((key) => JSON.stringify(key)).join(', ')} ` +
          `(accepted: ${[...CREATE_KEYS].join(', ')})`,
      );
    }
    if (typeof options.workspace !== 'string' || !options.workspace) {
      throw new Error('workspace must be one absolute folder path');
    }
    if (typeof options.provider !== 'string' || !options.provider) {
      throw new Error('provider must name one of the host\'s advertised agent providers');
    }

    const { descriptors } = discover();
    if (descriptors.length === 0) throw new Error('no local agent host is registered');

    const descriptor = selectHosts(descriptors, options.host)[0];
    host = hostFor(descriptor);

    const payload = await host.create({
      workspace: options.workspace,
      provider: options.provider,
      model: options.model,
      mode: options.mode,
      approval: options.approval,
      worktree: options.worktree,
    });
    const text = JSON.stringify(payload);
    host.assertClean(text);
    return okText(text, {
      ui: boardUi({ host: descriptor.id, session: payload.session, chat: payload.chat }),
    });
  } catch (e) {
    if (!host) return fail(redactUrls(e.message));
    return fail(errorText(host.describeError(e)));
  }
}

// ---------- internals ----------

function hostsById(id) {
  const descriptor = discover().descriptors.find((entry) => entry.id === id);
  return descriptor ? hostFor(descriptor) : null;
}

function boardUi({ host, session, chat, approve }) {
  const query = new URLSearchParams();
  if (host) query.set('host', host);
  if (session) query.set('session', session);
  if (chat) query.set('chat', chat);
  if (approve) query.set('approve', approve);
  const search = query.toString();
  return {
    label: 'Open agents board',
    url: `/agents${search ? `?${search}` : ''}`,
    mode: 'preview',
  };
}

function summariseProblems(problems) {
  if (!problems.length) return undefined;
  const byReason = {};
  for (const problem of problems) byReason[problem.reason] = (byReason[problem.reason] || 0) + 1;
  return byReason;
}

function errorText(described) {
  if (!described || !described.message) return 'unknown error';
  const supported = described.supportedVersions
    ? ` (host supports ${described.supportedVersions.join(', ')})`
    : '';
  return `${described.message}${supported}`;
}

function ok(payload) {
  return okText(JSON.stringify(payload));
}

function okText(text, extra = {}) {
  return { content: [{ type: 'text', text }], isError: false, ...extra };
}

function fail(message) {
  return { content: [{ type: 'text', text: `agents: ${message}` }], isError: true };
}
