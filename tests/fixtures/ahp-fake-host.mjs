// A fake AHP host for the Phase 3 suites.
//
// It is a real WebSocket server (handshake, masked client frames, unmasked
// server frames, continuation frames) over TCP, speaking enough AHP for the
// production client: initialize, reconnect, subscribe, unsubscribe,
// listSessions, dispatchAction, ping.
//
// State is explicit and inspectable so a test can assert what the workshop did
// and what the host then reported — including the difference between an echo and
// an applied decision, and the fact that `complete` is not success.

import net from 'node:net';
import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const ROOT = 'ahp-root://';

export function encodeServerFrame(opcode, payload, fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const header = [];
  header.push((fin ? 0x80 : 0x00) | opcode);
  if (body.length < 126) header.push(body.length);
  else if (body.length < 65536) header.push(126, body.length >> 8, body.length & 0xff);
  else {
    header.push(127);
    const big = Buffer.alloc(8);
    big.writeBigUInt64BE(BigInt(body.length));
    for (const byte of big) header.push(byte);
  }
  return Buffer.concat([Buffer.from(header), body]);
}

export class ClientFrameReader {
  #buf = Buffer.alloc(0);
  #fragment = null;

  push(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    const messages = [];
    for (;;) {
      if (this.#buf.length < 2) break;
      const b0 = this.#buf[0];
      const b1 = this.#buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.#buf.length < 4) break;
        len = this.#buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.#buf.length < 10) break;
        len = Number(this.#buf.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (this.#buf.length < offset + 4) break;
        mask = this.#buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.#buf.length < offset + len) break;
      let payload = this.#buf.subarray(offset, offset + len);
      if (masked) {
        const copy = Buffer.alloc(len);
        for (let i = 0; i < len; i += 1) copy[i] = payload[i] ^ mask[i & 3];
        payload = copy;
      }
      this.#buf = this.#buf.subarray(offset + len);

      if (opcode === 0x8) messages.push({ close: true });
      else if (opcode === 0x9 || opcode === 0xa) continue;
      else if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1) this.#fragment = [];
        if (!this.#fragment) throw new Error('continuation without start');
        this.#fragment.push(payload);
        if (fin) {
          messages.push({ text: Buffer.concat(this.#fragment).toString('utf8') });
          this.#fragment = null;
        }
      }
    }
    return messages;
  }
}

function toolPart(toolCall) {
  return { kind: 'toolCall', toolCall };
}

export class FakeHost {
  #server = null;
  #sockets = new Set();

  constructor({ token, sessions = [], chats = {}, seq = 100 } = {}) {
    this.token = token || `test-token-${crypto.randomBytes(12).toString('hex')}`;
    this.state = {
      seq,
      clientId: null,
      initializeCalls: 0,
      reconnectCalls: 0,
      subscribeCalls: [],
      unsubscribed: [],
      dispatches: [],
      methods: [],
      reconnectMode: 'replay',
      toolCallMode: 'apply',
      cancelApplies: true,
      dropOnDispatch: false,
      rejectReason: null,
      sessions: new Map(),
      chats: new Map(),
      // ---------- creation ----------
      providers: [{ provider: 'copilotcli' }],
      createCalls: 0,
      createParams: [],
      createMode: 'ok', // ok | silent | drop | error
      materializeOnFirstSend: false,
      createError: { code: -32600, message: 'createSession rejected by the fake host' },
      createLifecycle: 'ready', // ready | creating | failed
      createReadyAfter: 0, // session snapshots served before a creating session turns ready
      createPathOverride: null,
      createExtraWorkingDirectory: null,
      createProviderOverride: null,
      createDefaultChat: null,
      createChatNonEmpty: false,
      createChatHistoryCursor: false,
      configSchema: null, // properties advertised by resolveSessionConfig
      configValues: {}, // host-resolved defaults
      echoCreateConfig: true, // whether the created session's values include the requested config
      resolveSessionConfigCalls: 0,
      resolveCalls: [],
      resolveError: null,
      sessionAddedNotifications: [],
    };
    for (const session of sessions) this.addSession(session);
    for (const [uri, chat] of Object.entries(chats)) this.addChat(uri, chat);
  }

  // ---------- state setup ----------

  addSession({ session, provider = 'copilotcli', title = 'session', status = 1, lifecycle = 'ready', chats = [], defaultChat = null, workingDirectories = ['file:///d%3A/DEV/mcp_server'], inputNeeded = [], config = undefined }) {
    this.state.sessions.set(session, {
      resource: session,
      provider,
      title,
      status,
      lifecycle,
      workingDirectories,
      chats: chats.map((uri) => ({ resource: uri })),
      defaultChat,
      inputNeeded,
      activeClients: [{ id: 'editor' }],
      changesets: [],
      ...(config === undefined ? {} : { config }),
    });
    return session;
  }

  addChat(uri, { status = 33, activeTurn = undefined, turns = [], queuedMessages = [], interactivity = undefined, changes = undefined, lifecycle = undefined } = {}) {
    this.state.chats.set(uri, {
      resource: uri,
      status,
      ...(activeTurn === undefined ? {} : { activeTurn }),
      turns,
      queuedMessages,
      ...(interactivity === undefined ? {} : { interactivity }),
      ...(changes === undefined ? {} : { changes }),
      ...(lifecycle === undefined ? {} : { lifecycle }),
    });
    return uri;
  }

  // Seed older turn pages that live only behind turnsNextCursor, the way an aged
  // out delegated turn does.
  addOlderTurns(chatUri, pages) {
    if (!this.state.olderTurns) this.state.olderTurns = new Map();
    this.state.olderTurns.set(chatUri, pages.map((page) => page.slice()));
    const chat = this.chat(chatUri);
    chat.turnsNextCursor = `page-${pages.length}`;
    chat.turns = chat.turns || [];
    return chat;
  }

  chat(uri) {
    const chat = this.state.chats.get(uri);
    if (!chat) throw new Error(`fake host has no chat ${uri}`);
    return chat;
  }

  session(uri) {
    const session = this.state.sessions.get(uri);
    if (!session) throw new Error(`fake host has no session ${uri}`);
    return session;
  }

  // A turn parked on a tool-call confirmation, exactly as a host reports it.
  pendingToolCall({ session, chat, turnId = 'turn-1', toolCall = {} }) {
    const call = {
      toolCallId: 'tc-1',
      toolName: 'runInTerminal',
      displayName: 'Terminal',
      invocationMessage: 'Run the build',
      status: 'pending-confirmation',
      ...toolCall,
    };
    const target = this.chat(chat);
    target.activeTurn = {
      id: turnId,
      startedAt: '2026-11-28T10:00:00.000Z',
      responseParts: [toolPart(call)],
      usage: {},
    };
    target.status = 8;
    this.session(session).inputNeeded = [
      { id: `in-${call.toolCallId}`, chat, kind: 'toolConfirmation', turnId, toolCall: call },
    ];
    this.session(session).status = 24;
    return call;
  }

  // ---------- lifecycle ----------

  async listen(kind = 'tcp') {
    this.#server = net.createServer((socket) => this.#accept(socket));
    const address =
      kind === 'pipe'
        ? { path: `\\\\.\\pipe\\ahp-phase3-${crypto.randomBytes(6).toString('hex')}` }
        : { host: '127.0.0.1', port: 0 };
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(address, resolve);
    });
    if (kind === 'pipe') return { kind: 'pipe', path: address.path };
    return { kind: 'tcp', host: '127.0.0.1', port: this.#server.address().port };
  }

  get openConnections() {
    return this.#sockets.size;
  }

  async close() {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    if (!this.#server) return;
    await new Promise((resolve) => this.#server.close(resolve));
    this.#server = null;
  }

  dropConnections() {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }

  #accept(socket) {
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
    socket.on('error', () => {});
    const reader = new ClientFrameReader();
    let handshake = Buffer.alloc(0);

    const send = (value) => {
      if (!socket.ahpSend) return;
      socket.ahpSend(value);
    };

    socket.on('data', (chunk) => {
      if (!socket.ahpReady) {
        handshake = Buffer.concat([handshake, chunk]);
        const end = handshake.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = handshake.subarray(0, end).toString('utf8');
        const rest = handshake.subarray(end + 4);
        const lines = head.split('\r\n');
        const target = (lines[0].split(' ')[1] || '/').replace(/^\/+/, '/');
        const presented = new URL(target, 'http://localhost').searchParams.get('tkn');
        const keyLine = lines.find((line) => /^sec-websocket-key:/i.test(line));
        const key = keyLine ? keyLine.slice(keyLine.indexOf(':') + 1).trim() : '';
        if (presented !== this.token) {
          socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        socket.ahpReady = true;
        socket.ahpSend = (value) => socket.write(encodeServerFrame(0x1, JSON.stringify(value)));
        if (rest.length) onFrames(rest);
        return;
      }
      onFrames(chunk);
    });

    const onFrames = (chunk) => {
      for (const message of reader.push(chunk)) {
        if (message.close) {
          socket.end();
          continue;
        }
        let request;
        try {
          request = JSON.parse(message.text);
        } catch {
          continue;
        }
        this.state.methods.push(request.method);
        this.#handle(request, send);
      }
    };
  }

  #handle(request, send) {
    const respond = (result) => send({ jsonrpc: '2.0', id: request.id, result });
    const failWith = (code, message, data) =>
      send({ jsonrpc: '2.0', id: request.id, error: { code, message, ...(data ? { data } : {}) } });

    if (request.method === 'initialize') {
      this.state.initializeCalls += 1;
      this.state.clientId = request.params.clientId;
      const subscriptions = request.params.initialSubscriptions || [];
      respond({
        protocolVersion: '1.2.0',
        serverSeq: this.state.seq,
        serverInfo: { name: 'fake-agent-host', version: '1.148.0' },
        environment: { pathStyle: 'windows' },
        snapshots: subscriptions.map((uri) => this.snapshot(uri)),
      });
      return;
    }

    if (request.method === 'ping') {
      respond({});
      return;
    }

    if (request.method === 'reconnect') {
      this.state.reconnectCalls += 1;
      if (this.state.reconnectMode === 'replay') {
        respond({ type: 'replay', actions: this.state.replayActions || [], missing: [] });
        return;
      }
      respond({
        type: 'snapshot',
        snapshots: (request.params.subscriptions || []).map((uri) => this.snapshot(uri)),
      });
      return;
    }

    if (request.method === 'subscribe') {
      this.state.subscribeCalls.push(request.params.channel);
      respond({ snapshot: this.snapshot(request.params.channel) });
      return;
    }

    if (request.method === 'unsubscribe') {
      this.state.unsubscribed.push(request.params.channel);
      respond({});
      return;
    }

    if (request.method === 'fetchTurns') {
      const channel = request.params.channel;
      const chat = this.state.chats.get(channel);
      this.state.fetchTurnsCalls = (this.state.fetchTurnsCalls || 0) + 1;
      const pages = this.state.olderTurns && this.state.olderTurns.get(channel);
      if (!chat || !pages || !pages.length) {
        respond({});
        return;
      }
      const batch = pages.shift();
      chat.turns = [...batch, ...(chat.turns || [])];
      chat.turnsNextCursor = pages.length ? `page-${pages.length}` : undefined;
      respond({});
      this.emit(channel, { type: 'chat/turnsLoaded', turns: batch.map((turn) => ({ id: turn.id })) });
      return;
    }

    if (request.method === 'listSessions') {      this.state.listSessionsCalls = (this.state.listSessionsCalls || 0) + 1;
      respond({
        items: [...this.state.sessions.values()].map((session) => ({
          resource: session.resource,
          provider: session.provider,
          title: session.title,
          status: session.status,
          workingDirectories: session.workingDirectories,
          defaultChat: session.defaultChat,
          modifiedAt: '2026-11-28T10:00:00.000Z',
        })),
      });
      return;
    }

    if (request.method === 'dispatchAction') {
      const { channel, clientSeq, action } = request.params || {};
      this.state.dispatches.push({ channel, clientSeq, action, hasId: request.id !== undefined });
      if (this.state.dropOnDispatch) {
        this.dropConnections();
        return;
      }
      const origin = { clientId: this.state.clientId, clientSeq };
      if (this.state.rejectReason) {
        this.echo(send, { channel, action, origin, rejectionReason: this.state.rejectReason });
        return;
      }
      const applied = this.apply(channel, action);
      this.echo(send, { channel, action: applied.echoAction || action, origin });
      for (const follow of applied.follow || []) this.emit(follow.channel, follow.action);
      return;
    }

    if (request.method === 'resolveSessionConfig') {
      this.state.resolveSessionConfigCalls += 1;
      this.state.resolveCalls.push(request.params || {});
      if (this.state.resolveError) {
        failWith(this.state.resolveError.code || -32603, this.state.resolveError.message || 'resolve failed');
        return;
      }
      respond({
        schema: { type: 'object', properties: { ...(this.state.configSchema || {}) } },
        values: { ...this.state.configValues },
      });
      return;
    }

    if (request.method === 'createSession') {
      const params = request.params || {};
      this.state.createCalls += 1;
      this.state.createParams.push(params);
      if (this.state.createMode === 'drop') {
        this.dropConnections();
        return;
      }
      if (this.state.createMode === 'silent') return;
      if (this.state.createMode === 'error') {
        failWith(this.state.createError.code, this.state.createError.message);
        return;
      }

      const requested = params.channel;
      const provider = this.state.createProviderOverride || params.provider;
      const workingDirectories = (this.state.createPathOverride
        ? [this.state.createPathOverride]
        : params.workingDirectories
      ).concat(this.state.createExtraWorkingDirectory ? [this.state.createExtraWorkingDirectory] : []);
      const chat = this.state.createDefaultChat || `ahp-chat:/${crypto.randomUUID()}`;
      this.addSession({
        session: requested,
        provider,
        title: 'new session',
        status: 1,
        lifecycle: this.state.createLifecycle,
        chats: [chat],
        defaultChat: chat,
        workingDirectories,
        config: {
          schema: { type: 'object', properties: { ...(this.state.configSchema || {}) } },
          values: {
            ...this.state.configValues,
            ...(this.state.echoCreateConfig ? params.config || {} : {}),
          },
        },
      });
      if (this.state.createLifecycle === 'creating' && this.state.createReadyAfter > 0) {
        this.state.sessions.get(requested).pendingReadyAfter = this.state.createReadyAfter;
      }
      this.addChat(chat, {
        status: 1,
        ...(this.state.createChatNonEmpty
          ? {
              turns: [
                {
                  id: 'pre-existing-turn',
                  state: 'complete',
                  startedAt: '2026-11-28T10:00:00.000Z',
                  message: { text: 'already here', origin: { kind: 'user' } },
                  responseParts: [],
                  usage: {},
                },
              ],
            }
          : {}),
      });
      if (this.state.createChatHistoryCursor) this.chat(chat).turnsNextCursor = 'page-1';
      this.state.sessionAddedNotifications.push(requested);
      this.emit(ROOT, { type: 'root/sessionAdded', session: requested });
      // The verified contract: success is `null`, and the session is observed by
      // subscribing to the URI the client itself chose.
      respond(null);
      return;
    }

    failWith(-32601, `unsupported method ${request.method}`);
  }

  // ---------- state application ----------

  apply(channel, action) {
    const chat = this.state.chats.get(channel);
    if (!chat || !action) return {};

    if (action.type === 'chat/pendingMessageSet') {
      const entry = { id: action.id, kind: action.kind, message: action.message };
      const index = chat.queuedMessages.findIndex((item) => item.id === action.id);
      if (index >= 0) chat.queuedMessages[index] = entry;
      else chat.queuedMessages.push(entry);
      if (this.state.materializeOnFirstSend && action.kind === 'queued') {
        const session = [...this.state.sessions.values()].find(candidate => candidate.defaultChat === channel);
        if (!session) throw new Error('materialization fixture needs the default chat owner');
        chat.queuedMessages = chat.queuedMessages.filter(item => item.id !== action.id);
        session.lifecycle = 'ready';
        session.status = 8;
        chat.status = 8;
        chat.activeTurn = {
          id: 'turn-materialized', startedAt: '2026-11-28T20:00:00.000Z',
          message: action.message, responseParts: [],
        };
        this.emit(channel, { type: 'chat/pendingMessageRemoved', kind: 'queued', id: action.id });
        this.emit(session.resource, { type: 'session/ready' });
        this.emit(channel, {
          type: 'chat/turnStarted', turnId: 'turn-materialized', startedAt: '2026-11-28T20:00:00.000Z',
          message: action.message, queuedMessageId: action.id,
        });
      }
      return {};
    }

    if (action.type === 'chat/pendingMessageRemoved') {
      chat.queuedMessages = chat.queuedMessages.filter(
        (item) => !(item.id === action.id && (item.kind || 'queued') === action.kind),
      );
      return {};
    }

    if (action.type === 'chat/turnCancelled') {
      if (this.state.cancelApplies === false) return {};
      chat.activeTurn = null;
      chat.turns = chat.turns || [];
      if (!chat.turns.some((turn) => turn.id === action.turnId)) {
        chat.turns.push({ id: action.turnId, state: 'cancelled', message: { text: '', origin: { kind: 'user' } }, responseParts: [] });
      }
      return {};
    }

    if (action.type === 'chat/toolCallConfirmed') {
      if (this.state.toolCallMode === 'noop') return {};
      const decision =
        this.state.toolCallMode === 'opposite' ? (action.approved ? 'deny' : 'approve') : action.approved ? 'approve' : 'deny';
      const call = this.findToolCall(chat, action.turnId, action.toolCallId);
      if (!call) return {};
      if (decision === 'approve') {
        call.status = 'running';
        call.confirmed = 'user-action';
      } else {
        call.status = 'cancelled';
        call.reason = action.reason || 'denied';
        if (action.reasonMessage) call.reasonMessage = action.reasonMessage;
      }
      const follow = [];
      for (const session of this.state.sessions.values()) {
        const index = (session.inputNeeded || []).findIndex(
          (entry) => entry.kind === 'toolConfirmation' && entry.toolCall && entry.toolCall.toolCallId === action.toolCallId,
        );
        if (index >= 0) {
          const [removed] = session.inputNeeded.splice(index, 1);
          follow.push({ channel: session.resource, action: { type: 'session/inputNeededRemoved', id: removed.id } });
          if (!session.inputNeeded.length) session.status = 8;
        }
      }
      return { follow };
    }

    return {};
  }

  findToolCall(chat, turnId, toolCallId) {
    const sources = [];
    if (chat.activeTurn && chat.activeTurn.id === turnId) sources.push(chat.activeTurn);
    for (const turn of chat.turns || []) if (turn && turn.id === turnId) sources.push(turn);
    for (const source of sources) {
      for (const part of source.responseParts || []) {
        if (part && part.kind === 'toolCall' && part.toolCall && part.toolCall.toolCallId === toolCallId) return part.toolCall;
      }
    }
    return null;
  }

  snapshot(uri) {
    const fromSeq = this.state.seq;
    if (uri === ROOT) {
      return {
        resource: ROOT,
        state: { agents: this.state.providers, activeSessions: this.state.sessions.size },
        fromSeq,
      };
    }
    const session = this.state.sessions.get(uri);
    if (session) {
      // A creating session turns ready after the configured number of reads, so
      // readiness is something the client has to observe rather than assume.
      if (session.pendingReadyAfter !== undefined) {
        if (session.pendingReadyAfter <= 0) {
          session.lifecycle = 'ready';
          delete session.pendingReadyAfter;
        } else {
          session.pendingReadyAfter -= 1;
        }
      }
      return {
        resource: uri,
        state: {
          resource: uri,
          provider: session.provider,
          title: session.title,
          status: session.status,
          lifecycle: session.lifecycle,
          workingDirectories: session.workingDirectories,
          chats: session.chats,
          defaultChat: session.defaultChat,
          activeClients: session.activeClients,
          changesets: session.changesets,
          inputNeeded: session.inputNeeded,
          ...(session.config === undefined ? {} : { config: session.config }),
        },
        fromSeq,
      };
    }
    const chat = this.state.chats.get(uri);
    if (chat) {
      return {
        resource: uri,
        state: {
          resource: uri,
          provider: 'copilotcli',
          title: 'chat',
          status: chat.status,
          ...(chat.activeTurn ? { activeTurn: chat.activeTurn } : {}),
          turns: chat.turns || [],
          queuedMessages: chat.queuedMessages || [],
          ...(chat.turnsNextCursor ? { turnsNextCursor: chat.turnsNextCursor } : {}),
          ...(chat.interactivity === undefined ? {} : { interactivity: chat.interactivity }),
          ...(chat.changes === undefined ? {} : { changes: chat.changes }),
          ...(chat.lifecycle === undefined ? {} : { lifecycle: chat.lifecycle }),
        },
        fromSeq,
      };
    }
    return { resource: uri, state: {}, fromSeq };
  }

  // ---------- emission ----------

  echo(send, { channel, action, origin, rejectionReason }) {
    this.state.seq += 1;
    send({
      jsonrpc: '2.0',
      method: 'action',
      params: {
        channel,
        action,
        serverSeq: this.state.seq,
        origin,
        ...(rejectionReason ? { rejectionReason } : {}),
      },
    });
  }

  // Server-originated action, broadcast to every client.
  emit(channel, action, { serverSeq } = {}) {
    if (serverSeq === undefined) this.state.seq += 1;
    const seq = serverSeq === undefined ? this.state.seq : serverSeq;
    const envelope = {
      jsonrpc: '2.0',
      method: 'action',
      params: { channel, action, serverSeq: seq },
    };
    this.lastEnvelope = envelope;
    for (const socket of this.#sockets) {
      if (!socket.ahpSend) continue;
      socket.ahpSend(envelope);
    }
    return seq;
  }

  // Re-sends the last envelope verbatim — the replay a reconnect recovery or a
  // duplicate delivery would produce.
  replay() {
    if (!this.lastEnvelope) throw new Error('nothing to replay');
    for (const socket of this.#sockets) {
      if (!socket.ahpSend) continue;
      socket.ahpSend(this.lastEnvelope);
    }
  }

  // An interrupted response exactly as VS Code 1.148 produces it (BYOK bridge):
  // the sentence is appended to a markdown part, then the turn completes. There
  // is no ErrorResponsePart and no error code.
  endTurnInterrupted({ session, chat, turnId, standalone = false, marker = 'Response interrupted: the model stopped before finishing. Try again.' }) {
    const target = this.chat(chat);
    const parts = [...((target.activeTurn && target.activeTurn.responseParts) || [])];
    if (standalone) {
      parts.push({ kind: 'markdown', content: `_${marker}_` });
    } else {
      const index = parts.map((part) => part.kind).lastIndexOf('markdown');
      if (index >= 0) {
        const existing = parts[index].content;
        const text = typeof existing === 'string' ? existing : existing && existing.markdown ? existing.markdown : '';
        parts[index] = { kind: 'markdown', content: `${text}\n\n_${marker}_` };
      } else {
        parts.push({ kind: 'markdown', content: `Working.\n\n_${marker}_` });
      }
    }
    const turn = {
      id: turnId,
      state: 'complete',
      startedAt: '2026-11-28T10:00:00.000Z',
      duration: 1200,
      message: { text: 'do the thing', origin: { kind: 'user' } },
      responseParts: parts,
      usage: {},
    };
    target.turns = [...(target.turns || []), turn];
    target.activeTurn = null;
    target.status = 1;
    this.session(session).status = 1;
    return turn;
  }

  endTurnFailed({ session, chat, turnId, error = { errorType: 'providerError', message: 'provider failed' }, resumable }) {
    const target = this.chat(chat);
    const turn = {
      id: turnId,
      state: 'error',
      startedAt: '2026-11-28T10:00:00.000Z',
      duration: 300,
      message: { text: 'do the thing', origin: { kind: 'user' } },
      responseParts: [
        { kind: 'error', error, ...(resumable === undefined ? {} : { resumable }) },
      ],
      usage: {},
    };
    target.turns = [...(target.turns || []), turn];
    target.activeTurn = null;
    target.status = 1;
    this.session(session).status = 1;
    return turn;
  }

  endTurnComplete({ session, chat, turnId, responseParts = [] }) {
    const target = this.chat(chat);
    const turn = {
      id: turnId,
      state: 'complete',
      startedAt: '2026-11-28T10:00:00.000Z',
      duration: 900,
      message: { text: 'do the thing', origin: { kind: 'user' } },
      responseParts,
      usage: {},
    };
    target.turns = [...(target.turns || []), turn];
    target.activeTurn = null;
    target.status = 1;
    this.session(session).status = 1;
    return turn;
  }
}
