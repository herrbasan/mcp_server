import { open } from 'node:fs/promises';
import { resolve } from 'node:path';

const BACKUP_FORMAT = 'mcp-server-memory-duplicate-id-repair/v1';

function compareDocs(a, b) {
    const aTime = Date.parse(a.timestamp);
    const bTime = Date.parse(b.timestamp);
    const aRank = Number.isFinite(aTime) ? aTime : Number.POSITIVE_INFINITY;
    const bRank = Number.isFinite(bTime) ? bTime : Number.POSITIVE_INFINITY;
    if (aRank !== bRank) return aRank < bRank ? -1 : 1;
    if (a._id === b._id) return 0;
    return a._id < b._id ? -1 : 1;
}

async function writeBackup(path, payload) {
    const handle = await open(path, 'wx');
    try {
        await handle.writeFile(JSON.stringify(payload, null, 2) + '\n', 'utf8');
        await handle.sync();
    } finally {
        await handle.close();
    }
}

export async function repairDuplicateMemoryIds(db, { apply = false, backupPath = null } = {}) {
    if (!db || typeof db.allSnapshotDocs !== 'function' || typeof db.patch !== 'function' || typeof db.flush !== 'function') {
        throw new TypeError('repairDuplicateMemoryIds: an nDB database handle is required');
    }
    if (apply && !backupPath) {
        throw new Error('repairDuplicateMemoryIds: --apply requires a backup file');
    }

    const docs = await db.allSnapshotDocs();
    const metaDocs = docs.filter(d => typeof d._id === 'string' && d._id.startsWith('_meta'));
    if (metaDocs.length !== 1) {
        throw new Error(`repairDuplicateMemoryIds: expected exactly one _meta document, found ${metaDocs.length}`);
    }
    const meta = metaDocs[0];
    if (!Number.isSafeInteger(meta.nextId) || meta.nextId < 0) {
        throw new Error(`repairDuplicateMemoryIds: _meta.nextId must be a non-negative safe integer (got ${JSON.stringify(meta.nextId)})`);
    }

    const groups = new Map();
    let maxExistingId = 0;
    for (const doc of docs) {
        if (typeof doc._id !== 'string' || !doc._id.startsWith('mem_') || !Number.isSafeInteger(doc.id)) continue;
        maxExistingId = Math.max(maxExistingId, doc.id);
        if (!groups.has(doc.id)) groups.set(doc.id, []);
        groups.get(doc.id).push(doc);
    }

    const duplicateGroups = [...groups.entries()]
        .filter(([, rows]) => rows.length > 1)
        .sort(([a], [b]) => a - b);
    const usedIds = new Set(groups.keys());
    let candidate = Math.max(maxExistingId, meta.nextId) + 1;
    const mappings = [];
    for (const [oldId, rows] of duplicateGroups) {
        rows.sort(compareDocs);
        const canonical = rows[0];
        for (const orphan of rows.slice(1)) {
            while (usedIds.has(candidate)) candidate++;
            if (!Number.isSafeInteger(candidate)) throw new Error('repairDuplicateMemoryIds: exhausted safe integer ids');
            mappings.push({ _id: orphan._id, oldId, newId: candidate, canonicalNdbId: canonical._id });
            usedIds.add(candidate);
            candidate++;
        }
    }
    const reservedNextId = mappings.length ? candidate : meta.nextId;
    const result = {
        applied: false,
        backupPath: null,
        duplicateGroups: duplicateGroups.length,
        mappings,
        previousNextId: meta.nextId,
        reservedNextId,
    };
    if (!apply || mappings.length === 0) return result;

    const absoluteBackupPath = resolve(backupPath);
    await writeBackup(absoluteBackupPath, {
        format: BACKUP_FORMAT,
        createdAt: new Date().toISOString(),
        database: db.name,
        previousNextId: meta.nextId,
        reservedNextId,
        mappings,
        originals: {
            _meta: meta,
            memories: mappings.map(mapping => docs.find(doc => doc._id === mapping._id)),
        },
    });
    result.backupPath = absoluteBackupPath;

    const currentMeta = await db.get(meta._id);
    if (!currentMeta || currentMeta.nextId !== meta.nextId) {
        throw new Error('repairDuplicateMemoryIds: _meta.nextId changed during planning; no database writes were made, rerun the repair');
    }

    // Reserve the whole range before any orphan changes: an interrupted rerun
    // starts above this reservation instead of reusing ids from the failed plan.
    await db.patch(meta._id, [{ op: 'set', path: 'nextId', value: reservedNextId }]);
    await db.flush();
    for (const mapping of mappings) {
        await db.patch(mapping._id, [{ op: 'set', path: 'id', value: mapping.newId }]);
    }
    await db.flush();
    result.applied = true;
    return result;
}
