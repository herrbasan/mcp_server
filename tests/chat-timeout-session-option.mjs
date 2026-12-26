// Scratch verification: session-scoped timeoutMs for chat.create/chat.update.
// Fake gateway records the timeoutMs each send passes to GATEWAY.chat.
import assert from 'assert';
import fs from 'fs';
import { init, chat_create, chat_send, chat_update, chat_list, chat_status, chat_history, chat_inject, chat_compact } from '../src/agents/chat/index.js';

const TEST_DIR = 'data/_test/chat-timeout-test';
const gatewayCalls = [];
const gatewayOptions = [];
let gatewayBehavior = async () => ({ finish_reason: 'stop', content: 'ok' });
const gateway = {
    listModels: async () => [{ id: 'test-model' }],
    chat: async (opts) => {
        gatewayCalls.push(opts.timeoutMs);
        gatewayOptions.push(opts);
        return gatewayBehavior(opts);
    }
};

await init({
    config: { agents: { chat: { dir: TEST_DIR } } },
    gateway,
    toolRouter: {
        methods: ['memory.recall'],
        description: '  memory.recall — { query* }',
        call: async (method, payload) => ({ content: [{ type: 'text', text: '{}' }], isError: false })
    }
});

try {
    // 1. create with timeoutMs → stored, echoed in return
    let r = await chat_create({ name: 'timeout-t1', model: 'test-model', timeoutMs: 600000 });
    assert.strictEqual(r.content[0] ? JSON.parse(r.content[0].text).timeoutMs : null, 600000, 'create returns timeoutMs');

    // 2. send uses the session timeout
    await chat_send({ name: 'timeout-t1', message: 'hi' });
    assert.strictEqual(gatewayCalls.at(-1), 600000, 'send passes session timeoutMs');

    // 3. update to a new value → next send uses it
    await chat_update({ name: 'timeout-t1', timeoutMs: 300000 });
    await chat_send({ name: 'timeout-t1', message: 'hi' });
    assert.strictEqual(gatewayCalls.at(-1), 300000, 'send passes updated timeoutMs');

    // 4. update null → reset to config default (120000)
    await chat_update({ name: 'timeout-t1', timeoutMs: null });
    await chat_send({ name: 'timeout-t1', message: 'hi' });
    assert.strictEqual(gatewayCalls.at(-1), 120000, 'null resets to config default');

    // 5. create without timeoutMs → config default
    await chat_create({ name: 'timeout-t2', model: 'test-model' });
    await chat_send({ name: 'timeout-t2', message: 'hi' });
    assert.strictEqual(gatewayCalls.at(-1), 120000, 'default send uses config 120000');

    // 6. validation: bad values throw
    for (const bad of ['600', -1, 0, Infinity]) {
        await assert.rejects(
            () => chat_create({ name: 'timeout-bad', model: 'test-model', timeoutMs: bad }),
            /timeoutMs must be a positive number/,
            `create rejects ${String(bad)}`
        );
        await assert.rejects(() => chat_update({ name: 'timeout-t2', timeoutMs: bad }), /timeoutMs must be a positive number/, `update rejects ${String(bad)}`);
    }

    // 7. update with no fields still throws
    await assert.rejects(() => chat_update({ name: 'timeout-t2' }), /at least one of systemPrompt, model, or timeoutMs/);

    // 8. legacy session without timeoutMs field → config default, chat.list shows null
    const legacyPath = `${TEST_DIR}/timeout-legacy.json`;
    fs.writeFileSync(legacyPath, JSON.stringify({
        name: 'timeout-legacy', model: 'test-model', systemPrompt: null,
        createdAt: 't', updatedAt: 't', messages: []
    }));
    await chat_send({ name: 'timeout-legacy', message: 'hi' });
    assert.strictEqual(gatewayCalls.at(-1), 120000, 'legacy session (no field) uses config default');
    const list = JSON.parse((await chat_list()).content[0].text);
    const byName = Object.fromEntries(list.sessions.map(s => [s.name, s.timeoutMs]));
    assert.deepStrictEqual(byName, { 'timeout-t1': null, 'timeout-t2': null, 'timeout-legacy': null }, 'chat.list exposes timeoutMs');

    // 9. active cancellation reaches the gateway, exposes deltas, and persists nothing
    await chat_create({ name: 'timeout-cancel', model: 'test-model' });
    let activeOptions;
    gatewayBehavior = async opts => {
        activeOptions = opts;
        opts.onActivity?.({ bytes: 24 });
        opts.onDelta?.('partial', { deltaCount: 1, totalChars: 7 });
        return new Promise((_resolve, reject) => {
            const abort = () => {
                const error = new Error('gateway caller cancelled');
                error.code = 'GATEWAY_CANCELLED';
                reject(error);
            };
            if (opts.signal.aborted) abort();
            else opts.signal.addEventListener('abort', abort, { once: true });
        });
    };
    const activeController = new AbortController();
    const activeSend = chat_send(
        { name: 'timeout-cancel', message: 'cancel active' },
        { signal: activeController.signal }
    );
    await new Promise(resolve => setImmediate(resolve));
    const activeStatus = JSON.parse((await chat_status({ name: 'timeout-cancel' })).content[0].text);
    assert.strictEqual(activeStatus.deltaCount, 1, 'chat.status exposes live delta count');
    assert.strictEqual(activeStatus.receivedChars, 7, 'chat.status exposes live character count');
    activeController.abort(new Error('test active cancellation'));
    await assert.rejects(activeSend, /gateway caller cancelled/);
    assert.strictEqual(activeOptions.signal.aborted, true, 'active chat.send aborts its gateway signal');
    const activeHistory = JSON.parse((await chat_history({ name: 'timeout-cancel' })).content[0].text);
    assert.strictEqual(activeHistory.messageCount, 0, 'cancelled active send persists no user or partial assistant message');

    // 10. a queued send cancelled while its predecessor runs never reaches the gateway
    await chat_create({ name: 'timeout-queue', model: 'test-model' });
    let resolveFirst;
    let queuedGatewayCalls = 0;
    gatewayBehavior = async () => {
        queuedGatewayCalls++;
        return new Promise(resolve => { resolveFirst = resolve; });
    };
    const firstSend = chat_send({ name: 'timeout-queue', message: 'first' });
    await new Promise(resolve => setImmediate(resolve));
    const queuedController = new AbortController();
    const queuedSend = chat_send(
        { name: 'timeout-queue', message: 'cancel queued' },
        { signal: queuedController.signal }
    );
    queuedController.abort(new Error('test queued cancellation'));
    const queuedRejection = assert.rejects(queuedSend, /chat_send: cancelled by caller/);
    resolveFirst({ finish_reason: 'stop', content: 'first answer' });
    await firstSend;
    await queuedRejection;
    assert.strictEqual(queuedGatewayCalls, 1, 'cancelled queued send never starts another gateway request');
    const queuedHistory = JSON.parse((await chat_history({ name: 'timeout-queue' })).content[0].text);
    assert.deepStrictEqual(queuedHistory.messages.map(message => message.content), ['first', 'first answer'], 'only the completed predecessor is persisted');

    // 11. summarize compaction forwards the caller signal
    await chat_create({ name: 'timeout-compaction', model: 'test-model' });
    await chat_inject({ name: 'timeout-compaction', messages: [{ role: 'user', content: 'compact me' }] });
    gatewayBehavior = async () => ({ content: 'summary' });
    const compactionController = new AbortController();
    await chat_compact(
        { name: 'timeout-compaction', strategy: 'summarize', upTo: 1 },
        { signal: compactionController.signal }
    );
    assert.strictEqual(gatewayOptions.at(-1).signal, compactionController.signal, 'chat.compact forwards the caller abort signal');

    console.log('ALL CHAT-TIMEOUT TESTS PASSED');
} finally {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
}
