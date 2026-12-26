// Agent Host Protocol observer — behavioural tests against a fake AHP host.
//
// The fake host is a real WebSocket server (handshake, masked client frames,
// unmasked server frames, continuation frames) over an ephemeral TCP port, and
// over a named pipe on Windows. It speaks enough AHP to exercise the production
// client: initialize, reconnect, subscribe, unsubscribe, listSessions, ping.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { openSocket } from '../src/agents/agents/ws.js';
import { Host } from '../src/agents/agents/host.js';
import { buildEndpoints, identityOf } from '../src/agents/agents/registry.js';
import { phaseOf, nativePath, projectSessionSummary } from '../src/agents/agents/project.js';
import * as agent from '../src/agents/agents/index.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ROOT = 'ahp-root://';
const SESSION = 'ahp-session:/11111111-1111-1111-1111-111111111111';
const CHAT = 'ahp-chat:/22222222-2222-2222-2222-222222222222';
const TOKEN = 'test-token-' + crypto.randomBytes(12).toString('hex');

// ---------- fake host ----------

function encodeServerFrame(opcode, payload, fin = true) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const header = [];
  header.push((fin ? 0x80 : 0x00) | opcode);
  if (body.length < 126) {
    header.push(body.length);
  } else if (body.length < 65536) {
    header.push(126, body.length >> 8, body.length & 0xff);
  } else {
    header.push(127);
    const big = Buffer.alloc(8);
    big.writeBigUInt64BE(BigInt(body.length));
    for (const byte of big) header.push(byte);
  }
  return Buffer.concat([Buffer.from(header), body]);
}

class ClientFrameReader {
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

      if (opcode === 0x8) {
        messages.push({ close: true });
      } else if (opcode === 0x9 || opcode === 0xa) {
        continue;
      } else if (opcode === 0x1 || opcode === 0x0) {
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

class FakeHost {
  #server = null;
  #sockets = new Set();
  #state;

  constructor(state = {}) {
    this.#state = {
      seq: 100,
      initializeCalls: 0,
      reconnectCalls: 0,
      reconnectSeqs: [],
      subscribeCalls: 0,
      methods: [],
      reconnectMode: 'replay',
      subscriptions: [],
      sessionPages: null,
      sessionStatus: 8,
      chatParts: [],
      dispatches: [],
      turns: [],
      queuedMessages: [],
      sessions: [
        summary(SESSION, { status: 8, title: 'running work', modifiedAt: '2026-11-28T10:00:00.000Z' }),
        summary('ahp-session:/idle-one', { status: 1, modifiedAt: '2026-11-28T09:00:00.000Z' }),
        summary('ahp-session:/done-two', { status: 33, modifiedAt: '2026-11-27T09:00:00.000Z' }),
        summary('ahp-session:/archived', { status: 1 | 64, modifiedAt: '2026-11-26T09:00:00.000Z' }),
      ],
      ...state,
    };
  }

  get state() {
    return this.#state;
  }

  get sessions() {
    return this.#state.sessions;
  }

  async listen(kind = 'tcp') {
    this.#server = net.createServer((socket) => this.#accept(socket));
    const address =
      kind === 'pipe'
        ? `\\\\.\\pipe\\ahp-test-${crypto.randomBytes(6).toString('hex')}`
        : { host: '127.0.0.1', port: 0 };

    await new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(address, resolve);
    });

    if (kind === 'pipe') return { kind: 'pipe', path: address };
    return { kind: 'tcp', host: '127.0.0.1', port: this.#server.address().port };
  }

  #accept(socket) {
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
    const reader = new ClientFrameReader();
    let handshake = Buffer.alloc(0);

    const send = (value, { fragment = 0 } = {}) => {
      const text = JSON.stringify(value);
      if (!fragment) {
        socket.write(encodeServerFrame(0x1, text));
        return;
      }
      const size = Math.ceil(text.length / fragment);
      let index = 0;
      let first = true;
      while (index < text.length) {
        const part = text.slice(index, index + size);
        index += size;
        socket.write(encodeServerFrame(first ? 0x1 : 0x0, part, index >= text.length));
        first = false;
      }
    };

    socket.on('error', () => {});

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

        if (presented !== TOKEN) {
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
        socket.ahpSend = send;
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
        this.#state.methods.push(request.method);
        this.#handle(request, send, socket);
      }
    };
  }

  #handle(request, send, socket) {
    const respond = (result) => send({ jsonrpc: '2.0', id: request.id, result });
    const failWith = (code, message, data) =>
      send({ jsonrpc: '2.0', id: request.id, error: { code, message, ...(data ? { data } : {}) } });

    if (request.method === 'initialize') {
      this.#state.initializeCalls += 1;
      this.#state.clientId = request.params.clientId;
      this.#state.initialSubscriptions = request.params.initialSubscriptions || [];
      if (this.#state.initializeError) {
        failWith(-32005, 'unsupported protocol version', this.#state.initializeError);
        return;
      }
      for (const uri of request.params.initialSubscriptions || []) {
        if (!this.#state.subscriptions.includes(uri)) this.#state.subscriptions.push(uri);
      }
      respond({
        protocolVersion: '1.2.0',
        serverSeq: this.#state.seq,
        serverInfo: { name: 'fake-agent-host', version: '1.148.0' },
        environment: { pathStyle: 'windows' },
        snapshots: (request.params.initialSubscriptions || []).map((uri) => this.#snapshot(uri)),
      });
      return;
    }

    if (request.method === 'ping') {
      respond({});
      return;
    }

    if (request.method === 'reconnect') {
      this.#state.reconnectCalls += 1;
      this.#state.lastSeenServerSeq = request.params.lastSeenServerSeq;
      this.#state.reconnectSeqs.push(request.params.lastSeenServerSeq);
      this.#state.reconnectClientId = request.params.clientId;
      if (this.#state.reconnectMode === 'error') {
        failWith(-32005, 'cannot resume');
        return;
      }
      if (this.#state.reconnectMode === 'bogus') {
        respond({ type: 'bogus', actions: [] });
        return;
      }
      if (this.#state.reconnectMode === 'snapshotRootOnly') {
        respond({ type: 'snapshot', snapshots: [this.#snapshot(ROOT)] });
        return;
      }
      if (this.#state.reconnectMode === 'snapshot') {
        respond({
          type: 'snapshot',
          snapshots: request.params.subscriptions.map((uri) => this.#snapshot(uri)),
        });
        return;
      }
      respond({ type: 'replay', actions: this.#state.replayActions || [], missing: [] });
      return;
    }

    if (request.method === 'subscribe') {
      this.#state.subscribeCalls += 1;
      if (!this.#state.subscriptions.includes(request.params.channel)) {
        this.#state.subscriptions.push(request.params.channel);
      }
      // Models consumption that lands while a state read is in flight: the
      // action notifications are written before the snapshot response.
      const hook = this.#state.consumeOnNextSubscribe;
      if (hook && hook.channel === request.params.channel) {
        const last = this.#state.dispatches[this.#state.dispatches.length - 1];
        const id = hook.id || (last && last.action && last.action.id);
        const pending = id && this.#queueOf(hook.channel).some((entry) => entry.id === id);
        if (pending) {
          this.#state.consumeOnNextSubscribe = null;
          const list = this.#queueOf(hook.channel);
          for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].id === id) list.splice(i, 1);
          this.#setActive(hook.channel, {
            id: hook.activeTurn || hook.turnId,
            startedAt: '2026-11-28T11:30:00.000Z',
            responseParts: [],
          });
          this.emit(hook.channel, { type: 'chat/pendingMessageRemoved', kind: 'queued', id });
          this.emit(hook.channel, {
            type: 'chat/turnStarted',
            turnId: hook.turnId,
            startedAt: '2026-11-28T11:30:00.000Z',
            message: { text: 'consumed while reading', origin: { kind: 'user' } },
            queuedMessageId: id,
          });
        }
      }
      respond({ snapshot: this.#snapshot(request.params.channel) });
      return;
    }

    if (request.method === 'unsubscribe') {
      this.#state.unsubscribed = this.#state.unsubscribed || [];
      this.#state.unsubscribed.push(request.params.channel);
      respond({});
      return;
    }

    if (request.method === 'listSessions') {
      if (request.params.channel !== ROOT) {
        failWith(-32602, 'listSessions must target ahp-root://');
        return;
      }
      if (this.#state.endlessPages) {
        respond({ items: [summary('ahp-session:/endless')], nextCursor: 'next' });
        return;
      }
      const pages = this.#state.sessionPages;
      if (!pages) {
        respond({ items: this.sessions });
        return;
      }
      const index = request.params.cursor ? Number(request.params.cursor) : 0;
      respond({ items: pages[index], nextCursor: index + 1 < pages.length ? String(index + 1) : undefined });
      return;
    }

    if (request.method === 'dispatchAction') {
      const { channel, clientSeq, action } = request.params || {};
      this.#state.dispatches.push({
        channel,
        clientSeq,
        action,
        hasId: request.id !== undefined,
        paramKeys: Object.keys(request.params || {}).sort(),
      });

      if (this.#state.dropOnDispatch) {
        for (const socket of this.#sockets) socket.destroy();
        this.#sockets.clear();
        return;
      }
      if (this.#state.dispatchMode === 'ignore') return;

      const origin = {
        clientId: this.#state.echoClientId || this.#state.clientId,
        clientSeq,
      };
      if (this.#state.dispatchMode === 'reject') {
        this.#echo(send, { channel, action, origin, rejectionReason: this.#state.rejectionReason });
        return;
      }

      this.#apply(channel, action);
      this.#echo(send, { channel, action, origin });
      this.#consume(channel, action);
      return;
    }

    failWith(-32601, `unsupported method ${request.method}`);
  }

  #isSecondChat(channel) {
    return this.#state.secondChat !== undefined && channel === this.#state.secondChat;
  }

  #queueOf(channel) {
    const key = this.#isSecondChat(channel) ? 'secondChatQueued' : 'queuedMessages';
    if (!Array.isArray(this.#state[key])) this.#state[key] = [];
    return this.#state[key];
  }

  #turnsOf(channel) {
    const key = this.#isSecondChat(channel) ? 'secondChatTurns' : 'turns';
    if (!Array.isArray(this.#state[key])) this.#state[key] = [];
    return this.#state[key];
  }

  #setActive(channel, activeTurn) {
    if (this.#isSecondChat(channel)) this.#state.secondChatActiveTurn = activeTurn;
    else this.#state.activeTurnOverride = activeTurn;
  }

  #echo(send, { channel, action, origin, rejectionReason }) {
    this.#state.seq += 1;
    send({
      jsonrpc: '2.0',
      method: 'action',
      params: {
        channel,
        action,
        serverSeq: this.#state.seq,
        origin,
        ...(rejectionReason ? { rejectionReason } : {}),
      },
    });
  }

  #apply(channel, action) {
    if (!action || typeof action.type !== 'string') return;
    if (action.type === 'chat/pendingMessageSet' && this.#state.stripMessageModel) {
      // Models a host that drops the message's model selection.
      action.message = { text: action.message.text, origin: action.message.origin };
    }

    if (action.type === 'chat/pendingMessageSet') {
      const list = this.#queueOf(channel);
      const index = list.findIndex((entry) => entry.id === action.id);
      const entry = { id: action.id, kind: action.kind, message: action.message };
      if (index >= 0) list[index] = entry;
      else list.push(entry);
      return;
    }

    if (action.type === 'chat/pendingMessageRemoved') {
      const list = this.#queueOf(channel);
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].id === action.id && (list[i].kind || 'queued') === action.kind) list.splice(i, 1);
      }
      return;
    }

    if (action.type === 'chat/toolCallConfirmed') {
      const call = this.#state.toolCall;
      if (!call || call.toolCallId !== action.toolCallId) return;
      call.status = action.approved ? 'running' : 'cancelled';
      if (!action.approved) call.reason = action.reason || 'denied';
      const list = this.#state.inputNeeded || [];
      const index = list.findIndex((entry) => entry.toolCall && entry.toolCall.toolCallId === action.toolCallId);
      if (index >= 0) list.splice(index, 1);
      return;
    }

    if (action.type === 'chat/turnCancelled') {
      // `cancelApplies: false` models the verified VS Code divergence: the host
      // echoes the cancellation and does nothing.
      if (this.#state.cancelApplies === false) return;
      this.#setActive(channel, null);
      const turns = this.#turnsOf(channel);
      if (!turns.some((turn) => turn.id === action.turnId)) turns.push({ id: action.turnId, state: 'cancelled' });
    }
  }

  #consume(channel, action) {
    if (!action || action.type !== 'chat/pendingMessageSet') return;

    if (action.kind === 'queued' && this.#state.withdrawOnSet) {
      // A user withdraws the message while an unrelated turn is running: the
      // entry disappears and a removal is observed, but nothing started.
      const list = this.#queueOf(channel);
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].id === action.id) list.splice(i, 1);
      this.#setActive(channel, { id: 'turn-unrelated', startedAt: '2026-11-28T10:59:00.000Z', responseParts: [] });
      this.emit(channel, { type: 'chat/pendingMessageRemoved', kind: 'queued', id: action.id });
      return;
    }

    if (action.kind === 'queued' && this.#state.autoConsumeQueued) {
      const turnId = this.#state.nextTurnId || 'turn-new';
      const list = this.#queueOf(channel);
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].id === action.id) list.splice(i, 1);
      this.emit(channel, { type: 'chat/pendingMessageRemoved', kind: 'queued', id: action.id });
      this.#setActive(channel, {
        id: this.#state.activeTurnAfterConsume || turnId,
        startedAt: '2026-11-28T11:00:00.000Z',
        responseParts: [],
      });
      this.emit(channel, {
        type: 'chat/turnStarted',
        turnId,
        startedAt: '2026-11-28T11:00:00.000Z',
        message: action.message,
        queuedMessageId: action.id,
      });
      return;
    }

    if (action.kind === 'steering' && this.#state.steerConsume) {
      const list = this.#queueOf(channel);
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].id === action.id) list.splice(i, 1);
      this.emit(channel, { type: 'chat/pendingMessageRemoved', kind: 'steering', id: action.id });
    }
  }

  #snapshot(uri) {
    const fromSeq = this.#state.fromSeqOverride === undefined ? this.#state.seq : this.#state.fromSeqOverride;

    if (uri === ROOT) {
      return {
        resource: ROOT,
        state: {
          agents: this.#state.providers || [{ provider: 'copilotcli' }, { provider: 'claude' }],
          activeSessions: 2,
        },
        fromSeq,
      };
    }
    if (uri === SESSION) {
      return {
        resource: SESSION,
        state: {
          resource: SESSION,
          provider: 'copilotcli',
          title: 'running work',
          status: this.#state.sessionStatus,
          lifecycle: this.#state.sessionLifecycle === undefined ? 'ready' : this.#state.sessionLifecycle,
          workingDirectories: ['file:///d%3A/DEV/mcp_server'],
          chats: [{ resource: CHAT }, { resource: 'ahp-chat:/other' }],
          defaultChat: CHAT,
          activeClients: [{ id: 'editor' }],
          changesets: [{ uriTemplate: 'ahp-changeset:/x' }],
          ...(this.#state.inputNeeded ? { inputNeeded: this.#state.inputNeeded } : {}),
        },
        fromSeq,
      };
    }
    if (uri === CHAT) {
      const activeTurn =
        this.#state.activeTurnOverride !== undefined
          ? this.#state.activeTurnOverride
          : {
              id: 'turn-1',
              startedAt: '2026-11-28T10:00:00.000Z',
              responseParts: this.#state.chatParts,
              usage: {},
            };
      return {
        resource: CHAT,
        state: {
          resource: CHAT,
          status: this.#state.chatParts.length ? 8 : 33,
          ...(activeTurn ? { activeTurn } : {}),
          ...(this.#state.chatLifecycle === undefined ? {} : { lifecycle: this.#state.chatLifecycle }),
          ...(this.#state.interactivity === undefined ? {} : { interactivity: this.#state.interactivity }),
          turns: this.#state.turns,
          queuedMessages: this.#state.queuedMessages,
          backgroundWork: [{ kind: 'shell', label: 'npm test' }],
        },
        fromSeq,
      };
    }
    if (this.#isSecondChat(uri)) {
      const activeTurn =
        this.#state.secondChatActiveTurn === undefined
          ? { id: 'turn-second', startedAt: '2026-11-28T09:30:00.000Z', responseParts: [] }
          : this.#state.secondChatActiveTurn;
      return {
        resource: uri,
        state: {
          resource: uri,
          status: activeTurn ? 8 : 33,
          ...(activeTurn ? { activeTurn } : {}),
          ...(this.#state.secondChatInteractivity === undefined
            ? {}
            : { interactivity: this.#state.secondChatInteractivity }),
          turns: this.#turnsOf(uri),
          queuedMessages: this.#queueOf(uri),
        },
        fromSeq,
      };
    }
    return { resource: uri, state: {}, fromSeq };
  }

  // Push an action to every connected client (server-originated notification).
  emit(channel, action, { fragment = 0 } = {}) {
    this.#state.seq += 1;
    const envelope = {
      jsonrpc: '2.0',
      method: 'action',
      params: { channel, action, serverSeq: this.#state.seq },
    };
    for (const socket of this.#sockets) {
      if (!socket.ahpSend) continue;
      if (fragment) {
        const text = JSON.stringify(envelope);
        const size = Math.ceil(text.length / fragment);
        let index = 0;
        let first = true;
        while (index < text.length) {
          const part = text.slice(index, index + size);
          index += size;
          socket.write(encodeServerFrame(first ? 0x1 : 0x0, part, index >= text.length));
          first = false;
        }
      } else {
        socket.ahpSend(envelope);
      }
    }
    return this.#state.seq;
  }

  dropConnections() {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }

  get openConnections() {
    return this.#sockets.size;
  }

  async close() {
    this.dropConnections();
    if (!this.#server) return;
    await new Promise((resolve) => this.#server.close(resolve));
    this.#server = null;
  }
}

function summary(resource, overrides = {}) {
  return {
    resource,
    provider: 'copilotcli',
    title: 'session',
    status: 8,
    workingDirectories: ['file:///d%3A/DEV/mcp_server'],
    defaultChat: CHAT,
    modifiedAt: '2026-11-28T10:00:00.000Z',
    ...overrides,
  };
}

function makeDescriptor(transport, overrides = {}) {
  return {
    id: 'code-testhost',
    product: 'Code',
    type: 'editor',
    pid: process.pid,
    instanceId: 'test-instance',
    protocolVersion: '1.2.0',
    transport,
    entryFile: null,
    alive: true,
    ...overrides,
  };
}

function liveHost(transport, config = {}) {
  return new Host({
    descriptor: makeDescriptor(transport),
    config: { connectTimeoutMs: 1500, requestTimeoutMs: 1500, ...config },
    tokenResolver: () => TOKEN,
  });
}

async function withFakeHost(kind, run, state) {
  const fake = new FakeHost(state);
  const transport = await fake.listen(kind);
  try {
    await run(fake, transport);
  } finally {
    await fake.close();
  }
}

// ---------- registry ----------

test('registry: accepts schema v2 entries, ignores v1, dead pids and non-identity file names', () => {
  const alive = { type: 'editor', pid: 42, instanceId: 'abc', protocolVersion: '1.2.0', schemaVersion: 2, endpoint: { type: 'socket', path: '\\\\.\\pipe\\x' } };
  const dead = { ...alive, pid: 43 };
  const v1 = { type: 'editor', pid: 44, instanceId: 'def', schemaVersion: 1, endpointPath: '\\\\.\\pipe\\y' };

  const built = buildEndpoints({
    product: 'Code',
    files: [
      { fileName: `${identityOf(alive)}.json`, entryFile: 'a.json', raw: alive },
      { fileName: `${identityOf(dead)}.json`, entryFile: 'b.json', raw: dead },
      { fileName: 'misnamed.json', entryFile: 'c.json', raw: { ...alive, instanceId: 'other' } },
    ],
    legacy: [{ raw: v1 }, { raw: alive }],
    isAlive: (pid) => pid !== 43,
  });

  assert.equal(built.descriptors.length, 1);
  assert.equal(built.descriptors[0].pid, 42);
  assert.equal(built.descriptors[0].transport.kind, 'pipe');
  assert.deepEqual(
    built.problems.map((problem) => problem.reason).sort(),
    ['file name is not the entry identity', 'pid 43 is not running', 'unsupported schemaVersion 1'].sort(),
  );
});

test('registry: tcp endpoints are accepted and malformed endpoints are rejected', () => {
  const base = { type: 'standalone', pid: 7, instanceId: 'z', schemaVersion: 2 };
  const built = buildEndpoints({
    product: 'Code',
    files: [
      { fileName: 'x.json', entryFile: null, raw: { ...base, endpoint: { type: 'tcp', host: '127.0.0.1', port: 1234 } } },
      { fileName: 'y.json', entryFile: null, raw: { ...base, instanceId: 'z2', endpoint: { type: 'tcp', host: '', port: 0 } } },
    ],
    isAlive: () => true,
  });
  assert.equal(built.descriptors.length, 1);
  assert.equal(built.descriptors[0].transport.kind, 'tcp');
  assert.equal(built.problems.length, 1);
});

// ---------- projection ----------

test('projection: InputNeeded bits win over InProgress, paths decode to native form', () => {
  assert.equal(phaseOf(24), 'input-needed');
  assert.equal(phaseOf(8), 'in-progress');
  assert.equal(phaseOf(33), 'idle');
  assert.equal(phaseOf(2), 'error');
  assert.equal(phaseOf(undefined), 'unknown');

  assert.equal(nativePath('file:///d%3A/DEV/mcp_server', 'windows'), 'd:\\DEV\\mcp_server');
  assert.equal(nativePath('file:///srv/repo', 'posix'), '/srv/repo');
  assert.equal(nativePath('https://example.com/x', 'windows'), null);
});

test('projection: a session summary carries no chat count and keeps the raw status', () => {
  const projected = projectSessionSummary(
    summary(SESSION, { chats: [{ resource: CHAT }], status: 8, defaultChat: CHAT }),
    { host: 'h1', pathStyle: 'windows' },
  );
  assert.equal(projected.session, SESSION);
  assert.equal(projected.phase, 'in-progress');
  assert.equal(projected.status, 8);
  assert.equal(projected.defaultChat, CHAT);
  assert.deepEqual(projected.paths, ['d:\\DEV\\mcp_server']);
  assert.ok(!('chats' in projected));
  assert.equal(projected.flags.archived, false);
});

// ---------- transport ----------

test('transport: a wrong token is refused without leaking the token or the request URL', async () => {
  const fake = new FakeHost();
  const transport = await fake.listen('tcp');
  try {
    await assert.rejects(
      () => openSocket({ transport, token: 'wrong-token-' + crypto.randomBytes(8).toString('hex'), timeoutMs: 1500 }),
      (error) => {
        assert.match(error.message, /HTTP 403/);
        assert.ok(!error.message.includes(TOKEN));
        assert.ok(!/tkn=/.test(error.message));
        return true;
      },
    );
  } finally {
    await fake.close();
  }
});

test('transport: large and fragmented server messages reassemble', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const big = 'x'.repeat(200_000);
    fake.sessions.push(summary('ahp-session:/big', { title: big.slice(0, 60) }));

    const items = await host.listSessions();
    assert.ok(items.length >= 4);
    assert.equal(typeof items[0].resource, 'string');

    // A 200KB snapshot delivered in five continuation frames.
    const original = fake.state.sessions;
    fake.state.sessions = [{ resource: 'ahp-session:/big', a: big }];
    const page = await host.request('listSessions', { channel: ROOT });
    assert.equal(page.items[0].a.length, 200_000);
    fake.state.sessions = original;

    await host.dispose();
  });
});

test('transport: named pipe endpoint works on Windows', { skip: process.platform !== 'win32' }, async () => {
  await withFakeHost('pipe', async (_fake, transport) => {
    const host = liveHost(transport);
    const health = await host.health();
    assert.equal(health.status, 'live');
    assert.equal(health.transport, 'pipe');
    await host.dispose();
  });
});

// ---------- host behaviour ----------

test('host: initialize negotiates and listSessions follows nextCursor pages', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const items = await host.listSessions();

      assert.equal(items.length, 3);
      assert.equal(fake.state.initializeCalls, 1);
      assert.equal(host.protocolVersion, '1.2.0');
      assert.equal(host.pathStyle, 'windows');
      assert.ok(fake.state.methods.includes('listSessions'));
      assert.deepEqual(
        fake.state.initialSubscriptions,
        [ROOT],
        'root is offered once, not duplicated',
      );

      await host.dispose();
    },
    {
      sessionPages: [
        [summary('ahp-session:/a')],
        [summary('ahp-session:/b')],
        [summary('ahp-session:/c')],
      ],
    },
  );
});

test('host: watch returns the session and its default chat, then drains only newer actions', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const first = await host.watch({ session: SESSION });
    assert.equal(first.session.session, SESSION);
    assert.deepEqual(first.session.paths, ['d:\\DEV\\mcp_server']);
    assert.equal(first.session.chats, 2);
    assert.equal(first.session.defaultChat, CHAT);
    assert.equal(first.chat.chat, CHAT);
    assert.equal(first.chat.activeTurn.id, 'turn-1');
    assert.deepEqual(first.chat.backgroundWork, [{ kind: 'shell', label: 'npm test' }]);
    assert.deepEqual(first.events, []);
    assert.equal(first.truncated, false);
    assert.ok(fake.state.subscriptions.includes(SESSION));
    assert.ok(fake.state.subscriptions.includes(CHAT));

    const seqOne = fake.emit(CHAT, { type: 'chat/delta', content: 'a' });
    const seqTwo = fake.emit(SESSION, { type: 'session/renamed' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const second = await host.watch({ session: SESSION, since: first.cursor });
    assert.deepEqual(
      second.events.map((event) => event.seq),
      [seqOne, seqTwo],
    );
    assert.equal(second.events[0].action.type, 'chat/delta');
    assert.equal(second.events[0].channel, CHAT);
    assert.equal(second.truncated, false);

    const third = await host.watch({ session: SESSION, since: second.cursor });
    assert.deepEqual(third.events, []);

    await host.dispose();
  });
});

test('host: an old cursor reports truncation instead of a silent partial tail', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport, { eventRingCapacity: 3 });
    const first = await host.watch({ session: SESSION });

    for (let i = 0; i < 6; i += 1) fake.emit(CHAT, { type: 'chat/delta', content: String(i) });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const drain = await host.watch({ session: SESSION, since: first.cursor });
    assert.equal(drain.truncated, true);
    assert.equal(drain.events.length, 3);
    assert.notEqual(drain.cursor, first.cursor);

    await host.dispose();
  });
});

test('host: a fragmented action stream is reassembled and recorded', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const first = await host.watch({ session: SESSION });

    fake.emit(CHAT, { type: 'chat/delta', content: 'y'.repeat(50_000) }, { fragment: 5 });
    await new Promise((resolve) => setTimeout(resolve, 80));

    const drain = await host.watch({ session: SESSION, since: first.cursor });
    assert.equal(drain.events.length, 1);
    assert.equal(drain.events[0].action.content.length, 50_000);

    await host.dispose();
  });
});

test('host: a dropped socket resumes with reconnect replay, no second initialize', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const first = await host.watch({ session: SESSION });

    fake.state.replayActions = [{ channel: CHAT, action: { type: 'chat/delta', content: 'missed' }, serverSeq: 999 }];
    const clientId = fake.state.clientId;
    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const next = await host.watch({ session: SESSION, since: first.cursor });
    assert.equal(fake.state.reconnectCalls, 1);
    assert.equal(fake.state.reconnectClientId, clientId);
    assert.equal(fake.state.initializeCalls, 1);
    assert.equal(next.truncated, false);
    assert.ok(next.events.some((event) => event.action.content === 'missed'));

    await host.dispose();
  });
});

test('host: reconnect snapshot recovery replaces channel state', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      await host.watch({ session: SESSION });

      fake.dropConnections();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const next = await host.watch({ session: SESSION });
      assert.equal(fake.state.reconnectCalls, 1);
      assert.equal(fake.state.initializeCalls, 1);
      assert.equal(next.session.session, SESSION);
      assert.equal(next.chat.chat, CHAT);

      await host.dispose();
    },
    { reconnectMode: 'snapshot' },
  );
});

test('host: a failed reconnect falls back to a fresh initialize', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      await host.watch({ session: SESSION });
      assert.equal(fake.state.initializeCalls, 1);

      fake.dropConnections();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const next = await host.watch({ session: SESSION });
      assert.equal(fake.state.reconnectCalls, 1);
      assert.equal(fake.state.initializeCalls, 2);
      assert.equal(next.session.session, SESSION);

      await host.dispose();
    },
    { reconnectMode: 'error' },
  );
});

test('host: every writing method is refused before it reaches the socket', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    await host.health();
    const before = fake.state.methods.length;

    for (const method of ['dispatchAction', 'createSession', 'createTerminal', 'resourceWrite', 'runAutomation']) {
      await assert.rejects(() => host.request(method, { channel: CHAT }), (error) => {
        assert.match(error.message, /only issues observation requests/);
        assert.ok(!fake.state.methods.includes(method));
        return true;
      });
    }
    assert.equal(fake.state.methods.length, before);

    await host.dispose();
  });
});

test('host: watched sessions are capped loudly instead of evicted', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport, { maxWatchedSessions: 1 });
    await host.watch({ session: SESSION });

    const other = 'ahp-session:/33333333-3333-3333-3333-333333333333';
    fake.state.subscriptions.push(other);
    await assert.rejects(() => host.watch({ session: other }), /never evicted silently/);

    await host.dispose();
  });
});

test('host: a repeated watch re-reads channel state instead of replaying a cached snapshot', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const first = await host.watch({ session: SESSION });
    assert.equal(first.session.phase, 'in-progress');
    assert.deepEqual(first.chat.activeTurn.partKinds, []);

    fake.state.sessionStatus = 24;
    fake.state.chatParts = [{ kind: 'toolCall' }, { kind: 'markdown' }];

    const second = await host.watch({ session: SESSION });
    assert.equal(second.session.phase, 'input-needed');
    assert.equal(second.session.status, 24);
    assert.deepEqual(second.chat.activeTurn.partKinds, ['toolCall', 'markdown']);
    assert.equal(second.chat.activeTurn.parts, 2);
    assert.ok(fake.state.subscribeCalls >= 4, 'session and chat are re-read on every watch');

    await host.dispose();
  });
});

test('host: drain is scoped to the watched session and its chat, never to a sibling session', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const sessionCursor = (await host.watch({ session: SESSION })).cursor;
    const rootCursor = (await host.watch({})).cursor;

    const other = 'ahp-session:/99999999-9999-9999-9999-999999999999';
    fake.emit(other, { type: 'chat/delta', content: 'not mine' });
    fake.emit(ROOT, { type: 'root/sessionAdded' });
    const mineSeq = fake.emit(CHAT, { type: 'chat/delta', content: 'mine' });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const sessionDrain = await host.watch({ session: SESSION, since: sessionCursor });
    assert.deepEqual(
      sessionDrain.events.map((event) => event.channel),
      [CHAT],
    );
    assert.equal(sessionDrain.events[0].seq, mineSeq);

    const hostDrain = await host.watch({ since: rootCursor });
    assert.deepEqual(
      hostDrain.events.map((event) => event.channel),
      [ROOT],
      'a host watch sees root traffic only',
    );

    await assert.rejects(
      () => host.watch({ since: sessionDrain.cursor }),
      /cursor belongs to session/,
      'a session cursor cannot silently become a host cursor',
    );

    await host.dispose();
  });
});

test('host: repeated reconnects keep the resume watermark moving forward', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    await host.watch({ session: SESSION });
    assert.equal(fake.state.reconnectSeqs.length, 0);

    fake.state.replayActions = [{ channel: CHAT, action: { type: 'chat/delta' }, serverSeq: 400 }];
    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.watch({ session: SESSION });

    fake.state.replayActions = [];
    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.watch({ session: SESSION });

    assert.deepEqual(fake.state.reconnectSeqs, [100, 400]);
    assert.equal(fake.state.initializeCalls, 1);

    await host.dispose();
  });
});

test('host: snapshot recovery replaces stale state and advances the watermark', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const first = await host.watch({ session: SESSION });
    assert.equal(first.session.phase, 'in-progress');

    fake.state.sessionStatus = 24;
    fake.state.fromSeqOverride = 500;
    fake.state.reconnectMode = 'snapshot';
    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const recovered = await host.watch({ session: SESSION });
    assert.equal(recovered.session.phase, 'input-needed');

    fake.state.reconnectMode = 'replay';
    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.watch({ session: SESSION });

    assert.equal(fake.state.reconnectSeqs[1], 500, 'snapshot fromSeq becomes the resume watermark');

    await host.dispose();
  });
});

test('host: a snapshot that omits a watched channel causes a re-subscribe, not stale state', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      await host.watch({ session: SESSION });
      const before = fake.state.subscribeCalls;

      fake.dropConnections();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const recovered = await host.watch({ session: SESSION });
      assert.ok(fake.state.subscribeCalls >= before + 3, 'session and chat re-read after a root-only snapshot');
      assert.equal(recovered.session.session, SESSION);
      assert.equal(recovered.chat.chat, CHAT);

      await host.dispose();
    },
    { reconnectMode: 'snapshotRootOnly' },
  );
});

test('host: a malformed recovery is reported, not silently re-initialized', async () => {
  const fake = new FakeHost({ reconnectMode: 'bogus' });
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(transport);
    await host.watch({ session: SESSION });

    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 50));

    await assert.rejects(() => host.watch({ session: SESSION }), /unknown recovery type/);
    assert.equal(fake.state.initializeCalls, 1, 'no hidden fallback handshake');

    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('host: a catalogue that outruns the scan cap fails loudly', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport, { catalogueScanCap: 3 });
      await assert.rejects(() => host.listSessions(), /catalogueScanCap/);
      await host.dispose();
    },
    { endlessPages: true },
  );
});

test('host: a catalogue that outruns the page cap fails loudly', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport, { maxCataloguePages: 2, catalogueScanCap: 1000 });
      await assert.rejects(() => host.listSessions(), /maxCataloguePages/);
      await host.dispose();
    },
    { endlessPages: true },
  );
});

test('host: a new cursor never falls behind the connection watermark', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    await host.watch({ session: SESSION });

    fake.emit(CHAT, { type: 'chat/delta', content: 'before the snapshot' });
    await new Promise((resolve) => setTimeout(resolve, 60));

    // A snapshot advances the connection watermark far beyond the ring tail.
    fake.state.fromSeqOverride = 500;
    fake.state.reconnectMode = 'snapshot';
    fake.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const recovered = await host.watch({ session: SESSION });
    const seq = Number(recovered.cursor.split(':').pop());
    assert.ok(seq >= 500, `a new cursor must not fall behind lastSeq=500 (got ${seq})`);

    await host.dispose();
  });
});

// ---------- control: instruct, steer, cancel ----------

test('control: dispatchAction is a notification carrying only channel, clientSeq and the action', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const sent = await host.send({ session: SESSION, text: 'instruct the session', mode: 'queue' });

    assert.equal(fake.state.dispatches.length, 1);
    const dispatch = fake.state.dispatches[0];
    assert.equal(dispatch.hasId, false, 'a notification carries no JSON-RPC id');
    assert.deepEqual(dispatch.paramKeys, ['action', 'channel', 'clientSeq']);
    assert.equal(dispatch.channel, CHAT);
    assert.equal(dispatch.action.type, 'chat/pendingMessageSet');
    assert.equal(dispatch.action.kind, 'queued');
    assert.equal(dispatch.action.id, sent.handle);
    assert.deepEqual(dispatch.action.message, { text: 'instruct the session', origin: { kind: 'user' } });

    await host.dispose();
  });
});

test('control: only the four chat actions may be dispatched, everything else is refused before the socket', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const refused = [
      { type: 'chat/turnStarted', turnId: 't9', startedAt: 'x', message: { text: 'hi', origin: { kind: 'user' } } },
      { type: 'chat/turnResume', turnId: 't9' },
      { type: 'chat/inputCompleted', requestId: 'r1', response: 'accept' },
      { type: 'session/titleChanged', title: 'renamed' },
      { type: 'session/isArchivedChanged', archived: true },
      { type: 'resourceWrite' },
      { type: 'terminal/input', data: 'rm -rf /' },
    ];

    for (const action of refused) {
      await assert.rejects(
        () => host.dispatch(CHAT, action),
        /only chat\/pendingMessageSet, chat\/pendingMessageRemoved, chat\/turnCancelled may be sent/,
      );
    }

    assert.equal(fake.state.dispatches.length, 0, 'no refused action reached the host');
    assert.equal(fake.state.methods.filter((method) => method === 'dispatchAction').length, 0);
    assert.equal(host.clientSeq, 0, 'a refusal does not consume a client sequence number');

    await host.dispose();
  });
});

test('control: auto steers a running turn and queues on an idle chat', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const steering = await host.send({ session: SESSION, text: 'go on' });
    assert.equal(steering.mode, 'steer');
    assert.equal(fake.state.dispatches[0].action.kind, 'steering');
    assert.equal(steering.state, 'pending', 'a retained steering message is pending, not started');

    fake.state.activeTurnOverride = null;
    const queued = await host.send({ session: SESSION, text: 'do the thing' });
    assert.equal(queued.mode, 'queue');
    assert.equal(fake.state.dispatches[1].action.kind, 'queued');
    assert.equal(queued.state, 'pending');

    await host.dispose();
  });
});

test('control: an explicit steer with no active turn is refused before dispatch', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    fake.state.activeTurnOverride = null;

    await assert.rejects(
      () => host.send({ session: SESSION, text: 'steer me', mode: 'steer' }),
      /needs an active turn .* which is idle/,
    );
    assert.equal(fake.state.dispatches.length, 0);

    await host.dispose();
  });
});

test('control: an unknown chat, a non-full-interactivity chat and a failed session are refused', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    await assert.rejects(
      () => host.send({ session: SESSION, chat: 'ahp-chat:/not-listed', text: 'x' }),
      /is not one of .* chats/,
    );

    fake.state.interactivity = 'read-only';
    await assert.rejects(
      () => host.send({ session: SESSION, text: 'x' }),
      /only writes to a full-interactivity chat/,
    );
    fake.state.interactivity = 'hidden';
    await assert.rejects(() => host.send({ session: SESSION, text: 'x' }), /full-interactivity/);
    fake.state.interactivity = undefined;

    fake.state.sessionLifecycle = 'failed';
    await assert.rejects(() => host.send({ session: SESSION, text: 'x' }), /creation failed/);
    fake.state.sessionLifecycle = 'ready';

    await assert.rejects(() => host.send({ session: SESSION, text: '   ' }), /non-empty/);
    await assert.rejects(() => host.send({ session: SESSION, text: 'a'.repeat(32769) }), /the cap is 32768/);
    await assert.rejects(() => host.send({ session: SESSION, text: 'x', mode: 'shout' }), /mode must be auto, steer or queue/);

    assert.equal(fake.state.dispatches.length, 0, 'no refusal ever reaches the socket');

    await host.dispose();
  });
});

test('control: acceptance, rejection, a foreign origin and silence are four different outcomes', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport, { dispatchEchoTimeoutMs: 150 });

    const accepted = await host.send({ session: SESSION, text: 'first', mode: 'queue' });
    assert.equal(accepted.state, 'pending');
    assert.equal(typeof accepted.clientSeq, 'number');

    const drain = await host.watch({ session: SESSION, since: accepted.cursor });
    const echo = drain.events.find((event) => event.action.type === 'chat/pendingMessageSet');
    assert.ok(echo, 'the acceptance echo falls inside the cursor the caller was given');
    assert.deepEqual(echo.origin, { clientId: fake.state.clientId, clientSeq: accepted.clientSeq });

    fake.state.dispatchMode = 'reject';
    fake.state.rejectionReason = 'no active turn to cancel';
    const rejected = await host.send({ session: SESSION, text: 'second', mode: 'queue' });
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.rejectionReason, 'no active turn to cancel');

    const rejectionDrain = await host.watch({ session: SESSION, since: rejected.cursor });
    const refusedEnvelope = rejectionDrain.events.find(
      (event) => event.action.type === 'chat/pendingMessageSet' && event.origin,
    );
    assert.equal(
      refusedEnvelope.rejectionReason,
      'no active turn to cancel',
      'a rejection survives into the watch event stream',
    );

    fake.state.dispatchMode = 'accept';
    fake.state.echoClientId = 'another-client';
    const foreign = await host.send({ session: SESSION, text: 'third', mode: 'queue' });
    assert.equal(foreign.state, 'unconfirmed', 'an echo from another client is not our echo');

    fake.state.echoClientId = null;
    fake.state.dispatchMode = 'ignore';
    const silent = await host.send({ session: SESSION, text: 'fourth', mode: 'queue' });
    assert.equal(silent.state, 'unconfirmed');
    assert.match(silent.note, /did not echo the action in time/);

    await host.dispose();
  });
});

test('control: a queued message is correlated through queuedMessageId', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const sent = await host.send({ session: SESSION, text: 'start a turn' });

      assert.equal(sent.mode, 'queue');
      assert.equal(sent.state, 'started');
      // The chat's active turn is deliberately a DIFFERENT id, so this can only
      // come from the turnStarted correlation and not from the active-turn
      // fallback.
      assert.equal(sent.turnId, 'turn-new');

      const drain = await host.watch({ session: SESSION, since: sent.cursor });
      const consumed = drain.events.find((event) => event.action.type === 'chat/turnStarted');
      assert.equal(consumed.action.queuedMessageId, sent.handle);
      assert.equal(consumed.action.turnId, sent.turnId);

      await host.dispose();
    },
    { activeTurnOverride: null, autoConsumeQueued: true, activeTurnAfterConsume: 'turn-other' },
  );
});

test('control: a steering removal is not proof of consumption, so it stays unconfirmed', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const sent = await host.send({ session: SESSION, text: 'keep going' });

      assert.equal(sent.mode, 'steer');
      // `chat/pendingMessageRemoved` carries no origin: a user withdrawal emits
      // exactly the same removal, so removal alone cannot mean "started". The
      // turn the steering joined is known, the consumption is not.
      assert.equal(sent.state, 'unconfirmed');
      assert.equal(sent.turnId, 'turn-1');
      assert.match(sent.note, /Consumption is unknown/);

      const drain = await host.watch({ session: SESSION, since: sent.cursor });
      assert.ok(
        drain.events.some(
          (event) => event.action.type === 'chat/pendingMessageRemoved' && event.action.id === sent.handle,
        ),
        'steering consumption appears as a removal of our own id',
      );

      await host.dispose();
    },
    { steerConsume: true },
  );
});

test('control: a consumed steering handle binds to its running turn in watch task (#108)', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const sent = await host.send({ session: SESSION, text: 'dark-mode addendum', mode: 'auto' });
      assert.equal(sent.mode, 'steer');
      assert.ok(['pending', 'unconfirmed'].includes(sent.state));

      // steerConsume removed the entry from queuedMessages; the send-time hint
      // binds the handle to the turn it was injected into instead of leaving
      // the task as an unbound unknown that later reads as stalled.
      const consumed = await host.watch({ session: SESSION, chat: CHAT, pendingId: sent.handle });
      assert.equal(consumed.task.state, 'active', 'a steering handle tracks the running turn');
      assert.equal(consumed.task.turnId, 'turn-1');
      assert.equal(consumed.task.steering, true);
      assert.equal(consumed.task.terminal, false);

      fake.state.activeTurnOverride = null;
      fake.state.turns = [{ id: 'turn-1', state: 'complete', responseParts: [{ kind: 'markdown', content: 'done' }] }];
      const finished = await host.watch({ session: SESSION, chat: CHAT, pendingId: sent.handle });
      assert.equal(finished.task.state, 'complete');
      assert.equal(finished.task.turnId, 'turn-1');
      assert.equal(finished.task.terminal, true);

      await host.dispose();
    },
    { steerConsume: true },
  );
});

test('control: a dropped socket never retries the action and clientSeq stays monotonic', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    fake.state.dropOnDispatch = true;
    const lost = await host.send({ session: SESSION, text: 'may or may not have arrived' });
    assert.equal(lost.state, 'unconfirmed');
    assert.match(lost.note, /connection closed/);
    assert.equal(fake.state.dispatches.length, 1, 'the action is sent exactly once');

    fake.state.dropOnDispatch = false;
    const second = await host.send({ session: SESSION, text: 'second instruction' });
    assert.equal(second.state, 'pending');
    assert.equal(fake.state.dispatches.length, 2);
    assert.equal(fake.state.reconnectCalls, 1, 'the next call resumes instead of handshaking again');

    const seqs = fake.state.dispatches.map((dispatch) => dispatch.clientSeq);
    assert.deepEqual(seqs, [1, 2], 'clientSeq advances and is never reused');

    await host.dispose();
  });
});

test('control: cancelling a pending message matches its kind, and an absent id dispatches nothing', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);

      const cancelled = await host.cancel({ session: SESSION, pendingId: 'pnd-known' });
      assert.equal(cancelled.cancelled, 'pending');
      assert.equal(cancelled.state, 'confirmed');
      assert.equal(fake.state.dispatches.length, 1);
      assert.deepEqual(fake.state.dispatches[0].action, {
        type: 'chat/pendingMessageRemoved',
        kind: 'steering',
        id: 'pnd-known',
      });

      const absent = await host.cancel({ session: SESSION, pendingId: 'pnd-unknown' });
      assert.equal(absent.state, 'absent');
      assert.equal(absent.turnId, 'turn-1', 'the live active turn is offered as the escalation');
      assert.equal(fake.state.dispatches.length, 1, 'an absent id dispatches nothing');

      await host.dispose();
    },
    { queuedMessages: [{ id: 'pnd-known', kind: 'steering', message: { text: 'already queued' } }] },
  );
});

test('control: cancelling a turn sends duration 0 and is settled from state, not from the echo', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const confirmed = await host.cancel({ session: SESSION, turnId: 'turn-1' });
    assert.equal(confirmed.cancelled, 'turn');
    assert.equal(confirmed.state, 'confirmed');
    assert.deepEqual(fake.state.dispatches[0].action, {
      type: 'chat/turnCancelled',
      turnId: 'turn-1',
      duration: 0,
    });

    // The verified VS Code divergence: the host echoes an accepted cancellation
    // for a turn it then does not stop.
    fake.state.activeTurnOverride = { id: 'turn-2', startedAt: '2026-11-28T12:00:00.000Z', responseParts: [] };
    fake.state.cancelApplies = false;
    const divergence = await host.cancel({ session: SESSION });
    assert.equal(divergence.turnId, 'turn-2');
    assert.equal(divergence.state, 'unconfirmed', 'an accepted echo is not a cancellation');
    assert.match(divergence.note, /still active/);

    await assert.rejects(() => host.cancel({ session: SESSION, turnId: 'turn-1' }), /is not the active turn/);
    await assert.rejects(
      () => host.cancel({ session: SESSION, turnId: 'turn-2', pendingId: 'pnd-x' }),
      /either turnId or pendingId/,
    );

    await host.dispose();
  });
});

test('control: send then watch sees the turn and never a sibling session', async () => {  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const sent = await host.send({ session: SESSION, text: 'run it' });

      fake.emit('ahp-session:/sibling', { type: 'chat/delta', content: 'not ours' });
      fake.emit(CHAT, { type: 'chat/delta', content: 'ours', turnId: sent.turnId });
      await new Promise((resolve) => setTimeout(resolve, 60));

      const drain = await host.watch({ session: SESSION, since: sent.cursor });
      assert.ok(
        drain.events.every((event) => event.channel === SESSION || event.channel === CHAT),
        'only the watched session and its chat are drained',
      );
      assert.ok(drain.events.every((event) => event.action.content !== 'not ours'));
      assert.ok(drain.events.some((event) => event.action.type === 'chat/turnStarted'));
      assert.ok(drain.events.some((event) => event.action.content === 'ours'));

      await host.dispose();
    },
    { activeTurnOverride: null, autoConsumeQueued: true },
  );
});

test('control: a non-default chat is controllable, drainable, and its cursor refuses a sibling chat', async () => {
  const OTHER = 'ahp-chat:/other';
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);

      const sent = await host.send({ session: SESSION, chat: OTHER, text: 'work here', mode: 'queue' });
      assert.equal(sent.chat, OTHER);
      assert.equal(sent.state, 'pending');
      assert.equal(fake.state.dispatches[0].channel, OTHER, 'the action goes to the requested chat');

      fake.emit(OTHER, { type: 'chat/delta', content: 'only the other chat' });
      fake.emit(CHAT, { type: 'chat/delta', content: 'default chat traffic' });
      await new Promise((resolve) => setTimeout(resolve, 60));

      const drain = await host.watch({ session: SESSION, chat: OTHER, since: sent.cursor });
      assert.equal(drain.chat.chat, OTHER);
      assert.deepEqual(drain.session.chatHandles, [CHAT, OTHER], 'a non-default chat is discoverable');
      assert.ok(drain.events.every((event) => event.channel === OTHER || event.channel === SESSION));
      assert.ok(drain.events.some((event) => event.action.content === 'only the other chat'));
      assert.ok(drain.events.every((event) => event.action.content !== 'default chat traffic'));

      // The same cursor is refused by the sibling chat, implicit or explicit.
      await assert.rejects(
        () => host.watch({ session: SESSION, since: sent.cursor }),
        (error) => {
          assert.match(error.message, /cursor belongs to session .*chat ahp-chat:\/other/);
          assert.match(error.message, /not session .*chat ahp-chat:\/2222/);
          return true;
        },
      );
      await assert.rejects(
        () => host.watch({ session: SESSION, chat: CHAT, since: sent.cursor }),
        /cursor belongs to/,
      );

      // Implicit and explicit selection of the SAME chat share one scope.
      const implicit = await host.watch({ session: SESSION });
      const explicit = await host.watch({ session: SESSION, chat: CHAT, since: implicit.cursor });
      assert.deepEqual(explicit.events, []);
      assert.equal(explicit.truncated, false);

      await host.dispose();
    },
    { secondChat: OTHER },
  );
});

test('control: a read-only chat stays observable but refuses writes', async () => {
  const OTHER = 'ahp-chat:/other';
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);

      const watched = await host.watch({ session: SESSION, chat: OTHER });
      assert.equal(watched.chat.chat, OTHER);
      assert.equal(watched.chat.interactivity, 'read-only');

      await assert.rejects(
        () => host.send({ session: SESSION, chat: OTHER, text: 'nope' }),
        /full-interactivity/,
      );
      assert.equal(fake.state.dispatches.length, 0);

      await host.dispose();
    },
    { secondChat: OTHER, secondChatInteractivity: 'read-only' },
  );
});

test('control: a withdrawn pending message is not claimed as this handle\'s turn', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const sent = await host.send({ session: SESSION, text: 'queue it' });

      // The entry vanished and a removal was observed, and an UNRELATED turn is
      // active. That is not proof this handle joined that turn.
      assert.equal(sent.state, 'unconfirmed');
      assert.equal(sent.turnId, undefined);
      assert.match(sent.note, /withdrawn/);

      await host.dispose();
    },
    { activeTurnOverride: null, withdrawOnSet: true },
  );
});

test('control: consumption that lands during the post-dispatch read is still correlated', async () => {
  await withFakeHost(
    'tcp',
    async (fake, transport) => {
      const host = liveHost(transport);
      const sent = await host.send({ session: SESSION, text: 'start it', mode: 'queue' });

      assert.equal(sent.state, 'started');
      // The chat's active turn is deliberately a DIFFERENT id, so this can only
      // come from the re-drained turnStarted, never from an active-turn guess.
      assert.equal(sent.turnId, 'turn-late');

      await host.dispose();
    },
    {
      activeTurnOverride: null,
      consumeOnNextSubscribe: { channel: CHAT, turnId: 'turn-late', activeTurn: 'turn-other' },
    },
  );
});

// ---------- handlers (real discovery + fake host) ----------

test('handlers: an unsupported protocol version surfaces supportedVersions, redacted', async (t) => {
  const fixtureRoot = path.join(import.meta.dirname, '..', 'src', 'agents', 'agents', '.tmp-test-fixtures');
  const entriesDir = path.join(fixtureRoot, 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });

  const fake = new FakeHost({ initializeError: { supportedVersions: ['1.2.0', '1.1.0'] } });
  const transport = await fake.listen('tcp');
  const entry = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'version-fixture',
    protocolVersion: '9.9.9',
    connectionToken: TOKEN,
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(entry)}.json`), JSON.stringify(entry));

  t.after(async () => {
    await agent.shutdown();
    await fake.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  await agent.init({ config: { agents: { agents: { registryRoots: [entriesDir] } } } });

  const endpoints = await agent.agents_endpoints();
  const payload = JSON.parse(endpoints.content[0].text);
  assert.equal(payload.hosts[0].status, 'unreachable');
  assert.deepEqual(payload.hosts[0].error.supportedVersions, ['1.2.0', '1.1.0']);
  assert.equal(payload.hosts[0].error.code, -32005);
  assert.ok(!endpoints.content[0].text.includes(TOKEN));

  const watch = await agent.agents_watch({ session: SESSION });
  assert.equal(watch.isError, true);
  assert.match(watch.content[0].text, /host supports 1\.2\.0, 1\.1\.0/);
});

test('handlers: discovery, health, catalogue filtering, watch drain and shutdown', async (t) => {
  const fixtureRoot = path.join(import.meta.dirname, '..', 'src', 'agents', 'agents', '.tmp-test-fixtures');
  const entriesDir = path.join(fixtureRoot, 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });

  const fake = new FakeHost();
  const transport = await fake.listen('tcp');
  const entry = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'handler-fixture',
    protocolVersion: '1.2.0',
    connectionToken: TOKEN,
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(entry)}.json`), JSON.stringify(entry));

  t.after(async () => {
    await agent.shutdown();
    await fake.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  await agent.init({ config: { agents: { agents: { registryRoots: [entriesDir] } } } });

  const endpoints = await agent.agents_endpoints();
  assert.equal(endpoints.isError, false);
  const health = JSON.parse(endpoints.content[0].text);
  assert.equal(health.hosts.length, 1);
  assert.equal(health.hosts[0].status, 'live');
  assert.deepEqual(health.hosts[0].agents, ['copilotcli', 'claude']);
  assert.ok(!endpoints.content[0].text.includes(TOKEN));
  assert.ok(!/tkn=/.test(endpoints.content[0].text));
  assert.ok(!endpoints.content[0].text.includes('.tmp-test-fixtures'));

  const active = await agent.agents_sessions({});
  const activePayload = JSON.parse(active.content[0].text);
  assert.equal(activePayload.scanned, 4);
  assert.deepEqual(
    activePayload.sessions.map((session) => session.session),
    [SESSION],
    'default view is active-only and archived/idle sessions stay out',
  );
  assert.deepEqual(activePayload.sessions[0].paths, ['d:\\DEV\\mcp_server']);
  assert.equal(activePayload.sessions[0].defaultChat, CHAT);
  assert.ok(!('chats' in activePayload.sessions[0]));

  const all = JSON.parse((await agent.agents_sessions({ includeIdle: true })).content[0].text);
  assert.equal(all.matched, 3, 'archived stays excluded unless asked for');

  const withArchived = JSON.parse(
    (await agent.agents_sessions({ includeIdle: true, includeArchived: true, limit: 100 })).content[0].text,
  );
  assert.equal(withArchived.returned, 4);

  const overLimit = await agent.agents_sessions({ limit: 101 });
  assert.equal(overLimit.isError, true);
  assert.match(overLimit.content[0].text, /between 1 and 100/);

  const watched = await agent.agents_watch({ session: SESSION });
  const compact = JSON.parse(watched.content[0].text);
  assert.equal(compact.mode, 'compact', 'watch is compact unless full:true is passed');
  assert.equal(compact.session.session, SESSION);
  assert.equal(compact.chat.chat, CHAT);
  assert.equal(compact.chat.activeTurn.id, 'turn-1');
  assert.ok(!('events' in compact), 'compact watch carries no event tail');
  assert.ok(!('transcript' in compact.chat), 'compact watch carries no transcript');
  assert.ok(!watched.content[0].text.includes(TOKEN));

  const full = JSON.parse((await agent.agents_watch({ session: SESSION, full: true })).content[0].text);
  assert.equal(full.session.defaultChat, CHAT);
  assert.equal(full.chat.activeTurn.id, 'turn-1');
  assert.ok(Array.isArray(full.events), 'full mode restores the pre-#102 payload');
  assert.ok(Array.isArray(full.chat.transcript));

  const hostWatch = JSON.parse((await agent.agents_watch({})).content[0].text);
  assert.equal(hostWatch.mode, 'compact');
  assert.equal(hostWatch.activeSessions, 2);
  assert.ok(!('events' in hostWatch), 'host-level watch is compact too');
  assert.equal(hostWatch.eventsOmitted, 0);

  const wrongFull = await agent.agents_watch({ session: SESSION, full: 'yes' });
  assert.equal(wrongFull.isError, true);
  assert.match(wrongFull.content[0].text, /full must be a boolean/);

  const host = { id: compact.host };
  fake.emit(CHAT, { type: 'chat/delta', content: 'live' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const drained = JSON.parse(
    (await agent.agents_watch({ session: SESSION, host: host.id, since: compact.cursor, full: true }))
      .content[0].text,
  );
  assert.equal(drained.events.length, 1);
  assert.equal(drained.events[0].action.content, 'live');

  const badCursor = await agent.agents_watch({ session: SESSION, since: 'not-a-cursor' });
  assert.equal(badCursor.isError, true);
  assert.match(badCursor.content[0].text, /invalid cursor/);

  const unknownHost = await agent.agents_sessions({ host: 'nope' });
  assert.equal(unknownHost.isError, true);
  assert.match(unknownHost.content[0].text, /unknown host/);

  assert.equal(fake.openConnections, 1);
  await agent.shutdown();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.openConnections, 0, 'shutdown closes the connection');
  assert.ok(fake.state.unsubscribed.includes(SESSION), 'shutdown releases subscriptions first');
});

test('handlers: agents_send and agents_cancel drive the host and refuse bad input', async (t) => {
  const fixtureRoot = path.join(import.meta.dirname, '..', 'src', 'agents', 'agents', '.tmp-test-fixtures-control');
  const entriesDir = path.join(fixtureRoot, 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });

  const fake = new FakeHost({ activeTurnOverride: null, autoConsumeQueued: true, secondChat: 'ahp-chat:/other' });
  const transport = await fake.listen('tcp');
  const entry = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'control-fixture',
    protocolVersion: '1.2.0',
    connectionToken: TOKEN,
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(entry)}.json`), JSON.stringify(entry));

  t.after(async () => {
    await agent.shutdown();
    await fake.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  await agent.init({ config: { agents: { agents: { registryRoots: [entriesDir] } } } });

  const sent = await agent.agents_send({ session: SESSION, text: 'reply ACK' });
  assert.equal(sent.isError, false);
  const payload = JSON.parse(sent.content[0].text);
  assert.equal(payload.chat, CHAT);
  assert.equal(payload.state, 'started');
  assert.equal(payload.turnId, 'turn-new');
  assert.equal(payload.mode, 'queue');
  assert.ok(payload.handle.startsWith('pnd-'));
  assert.ok(payload.cursor.startsWith(`v3:${SESSION}|${CHAT}:`));
  assert.ok(!sent.content[0].text.includes(TOKEN));

  const empty = await agent.agents_send({ session: SESSION, text: '' });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /non-empty/);

  const unknown = await agent.agents_send({ session: 'ahp-session:/not-here', text: 'x' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not described/);

  const absent = await agent.agents_cancel({ session: SESSION, pendingId: 'pnd-nope' });
  assert.equal(absent.isError, false);
  assert.equal(JSON.parse(absent.content[0].text).state, 'absent');

  // The chat argument reaches the host: watching the non-default chat must
  // return that chat, not the session's default one.
  const other = await agent.agents_watch({ session: SESSION, chat: 'ahp-chat:/other' });
  assert.equal(other.isError, false);
  assert.equal(JSON.parse(other.content[0].text).chat.chat, 'ahp-chat:/other');
  const otherCursor = JSON.parse(other.content[0].text).cursor;
  const sibling = await agent.agents_watch({ session: SESSION, since: otherCursor });
  assert.equal(sibling.isError, true, 'a chat cursor is refused by the default chat');
  assert.match(sibling.content[0].text, /cursor belongs to/);

  const cancelled = await agent.agents_cancel({ session: SESSION });
  assert.equal(cancelled.isError, false);
  assert.equal(JSON.parse(cancelled.content[0].text).state, 'confirmed');
  assert.ok(!cancelled.content[0].text.includes(TOKEN));
});

test('handlers: compact watch stays small under a large transcript and event history (#102)', async (t) => {
  const fixtureRoot = path.join(import.meta.dirname, '..', 'src', 'agents', 'agents', '.tmp-test-fixtures-compact');
  const entriesDir = path.join(fixtureRoot, 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });

  const parts = Array.from({ length: 8 }, (_, index) => ({
    kind: 'markdown',
    content: { markdown: `TRANSCRIPT-FLOOD part ${index} ` + 'x'.repeat(2000) },
  }));
  const fake = new FakeHost({ chatParts: parts });
  const transport = await fake.listen('tcp');
  const entry = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'compact-fixture',
    protocolVersion: '1.2.0',
    connectionToken: TOKEN,
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(entry)}.json`), JSON.stringify(entry));

  t.after(async () => {
    await agent.shutdown();
    await fake.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  await agent.init({ config: { agents: { agents: { registryRoots: [entriesDir] } } } });

  const compactWatch = await agent.agents_watch({ session: SESSION });
  assert.equal(compactWatch.isError, false);
  const compact = JSON.parse(compactWatch.content[0].text);
  assert.equal(compact.mode, 'compact');
  assert.ok(!compactWatch.content[0].text.includes('TRANSCRIPT-FLOOD'), 'transcript never enters compact');
  assert.ok(!compactWatch.content[0].text.includes('xxxxxxxxxx'));
  assert.ok(!('events' in compact));
  assert.deepEqual(compact.chat.activeTurn, {
    id: 'turn-1',
    startedAt: '2026-11-28T10:00:00.000Z',
    parts: 8,
  });
  assert.ok(!('partKinds' in compact.chat.activeTurn), 'part kinds grow with the turn and stay out');

  const fullWatch = await agent.agents_watch({ session: SESSION, full: true });
  const full = JSON.parse(fullWatch.content[0].text);
  assert.equal(full.chat.transcript.length, 8);
  assert.ok(fullWatch.content[0].text.includes('TRANSCRIPT-FLOOD'), 'full mode still returns the transcript');
  assert.equal(full.chat.activeTurn.partKinds.length, 8);

  for (let index = 0; index < 300; index += 1) {
    fake.emit(CHAT, { type: 'chat/delta', content: `EVENT-FLOOD ${index}` });
  }
  await new Promise((resolve) => setTimeout(resolve, 200));

  const compactAfter = await agent.agents_watch({ session: SESSION, since: compact.cursor });
  assert.equal(compactAfter.isError, false);
  const compactDrain = JSON.parse(compactAfter.content[0].text);
  assert.equal(compactDrain.eventsOmitted, 300, 'the count is reported without the envelopes');
  assert.ok(!('events' in compactDrain));
  assert.ok(!compactAfter.content[0].text.includes('EVENT-FLOOD'), 'events never enter compact');
  assert.ok(compactAfter.content[0].text.length < 4000, `compact response is ${compactAfter.content[0].text.length} chars`);
  assert.notEqual(compactDrain.cursor, compact.cursor);

  const fullAfter = await agent.agents_watch({ session: SESSION, since: compact.cursor, full: true });
  const fullDrain = JSON.parse(fullAfter.content[0].text);
  assert.equal(fullDrain.events.length, 300, 'full mode still drains the event tail');
  assert.ok(fullAfter.content[0].text.includes('EVENT-FLOOD 299'));
  assert.ok(fullAfter.content[0].text.length > compactAfter.content[0].text.length * 10);
});

test('handlers: compact watch and agents.pending keep pending toolCallId and options usable (#102)', async (t) => {
  const fixtureRoot = path.join(import.meta.dirname, '..', 'src', 'agents', 'agents', '.tmp-test-fixtures-pending');
  const entriesDir = path.join(fixtureRoot, 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });

  const toolCall = {
    toolCallId: 'tc-pending',
    toolName: 'runInTerminal',
    displayName: 'Terminal',
    invocationMessage: 'npm run build',
    status: 'pending-confirmation',
    options: [
      { id: 'run-once', label: 'Run once' },
      { id: 'run-always', label: { markdown: 'Always allow' } },
    ],
  };
  const fake = new FakeHost({
    toolCall,
    chatParts: [{ kind: 'toolCall', toolCall }],
    inputNeeded: [{ id: 'in-tc-pending', chat: CHAT, kind: 'toolConfirmation', turnId: 'turn-1', toolCall }],
  });
  const transport = await fake.listen('tcp');
  const entry = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: 'pending-fixture',
    protocolVersion: '1.2.0',
    connectionToken: TOKEN,
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(entry)}.json`), JSON.stringify(entry));

  t.after(async () => {
    await agent.shutdown();
    await fake.close();
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  await agent.init({
    config: { agents: { agents: { registryRoots: [entriesDir], approveVerifyDelayMs: 10 } } },
  });

  const watched = await agent.agents_watch({ session: SESSION });
  assert.equal(watched.isError, false);
  const compact = JSON.parse(watched.content[0].text);
  assert.equal(compact.mode, 'compact');
  assert.ok(!('transcript' in compact.chat));
  const approval = compact.task.pending.find((entry) => entry.kind === 'approval');
  assert.ok(approval, 'the pending approval is in the compact task projection');
  assert.equal(approval.toolCallId, 'tc-pending');
  assert.equal(approval.turnId, 'turn-1');
  assert.equal(approval.confirmation, 'parameters');
  assert.deepEqual(approval.options, [
    { id: 'run-once', label: 'Run once' },
    { id: 'run-always', label: 'Always allow' },
  ]);

  const pendingResult = await agent.agents_pending({ session: SESSION });
  assert.equal(pendingResult.isError, false);
  const pending = JSON.parse(pendingResult.content[0].text);
  assert.deepEqual(Object.keys(pending).sort(), [
    'activeTurnId',
    'chat',
    'cursor',
    'host',
    'observedAt',
    'pending',
    'protocolVersion',
    'session',
  ]);
  assert.equal(typeof pending.session, 'string');
  assert.equal(pending.session, SESSION);
  assert.equal(pending.chat, CHAT);
  assert.equal(pending.activeTurnId, 'turn-1');
  assert.equal(pending.pending.length, 1, 'session aggregate and chat part dedupe to one approval');
  assert.ok(!pendingResult.content[0].text.includes('transcript'));
  assert.ok(!pendingResult.content[0].text.includes('"events"'));
  assert.equal(pending.pending[0].toolCallId, 'tc-pending');
  assert.deepEqual(
    pending.pending[0].options.map((option) => option.id),
    ['run-once', 'run-always'],
  );

  const approved = await agent.agents_approve({
    session: SESSION,
    toolCallId: pending.pending[0].toolCallId,
    decision: 'approve',
    selectedOptionId: pending.pending[0].options[0].id,
  });
  assert.equal(approved.isError, false);
  assert.equal(JSON.parse(approved.content[0].text).state, 'confirmed');
  assert.equal(fake.state.dispatches.at(-1).action.selectedOptionId, 'run-once');

  const after = JSON.parse((await agent.agents_pending({ session: SESSION })).content[0].text);
  assert.deepEqual(after.pending, [], 'nothing is pending after the decision');
});

// ---------- model selection on send (issue #105) ----------
// Message.model (ModelSelection{id}) is the supported per-turn selection; the
// host root advertises the catalogue per provider.

const MODEL_PROVIDERS = [
  {
    provider: 'copilotcli',
    models: [
      { id: 'llm-gateway/deepseek-flash-chat' },
      { id: 'claude-sonnet-5.5' },
      { id: 'deepseek/deepseek-flash' },
    ],
  },
];

test('control: send with model maps a gateway id explicitly and verifies the started turn carries it', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const mapped = await host.send({ session: SESSION, text: 'model please', model: 'deepseek-flash-chat' });
    assert.equal(mapped.state, 'started');
    assert.deepEqual(fake.state.dispatches[0].action.message.model, { id: 'llm-gateway/deepseek-flash-chat' });
    assert.deepEqual(mapped.model, {
      requested: 'deepseek-flash-chat',
      id: 'llm-gateway/deepseek-flash-chat',
      mapped: true,
      reported: 'llm-gateway/deepseek-flash-chat',
      source: 'turn-message',
      verified: true,
    });
    assert.equal(mapped.note, undefined);

    fake.state.activeTurnOverride = null;
    const exact = await host.send({ session: SESSION, text: 'exact id', model: 'claude-sonnet-5.5' });
    assert.equal(exact.state, 'started');
    assert.deepEqual(fake.state.dispatches[1].action.message.model, { id: 'claude-sonnet-5.5' });
    assert.equal(exact.model.mapped, false);
    assert.equal(exact.model.verified, true);
    await host.dispose();
  }, { activeTurnOverride: null, autoConsumeQueued: true, providers: MODEL_PROVIDERS });
});

test('control: send with model refuses an unadvertised id before any dispatch', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    await assert.rejects(
      () => host.send({ session: SESSION, text: 'x', model: 'deepseek-flash' }),
      /model "deepseek-flash" is not advertised by this provider \(3 models advertised\); pass the exact advertised ModelSelection id; similar advertised ids: "deepseek\/deepseek-flash"/,
    );
    assert.equal(fake.state.dispatches.length, 0, 'an unadvertised model never reaches the socket');

    fake.state.providers = [{ provider: 'copilotcli' }];
    await assert.rejects(
      () => host.send({ session: SESSION, text: 'x', model: 'claude-sonnet-5.5' }),
      /advertises no model catalogue at the host root/,
    );
    assert.equal(fake.state.dispatches.length, 0);
    await host.dispose();
  }, { activeTurnOverride: null, providers: MODEL_PROVIDERS });
});

test('control: a model on a steering message is refused; queue is accepted and verified on the queued message', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    await assert.rejects(
      () => host.send({ session: SESSION, text: 'switch model mid-turn', model: 'claude-sonnet-5.5' }),
      /cannot apply to a steering message: .*active turn .*already running; pass mode "queue"/,
    );
    await assert.rejects(
      () => host.send({ session: SESSION, text: 'steer', mode: 'steer', model: 'claude-sonnet-5.5' }),
      /cannot apply to a steering message/,
    );
    assert.equal(fake.state.dispatches.length, 0);

    const queued = await host.send({ session: SESSION, text: 'next turn', mode: 'queue', model: 'claude-sonnet-5.5' });
    assert.equal(queued.state, 'pending');
    assert.deepEqual(fake.state.dispatches[0].action.message.model, { id: 'claude-sonnet-5.5' });
    assert.equal(queued.model.verified, true);
    assert.equal(queued.model.source, 'queued-message');
    assert.equal(queued.model.mapped, false);
    await host.dispose();
  }, { providers: MODEL_PROVIDERS });
});

test('control: send with model reports verified:false loudly when the host drops the selection', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const queued = await host.send({ session: SESSION, text: 'x', mode: 'queue', model: 'claude-sonnet-5.5' });
    assert.equal(queued.state, 'pending');
    assert.equal(queued.model.verified, false);
    assert.equal(queued.model.reported, null);
    assert.equal(queued.model.source, 'queued-message');
    assert.match(queued.note, /does not carry model "claude-sonnet-5\.5".*NOT verified/);
    await host.dispose();
  }, { stripMessageModel: true, providers: MODEL_PROVIDERS });

  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);

    const started = await host.send({ session: SESSION, text: 'x', model: 'claude-sonnet-5.5' });
    assert.equal(started.state, 'started');
    assert.equal(started.model.verified, false);
    assert.equal(started.model.reported, null);
    assert.equal(started.model.source, 'turn-message');
    assert.match(started.note, /reports no model selection; the model is NOT verified/);
    await host.dispose();
  }, { activeTurnOverride: null, autoConsumeQueued: true, stripMessageModel: true, providers: MODEL_PROVIDERS });
});

// ---------- normalized scoped event feed (#104) ----------

test('events: feed is target-scoped, compact, and reconnects from its cursor (#104)', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const first = await host.feed({ session: SESSION, chat: CHAT });
    assert.equal(first.snapshot, true, 'a fresh call is a snapshot');
    assert.deepEqual(first.events, [], 'history is not replayed blindly on a fresh call');
    assert.equal(first.scope.session, SESSION);
    assert.equal(first.scope.chat, CHAT);
    assert.ok(first.state && first.state.activeTurn, 'screen snapshot carries the compact live state');
    assert.equal(typeof first.cursor, 'string');

    fake.emit(CHAT, {
      type: 'chat/turnStarted',
      turnId: 'turn-9',
      startedAt: '2026-12-26T10:00:00.000Z',
      message: { text: 'secret reasoning plan', model: { id: 'llm-gateway/deepseek-flash-chat' } },
    });
    fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-9', content: 'hello world' });
    fake.emit(CHAT, { type: 'chat/toolCallStart', turnId: 'turn-9', toolCallId: 'tc-1', toolName: 'apply_patch', displayName: 'Apply patch' });
    fake.emit(CHAT, { type: 'chat/toolCallStart', turnId: 'turn-9', toolCallId: 'tc-2', toolName: 'readFile', displayName: 'Read' });
    fake.emit(CHAT, { type: 'chat/toolCallReady', turnId: 'turn-9', toolCallId: 'tc-3' });
    fake.emit(CHAT, { type: 'chat/turnComplete', turnId: 'turn-9', duration: 5 });
    fake.emit('ahp-session:/99999999-9999-9999-9999-999999999999', { type: 'chat/delta', turnId: 'turn-other', content: 'not mine' });
    fake.emit('ahp-chat:/other', { type: 'chat/delta', turnId: 'turn-9', content: 'sibling chat' });
    await new Promise((resolve) => setTimeout(resolve, 80));

    const drained = await host.feed({ session: SESSION, chat: CHAT, since: first.cursor });
    assert.equal(drained.snapshot, false);
    assert.deepEqual(drained.events.map((e) => e.type), ['started', 'progress', 'artifact', 'progress', 'attention', 'terminal']);
    assert.ok(drained.events.every((e) => e.host === 'ahp-host' || typeof e.host === 'string'));
    assert.ok(drained.events.every((e) => e.session === SESSION && e.chat === CHAT), 'only this chat is in scope');
    assert.ok(drained.events.every((e) => e.turnId === 'turn-9'));
    const delta = drained.events[1];
    assert.deepEqual(delta.progress, { kind: 'delta', chars: 11 }, 'delta is a scalar, never its content');
    assert.equal(/hello world/.test(JSON.stringify(drained.events)), false, 'response text never leaves by default');
    assert.equal(/secret reasoning plan/.test(JSON.stringify(drained.events)), false, 'turn message text never leaves by default');
    assert.equal(drained.events[2].artifact.toolName, 'apply_patch');
    assert.equal(drained.events[4].attention.kind, 'approval');
    assert.equal(drained.events[5].terminalState, 'complete');
    assert.equal(drained.events[5].outcome, 'unknown');
    assert.equal(drained.events[5].duration, 5);
    assert.equal(typeof drained.cursor, 'string');
    assert.notEqual(drained.cursor, first.cursor);

    const caughtUp = await host.feed({ session: SESSION, chat: CHAT, since: drained.cursor });
    assert.deepEqual(caughtUp.events, [], 'cursor replay is exact — no duplicates');

    // A fresh host instance (service restart) reconnects by snapshot without replay.
    await host.dispose();
    const restarted = liveHost(transport);
    const again = await restarted.feed({ session: SESSION, chat: CHAT });
    assert.equal(again.snapshot, true);
    fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-9', content: 'after restart' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const afterRestart = await restarted.feed({ session: SESSION, chat: CHAT, since: again.cursor });
    assert.deepEqual(afterRestart.events.map((e) => e.type), ['progress']);
    assert.equal(afterRestart.events[0].progress.chars, 13);
    await restarted.dispose();
  });
});

test('events: turnId and pendingId scopes keep tasks apart (#104)', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const start = await host.feed({ session: SESSION, chat: CHAT });

    fake.emit(CHAT, { type: 'chat/pendingMessageSet', id: 'pnd-A', kind: 'steering', message: { text: 'addendum A' } });
    fake.emit(CHAT, { type: 'chat/turnStarted', turnId: 'turn-A', startedAt: '2026-12-26T10:00:00.000Z', message: { text: 'A' }, queuedMessageId: 'pnd-A' });
    fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-A', content: 'alpha work' });
    fake.emit(CHAT, { type: 'chat/turnStarted', turnId: 'turn-B', startedAt: '2026-12-26T10:01:00.000Z', message: { text: 'B' }, queuedMessageId: 'pnd-B' });
    fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-B', content: 'beta work' });
    await new Promise((resolve) => setTimeout(resolve, 80));

    const onlyA = await host.feed({ session: SESSION, chat: CHAT, since: start.cursor, turnId: 'turn-A' });
    assert.ok(onlyA.events.length >= 2);
    assert.ok(onlyA.events.every((e) => e.turnId === 'turn-A'));
    assert.equal(onlyA.boundTurnId, 'turn-A');

    const onlyPendingA = await host.feed({ session: SESSION, chat: CHAT, since: start.cursor, pendingId: 'pnd-A' });
    assert.ok(onlyPendingA.events.length >= 2, 'the handle event and its bound turn are included');
    assert.ok(onlyPendingA.events.every((e) => e.pendingId === 'pnd-A' || e.turnId === 'turn-A'));
    assert.equal(onlyPendingA.boundTurnId, 'turn-A');
    assert.equal(onlyPendingA.events.some((e) => e.turnId === 'turn-B' || e.pendingId === 'pnd-B'), false, 'task B never leaks into task A');

    const onlyB = await host.feed({ session: SESSION, chat: CHAT, since: start.cursor, pendingId: 'pnd-B' });
    assert.ok(onlyB.events.every((e) => e.pendingId === 'pnd-B' || e.turnId === 'turn-B'));
    assert.equal(onlyB.events.some((e) => e.turnId === 'turn-A' || e.pendingId === 'pnd-A'), false, 'task A never leaks into task B');

    await assert.rejects(
      () => host.feed({ session: SESSION, chat: CHAT, since: start.cursor, turnId: 'turn-A', pendingId: 'pnd-A' }),
      /either turnId or pendingId/,
    );
    await host.dispose();
  });
});

test('events: diagnostics are a privileged opt-in and redacted when enabled (#104)', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const start = await host.feed({ session: SESSION, chat: CHAT });
    fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-1', content: `see https://x.test/a?token=supersecretvalue and ${'z'.repeat(400)}` });
    fake.emit(CHAT, { type: 'chat/turnStarted', turnId: 'turn-1', startedAt: '2026-12-26T10:00:00.000Z', message: { text: 'planned secret' } });
    await new Promise((resolve) => setTimeout(resolve, 60));

    await assert.rejects(
      () => host.feed({ session: SESSION, chat: CHAT, since: start.cursor, diagnostics: true }),
      /privileged opt-in/,
    );
    const compact = await host.feed({ session: SESSION, chat: CHAT, since: start.cursor });
    assert.equal(compact.events.every((e) => e.diagnostics === undefined), true);

    const privileged = liveHost(transport, { allowDiagnostics: true });
    const privilegedStart = await privileged.feed({ session: SESSION, chat: CHAT });
    fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-1', content: `see https://x.test/a?token=supersecretvalue and ${'z'.repeat(400)}` });
    fake.emit(CHAT, { type: 'chat/turnStarted', turnId: 'turn-1', startedAt: '2026-12-26T10:00:00.000Z', message: { text: 'planned secret' } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const detailed = await privileged.feed({ session: SESSION, chat: CHAT, since: privilegedStart.cursor, diagnostics: true });
    const withDiag = detailed.events.find((e) => e.diagnostics && e.diagnostics.content);
    assert.ok(withDiag, 'diagnostics present only under the opt-in');
    assert.match(withDiag.diagnostics.content, /token=<redacted>/);
    assert.equal(withDiag.diagnostics.content.includes('supersecretvalue'), false);
    assert.ok(withDiag.diagnostics.content.length <= 301, 'diagnostic text is truncated');
    await privileged.dispose();
  });
});

test('events: response is bounded and the cursor resumes at the last included event (#104)', async () => {
  await withFakeHost('tcp', async (fake, transport) => {
    const host = liveHost(transport);
    const start = await host.feed({ session: SESSION, chat: CHAT });
    for (let i = 0; i < 10; i += 1) fake.emit(CHAT, { type: 'chat/delta', turnId: 'turn-1', content: String(i) });
    await new Promise((resolve) => setTimeout(resolve, 80));

    const page1 = await host.feed({ session: SESSION, chat: CHAT, since: start.cursor, limit: 3 });
    assert.equal(page1.events.length, 3);
    assert.equal(page1.truncated, true);
    const page2 = await host.feed({ session: SESSION, chat: CHAT, since: page1.cursor, limit: 3 });
    assert.equal(page2.events.length, 3);
    const page3 = await host.feed({ session: SESSION, chat: CHAT, since: page2.cursor, limit: 3 });
    assert.equal(page3.events.length, 3);
    const page4 = await host.feed({ session: SESSION, chat: CHAT, since: page3.cursor, limit: 3 });
    assert.equal(page4.events.length, 1);
    const seqs = [...page1.events, ...page2.events, ...page3.events, ...page4.events].map((e) => e.seq);
    assert.equal(new Set(seqs).size, 10, 'paginated cursor replay has no overlaps or gaps');
    await host.dispose();
  });
});
