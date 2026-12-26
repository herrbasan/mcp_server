import assert from 'node:assert/strict';
import {
    llm_session_close,
    llm_session_create,
    llm_session_query,
    llm_session_query_cancel,
    llm_session_query_status,
    query_model,
    timeoutToMs
} from '../src/agents/llm/index.js';

let passed = 0;
function ok(condition, label) {
    assert.ok(condition, label);
    passed++;
    console.log(`  ok  ${label}`);
}

ok(timeoutToMs(300) === 300000 && timeoutToMs(0.5) === 500, 'timeout seconds convert to milliseconds');
ok(timeoutToMs(undefined) === null, 'omitted timeout preserves gateway default');
for (const invalid of [0, -1, 601, '300', Number.NaN]) {
    assert.throws(() => timeoutToMs(invalid), /timeout must be/);
}
ok(true, 'invalid, zero, negative, and over-600-second timeouts fail loudly');

const calls = [];
const progressEvents = [];
const context = {
    signal: new AbortController().signal,
    progress: (...event) => progressEvents.push(event),
    gateway: {
        listModels: async () => [{ id: 'fixture-chat' }],
        chat: async (args) => {
            calls.push(args);
            if (args.messages.at(-1).content === 'fail once') throw new Error('fixture timeout');
            args.onActivity?.({ bytes: 32 });
            args.onDelta?.('fixture answer', { deltaCount: 1, totalChars: 13 });
            return { content: 'fixture answer' };
        }
    }
};

const created = await llm_session_create({ model: 'fixture-chat', timeout: 300 }, context);
const sessionId = JSON.parse(created.content[0].text).sessionId;
await llm_session_query({ sessionId, prompt: 'session default' }, context);
ok(calls.at(-1).timeoutMs === 300000, 'session query uses session default timeout');
await llm_session_query({ sessionId, prompt: 'per call', timeout: 600 }, context);
ok(calls.at(-1).timeoutMs === 600000, 'per-call timeout overrides session default');

await assert.rejects(() => llm_session_query({ sessionId, prompt: 'must not run', timeout: 601 }, context), /timeout must be/);
ok(!calls.some((call) => call.messages.at(-1).content === 'must not run'), 'invalid timeout is rejected before model call or history mutation');

await assert.rejects(() => llm_session_query({ sessionId, prompt: 'fail once' }, context), /fixture timeout/);
await llm_session_query({ sessionId, prompt: 'after failure' }, context);
const replayed = calls.at(-1).messages.map((message) => message.content);
ok(!replayed.includes('fail once'), 'failed query is removed from replayed session history');
ok(replayed.includes('session default') && replayed.includes('per call') && replayed.includes('after failure'), 'successful turns remain in session history');
ok(calls.at(-1).signal instanceof AbortSignal, 'session query forwards a composed caller abort signal');
ok(progressEvents.some(event => String(event[0]).includes('Receiving response')), 'session query exposes delta progress');
await llm_session_close({ sessionId }, context);

let oneShotArgs;
const oneShotProgress = [];
const oneShotController = new AbortController();
await query_model({ prompt: 'one shot', systemPrompt: 'explicit system', timeout: 30 }, {
    config: { agents: { storage: { root: process.cwd() } } },
    prompts: {},
    signal: oneShotController.signal,
    progress: (...event) => oneShotProgress.push(event),
    gateway: {
        chat: async args => {
            oneShotArgs = args;
            args.onActivity({ bytes: 8 });
            args.onDelta('answer', { deltaCount: 1, totalChars: 6 });
            return { content: 'answer' };
        }
    }
});
ok(oneShotArgs.signal === oneShotController.signal && oneShotArgs.timeoutMs === 30000, 'llm.query forwards caller signal and total timeout');
ok(oneShotProgress.some(event => String(event[0]).includes('Gateway stream active')) && oneShotProgress.some(event => String(event[0]).includes('Model started generating')), 'llm.query exposes stream activity and first-delta progress');

const readJson = result => JSON.parse(result.content[0].text);
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

const asyncCalls = [];
let asyncMode = 'pending';
let resolveAsync;
const asyncContext = {
    gateway: {
        listModels: async () => [{ id: 'fixture-chat' }],
        chat: async args => {
            asyncCalls.push(args);
            if (asyncMode === 'immediate') return { content: 'next answer' };
            args.onActivity?.({ bytes: 16 });
            args.onDelta?.('async answer', { deltaCount: 1, totalChars: 12 });
            return new Promise(resolve => { resolveAsync = resolve; });
        }
    }
};
const asyncCreated = await llm_session_create({ model: 'fixture-chat' }, asyncContext);
const asyncSessionId = readJson(asyncCreated).sessionId;
const asyncHandle = readJson(await llm_session_query({
    sessionId: asyncSessionId,
    prompt: 'async once',
    timeout: 600,
    async: true
}, asyncContext));
ok(asyncHandle.status === 'running' && asyncHandle.queryId, 'async session query returns a running query handle immediately');
await assert.rejects(
    () => llm_session_query({ sessionId: asyncSessionId, prompt: 'overlap', async: true }, asyncContext),
    /already has active query/
);
ok(true, 'overlapping queries on one session are rejected');
const runningStatus = readJson(await llm_session_query_status(asyncHandle, asyncContext));
ok(runningStatus.deltaCount === 1 && runningStatus.receivedChars === 12 && runningStatus.receivedBytes === 16, 'async status exposes activity and delta counts');
ok(!runningStatus.historyCommitted, 'running async query has not mutated history');
resolveAsync({ content: 'async answer' });
await nextTurn();
const completeStatus = readJson(await llm_session_query_status(asyncHandle, asyncContext));
ok(completeStatus.status === 'complete' && completeStatus.result === 'async answer', 'async polling returns the terminal result');
ok(completeStatus.historyCommitted, 'successful async query commits history');
asyncMode = 'immediate';
await llm_session_query({ sessionId: asyncSessionId, prompt: 'after async' }, asyncContext);
const afterAsyncReplay = asyncCalls.at(-1).messages.map(message => message.content);
ok(afterAsyncReplay.filter(text => text === 'async once').length === 1, 'async user message is committed exactly once');
ok(afterAsyncReplay.filter(text => text === 'async answer').length === 1, 'async assistant message is committed exactly once');
ok(!afterAsyncReplay.includes('overlap'), 'rejected overlapping query never enters history');
await llm_session_close({ sessionId: asyncSessionId }, asyncContext);

let resolveLate;
let lateSignal;
let lateMode = 'pending';
const lateCalls = [];
const lateContext = {
    gateway: {
        listModels: async () => [{ id: 'fixture-chat' }],
        chat: async args => {
            lateCalls.push(args);
            lateSignal = args.signal;
            if (lateMode === 'immediate') return { content: 'safe answer' };
            return new Promise(resolve => { resolveLate = resolve; });
        }
    }
};
const lateCreated = await llm_session_create({ model: 'fixture-chat' }, lateContext);
const lateSessionId = readJson(lateCreated).sessionId;
const lateHandle = readJson(await llm_session_query({
    sessionId: lateSessionId,
    prompt: 'cancel late',
    async: true
}, lateContext));
await llm_session_query_cancel(lateHandle, lateContext);
ok(lateSignal.aborted, 'async cancellation aborts the gateway request');
resolveLate({ content: 'late answer' });
await nextTurn();
const cancelledStatus = readJson(await llm_session_query_status(lateHandle, lateContext));
ok(cancelledStatus.status === 'cancelled' && !cancelledStatus.historyCommitted, 'late completion after cancellation cannot commit history');
lateMode = 'immediate';
await llm_session_query({ sessionId: lateSessionId, prompt: 'after cancel' }, lateContext);
const afterCancelReplay = lateCalls.at(-1).messages.map(message => message.content);
ok(!afterCancelReplay.includes('cancel late') && !afterCancelReplay.includes('late answer'), 'cancelled user and late assistant messages stay out of replayed history');

for (let index = 0; index < 8; index++) {
    await llm_session_query({ sessionId: lateSessionId, prompt: `bounded ${index}` }, lateContext);
}
await assert.rejects(
    () => llm_session_query_status(lateHandle, lateContext),
    /terminal history is bounded/
);
ok(true, 'terminal query registry is bounded');
await llm_session_close({ sessionId: lateSessionId }, lateContext);

console.log(`\n${passed} passed`);
