// JSON-RPC 2.0 over an AHP transport, with three independent outbound gates.
//
//   * requests      — the observation methods, all read-only. Anything else is
//                     refused before it reaches the socket, so the transport
//                     can never carry createChat/disposeSession/resourceWrite/
//                     runAutomation just because a caller learned the name.
//   * createSession — its own member, not part of `request`. Creation is the
//                     one mutation that travels as a request rather than a
//                     dispatchAction, and it must never inherit `request`'s
//                     retry-on-close story: VS Code accepts a duplicate
//                     same-URI create (documented divergence) instead of
//                     answering SessionAlreadyExists, so a resend is a second
//                     session.
//   * notifications — `unsubscribe` plus `dispatchAction`, and inside
//                     `dispatchAction` exactly the four chat actions below
//                     (three from Phase 2 plus the Phase 3 approval). The
//                     action gate exists because `dispatchAction` carries an
//                     arbitrary action; without it, method-level control would
//                     be a fiction.
//
// Echo correlation: a dispatched action is fire-and-forget, so the only
// acceptance signal is the `action` envelope the host sends back with
// `origin{clientId, clientSeq}`. The waiter matches BOTH halves and resolves on
// socket close and on timeout too — an unclear outcome must reach the caller as
// "unconfirmed", never as silence.

export const OBSERVE_METHODS = Object.freeze([
  'initialize',
  'reconnect',
  'subscribe',
  'unsubscribe',
  'listSessions',
  'fetchTurns',
  'resolveSessionConfig',
  'ping',
]);

// The one mutation that is a request rather than a dispatchAction. Kept out of
// OBSERVE_METHODS so the generic path keeps refusing it.
export const CREATE_METHODS = Object.freeze(['createSession']);

export const NOTIFY_METHODS = Object.freeze(['unsubscribe', 'dispatchAction']);

export const CONTROL_ACTIONS = Object.freeze([
  'chat/pendingMessageSet',
  'chat/pendingMessageRemoved',
  'chat/turnCancelled',
  'chat/toolCallConfirmed',
]);

// Names what each action is for, so the refusal is informative rather than a
// bare list. The three chat actions move input and control a turn; the fourth,
// and only the fourth, decides a parked tool call.
export const CONTROL_REFUSAL =
  'only chat/pendingMessageSet, chat/pendingMessageRemoved, chat/turnCancelled may be sent ' +
  'for chat input and turn control, and only chat/toolCallConfirmed may decide a tool call';

// `chat/toolCallConfirmed` is one action type with two mutually exclusive
// shapes (approved / denied). The gate names the exact key set because the
// approval path is the one place where a wrong field would silently approve the
// wrong thing: `editedToolInput` rewrites the call's parameters, and result
// confirmation is a different action that this phase does not send.
const CONFIRM_KEYS = new Set([
  'type',
  'turnId',
  'toolCallId',
  'approved',
  'confirmed',
  'reason',
  'reasonMessage',
  'selectedOptionId',
]);

const CONFIRM_REASONS = new Set(['not-needed', 'user-action', 'setting']);
const DENY_REASONS = new Set(['denied', 'skipped']);

const OBSERVE = new Set(OBSERVE_METHODS);
const NOTIFY = new Set(NOTIFY_METHODS);
const CONTROL = new Set(CONTROL_ACTIONS);

export class RpcClient {
  #socket;
  #nextId = 1;
  #pending = new Map();
  #echoWaiters = new Map();
  #timeoutMs;
  #clientId;
  #closedReason = null;

  lastSeq = 0;
  onAction = () => {};

  constructor(socket, { requestTimeoutMs = 5000, clientId } = {}) {
    this.#socket = socket;
    this.#timeoutMs = requestTimeoutMs;
    this.#clientId = clientId;

    socket.onText = (text) => this.#dispatch(text);
    socket.onClose = (reason) => {
      this.#closedReason = reason;
      for (const [, entry] of this.#pending) {
        clearTimeout(entry.timer);
        entry.reject(closedError(reason));
      }
      this.#pending.clear();
      const waiters = [...this.#echoWaiters.values()];
      this.#echoWaiters.clear();
      for (const waiter of waiters) waiter({ echoed: false, closed: true });
    };
  }

  get clientId() {
    return this.#clientId;
  }

  get closed() {
    return this.#socket.closed;
  }

  #dispatch(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }

    if (message.id !== undefined && this.#pending.has(message.id)) {
      const entry = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        const err = new Error(`AHP ${message.error.message || 'error'} (${message.error.code})`);
        err.code = message.error.code;
        err.rpc = 'error';
        if (message.error.data) err.data = message.error.data;
        entry.reject(err);
      } else {
        entry.resolve(message.result);
      }
      return;
    }



    if (message.method === 'action') {
      const params = message.params || {};
      if (typeof params.serverSeq === 'number') this.lastSeq = Math.max(this.lastSeq, params.serverSeq);

      const origin = params.origin;
      if (origin && typeof origin.clientId === 'string' && typeof origin.clientSeq === 'number') {
        const key = `${origin.clientId}:${origin.clientSeq}`;
        const waiter = this.#echoWaiters.get(key);
        if (waiter) {
          this.#echoWaiters.delete(key);
          waiter({ echoed: true, rejectionReason: params.rejectionReason });
        }
      }

      this.onAction({
        seq: typeof params.serverSeq === 'number' ? params.serverSeq : this.lastSeq,
        channel: params.channel,
        action: params.action,
        origin,
        rejectionReason: params.rejectionReason,
      });
      return;
    }

    // Client -> server request from the host (resource* / createResourceWatch).
    // This agent never answers them: it holds no grant to act on the host.
    if (message.method && message.id !== undefined) {
      try {
        this.#socket.sendText(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'method not supported by this client' },
          }),
        );
      } catch {
        /* connection gone; the pending close path reports it */
      }
    }
  }

  request(method, params, { timeoutMs } = {}) {
    if (!OBSERVE.has(method)) {
      throw new Error(
        `refusing to send "${method}" as a request: this agent only issues observation requests ` +
          `(${OBSERVE_METHODS.join(', ')}) and dispatches ${CONTROL_ACTIONS.join(', ')} as notifications`,
      );
    }
    return this.#send(method, params, timeoutMs);
  }

  // Exactly one frame, one timeout, no resend of any kind. The caller decides
  // what an ambiguous outcome means; this layer only reports it.
  createSession(params, { timeoutMs } = {}) {
    assertCreateParams(params);
    return this.#send('createSession', params, timeoutMs);
  }

  #send(method, params, timeoutMs) {
    if (this.#socket.closed) return Promise.reject(closedError(this.#closedReason || 'closed'));

    const id = this.#nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

    return new Promise((resolve, reject) => {
      const limit = timeoutMs || this.#timeoutMs;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        const err = new Error(`AHP ${method} timed out after ${limit}ms`);
        err.code = 'TIMEOUT';
        reject(err);
      }, limit);
      timer.unref?.();

      this.#pending.set(id, { resolve, reject, timer });

      try {
        this.#socket.sendText(payload);
      } catch (e) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(e);
      }
    });
  }

  // Fire-and-forget. Independent gate from `request`, and the action itself is
  // checked, because dispatchAction is a generic carrier.
  notify(method, params) {
    if (!NOTIFY.has(method)) {
      throw new Error(`refusing to send "${method}" as a notification (allowed: ${NOTIFY_METHODS.join(', ')})`);
    }
    if (method === 'dispatchAction') assertControlAction(params);
    if (this.#socket.closed) throw closedError(this.#closedReason || 'closed');
    this.#socket.sendText(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  // Resolves — never rejects — so an ambiguous outcome cannot be mistaken for
  // an exception and an unawaited waiter cannot become an unhandled rejection.
  waitForEcho(clientSeq, timeoutMs) {
    const key = `${this.#clientId}:${clientSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#echoWaiters.delete(key);
        resolve({ echoed: false, timedOut: true });
      }, timeoutMs);
      timer.unref?.();

      this.#echoWaiters.set(key, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  close() {
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(closedError('client closed the connection'));
    }
    this.#pending.clear();
    const waiters = [...this.#echoWaiters.values()];
    this.#echoWaiters.clear();
    for (const waiter of waiters) waiter({ echoed: false, closed: true });
    this.#socket.close();
  }
}

// Structural gate for the creation request. The client chooses the session URI
// (`channel`), which is why the shape is validated here: a session URI we did
// not intend is a session we cannot reconcile against, and VS Code accepts a
// duplicate same-URI create instead of refusing it.
export function assertCreateParams(params) {
  if (!params || typeof params !== 'object') {
    throw new Error('createSession requires a params object');
  }
  const { channel, provider, workingDirectories, config, progressToken } = params;
  if (typeof channel !== 'string' || !channel.startsWith('ahp-session:/')) {
    throw new Error(`createSession requires channel "ahp-session:/<uuid>" (got ${JSON.stringify(channel)})`);
  }
  if (typeof provider !== 'string' || !provider) {
    throw new Error(`createSession requires a provider (got ${JSON.stringify(provider)})`);
  }
  if (!Array.isArray(workingDirectories) || workingDirectories.length !== 1) {
    throw new Error('createSession requires exactly one working directory');
  }
  if (typeof workingDirectories[0] !== 'string' || !workingDirectories[0].startsWith('file:')) {
    throw new Error('createSession working directories must be file: URIs');
  }
  if (config !== undefined && (config === null || typeof config !== 'object' || Array.isArray(config))) {
    throw new Error('createSession config must be a plain object when present');
  }
  if (progressToken !== undefined && (typeof progressToken !== 'string' || !progressToken)) {
    throw new Error('progressToken must be a non-empty string when present');
  }
  for (const key of Object.keys(params)) {
    if (!['channel', 'provider', 'workingDirectories', 'config', 'progressToken'].includes(key)) {
      throw new Error(`refusing to send createSession with unexpected parameter "${key}"`);
    }
  }
}

function assertControlAction(params) {
  if (!params || typeof params.channel !== 'string' || !params.channel) {
    throw new Error('dispatchAction requires a channel URI');
  }
  if (!Number.isInteger(params.clientSeq) || params.clientSeq < 1) {
    throw new Error(
      `dispatchAction requires a positive integer clientSeq (got ${JSON.stringify(params && params.clientSeq)})`,
    );
  }
  assertDispatchable(params.action);
}

// Shape validation, callable before a dispatch is attempted: a malformed action
// must fail as a validation error, not as a delivery ambiguity, and it must not
// consume a client sequence number or open an echo waiter.
export function assertDispatchable(action) {
  const type = action && action.type;
  if (!CONTROL.has(type)) {
    throw new Error(`refusing to dispatch "${type}": ${CONTROL_REFUSAL}`);
  }
  if (type === 'chat/toolCallConfirmed') assertToolCallConfirmed(action);
}

function assertToolCallConfirmed(action) {
  for (const key of Object.keys(action)) {
    if (!CONFIRM_KEYS.has(key)) {
      throw new Error(
        `refusing to dispatch chat/toolCallConfirmed: "${key}" is not part of this phase ` +
          `(allowed: ${[...CONFIRM_KEYS].join(', ')})`,
      );
    }
  }
  if (typeof action.turnId !== 'string' || !action.turnId) {
    throw new Error('chat/toolCallConfirmed requires a turnId');
  }
  if (typeof action.toolCallId !== 'string' || !action.toolCallId) {
    throw new Error('chat/toolCallConfirmed requires a toolCallId');
  }
  if (typeof action.approved !== 'boolean') {
    throw new Error(`chat/toolCallConfirmed requires an "approved" boolean (got ${JSON.stringify(action.approved)})`);
  }
  if (
    action.selectedOptionId !== undefined &&
    (typeof action.selectedOptionId !== 'string' || !action.selectedOptionId)
  ) {
    throw new Error('selectedOptionId must be a non-empty string when present');
  }

  if (action.approved) {
    if (!CONFIRM_REASONS.has(action.confirmed)) {
      throw new Error(
        `an approval requires confirmed ∈ {${[...CONFIRM_REASONS].join(', ')}} (got ${JSON.stringify(action.confirmed)})`,
      );
    }
    if (action.reason !== undefined) throw new Error('an approval must not carry a denial reason');
    if (action.reasonMessage !== undefined) throw new Error('an approval must not carry a reasonMessage');
    return;
  }

  if (!DENY_REASONS.has(action.reason)) {
    throw new Error(
      `a denial requires reason ∈ {${[...DENY_REASONS].join(', ')}} (got ${JSON.stringify(action.reason)})`,
    );
  }
  if (action.confirmed !== undefined) throw new Error('a denial must not carry a confirmation reason');
  if (action.reasonMessage !== undefined && typeof action.reasonMessage !== 'string') {
    throw new Error('reasonMessage must be a plain string when present');
  }
}

function closedError(reason) {
  const err = new Error(`AHP connection closed (${reason})`);
  err.code = 'CLOSED';
  return err;
}
