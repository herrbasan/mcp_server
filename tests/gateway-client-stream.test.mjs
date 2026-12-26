import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayClient } from '../src/gateway-client.js';

function sseResponse(chunks) {
    const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
            controller.close();
        }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function partialThenPendingResponse(signal) {
    const first = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
    return new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(first));
            const abort = () => controller.error(signal.reason);
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
        }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function pendingFetch(captured) {
    return async (_url, options) => {
        captured.signal = options.signal;
        return new Promise((_resolve, reject) => {
            const abort = () => reject(options.signal.reason);
            if (options.signal.aborted) abort();
            else options.signal.addEventListener('abort', abort, { once: true });
        });
    };
}

test('streaming chat assembles tool-call fragments and preserves upstream usage', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => sseResponse([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'workshop', arguments: '' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"method"' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"memory.recall"}' } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
        { choices: [], usage: { prompt_tokens: 120, completion_tokens: 0, total_tokens: 120 } }
    ]);
    try {
        const client = createGatewayClient(null, 'http://gateway.invalid', 'test-key', {});
        const result = await client.chat({
            model: 'grok-chat',
            messages: [{ role: 'user', content: 'call the tool' }],
            stream: true,
            tools: [{ type: 'function', function: { name: 'workshop', parameters: { type: 'object' } } }]
        });
        assert.equal(result.finish_reason, 'tool_calls');
        assert.deepEqual(result.tool_calls, [{
            id: 'call_1',
            type: 'function',
            function: { name: 'workshop', arguments: '{"method":"memory.recall"}' }
        }]);
        assert.equal(result.usage.completion_tokens, 20);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('non-streaming chat forwards structured-output schema to the gateway', async () => {
    const realFetch = globalThis.fetch;
    let requestBody;
    globalThis.fetch = async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] });
    };
    try {
        const client = createGatewayClient(null, 'http://gateway.invalid', 'test-key', {});
        const schema = { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'] };
        await client.chat({
            model: 'claude-sonnet-chat',
            messages: [{ role: 'user', content: 'return the round' }],
            stream: false,
            responseFormat: { type: 'json_object' },
            schema
        });
        assert.deepEqual(requestBody.schema, schema);
        assert.deepEqual(requestBody.response_format, { type: 'json_object' });
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('streaming total timeout rejects partial content and aborts the request', async () => {
    const realFetch = globalThis.fetch;
    let requestSignal;
    let activityEvents = 0;
    globalThis.fetch = async (_url, options) => {
        requestSignal = options.signal;
        return partialThenPendingResponse(options.signal);
    };
    try {
        const client = createGatewayClient(null, 'http://gateway.invalid', 'test-key', {});
        const pending = client.chat({
            model: 'slow-chat',
            messages: [{ role: 'user', content: 'start' }],
            stream: true,
            timeoutMs: 25,
            onActivity: () => { activityEvents++; }
        });
        await assert.rejects(pending, error => {
            assert.equal(error.code, 'GATEWAY_TIMEOUT');
            assert.match(error.message, /25ms \(streaming total deadline\)/);
            return true;
        });
        assert.equal(requestSignal.aborted, true);
        assert.ok(activityEvents > 0, 'SSE byte activity is observable before the timeout');
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('streaming inactivity timeout is distinct from the total deadline', async () => {
    const realFetch = globalThis.fetch;
    const captured = {};
    globalThis.fetch = pendingFetch(captured);
    try {
        const client = createGatewayClient(null, 'http://gateway.invalid', 'test-key', {});
        await assert.rejects(client.chat({
            model: 'silent-chat',
            messages: [{ role: 'user', content: 'wait' }],
            stream: true,
            timeoutMs: 1000,
            stallTimeoutMs: 25
        }), error => {
            assert.equal(error.code, 'GATEWAY_STALLED');
            assert.match(error.message, /no data for 0.025s/);
            return true;
        });
        assert.equal(captured.signal.aborted, true);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('caller cancellation rejects a partial stream instead of returning it', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url, options) => partialThenPendingResponse(options.signal);
    try {
        const client = createGatewayClient(null, 'http://gateway.invalid', 'test-key', {});
        const controller = new AbortController();
        const pending = client.chat({
            model: 'cancel-chat',
            messages: [{ role: 'user', content: 'start' }],
            stream: true,
            timeoutMs: 1000,
            signal: controller.signal
        });
        await new Promise(resolve => setTimeout(resolve, 5));
        controller.abort(new Error('test cancellation'));
        await assert.rejects(pending, error => {
            assert.equal(error.code, 'GATEWAY_CANCELLED');
            assert.match(error.message, /test cancellation/);
            return true;
        });
    } finally {
        globalThis.fetch = realFetch;
    }
});
