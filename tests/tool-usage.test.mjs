import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createToolCallRouter } from '../src/agent-loader.js';
import { ToolUsageRecorder, createToolUsageRecorder } from '../src/lib/tool-usage.js';
import { tool_usage_stats } from '../src/agents/tool-usage/index.js';
import { startNdbTestServer } from './helpers/ndb-test-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DATA = path.join(ROOT, 'tests', 'data', `tool-usage-${process.pid}`);
const DB_NAMES = ['usage_router', 'usage_stats', 'usage_prune'];
let ndb;

before(async () => {
    fs.mkdirSync(TEST_DATA, { recursive: true });
    ndb = await startNdbTestServer({
        dbs: DB_NAMES.map(name => [name, path.join(TEST_DATA, name)]),
    });
});

after(async () => {
    if (ndb) await ndb.stop();
    fs.rmSync(TEST_DATA, { recursive: true, force: true });
});

function testLogger() {
    const errors = [];
    return {
        errors,
        error(...args) { errors.push(args); },
    };
}

async function realRecorder(t, dbName, options = {}) {
    const logger = options.logger || testLogger();
    const recorder = await createToolUsageRecorder({
        serviceUrl: ndb.url,
        dbName,
        logger,
        maintenanceIntervalMinutes: 60,
        ...options,
    });
    t.after(() => recorder.close());
    return recorder;
}

function routerFor(recorder, extraRoutes = []) {
    const globalContext = { toolUsageRecorder: recorder };
    const routes = new Map([
        ['vdb_search', {
            agentName: 'vdb',
            async handler() {
                await new Promise(resolve => setTimeout(resolve, 5));
                return { content: [{ type: 'text', text: 'ok' }] };
            },
        }],
        ['memory_recall', {
            agentName: 'memory',
            async handler() { throw new Error(`private failure ${'x'.repeat(600)}`); },
        }],
        ['storage_read', {
            agentName: 'storage',
            async handler() { return { content: [{ type: 'text', text: 'returned failure' }], isError: true }; },
        }],
        ['tool_usage_stats', { agentName: 'tool_usage', handler: tool_usage_stats }],
        ...extraRoutes,
    ]);
    const context = {
        prompts: new Map(),
        toolUsageRecorder: recorder,
        toolUsage: { client: 'sse-client', session: 'sse-session-1' },
    };
    return { route: createToolCallRouter(routes, globalContext), context };
}

test('router records success, thrown and returned errors exactly once with canonical names and no arguments', async (t) => {
    const recorder = await realRecorder(t, 'usage_router');
    const { route, context } = routerFor(recorder);
    const secret = 'DO-NOT-STORE-THIS-ARGUMENT';

    const success = await route('vdb_search', { query: secret }, context);
    assert.equal(success.isError, undefined);
    const thrown = await route('memory_recall', { query: secret }, context);
    assert.equal(thrown.isError, true);
    const returned = await route('storage_read', { path: secret }, context);
    assert.equal(returned.isError, true);
    await recorder.flush();

    const docs = await recorder.db.allSnapshotDocs();
    assert.equal(docs.length, 3);
    const byTool = new Map(docs.map(doc => [doc.tool, doc]));
    assert.deepEqual([...byTool.keys()].sort(), ['memory_recall', 'storage_read', 'vdb_search']);
    assert.equal(byTool.get('vdb_search').ok, true);
    assert.equal(byTool.get('vdb_search').client, 'sse-client');
    assert.equal(byTool.get('vdb_search').session, 'sse-session-1');
    assert.ok(byTool.get('vdb_search').duration_ms >= 0);
    assert.match(byTool.get('vdb_search').ts, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(byTool.get('memory_recall').ok, false);
    assert.equal(byTool.get('memory_recall').error.length, 500);
    assert.match(byTool.get('memory_recall').error, /^private failure/);
    assert.equal(byTool.get('storage_read').error, 'returned failure');
    for (const doc of docs) {
        assert.equal(Object.hasOwn(doc, 'args'), false);
        assert.equal(Object.hasOwn(doc, 'payload'), false);
        assert.equal(JSON.stringify(doc).includes(secret), false);
    }

    const adminContext = { prompts: new Map(), toolUsageRecorder: recorder };
    await route('vdb_search', { query: secret }, adminContext);
    await recorder.flush();
    const allRows = await recorder.db.allSnapshotDocs();
    assert.equal(allRows.length, 4);
    const adminRow = allRows.find(row => row.client === null);
    assert.ok(adminRow);
    assert.equal(adminRow.session, null);
});

test('stats flushes prior work, aggregates daily usage and excludes itself', async (t) => {
    const recorder = await realRecorder(t, 'usage_stats');
    const { route, context } = routerFor(recorder);
    await route('vdb_search', { query: 'semantic' }, context);

    const first = await route('tool_usage_stats', {}, context);
    const stats = JSON.parse(first.content[0].text);
    assert.equal(stats.calls, 1);
    assert.equal(stats.errors, 0);
    assert.equal(stats.tools[0].tool, 'vdb_search');
    assert.equal(stats.clients[0].client, 'sse-client');
    assert.equal(stats.daily.length, 1);
    assert.equal(stats.daily[0].calls, 1);

    await route('tool_usage_stats', { days: 1 }, context);
    await recorder.flush();
    const docs = await recorder.db.allSnapshotDocs();
    assert.equal(docs.length, 1);
    assert.equal(docs.some(doc => doc.tool === 'tool_usage_stats'), false);
});

test('retention pruning removes expired raw rows and preserves recent daily aggregation', async (t) => {
    const now = () => Date.parse('2026-12-12T12:00:00.000Z');
    const recorder = await realRecorder(t, 'usage_prune', { retentionDays: 2, now });
    recorder.record({ tool: 'vdb_search', ok: true, duration_ms: 4, ts: '2026-12-09T23:59:59.000Z' });
    recorder.record({ tool: 'vdb_search', ok: true, duration_ms: 6, ts: '2026-12-11T00:00:00.000Z' });
    recorder.record({ tool: 'storage_read', ok: false, duration_ms: 8, ts: '2026-12-12T01:00:00.000Z', error: 'bad' });
    await recorder.flush();

    assert.equal(await recorder.prune(), 1);
    const docs = await recorder.db.allSnapshotDocs();
    assert.equal(docs.length, 2);
    assert.equal(docs.some(doc => doc.day === '2026-12-09'), false);
    const stats = await recorder.stats();
    assert.equal(stats.calls, 2);
    assert.equal(stats.errors, 1);
    assert.deepEqual(stats.daily.map(row => [row.day, row.tool, row.calls]), [
        ['2026-12-12', 'storage_read', 1],
        ['2026-12-11', 'vdb_search', 1],
    ]);
});

test('failed nDB writes are loud and do not reject the caller', async () => {
    const logger = testLogger();
    const db = {
        async insert() { throw new Error('nDB unavailable'); },
        async flush() {},
    };
    const recorder = new ToolUsageRecorder({ db, logger });
    recorder.record({ tool: 'vdb_search', ok: true, duration_ms: 1 });
    await recorder.flush();
    assert.equal(recorder.writeFailures, 1);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0][0], /usage data is incomplete/);
    assert.equal(logger.errors[0][1].message, 'nDB unavailable');
    await recorder.close();
});

test('shutdown close drains queued writes before flushing nDB', async () => {
    const logger = testLogger();
    const inserted = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let flushed = false;
    const db = {
        async insert(row) {
            await gate;
            inserted.push(row);
        },
        async flush() { flushed = true; },
    };
    const recorder = new ToolUsageRecorder({ db, logger });
    recorder.record({ tool: 'vdb_search', ok: true, duration_ms: 1 });
    recorder.record({ tool: 'storage_read', ok: true, duration_ms: 2 });
    const closing = recorder.close();
    assert.equal(inserted.length, 0);
    release();
    await closing;
    assert.deepEqual(inserted.map(row => row.tool), ['vdb_search', 'storage_read']);
    assert.equal(flushed, true);
});

test('bounded queue drops loudly at capacity instead of growing without limit', async () => {
    const logger = testLogger();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const inserted = [];
    const db = {
        async insert(row) { await gate; inserted.push(row); },
        async flush() {},
    };
    const recorder = new ToolUsageRecorder({ db, logger, maxQueue: 1 });
    recorder.record({ tool: 'one', ok: true, duration_ms: 1 });
    recorder.record({ tool: 'two', ok: true, duration_ms: 1 });
    recorder.record({ tool: 'three', ok: true, duration_ms: 1 });
    assert.equal(recorder.queue.length, 1);
    assert.equal(recorder.dropped, 1);
    assert.match(logger.errors[0][0], /queue full/);
    release();
    await recorder.close();
    assert.deepEqual(inserted.map(row => row.tool), ['one', 'two']);
});
