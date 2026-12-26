// Projection of AHP channel state into the workshop's neutral vocabulary.
//
// Neutral here means: the tool surface and its envelope fields are ours; the
// protocol payload rides verbatim. Nothing in this file invents a second event
// vocabulary, and nothing trusts a summary projection for a full count.

const STATUS = {
  IDLE: 1,
  ERROR: 2,
  IN_PROGRESS: 8,
  INPUT_NEEDED: 24,
  IS_READ: 32,
  IS_ARCHIVED: 64,
};

const TITLE_MAX = 120;
const QUEUED_TEXT_MAX = 200;
const TURNS_MAX = 20;
const CHAT_HANDLES_MAX = 20;
const TRANSCRIPT_MAX = 12;

// InputNeeded (24) includes the InProgress bit, so it must be tested first.
export function phaseOf(status) {
  if (typeof status !== 'number' || !Number.isFinite(status)) return 'unknown';
  if ((status & STATUS.INPUT_NEEDED) === STATUS.INPUT_NEEDED) return 'input-needed';
  if (status & STATUS.IN_PROGRESS) return 'in-progress';
  if (status & STATUS.ERROR) return 'error';
  if (status & STATUS.IDLE) return 'idle';
  return 'unknown';
}

// StringOrMarkdown carries either a plain string or `{markdown}`. Anything else
// is not text this projection is willing to invent.
export function plainText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.markdown === 'string') return value.markdown;
  return undefined;
}

const TOOL_INPUT_PREVIEW_MAX = 400;
const TRANSCRIPT_TEXT_MAX = 800;

function previewInput(input) {
  if (typeof input === 'string') {
    return input.length > TOOL_INPUT_PREVIEW_MAX ? `${input.slice(0, TOOL_INPUT_PREVIEW_MAX - 1)}…` : input;
  }
  // A referenced tool input lives behind resourceRead, which this agent cannot
  // call. Say that instead of showing an empty value that reads like "no input".
  if (input && typeof input === 'object' && typeof input.uri === 'string') return null;
  return undefined;
}

function projectRisk(risk) {
  if (!risk || typeof risk !== 'object') return undefined;
  if (risk.status !== 'complete') return { status: risk.status ?? 'loading' };
  return { status: 'complete', reason: plainText(risk.reason), safety: typeof risk.safety === 'number' ? risk.safety : undefined };
}

function projectOptions(options) {
  if (!Array.isArray(options)) return undefined;
  const mapped = options
    .filter((option) => option && typeof option.id === 'string' && option.id)
    .map((option) => ({
      id: option.id,
      label: plainText(option.label),
      description: plainText(option.description),
    }));
  return mapped.length ? mapped : undefined;
}

export function projectToolCall(toolCall, turnId) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  return {
    turnId,
    toolCallId: toolCall.toolCallId,
    toolName: toolCall.toolName,
    displayName: toolCall.displayName,
    intention: toolCall.intention,
    invocationMessage: plainText(toolCall.invocationMessage),
    confirmationTitle: plainText(toolCall.confirmationTitle),
    status: toolCall.status,
    ...(toolCall.confirmed ? { confirmed: toolCall.confirmed } : {}),
    ...(toolCall.reason ? { reason: toolCall.reason } : {}),
    ...(toolCall.reasonMessage ? { reasonMessage: plainText(toolCall.reasonMessage) } : {}),
    riskAssessment: projectRisk(toolCall.riskAssessment),
    options: projectOptions(toolCall.options),
  };
}

function partsOf(turn) {
  return turn && Array.isArray(turn.responseParts) ? turn.responseParts : [];
}

// The chat's own view of a turn: `activeTurn` first, then retained turns.
// `turns` is a tail window (`turnsNextCursor`), which is why absence is never
// read as "finished" — see projectTask.
export function findTurn(chatState, turnId) {
  if (!chatState || typeof turnId !== 'string') return null;
  const active = chatState.activeTurn;
  if (active && active.id === turnId) return { turn: active, active: true };
  const turns = Array.isArray(chatState.turns) ? chatState.turns : [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i] && turns[i].id === turnId) return { turn: turns[i], active: false };
  }
  return null;
}

export function findToolCall(chatState, turnId, toolCallId) {
  const found = findTurn(chatState, turnId);
  if (!found) return null;
  const part = partsOf(found.turn).find(
    (entry) => entry && entry.kind === 'toolCall' && entry.toolCall && entry.toolCall.toolCallId === toolCallId,
  );
  return part ? part.toolCall : null;
}

// Pending confirmations, per chat, from the session-level aggregate. Only the
// two variants a person can answer are surfaced; client-execution and
// authentication entries are work for other clients, not prompts.
export function pendingConfirmations(sessionState, chatUri) {
  const list = Array.isArray(sessionState && sessionState.inputNeeded) ? sessionState.inputNeeded : [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || entry.chat !== chatUri) continue;
    if (entry.kind === 'toolConfirmation' && entry.toolCall && typeof entry.toolCall === 'object') {
      const projected = projectToolCall(entry.toolCall, typeof entry.turnId === 'string' ? entry.turnId : undefined);
      out.push({
        kind: 'approval',
        inputNeededId: entry.id,
        ...projected,
        confirmation:
          entry.toolCall.status === 'pending-result-confirmation' ? 'result' : 'parameters',
      });
      continue;
    }
    if (entry.kind === 'chatInput' && entry.request && typeof entry.request === 'object') {
      out.push({
        kind: 'input',
        inputNeededId: entry.id,
        inputId: entry.request.id,
        message: plainText(entry.request.message),
        questions: Array.isArray(entry.request.questions) ? entry.request.questions.length : undefined,
      });
    }
  }
  return out;
}

export function lastMaterializedTurn(chatState) {
  const turns = Array.isArray(chatState && chatState.turns) ? chatState.turns : [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    if (turn && turn.isDeferred !== true) return turn;
  }
  return null;
}

export function pickLastToolCall(chatState) {
  if (!chatState) return null;
  const source =
    chatState.activeTurn && partsOf(chatState.activeTurn).length
      ? chatState.activeTurn
      : lastMaterializedTurn(chatState);
  if (!source) return null;
  const parts = partsOf(source);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part && part.kind === 'toolCall' && part.toolCall) return projectToolCall(part.toolCall, source.id);
  }
  return null;
}

export function transcriptTail(chatState, limit) {
  if (!chatState) return [];
  const source =
    chatState.activeTurn && partsOf(chatState.activeTurn).length
      ? chatState.activeTurn
      : lastMaterializedTurn(chatState);
  if (!source) return [];
  const out = [];
  for (const part of partsOf(source)) {
    if (!part || typeof part !== 'object') continue;
    if (part.kind === 'markdown') {
      const text = plainText(part.content) ?? '';
      if (!text) continue;
      out.push({ kind: 'markdown', text: text.length > TRANSCRIPT_TEXT_MAX ? `${text.slice(0, TRANSCRIPT_TEXT_MAX - 1)}…` : text });
      continue;
    }
    if (part.kind === 'toolCall' && part.toolCall) {
      const tool = projectToolCall(part.toolCall, source.id);
      if (tool) out.push({ kind: 'toolCall', tool });
      continue;
    }
    if (part.kind === 'error' && part.error) {
      out.push({ kind: 'error', text: typeof part.error.message === 'string' ? part.error.message : 'error' });
    }
  }
  return out.slice(-limit);
}

// The verdict of the chat's most recent completed turn, for the board card. The
// card must be able to say "complete, outcome unknown" without ever painting it
// as success.
export function projectLastTurn(chatState) {
  const turn = lastMaterializedTurn(chatState);
  if (!turn || typeof turn.id !== 'string') return null;
  const verdict = classifyTurn(turn);
  if (!verdict.terminalState) return null;
  return {
    id: turn.id,
    hostState: turn.state,
    terminalState: verdict.terminalState,
    outcome: verdict.outcome,
    outcomeBasis: verdict.outcomeBasis,
    ...(verdict.outcomeConfidence ? { outcomeConfidence: verdict.outcomeConfidence } : {}),
    ...(verdict.error ? { error: verdict.error } : {}),
  };
}

export function changesOf(chatState) {  const changes = chatState && chatState.changes;
  if (!changes || typeof changes !== 'object') return null;
  const out = {};
  for (const key of ['additions', 'deletions', 'files']) {
    if (typeof changes[key] === 'number') out[key] = changes[key];
  }
  return Object.keys(out).length ? out : null;
}

const TERMINAL_TURN_STATES = new Set(['complete', 'error', 'cancelled']);

// The host's own lifecycle word, preserved verbatim: complete, error or
// cancelled. It is NOT a verdict — see the outcome classification below.
function terminalStateOf(turnState) {
  return TERMINAL_TURN_STATES.has(turnState) ? turnState : null;
}

// The only interruption evidence VS Code 1.148 actually produces (BYOK bridge,
// `byokResponsesTranslation.ts`): the sentence is appended to a MarkdownResponsePart
// and then `chat/turnComplete` is emitted. There is no interruption action, no
// error code and no ErrorResponsePart. The sentence may end up inside any
// markdown part, and may be the whole part.
//
// This marker is implementation-specific and low confidence, which is why it is
// named as its own basis rather than treated as a general rule. Nothing else is
// evidence: not a short duration, not a skipped tool call, not missing parts.
const BYOK_MARKER = 'Response interrupted: the model stopped before finishing. Try again.';
const BYOK_MARKER_PATTERN = /Response interrupted: the model stopped before finishing\. Try again\./;

export function findInterruptionMarker(turn) {
  const parts = partsOf(turn);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part || part.kind !== 'markdown') continue;
    const text = plainText(part.content);
    if (typeof text === 'string' && BYOK_MARKER_PATTERN.test(text)) {
      return { turnId: turn.id, partIndex: index };
    }
  }
  return null;
}

// An ErrorResponsePart is real structured evidence: it carries the type, message
// and resumability, and is reported as supplied.
export function findErrorPart(turn) {
  const parts = partsOf(turn);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (!part || part.kind !== 'error' || !part.error || typeof part.error !== 'object') continue;
    const evidence = { source: 'error-part', ref: { turnId: turn.id, partIndex: index } };
    if (typeof part.error.errorType === 'string') evidence.errorType = part.error.errorType;
    if (typeof part.error.errorCode === 'string') evidence.code = part.error.errorCode;
    if (typeof part.error.message === 'string') evidence.message = part.error.message;
    if (typeof part.resumable === 'boolean') evidence.resumable = part.resumable;
    if (Object.keys(evidence).length > 2) return evidence;
  }
  return null;
}

// The two axes, always together:
//   terminalState — the host's lifecycle word (complete | error | cancelled)
//   outcome       — unknown | interrupted | failed | cancelled
// `succeeded` does not exist in this phase: no host signal supports it, and a
// plain `complete` means only that the turn stopped.
export function classifyTurn(turn) {
  const terminalState = terminalStateOf(turn && turn.state);
  if (!terminalState) return { terminalState: null, outcome: null, outcomeBasis: null };

  if (terminalState === 'cancelled') {
    return { terminalState, outcome: 'cancelled', outcomeBasis: 'host-terminal-state' };
  }

  const error = findErrorPart(turn);
  if (error) return { terminalState, outcome: 'failed', outcomeBasis: 'host-error-part', error };
  if (terminalState === 'error') return { terminalState, outcome: 'failed', outcomeBasis: 'host-terminal-state' };

  const marker = findInterruptionMarker(turn);
  if (marker) {
    return {
      terminalState,
      outcome: 'interrupted',
      outcomeBasis: 'interruption-marker',
      outcomeConfidence: 'low',
      error: { source: 'markdown-marker', message: BYOK_MARKER, ref: marker },
    };
  }

  return { terminalState, outcome: 'unknown', outcomeBasis: null };
}

export { BYOK_MARKER };

function turnResult(turn) {
  if (turn && typeof turn.duration === 'number') return { duration: turn.duration };
  return undefined;
}

// The backend's vocabulary for "where is this turn": active, pending, complete,
// failed, cancelled or unknown. `terminalState` stays the host's raw word next
// to it (complete | error | cancelled), and `outcome` is the separate verdict.
function taskStateOf(rawTerminal) {
  if (rawTerminal === 'complete') return 'complete';
  if (rawTerminal === 'error') return 'failed';
  if (rawTerminal === 'cancelled') return 'cancelled';
  return 'unknown';
}

// Stable identity references, as an ARRAY (bounded, oldest-first by kind) so a
// consumer can persist and re-resolve them without parsing prose: a turn ref, a
// pending-handle ref and the exact watch call that observes them.
const REFS_MAX = 4;

function refsFor({ host, session, chat, turnId, pendingId }) {
  const refs = [];
  if (turnId) refs.push({ kind: 'turn', host, session, chat, turnId });
  if (pendingId) refs.push({ kind: 'pending', host, session, chat, pendingId });
  refs.push({ kind: 'watch', tool: 'agents.watch', host, session, chat, ...(turnId ? { turnId } : {}) });
  return refs.slice(0, REFS_MAX);
}

// The delegated-task projection. Its whole job is to answer one question from
// host state alone — "what is the state of this turn/handle right now?" — and to
// answer `unknown` rather than infer. Absence from a tail window, from the
// event ring, or from a cursor gap is never terminal evidence.
export function projectTask({ host, session, chat, chatState, sessionState, turnId, pendingId, pendingHint, recovery, source, turnsNextCursor }) {
  const base = {
    host,
    session,
    chat,
    turnId: null,
    pendingId: null,
    state: 'unknown',
    terminalState: null,
    outcome: null,
    pending: mergePending(pendingFromChat(chatState), sessionState, chat),
    observedAt: new Date().toISOString(),
    ...(recovery ? { recovery } : {}),
    source,
    references: refsFor({ host, session, chat, turnId, pendingId }),
  };
  const activeTurn =
    chatState && chatState.activeTurn && typeof chatState.activeTurn.id === 'string' ? chatState.activeTurn : null;
  const activeTurnId = activeTurn ? activeTurn.id : null;
  const activeTurnEvidence = activeTurn
    ? { id: activeTurn.id, startedAt: activeTurn.startedAt, parts: partsOf(activeTurn).length }
    : null;
  // A steering message is injected into the turn that was already running, so
  // that turn IS its work: progress is the live turn's parts and its terminal
  // state is the task's terminal (#108). Delivery/withdrawal is not separately
  // provable, so the binding is stated explicitly.
  const steeringResult = (steerTurnId) => {
    const found = findTurn(chatState, steerTurnId);
    if (!found) return null;
    const turn = found.turn;
    if (found.active) {
      return {
        ...base,
        turnId: steerTurnId,
        pendingId,
        state: 'active',
        steering: true,
        references: refsFor({ host, session, chat, turnId: steerTurnId, pendingId }),
        turn: { id: steerTurnId, startedAt: turn.startedAt, parts: partsOf(turn).length },
        result: turnResult(turn),
        note:
          `pending handle ${pendingId} is a steering message injected into running turn ${steerTurnId}; ` +
          "the turn is this task's live work and progress (steering delivery is not separately provable)",
      };
    }
    const verdict = classifyTurn(turn);
    return {
      ...base,
      turnId: steerTurnId,
      pendingId,
      state: taskStateOf(verdict.terminalState),
      steering: true,
      hostState: turn.state,
      terminalState: verdict.terminalState,
      outcome: verdict.outcome,
      outcomeBasis: verdict.outcomeBasis,
      ...(verdict.outcomeConfidence ? { outcomeConfidence: verdict.outcomeConfidence } : {}),
      references: refsFor({ host, session, chat, turnId: steerTurnId, pendingId }),
      turn: {
        id: steerTurnId,
        startedAt: turn.startedAt,
        state: turn.state,
        materialized: turn.isDeferred !== true,
        parts: turn.isDeferred === true ? undefined : partsOf(turn).length,
      },
      result: turnResult(turn),
      ...(verdict.error ? { error: verdict.error } : {}),
      ...(verdict.terminalState
        ? {}
        : { note: `the steering turn ${steerTurnId} reports state ${JSON.stringify(turn.state)}, which is not terminal` }),
    };
  };

  if (turnId) {
    const found = findTurn(chatState, turnId);
    if (!found) {
      return {
        ...base,
        turnId,
        ...(recovery ? { recovery } : {}),
        note:
          'the host does not carry this turn in live chat state' +
          (recovery && recovery.pages ? ` after ${recovery.pages} fetchTurns page(s)` : '') +
          (turnsNextCursor ? ' (only a tail window is retained)' : '') +
          '; that is not evidence the turn completed',
      };
    }
    const turn = found.turn;
    const references = refsFor({ host, session, chat, turnId });
    if (found.active) {
      return {
        ...base,
        turnId,
        state: 'active',
        references,
        turn: { id: turnId, startedAt: turn.startedAt, parts: partsOf(turn).length },
        result: turnResult(turn),
      };
    }
    const verdict = classifyTurn(turn);
    return {
      ...base,
      turnId,
      state: taskStateOf(verdict.terminalState),
      hostState: turn.state,
      terminalState: verdict.terminalState,
      outcome: verdict.outcome,
      outcomeBasis: verdict.outcomeBasis,
      ...(verdict.outcomeConfidence ? { outcomeConfidence: verdict.outcomeConfidence } : {}),
      references,
      turn: {
        id: turnId,
        startedAt: turn.startedAt,
        state: turn.state,
        materialized: turn.isDeferred !== true,
        parts: turn.isDeferred === true ? undefined : partsOf(turn).length,
      },
      result: turnResult(turn),
      ...(verdict.error ? { error: verdict.error } : {}),
      ...(verdict.terminalState ? {} : { note: `the host reports turn state ${JSON.stringify(turn.state)}, which is not terminal` }),
    };
  }

  if (pendingId) {
    const queued = Array.isArray(chatState && chatState.queuedMessages) ? chatState.queuedMessages : [];
    const entry = queued.find((item) => item && item.id === pendingId);
    const hint = pendingHint && typeof pendingHint === 'object' ? pendingHint : null;
    // Steering is bound to the running turn it joined: by the live entry's own
    // kind, or by the send-time hint once the entry has been consumed (#108).
    const steeringTurnId =
      entry && entry.kind === 'steering'
        ? activeTurnId
        : hint && hint.kind === 'steering' && typeof hint.turnId === 'string'
          ? hint.turnId
          : null;
    if (steeringTurnId) {
      const bound = steeringResult(steeringTurnId);
      if (bound) return bound;
    }
    if (entry) {
      // A queued handle has NO turn. The running turn is the one it will follow
      // — adopting its id here would persist a false pending→turn mapping in the
      // backend. Its live progress is still reported as `activeTurn` evidence.
      return {
        ...base,
        pendingId,
        turnId: null,
        ...(activeTurnId ? { activeTurnId } : {}),
        ...(activeTurnEvidence ? { activeTurn: activeTurnEvidence } : {}),
        state: 'pending',
        pendingMessage: {
          id: pendingId,
          kind: entry.kind === 'steering' ? 'steering' : 'queued',
          textLength: entry.message && typeof entry.message.text === 'string' ? entry.message.text.length : undefined,
        },
        references: refsFor({ host, session, chat, turnId: null, pendingId }),
        note:
          'a pending handle has no turn until chat/turnStarted carries queuedMessageId for it' +
          (activeTurnId
            ? `; activeTurnId ${activeTurnId} is the turn already running and is advisory only, not this handle's turn`
            : ''),
      };
    }
    return {
      ...base,
      pendingId,
      ...(activeTurnId ? { activeTurnId } : {}),
      ...(activeTurnEvidence ? { activeTurn: activeTurnEvidence } : {}),
      ...(recovery ? { recovery } : {}),
      note:
        'this pending handle is not in live chat state: it was consumed, withdrawn or never accepted. ' +
        'A consumed handle can only be tied to its turn through chat/turnStarted.queuedMessageId, which is an ' +
        'action-stream observation — a retained MaterializedTurn carries no queuedMessageId, so after a restart ' +
        'the pending-to-turn link is not recoverable from host state and is not guessed here' +
        (activeTurnEvidence
          ? `; an active turn ${activeTurnEvidence.id} is running (${activeTurnEvidence.parts} parts) — observed evidence of live work, not this handle's turn`
          : ''),
    };
  }

  const active = chatState && chatState.activeTurn;
  if (active && typeof active.id === 'string') {
    const references = refsFor({ host, session, chat, turnId: active.id });
    return {
      ...base,
      turnId: active.id,
      state: 'active',
      references,
      turn: { id: active.id, startedAt: active.startedAt, parts: partsOf(active).length },
      result: turnResult(active),
    };
  }

  const queued = Array.isArray(chatState && chatState.queuedMessages) ? chatState.queuedMessages : [];
  if (queued.length && queued[0] && typeof queued[0].id === 'string') {
    const entry = queued[0];
    // Reached only when no turn is active, so there is no running turn that could
    // be mistaken for this handle's turn.
    return {
      ...base,
      pendingId: entry.id,
      turnId: null,
      state: 'pending',
      pendingMessage: {
        id: entry.id,
        kind: entry.kind === 'steering' ? 'steering' : 'queued',
        textLength: entry.message && typeof entry.message.text === 'string' ? entry.message.text.length : undefined,
      },
      references: refsFor({ host, session, chat, turnId: null, pendingId: entry.id }),
      note: 'the chat has queued input and no active turn; the first queued handle is reported and has no turn of its own',
    };
  }

  const last = Array.isArray(chatState && chatState.turns) ? chatState.turns[chatState.turns.length - 1] : null;
  if (last && typeof last.id === 'string') {
    const terminalState = terminalStateOf(last.state);
    const verdict = terminalState ? classifyTurn(last) : { terminalState: null, outcome: null, outcomeBasis: null };
    return {
      ...base,
      turnId: last.id,
      state: taskStateOf(verdict.terminalState),
      hostState: last.state,
      terminalState: verdict.terminalState,
      outcome: verdict.outcome,
      outcomeBasis: verdict.outcomeBasis,
      ...(verdict.outcomeConfidence ? { outcomeConfidence: verdict.outcomeConfidence } : {}),
      references: refsFor({ host, session, chat, turnId: last.id }),
      turn: {
        id: last.id,
        startedAt: last.startedAt,
        state: last.state,
        materialized: last.isDeferred !== true,
        parts: last.isDeferred === true ? undefined : partsOf(last).length,
      },
      result: turnResult(last),
      ...(verdict.error ? { error: verdict.error } : {}),
      ...(terminalState ? {} : { note: `the host reports turn state ${JSON.stringify(last.state)}, which is not terminal` }),
    };
  }

  return { ...base, note: 'the chat exposes no turn, no queued handle and no retained turn — nothing is claimed' };
}

export function flagsOf(status) {
  if (typeof status !== 'number') return { read: false, archived: false };
  return { read: (status & STATUS.IS_READ) !== 0, archived: (status & STATUS.IS_ARCHIVED) !== 0 };
}

// AHP carries paths as percent-encoded file: URIs. The workshop speaks native
// absolute paths; environment.pathStyle says which grammar the host uses.
export function nativePath(uri, pathStyle) {
  if (typeof uri !== 'string') return null;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;
  let decoded = decodeURIComponent(parsed.pathname);
  if (pathStyle === 'windows' || /^\/[a-zA-Z]:/.test(decoded)) {
    return decoded.replace(/^\//, '').replace(/\//g, '\\');
  }
  return decoded;
}

function nativePaths(value, pathStyle) {
  if (!Array.isArray(value)) return [];
  return value.map((uri) => nativePath(uri, pathStyle)).filter(Boolean);
}

function shortTitle(title) {
  if (typeof title !== 'string' || !title) return undefined;
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
}

// SessionSummary only. Deliberately omits chat counts: SessionSummary.chats is a
// compact list presentation (observed 1 while SessionState.chats was 3), so a
// count taken from here would understate a session's real chats. defaultChat is
// a single handle, not a count, and is carried through.
export function projectSessionSummary(summary, { host, pathStyle }) {
  const status = summary.status;
  return {
    session: summary.resource,
    host,
    provider: summary.provider,
    title: shortTitle(summary.title),
    phase: phaseOf(status),
    status: typeof status === 'number' ? status : undefined,
    flags: flagsOf(status),
    paths: nativePaths(summary.workingDirectories, pathStyle),
    defaultChat: typeof summary.defaultChat === 'string' ? summary.defaultChat : undefined,
    activity: summary.activity,
    modifiedAt: summary.modifiedAt,
  };
}

// SessionState. Chats come from the session channel because only it is complete.
// `chatHandles` is what makes a non-default chat addressable at all: without it
// a caller can name a chat in agents.watch/send/cancel but never discover one.
export function projectSessionState(state, { host, pathStyle }) {
  const status = state.status;
  const chats = Array.isArray(state.chats) ? state.chats : [];
  const chatHandles = chats
    .map((entry) => entry && entry.resource)
    .filter((value) => typeof value === 'string' && value);
  return {
    session: state.resource,
    host,
    provider: state.provider,
    title: shortTitle(state.title),
    phase: phaseOf(status),
    status: typeof status === 'number' ? status : undefined,
    flags: flagsOf(status),
    paths: nativePaths(state.workingDirectories, pathStyle),
    lifecycle: state.lifecycle,
    chats: chats.length,
    ...(chatHandles.length ? { chatHandles: chatHandles.slice(0, CHAT_HANDLES_MAX) } : {}),
    defaultChat: typeof state.defaultChat === 'string' ? state.defaultChat : undefined,
    activeClients: Array.isArray(state.activeClients) ? state.activeClients.length : undefined,
    changesets: Array.isArray(state.changesets) ? state.changesets.length : undefined,
    inputNeeded: Array.isArray(state.inputNeeded) ? state.inputNeeded.length : undefined,
    activity: state.activity,
  };
}

// ChatState. Live shape only: finished turn history stays behind fetchTurns.
// Enough of the turn list and the pending list to settle an outcome without
// guessing: `turns[].state` is how a cancellation is proven, `queuedMessages`
// is how a pending message is matched, and `interactivity` is what refuses a
// read-only worker chat before anything is written to it.
export function projectChatState(state, { host }) {
  const status = state.status;
  const activeTurn = state.activeTurn;
  const parts = activeTurn && Array.isArray(activeTurn.responseParts) ? activeTurn.responseParts : [];
  const background = Array.isArray(state.backgroundWork) ? state.backgroundWork : [];
  const queued = Array.isArray(state.queuedMessages) ? state.queuedMessages : [];
  const turns = Array.isArray(state.turns) ? state.turns : [];
  return {
    chat: state.resource,
    host,
    phase: phaseOf(status),
    status: typeof status === 'number' ? status : undefined,
    lifecycle: state.lifecycle,
    interactivity: state.interactivity,
    activeTurn: activeTurn
      ? {
          id: activeTurn.id,
          startedAt: activeTurn.startedAt,
          partKinds: parts.map((part) => part.kind || 'unknown'),
          parts: parts.length,
        }
      : null,
    queuedMessages: queued.map((entry) => {
      const text = entry && entry.message && typeof entry.message.text === 'string' ? entry.message.text : '';
      return {
        id: entry && entry.id,
        kind: entry && entry.kind === 'steering' ? 'steering' : 'queued',
        text: text.length > QUEUED_TEXT_MAX ? `${text.slice(0, QUEUED_TEXT_MAX - 1)}…` : text,
        textLength: text.length,
      };
    }),
    turnsInState: turns.length,
    turns: turns.slice(-TURNS_MAX).map((turn) => ({ id: turn && turn.id, state: turn && turn.state })),
    turnsNextCursor: typeof state.turnsNextCursor === 'string' ? state.turnsNextCursor : undefined,
    backgroundWork: background.length
      ? background.map((entry) => ({ kind: entry.kind, label: entry.label }))
      : [],
    changes: changesOf(state),
    pending: pendingFromChat(state),
    lastTool: pickLastToolCall(state),
    transcript: transcriptTail(state, TRANSCRIPT_MAX),
  };
}

// The compact watch view (#102). A long turn's raw action stream and response
// parts are what exhaust a caller's context, so the default watch response
// carries neither: only what answers "what is this session doing right now and
// what is waiting on a person?" — phase, active-turn identity, the task verdict
// and its pending approvals (with toolCallId and options). Transcript and
// events stay in the full view, which is opt-in.
export function projectWatchCompact(payload) {
  const compact = {
    mode: 'compact',
    host: payload.host,
    protocolVersion: payload.protocolVersion,
  };
  if (payload.status !== undefined) compact.status = payload.status;
  if (payload.activeSessions !== undefined) compact.activeSessions = payload.activeSessions;
  if (payload.agents !== undefined) compact.agents = payload.agents;
  if (payload.session) {
    const session = payload.session;
    compact.session = {
      session: session.session,
      host: session.host,
      provider: session.provider,
      title: session.title,
      phase: session.phase,
      lifecycle: session.lifecycle,
      activity: session.activity,
      paths: session.paths,
    };
  }
  if (payload.chat) {
    const chat = payload.chat;
    compact.chat = {
      chat: chat.chat,
      host: chat.host,
      phase: chat.phase,
      lifecycle: chat.lifecycle,
      interactivity: chat.interactivity,
      // partKinds grows with the turn; the compact view carries only the count.
      activeTurn: chat.activeTurn
        ? { id: chat.activeTurn.id, startedAt: chat.activeTurn.startedAt, parts: chat.activeTurn.parts }
        : null,
      queuedMessages: chat.queuedMessages,
      changes: chat.changes,
    };
  }
  if (payload.task) compact.task = payload.task;
  compact.cursor = payload.cursor;
  compact.truncated = payload.truncated;
  compact.eventsOmitted = Array.isArray(payload.events) ? payload.events.length : 0;
  return compact;
}

// Fallback discovery when the session-level `inputNeeded` aggregate is absent or
// empty: a chat's own active turn exposes tool calls parked in a confirmation
// state. `kind:'approval'` matches the session-level projection so a caller can
// treat both sources the same.
export function pendingFromChat(chatState) {
  const active = chatState && chatState.activeTurn;
  if (!active) return [];
  const out = [];
  for (const part of partsOf(active)) {
    if (!part || part.kind !== 'toolCall' || !part.toolCall) continue;
    const status = part.toolCall.status;
    if (status !== 'pending-confirmation' && status !== 'pending-result-confirmation') continue;
    const projected = projectToolCall(part.toolCall, active.id);
    if (projected) {
      out.push({
        kind: 'approval',
        inputNeededId: null,
        ...projected,
        confirmation: status === 'pending-result-confirmation' ? 'result' : 'parameters',
      });
    }
  }
  return out;
}

function pendingEntryKey(entry) {
  if (entry.kind === 'approval') return `approval:${entry.turnId}:${entry.toolCallId}`;
  if (entry.kind === 'input') return `input:${entry.inputNeededId || entry.inputId}`;
  return JSON.stringify(entry);
}

// Session input entries and chat-local approvals can coexist. Merge and dedupe
// them instead of dropping chatInput merely because no approval is in the
// session aggregate, or dropping a chat-local approval when input is present.
export function mergePending(chatPending, sessionState, chatUri) {
  const merged = [...pendingConfirmations(sessionState, chatUri)];
  const seen = new Set(merged.map(pendingEntryKey));
  for (const entry of Array.isArray(chatPending) ? chatPending : []) {
    const key = pendingEntryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}
