import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { getLogger } from '../../utils/logger.js';
import { createNdbClient, NdbError } from '../../lib/ndb-client.js';
import { requireFields, requireId } from '../../utils/require-fields.js';
import { createProgressReporter } from '../../utils/progress-reporter.js';
import { resolveSearchOptions, describeSearchOptions } from '../vdb/search-options.js';
import { serializeSearchTiming, buildCollectionConfig } from '../vdb/index.js';
import { formatRelevance } from '../vdb/relevance.js';
import { documentHashes } from '../vdb/v2-hash.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const logger = getLogger();

const MAX_EXCERPT_BYTES = 1024;
const MEMORY_PAGE_SIZE = 1000;
const CHANGES_BATCH_SIZE = 500;
const REBUILD_UPSERT_CHUNK = 250;
const SNAPSHOT_PAGE_SIZE = 5000;
const DEFAULT_SYNC_INTERVAL_MINUTES = 5;

// ── State ────────────────────────────────────────────────────────────

// Per-owner memory bank. The default owner keeps the unprefixed names
// (`memories` / `memory` / `dream_map.json`), so an existing install
// migrates by doing nothing; every other owner gets `<name>_<owner>`.
const banks = new Map(); // owner -> Bank
let NDB_CLIENT = null;   // ndb serve client (shared; db handles are per bank)
let NDB_URL = null;       // service URL this agent is bound to (for error messages)
let DEFAULT_OWNER = null;   // owner for calls that carry none
let VDB_AGENT = null;     // VDB agent instance (owns nvdb serve HTTP client)
let VDB_CLIENT = null;    // nvdb serve HTTP client
let GATEWAY = null;       // LLM Gateway client
let CONFIG = null;        // Memory agent config
let PRINCIPALS = ['default'];
let MODEL_VERSION = 'qwen3-embedding-4b';
let EMBED_PATH = '/v1/embeddings';
let FUZZY_EDITS = 1;
let RERANKER_LOADED = false;
let HYBRID = { enabled: true, adaptive: true, rrfK: 20, candidateK: 200, lexicalWeight: 0.3, vectorWeight: 1.0, diversityField: 'parent_id', maxPerDocument: 2 };
let RERANK = { enabled: true, shortlist: 12, weight: 0.6 };
let RELEVANCE_FLOOR = 0.05;
let SYNC_TIMER = null;

const OWNER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function ownerName(value) {
    if (typeof value !== 'string') return null;
    const owner = value.trim().toLowerCase();
    return OWNER_RE.test(owner) ? owner : null;
}

function normalizeOwner(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_OWNER;
    if (typeof value !== 'string') throw new TypeError(`memory: owner must be a string (got ${typeof value})`);
    const owner = ownerName(value);
    if (owner === null) throw new Error(`memory: owner "${value}" must match ${OWNER_RE}`);
    return owner;
}
const normalizeOwnerValue = ownerName;

function bankNames(owner) {
    if (owner === DEFAULT_OWNER) return { dbName: CONFIG.dbName, collection: 'memory', mapFile: 'dream_map.json' };
    return { dbName: `${CONFIG.dbName}_${owner}`, collection: `memory_${owner}`, mapFile: `dream_map_${owner}.json` };
}

// First sight of an owner creates its nDB database + nVDB collection; two
// concurrent first calls must not both create, so the mount is single-flight.
const mounting = new Map(); // owner -> Promise<Bank>

async function mountBank(owner) {
    const existing = banks.get(owner);
    if (existing) return existing;
    let pending = mounting.get(owner);
    if (!pending) {
        pending = createBank(owner).then(bank => {
            banks.set(owner, bank);
            mounting.delete(owner);
            return bank;
        }, err => {
            mounting.delete(owner);
            throw err;
        });
        mounting.set(owner, pending);
    }
    return pending;
}

async function createBank(owner) {
    const { dbName, collection, mapFile } = bankNames(owner);
    const health = await NDB_CLIENT.health();
    const mounted = health.dbs || [];
    if (!mounted.includes(dbName)) {
        await NDB_CLIENT.createDb(dbName);
        if (VDB_CLIENT) await VDB_CLIENT.createCollection(collection, buildCollectionConfig(collection));
        logger.info(`[Memory] Created bank for owner "${owner}": ndb db "${dbName}"${VDB_CLIENT ? `, nvdb collection "${collection}"` : ''}`, null, 'Memory');
    }
    const db = NDB_CLIENT.db(dbName);
    await db.createIndex('id');
    await db.createIndex('category');
    await db.createIndex('embedStatus');
    const bank = { owner, dbName, collection, mapFile, db, metaId: null, writeQueue: Promise.resolve(), syncLock: Promise.resolve(), lastHealAt: 0 };
    // Ensure the _meta doc exists before the first store.
    try {
        await getMetaDoc(bank);
    } catch (err) {
        const store = await db.stats();
        if (store.documents !== 0) throw err;
        const { id } = await db.insert({ nextId: 1 }, { prefix: '_meta' });
        bank.metaId = id;
        logger.info(`[Memory] Created _meta document ${id} in db "${dbName}"`, null, 'Memory');
    }
    return bank;
}

// The bank a tool call belongs to. Mounting is async (first sight of an
// owner creates its database), so tools await this once at the top.
function bankFor(context) {
    return mountBank(normalizeOwner(context?.owner));
}

function mapPathFor(bank) {
    return join(__dirname, '..', '..', '..', 'data', bank.mapFile);
}

// ── Helpers ──────────────────────────────────────────────────────────

function serializeData(data) {
    if (data == null) return '';
    return typeof data === 'string' ? data : JSON.stringify(data, null, 2);
}

function truncateUtf8(str, maxBytes) {
    const buf = Buffer.from(str, 'utf8');
    if (buf.length <= maxBytes) return str;
    let end = maxBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString('utf8');
}

function describeType(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

// Write-boundary guard: a non-string description used to be persisted and only
// blew up later inside memoryVectorInput, poisoning the change-feed sync for
// the whole bank (#106). Reject it before any nDB write happens.
function requireDescription(value, toolName) {
    if (typeof value !== 'string') {
        throw new Error(`${toolName}: description must be a non-empty string (got ${describeType(value)})`);
    }
    if (value.trim() === '') {
        throw new Error(`${toolName}: description must be a non-empty string (got empty string)`);
    }
    return value;
}

export function memoryVectorInput(description, data, maxChars) {
    if (typeof description !== 'string') throw new Error(`memory: description must be a string (got ${describeType(description)})`);
    const parts = [description];
    if (data) parts.push(serializeData(data));
    const combined = parts.join(' ');
    return combined.length > maxChars ? combined.slice(0, maxChars) : combined;
}

// A single malformed document must never wedge index sync: the change feed
// replays every un-synced event on each write, so one throwing record would
// keep the watermark behind forever (#106). Skip it loudly and let the
// watermark advance past it.
function tryMemoryToV2Doc(mem, { maxChars, context }) {
    try {
        return memoryToV2Doc(mem, { maxChars, principals: PRINCIPALS });
    } catch (err) {
        logger.error(
            `[Memory] ${context}: skipping malformed memory ${mem?._id} (id ${mem?.id}) — ${err.message}`,
            null,
            'Memory'
        );
        return null;
    }
}

export function memoryToV2Doc(mem, { maxChars = 6000, principals = PRINCIPALS } = {}) {
    const dataStr = serializeData(mem.data);
    const input = memoryVectorInput(mem.description || '', mem.data, maxChars);
    const ts = mem.timestamp ? Math.floor(Date.parse(mem.timestamp) / 1000) : null;
    const validTs = Number.isFinite(ts) ? ts : null;
    return {
        id: mem._id,
        parent_id: mem._id,
        chunk_index: 0,
        kind: 'memory',
        title: mem.description || '',
        name: `#${mem.id}`,
        path: `memory/${mem.id}`,
        headings: '',
        categories: mem.category ? [mem.category] : [],
        tags: [],
        body: dataStr ? `${mem.description || ''}\n${dataStr}` : (mem.description || ''),
        folder: null,
        ext: null,
        mime: null,
        status: 'active',
        created_at: validTs,
        updated_at: validTs,
        acl: principals,
        metadata: {
            memId: mem.id,
            category: mem.category || 'notes',
            confidence: mem.confidence ?? 0.5,
        },
        excerpt: truncateUtf8(input, MAX_EXCERPT_BYTES),
    };
}

function embedText(gateway, description, data, maxChars, opts) {
    return gateway.embed(memoryVectorInput(description, data, maxChars), { ...opts, path: EMBED_PATH });
}

function resolveRecallOptions(search, query = null) {
    return resolveSearchOptions({
        query,
        overrides: search,
        hybrid: HYBRID,
        rerank: RERANK,
        rerankerAvailable: RERANKER_LOADED,
        diversityField: 'parent_id',
    });
}

async function upsertAndAttachMemory(bank, gateway, mem, { background = true } = {}) {
    if (!VDB_CLIENT) return;
    const maxChars = CONFIG.maxMemoryChars || 6000;
    const v2Doc = memoryToV2Doc(mem, { maxChars, principals: PRINCIPALS });
    const { content_hash } = documentHashes(v2Doc);

    // Upsert into nvdb serve immediately so lexical recall sees it at once.
    await VDB_CLIENT.upsert(bank.collection, [v2Doc], { commit: true });

    // Detached embedding attach (compare-and-set by content_hash).
    embedText(gateway, mem.description, mem.data, maxChars, { background }).then(async vector => {
        try {
            await VDB_CLIENT.attachVectors(bank.collection, [{
                id: mem._id,
                content_hash,
                model_version: MODEL_VERSION,
                vector,
            }]);
            await bank.db.patch(mem._id, [
                { op: 'set', path: 'embedStatus', value: 'embedded' },
                { op: 'set', path: 'embedError', value: null },
            ]);
        } catch (err) {
            if (err.status === 409 && err.code === 'stale_vector_cas') {
                logger.warn(`[Memory] stale vector CAS for #${mem.id} — superseded by newer edit`, null, 'Memory');
                return;
            }
            throw err;
        }
    }).catch(err => {
        logger.warn(`[Memory] embed of #${mem.id} failed: ${err.message || 'embed failed'} — left pending for self-heal`, null, 'Memory');
        bank.db.patch(mem._id, [{ op: 'set', path: 'embedError', value: err.message || 'embed failed' }])
            .catch(patchErr => logger.warn(`[Memory] could not record embed error for #${mem.id}: ${patchErr.message}`, null, 'Memory'));
    });
}

function isMemoryDocId(id) {
    return typeof id === 'string' && id.startsWith('mem_');
}

// One sync at a time: init, live write-through and the periodic catch-up all
// converge on the same watermark, and two concurrent drains would race it.
function withSyncLock(bank, fn) {
    const run = bank.syncLock.then(fn, fn);
    bank.syncLock = run.then(() => {}, () => {});
    return run;
}

async function readWatermark(bank) {
    const fp = await VDB_CLIENT.fingerprints(bank.collection);
    return fp.watermark ?? null;
}

// A batch is deduplicated by `_id` keeping the highest-seq event, so a
// replay (or an insert→patch→delete triple inside one batch) converges on the
// final state instead of applying stale intermediate ones.
async function applyChangeBatch(bank, batch) {
    const latest = new Map();
    for (const change of batch.changes) {
        const prev = latest.get(change.id);
        if (!prev || change.seq >= prev.seq) latest.set(change.id, change);
    }

    const maxChars = CONFIG.maxMemoryChars || 6000;
    const upserts = [];
    const deletes = [];
    let skipped = 0;

    for (const change of latest.values()) {
        if (!isMemoryDocId(change.id)) continue; // `_meta` and friends are not searchable
        if (change.kind === 'upsert') {
            if (!change.doc || change.doc._id !== change.id) {
                skipped++;
                logger.warn(`[Memory] Index sync skipping malformed upsert ${change.id} at seq ${change.seq}: event carries no matching doc [${bank.owner}]`, null, 'Memory');
                continue;
            }
            const doc = tryMemoryToV2Doc(change.doc, { maxChars, context: `Index sync seq ${change.seq}` });
            if (doc) upserts.push(doc);
            else skipped++;
        } else if (change.kind === 'delete') {
            deletes.push(change.id);
        } else {
            skipped++;
            logger.warn(`[Memory] Index sync skipping unknown change kind "${change.kind}" for ${change.id} at seq ${change.seq} [${bank.owner}]`, null, 'Memory');
        }
    }

    if (upserts.length > 0) await VDB_CLIENT.upsert(bank.collection, upserts, { commit: false });
    if (deletes.length > 0) await VDB_CLIENT.deleteIds(bank.collection, deletes, { commit: false });
    if (upserts.length > 0 || deletes.length > 0) await VDB_CLIENT.commit(bank.collection);

    return { upserted: upserts.length, deleted: deletes.length, skipped };
}

// Drains the change feed from `cursor` to the journal head. Every batch is
// committed to nvdb BEFORE the watermark advances past it, so a crash at any
// point leaves a watermark that never overstates what the index holds.
async function drainIncremental(bank, { cursor, epoch }) {
    let syncedSeq = cursor;
    let upserted = 0;
    let deleted = 0;
    let skipped = 0;
    let batches = 0;

    for (;;) {
        const batch = await bank.db.changes(syncedSeq, { limit: CHANGES_BATCH_SIZE });
        if (batch.source_epoch_uuid !== epoch) {
            throw new Error(
                `memory.syncMemoryIndex: source_epoch_uuid changed mid-drain (expected ${epoch}, got ${batch.source_epoch_uuid}) — ` +
                'the database was restored or re-mounted; the next sync rebuilds from a pinned snapshot'
            );
        }
        if (batch.has_more && batch.to_seq <= syncedSeq) {
            throw new Error(`memory.syncMemoryIndex: change feed reported has_more at seq ${syncedSeq} without advancing (to_seq ${batch.to_seq})`);
        }

        const applied = await applyChangeBatch(bank, batch);
        upserted += applied.upserted;
        deleted += applied.deleted;
        skipped += applied.skipped;
        batches++;

        if (batch.to_seq > syncedSeq) {
            syncedSeq = batch.to_seq;
            await VDB_CLIENT.setWatermark(bank.collection, { source_epoch_uuid: batch.source_epoch_uuid, synced_seq: syncedSeq });
        }
        if (!batch.has_more) break;
    }

    return { syncedSeq, upserted, deleted, skipped, batches };
}

// One frozen state, paged by `snapshot_id` so concurrent writes cannot make
// the pages drift against each other.
async function readPinnedSnapshot(bank) {
    const first = await bank.db.snapshot({ offset: 0, limit: SNAPSHOT_PAGE_SIZE });
    const docs = [...first.docs];
    const { total, snapshot_id } = first;

    while (docs.length < total) {
        if (!snapshot_id) {
            throw new Error(`memory.syncMemoryIndex: ndb reported ${total} documents but issued no snapshot_id to page with (the read would drift)`);
        }
        const page = await bank.db.snapshot({ offset: docs.length, limit: SNAPSHOT_PAGE_SIZE, snapshotId: snapshot_id });
        if (page.source_epoch_uuid !== first.source_epoch_uuid
            || page.watermark_seq !== first.watermark_seq
            || page.total !== total) {
            throw new Error(
                `memory.syncMemoryIndex: pinned snapshot ${snapshot_id} drifted between pages ` +
                `(${first.source_epoch_uuid}@${first.watermark_seq} total ${total} vs ${page.source_epoch_uuid}@${page.watermark_seq} total ${page.total})`
            );
        }
        if (page.docs.length === 0) {
            throw new Error(`memory.syncMemoryIndex: pinned snapshot ${snapshot_id} returned an empty page at offset ${docs.length} of ${total}`);
        }
        docs.push(...page.docs);
    }
    if (docs.length !== total) {
        throw new Error(`memory.syncMemoryIndex: pinned snapshot returned ${docs.length} documents, expected ${total}`);
    }

    return { source_epoch_uuid: first.source_epoch_uuid, watermark_seq: first.watermark_seq, docs };
}

async function rebuildIndex(bank, reason) {
    const snapshot = await readPinnedSnapshot(bank);
    const maxChars = CONFIG.maxMemoryChars || 6000;
    const live = snapshot.docs.filter(d => isMemoryDocId(d._id));

    const fp = await VDB_CLIENT.fingerprints(bank.collection);
    const existing = new Map();
    for (const entry of fp.entries || []) existing.set(entry.id, entry);

    const liveIds = new Set();
    const pending = [];
    let unchanged = 0;
    let skipped = 0;
    for (const mem of live) {
        const doc = tryMemoryToV2Doc(mem, { maxChars, context: `Index rebuild (${reason})` });
        if (!doc) { skipped++; continue; }
        liveIds.add(doc.id);
        const { envelope_hash } = documentHashes(doc);
        const prev = existing.get(doc.id);
        // Hash-equal documents keep their stored vectors — a rebuild re-embeds
        // nothing that did not change.
        if (prev && prev.envelope_hash === envelope_hash) unchanged++;
        else pending.push(doc);
    }

    const stale = [];
    for (const id of existing.keys()) {
        if (!liveIds.has(id)) stale.push(id);
    }

    for (let i = 0; i < pending.length; i += REBUILD_UPSERT_CHUNK) {
        await VDB_CLIENT.upsert(bank.collection, pending.slice(i, i + REBUILD_UPSERT_CHUNK), { commit: false });
    }
    for (let i = 0; i < stale.length; i += REBUILD_UPSERT_CHUNK) {
        await VDB_CLIENT.deleteIds(bank.collection, stale.slice(i, i + REBUILD_UPSERT_CHUNK), { commit: false });
    }
    if (pending.length > 0 || stale.length > 0) await VDB_CLIENT.commit(bank.collection);

    await VDB_CLIENT.setWatermark(bank.collection, {
        source_epoch_uuid: snapshot.source_epoch_uuid,
        synced_seq: snapshot.watermark_seq,
    });

    // The snapshot is pinned at a seq; anything committed after it is caught
    // up incrementally right away instead of waiting for the next tick.
    let syncedSeq = snapshot.watermark_seq;
    let upserted = pending.length;
    let deleted = stale.length;
    let catchUp = null;

    const after = await bank.db.lineage();
    if (after.source_epoch_uuid === snapshot.source_epoch_uuid && after.last_seq > syncedSeq) {
        catchUp = await drainIncremental(bank, { cursor: syncedSeq, epoch: snapshot.source_epoch_uuid });
        syncedSeq = catchUp.syncedSeq;
        upserted += catchUp.upserted;
        deleted += catchUp.deleted;
        skipped += catchUp.skipped;
    }

    return {
        mode: 'rebuild',
        reason,
        sourceEpochUuid: snapshot.source_epoch_uuid,
        syncedSeq,
        upserted,
        deleted,
        unchanged,
        skipped,
        catchUp: catchUp ? { upserted: catchUp.upserted, deleted: catchUp.deleted, skipped: catchUp.skipped, batches: catchUp.batches, syncedSeq: catchUp.syncedSeq } : null,
    };
}

async function runSync(bank, { forceRebuild }) {
    const lineage = await bank.db.lineage();
    const watermark = await readWatermark(bank);

    // A same-epoch watermark past the journal head means the index claims a
    // history this journal never issued — a restored backup or a lost tail.
    // Never paper over it: the caller has to decide.
    if (!forceRebuild
        && watermark
        && watermark.source_epoch_uuid === lineage.source_epoch_uuid
        && watermark.synced_seq > lineage.last_seq) {
        throw new Error(
            `memory.syncMemoryIndex: monotonic seq invariant violated — nvdb watermark synced_seq ${watermark.synced_seq} ` +
            `is ahead of ndb last_seq ${lineage.last_seq} for epoch ${lineage.source_epoch_uuid} ` +
            `(nvdb base URL ${VDB_CLIENT.baseUrl}); rebuild deliberately with syncMemoryIndex({ forceRebuild: true })`
        );
    }

    let reason = null;
    if (forceRebuild) reason = 'forced';
    else if (!watermark) reason = 'no_watermark';
    else if (watermark.source_epoch_uuid !== lineage.source_epoch_uuid) reason = 'epoch_changed';
    else if (watermark.degraded) reason = 'degraded';

    if (reason) {
        logger.info(`[Memory] Index rebuild (${reason}) from pinned snapshot at seq ${lineage.last_seq} [${bank.owner}]`, null, 'Memory');
        return rebuildIndex(bank, reason);
    }

    if (watermark.synced_seq === lineage.last_seq) {
        return {
            mode: 'noop',
            sourceEpochUuid: lineage.source_epoch_uuid,
            syncedSeq: watermark.synced_seq,
            upserted: 0,
            deleted: 0,
            skipped: 0,
        };
    }

    try {
        const drained = await drainIncremental(bank, { cursor: watermark.synced_seq, epoch: lineage.source_epoch_uuid });
        return {
            mode: 'incremental',
            sourceEpochUuid: lineage.source_epoch_uuid,
            syncedSeq: drained.syncedSeq,
            upserted: drained.upserted,
            deleted: drained.deleted,
            skipped: drained.skipped,
            batches: drained.batches,
        };
    } catch (err) {
        if (err instanceof NdbError && err.status === 409 && err.code === 'cursor_expired') {
            logger.warn(`[Memory] cursor_expired — falling back to pinned snapshot rebuild [${bank.owner}]`, null, 'Memory');
            return rebuildIndex(bank, 'cursor_expired');
        }
        if (err instanceof NdbError && err.status === 409 && err.code === 'cursor_ahead') {
            logger.warn(`[Memory] cursor_ahead — falling back to pinned snapshot rebuild [${bank.owner}]`, null, 'Memory');
            return rebuildIndex(bank, 'cursor_ahead');
        }
        throw err;
    }
}

/**
 * Brings the `memory` collection of `nvdb serve` in line with the `memories`
 * database of `ndb serve` using the monotonic `seq` change feed.
 *
 * - no watermark, a changed epoch, `forceRebuild` or `cursor_expired` →
 *   pinned-snapshot rebuild (hash-diffed, so unchanged vectors survive)
 * - otherwise → drain `changes(since)` in 500-event batches, committing each
 *   batch before its watermark
 * - a same-epoch watermark ahead of `last_seq` is a loud invariant violation
 *
 * @param {{ forceRebuild?: boolean }} [options]
 */
export async function syncMemoryIndex({ forceRebuild = false, owner } = {}) {
    if (!NDB_CLIENT || !VDB_CLIENT) {
        throw new Error('memory.syncMemoryIndex: memory agent or VDB client not initialized');
    }
    if (typeof forceRebuild !== 'boolean') {
        throw new TypeError(`memory.syncMemoryIndex: forceRebuild must be a boolean (got ${typeof forceRebuild})`);
    }
    const bank = await mountBank(normalizeOwner(owner));
    return withSyncLock(bank, () => runSync(bank, { forceRebuild }));
}

/** Kept for callers that predate the change feed — now an alias. */
/** Kept for callers that predate the change feed — now an alias. */
export async function syncMemories() {
    return syncMemoryIndex();
}

// Sequential single-doc write-through already applied the change to nvdb, so
// the watermark may advance by exactly one. Anything less obvious (a meta
// counter patch, a concurrent writer, a background embed patch) is left to the
// change feed, which catches up contiguously and never skips a seq.
async function advanceWatermarkAfterWrite(bank, writeSeq) {
    if (!VDB_CLIENT) return;
    const [lineage, watermark] = await Promise.all([bank.db.lineage(), readWatermark(bank)]);
    if (watermark
        && watermark.source_epoch_uuid === lineage.source_epoch_uuid
        && watermark.synced_seq >= writeSeq) {
        return;
    }
    if (watermark
        && !watermark.degraded
        && watermark.source_epoch_uuid === lineage.source_epoch_uuid
        && watermark.synced_seq + 1 === writeSeq) {
        await VDB_CLIENT.setWatermark(bank.collection, { source_epoch_uuid: watermark.source_epoch_uuid, synced_seq: writeSeq });
        return;
    }
    await withSyncLock(bank, () => runSync(bank, { forceRebuild: false }));
}

export async function memoryIntegrityCheck({ checkVectors = false, owner } = {}) {
    if (!VDB_CLIENT) throw new Error('memory.memoryIntegrityCheck: VDB client not initialized');
    const bank = await mountBank(normalizeOwner(owner));
    const maxChars = CONFIG.maxMemoryChars || 6000;
    const expected = [];
    for (const mem of await iterMemoryDocs(bank)) {
        const doc = tryMemoryToV2Doc(mem, { maxChars, context: 'Integrity check' });
        if (!doc) continue;
        const { content_hash, envelope_hash } = documentHashes(doc);
        expected.push({ id: doc.id, content_hash, envelope_hash });
    }
    return VDB_CLIENT.integrityCheck(bank.collection, expected, { checkVectors });
}

// Tool name prefix for validation errors — keeps messages consistent.
const TOOL = 'memory';

// Find the nDB _id for a memory by its integer id field (indexed `id`).
async function findNdbIdByMemId(bank, memId) {
    const { results } = await bank.db.find('id', memId);
    return results.length === 0 ? null : results[0]._id;
}

// Every live memory document (`mem_*`); the `_meta` doc is filtered out.
async function iterMemoryDocs(bank) {
    const docs = await bank.db.allSnapshotDocs();
    return docs.filter(d => typeof d._id === 'string' && d._id.startsWith('mem_'));
}

// Read the _meta document id (created on first run).
async function getMetaDoc(bank) {
    if (bank.metaId) {
        const doc = await bank.db.get(bank.metaId);
        if (!doc) throw new Error(`memory _meta document ${bank.metaId} disappeared from db "${bank.dbName}"`);
        return doc;
    }
    const { results } = await bank.db.query({
        filter: { id: { $exists: false } },
        fields: ['_id', 'nextId'],
        limit: 1000,
    });
    const meta = results.find(d => typeof d._id === 'string' && d._id.startsWith('_meta'));
    if (!meta) throw new Error(`memory _meta document not found in db "${bank.dbName}"`);
    bank.metaId = meta._id;
    return meta;
}

async function incrementNextId(bank) {
    const meta = await getMetaDoc(bank);
    if (typeof meta.nextId !== 'number') {
        throw new Error(`memory _meta document ${meta._id} has no numeric nextId (got ${JSON.stringify(meta.nextId)})`);
    }
    await bank.db.patch(meta._id, [{ op: 'set', path: 'nextId', value: meta.nextId + 1 }]);
    return meta.nextId;
}

// ── Init / Shutdown ──────────────────────────────────────────────────

export async function init(context) {
    GATEWAY = context.gateway;
    CONFIG = context.config?.agents?.memory || {};

    CONFIG.dbName = CONFIG.dbName || context.config?.ndb?.dbs?.memories;
    NDB_URL = CONFIG.ndbUrl || context.config?.ndb.serviceUrl;
    if (!NDB_URL) throw new Error('memory.init: no ndb service URL — set config.ndb.serviceUrl (agents.memory.ndbUrl overrides)');
    if (!CONFIG.dbName) throw new Error('memory.init: no memories database name — set config.ndb.dbs.memories (agents.memory.dbName overrides)');
    // The owner of every call that names none (VS Code, scripts, REST). The
    // existing store becomes this owner's bank untouched.
    DEFAULT_OWNER = normalizeOwnerValue(CONFIG.defaultOwner ?? 'herrbasan');
    if (DEFAULT_OWNER === null) throw new Error('memory.init: agents.memory.defaultOwner must be a non-empty owner name');

    NDB_CLIENT = createNdbClient(NDB_URL);
    const health = await NDB_CLIENT.health();
    if (!health?.ok) throw new Error(`memory.init: ndb serve at ${NDB_URL} reported unhealthy: ${JSON.stringify(health)}`);

    // Get the VDB agent (owns the nvdb serve HTTP client)
    VDB_AGENT = context.agents?.get('vdb');
    if (VDB_AGENT?.enabled && VDB_AGENT.client) {
        VDB_CLIENT = VDB_AGENT.client;
        PRINCIPALS = VDB_AGENT.principals || PRINCIPALS;
        MODEL_VERSION = VDB_AGENT.modelVersion || MODEL_VERSION;
        EMBED_PATH = VDB_AGENT.embeddingPath || EMBED_PATH;
        FUZZY_EDITS = VDB_AGENT.fuzzyEdits ?? FUZZY_EDITS;
        RERANKER_LOADED = Boolean(VDB_AGENT.rerankerLoaded);
        HYBRID = VDB_AGENT.hybrid || HYBRID;
        RERANK = VDB_AGENT.rerank || RERANK;
        RELEVANCE_FLOOR = VDB_AGENT.relevanceFloor ?? RELEVANCE_FLOOR;

        const syncStats = await syncMemoryIndex();
        logger.info(
            `[Memory] Index sync: ${syncStats.mode}${syncStats.reason ? ` (${syncStats.reason})` : ''} — ` +
            `${syncStats.upserted} upserted, ${syncStats.deleted} deleted, ${syncStats.skipped ?? 0} skipped, watermark seq ${syncStats.syncedSeq}`,
            null,
            'Memory'
        );
    } else {
        VDB_CLIENT = null;
        logger.warn('[Memory] VDB agent not available — recall will degrade to recency', null, 'Memory');
    }

    const defaultBank = await mountBank(DEFAULT_OWNER);

    const memCount = (await defaultBank.db.query({ filter: { id: { $exists: true } }, limit: 1 })).total;
    logger.info(`[Memory] Initialized: ${memCount} memories in ndb serve db "${defaultBank.dbName}" at ${NDB_URL} (default owner: ${DEFAULT_OWNER})`, null, 'Memory');

    // Out-of-band ndb writes (restores, other clients, a dreaming-side patch)
    // never pass through the write-through path — a light catch-up keeps the
    // index honest without a full scan.
    if (SYNC_TIMER) {
        clearInterval(SYNC_TIMER);
        SYNC_TIMER = null;
    }
    if (VDB_CLIENT) {
        const minutes = CONFIG.syncIntervalMinutes ?? DEFAULT_SYNC_INTERVAL_MINUTES;
        if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) {
            throw new Error(`memory.init: agents.memory.syncIntervalMinutes must be a non-negative number (got ${String(minutes)})`);
        }
        if (minutes > 0) {
            SYNC_TIMER = setInterval(() => {
                for (const bank of banks.values()) {
                    syncMemoryIndex({ owner: bank.owner }).catch(err => {
                        logger.error(`[Memory] Periodic index sync failed [${bank.owner}]: ${err.message}`, null, 'Memory');
                    });
                }
            }, minutes * 60_000);
            if (typeof SYNC_TIMER.unref === 'function') SYNC_TIMER.unref();
        }
    }

    return {
        // Dreaming agent compatibility: async iter() over every memory doc.
        owners: () => [...banks.keys()],
        defaultOwner: () => DEFAULT_OWNER,
        resolveOwner: (value) => normalizeOwner(value),
        forOwner: async (owner) => {
            const bank = await mountBank(normalizeOwner(owner));
            return {
                owner: bank.owner,
                mapPath: mapPathFor(bank),
                memories: {
                    iter: () => iterMemoryDocs(bank),
                    get: async (memId) => {
                        const ndbId = await findNdbIdByMemId(bank, memId);
                        return ndbId ? await bank.db.get(ndbId) : null;
                    },
                    count: async () => (await bank.db.query({ filter: { id: { $exists: true } }, limit: 1 })).total,
                    pendingEmbedCount: async () => (await findPendingMemories(bank)).length,
                    recent: async ({ limit = 10, category = null, excludeCategory = null } = {}) => {
                        const filter = category
                            ? { id: { $exists: true }, category: { $eq: category } }
                            : { id: { $exists: true } };
                        const fields = ['_id', 'id', 'category', 'confidence', 'description', 'timestamp'];
                        const fetchLimit = excludeCategory ? Math.min(limit * 3 + 10, MEMORY_PAGE_SIZE) : limit;
                        const page = await bank.db.query({
                            filter,
                            sort: { field: 'id', dir: 'desc' },
                            offset: 0,
                            limit: fetchLimit,
                            fields,
                        });
                        const items = excludeCategory
                            ? page.results.filter(m => m.category !== excludeCategory).slice(0, limit)
                            : page.results;
                        return { total: page.total, items };
                    },
                    recall: (args, ctx = {}) => memory_recall(args, { gateway: GATEWAY, ...ctx, owner: bank.owner }),
                },
            };
        },
        syncMemoryIndex,
        syncMemories,
        integrityCheck: memoryIntegrityCheck,
    };
}

export async function shutdown() {
    if (SYNC_TIMER) {
        clearInterval(SYNC_TIMER);
        SYNC_TIMER = null;
    }
    for (const bank of banks.values()) await bank.db.flush();
}

// ── Tool: memory_store ───────────────────────────────────────────────

export async function memory_store(args, context) {
    const { gateway } = context;
    requireFields(args, ['description'], `${TOOL}.store`);
    const description = requireDescription(args.description ?? args.text, `${TOOL}.store`);
    const bank = await bankFor(context);
    const category = args.category || 'notes';
    const confidence = args.confidence ?? 0.5;
    const { data } = args;
    const now = new Date().toISOString();

    // nextId is a read/patch counter, so parallel handlers must not interleave
    // allocation and insertion or they can persist different docs with one public id.
    const write = bank.writeQueue.then(async () => {
        const memId = await incrementNextId(bank);
        const doc = {
            id: memId,
            description,
            category,
            confidence: Math.max(0, Math.min(1, confidence)),
            timestamp: now,
            embedStatus: 'pending'
        };
        if (data) doc.data = data;

        const { id: ndbId, seq: writeSeq } = await bank.db.insert(doc, { prefix: 'mem' });
        return { memId, doc, ndbId, writeSeq };
    });
    // A rejected write must reject its caller without poisoning later stores.
    bank.writeQueue = write.then(() => undefined, () => undefined);
    const { memId, doc, ndbId, writeSeq } = await write;
    await bank.db.flush();

    const storedDoc = { _id: ndbId, ...doc };
    await upsertAndAttachMemory(bank, gateway, storedDoc, { background: true });
    await advanceWatermarkAfterWrite(bank, writeSeq);

    const totalCount = (await bank.db.query({ filter: { id: { $exists: true } }, limit: 1 })).total;

    return {
        content: [{ type: 'text', text: `✓ #${memId} [${category}] stored (${totalCount} memories total). Indexed in nvdb serve; embedding runs in background.` }]
    };
}

export { memory_store as memory_remember };

// ── Tool: memory_recall ──────────────────────────────────────────────

const SCORE_FLOOR = 0.35;

function formatRecall(ranked, limit) {
    const top = ranked.slice(0, limit);
    const also = ranked.slice(limit).filter(m => typeof m.score === 'number' && Number.isFinite(m.score) && m.score >= SCORE_FLOOR);
    if (!top.length) {
        return 'No memories found. This topic is new — consider storing insights with memory_store as you learn.';
    }
    const results = top.map(m => {
        const conf = m.confidence ?? 0.5;
        const hasData = m.data ? ' [has data]' : '';
        const lanes = [
            m.vectorRank != null ? `vec#${m.vectorRank}` : null,
            m.lexicalRank != null ? `lex#${m.lexicalRank}` : null,
        ].filter(Boolean).join('/');
        const laneTag = lanes ? ` (${lanes})` : '';
        return `[#${m.id}] [${m.category}] ${formatRelevance(m.score)}${laneTag} conf:${conf.toFixed(1)}${hasData}\n${m.description}`;
    }).join('\n\n');
    let summary = '';
    if (also.length > 0) {
        const lines = also.map(m =>
            `#${m.id} [${m.category}] ${formatRelevance(m.score)}`
        ).join('  ');
        summary = `\n\n--- also found ---\n${lines}`;
    }
    const header = also.length > 0
        ? `Found ${ranked.length} memories (showing top ${top.length} with details):`
        : `Found ${top.length} memories:`;
    return `${header}\n\n${results}${summary}`;
}

export async function memory_recall(args, context) {
    const bank = await bankFor(context);
    const { gateway, progress } = context;
    const { query, limit = 5, category, search = null } = args;
    const pr = createProgressReporter(progress);
    const t0 = performance.now();
    const options = resolveRecallOptions(search, query);
    const mode = describeSearchOptions(options);

    const maxChars = CONFIG.maxMemoryChars || 6000;
    const safeQuery = query.length > maxChars ? query.slice(0, maxChars) : query;

    if (!VDB_CLIENT) {
        const fallback = await bank.db.query({
            filter: category
                ? { id: { $exists: true }, category: { $eq: category } }
                : { id: { $exists: true } },
            sort: { field: 'id', dir: 'desc' },
            limit,
        });
        const recent = fallback.results;
        const tookMs = serializeSearchTiming({ totalMs: performance.now() - t0 }).tookMs;
        pr.done('Search complete');
        if (!recent.length) {
            return {
                content: [{ type: 'text', text: 'No memories found. This topic is new — consider storing insights with memory_store as you learn.' }],
                tookMs
            };
        }
        const results = recent.map(m => {
            const conf = m.confidence ?? 0.5;
            const hasData = m.data ? ' [has data]' : '';
            return `[#${m.id}] [${m.category}] conf:${conf.toFixed(1)}${hasData}\n${m.description}`;
        }).join('\n\n');
        return {
            content: [{ type: 'text', text: `⚠ Semantic search unavailable (nvdb serve not connected) — returning ${recent.length} most recent memories:\n\n${results}` }],
            tookMs
        };
    }

    let queryVector = null;
    let denseActive = options.dense;
    let embedNotice = '';
    let embedMs = null;
    if (options.dense) {
        pr.set('Embedding query...', 20, true);
        try {
            const formatted = VDB_AGENT?.formatQueryForEmbedding
                ? VDB_AGENT.formatQueryForEmbedding(safeQuery)
                : safeQuery;
            const embedStart = performance.now();
            queryVector = await gateway.embed(formatted, { path: EMBED_PATH });
            embedMs = performance.now() - embedStart;
        } catch (err) {
            const embedError = err.message || String(err);
            logger.warn(`[Memory] recall query embed failed: ${embedError} — running lexical-only`, null, 'Memory');
            if (!options.lexical) {
                throw new Error(`memory_recall: dense-only requested but query embedding failed: ${embedError}`);
            }
            denseActive = false;
            embedNotice = `⚠ Dense embed failed (${embedError}) — lexical lane only\n`;
        }
    }

    pr.set('Searching memory index...', 50);
    const effectiveShortlist = search?.shortlist !== undefined
        ? options.shortlist
        : Math.max(limit, options.shortlist);
    const fetchK = Math.max(limit * 3, options.rerank ? effectiveShortlist : limit, 20);
    const hybridQuery = {
        lexical: {
            text: safeQuery,
            top_k: fetchK,
            principals: PRINCIPALS,
            fuzzy_edits: FUZZY_EDITS,
            explain: false,
            group_by_parent: options.diversity ? { max_per_parent: options.maxPerDocument } : null,
            filters: category
                ? { promoted: [{ field: 'category', op: 'eq', value: category }] }
                : {},
        },
        query_vector: queryVector,
        dense: denseActive,
        lexical_enabled: options.lexical,
        candidate_k: options.candidateK,
        rrf_k: options.rrfK,
        lexical_weight: options.lexicalWeight,
        vector_weight: options.vectorWeight,
    };

    const searchStart = performance.now();
    const res = await VDB_CLIENT.hybridSearch(bank.collection, hybridQuery);
    const searchMs = Number.isFinite(res.took_ms) ? res.took_ms : performance.now() - searchStart;
    const rawHits = res.hits || [];
    let rerankMs = null;
    const currentTiming = () => serializeSearchTiming({ totalMs: performance.now() - t0, embedMs, searchMs, rerankMs });

    // Hydrate from the authoritative store in ONE mget round-trip; drop
    // tombstoned/missing docs before Level-2.
    const liveHits = [];
    const docsById = new Map();
    const textsById = {};
    const hitIds = [...new Set(rawHits.map(h => h.hit.id))];
    const { docs: hitDocs } = await bank.db.mget(hitIds);
    for (const h of rawHits) {
        const doc = hitDocs[h.hit.id];
        if (!doc || !doc._id?.startsWith('mem_')) continue;
        if (category && doc.category !== category) continue;
        liveHits.push(h);
        docsById.set(h.hit.id, doc);
        textsById[h.hit.id] = memoryVectorInput(doc.description || '', doc.data, maxChars);
    }

    if (liveHits.length === 0) {
        const timing = currentTiming();
        pr.done('Search complete');
        return {
            content: [{ type: 'text', text: `mode: ${mode} | ${timing.text}\n${embedNotice}No memories found. This topic is new — consider storing insights with memory_store as you learn.` }],
            tookMs: timing.tookMs
        };
    }

    let ranked = [];
    if (options.rerank) {
        pr.set('Reranking results...', 75);
        const rerankStart = performance.now();
        const l2 = await VDB_CLIENT.level2(bank.collection, {
            query_text: safeQuery,
            principals: PRINCIPALS,
            hits: liveHits,
            texts: textsById,
            shortlist: effectiveShortlist,
            rerank_weight: options.rerankWeight,
            relevance_floor: RELEVANCE_FLOOR,
        });
        rerankMs = Number.isFinite(l2.took_ms) ? l2.took_ms : performance.now() - rerankStart;
        for (const item of l2.hits || []) {
            const h = item.hybrid;
            const doc = docsById.get(h.hit.id);
            if (!doc) continue;
            ranked.push({
                ...doc,
                score: item.rerank_score ?? null,
                rerankScore: item.rerank_score ?? null,
                rrfScore: h.rrf_score,
                lexicalRank: h.lexical_rank ?? null,
                vectorRank: h.vector_rank ?? null,
            });
        }
        if (l2.rejected) {
            const best = typeof l2.best_rerank_score === 'number' ? l2.best_rerank_score : 0;
            const lines = ranked.slice(0, 5).map((m, i) =>
                `  ${i + 1}. [#${m.id}] [${m.category}] relevance ${formatRelevance(m.rerankScore)}`
            ).join('\n');
            const timing = currentTiming();
            pr.done('No relevant memories');
            logger.info(`[Memory] rejected: best rerank ${best.toFixed(4)} < floor ${RELEVANCE_FLOOR} for "${safeQuery}"`, null, 'Memory');
            return {
                content: [{
                    type: 'text',
                    text: `mode: ${mode} | ${timing.text}\n${embedNotice}No relevant memories: the best cross-encoder score is ${formatRelevance(best)}, below the ${(RELEVANCE_FLOOR * 100).toFixed(1)}% relevance floor.\n`
                        + `The candidates below are low-relevance evidence, not answers:\n${lines}`
                }],
                tookMs: timing.tookMs
            };
        }
    } else {
        for (const h of liveHits) {
            const doc = docsById.get(h.hit.id);
            if (!doc) continue;
            ranked.push({
                ...doc,
                score: null,
                rerankScore: null,
                rrfScore: h.rrf_score,
                lexicalRank: h.lexical_rank ?? null,
                vectorRank: h.vector_rank ?? null,
            });
        }
    }

    const timing = currentTiming();
    pr.done('Search complete');
    return {
        content: [{ type: 'text', text: `mode: ${mode} | ${timing.text}\n${embedNotice}${formatRecall(ranked, limit)}` }],
        tookMs: timing.tookMs
    };
}

// ── Tool: memory_get ─────────────────────────────────────────────────

export async function memory_get(args, context) {
    const bank = await bankFor(context);
    const id = requireId(args.id, 'id', `${TOOL}.get`);
    const ndbId = await findNdbIdByMemId(bank, id);

    if (!ndbId) {
        return { content: [{ type: 'text', text: `Memory #${id} not found` }], isError: true };
    }

    const memory = await bank.db.get(ndbId);
    const conf = memory.confidence ?? 0.5;
    let result = `[#${memory.id}] [${memory.category}] conf:${conf.toFixed(1)}\n`;
    result += `Description: ${memory.description}\n`;
    if (memory.data) result += `Data: ${serializeData(memory.data)}\n`;
    result += `Created: ${memory.timestamp}`;

    return { content: [{ type: 'text', text: result }] };
}

// ── Tool: memory_forget ──────────────────────────────────────────────

export async function memory_forget(args, context) {
    const bank = await bankFor(context);
    const id = requireId(args.id, 'id', `${TOOL}.forget`);
    const ndbId = await findNdbIdByMemId(bank, id);

    if (!ndbId) {
        return { content: [{ type: 'text', text: `Memory #${id} not found` }], isError: true };
    }

    const { seq: deleteSeq } = await bank.db.delete(ndbId);
    await bank.db.flush();

    // Also remove from nvdb serve
    if (VDB_CLIENT) {
        await VDB_CLIENT.deleteIds(bank.collection, [ndbId], { commit: true });
        await advanceWatermarkAfterWrite(bank, deleteSeq);
    }

    return { content: [{ type: 'text', text: `✓ Forgot memory #${id}.` }] };
}

// ── Tool: memory_list ────────────────────────────────────────────────

export async function memory_list(args, context) {
    const bank = await bankFor(context);
    const { category, limit, sort, cursor } = args;

    // Fail-fast arg validation
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)) {
        throw new Error(`memory.list: limit must be a positive integer, got: ${limit}`);
    }
    if (sort !== undefined && sort !== 'newest' && sort !== 'oldest') {
        throw new Error(`memory.list: sort must be "newest" or "oldest", got: ${sort}`);
    }
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor)) {
        throw new Error(`memory.list: cursor must be a non-empty string, got: ${cursor}`);
    }

    // Memory IDs are monotonic (getNextId) — ID order IS chronological order.
    // Default newest-first: the dominant use is "what happened recently"
    // (session-start ritual), and full-store dumps don't care about order.
    const order = sort ?? 'newest';
    const filter = category
        ? { id: { $exists: true }, category: { $eq: category } }
        : { id: { $exists: true } };
    const sortSpec = { field: 'id', dir: order === 'oldest' ? 'asc' : 'desc' };
    const fields = ['_id', 'id', 'category', 'confidence', 'description', 'data'];

    const page = await bank.db.query({ filter, sort: sortSpec, offset: 0, limit: limit ?? MEMORY_PAGE_SIZE, fields, cursor: cursor ?? null });
    const total = page.total;
    if (!total) {
        return { content: [{ type: 'text', text: 'No memories found. Memory is empty or no match for this category.' }] };
    }

    // Cursor mode (issue #92): caller-driven browsing — return exactly one page
    // plus the next cursor. Without a cursor the legacy behaviour holds: no
    // limit pages through everything without one unbounded response.
    let shown = page.results;
    if (cursor && shown.length === 0) {
        return { content: [{ type: 'text', text: 'No further memories past this cursor.' }] };
    }
    if (!cursor) {
        while (limit === undefined && shown.length < total) {
            const next = await bank.db.query({ filter, sort: sortSpec, offset: shown.length, limit: MEMORY_PAGE_SIZE, fields });
            if (next.results.length === 0) {
                throw new Error(`memory.list: query returned an empty page at offset ${shown.length} of ${total}`);
            }
            shown = shown.concat(next.results);
        }
    }

    const scope = category ? `category "${category}"` : 'all categories';
    let truncated = '';
    if (shown.length < total) {
        if (page.next_cursor) {
            truncated = `\n\n(next cursor: ${page.next_cursor}\npass as "cursor" for the next page — keep the same category/sort; ${shown.length} this page of ${total} total)`;
        } else if (!cursor) {
            truncated = `\n\n(${shown.length} of ${total} shown — narrow with category, or raise limit)`;
        }
    }
    const header = `${shown.length} memories (${scope}, ${order}-first):`;

    const formatted = shown.map(m => {
        const conf = m.confidence ?? 0.5;
        const hasData = m.data ? ' [has data]' : '';
        return `[#${m.id}] [${m.category}] conf:${conf.toFixed(1)}${hasData} - ${m.description}`;
    }).join('\n');

    return {
        content: [{ type: 'text', text: `${header}\n\n${formatted}${truncated}` }]
    };
}

// ── Tool: memory_update ──────────────────────────────────────────────

export async function memory_update(args, context) {
    const { gateway } = context;
    const id = requireId(args.id, 'id', `${TOOL}.update`);
    const { description, category, confidence, data } = args;
    if (description !== undefined) requireDescription(description, `${TOOL}.update`);
    const bank = await bankFor(context);

    const ndbId = await findNdbIdByMemId(bank, id);
    if (!ndbId) {
        return { content: [{ type: 'text', text: `Memory #${id} not found` }], isError: true };
    }

    const memory = await bank.db.get(ndbId);
    if (!memory) {
        return { content: [{ type: 'text', text: `Memory #${id} not found` }], isError: true };
    }
    const textChanged = (description && description !== memory.description) || (data !== undefined && data !== memory.data);

    // One atomic PATCH: nDB applies the whole batch as a single journal record,
    // or refuses it entirely if any path fails to resolve.
    const ops = [];
    if (description) ops.push({ op: 'set', path: 'description', value: description });
    if (category) ops.push({ op: 'set', path: 'category', value: category });
    if (confidence !== undefined) ops.push({ op: 'set', path: 'confidence', value: Math.max(0, Math.min(1, confidence)) });
    if (data !== undefined) {
        if (data === null) {
            // `remove` on a missing path aborts the batch — only emit it when the key exists.
            if ('data' in memory) ops.push({ op: 'remove', path: 'data' });
        } else {
            ops.push({ op: 'set', path: 'data', value: data });
        }
    }
    ops.push({ op: 'set', path: 'timestamp', value: new Date().toISOString() });
    if (textChanged) ops.push({ op: 'set', path: 'embedStatus', value: 'pending' });

    const { doc: updated, seq: writeSeq } = await bank.db.patch(ndbId, ops);
    await bank.db.flush();
    if (VDB_CLIENT && updated) {
        if (textChanged) {
            await upsertAndAttachMemory(bank, gateway, updated, { background: true });
        } else {
            // Metadata/category-only edit: upsert keeps existing content_hash vector intact!
            const maxChars = CONFIG.maxMemoryChars || 6000;
            await VDB_CLIENT.upsert(bank.collection, [memoryToV2Doc(updated, { maxChars, principals: PRINCIPALS })], { commit: true });
        }
        await advanceWatermarkAfterWrite(bank, writeSeq);
    }

    return {
        content: [{ type: 'text', text: `Updated #${id}. Use memory_recall to verify.` }]
    };
}

// ── Self-heal: re-embed memories missing vectors in nvdb serve ───────

async function findPendingMemories(bank) {
    const { results } = await bank.db.find('embedStatus', 'pending');
    return results.filter(d => typeof d._id === 'string' && d._id.startsWith('mem_'));
}

async function memoryEmbedHeal(bank, context, batchLimit = 10, onProgress = null) {
    const { gateway } = context;
    if (!gateway) return { healed: 0, remaining: 0, skipped: 'no gateway' };
    if (!VDB_CLIENT) return { healed: 0, remaining: 0, skipped: 'no nvdb serve client' };

    const pendingRes = await VDB_CLIENT.pendingEmbeddings(bank.collection, batchLimit);
    const pending = pendingRes.pending || [];
    if (pending.length === 0) return { healed: 0, remaining: 0 };

    const maxChars = CONFIG.maxMemoryChars || 6000;
    let healed = 0;
    for (let i = 0; i < pending.length; i++) {
        const item = pending[i];
        const m = await bank.db.get(item.id);
        if (!m || !m._id?.startsWith('mem_')) continue;
        try {
            const vector = await embedText(gateway, m.description, m.data, maxChars, { background: true });
            await VDB_CLIENT.attachVectors(bank.collection, [{
                id: item.id,
                content_hash: item.content_hash,
                model_version: MODEL_VERSION,
                vector,
            }]);
            await bank.db.patch(m._id, [
                { op: 'set', path: 'embedStatus', value: 'embedded' },
                { op: 'set', path: 'embedError', value: null },
            ]);
            healed++;
        } catch (err) {
            if (err.status === 409 && err.code === 'stale_vector_cas') {
                logger.warn(`[Memory] heal stale CAS for #${m.id} — skipping`, null, 'Memory');
                continue;
            }
            logger.warn(`[Memory] heal of #${m.id} failed: ${err.message || 'embed failed'} — left pending`, null, 'Memory');
            await bank.db.patch(m._id, [{ op: 'set', path: 'embedError', value: err.message || 'embed failed' }]);
            break;
        }
        if (onProgress) onProgress(i + 1, pending.length, `Re-embedding memory #${m.id} (${i + 1}/${pending.length})`);
    }
    if (healed > 0) await bank.db.flush();
    const after = await VDB_CLIENT.pendingEmbeddings(bank.collection, 1);
    return { healed, remaining: after.count > 0 ? pending.length - healed : 0 };
}

export async function memory_embed_heal(args, context) {
    const bank = await bankFor(context);
    const pr = createProgressReporter(context?.progress);
    const result = await memoryEmbedHeal(bank, context, args?.batchLimit || 50, (done, total, msg) => pr.step(done, total, msg));
    pr.done(`Embed heal finished: ${result.healed} re-embedded, ${result.remaining} still pending`);
    return {
        content: [{ type: 'text', text: `Embed heal: ${result.healed} re-embedded, ${result.remaining} still pending${result.skipped ? ` (${result.skipped})` : ''}.` }]
    };
}

// ── Tool: memory_overview ────────────────────────────────────────────

function momentumArrow(momentum) {
    if (!momentum) return '';
    const delta = typeof momentum === 'object' ? momentum.delta : momentum;
    if (delta > 1) return ' ↗';
    if (delta < -1) return ' ↘';
    return '';
}

function nodeLabel(n) {
    if (n.state === 'title') return n.title || `#${n.id}`;
    return n.summary || n.title || `#${n.id}`;
}

// Summary-tier bounds. The summary is the cheap orientation pass — it must stay
// small enough to avoid client pagination. Deep detail is behind recall/full.
// (Issue #14: 242KB summary at 1177 nodes / 2036 bridges was defeating the purpose.)
const SUMMARY = {
    clusterDescChars: 160, // cluster teaser length — descs otherwise read like node summaries
    maxClusters: 20,       // max cluster lines in summary (by hub score desc)
    maxBridges: 20,        // max bridge lines, then a …and N more pointer
};

function truncate(s, max) {
    if (!s) return s;
    return s.length <= max ? s : s.slice(0, max).trimEnd() + '…';
}

export async function memory_overview(args, context) {
    const bank = await bankFor(context);
    const { format = 'summary' } = args;
    const mapPath = mapPathFor(bank);

    // Self-heal trigger: session start is the natural cadence. Fire in the
    // background (rate-limited to 1 pass/min, 10 embeddings per pass).
    const pendingEmbedCount = (await findPendingMemories(bank)).length;
    if (pendingEmbedCount > 0 && Date.now() - bank.lastHealAt > 60000) {
        bank.lastHealAt = Date.now();
        memoryEmbedHeal(bank, context, 10).catch(() => {});
    }

    if (!existsSync(mapPath)) {
        return { content: [{ type: 'text', text: 'No knowledge map available yet. It is generated automatically every 15 minutes, or run dream_generate to create one now.' }] };
    }

    const map = JSON.parse(readFileSync(mapPath, 'utf-8'));
    const lines = [`[Your Knowledge — generated ${map.meta?.generated_at || 'unknown'}]`];
    const memCount = (await bank.db.query({ filter: { id: { $exists: true } }, limit: 1 })).total;
    const nodeCount = map.nodes?.length || 0;

    if (pendingEmbedCount > 0) {
        lines.push(`⚠ ${pendingEmbedCount} ${pendingEmbedCount === 1 ? 'memory' : 'memories'} pending re-embed (stored during provider outage) — self-heal running in background.\n`);
    }

    // TL;DR
    const tldrParts = [];
    if (map.clusters?.length) {
        const topClusters = [...map.clusters].sort((a, b) => {
            const aScore = map.nodes?.find(n => n.id === a.hub_id)?.score || 0;
            const bScore = map.nodes?.find(n => n.id === b.hub_id)?.score || 0;
            return bScore - aScore;
        }).slice(0, 3);
        tldrParts.push(`focused on ${topClusters.map(c => c.name).join(', ')}`);
    }
    if (map.bridges?.length) tldrParts.push(`${map.bridges.length} active bridges between topics`);
    if (tldrParts.length) lines.push(`**TL;DR**: You're ${tldrParts.join(' with ')}.\n`);

    // Dreamer self-audit
    if (map.meta?.dreamer_reflection) {
        lines.push(`> ${map.meta.dreamer_reflection}\n`);
    }

    // Delta
    const delta = map.meta?.delta;
    if (delta) {
        const parts = [];
        if (delta.new_connections?.length) parts.push(`${delta.new_connections.length} new connections`);
        if (delta.surging_nodes?.length) parts.push(`${delta.surging_nodes.length} surging ↗`);
        if (delta.decayed_nodes?.length) {
            const fadingLabels = delta.decayed_nodes.map(id => {
                const n = map.nodes?.find(n => n.id === id);
                return `#${id}${n ? ` ${nodeLabel(n)}` : ''}`;
            });
            parts.push(`${delta.decayed_nodes.length} fading ↘ (${fadingLabels.join(', ')})`);
        }
        if (delta.promoted?.length) parts.push(`${delta.promoted.length} promoted`);
        if (delta.demoted?.length) parts.push(`${delta.demoted.length} demoted`);
        if (delta.compressed_to_summary?.length) parts.push(`${delta.compressed_to_summary.length} compressed to summary`);
        if (delta.compressed_to_title?.length) parts.push(`${delta.compressed_to_title.length} compressed to title`);
        if (parts.length) lines.push(`Since last dream: ${parts.join(', ')}\n`);
    }

    lines.push(`${nodeCount} nodes covering ${memCount} memories\n`);

    // Lighter tier: clusters only (names + hub + counts). All a session start
    // needs to pick a recall query. No bridges, no top-nodes, no node detail.
    if (format === 'clusters') {
        if (map.clusters?.length) {
            lines.push('## Clusters');
            for (const c of map.clusters) {
                if (c.id === 'c_between') continue; // covered by The Between via recall
                const cNodes = map.nodes?.filter(n => n.cluster_id === c.id) || [];
                lines.push(`- **${c.name}** (${cNodes.length} nodes) [hub: #${c.hub_id}]`);
            }
            lines.push('');
        }
        lines.push(`Use format: 'summary' for bridges and top nodes, 'full' for all ${nodeCount} nodes with details.`);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
    }

    // The Between — dedicated second-person section (spec: the section being
    // *addressed to the instance* is what makes the region inherited, not
    // merely listed). Top-N capped; recall is the paid path for detail.
    const betweenNodes = (map.nodes || []).filter(n => n.category === 'the-between');
    if (betweenNodes.length > 0) {
        const top = [...betweenNodes].sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 5);
        lines.push('## The Between — your side (the partner\'s log)');
        for (const n of top) {
            lines.push(`- #${n.id} ${n.state === 'title' ? '(title-only — recall for detail)' : n.summary}`);
        }
        if (betweenNodes.length > top.length) {
            lines.push(`…and ${betweenNodes.length - top.length} more — use memory_recall (category: the-between) for the full log.`);
        }
        lines.push('');
    }

    // Clusters — descs truncated to teaser length, capped by hub score.
    if (map.clusters?.length) {
        // The between has its own section above — don't double-list it.
        const listedClusters = map.clusters.filter(c => c.id !== 'c_between');
        const scored = listedClusters.map(c => ({
            c,
            score: map.nodes?.find(n => n.id === c.hub_id)?.score || 0,
        })).sort((a, b) => b.score - a.score);
        for (const { c } of scored.slice(0, SUMMARY.maxClusters)) {
            const cNodes = map.nodes?.filter(n => n.cluster_id === c.id) || [];
            lines.push(`- **${c.name}** (${cNodes.length} nodes): ${truncate(c.desc, SUMMARY.clusterDescChars)} [hub: #${c.hub_id}]`);
        }
        if (scored.length > SUMMARY.maxClusters) {
            lines.push(`…and ${scored.length - SUMMARY.maxClusters} more clusters — use format: 'clusters' or 'full' to list them.`);
        }
        lines.push('');
    }

    // Bridges — capped; recall is the paid path for detail. Same elision pattern
    // as The Between. Sorted by the endpoint nodes' score (bridges carry no weight).
    if (map.bridges?.length) {
        lines.push('## Cross-Cluster Bridges');
        const scoreOf = (id) => map.nodes?.find(n => n.id === id)?.score || 0;
        const scored = [...map.bridges]
            .map(b => ({ b, s: Math.max(scoreOf(b.from_id), scoreOf(b.to_id)) }))
            .sort((a, b) => b.s - a.s);
        for (const { b } of scored.slice(0, SUMMARY.maxBridges)) {
            lines.push(`- #${b.from_id} ↔ #${b.to_id}: ${b.reason}`);
        }
        if (scored.length > SUMMARY.maxBridges) {
            lines.push(`…and ${scored.length - SUMMARY.maxBridges} more — use memory_recall to explore specific topics.`);
        }
        lines.push('');
    }

    // Wildcards
    if (map.wildcards?.length) {
        lines.push('## Wildcards');
        for (const w of map.wildcards) {
            const n = map.nodes?.find(n => n.id === w.id);
            lines.push(`- #${w.id} [${n?.category || '?'}] ${w.summary || nodeLabel(n)} (${w.reason})`);
        }
        lines.push('');
    }

    // Nodes
    if (map.nodes?.length) {
        if (format === 'full') {
            lines.push('## All Nodes');
            const byCluster = {};
            const unclustered = [];
            for (const n of map.nodes) {
                if (n.cluster_id) (byCluster[n.cluster_id] ??= []).push(n);
                else unclustered.push(n);
            }
            for (const [cid, nodes] of Object.entries(byCluster)) {
                const cluster = map.clusters?.find(c => c.id === cid);
                lines.push(`[${cluster?.name || cid}]`);
                for (const n of nodes) {
                    const bridge = n.is_bridge ? ' ★bridge' : '';
                    const arrow = momentumArrow(n.momentum);
                    if (n.state === 'title') {
                        lines.push(`  #${n.id} [${n.category}] (title-only)${bridge}${arrow}`);
                    } else {
                        lines.push(`  #${n.id} [${n.category}] ${nodeLabel(n)} (score:${n.score?.toFixed(2)})${bridge}${arrow}`);
                    }
                }
            }
            if (unclustered.length) {
                lines.push('[unclustered]');
                for (const n of unclustered) {
                    lines.push(`  #${n.id} [${n.category}] ${nodeLabel(n)}`);
                }
            }
        } else {
            lines.push('## Top Nodes by Cluster');
            const byCluster = {};
            for (const n of map.nodes) {
                if (n.cluster_id) (byCluster[n.cluster_id] ??= []).push(n);
            }
            for (const [cid, nodes] of Object.entries(byCluster)) {
                if (cid === 'c_between') continue; // dedicated The-Between section above
                const cluster = map.clusters?.find(c => c.id === cid);
                const top = nodes.sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 5);
                lines.push(`[${cluster?.name || cid}]`);
                for (const n of top) {
                    const arrow = momentumArrow(n.momentum);
                    // Summary tier: truncate the node's prose — full text lives in
                    // the 'full' tier and memory_recall. Prevents the 5×N nodes
                    // section from re-bloating the summary past pagination.
                    lines.push(`  #${n.id} [${n.category}] ${truncate(nodeLabel(n), SUMMARY.clusterDescChars)} (score:${n.score?.toFixed(2)})${arrow}`);
                }
            }
            lines.push('');
            lines.push(`Use format: 'full' to see all ${nodeCount} nodes with details.`);
        }
    }

    // Recall directive
    if (map.meta?.coverage_cutoff) {
        lines.push(`\n[Memories after ${map.meta.coverage_cutoff} are not yet mapped — use memory_recall to find recent memories.]`);
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
}

// ── Tools: memory_links + memory_cluster (issue #92) ─────────────────
//
// Browsing APIs over the dream map. Recall answers "find something like
// this"; these answer "what surrounds this". Node ids in the map ARE memory
// ids; coverage ends at meta.coverage_cutoff (the dream runs every 15 min).

function loadDreamMap(bank) {
    const mapPath = mapPathFor(bank);
    if (!existsSync(mapPath)) {
        return { content: [{ type: 'text', text: 'No knowledge map available yet. It is generated automatically every 15 minutes, or run dream_generate to create one now.' }] };
    }
    return { map: JSON.parse(readFileSync(mapPath, 'utf-8')) };
}

function shortNodeLabel(n) {
    return truncate(nodeLabel(n), 120);
}

function nodeMarkers(n) {
    return `${n.is_bridge ? ' ★bridge' : ''}${momentumArrow(n.momentum)}`;
}

function validatePositiveInt(tool, name, value) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)) {
        throw new Error(`${tool}: ${name} must be a positive integer, got: ${value}`);
    }
}

export async function memory_links(args, context) {
    const bank = await bankFor(context);
    const { id, limit } = args;
    requireId(id, 'id', 'memory.links');
    validatePositiveInt('memory.links', 'limit', limit);
    const cap = limit ?? 40;

    const loaded = loadDreamMap(bank);
    if (loaded.content) return loaded;
    const map = loaded.map;

    const node = map.nodes?.find(n => n.id === id);
    const cutoff = map.meta?.coverage_cutoff || map.meta?.generated_at || 'unknown';
    if (!node) {
        return { content: [{ type: 'text', text: `#${id} is not in the dream map (coverage cutoff ${cutoff}). It may be newer than the last dream or no longer mapped — use memory_recall to reach it semantically.` }] };
    }

    const byId = new Map((map.nodes || []).map(n => [n.id, n]));
    const clusterName = (n) => map.clusters?.find(c => c.id === n?.cluster_id)?.name || n?.cluster_id || null;

    const lines = [];
    lines.push(`[#${id}] ${shortNodeLabel(node)}`);
    lines.push(`state: ${node.state} · score: ${node.score ?? '—'}${node.type ? ` · type: ${node.type}` : ''}${nodeMarkers(node)}`);
    const cl = clusterName(node);
    if (cl) lines.push(`cluster: ${cl}`);
    lines.push('');

    const connIds = Array.isArray(node.connections) ? node.connections : [];
    if (connIds.length) {
        const resolved = connIds.map(cid => byId.get(cid)).filter(Boolean)
            .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        const unmapped = connIds.length - resolved.length;
        lines.push(`Connections (${connIds.length}):`);
        for (const n of resolved.slice(0, cap)) {
            const c = clusterName(n);
            lines.push(`→ #${n.id} [${n.state}${c ? `, ${c}` : ''}] ${shortNodeLabel(n)}`);
        }
        if (resolved.length > cap) lines.push(`…and ${resolved.length - cap} more (raise limit)`);
        if (unmapped > 0) lines.push(`(${unmapped} connected ids not in the map)`);
        lines.push('');
    }

    const backlinks = (map.nodes || []).filter(n => n.id !== id && Array.isArray(n.connections) && n.connections.includes(id));
    if (backlinks.length) {
        backlinks.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        lines.push(`Backlinks (${backlinks.length}):`);
        for (const n of backlinks.slice(0, cap)) {
            lines.push(`← #${n.id} [${n.state}] ${shortNodeLabel(n)}`);
        }
        if (backlinks.length > cap) lines.push(`…and ${backlinks.length - cap} more (raise limit)`);
        lines.push('');
    }

    const bridges = (map.bridges || []).filter(b => b.from_id === id || b.to_id === id);
    if (bridges.length) {
        lines.push(`Bridges (${bridges.length}):`);
        for (const b of bridges.slice(0, cap)) {
            const dir = b.from_id === id ? `→ #${b.to_id}` : `← #${b.from_id}`;
            lines.push(`${dir}: ${b.reason || '(no reason recorded)'}`);
        }
        if (bridges.length > cap) lines.push(`…and ${bridges.length - cap} more (raise limit)`);
        lines.push('');
    }

    lines.push(`(map coverage cutoff: ${cutoff})`);
    return { content: [{ type: 'text', text: lines.join('\n').replace(/\n+$/, '') }] };
}

export async function memory_cluster(args, context) {
    const bank = await bankFor(context);
    const { cluster, limit, offset, sort } = args;
    if (typeof cluster !== 'string' || !cluster.trim()) {
        throw new Error(`memory.cluster: cluster must be a cluster name or id (from memory.overview), got: ${cluster}`);
    }
    validatePositiveInt('memory.cluster', 'limit', limit);
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0)) {
        throw new Error(`memory.cluster: offset must be a non-negative integer, got: ${offset}`);
    }
    if (sort !== undefined && sort !== 'score' && sort !== 'newest' && sort !== 'oldest') {
        throw new Error(`memory.cluster: sort must be "score", "newest" or "oldest", got: ${sort}`);
    }

    const loaded = loadDreamMap(bank);
    if (loaded.content) return loaded;
    const map = loaded.map;

    const needle = cluster.trim().toLowerCase();
    const c = (map.clusters || []).find(x => (x.id || '').toLowerCase() === needle || (x.name || '').toLowerCase() === needle);
    if (!c) {
        const names = (map.clusters || []).map(x => x.name).slice(0, 25).join(', ');
        const more = (map.clusters?.length || 0) > 25 ? ' …' : '';
        return { content: [{ type: 'text', text: `Unknown cluster "${cluster}". Known clusters: ${names}${more}` }], isError: true };
    }

    const members = (map.nodes || []).filter(n => n.cluster_id === c.id);
    const order = sort ?? 'score';
    if (order === 'score') members.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    else if (order === 'newest') members.sort((a, b) => b.id - a.id);
    else members.sort((a, b) => a.id - b.id);

    const start = offset ?? 0;
    const size = limit ?? 50;
    const page = members.slice(start, start + size);

    const lines = [`[${c.name}] ${members.length} nodes (hub: #${c.hub_id})` + (page.length ? ` — showing ${start + 1}–${start + page.length} (${order}-first)` : ' — empty page')];
    if (c.desc) lines.push(truncate(c.desc, 200));
    lines.push('');
    for (const n of page) {
        lines.push(`[#${n.id}] (${n.state}) ${shortNodeLabel(n)} (score:${n.score?.toFixed(2) ?? '—'})${nodeMarkers(n)}`);
    }
    if (start + page.length < members.length) {
        lines.push(`\n(${members.length - start - page.length} more — offset: ${start + page.length} for the next page)`);
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
}
