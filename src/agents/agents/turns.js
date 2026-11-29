// Projection of raw AHP action envelopes into the two turn events the workshop
// publishes: `turn.ended` and `turn.attention-required`.
//
// Rules that make this honest:
//   * a turn is terminal only from an explicit terminal action (turnComplete,
//     error, turnCancelled) — never because an active turn disappeared;
//   * needing input is NOT terminal, so a blocked turn produces attention, not
//     an end;
//   * an event must name its host, session and chat exactly. A chat action whose
//     session the host no longer maps produces no event at all;
//   * AHP carries no timestamp on these actions, so `occurredAt` is the workshop
//     receipt time of that envelope and says so;
//   * `terminalState` is the host's own lifecycle word (complete | error |
//     cancelled). `outcome` is the verdict: `complete` on its own is `unknown`,
//     because VS Code reports complete for a response the model never finished;
//   * replay is deduped by `host:serverSeq`, so a reconnect cannot publish the
//     same terminal twice.

const SESSION_PREFIX = 'ahp-session:/';

const TERMINAL = {
  'chat/turnComplete': 'complete',
  'chat/error': 'error',
  'chat/turnCancelled': 'cancelled',
};

function durationOf(action) {
  return typeof action.duration === 'number' ? { duration: action.duration } : undefined;
}

// `chat/error` is the only terminal action that carries structured error
// evidence. `chat/turnComplete` carries turnId and duration and nothing else, so
// a turnComplete is outcome `unknown` here; the board enriches it from chat state
// (where the interruption marker lives) for the chats it already watches.
function errorOf(action) {
  const error = action && action.part && action.part.error;
  if (!error || typeof error !== 'object') return undefined;
  const out = { source: 'error-part' };
  if (typeof error.errorType === 'string') out.errorType = error.errorType;
  if (typeof error.errorCode === 'string') out.code = error.errorCode;
  if (typeof error.message === 'string') out.message = error.message;
  if (typeof action.part.resumable === 'boolean') out.resumable = action.part.resumable;
  return Object.keys(out).length > 1 ? out : undefined;
}

function classifyTerminalAction(terminalState, action) {
  if (terminalState === 'cancelled') {
    return { outcome: 'cancelled', outcomeBasis: 'host-terminal-state' };
  }
  if (terminalState === 'error') {
    const error = errorOf(action);
    return { outcome: 'failed', outcomeBasis: error ? 'host-error-part' : 'host-terminal-state', error };
  }
  return { outcome: 'unknown', outcomeBasis: null };
}

function attentionOf(action) {
  const type = action && action.type;
  if (type === 'chat/inputRequested') {
    const request = action.request;
    if (!request || typeof request.id !== 'string') return null;
    return { kind: 'input', inputId: request.id, turnId: null };
  }
  if (type === 'chat/toolCallReady') {
    // `confirmed` present means the call was auto-approved and will run; only an
    // unconfirmed ready state is a prompt for a person.
    if (action.confirmed !== undefined) return null;
    if (typeof action.toolCallId !== 'string') return null;
    return { kind: 'approval', toolCallId: action.toolCallId, turnId: action.turnId ?? null, confirmation: 'parameters' };
  }
  if (type === 'session/inputNeededSet') {
    // Wire shape verified against VS Code release/1.148: the payload field is
    // `request` (a SessionInputRequest), not `entry`, and it carries its own
    // `chat` — which is what makes an exact session+chat mapping possible.
    const request = action.request;
    if (!request || typeof request !== 'object') return null;
    if (request.kind === 'toolConfirmation' && request.toolCall && typeof request.toolCall.toolCallId === 'string') {
      return {
        kind: 'approval',
        toolCallId: request.toolCall.toolCallId,
        turnId: typeof request.turnId === 'string' ? request.turnId : null,
        inputNeededId: typeof request.id === 'string' ? request.id : null,
        confirmation: request.toolCall.status === 'pending-result-confirmation' ? 'result' : 'parameters',
      };
    }
    if (request.kind === 'chatInput' && request.request && typeof request.request.id === 'string') {
      return {
        kind: 'input',
        inputId: request.request.id,
        inputNeededId: typeof request.id === 'string' ? request.id : null,
        turnId: null,
      };
    }
    return null;
  }
  return null;
}

export function mapTurnEvents({ host, entry }) {
  if (!entry || !entry.action || typeof entry.action !== 'object') return [];
  const action = entry.action;
  const channel = entry.channel;
  if (typeof channel !== 'string') return [];

  const fromChat = !channel.startsWith(SESSION_PREFIX);
  // A chat channel only becomes an event when the exact session is known.
  if (fromChat && !entry.session) return [];

  const session = fromChat ? entry.session : channel;
  const chat = fromChat ? channel : action.request && action.request.chat;
  if (typeof chat !== 'string' || !chat) return [];

  const base = {
    host,
    session,
    chat,
    occurredAt: new Date(typeof entry.at === 'number' ? entry.at : Date.now()).toISOString(),
    source: { channel, serverSeq: entry.seq, action: action.type },
  };

  const terminalState = TERMINAL[action.type];
  if (terminalState && typeof action.turnId === 'string') {
    const verdict = classifyTerminalAction(terminalState, action);
    return [
      {
        type: 'turn.ended',
        eventId: `${host}:${entry.seq}`,
        ...base,
        turnId: action.turnId,
        hostState: terminalState,
        terminalState,
        outcome: verdict.outcome,
        outcomeBasis: verdict.outcomeBasis,
        result: durationOf(action),
        ...(verdict.error ? { error: verdict.error } : {}),
        references: {
          turn: { host, session, chat, turnId: action.turnId },
          watch: { tool: 'agents.watch', host, session, chat, turnId: action.turnId },
        },
      },
    ];
  }

  const attention = attentionOf(action);
  if (attention) {
    return [
      {
        type: 'turn.attention-required',
        eventId: `${host}:${entry.seq}`,
        ...base,
        turnId: attention.turnId ?? null,
        attention,
        references: {
          turn: attention.turnId ? { host, session, chat, turnId: attention.turnId } : null,
          watch: { tool: 'agents.watch', host, session, chat, ...(attention.turnId ? { turnId: attention.turnId } : {}) },
        },
      },
    ];
  }

  return [];
}

// Bounded RAM dedupe. Order is insertion order, so the oldest key is evicted
// first and the set can never grow with a long-lived host connection.
export function createDeduper(capacity = 500) {
  const seen = new Set();
  const order = [];
  return {
    check(key) {
      if (seen.has(key)) return false;
      seen.add(key);
      order.push(key);
      while (order.length > capacity) seen.delete(order.shift());
      return true;
    },
    get size() {
      return seen.size;
    },
  };
}
