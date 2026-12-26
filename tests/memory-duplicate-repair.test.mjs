import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNdbClient } from '../src/lib/ndb-client.js';
import { repairDuplicateMemoryIds } from '../src/agents/memory/repair-duplicate-ids.js';

process.env.NDB_TEST_RAM = '1';
const { startNdbTestServer } = await import('./helpers/ndb-test-server.mjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = join(ROOT, 'data', '_test', 'memory-duplicate-repair');

async function sortedDocs(db) {
    return (await db.allSnapshotDocs()).sort((a, b) => a._id < b._id ? -1 : a._id > b._id ? 1 : 0);
}

async function assertUniqueAddressable(db) {
    const memories = (await db.allSnapshotDocs()).filter(doc => doc._id.startsWith('mem_'));
    assert.equal(new Set(memories.map(doc => doc.id)).size, memories.length);
    for (const memory of memories) {
        const { results } = await db.find('id', memory.id);
        assert.equal(results.length, 1, `public id ${memory.id} must have exactly one row`);
        assert.equal(results[0]._id, memory._id);
    }
}

test('#94 duplicate-id repair is dry-run safe, backed up, and rerunnable after failure', { timeout: 60_000 }, async () => {
    rmSync(TMP, { recursive: true, force: true });
    const ndb = await startNdbTestServer({ dbs: [['memories', join(TMP, 'memories')]] });
    assert.notEqual(ndb.port, 8323, 'test must never use the production nDB port');
    try {
        const db = createNdbClient(ndb.url).db('memories');
        await db.createIndex('id');
        const meta = await db.insert({ nextId: 20 }, { prefix: '_meta' });
        await db.insert({ id: 25, description: 'highest existing id', timestamp: '2026-01-01T00:00:00Z' }, { prefix: 'mem' });
        const late = await db.insert({ id: 7, description: 'late duplicate', timestamp: '2026-03-01T00:00:00Z' }, { prefix: 'mem' });
        const canonical = await db.insert({ id: 7, description: 'earliest canonical', timestamp: '2024-01-01T00:00:00Z' }, { prefix: 'mem' });
        const latest = await db.insert({ id: 7, description: 'latest duplicate', timestamp: '2026-04-01T00:00:00Z' }, { prefix: 'mem' });
        await db.flush();

        const beforeDryRun = await sortedDocs(db);
        const dryRun = await repairDuplicateMemoryIds(db);
        assert.equal(dryRun.applied, false);
        assert.deepEqual(dryRun.mappings.map(m => m.newId), [26, 27]);
        assert.equal(dryRun.reservedNextId, 28);
        assert.deepEqual(await sortedDocs(db), beforeDryRun, 'dry-run must not change any document');
        await assert.rejects(() => repairDuplicateMemoryIds(db, { apply: true }), /requires a backup file/);
        assert.deepEqual(await sortedDocs(db), beforeDryRun, 'missing backup must fail before writes');

        const backupPath = join(TMP, 'repair-backup.json');
        const applied = await repairDuplicateMemoryIds(db, { apply: true, backupPath });
        assert.equal(applied.applied, true);
        assert.equal(existsSync(backupPath), true);
        assert.deepEqual(applied.mappings.map(m => [m._id, m.oldId, m.newId]), [
            [late.id, 7, 26],
            [latest.id, 7, 27],
        ]);
        assert.equal((await db.get(canonical.id)).id, 7, 'earliest timestamp remains canonical');
        assert.equal((await db.get(meta.id)).nextId, 28);
        await assertUniqueAddressable(db);

        const backup = JSON.parse(readFileSync(backupPath, 'utf8'));
        assert.equal(backup.originals._meta.nextId, 20);
        assert.deepEqual(backup.originals.memories.map(doc => doc._id).sort(), [late.id, latest.id].sort());
        for (const original of backup.originals.memories) {
            assert.equal(original.id, 7);
            assert.equal(original.description, (await db.get(original._id)).description);
        }
        assert.equal((await repairDuplicateMemoryIds(db)).mappings.length, 0, 'a repaired snapshot is idempotent');

        const retryCanonical = await db.insert({ id: 9, description: 'retry canonical', timestamp: '2024-01-01T00:00:00Z' }, { prefix: 'mem' });
        const retryOrphan = await db.insert({ id: 9, description: 'retry orphan', timestamp: '2025-01-01T00:00:00Z' }, { prefix: 'mem' });
        await db.flush();
        assert.equal(retryCanonical.id.startsWith('mem_'), true);
        const originalPatch = db.patch;
        db.patch = async (id, ops, options) => {
            if (id === retryOrphan.id) throw new Error('injected interruption before orphan patch');
            return originalPatch(id, ops, options);
        };
        await assert.rejects(
            () => repairDuplicateMemoryIds(db, { apply: true, backupPath: join(TMP, 'failed-backup.json') }),
            /injected interruption/
        );
        assert.equal((await db.get(meta.id)).nextId, 30, 'counter reservation survives the failed write');
        assert.equal((await db.get(retryOrphan.id)).id, 9);
        db.patch = originalPatch;

        const retried = await repairDuplicateMemoryIds(db, { apply: true, backupPath: join(TMP, 'retry-backup.json') });
        assert.equal(retried.mappings.length, 1);
        assert.equal(retried.mappings[0]._id, retryOrphan.id);
        assert.equal(retried.mappings[0].newId, 31, 'rerun never reuses the interrupted plan\'s id 29');
        assert.equal(retried.reservedNextId, 32);
        await assertUniqueAddressable(db);
    } finally {
        await ndb.stop();
        rmSync(TMP, { recursive: true, force: true });
    }
});
