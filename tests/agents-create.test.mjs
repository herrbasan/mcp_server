// Creation — agents.create: exactly one new empty session plus its default chat
// on an already-running editor-owned host.
//
// Everything runs against the fake AHP host: no editor, no live creation, no
// chat backend. The verified 1.148 contract is what the fake host implements —
// the client chooses `ahp-session:/<uuid>`, success is `null`, and the session
// is observed by subscribing to that URI.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Host, fileUriOf, assertWorkspacePath, PERMISSION_NOTE } from '../src/agents/agents/host.js';
import { identityOf } from '../src/agents/agents/registry.js';
import { configure, disposeAll, discover, hostFor } from '../src/agents/agents/hosts.js';
import * as agent from '../src/agents/agents/index.js';
import { FakeHost } from './fixtures/ahp-fake-host.mjs';

const WORKSPACE = 'D:\\DEV\\mcp_server';
const WORKSPACE_URI = 'file:///d%3A/DEV/mcp_server';

// ---------- helpers ----------

function descriptorFor(transport, overrides = {}) {
  return {
    id: 'code-create',
    product: 'Code',
    type: 'editor',
    pid: process.pid,
    instanceId: 'create-instance',
    protocolVersion: '1.2.0',
    transport,
    entryFile: null,
    alive: true,
    ...overrides,
  };
}

// A Host needs the fake's connection token, which is only known once the host
// is listening — the transport is the join key.
const tokenByTransport = new WeakMap();

function liveHost(transport, config = {}) {
  return new Host({
    descriptor: descriptorFor(transport),
    config: {
      connectTimeoutMs: 1500,
      requestTimeoutMs: 1500,
      createTimeoutMs: 3000,
      createReadyTimeoutMs: 200,
      createReadyPollMs: 20,
      approveVerifyDelayMs: 20,
      ...config,
    },
    tokenResolver: () => tokenByTransport.get(transport),
  });
}

async function withFakeHost(setup, run) {
  const fake = new FakeHost(setup);
  const transport = await fake.listen('tcp');
  tokenByTransport.set(transport, fake.token);
  try {
    await run(fake, transport);
  } finally {
    await fake.close();
  }
}

function settle(ms = 40) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const createFrames = (fake) => fake.state.methods.filter((method) => method === 'createSession').length;
const resolveFrames = (fake) => fake.state.methods.filter((method) => method === 'resolveSessionConfig').length;

function registryFor(fake, transport) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahp-create-'));
  const entriesDir = path.join(root, 'Code', 'agent-host', 'local-endpoint', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const raw = {
    schemaVersion: 2,
    type: 'editor',
    pid: process.pid,
    instanceId: `create-${Math.random().toString(16).slice(2)}`,
    protocolVersion: '1.2.0',
    endpoint: { type: 'tcp', host: transport.host, port: transport.port },
    connectionToken: fake.token,
  };
  fs.writeFileSync(path.join(entriesDir, `${identityOf(raw)}.json`), JSON.stringify(raw));
  return { root, entriesDir };
}

// ---------- path conversion ----------

test('path: a Windows workspace becomes the host\'s own canonical file URI', () => {
  assert.equal(fileUriOf('D:\\DEV\\mcp_server', 'windows'), WORKSPACE_URI);
  assert.equal(fileUriOf('D:\\DEV\\a b\\projekt', 'windows'), 'file:///d%3A/DEV/a%20b/projekt');
  assert.equal(fileUriOf('\\\\server\\share\\dir', 'windows'), 'file://server/share/dir');
  assert.equal(fileUriOf('/home/user/work', 'posix'), 'file:///home/user/work');
  assert.equal(assertWorkspacePath('D:\\DEV\\mcp_server'), 'D:\\DEV\\mcp_server');
});

test('path: relative, ambiguous or unknown-grammar workspaces are refused', () => {
  assert.throws(() => fileUriOf('DEV\\mcp_server', 'windows'), /must be an absolute path/);
  assert.throws(() => fileUriOf('/home/user/work', 'windows'), /absolute Windows path/);
  assert.throws(() => fileUriOf('D:\\DEV\\..\\other', 'windows'), /must not contain/);
  assert.throws(() => fileUriOf('D:\\DEV\\mcp_server\\', 'windows'), /must not end with a separator/);
  assert.throws(() => fileUriOf('D:\\\\DEV', 'windows'), /empty path segments/);
  assert.throws(() => fileUriOf('', 'windows'), /non-empty absolute path/);
  assert.throws(() => fileUriOf(' D:\\DEV', 'windows'), /whitespace/);
  assert.throws(() => fileUriOf('D:\\DEV', null), /pathStyle/);
  assert.throws(() => assertWorkspacePath(['D:\\DEV']), /absolute path/);
});

// ---------- the happy path, and the handles it returns ----------

test('create: one frame, confirmed from the requested URI, chat observed empty', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });

    assert.equal(created.state, 'confirmed');
    assert.equal(created.evidence, 'snapshot');
    assert.equal(created.ready, true);
    assert.equal(created.lifecycle, 'ready');
    assert.equal(created.empty, true);
    assert.equal(created.host, 'code-create');
    assert.equal(created.provider, 'copilotcli');
    assert.equal(created.workspace, WORKSPACE);
    // paths are the host's own decode of its URI — a Windows drive comes back
    // lowercase from file:///d%3A, exactly as agents.sessions reports it.
    assert.deepEqual(created.paths, ['d:\\DEV\\mcp_server']);
    assert.equal(created.paths[0].toLowerCase(), WORKSPACE.toLowerCase());
    assert.match(created.session, /^ahp-session:\//);
    assert.match(created.chat, /^ahp-chat:\//);
    assert.equal(created.requestedSession, created.session);
    assert.match(created.cursor, /^v3:/);
    assert.equal(created.permissionNote, PERMISSION_NOTE);
    assert.equal(created.workspaceTrust, 'not-observed');
    assert.equal(created.error, undefined);

    assert.equal(createFrames(fake), 1);
    const params = fake.state.createParams[0];
    assert.equal(params.channel, created.session);
    assert.deepEqual(params.workingDirectories, [WORKSPACE_URI]);
    assert.equal(params.provider, 'copilotcli');
    assert.ok(params.progressToken, 'every request carries its own progress token');
    assert.equal('chat' in params, false, 'no chat creation is requested — the host makes the default chat');
    assert.deepEqual(fake.state.sessionAddedNotifications, [created.session]);

    await host.dispose();
  });
});

test('create: the returned handles work immediately with watch, send and the catalogue', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });

    const empty = await host.watch({ session: created.session, chat: created.chat, since: created.cursor });
    assert.equal(empty.session.session, created.session);
    assert.equal(empty.chat.chat, created.chat);
    assert.deepEqual(empty.events, []);
    assert.equal(empty.truncated, false);

    const sent = await host.send({ session: created.session, chat: created.chat, text: 'do the thing' });
    assert.equal(sent.state, 'pending');
    assert.equal(sent.chat, created.chat);
    assert.equal(sent.session, created.session);

    // The host consumes the pending message and starts the turn, exactly as the
    // protocol reports it: a removal plus a turnStarted carrying the handle.
    const queue = fake.chat(created.chat);
    queue.queuedMessages = [];
    fake.emit(created.chat, { type: 'chat/pendingMessageRemoved', kind: 'queued', id: sent.handle });
    queue.activeTurn = { id: 'turn-created', startedAt: '2026-12-01T10:00:00.000Z', responseParts: [] };
    fake.emit(created.chat, {
      type: 'chat/turnStarted',
      turnId: 'turn-created',
      startedAt: '2026-12-01T10:00:00.000Z',
      message: { text: 'do the thing', origin: { kind: 'user' } },
      queuedMessageId: sent.handle,
    });
    await settle();

    const progress = await host.watch({ session: created.session, chat: created.chat, since: sent.cursor });
    assert.equal(progress.session.session, created.session);
    assert.equal(progress.task.state, 'active');
    const started = progress.events.find((event) => event.action && event.action.type === 'chat/turnStarted');
    assert.ok(started, 'the turn started on the created chat is in the scoped drain');
    assert.equal(started.action.queuedMessageId, sent.handle);
    assert.equal(started.channel, created.chat);

    const catalogue = await host.listSessions();
    const listed = catalogue.find((session) => session.resource === created.session);
    assert.ok(listed, 'a created session is an ordinary catalogue entry');
    assert.equal(listed.provider, 'copilotcli');
    assert.equal(listed.defaultChat, created.chat);
    assert.deepEqual(listed.workingDirectories, [WORKSPACE_URI]);

    // A cancel on the created chat is accepted by the ordinary path too.
    queue.activeTurn = { id: 'turn-created', startedAt: '2026-12-01T10:00:00.000Z', responseParts: [] };
    const cancelled = await host.cancel({ session: created.session, chat: created.chat, turnId: 'turn-created' });
    assert.equal(cancelled.state, 'confirmed');

    // And a parked tool call on the created chat is decidable through the
    // ordinary approval path — creation needed no special case anywhere.
    fake.pendingToolCall({ session: created.session, chat: created.chat, turnId: 'turn-approve' });
    const approved = await host.approve({
      session: created.session,
      chat: created.chat,
      toolCallId: 'tc-1',
      decision: 'approve',
    });
    assert.equal(approved.state, 'confirmed');

    await host.dispose();
  });
});

test('create: two calls ask for two different session URIs (no reuse, no dedupe)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    const first = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    const second = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });

    assert.notEqual(first.session, second.session);
    assert.notEqual(first.requestId, second.requestId);
    assert.equal(createFrames(fake), 2);
    assert.equal(fake.state.sessions.size, 2);
    await host.dispose();
  });
});

// ---------- configuration: host-resolved defaults and validated preferences ----------

test('create: no preference means no config key, and nothing is claimed as applied', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });

    assert.equal('config' in fake.state.createParams[0], false);
    assert.equal(created.configuration, undefined);
    assert.equal(created.requestedPreferences, undefined);
    assert.equal(resolveFrames(fake), 1, 'the schema is still resolved once, to learn what the host offers');
    await host.dispose();
  });
});

test('create: host-resolved defaults are sent through and reported when echoed', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configValues = { model: 'gpt-model', mode: 'interactive' };
    const host = liveHost(transport);
    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });

    assert.deepEqual(fake.state.createParams[0].config, { model: 'gpt-model', mode: 'interactive' });
    assert.equal(created.state, 'confirmed');
    assert.deepEqual(created.configuration, { model: 'gpt-model', mode: 'interactive' });
    await host.dispose();
  });
});

test('create: a model preference is validated against the advertised enum', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { model: { type: 'string', enum: ['alpha', 'beta'] } };
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'beta' });
    assert.equal(created.state, 'confirmed');
    assert.deepEqual(fake.state.createParams[0].config, { model: 'beta' });
    assert.equal(created.configuration.model, 'beta');
    assert.deepEqual(created.model, { requested: 'beta', property: 'model', reported: 'beta', verified: true });

    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'gamma' }),
      /not offered by this host/,
    );
    assert.equal(createFrames(fake), 1, 'a refused preference never reaches the host');
    await host.dispose();
  });
});

test('create: a model preference the schema does not advertise is refused, not dropped', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'anything' }),
      /advertises no model property/,
    );
    assert.equal(createFrames(fake), 0);
    await host.dispose();
  });
});

test('create: the live readOnly vscode.modelConfiguration schema refuses model before any session (#105)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    // Exact shape observed live from VS Code 1.148 / AHP 1.2.0 resolveSessionConfig.
    fake.state.configSchema = {
      isolation: { type: 'string', title: 'Isolation', enum: ['folder', 'worktree'], default: 'worktree', readOnly: false, sessionMutable: false },
      autoApprove: { type: 'string', title: 'Approvals', enum: ['default', 'assisted', 'autoApprove'], default: 'default', sessionMutable: true },
      mode: { type: 'string', title: 'Agent Mode', enum: ['interactive', 'plan', 'autopilot'], default: 'interactive', sessionMutable: true },
      'vscode.modelConfiguration': { type: 'object', title: 'Runtime Model Configuration', readOnly: true },
    };
    fake.state.configValues = { mode: 'interactive', autoApprove: 'default', isolation: 'worktree' };
    const host = liveHost(transport);

    const before = resolveFrames(fake);
    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'deepseek-flash-chat' }),
      (error) =>
        /vscode\.modelConfiguration/.test(error.message) &&
        /Runtime Model Configuration/.test(error.message) &&
        /readOnly true/.test(error.message) &&
        /per-chat runtime model report/.test(error.message) &&
        /agents\.send/.test(error.message) &&
        /No session was created on the default model/.test(error.message),
    );
    assert.equal(resolveFrames(fake), before + 1, 'the live schema is resolved and inspected');
    assert.equal(createFrames(fake), 0, 'no createSession frame is sent after the refusal');

    // The same schema still creates fine when no model is requested.
    const plain = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', mode: 'interactive' });
    assert.equal(plain.state, 'confirmed');
    assert.equal(createFrames(fake), 1);
    assert.equal('model' in fake.state.createParams[0].config, false);
    await host.dispose();
  });
});

test('create: a readOnly model property is never written, and a writable one must verify (#105)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { model: { type: 'string', readOnly: true } };
    const host = liveHost(transport);
    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'alpha' }),
      /model property is readOnly/,
    );
    assert.equal(createFrames(fake), 0);
    await host.dispose();
  });
});

test('create: a mode preference is validated against the offered enum', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { mode: { type: 'string', enum: ['interactive', 'plan', 'autopilot'] } };
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', mode: 'plan' });
    assert.equal(created.state, 'confirmed');
    assert.deepEqual(fake.state.createParams[0].config, { mode: 'plan' });
    assert.equal(created.configuration.mode, 'plan');

    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', mode: 'yolo' }),
      /mode "yolo" is not offered/,
    );
    assert.equal(createFrames(fake), 1);
    await host.dispose();
  });
});

test('create: approval maps onto the "approval" enum when the host offers it', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { approval: { type: 'string', enum: ['manual', 'assisted', 'allowAll'] } };
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', approval: 'allowAll' });
    assert.equal(created.state, 'confirmed');
    assert.deepEqual(fake.state.createParams[0].config, { approval: 'allowAll' });
    assert.equal(created.configuration.approvalKey, 'approval');
    assert.equal(created.configuration.approvalValue, 'allowAll');
    await host.dispose();
  });
});

test('create: approval maps onto "approvalMode" and "autoApprove" without hardcoding one key', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { approvalMode: { type: 'string', enum: ['manual', 'assisted', 'allow-all'] } };
    const host = liveHost(transport);

    const viaMode = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', approval: 'allowAll' });
    assert.deepEqual(fake.state.createParams[0].config, { approvalMode: 'allow-all' });
    assert.equal(viaMode.configuration.approvalKey, 'approvalMode');

    fake.state.configSchema = { autoApprove: { type: 'string', enum: ['default', 'assisted', 'autoApprove', 'autopilot'] } };
    const viaAuto = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', approval: 'manual' });
    assert.deepEqual(fake.state.createParams[1].config, { autoApprove: 'default' });
    assert.equal(viaAuto.configuration.approvalKey, 'autoApprove');
    assert.equal(viaAuto.configuration.approvalValue, 'default');
    await host.dispose();
  });
});

test('create: worktree false maps onto the live isolation enum and is verified (#107)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    // Live VS Code 1.148 shape: isolation is the worktree switch, default worktree.
    fake.state.configSchema = {
      isolation: { type: 'string', title: 'Isolation', enum: ['folder', 'worktree'], default: 'worktree', readOnly: false, sessionMutable: false },
      mode: { type: 'string', title: 'Agent Mode', enum: ['interactive', 'plan', 'autopilot'], default: 'interactive', sessionMutable: true },
    };
    fake.state.configValues = { mode: 'interactive', isolation: 'worktree' };
    const host = liveHost(transport);

    const noWorktree = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', worktree: false });
    assert.equal(noWorktree.state, 'confirmed');
    assert.equal(fake.state.createParams[0].config.isolation, 'folder');
    assert.deepEqual(noWorktree.worktree, { requested: false, property: 'isolation', value: 'folder', reported: 'folder', verified: true });

    const withWorktree = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', worktree: true });
    assert.equal(withWorktree.state, 'confirmed');
    assert.equal(fake.state.createParams[1].config.isolation, 'worktree');
    assert.equal(withWorktree.worktree.verified, true);
    await host.dispose();
  });
});

test('create: worktree false maps onto a boolean worktree property (#107)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { worktree: { type: 'boolean', title: 'Use worktree' } };
    fake.state.configValues = { worktree: true };
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', worktree: false });
    assert.equal(created.state, 'confirmed');
    assert.equal(fake.state.createParams[0].config.worktree, false);
    assert.deepEqual(created.worktree, { requested: false, property: 'worktree', value: false, reported: false, verified: true });
    await host.dispose();
  });
});

test('create: worktree preference is refused before any frame when the host exposes no such key (#107)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = {
      autoApprove: { type: 'string', title: 'Approvals', enum: ['default', 'assisted', 'autoApprove'], default: 'default' },
      mode: { type: 'string', title: 'Agent Mode', enum: ['interactive', 'plan', 'autopilot'], default: 'interactive' },
    };
    fake.state.configValues = { mode: 'interactive', autoApprove: 'default' };
    const host = liveHost(transport);

    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', worktree: false }),
      (error) =>
        /offers no worktree preference/.test(error.message) &&
        /properties: autoApprove, mode/.test(error.message) &&
        /instruct the agent in its first message/.test(error.message),
    );
    assert.equal(createFrames(fake), 0, 'no createSession frame is sent after the refusal');
    await host.dispose();
  });
});

test('create: an ignored worktree request is reported unconfirmed, never confirmed (#107)', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = {
      isolation: { type: 'string', title: 'Isolation', enum: ['folder', 'worktree'], default: 'worktree', readOnly: false },
    };
    fake.state.configValues = { isolation: 'worktree' };
    fake.state.echoCreateConfig = false;
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', worktree: false });
    assert.equal(created.state, 'unconfirmed');
    assert.equal(created.worktree.requested, false);
    assert.equal(created.worktree.reported, 'worktree');
    assert.equal(created.worktree.verified, false);
    assert.match(created.note, /isolation is NOT verified/);
    await host.dispose();
  });
});

test('create: an approval preference no offered key accepts is refused before any frame', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { autoApprove: { type: 'string', enum: ['default'] } };
    const host = liveHost(transport);
    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', approval: 'assisted' }),
      /offers no approval preference accepting/,
    );
    assert.equal(createFrames(fake), 0);
    await host.dispose();
  });
});

test('create: a refused schema read only blocks creation when a preference is requested', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.resolveError = { code: -32601, message: 'method not found' };
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'confirmed');
    assert.match(created.note, /resolved defaults could not be read/);
    assert.equal('config' in fake.state.createParams[0], false);

    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'x' }),
      /cannot resolve the host's configuration schema/,
    );
    assert.equal(createFrames(fake), 1);
    await host.dispose();
  });
});

test('create: a requested model the host does not echo back stays unconfirmed, never claimed', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { model: { type: 'string', enum: ['alpha'] } };
    fake.state.echoCreateConfig = false;
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'alpha' });
    assert.equal(created.state, 'unconfirmed', 'a model that is not observed is never confirmed');
    assert.deepEqual(fake.state.createParams[0].config, { model: 'alpha' });
    assert.equal(created.configuration, undefined);
    assert.deepEqual(created.model, { requested: 'alpha', property: 'model', reported: null, verified: false });
    assert.match(created.note, /requested model is not reported in SessionState\.config\.values/);
    assert.match(created.note, /the model is NOT verified/);
    await host.dispose();
  });
});

// ---------- honesty about what this client cannot do ----------

test('create: the permission and trust limitations are reported, not glossed over', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { autoApprove: { type: 'string', enum: ['default', 'assisted', 'autoApprove'] } };
    const host = liveHost(transport);
    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', approval: 'assisted' });

    assert.match(created.permissionNote, /editor client/);
    assert.match(created.permissionNote, /cannot inherit/);
    assert.equal(created.workspaceTrust, 'not-observed');
    await host.dispose();
  });
});

// ---------- ambiguity: exactly one frame, never a retry ----------

test('create: a timeout reports unconfirmed after exactly one frame', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createMode = 'silent';
    const host = liveHost(transport, { createTimeoutMs: 150 });

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'unconfirmed');
    assert.equal(created.error.code, 'TIMEOUT');
    assert.equal(created.ready, false);
    assert.equal(createFrames(fake), 1, 'a timeout is never retried');
    assert.match(created.note, /A real session may exist|does not answer conclusively/);
    assert.match(created.note, /second session/);
    assert.equal(created.session, undefined, 'the requested URI is not an observed handle');
    assert.match(created.requestedSession, /^ahp-session:\//);
    await host.dispose();
  });
});

test('create: a dropped connection is never resent', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createMode = 'drop';
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'unconfirmed');
    assert.equal(createFrames(fake), 1);
    assert.ok(created.error);
    await host.dispose();
  });
});

test('create: an error answer is rejected and adopts nothing', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createMode = 'error';
    fake.state.createError = { code: -32000, message: 'workspace is not trusted for creation' };
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'rejected');
    assert.equal(created.error.code, -32000);
    assert.match(created.error.message, /not trusted/);
    assert.equal(created.session, undefined);
    assert.equal(created.evidence, 'none');
    assert.equal(createFrames(fake), 1);
    await host.dispose();
  });
});

test('create: a lifecycle failure is rejected with the observed metadata', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createLifecycle = 'failed';
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'rejected');
    assert.equal(created.lifecycle, 'failed');
    assert.equal(created.session, created.requestedSession);
    assert.equal(created.ready, false);
    assert.equal(created.empty, undefined);
    assert.match(created.note, /observed failure, not a success/);
    await host.dispose();
  });
});

// ---------- identity: the requested URI is not the observed handle ----------

test('create: a snapshot naming another provider is unconfirmed, never confirmed', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createProviderOverride = 'claude';
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'unconfirmed');
    assert.equal(created.evidence, 'partial');
    assert.match(created.note, /runs provider "claude"/);
    assert.equal(created.ready, false);
    await host.dispose();
  });
});

test('create: a session in a different working directory is unconfirmed', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createPathOverride = 'file:///d%3A/DEV/somewhere_else';
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'unconfirmed');
    assert.match(created.note, /do not include/);
    assert.deepEqual(created.paths, ['d:\\DEV\\somewhere_else']);
    await host.dispose();
  });
});

test('create: an extra working directory alongside the requested one keeps the session confirmed', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createExtraWorkingDirectory = 'file:///d%3A/DEV/other';
    const host = liveHost(transport);
    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });

    assert.equal(created.state, 'confirmed');
    assert.deepEqual(created.paths, ['d:\\DEV\\mcp_server', 'd:\\DEV\\other']);
    await host.dispose();
  });
});

test('create: a chat that already holds a turn is not a new empty session', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createChatNonEmpty = true;
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'unconfirmed');
    assert.equal(created.empty, false);
    assert.match(created.note, /not a new empty session/);
    await host.dispose();
  });
});

test('create: a chat whose history sits behind a turns cursor is not empty either', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createChatHistoryCursor = true;
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'unconfirmed');
    assert.equal(created.empty, false);
    await host.dispose();
  });
});

test('create: a model the host resolves differently is reported as a mismatch and not confirmed', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.configSchema = { model: { type: 'string', enum: ['alpha', 'beta'] } };
    fake.state.echoCreateConfig = false;
    fake.state.configValues = { model: 'beta' }; // the host falls back
    const host = liveHost(transport);

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli', model: 'alpha' });
    assert.equal(created.state, 'unconfirmed', 'a different model is never reported as the requested one');
    assert.deepEqual(fake.state.createParams[0].config, { model: 'alpha' });
    assert.equal(created.configuration.model, 'beta');
    assert.deepEqual(created.model, { requested: 'alpha', property: 'model', reported: 'beta', verified: false });
    assert.match(created.note, /requested model "alpha" but the host reports model "beta"/);
    assert.match(created.note, /the model is NOT verified/);
    assert.equal(createFrames(fake), 1, 'only the one createSession was sent');
    await host.dispose();
  });
});

// ---------- readiness is observed ----------

test('create: a creating session turns ready within the budget', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createLifecycle = 'creating';
    fake.state.createReadyAfter = 1;
    const host = liveHost(transport, { createReadyTimeoutMs: 3000, createReadyPollMs: 10 });

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'confirmed');
    assert.equal(created.lifecycle, 'ready');
    assert.equal(created.ready, true);
    await host.dispose();
  });
});

test('create: a provisional session accepts the first send that materializes it', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.createLifecycle = 'creating';
    fake.state.createReadyAfter = 0; // no autonomous ready transition
    fake.state.materializeOnFirstSend = true;
    const host = liveHost(transport, { createReadyTimeoutMs: 100, createReadyPollMs: 10 });

    const created = await host.create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.state, 'confirmed');
    assert.equal(created.lifecycle, 'creating');
    assert.equal(created.ready, false);
    assert.equal(created.provisional, true);
    assert.equal(created.empty, true);
    assert.match(created.note, /first queued send materializes it/);
    assert.equal(fake.state.createParams[0].activeClient, undefined, 'no active client is required');

    const sent = await host.send({
      session: created.session,
      chat: created.chat,
      text: 'materialize the deferred session',
    });
    assert.equal(sent.state, 'started');
    assert.equal(sent.turnId, 'turn-materialized');
    assert.equal(fake.session(created.session).lifecycle, 'ready');
    assert.deepEqual(fake.state.createParams[0].activeClient, undefined);
    await host.dispose();
  });
});

// ---------- refusals before anything is sent ----------

test('create: an unadvertised provider is refused before resolve or create', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'claude' }),
      /does not offer provider "claude".*advertised: copilotcli/,
    );
    assert.equal(createFrames(fake), 0);
    assert.equal(resolveFrames(fake), 0);
    await host.dispose();
  });
});

test('create: a host advertising no providers cannot be created in', async () => {
  await withFakeHost({}, async (fake, transport) => {
    fake.state.providers = [];
    const host = liveHost(transport);
    await assert.rejects(
      () => host.create({ workspace: WORKSPACE, provider: 'copilotcli' }),
      /advertises no agent providers/,
    );
    assert.equal(createFrames(fake), 0);
    await host.dispose();
  });
});

test('create: workspace shape and provider shape are refused before connecting', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    await assert.rejects(() => host.create({ workspace: 'DEV\\relative', provider: 'copilotcli' }), /absolute/);
    await assert.rejects(() => host.create({ workspace: ['D:\\a', 'D:\\b'], provider: 'copilotcli' }), /absolute/);
    await assert.rejects(() => host.create({ workspace: WORKSPACE, provider: '' }), /provider must be/);
    await assert.rejects(() => host.create({ workspace: WORKSPACE, provider: 'copilotcli', approval: 'always' }), /approval must be/);
    assert.equal(fake.state.methods.length, 0, 'no frame of any kind was sent');
    await host.dispose();
  });
});

test('create: the watch budget is checked before creation, for sessions and chats', async () => {
  await withFakeHost(
    {
      sessions: [
        {
          session: 'ahp-session:/66666666-6666-6666-6666-666666666666',
          chats: ['ahp-chat:/77777777-7777-7777-7777-777777777777'],
          defaultChat: 'ahp-chat:/77777777-7777-7777-7777-777777777777',
        },
      ],
    },
    async (fake, transport) => {
      const sessionHost = liveHost(transport, { maxWatchedSessions: 1 });
      await sessionHost.watch({ session: 'ahp-session:/66666666-6666-6666-6666-666666666666' });
      await assert.rejects(
        () => sessionHost.create({ workspace: WORKSPACE, provider: 'copilotcli' }),
        /cannot create a session: 1 sessions are already subscribed/,
      );
      assert.equal(createFrames(fake), 0);
      await sessionHost.dispose();

      const chatHost = liveHost(transport, { maxWatchedChats: 1 });
      await chatHost.readChannel('ahp-chat:/77777777-7777-7777-7777-777777777777');
      await assert.rejects(
        () => chatHost.create({ workspace: WORKSPACE, provider: 'copilotcli' }),
        /cannot create a session: 1 chats are already subscribed/,
      );
      assert.equal(createFrames(fake), 0);
      await chatHost.dispose();
    },
  );
});

// ---------- structural gates ----------

test('gate: createSession is its own member, and the observation gate still refuses it', async () => {
  await withFakeHost({}, async (fake, transport) => {
    const host = liveHost(transport);
    await host.health();

    for (const method of ['createSession', 'createChat', 'disposeSession', 'resourceWrite', 'createTerminal', 'runAutomation']) {
      await assert.rejects(() => host.request(method, { channel: 'ahp-session:/x' }), /only issues observation requests/);
      assert.ok(!fake.state.methods.includes(method));
    }

    // resolveSessionConfig is a read and is allowed through the observation gate.
    const resolved = await host.request('resolveSessionConfig', {
      channel: 'ahp-root://',
      provider: 'copilotcli',
      workingDirectory: WORKSPACE_URI,
    });
    assert.deepEqual(resolved.values, {});
    assert.deepEqual(fake.state.resolveCalls[0], {
      channel: 'ahp-root://',
      provider: 'copilotcli',
      workingDirectory: WORKSPACE_URI,
    });
    await host.dispose();
  });
});

test('gate: a malformed createSession request is refused before any frame exists', async () => {
  const { assertCreateParams } = await import('../src/agents/agents/rpc.js');
  const valid = {
    channel: 'ahp-session:/11111111-1111-1111-1111-111111111111',
    provider: 'copilotcli',
    workingDirectories: [WORKSPACE_URI],
    progressToken: 'token-1',
  };
  assertCreateParams(valid);

  assert.throws(() => assertCreateParams({ ...valid, channel: 'ahp-chat:/x' }), /ahp-session:/);
  assert.throws(() => assertCreateParams({ ...valid, provider: '' }), /requires a provider/);
  assert.throws(() => assertCreateParams({ ...valid, workingDirectories: [] }), /exactly one working directory/);
  assert.throws(() => assertCreateParams({ ...valid, workingDirectories: ['D:\\DEV'] }), /file: URIs/);
  assert.throws(() => assertCreateParams({ ...valid, config: [] }), /config must be a plain object/);
  assert.throws(() => assertCreateParams({ ...valid, progressToken: '' }), /progressToken/);
  assert.throws(() => assertCreateParams({ ...valid, title: 'named' }), /unexpected parameter "title"/);
  assertCreateParams({ ...valid, config: { model: 'alpha' } });
});

// ---------- tool handler ----------

test('handler: unknown keys and a missing provider are refused before discovery', async () => {
  const unknown = await agent.agents_create({ workspace: WORKSPACE, provider: 'copilotcli', permission: 'allowAll' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown argument "permission"/);

  const noProvider = await agent.agents_create({ workspace: WORKSPACE });
  assert.equal(noProvider.isError, true);
  assert.match(noProvider.content[0].text, /provider must name one/);
});

test('handler: a relative workspace is refused by the live host without a createSession frame', async () => {
  const fake = new FakeHost({});
  const transport = await fake.listen('tcp');
  const registry = registryFor(fake, transport);
  configure({ registryRoots: [registry.entriesDir], createTimeoutMs: 3000 });
  try {
    const relative = await agent.agents_create({ workspace: 'DEV\\project', provider: 'copilotcli' });
    assert.equal(relative.isError, true);
    assert.match(relative.content[0].text, /absolute/);
    assert.equal(fake.state.createCalls, 0);
  } finally {
    await disposeAll();
    configure({});
    await fake.close();
  }
});

test('handler: create, then catalogue, send and watch through the tool surface', async () => {
  const fake = new FakeHost({});
  const transport = await fake.listen('tcp');
  const registry = registryFor(fake, transport);
  configure({ registryRoots: [registry.entriesDir], createTimeoutMs: 3000, createReadyTimeoutMs: 200, createReadyPollMs: 20 });
  try {
    assert.equal(discover().descriptors.length, 1);
    const host = hostFor(discover().descriptors[0]);

    const created = await agent.agents_create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(created.isError, false);
    const createdPayload = JSON.parse(created.content[0].text);
    assert.equal(createdPayload.state, 'confirmed');
    assert.match(created.ui.url, /^\/agents\?host=/);

    const sessions = await agent.agents_sessions({ includeIdle: true });
    const catalogue = JSON.parse(sessions.content[0].text);
    assert.ok(catalogue.sessions.some((entry) => entry.session === createdPayload.session));

    const sent = await agent.agents_send({
      session: createdPayload.session,
      chat: createdPayload.chat,
      text: 'take it from here',
    });
    assert.equal(sent.isError, false);
    assert.equal(JSON.parse(sent.content[0].text).state, 'pending');

    const watched = await agent.agents_watch({ session: createdPayload.session, chat: createdPayload.chat });
    assert.equal(watched.isError, false);
    assert.equal(JSON.parse(watched.content[0].text).session.session, createdPayload.session);

    await host.dispose();
  } finally {
    await disposeAll();
    configure({});
    await fake.close();
  }
});

test('handler: two registered hosts require a host handle, never a guess', async () => {
  const first = new FakeHost({});
  const second = new FakeHost({});
  const firstTransport = await first.listen('tcp');
  const secondTransport = await second.listen('tcp');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahp-create-multi-'));
  const entriesDir = path.join(root, 'Code', 'agent-host', 'local-endpoint', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  for (const [index, pair] of [[0, [first, firstTransport]], [1, [second, secondTransport]]]) {
    const [fake, transport] = pair;
    const raw = {
      schemaVersion: 2,
      type: 'editor',
      pid: process.pid,
      instanceId: `create-multi-${index}`,
      protocolVersion: '1.2.0',
      endpoint: { type: 'tcp', host: transport.host, port: transport.port },
      connectionToken: fake.token,
    };
    fs.writeFileSync(path.join(entriesDir, `${identityOf(raw)}.json`), JSON.stringify(raw));
  }
  configure({ registryRoots: [entriesDir], createTimeoutMs: 3000 });
  try {
    const ambiguous = await agent.agents_create({ workspace: WORKSPACE, provider: 'copilotcli' });
    assert.equal(ambiguous.isError, true);
    assert.match(ambiguous.content[0].text, /several hosts are registered/);
    assert.equal(first.state.createCalls + second.state.createCalls, 0);
  } finally {
    await disposeAll();
    configure({});
    await first.close();
    await second.close();
  }
});
