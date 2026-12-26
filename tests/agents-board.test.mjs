// Phase 3 — approvals, the task projection, turn events, the /agents board and
// its HTTP surface. Everything runs against the fake AHP host: no editor, no
// live control, no chat backend.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { Host } from '../src/agents/agents/host.js';
import { identityOf } from '../src/agents/agents/registry.js';
import { configure, disposeAll, discover, hostFor } from '../src/agents/agents/hosts.js';
import { projectTask, classifyTurn, projectLastTurn, BYOK_MARKER } from '../src/agents/agents/project.js';
import { mapTurnEvents, createDeduper } from '../src/agents/agents/turns.js';
import { initAgentsUi, mutationGuard } from '../src/agents/agents/ui-api.js';
import {
  initBoard,
  shutdownBoard,
  pinSession,
  unpinSession,
  attachSse,
  broadcast,
  boardStatus,
  snapshotFor,
  mutationFor,
} from '../src/agents/agents/board.js';
import { FakeHost } from './fixtures/ahp-fake-host.mjs';

const SESSION = 'ahp-session:/11111111-1111-1111-1111-111111111111';
const CHAT = 'ahp-chat:/22222222-2222-2222-2222-222222222222';
const SESSION_B = 'ahp-session:/33333333-3333-3333-3333-333333333333';
const CHAT_B = 'ahp-chat:/44444444-4444-4444-4444-444444444444';

// ---------- helpers ----------

function descriptorFor(transport, overrides = {}) {
  return {
    id: 'code-phase3',
    product: 'Code',
    type: 'editor',
    pid: process.pid,
    instanceId: 'phase3-instance',
    protocolVersion: '1.2.0',
    transport,
    entryFile: null,
    alive: true,
    ...overrides,
  };
}

function liveHost(fake, transport, config = {}) {
  return new Host({
    descriptor: descriptorFor(transport),
    config: { connectTimeoutMs: 1500, requestTimeoutMs: 1500, approveVerifyDelayMs: 20, ...config },
    tokenResolver: () => fake.token,
  });
}

async function withFakeHost(setup, run) {
  const fake = new FakeHost(setup);
  const transport = await fake.listen('tcp');
  try {
    await run(fake, transport);
  } finally {
    await fake.close();
  }
}

// A one-session, one-chat host with a parked destructive confirmation.
function destructiveSetup({ mode } = {}) {
  const fake = new FakeHost({
    sessions: [
      {
        session: SESSION,
        title: 'delegated work',
        status: 24,
        chats: [CHAT],
        defaultChat: CHAT,
        inputNeeded: [],
      },
    ],
    chats: {
      [CHAT]: { status: 8 },
    },
  });
  if (mode) fake.state.toolCallMode = mode;
  fake.pendingToolCall({
    session: SESSION,
    chat: CHAT,
    turnId: 'turn-1',
    toolCall: {
      toolCallId: 'tc-destructive',
      displayName: 'Terminal',
      confirmationTitle: 'Run in terminal',
      invocationMessage: 'rm -rf build',
      riskAssessment: { kind: 'judge', status: 'complete', reason: 'destructive command', safety: 0.05 },
    },
  });
  return fake;
}

function registryFor(fake, transport, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahp-phase3-'));
  const entriesDir = path.join(root, 'Code', 'agent-host', 'local-endpoint', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const raw = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: `phase3-${Math.random().toString(16).slice(2)}`,
    protocolVersion: '1.2.0',
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
    connectionToken: fake.token,
    ...overrides,
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(raw)}.json`), JSON.stringify(raw));
  return { root, entriesDir };
}

async function startApp() {
  const app = express();
  initAgentsUi({ app });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function parseFrame(frame) {
  const lines = frame.split('\n');
  const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
  const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
  if (!event) return null;
  return { event, data: data ? JSON.parse(data) : null };
}

class SseReader {
  constructor(response) {
    this.reader = response.body.getReader();
    this.decoder = new TextDecoder();
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    void this.pump();
  }

  async pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = this.buffer.indexOf('\n\n')) >= 0) {
          const frame = this.buffer.slice(0, boundary);
          this.buffer = this.buffer.slice(boundary + 2);
          const parsed = parseFrame(frame);
          if (parsed) this.dispatch(parsed);
        }
      }
    } catch {
      /* the test closed the stream */
    }
  }

  dispatch(event) {
    const index = this.waiters.findIndex(
      (waiter) => waiter.name === event.event && (!waiter.predicate || waiter.predicate(event)),
    );
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(event);
      return;
    }
    this.queue.push(event);
  }

  wait(name, timeoutMs = 4000) {
    return this.waitFor(name, null, timeoutMs);
  }

  waitFor(name, predicate, timeoutMs = 4000) {
    const index = this.queue.findIndex(
      (event) => event.event === name && (!predicate || predicate(event)),
    );
    if (index >= 0) {
      const [event] = this.queue.splice(index, 1);
      return Promise.resolve(event);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const seen = this.queue.map((event) => event.event).join(', ') || 'nothing';
        reject(new Error(`timed out waiting for ${name}; saw ${seen}`));
      }, timeoutMs);
      this.waiters.push({ name, predicate, resolve, timer });
    });
  }

  seen() {
    return this.queue.map((event) => event.event);
  }

  close() {
    this.reader.cancel().catch(() => {});
  }
}

async function openSse(base) {
  const response = await fetch(`${base}/agents/events`, { headers: { Accept: 'text/event-stream' } });
  assert.equal(response.status, 200);
  return new SseReader(response);
}

function postJson(base, route, body, headers = {}) {
  const origin = new URL(base).origin;
  return fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: JSON.stringify(body),
  });
}

// ---------- approvals: the decision matrix ----------

test('approve: a parked call is approved from state, and the tool call is running with a user confirmation', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.approve({ session: SESSION, decision: 'approve' });

    assert.equal(result.state, 'confirmed');
    assert.equal(result.toolCallId, 'tc-destructive');
    assert.equal(result.turnId, 'turn-1');
    assert.ok(result.cursor.startsWith('v3:'));
    assert.deepEqual(result.observed, { status: 'running', confirmed: 'user-action' });

    const dispatch = fake.state.dispatches.at(-1);
    assert.equal(dispatch.channel, CHAT, 'the decision goes to the chat channel, not the session');
    assert.deepEqual(dispatch.action, {
      type: 'chat/toolCallConfirmed',
      turnId: 'turn-1',
      toolCallId: 'tc-destructive',
      approved: true,
      confirmed: 'user-action',
    });
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: a denied call is confirmed only from a cancelled state carrying the requested reason', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.approve({
      session: SESSION,
      decision: 'deny',
      reason: 'denied',
      reasonMessage: 'not the release folder',
    });

    assert.equal(result.state, 'confirmed');
    assert.deepEqual(result.observed, { status: 'cancelled', reason: 'denied' });
    const action = fake.state.dispatches.at(-1).action;
    assert.equal(action.approved, false);
    assert.equal(action.reason, 'denied');
    assert.equal(action.reasonMessage, 'not the release folder');
    assert.equal(action.confirmed, undefined, 'a denial carries no confirmation reason');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: an accepted-but-ignored echo is unconfirmed, never confirmed', async () => {
  const fake = destructiveSetup({ mode: 'noop' });
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.approve({ session: SESSION, decision: 'approve' });

    assert.equal(result.state, 'unconfirmed');
    assert.equal(result.observed.status, 'pending-confirmation');
    assert.match(result.note, /still awaiting confirmation/i);
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: a call that left confirmation the other way is unconfirmed with what was observed', async () => {
  const fake = destructiveSetup({ mode: 'opposite' });
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);

    const approving = await host.approve({ session: SESSION, decision: 'approve' });
    assert.equal(approving.state, 'unconfirmed');
    assert.equal(approving.observed.status, 'cancelled');
    assert.match(approving.note, /cancelled instead of approved/);

    assert.equal(approving.state === 'confirmed', false, 'never claim authorship of another client decision');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: a second decision on a resolved call is absent and dispatches nothing', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const first = await host.approve({ session: SESSION, decision: 'deny' });
    assert.equal(first.state, 'confirmed');

    const before = fake.state.dispatches.length;
    const second = await host.approve({ session: SESSION, decision: 'deny' });
    assert.equal(second.state, 'absent');
    assert.equal(fake.state.dispatches.length, before, 'a resolved call is not decided twice');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: a named toolCallId that is not pending is absent, with candidates named', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.approve({ session: SESSION, toolCallId: 'tc-other', decision: 'approve' });
    assert.equal(result.state, 'absent');
    assert.deepEqual(result.candidates.map((entry) => entry.toolCallId), ['tc-destructive']);
    assert.equal(fake.state.dispatches.length, 0);
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: two parked calls need an explicit toolCallId', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const chat = fake.chat(CHAT);
    chat.activeTurn.responseParts.push({
      kind: 'toolCall',
      toolCall: { toolCallId: 'tc-second', toolName: 'write', displayName: 'Write', invocationMessage: 'write file', status: 'pending-confirmation' },
    });
    fake.session(SESSION).inputNeeded.push({
      id: 'in-tc-second',
      chat: CHAT,
      kind: 'toolConfirmation',
      turnId: 'turn-1',
      toolCall: chat.activeTurn.responseParts[1].toolCall,
    });

    const host = liveHost(fake, transport);
    await assert.rejects(() => host.approve({ session: SESSION, decision: 'approve' }), /2 pending confirmations/);
    assert.equal(fake.state.dispatches.length, 0);

    const named = await host.approve({ session: SESSION, toolCallId: 'tc-second', decision: 'approve' });
    assert.equal(named.state, 'confirmed');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: offered options demand selectedOptionId, and the selection is validated', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const call = fake.chat(CHAT).activeTurn.responseParts[0].toolCall;
    call.options = [
      { id: 'run-once', label: 'Run once' },
      { id: 'run-always', label: 'Always allow' },
    ];
    fake.session(SESSION).inputNeeded[0].toolCall = call;

    const host = liveHost(fake, transport);
    await assert.rejects(() => host.approve({ session: SESSION, decision: 'approve' }), /pass selectedOptionId/);
    await assert.rejects(
      () => host.approve({ session: SESSION, decision: 'approve', selectedOptionId: 'nope' }),
      /not one of/,
    );

    const result = await host.approve({ session: SESSION, decision: 'approve', selectedOptionId: 'run-once' });
    assert.equal(result.state, 'confirmed');
    assert.equal(fake.state.dispatches.at(-1).action.selectedOptionId, 'run-once');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: result confirmation and edited input stay outside this phase', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const call = fake.chat(CHAT).activeTurn.responseParts[0].toolCall;
    call.status = 'pending-result-confirmation';
    fake.session(SESSION).inputNeeded[0].toolCall = call;

    const host = liveHost(fake, transport);
    await assert.rejects(() => host.approve({ session: SESSION, decision: 'approve' }), /RESULT confirmation/);
    assert.equal(fake.state.dispatches.length, 0);

    await assert.rejects(
      () => host.dispatch(CHAT, { type: 'chat/toolCallConfirmed', turnId: 't', toolCallId: 'c', approved: true, confirmed: 'user-action', editedToolInput: '{}' }),
      /editedToolInput/,
    );
    assert.equal(fake.state.dispatches.length, 0, 'a malformed action never reaches the socket');
    assert.equal(host.clientSeq, 0, 'a malformed action does not consume a client sequence number');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: a dropped socket is not retried, and clientSeq stays monotonic', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    fake.state.dropOnDispatch = true;

    const result = await host.approve({ session: SESSION, decision: 'approve' });
    assert.equal(result.state, 'unconfirmed');
    assert.equal(fake.state.dispatches.length, 1, 'the decision was dispatched exactly once');
    assert.equal(host.clientSeq, 1);

    fake.state.dropOnDispatch = false;
    const next = await host.approve({ session: SESSION, decision: 'approve' });
    assert.equal(fake.state.dispatches.length, 2);
    assert.equal(fake.state.dispatches[1].clientSeq, 2, 'the sequence never repeats');
    assert.equal(next.clientSeq, 2);
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: a read-only chat, a foreign chat and a failed session are refused before dispatch', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);

    fake.chat(CHAT).interactivity = 'read-only';
    await assert.rejects(() => host.approve({ session: SESSION, decision: 'approve' }), /interactivity/);
    fake.chat(CHAT).interactivity = 'full';

    await assert.rejects(
      () => host.approve({ session: SESSION, chat: 'ahp-chat:/unknown', decision: 'approve' }),
      /is not one of/,
    );

    fake.session(SESSION).lifecycle = 'creating';
    fake.chat(CHAT).activeTurn = null;
    const provisional = await host.approve({ session: SESSION, decision: 'approve' });
    assert.equal(provisional.state, 'absent', 'creating is observable/control-capable, but no pending call exists here');

    fake.session(SESSION).lifecycle = 'failed';
    await assert.rejects(() => host.approve({ session: SESSION, decision: 'approve' }), /creation failed/);

    assert.equal(fake.state.dispatches.length, 0);
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('approve: the decision only ever targets the session and chat the caller named', async () => {
  const fake = destructiveSetup();
  fake.addSession({ session: SESSION_B, title: 'other work', chats: [CHAT_B], defaultChat: CHAT_B, status: 1 });
  fake.addChat(CHAT_B, { status: 33 });
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.approve({ session: SESSION, chat: CHAT, decision: 'deny' });

    assert.equal(result.session, SESSION);
    assert.equal(result.chat, CHAT);
    assert.equal(fake.chat(CHAT_B).activeTurn, undefined, 'the sibling chat is untouched');
    assert.equal(fake.state.dispatches.length, 1);
    assert.equal(fake.state.dispatches[0].channel, CHAT);
    await host.dispose();
  } finally {
    await fake.close();
  }
});

// ---------- the task projection ----------

test('task: a plain turnComplete is terminal complete with outcome unknown, never success', () => {
  const chatState = {
    resource: CHAT,
    activeTurn: null,
    turns: [
      { id: 'turn-9', state: 'complete', startedAt: '2026-11-28T10:00:00.000Z', duration: 800, responseParts: [{ kind: 'markdown', content: 'done' }] },
    ],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, source: { channel: CHAT, snapshot: true } });

  assert.equal(task.state, 'complete');
  assert.equal(task.hostState, 'complete');
  assert.equal(task.terminalState, 'complete');
  assert.equal(task.outcome, 'unknown', 'complete alone is not a verdict');
  assert.equal(task.outcomeBasis, null);
  assert.equal(task.error, undefined, 'nothing invented from a missing error');
  const turnRef = task.references.find((ref) => ref.kind === 'turn');
  assert.deepEqual(turnRef, { kind: 'turn', host: 'h', session: SESSION, chat: CHAT, turnId: 'turn-9' });
  const watchRef = task.references.find((ref) => ref.kind === 'watch');
  assert.equal(watchRef.tool, 'agents.watch');
  assert.ok(Array.isArray(task.references), 'references are an array for the backend');
  assert.ok(task.references.length <= 4, 'references stay bounded');
});

test('task: the BYOK interruption marker is found in any markdown part, not just the last', () => {
  const chatState = {
    activeTurn: null,
    turns: [
      {
        id: 'turn-1',
        state: 'complete',
        duration: 1200,
        responseParts: [
          { kind: 'markdown', content: 'starting the work' },
          { kind: 'markdown', content: `_${BYOK_MARKER}_` },
          { kind: 'markdown', content: 'still here' },
        ],
      },
    ],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, turnId: 'turn-1', source: { channel: CHAT } });

  assert.equal(task.terminalState, 'complete', 'the host word is preserved');
  assert.equal(task.outcome, 'interrupted');
  assert.equal(task.outcomeBasis, 'interruption-marker');
  assert.equal(task.outcomeConfidence, 'low', 'the marker is implementation-specific, so it is flagged');
  assert.equal(task.error.source, 'markdown-marker');
  assert.deepEqual(task.error.ref, { turnId: 'turn-1', partIndex: 1 });
});

test('task: a standalone marker part is still the marker', () => {
  const chatState = {
    activeTurn: null,
    turns: [{ id: 'turn-2', state: 'complete', responseParts: [{ kind: 'markdown', content: `_${BYOK_MARKER}_` }] }],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, source: { channel: CHAT } });
  assert.equal(task.outcome, 'interrupted');
  assert.equal(task.outcomeConfidence, 'low');
});

test('task: prose that merely ends early is unknown, not interrupted', () => {
  const chatState = {
    activeTurn: null,
    turns: [
      {
        id: 'turn-3',
        state: 'complete',
        duration: 40,
        responseParts: [
          { kind: 'markdown', content: 'I will now' },
          { kind: 'toolCall', toolCall: { toolCallId: 'tc-x', displayName: 'Read', status: 'cancelled', reason: 'skipped' } },
        ],
      },
    ],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, source: { channel: CHAT } });
  assert.equal(task.terminalState, 'complete');
  assert.equal(task.outcome, 'unknown', 'a short duration and a skipped tool call are not evidence');
  assert.equal(task.error, undefined);
});

test('task: missing or deferred response parts stay unknown', () => {
  const chatState = { activeTurn: null, turns: [{ id: 'turn-4', state: 'complete', responseParts: [] }] };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, source: { channel: CHAT } });
  assert.equal(task.terminalState, 'complete');
  assert.equal(task.outcome, 'unknown');

  const deferred = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: { activeTurn: null, turns: [{ id: 'turn-5', state: 'complete', isDeferred: true }] },
    source: { channel: CHAT },
  });
  assert.equal(deferred.turn.materialized, false);
  assert.equal(deferred.outcome, 'unknown');
});

test('task: an error turn carries failed, the raw host word, and the full error reference', () => {
  const task = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: {
      activeTurn: null,
      turns: [
        {
          id: 't-f',
          state: 'error',
          responseParts: [
            { kind: 'error', resumable: true, error: { errorType: 'rateLimited', errorCode: 'ModelSourceUnavailable', message: 'quota exhausted' } },
          ],
        },
      ],
    },
    source: { channel: CHAT },
  });
  assert.equal(task.hostState, 'error');
  assert.equal(task.terminalState, 'error', 'the host word is preserved, not normalized');
  assert.equal(task.outcome, 'failed');
  assert.equal(task.outcomeBasis, 'host-error-part');
  assert.deepEqual(task.error, {
    source: 'error-part',
    ref: { turnId: 't-f', partIndex: 0 },
    errorType: 'rateLimited',
    code: 'ModelSourceUnavailable',
    message: 'quota exhausted',
    resumable: true,
  });

  const cancelled = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: { activeTurn: null, turns: [{ id: 't-c', state: 'cancelled', responseParts: [] }] },
    source: { channel: CHAT },
  });
  assert.equal(cancelled.terminalState, 'cancelled');
  assert.equal(cancelled.outcome, 'cancelled');
  assert.equal(cancelled.outcomeBasis, 'host-terminal-state');
});

test('task: active, pending and unknown are distinct, and absence is never terminal', () => {
  const active = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: { activeTurn: { id: 'turn-a', startedAt: 'x', responseParts: [] }, turns: [] },
    source: { channel: CHAT },
  });
  assert.equal(active.state, 'active');
  assert.equal(active.outcome, null);

  const pending = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: { activeTurn: null, queuedMessages: [{ id: 'pnd-1', kind: 'queued', message: { text: 'later' } }], turns: [] },
    source: { channel: CHAT },
  });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.pendingId, 'pnd-1');

  const missing = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: { activeTurn: null, turns: [], turnsNextCursor: 'older' },
    turnId: 'turn-gone',
    source: { channel: CHAT },
  });
  assert.equal(missing.state, 'unknown', 'a turn outside the tail window is unknown, not completed');
  assert.match(missing.note, /not evidence the turn completed/);
});

test('task: a queued handle never adopts the running (previous) turn as its own', () => {
  const chatState = {
    activeTurn: { id: 'turn-A', startedAt: '2026-11-28T10:00:00.000Z', responseParts: [] },
    queuedMessages: [{ id: 'pnd-B', kind: 'queued', message: { text: 'later' } }],
    turns: [{ id: 'turn-A', state: 'complete', responseParts: [] }],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, pendingId: 'pnd-B', source: { channel: CHAT } });

  assert.equal(task.state, 'pending');
  assert.equal(task.pendingId, 'pnd-B');
  assert.equal(task.turnId, null, 'turn A is the turn it follows, not its own turn');
  assert.equal(task.activeTurnId, 'turn-A', 'the running turn is advisory only');
  assert.equal(task.references.some((ref) => ref.kind === 'turn'), false, 'no turn reference is fabricated');
  assert.match(task.note, /advisory only/);
});

test('task: a steering handle binds to the running turn it was injected into (#108)', () => {
  const chatState = {
    activeTurn: {
      id: 'turn-S',
      startedAt: '2026-12-25T20:06:00.000Z',
      responseParts: [{ kind: 'markdown', content: 'a' }, { kind: 'markdown', content: 'b' }],
    },
    queuedMessages: [{ id: 'pnd-steer', kind: 'steering', message: { text: 'addendum' } }],
    turns: [],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, pendingId: 'pnd-steer', source: { channel: CHAT } });

  assert.equal(task.state, 'active', 'the steering task tracks the running turn, not a stalled pending state');
  assert.equal(task.turnId, 'turn-S');
  assert.equal(task.pendingId, 'pnd-steer');
  assert.equal(task.steering, true);
  assert.deepEqual(task.turn, { id: 'turn-S', startedAt: '2026-12-25T20:06:00.000Z', parts: 2 });
  assert.match(task.note, /steering message injected into running turn turn-S/);
  assert.ok(task.references.some((ref) => ref.kind === 'turn' && ref.turnId === 'turn-S'));
});

test('task: a consumed steering handle stays bound through the send-time hint (#108)', () => {
  const chatState = {
    activeTurn: { id: 'turn-S', startedAt: '2026-12-25T20:06:00.000Z', responseParts: [{ kind: 'markdown' }] },
    queuedMessages: [],
    turns: [],
  };
  const task = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState,
    pendingId: 'pnd-steer',
    pendingHint: { kind: 'steering', turnId: 'turn-S' },
    source: { channel: CHAT },
  });

  assert.equal(task.state, 'active');
  assert.equal(task.turnId, 'turn-S');
  assert.equal(task.turn.parts, 1);
});

test('task: a steering hint follows its turn into a terminal classification (#108)', () => {
  const chatState = {
    activeTurn: null,
    queuedMessages: [],
    turns: [{ id: 'turn-S', state: 'complete', responseParts: [{ kind: 'markdown', content: 'done' }] }],
  };
  const task = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState,
    pendingId: 'pnd-steer',
    pendingHint: { kind: 'steering', turnId: 'turn-S' },
    source: { channel: CHAT },
  });

  assert.equal(task.state, 'complete');
  assert.equal(task.turnId, 'turn-S');
  assert.equal(task.terminalState, 'complete');
  assert.equal(task.steering, true);
});

test('task: an unbound pending handle reports live active-turn evidence, never stall (#108)', () => {
  const chatState = {
    activeTurn: {
      id: 'turn-S',
      startedAt: '2026-12-25T20:06:00.000Z',
      responseParts: [{ kind: 'markdown' }, { kind: 'markdown' }, { kind: 'markdown' }],
    },
    queuedMessages: [],
    turns: [],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, pendingId: 'pnd-gone', source: { channel: CHAT } });

  assert.equal(task.state, 'unknown', 'an unmapped handle is still not bound by guesswork');
  assert.equal(task.turnId, null);
  assert.equal(task.activeTurnId, 'turn-S');
  assert.deepEqual(task.activeTurn, { id: 'turn-S', startedAt: '2026-12-25T20:06:00.000Z', parts: 3 });
  assert.match(task.note, /active turn turn-S is running \(3 parts\)/);
  assert.match(task.note, /observed evidence of live work, not this handle's turn/);
});

test('task: the default queued fallback reports a handle with no turn of its own', () => {
  const chatState = {
    activeTurn: null,
    queuedMessages: [{ id: 'pnd-B', kind: 'steering', message: { text: 'keep going' } }],
    turns: [],
  };
  const task = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, source: { channel: CHAT } });

  assert.equal(task.state, 'pending');
  assert.equal(task.pendingId, 'pnd-B');
  assert.equal(task.turnId, null, 'a queued handle does not become a turn by being queued');
  assert.equal(task.references.some((ref) => ref.kind === 'turn'), false);
});

test('task: an active turn is only reachable through turnId or the active-turn branch', () => {
  const chatState = {
    activeTurn: { id: 'turn-B', startedAt: '2026-11-28T10:00:00.000Z', responseParts: [] },
    queuedMessages: [],
    turns: [],
  };
  const asActive = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, source: { channel: CHAT } });
  assert.equal(asActive.state, 'active');
  assert.equal(asActive.turnId, 'turn-B');

  const named = projectTask({ host: 'h', session: SESSION, chat: CHAT, chatState, turnId: 'turn-B', source: { channel: CHAT } });
  assert.equal(named.state, 'active');
  assert.equal(named.turnId, 'turn-B');
});

test('task: a consumed pending handle is not linked to a turn by guesswork', () => {
  const task = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: {
      activeTurn: null,
      queuedMessages: [],
      turns: [{ id: 'turn-x', state: 'complete', responseParts: [] }],
    },
    pendingId: 'pnd-gone',
    source: { channel: CHAT },
  });
  assert.equal(task.state, 'unknown');
  assert.match(task.note, /queuedMessageId/);
});

test('watch: a fresh watch projects the task from host state, and the cursor only scopes events', async () => {
  const fake = destructiveSetup();
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const running = await host.watch({ session: SESSION, chat: CHAT });
    assert.equal(running.task.state, 'active', 'the parked tool call lives in an active turn');
    assert.equal(running.task.turnId, 'turn-1');
    assert.equal(running.task.terminalState, null);

    fake.endTurnComplete({ session: SESSION, chat: CHAT, turnId: 'turn-1', responseParts: [{ kind: 'markdown', content: 'done' }] });
    const afterRestart = await host.watch({ session: SESSION, chat: CHAT });
    assert.equal(afterRestart.task.turnId, 'turn-1');
    assert.equal(afterRestart.task.state, 'complete');
    assert.equal(afterRestart.task.terminalState, 'complete');
    assert.equal(afterRestart.task.outcome, 'unknown');
    assert.equal(afterRestart.task.source.channel, CHAT);
    assert.equal(afterRestart.task.source.snapshot, true);
    assert.equal(typeof afterRestart.task.source.fromSeq, 'number');

    const filtered = await host.watch({ session: SESSION, chat: CHAT, turnId: 'turn-1' });
    assert.equal(filtered.task.turnId, 'turn-1');
    assert.equal(filtered.task.state, 'complete');
    const watchRef = filtered.task.references.find((ref) => ref.kind === 'watch');
    assert.equal(watchRef.turnId, 'turn-1');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('watch: an aged-out turn is recovered through bounded fetchTurns paging', async () => {
  const fake = new FakeHost({
    sessions: [{ session: SESSION, title: 'aged', chats: [CHAT], defaultChat: CHAT, status: 1 }],
    chats: { [CHAT]: { status: 1 } },
  });
  fake.addOlderTurns(CHAT, [
    // newest page first in the queue order the host serves them
    [{ id: 'turn-old', state: 'cancelled', responseParts: [] }],
  ]);
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.watch({ session: SESSION, chat: CHAT, turnId: 'turn-old' });

    assert.equal(result.task.state, 'cancelled', 'the paged turn is the one the host served');
    assert.equal(result.task.terminalState, 'cancelled');
    assert.deepEqual(result.task.recovery, { pages: 1, exhausted: false });
    assert.equal(fake.state.fetchTurnsCalls, 1);
    assert.equal(fake.chat(CHAT).turnsNextCursor, undefined, 'the cursor is consumed');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('watch: exhaustion of the page budget is reported as unknown, not as completion', async () => {
  const fake = new FakeHost({
    sessions: [{ session: SESSION, title: 'aged', chats: [CHAT], defaultChat: CHAT, status: 1 }],
    chats: { [CHAT]: { status: 1 } },
  });
  // A cursor that keeps advertising more without ever yielding the turn.
  fake.chat(CHAT).turnsNextCursor = 'page-forever';
  fake.state.olderTurns = new Map([[CHAT, []]]);
  const transport = await fake.listen('tcp');
  try {
    const host = liveHost(fake, transport);
    const result = await host.watch({ session: SESSION, chat: CHAT, turnId: 'turn-missing' });

    assert.equal(result.task.state, 'unknown');
    assert.equal(result.task.terminalState, null);
    assert.equal(result.task.outcome, null);
    assert.deepEqual(result.task.recovery, { pages: 3, exhausted: true, budget: 3 });
    assert.match(result.task.note, /not evidence the turn completed/);
    assert.equal(fake.state.fetchTurnsCalls, 3, 'paging is bounded');
    await host.dispose();
  } finally {
    await fake.close();
  }
});

test('task: an active turn vanishing without a terminal action is unknown', () => {
  // `chat/truncated` can wipe turns; a missing turn is not a completion.
  const task = projectTask({
    host: 'h',
    session: SESSION,
    chat: CHAT,
    chatState: { activeTurn: null, turns: [], turnsNextCursor: undefined },
    turnId: 'turn-vanished',
    source: { channel: CHAT },
  });
  assert.equal(task.state, 'unknown');
  assert.equal(task.terminalState, null);
  assert.equal(task.outcome, null);
});

test('lastTurn: the board projection reports complete+unknown without a success colour', () => {
  const projected = projectLastTurn({
    turns: [{ id: 't1', state: 'complete', responseParts: [] }],
  });
  assert.equal(projected.terminalState, 'complete');
  assert.equal(projected.outcome, 'unknown');
});

test('classifyTurn: no success outcome exists in v1', () => {
  assert.equal(classifyTurn({ state: 'complete', responseParts: [] }).outcome, 'unknown');
  assert.equal(classifyTurn({ state: 'complete', responseParts: [], _meta: { success: true } }).outcome, 'unknown');
  assert.equal(classifyTurn({ state: 'error', responseParts: [] }).outcome, 'failed');
  assert.equal(classifyTurn({ state: 'cancelled', responseParts: [] }).outcome, 'cancelled');
  assert.deepEqual(classifyTurn({ state: 'in-progress' }), { terminalState: null, outcome: null, outcomeBasis: null });
});

test('contract: watch emits receiver terminal booleans and distinct queued/attention shapes', async () => {
  await withFakeHost({
    sessions: [{
      session: SESSION,
      status: 24,
      chats: [CHAT],
      defaultChat: CHAT,
      inputNeeded: [{
        id: 'input-1', kind: 'chatInput', chat: CHAT,
        request: { id: 'question-1', message: 'Which branch should complete?' },
      }],
    }],
    chats: {
      [CHAT]: {
        status: 24,
        activeTurn: {
          id: 'turn-live', startedAt: '2026-11-28T10:00:00.000Z',
          responseParts: [{ kind: 'toolCall', toolCall: {
            toolCallId: 'tc-live', toolName: 'runInTerminal', displayName: 'Terminal',
            status: 'pending-confirmation', invocationMessage: 'remove scratch output',
          } }],
        },
        queuedMessages: [{ id: 'pnd-live', kind: 'queued', message: { text: 'finish after this turn' } }],
      },
    },
  }, async (fake, transport) => {
    const host = liveHost(fake, transport);
    try {
      const pending = await host.watch({ session: SESSION, pendingId: 'pnd-live' });
      assert.equal(pending.task.state, 'pending');
      assert.equal(pending.task.terminal, false);
      assert.equal(pending.task.turnId, null, 'pendingMessage never becomes turn identity');
      assert.equal(pending.task.pendingMessage.id, 'pnd-live');
      assert.equal(pending.task.pendingMessage.kind, 'queued');
      assert.equal(pending.task.pendingMessage.textLength, 22);
      assert.ok(Array.isArray(pending.task.pending), 'pending is always an approval/input array');
      assert.deepEqual(pending.task.pending.map(entry => entry.kind).sort(), ['approval', 'input']);
      assert.equal(pending.task.pending.find(entry => entry.kind === 'approval').confirmation, 'parameters');
      assert.equal(pending.task.pending.find(entry => entry.kind === 'input').inputId, 'question-1');

      const active = await host.watch({ session: SESSION, turnId: 'turn-live' });
      assert.equal(active.task.state, 'active');
      assert.equal(active.task.terminal, false);
      assert.deepEqual(active.task.turn, {
        id: 'turn-live', startedAt: '2026-11-28T10:00:00.000Z', parts: 1,
      });
      assert.ok(Array.isArray(active.task.pending));

      const unknown = await host.watch({ session: SESSION, turnId: 'turn-not-retained' });
      assert.equal(unknown.task.state, 'unknown');
      assert.equal(unknown.task.terminal, false);
      assert.ok(Array.isArray(unknown.task.pending));

      const chat = fake.chat(CHAT);
      delete chat.activeTurn;
      chat.queuedMessages = [];
      fake.session(SESSION).inputNeeded = [];
      const terminalCases = [
        { id: 'turn-complete', state: 'complete', responseParts: [], expected: 'complete' },
        { id: 'turn-failed', state: 'error', responseParts: [{ kind: 'error', error: { errorType: 'sendFailed', message: 'failed' } }], expected: 'failed' },
        { id: 'turn-cancelled', state: 'cancelled', responseParts: [], expected: 'cancelled' },
      ];
      for (const turn of terminalCases) {
        chat.turns = [turn];
        const result = await host.watch({ session: SESSION, turnId: turn.id });
        assert.equal(result.task.state, turn.expected);
        assert.equal(result.task.terminal, true);
        assert.ok(Array.isArray(result.task.pending));
        assert.equal(result.task.pendingMessage, undefined);
      }
    } finally {
      await host.dispose();
    }
  });
});

// ---------- turn events ----------


test('turn events: complete, failed and cancelled map to terminal events with explicit outcomes', () => {
  const base = { host: 'h', session: SESSION };

  const complete = mapTurnEvents({ host: 'h', entry: { ...base, seq: 10, channel: CHAT, session: SESSION, action: { type: 'chat/turnComplete', turnId: 't1', duration: 500 } } });
  assert.equal(complete.length, 1);
  assert.equal(complete[0].type, 'turn.ended');
  assert.equal(complete[0].terminalState, 'complete');
  assert.equal(complete[0].outcome, 'unknown');
  assert.equal(complete[0].eventId, 'h:10');
  assert.deepEqual(complete[0].result, { duration: 500 });
  assert.deepEqual(complete[0].source, { channel: CHAT, serverSeq: 10, action: 'chat/turnComplete' });

  const failed = mapTurnEvents({
    host: 'h',
    entry: { ...base, seq: 11, channel: CHAT, session: SESSION, action: { type: 'chat/error', turnId: 't2', duration: 40, part: { kind: 'error', error: { errorType: 'boom', errorCode: 'Internal', message: 'provider failed' } } } },
  });
  assert.equal(failed[0].terminalState, 'error', 'the host word is preserved');
  assert.equal(failed[0].outcome, 'failed');
  assert.deepEqual(failed[0].error, { source: 'error-part', errorType: 'boom', code: 'Internal', message: 'provider failed' });

  const interrupted = mapTurnEvents({
    host: 'h',
    entry: { ...base, seq: 12, channel: CHAT, session: SESSION, action: { type: 'chat/turnComplete', turnId: 't3', duration: 40 } },
  });
  assert.equal(interrupted[0].outcome, 'unknown', 'the action alone carries no interruption evidence');

  const cancelled = mapTurnEvents({ host: 'h', entry: { ...base, seq: 13, channel: CHAT, session: SESSION, action: { type: 'chat/turnCancelled', turnId: 't4', duration: 0 } } });
  assert.equal(cancelled[0].terminalState, 'cancelled');
  assert.equal(cancelled[0].outcome, 'cancelled');
});

test('turn events: attention reads the session/inputNeededSet `request` field, not `entry`', () => {
  const approval = mapTurnEvents({
    host: 'h',
    entry: {
      host: 'h',
      seq: 20,
      channel: SESSION,
      session: SESSION,
      action: {
        type: 'session/inputNeededSet',
        request: {
          id: 'in-1',
          chat: CHAT,
          kind: 'toolConfirmation',
          turnId: 'turn-1',
          toolCall: { toolCallId: 'tc-1', status: 'pending-confirmation' },
        },
      },
    },
  });
  assert.equal(approval.length, 1);
  assert.equal(approval[0].type, 'turn.attention-required');
  assert.equal(approval[0].chat, CHAT, 'the chat comes from request.chat');
  assert.deepEqual(approval[0].attention, {
    kind: 'approval',
    toolCallId: 'tc-1',
    turnId: 'turn-1',
    inputNeededId: 'in-1',
    confirmation: 'parameters',
  });

  // The pre-verification spelling. If the code regresses to reading `entry`,
  // this is what it would silently start depending on — and it must produce
  // nothing, because the host sends `request`.
  const staleShape = mapTurnEvents({
    host: 'h',
    entry: {
      host: 'h',
      seq: 21,
      channel: SESSION,
      session: SESSION,
      action: {
        type: 'session/inputNeededSet',
        entry: { id: 'in-2', chat: CHAT, kind: 'toolConfirmation', turnId: 'turn-2', toolCall: { toolCallId: 'tc-2', status: 'pending-confirmation' } },
      },
    },
  });
  assert.deepEqual(staleShape, [], 'the `entry` field is not the wire shape');

  const input = mapTurnEvents({
    host: 'h',
    entry: {
      host: 'h',
      seq: 22,
      channel: SESSION,
      session: SESSION,
      action: {
        type: 'session/inputNeededSet',
        request: { id: 'in-3', chat: CHAT, kind: 'chatInput', request: { id: 'req-9', message: 'which branch?' } },
      },
    },
  });
  assert.equal(input[0].attention.kind, 'input');
  assert.equal(input[0].attention.inputId, 'req-9');
  assert.equal(input[0].chat, CHAT);
});

test('turn events: attention distinguishes approval from input, and needs-input is not terminal', () => {
  const approval = mapTurnEvents({
    host: 'h',
    entry: {
      host: 'h',
      seq: 20,
      channel: SESSION,
      session: SESSION,
      action: {
        type: 'session/inputNeededSet',
        request: { id: 'in-1', chat: CHAT, kind: 'toolConfirmation', turnId: 'turn-1', toolCall: { toolCallId: 'tc-1', status: 'pending-confirmation' } },
      },
    },
  });
  assert.equal(approval.length, 1);
  assert.equal(approval[0].type, 'turn.attention-required');
  assert.equal(approval[0].chat, CHAT);
  assert.equal(approval[0].attention.kind, 'approval');
  assert.equal(approval[0].attention.toolCallId, 'tc-1');

  const input = mapTurnEvents({
    host: 'h',
    entry: {
      host: 'h',
      seq: 21,
      channel: CHAT,
      session: SESSION,
      action: { type: 'chat/inputRequested', turnId: 'turn-2', request: { id: 'req-9', message: 'which branch?' } },
    },
  });
  assert.equal(input[0].attention.kind, 'input');
  assert.equal(input[0].attention.inputId, 'req-9');

  const ready = mapTurnEvents({
    host: 'h',
    entry: { host: 'h', seq: 22, channel: CHAT, session: SESSION, action: { type: 'chat/toolCallReady', turnId: 'turn-3', toolCallId: 'tc-3', invocationMessage: 'write file' } },
  });
  assert.equal(ready[0].attention.kind, 'approval');

  const autoConfirmed = mapTurnEvents({
    host: 'h',
    entry: { host: 'h', seq: 23, channel: CHAT, session: SESSION, action: { type: 'chat/toolCallReady', turnId: 'turn-3', toolCallId: 'tc-4', invocationMessage: 'read file', confirmed: 'not-needed' } },
  });
  assert.equal(autoConfirmed.length, 0, 'an auto-confirmed call is not waiting for a person');
});

test('turn events: a chat action with no exact session mapping emits nothing', () => {
  const events = mapTurnEvents({
    host: 'h',
    entry: { host: 'h', seq: 30, channel: CHAT, session: null, action: { type: 'chat/turnComplete', turnId: 't', duration: 1 } },
  });
  assert.deepEqual(events, []);
});

test('dedupe: a replayed serverSeq is published once', () => {
  const dedupe = createDeduper(4);
  assert.equal(dedupe.check('h:1'), true);
  assert.equal(dedupe.check('h:1'), false);
  assert.equal(dedupe.check('h:2'), true);
  for (let i = 3; i < 10; i += 1) dedupe.check(`h:${i}`);
  assert.ok(dedupe.size <= 4, 'the set stays bounded');
});

// ---------- board ----------

async function bootBoard({ sessions = 3, config = {} } = {}) {
  const fake = new FakeHost({ sessions: [], chats: {} });
  const sessionUris = [];
  for (let i = 0; i < sessions; i += 1) {
    const session = `ahp-session:/board-${i}`;
    const chat = `ahp-chat:/board-${i}`;
    sessionUris.push({ session, chat });
    fake.addSession({ session, title: `board ${i}`, chats: [chat], defaultChat: chat, status: i === 0 ? 24 : 1 });
    fake.addChat(chat, { status: 33 });
  }
  const transport = await fake.listen('tcp');
  const registry = registryFor(fake, transport);
  configure({ registryRoots: [registry.entriesDir], maxWatchedSessions: 8, maxWatchedChats: 8 });
  const context = {
    app: null,
    config: { agents: { agents: { registryRoots: [registry.entriesDir], board: config } } },
  };
  initBoard(context);
  const { server, base } = await startApp();
  const host = hostFor(discover().descriptors[0]);
  return {
    fake,
    base,
    host,
    sessionUris,
    async close() {
      await shutdownBoard();
      await new Promise((resolve) => server.close(resolve));
      await fake.close();
      await disposeAll();
      fs.rmSync(registry.root, { recursive: true, force: true });
    },
  };
}

test('board: snapshot first, then a catalogue card, then a card update after a host action', async () => {
  const board = await bootBoard({ sessions: 1 });
  try {
    const { session, chat } = board.sessionUris[0];
    const sse = await openSse(board.base);
    const snapshot = await sse.wait('board.snapshot');
    assert.equal(snapshot.data.mutation.allowed, true);
    assert.ok(Array.isArray(snapshot.data.cards));
    assert.equal(snapshot.data.cards.length, 0, 'the first paint cannot wait for host I/O');

    const catalogue = await sse.wait('session.catalogue');
    assert.equal(catalogue.data.cards.length, 1);
    assert.equal(catalogue.data.cards[0].session, session);
    assert.equal(catalogue.data.cards[0].detail, 'catalogue');
    assert.equal(catalogue.data.cards[0].lastTool, null, 'an unwatched card observes no tool');

    await pinSession({ host: board.host.id, session });
    const updated = await sse.waitFor('session.updated', (event) => event.data.card.session === session);
    assert.equal(updated.data.card.chat, chat);
    assert.equal(updated.data.card.detail, 'session+chat');
    sse.close();
  } finally {
    await board.close();
  }
});

test('board: a denied destructive call followed by host-reported adaptation', async () => {
  const board = await bootBoard({ sessions: 1, config: { refreshIntervalMs: 20 } });
  try {
    const { session, chat } = board.sessionUris[0];
    board.fake.pendingToolCall({
      session,
      chat,
      turnId: 'turn-1',
      toolCall: { toolCallId: 'tc-rm', displayName: 'Terminal', confirmationTitle: 'Run in terminal', invocationMessage: 'rm -rf build' },
    });

    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');
    await postJson(board.base, '/agents/api/watch', { host: board.host.id, session });

    const pending = await sse.wait('toolCall.pending');
    assert.equal(pending.data.toolCallId, 'tc-rm');
    assert.equal(pending.data.invocationMessage, 'rm -rf build');
    assert.equal(pending.data.session, session);
    assert.equal(pending.data.chat, chat);

    const response = await postJson(board.base, '/agents/api/approve', {
      host: board.host.id,
      session,
      chat,
      toolCallId: 'tc-rm',
      decision: 'deny',
      reason: 'denied',
      reasonMessage: 'that is the release folder',
    });
    const payload = await response.json();
    assert.equal(payload.state, 'confirmed');
    assert.equal(payload.observed.status, 'cancelled');

    const settled = await sse.wait('toolCall.settled');
    assert.equal(settled.data.toolCallId, 'tc-rm');
    assert.deepEqual(settled.data.observed, { found: true, status: 'cancelled', reason: 'denied' });

    // The agent's next step is a host action, not a fixture claim: the board
    // shows exactly what the host emitted.
    const call = fake_startAdaptation(board.fake, { session, chat });
    const adapted = await sse.waitFor(
      'session.updated',
      (event) => event.data.card.lastTool && event.data.card.lastTool.toolCallId === 'tc-list',
    );
    assert.equal(adapted.data.card.lastTool.displayName, call.displayName);
    assert.equal(adapted.data.card.lastTool.invocationMessage, 'list build/ instead');
    assert.equal(adapted.data.card.lastTool.status, 'running');
    sse.close();
  } finally {
    await board.close();
  }
});

// The adaptation is the host starting a different tool call after a denial.
function fake_startAdaptation(fake, { session, chat }) {
  const call = {
    toolCallId: 'tc-list',
    toolName: 'listDirectory',
    displayName: 'List',
    invocationMessage: 'list build/ instead',
    status: 'running',
    confirmed: 'not-needed',
  };
  const target = fake.chat(chat);
  target.activeTurn = {
    id: 'turn-2',
    startedAt: '2026-11-28T10:05:00.000Z',
    responseParts: [{ kind: 'toolCall', toolCall: call }],
  };
  fake.session(session).status = 8;
  fake.emit(chat, { type: 'chat/toolCallStart', turnId: 'turn-2', toolCallId: 'tc-list', toolName: 'listDirectory', displayName: 'List' });
  return call;
}

test('board: multi-session and multi-chat isolation, with a bounded watch budget', async () => {
  const board = await bootBoard({ sessions: 3, config: { maxWatchedSessions: 2 } });
  try {
    const [first, second, third] = board.sessionUris;
    await pinSession({ host: board.host.id, session: first.session });
    await pinSession({ host: board.host.id, session: second.session });
    await assert.rejects(
      () => pinSession({ host: board.host.id, session: third.session }),
      /already watches 2\/2 sessions/,
    );

    const status = boardStatus();
    assert.equal(status.budgets.sessions, 2);
    assert.deepEqual(status.pins.map((pin) => pin.session).sort(), [first.session, second.session].sort());

    await unpinSession({ host: board.host.id, session: first.session });
    assert.ok(board.fake.state.unsubscribed.includes(first.session), 'releasing a pin unsubscribes the session');
    assert.equal(boardStatus().budgets.sessions, 1);
    await pinSession({ host: board.host.id, session: third.session });
    assert.equal(boardStatus().budgets.sessions, 2);
  } finally {
    await board.close();
  }
});

test('board: one read serves every tab, and the catalogue loop stops with the last client', async () => {
  const board = await bootBoard({ sessions: 1, config: { catalogueIntervalMs: 60, refreshIntervalMs: 20 } });
  try {
    const { session, chat } = board.sessionUris[0];
    await pinSession({ host: board.host.id, session });

    const a = await openSse(board.base);
    const b = await openSse(board.base);
    await a.wait('board.snapshot');
    await b.wait('board.snapshot');

    const before = board.fake.state.subscribeCalls.length;
    for (let i = 0; i < 40; i += 1) {
      board.fake.emit(chat, { type: 'chat/activityChanged', activity: `step ${i}` });
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    const reads = board.fake.state.subscribeCalls.length - before;
    assert.ok(reads < 20, `40 actions must not become 40 reads per tab (saw ${reads} for two tabs)`);

    const catalogueBefore = board.fake.state.listSessionsCalls || 0;
    assert.ok(catalogueBefore > 0, 'the catalogue is read while a client is attached');

    a.close();
    b.close();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const settled = board.fake.state.listSessionsCalls || 0;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(board.fake.state.listSessionsCalls || 0, settled, 'the catalogue loop stops with no clients');
    assert.equal(boardStatus().clients, 0);
  } finally {
    await board.close();
  }
});

test('board: a stalled client is dropped instead of buffering without bound', async () => {
  const board = await bootBoard({ sessions: 1 });
  try {
    const writes = [];
    let ended = false;
    const handlers = new Map();
    const res = {
      writeHead() {},
      flushHeaders() {},
      write(chunk) {
        writes.push(chunk);
        return false;
      },
      end() {
        ended = true;
      },
      on(name, handler) {
        handlers.set(name, handler);
      },
    };
    const client = attachSse({ socket: { remoteAddress: '127.0.0.1' }, protocol: 'http', headers: {} }, res);
    assert.ok(client, 'the client attached');

    for (let i = 0; i < 80; i += 1) broadcast('session.updated', { seq: i + 1, card: { session: 's' } });
    assert.equal(ended, true, 'the stall is bounded by disconnecting the client');
    assert.equal(boardStatus().clients, 0);

    for (let i = 0; i < 5; i += 1) broadcast('session.updated', { seq: 999 + i });
    assert.equal(ended, true);
  } finally {
    await board.close();
  }
});

test('board: turn.ended and turn.attention-required reach SSE with their identity fields', async () => {
  const board = await bootBoard({ sessions: 1, config: { refreshIntervalMs: 20 } });
  try {
    const { session, chat } = board.sessionUris[0];
    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');
    await pinSession({ host: board.host.id, session });

    // A BYOK interruption: the turn completes with the marker in a markdown
    // part. The watched chat's state upgrades the event, so SSE and the card
    // report the same two axes.
    board.fake.endTurnInterrupted({ session, chat, turnId: 'turn-9' });
    const seq = board.fake.emit(chat, { type: 'chat/turnComplete', turnId: 'turn-9', duration: 1200 });

    const ended = await sse.wait('turn.ended');
    assert.equal(ended.data.host, board.host.id);
    assert.equal(ended.data.session, session);
    assert.equal(ended.data.chat, chat);
    assert.equal(ended.data.turnId, 'turn-9');
    assert.equal(ended.data.terminalState, 'complete', 'the host word is preserved');
    assert.equal(ended.data.outcome, 'interrupted');
    assert.equal(ended.data.outcomeBasis, 'interruption-marker');
    assert.equal(ended.data.outcomeConfidence, 'low');
    assert.equal(ended.data.outcomeSource, 'chat-state');
    assert.equal(ended.data.source.serverSeq, seq);

    // A replay of the same envelope must not publish a second terminal.
    board.fake.replay();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(sse.seen().filter((name) => name === 'turn.ended').length, 0, 'no duplicate terminal event');

    board.fake.emit(session, {
      type: 'session/inputNeededSet',
      request: {
        id: 'in-2',
        chat,
        kind: 'toolConfirmation',
        turnId: 'turn-10',
        toolCall: { toolCallId: 'tc-2', status: 'pending-confirmation' },
      },
    });
    const attention = await sse.wait('turn.attention-required');
    assert.equal(attention.data.host, board.host.id);
    assert.equal(attention.data.session, session);
    assert.equal(attention.data.chat, chat);
    assert.equal(attention.data.attention.kind, 'approval');
    assert.equal(attention.data.attention.toolCallId, 'tc-2');
    sse.close();
  } finally {
    await board.close();
  }
});

test('board: a plain turnComplete stays outcome unknown on the card and in SSE', async () => {
  const board = await bootBoard({ sessions: 1, config: { refreshIntervalMs: 20 } });
  try {
    const { session, chat } = board.sessionUris[0];
    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');
    await pinSession({ host: board.host.id, session });

    board.fake.endTurnComplete({ session, chat, turnId: 'turn-plain', responseParts: [{ kind: 'markdown', content: 'looks done' }] });
    board.fake.emit(chat, { type: 'chat/turnComplete', turnId: 'turn-plain', duration: 900 });

    const ended = await sse.wait('turn.ended');
    assert.equal(ended.data.terminalState, 'complete');
    assert.equal(ended.data.outcome, 'unknown');

    const card = await sse.waitFor(
      'session.updated',
      (event) => event.data.card.lastTurn && event.data.card.lastTurn.id === 'turn-plain',
    );
    assert.equal(card.data.card.lastTurn.terminalState, 'complete');
    assert.equal(card.data.card.lastTurn.outcome, 'unknown', 'the card never shows green success for complete/unknown');
    assert.equal(card.data.card.lastTurn.error, undefined);
    sse.close();
  } finally {
    await board.close();
  }
});

test('board: an error turn surfaces failed with the error reference', async () => {
  const board = await bootBoard({ sessions: 1, config: { refreshIntervalMs: 20 } });
  try {
    const { session, chat } = board.sessionUris[0];
    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');
    await pinSession({ host: board.host.id, session });

    board.fake.endTurnFailed({
      session,
      chat,
      turnId: 'turn-err',
      error: { errorType: 'providerError', errorCode: 'Internal', message: 'provider failed' },
      resumable: true,
    });
    board.fake.emit(chat, {
      type: 'chat/error',
      turnId: 'turn-err',
      duration: 300,
      part: { kind: 'error', resumable: true, error: { errorType: 'providerError', errorCode: 'Internal', message: 'provider failed' } },
    });

    const ended = await sse.wait('turn.ended');
    assert.equal(ended.data.terminalState, 'error');
    assert.equal(ended.data.outcome, 'failed');
    assert.equal(ended.data.error.message, 'provider failed');

    const card = await sse.waitFor(
      'session.updated',
      (event) => event.data.card.lastTurn && event.data.card.lastTurn.id === 'turn-err',
    );
    assert.equal(card.data.card.lastTurn.terminalState, 'error');
    assert.equal(card.data.card.lastTurn.outcome, 'failed');
    assert.equal(card.data.card.lastTurn.error.resumable, true);
    sse.close();
  } finally {
    await board.close();
  }
});

test('board: mutation guards refuse cross-origin, non-JSON, GET and non-loopback callers', async () => {
  const board = await bootBoard({ sessions: 1 });
  try {
    const { session } = board.sessionUris[0];
    const body = JSON.stringify({ host: board.host.id, session });

    const crossSite = await fetch(`${board.base}/agents/api/watch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body,
    });
    assert.equal(crossSite.status, 403);

    const noJson = await fetch(`${board.base}/agents/api/watch`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: board.base },
      body,
    });
    assert.equal(noJson.status, 415);

    const getAttempt = await fetch(`${board.base}/agents/api/watch`);
    assert.equal(getAttempt.status, 405);

    const noOrigin = await fetch(`${board.base}/agents/api/watch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(noOrigin.status, 403);

    assert.equal(boardStatus().pins.length, 0, 'no refused request pinned anything');
  } finally {
    await board.close();
  }
});

test('board: same-machine LAN access allows board mutations', () => {
  const request = {
    method: 'POST',
    protocol: 'http',
    headers: { host: '192.168.0.100:3100', origin: 'http://192.168.0.100:3100', 'content-type': 'application/json' },
    socket: { localAddress: '192.168.0.100', remoteAddress: '192.168.0.100' },
  };
  assert.deepEqual(mutationFor(request), { allowed: true, reason: null });

  let passed = false;
  const res = {
    status() {
      assert.fail('a same-machine mutation must pass the guard');
    },
    json() {
      assert.fail('a same-machine mutation must not receive an error');
    },
  };
  mutationGuard(request, res, () => {
    passed = true;
  });
  assert.equal(passed, true);
});

test('board: a different LAN client is told the board is read-only', () => {
  const remote = { socket: { localAddress: '192.168.0.100', remoteAddress: '192.168.0.50' }, protocol: 'http', headers: { host: '192.168.0.100:3100' } };
  const decision = mutationFor(remote);
  assert.equal(decision.allowed, false);
  assert.match(decision.reason, /read-only/);

  let status = 0;
  let payload = null;
  const res = {
    status(code) {
      status = code;
      return res;
    },
    json(value) {
      payload = value;
      return res;
    },
  };
  mutationGuard(
    {
      method: 'POST',
      protocol: 'http',
      headers: { host: '192.168.0.100:3100', origin: 'http://192.168.0.100:3100', 'content-type': 'application/json' },
      socket: { localAddress: '192.168.0.100', remoteAddress: '192.168.0.50' },
    },
    res,
    () => assert.fail('a different LAN client must not pass the guard'),
  );
  assert.equal(status, 403);
  assert.match(payload.error, /read-only/);
});

test('board: GET observation stays available to a remote reader', () => {
  const snapshot = snapshotFor({ socket: { remoteAddress: '192.168.0.50' }, protocol: 'http', headers: {} });
  assert.equal(snapshot.mutation.allowed, false);
  assert.ok(Array.isArray(snapshot.cards));
});

// ---------- clean shutdown ----------

test('board: the chat budget is enforced, and a refused pin leaves nothing behind', async () => {
  const board = await bootBoard({ sessions: 3, config: { maxWatchedChats: 1 } });
  try {
    const [first, second] = board.sessionUris;
    await pinSession({ host: board.host.id, session: first.session });

    await assert.rejects(
      () => pinSession({ host: board.host.id, session: second.session }),
      /already watches 1\/1 chats/,
    );
    assert.equal(boardStatus().pins.length, 1, 'the refused session is not left pinned');
    assert.ok(
      !board.fake.state.subscribeCalls.includes(second.chat),
      'the refused chat was never subscribed',
    );
  } finally {
    await board.close();
  }
});

test('board: an auto-pinned input-needed session is released when the block clears', async () => {
  const board = await bootBoard({ sessions: 1, config: { catalogueIntervalMs: 60 } });
  try {
    const { session, chat } = board.sessionUris[0];
    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');

    // session 0 starts at status 24 (input-needed), so the catalogue pins it.
    const pinned = await waitForPin(board.host.id, session);
    assert.equal(pinned.reason, 'input-needed', 'the auto pass owns this pin');
    assert.equal(pinned.userOwned, false);

    board.fake.session(session).status = 8;
    board.fake.session(session).inputNeeded = [];
    board.fake.chat(chat).status = 1;

    const released = await sse.wait('session.released', 4000);
    assert.equal(released.data.session, session);
    assert.equal(released.data.reason, 'attention-cleared');
    assert.equal(boardStatus().pins.length, 0);
    sse.close();
  } finally {
    await board.close();
  }
});

test('board: a caller pin of the same session survives the block clearing', async () => {
  const board = await bootBoard({ sessions: 1, config: { catalogueIntervalMs: 60 } });
  try {
    const { session, chat } = board.sessionUris[0];
    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');

    await pinSession({ host: board.host.id, session });
    const pinned = boardStatus().pins.find((pin) => pin.session === session);
    assert.equal(pinned.reason, 'pinned');
    assert.equal(pinned.userOwned, true);

    board.fake.session(session).status = 8;
    board.fake.session(session).inputNeeded = [];
    board.fake.chat(chat).status = 1;
    await new Promise((resolve) => setTimeout(resolve, 400));

    const still = boardStatus().pins.find((pin) => pin.session === session);
    assert.ok(still, 'explicit user intent is not undone by the attention bookkeeping');
    assert.equal(still.reason, 'pinned');
    sse.close();
  } finally {
    await board.close();
  }
});

async function waitForPin(hostId, session, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pin = boardStatus().pins.find((entry) => entry.session === session && entry.host === hostId);
    if (pin) return pin;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${session} to be pinned`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('board: a refused mutation answers with an error status, not 200', async () => {
  const board = await bootBoard({ sessions: 1 });
  try {
    const { session, chat } = board.sessionUris[0];
    await pinSession({ host: board.host.id, session });

    const empty = await postJson(board.base, '/agents/api/send', {
      host: board.host.id,
      session,
      chat,
      text: '   ',
    });
    assert.equal(empty.status, 400, 'an empty instruction is a client error');
    assert.match((await empty.json()).error, /non-empty/);

    const badDecision = await postJson(board.base, '/agents/api/approve', {
      host: board.host.id,
      session,
      chat,
      decision: 'maybe',
    });
    assert.equal(badDecision.status, 400);
    assert.match((await badDecision.json()).error, /decision must be/);

    const ok = await postJson(board.base, '/agents/api/watch', { host: board.host.id, session });
    assert.equal(ok.status, 200, 'a working mutation still answers 200');
  } finally {
    await board.close();
  }
});

test('board: shutdown releases pins, connections and clients', async () => {
  const board = await bootBoard({ sessions: 2 });
  try {
    const [first] = board.sessionUris;
    await pinSession({ host: board.host.id, session: first.session });
    const sse = await openSse(board.base);
    await sse.wait('board.snapshot');
    const unsubscribed = board.fake.state.unsubscribed.length;

    await shutdownBoard();
    assert.equal(boardStatus().pins.length, 0);
    assert.equal(boardStatus().clients, 0);
    assert.ok(board.fake.state.unsubscribed.length > unsubscribed, 'shutdown unsubscribes the pinned channels');
    sse.close();
  } finally {
    await board.close();
  }
});
