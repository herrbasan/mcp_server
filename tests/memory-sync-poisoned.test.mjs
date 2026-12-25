// Regression for issue #106 — one malformed memory record must never wedge
// every memory write.
//
// Real handlers + real temp `ndb serve` (v3 RAM); the nvdb serve client is an
// in-memory fake, so the change-feed sync and watermark contract is exercised
// without a live nVDB process.
// Run: node tests/memory-sync-poisoned.test.mjs
// Exit 0 = all green. Cleans up its temp dir under data/_test/.
import { rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { documentHashes } from '../src/agents/vdb/v2-hash.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const TMP = join(ROOT, 'data', '_test', 'memory-sync-poisoned');

process.env.NDB_TEST_RAM = '1';

let pass = 0, fail = 0;
function ok(cond, label, detail = '') {
    if (cond) { pass++; console.log(`  ✓ ${label}`); }
    else { fail++; console.error(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
}
async function throws(fn, label, match = null) {
    try {
        await fn();
        ok(false, label, 'expected a throw, got none');
    } catch (e) {
        ok(!match || (match instanceof RegExp ? match.test(e.message) : String(e.message).includes(match)),
            label, match ? `message did not match ${match}: "${e.message}"` : e.message);
    }
}
const section = (t) => console.log(`\n── ${t} ──`);

function makeFakeVdb() {
    const docs = new Map();
    let watermark = null;
    return {
        docs,
        get watermark() { return watermark; },
        async fingerprints() {
            return {
                doc_count: docs.size,
                watermark,
                entries: [...docs.entries()].map(([id, e]) => ({ id, envelope_hash: e.envelope_hash })),
            };
        },
        async upsert(_collection, list) {
            for (const doc of list) {
                const { envelope_hash } = documentHashes(doc);
                docs.set(doc.id, { doc, envelope_hash });
            }
            return { upserted: list.length };
        },
        async deleteIds(_collection, ids) {
            for (const id of ids) docs.delete(id);
            return { deleted: ids.length };
        },
        async commit() { return { ok: true, doc_count: docs.size }; },
        async setWatermark(_collection, wm) { watermark = wm; return { ok: true, watermark: wm }; },
        async attachVectors() { return { attached: 0 }; },
        async pendingEmbeddings() { return { count: 0, pending: [] }; },
    };
}

rmSync(TMP, { recursive: true, force: true });

section('#106 poisoned memory change feed must skip-and-log instead of blocking writes');
{
    const { startNdbTestServer } = await import('./helpers/ndb-test-server.mjs');
    const { createNdbClient } = await import('../src/lib/ndb-client.js');

    const ndb = await startNdbTestServer({ dbs: [['memories', join(TMP, 'memory')]] });
    const memoryAgent = await import('../src/agents/memory/index.js');
    try {
        const db = createNdbClient(ndb.url).db('memories');
        await db.insert({ nextId: 100 }, { prefix: '_meta' });
        await db.insert({
            id: 1, description: 'seed one', category: 'seed', confidence: 0.5,
            timestamp: '2026-12-25T14:00:00Z', embedStatus: 'embedded',
        }, { prefix: 'mem' });
        await db.flush();

        const fakeVdb = makeFakeVdb();
        const vdbAgent = {
            enabled: true,
            client: fakeVdb,
            principals: ['default'],
            modelVersion: 'test-embed',
            embeddingPath: '/v1/embeddings',
            fuzzyEdits: 1,
            relevanceFloor: 0.02,
            rerankerLoaded: false,
        };
        const agents = new Map([['vdb', vdbAgent]]);
        // Background embedding must not resolve — keeps the write-through path deterministic.
        const gateway = { embed: () => new Promise(() => {}) };
        await memoryAgent.init({
            gateway,
            config: { ndb: { serviceUrl: ndb.url, dbs: { memories: 'memories' } }, agents: { memory: { syncIntervalMinutes: 0 } } },
            agents,
        });
        const lineage0 = await db.lineage();
        ok(fakeVdb.watermark?.synced_seq === lineage0.last_seq, 'init: clean DB synced to last_seq', JSON.stringify(fakeVdb.watermark));
        ok(fakeVdb.docs.has((await db.find('id', 1)).results[0]._id), 'init: seed memory indexed');

        // Out-of-band bad write — the exact #106 poison record shape (#8191):
        // description is an array of two strings, persisted directly in nDB.
        const badSeqs = await db.lineage();
        const { id: badId } = await db.insert({
            id: 2, category: 'nui_wc2', confidence: 0.9,
            description: ['first description line', 'second description line'],
            timestamp: '2026-12-25T15:13:33.102Z', embedStatus: 'pending',
        }, { prefix: 'mem' });
        await db.flush();
        ok((await db.lineage()).last_seq > badSeqs.last_seq, 'setup: poisoned record persisted in nDB');

        // The first valid write after the poison must succeed and drain past it.
        const stored = await memoryAgent.memory_store(
            { description: 'valid memory after the poison', category: 'test', data: { a: 1 } },
            { gateway }
        );
        ok(stored.content[0].text.includes('stored'), 'memory.store succeeds despite poisoned change');
        const badMemId = (await db.find('id', 2)).results[0]._id;
        ok(!fakeVdb.docs.has(badMemId), 'poisoned record skipped in index');
        const newMemId = (await db.find('id', 100)).results[0]._id;
        ok(fakeVdb.docs.has(newMemId), 'new memory indexed');
        const lineage1 = await db.lineage();
        ok(fakeVdb.watermark?.synced_seq === lineage1.last_seq,
            'watermark advanced past the poisoned change', `${fakeVdb.watermark?.synced_seq} vs ${lineage1.last_seq}`);

        // update and forget — the other two write paths that used to fail.
        const updated = await memoryAgent.memory_update({ id: 1, category: 'seed2' }, { gateway });
        ok(updated.content[0].text.includes('Updated #1'), 'memory.update succeeds');
        const forgotten = await memoryAgent.memory_forget({ id: 100 }, { gateway });
        ok(forgotten.content[0].text.includes('Forgot memory #100'), 'memory.forget succeeds');

        const noop = await memoryAgent.syncMemoryIndex();
        ok(noop.mode === 'noop', 'subsequent sync is a clean noop', JSON.stringify(noop));

        section('#106 write boundary rejects non-string descriptions before persisting');
        {
            const statsBefore = await db.stats();
            const lineageBefore = await db.lineage();
            const metaBefore = (await db.query({ filter: { id: { $exists: false } }, fields: ['_id', 'nextId'], limit: 10 })).results[0];
            for (const [label, badDescription, match] of [
                ['array', ['a', 'b'], /description must be a non-empty string \(got array\)/],
                ['object', { text: 'a' }, /description must be a non-empty string \(got object\)/],
                ['number', 42, /description must be a non-empty string \(got number\)/],
                ['empty string', '   ', /description must be a non-empty string \(got empty string\)/],
            ]) {
                await throws(
                    () => memoryAgent.memory_store({ description: badDescription }, { gateway }),
                    `memory.store rejects ${label} description`,
                    match
                );
            }
            const statsAfter = await db.stats();
            const lineageAfter = await db.lineage();
            const metaAfter = (await db.query({ filter: { id: { $exists: false } }, fields: ['_id', 'nextId'], limit: 10 })).results[0];
            ok(statsAfter.documents === statsBefore.documents, 'rejected stores persisted nothing', `${statsBefore.documents} -> ${statsAfter.documents}`);
            ok(lineageAfter.last_seq === lineageBefore.last_seq, 'rejected stores consumed no journal seq', `${lineageBefore.last_seq} -> ${lineageAfter.last_seq}`);
            ok(metaAfter.nextId === metaBefore.nextId, 'rejected stores did not increment nextId', `${metaBefore.nextId} -> ${metaAfter.nextId}`);

            await throws(
                () => memoryAgent.memory_update({ id: 1, description: ['nope'] }, { gateway }),
                'memory.update rejects array description',
                /description must be a non-empty string \(got array\)/
            );
            const seedDoc = (await db.find('id', 1)).results[0];
            ok(seedDoc.description === 'seed one', 'rejected update left the memory unchanged');
        }

        section('#106 repairing the poisoned record via memory.update');
        {
            const repaired = await memoryAgent.memory_update(
                { id: 2, description: 'nui_wc2 mockups/n000b family conventions, dev server and capture method' },
                { gateway }
            );
            ok(repaired.content[0].text.includes('Updated #2'), 'memory.update repairs a poisoned record');
            const fixedDoc = await db.get(badMemId);
            ok(typeof fixedDoc.description === 'string', 'repaired record now has a string description');
            const repairedIndex = await memoryAgent.syncMemoryIndex();
            ok(repairedIndex.skipped === 0, 'sync after repair skips nothing');
            ok(fakeVdb.docs.has(badMemId), 'repaired record is indexed');
        }

        section('#106 forced rebuild tolerates a poisoned record');
        {
            await db.insert({
                id: 101, category: 'test', confidence: 0.5,
                description: { nested: 'not a string' },
                timestamp: '2026-12-25T16:00:00Z', embedStatus: 'pending',
            }, { prefix: 'mem' });
            await db.flush();
            const rebuilt = await memoryAgent.syncMemoryIndex({ forceRebuild: true });
            ok(rebuilt.mode === 'rebuild', 'rebuild ran');
            ok(rebuilt.skipped >= 1, 'rebuild skipped the poisoned record', JSON.stringify(rebuilt));
            const lineage = await db.lineage();
            ok(fakeVdb.watermark?.synced_seq === lineage.last_seq, 'rebuild advanced the watermark to last_seq');
            const stillStored = await memoryAgent.memory_store({ description: 'write after rebuild' }, { gateway });
            ok(stillStored.content[0].text.includes('stored'), 'writes still succeed after rebuild');
        }

        try { await memoryAgent.shutdown(); } catch { /* timer cleanup best-effort */ }
    } finally {
        await ndb.stop();
        rmSync(TMP, { recursive: true, force: true });
    }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
