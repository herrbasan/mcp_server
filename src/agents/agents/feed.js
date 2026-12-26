// Scoped, normalized AHP event feed for chat-native orchestration (#104).
//
// A compact projection over the host's action stream: identity + kind + bounded
// scalars in five shapes — started, progress, attention, artifact, terminal.
// Raw reasoning, response text, terminal output and tool arguments/results are
// NOT part of the default projection. `includeDiagnostics` is the explicit
// privileged opt-in (gated in Host.feed) and adds truncated, redacted text.
//
// Scope is always one host+session+chat (optionally narrowed to a turn or a
// delegated pending handle). The chat backend authorizes the owning
// user/conversation before relaying any of this to a browser; mcp_server only
// supplies target-scoped data.

const MAX_DIAGNOSTIC_CHARS = 300;

// File-mutating tool calls surface as `artifact`; everything else is progress.
const ARTIFACT_TOOL_RE = /\b(write|edit|create|patch|replace|apply|save|delete|remove|rename|move|mkdir)\b/i;

export const FEED_EVENT_TYPES = Object.freeze(['started', 'progress', 'attention', 'artifact', 'terminal']);

function truncate(value, max = MAX_DIAGNOSTIC_CHARS) {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function charsOf(value) {
  return typeof value === 'string' ? value.length : 0;
}

function toolLabel(action) {
  const name = typeof action.toolName === 'string' && action.toolName ? action.toolName : null;
  const display = typeof action.displayName === 'string' && action.displayName ? action.displayName : null;
  return { toolName: name, displayName: display };
}

// Project one raw ring entry into zero or more normalized feed events.
export function normalizeFeedEntry({ host, session, chat, entry, pendingHint, includeDiagnostics = false, redact = (s) => s }) {
  if (!entry || !entry.action || typeof entry.action !== 'object') return [];
  const action = entry.action;
  const at = typeof entry.at === 'number' ? entry.at : Date.now();
  const base = {
    eventId: `${host}:${entry.seq}`,
    seq: entry.seq,
    host,
    session,
    chat,
    occurredAt: new Date(at).toISOString(),
    source: { serverSeq: entry.seq, action: action.type },
    ...(entry.rejectionReason ? { rejected: { reason: truncate(entry.rejectionReason) } } : {}),
  };
  const diagnostics = (fields) => {
    if (!includeDiagnostics) return {};
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
      const text = truncate(typeof value === 'string' ? redact(value) : value);
      if (text !== undefined) out[key] = text;
    }
    return Object.keys(out).length ? { diagnostics: out } : {};
  };

  switch (action.type) {
    case 'chat/turnStarted': {
      const turnId = typeof action.turnId === 'string' ? action.turnId : null;
      if (!turnId) return [];
      const pendingId = typeof action.queuedMessageId === 'string' ? action.queuedMessageId : null;
      const modelId = action.message && action.message.model && typeof action.message.model.id === 'string'
        ? action.message.model.id
        : null;
      return [{
        ...base,
        type: 'started',
        turnId,
        ...(pendingId ? { pendingId } : {}),
        ...(modelId ? { modelId } : {}),
        messageLength: charsOf(action.message && action.message.text),
        ...diagnostics({ message: action.message && action.message.text }),
      }];
    }
    case 'chat/delta': {
      const turnId = typeof action.turnId === 'string' ? action.turnId : (pendingHint && pendingHint.turnId) || null;
      const content = typeof action.content === 'string' ? action.content : '';
      return [{
        ...base,
        type: 'progress',
        turnId,
        progress: { kind: 'delta', chars: content.length },
        ...diagnostics({ content }),
      }];
    }
    case 'chat/activityChanged': {
      const activity = typeof action.activity === 'string' ? action.activity : (typeof action.label === 'string' ? action.label : null);
      return [{
        ...base,
        type: 'progress',
        turnId: typeof action.turnId === 'string' ? action.turnId : null,
        progress: { kind: 'activity', activity: activity ? truncate(redact(activity)) : null },
      }];
    }
    case 'chat/toolCallStart': {
      const label = toolLabel(action);
      const artifact = ARTIFACT_TOOL_RE.test(`${label.toolName || ''} ${label.displayName || ''}`);
      const turnId = typeof action.turnId === 'string' ? action.turnId : null;
      return [{
        ...base,
        type: artifact ? 'artifact' : 'progress',
        turnId,
        ...(artifact ? { artifact: { kind: 'tool', toolCallId: action.toolCallId || null, ...label } }
          : { progress: { kind: 'tool', toolCallId: action.toolCallId || null, ...label } }),
        ...diagnostics({ intention: action.intention, invocationMessage: action.invocationMessage }),
      }];
    }
    case 'chat/turnComplete': {
      if (typeof action.turnId !== 'string') return [];
      return [{
        ...base,
        type: 'terminal',
        turnId: action.turnId,
        hostState: 'complete',
        terminalState: 'complete',
        outcome: 'unknown',
        outcomeBasis: null,
        ...(typeof action.duration === 'number' ? { duration: action.duration } : {}),
      }];
    }
    case 'chat/error': {
      if (typeof action.turnId !== 'string') return [];
      const error = action.part && action.part.error && typeof action.part.error === 'object' ? action.part.error : null;
      return [{
        ...base,
        type: 'terminal',
        turnId: action.turnId,
        hostState: 'error',
        terminalState: 'error',
        outcome: 'failed',
        outcomeBasis: error ? 'host-error-part' : 'host-terminal-state',
        ...(error ? {
          error: {
            ...(typeof error.errorType === 'string' ? { errorType: error.errorType } : {}),
            ...(typeof error.errorCode === 'string' ? { code: error.errorCode } : {}),
            ...(typeof error.message === 'string' ? { message: truncate(redact(error.message)) } : {}),
            ...(typeof action.part.resumable === 'boolean' ? { resumable: action.part.resumable } : {}),
          },
        } : {}),
      }];
    }
    case 'chat/turnCancelled': {
      if (typeof action.turnId !== 'string') return [];
      return [{
        ...base,
        type: 'terminal',
        turnId: action.turnId,
        hostState: 'cancelled',
        terminalState: 'cancelled',
        outcome: 'cancelled',
        outcomeBasis: 'host-terminal-state',
        ...(typeof action.duration === 'number' ? { duration: action.duration } : {}),
      }];
    }
    case 'chat/toolCallReady': {
      if (action.confirmed !== undefined) {
        // Auto-approved: the call is running, not waiting for a person.
        return [{
          ...base,
          type: 'progress',
          turnId: typeof action.turnId === 'string' ? action.turnId : null,
          progress: { kind: 'tool-ready', toolCallId: action.toolCallId || null, confirmed: String(action.confirmed) },
        }];
      }
      if (typeof action.toolCallId !== 'string') return [];
      return [{
        ...base,
        type: 'attention',
        turnId: typeof action.turnId === 'string' ? action.turnId : null,
        attention: { kind: 'approval', toolCallId: action.toolCallId, confirmation: 'parameters' },
        ...diagnostics({ invocationMessage: action.invocationMessage, confirmationTitle: action.confirmationTitle }),
      }];
    }
    case 'chat/inputRequested': {
      const request = action.request;
      if (!request || typeof request.id !== 'string') return [];
      return [{
        ...base,
        type: 'attention',
        turnId: null,
        attention: { kind: 'input', inputId: request.id },
      }];
    }
    case 'session/inputNeededSet': {
      const request = action.request;
      if (!request || typeof request !== 'object') return [];
      if (request.kind === 'toolConfirmation' && request.toolCall && typeof request.toolCall.toolCallId === 'string') {
        return [{
          ...base,
          type: 'attention',
          turnId: typeof request.turnId === 'string' ? request.turnId : null,
          attention: {
            kind: 'approval',
            toolCallId: request.toolCall.toolCallId,
            confirmation: request.toolCall.status === 'pending-result-confirmation' ? 'result' : 'parameters',
            ...(typeof request.id === 'string' ? { inputNeededId: request.id } : {}),
          },
        }];
      }
      if (request.kind === 'chatInput' && request.request && typeof request.request.id === 'string') {
        return [{
          ...base,
          type: 'attention',
          turnId: null,
          attention: {
            kind: 'input',
            inputId: request.request.id,
            ...(typeof request.id === 'string' ? { inputNeededId: request.id } : {}),
          },
        }];
      }
      return [];
    }
    case 'chat/pendingMessageSet':
    case 'chat/pendingMessageRemoved': {
      if (typeof action.id !== 'string') return [];
      return [{
        ...base,
        type: 'progress',
        turnId: (pendingHint && pendingHint.turnId) || null,
        pendingId: action.id,
        progress: {
          kind: 'pending',
          pendingState: action.type === 'chat/pendingMessageSet' ? 'queued' : 'removed',
          messageKind: action.kind === 'steering' ? 'steering' : 'queued',
          ...(action.message ? { messageLength: charsOf(action.message.text) } : {}),
        },
        ...diagnostics({ message: action.message && action.message.text }),
      }];
    }
    default:
      return [];
  }
}

// Narrow normalized events to one turn or delegated pending handle. For a
// pending handle, events that carry the handle OR belong to the turn it was
// bound to (send-time hint / a started event carrying queuedMessageId) pass.
export function scopeFeedEvents(events, { turnId, pendingId, pendingHint } = {}) {
  if (turnId) return events.filter((event) => event.turnId === turnId);
  if (!pendingId) return events;
  let boundTurnId = pendingHint && typeof pendingHint.turnId === 'string' ? pendingHint.turnId : null;
  if (!boundTurnId) {
    const started = events.find((event) => event.type === 'started' && event.pendingId === pendingId);
    if (started) boundTurnId = started.turnId;
  }
  return events
    .filter((event) => event.pendingId === pendingId || (boundTurnId && event.turnId === boundTurnId))
    .map((event) => ({ ...event, boundTurnId }));
}

// Compact current state for snapshot-based reconnect (fresh call, no cursor).
export function projectFeedState(chatState) {
  const active = chatState && chatState.activeTurn && typeof chatState.activeTurn.id === 'string'
    ? chatState.activeTurn
    : null;
  const queued = Array.isArray(chatState && chatState.queuedMessages) ? chatState.queuedMessages : [];
  return {
    activeTurn: active
      ? {
        id: active.id,
        startedAt: active.startedAt,
        parts: Array.isArray(active.responseParts) ? active.responseParts.length : 0,
      }
      : null,
    queued: queued.map((entry) => ({
      id: entry && entry.id,
      kind: entry && entry.kind === 'steering' ? 'steering' : 'queued',
    })),
  };
}
