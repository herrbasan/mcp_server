// Per-owner memory banks (multi-user MCP).
// Exercises the REAL memory agent against a temp `ndb serve` started with
// --dir so a first-seen owner's database can be created:
//   - two owners never see each other's memories (list / get / recall fallback)
//   - a call without an owner lands on the default owner's bank
//   - the default owner keeps the unprefixed database; others get `<db>_<owner>`
//   - an invalid owner name is refused, never silently defaulted
// Run: node tests/memory-owners.test.mjs
// Exit 0 = all green. Cleans up its temp dir under data/_test/.
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const TMP = join(ROOT, 'data', '_test', 'memory-owners');

process.env.NDB_TEST_RAM = '1';

let pass = 0, fail = 0;
function ok(cond, label, detail = '') {
    if (cond) { pass++; console.log(`  ✓ ${label}`); }
    else { fail++; console.error(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
}
async function throws(fn, label, match) {
    try {
        await fn();
        ok(false, label, 'expected a throw, got none');
    } catch (e) {
        ok(match.test(e.message), label, `message did not match ${match}: "${e.message}"`);
    }
}

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

console.log('── per-owner memory banks (temp nDB --dir, real agent init, no nvdb) ──');
{
    const { startNdbTestServer } = await import('./helpers/ndb-test-server.mjs');
    const { createNdbClient } = await import('../src/lib/ndb-client.js');
    const rootDir = join(TMP, 'ndb');
    const memDir = join(rootDir, 'memories');
    // An empty v1 journal marks the folder as a database for the helper (which
    // migrates it to RAM-first) and for `--dir` (which mounts it).
    mkdirSync(memDir, { recursive: true });
    writeFileSync(join(memDir, 'data.jsonl'), '');

    // --dir mounts every database folder under rootDir (the default owner's
    // store) and is what lets the agent CREATE the second owner's database.
    const ndb = await startNdbTestServer({ rootDir });
    try {
        // The default owner's existing store, seeded before the agent opens it.
        const seederDb = createNdbClient(ndb.url).db('memories');
        await seederDb.insert({ nextId: 2, migratedAt: new Date().toISOString() }, { prefix: '_meta' });
        await seederDb.insert({ id: 1, description: 'dave pre-existing memory', category: 'legacy', confidence: 0.5, timestamp: '2026-11-20T10:00:00Z', embedStatus: 'embedded' }, { prefix: 'mem' });
        await seederDb.flush();

        const memoryAgent = await import('../src/agents/memory/index.js');
        const handle = await memoryAgent.init({
            gateway: null,
            config: { ndb: { serviceUrl: ndb.url, dbs: { memories: 'memories' } }, agents: {} },
            agents: new Map()
        });

        const store = (description, owner) => memoryAgent.memory_store({ description, category: 't' }, { gateway: null, owner });
        const list = async (owner) => (await memoryAgent.memory_list({}, { owner })).content[0].text;
        const recall = async (query, owner) => (await memoryAgent.memory_recall({ query, limit: 10 }, { gateway: null, owner })).content[0].text;
        const descriptions = (text) => [...text.matchAll(/- (.+)$/gm)].map(m => m[1]).join(' | ');

        await store('dave private note', 'herrbasan');
        await store('wife private note', 'wife');
        await store('unowned call note');
        await Promise.all([store('wife second', 'wife'), store('dave second', 'herrbasan')]);

        const dave = descriptions(await list('herrbasan'));
        const wife = descriptions(await list('wife'));
        ok(dave.includes('dave pre-existing memory') && dave.includes('dave private note') && dave.includes('unowned call note'), 'default owner sees its pre-existing + owned + unowned memories', dave);
        ok(!dave.includes('wife'), 'default owner never sees the other owner', dave);
        ok(wife === 'wife second | wife private note' || wife === 'wife private note | wife second', 'other owner sees exactly its own two', wife);

        ok(descriptions(await list()).includes('dave private note') && !descriptions(await list()).includes('wife'), 'call with no owner → default bank');
        ok(descriptions(await list('  HERRBASAN ')).includes('dave private note'), 'owner is normalized (trim + lowercase)');
        ok(descriptions(await list(undefined)).includes('unowned call note'), 'owner: undefined → default bank');

        // Recall without nvdb degrades to recency over the OWNER's bank — the
        // fallback must not leak across banks either.
        const wifeRecall = await recall('anything', 'wife');
        ok(wifeRecall.includes('wife private note') && !wifeRecall.includes('dave'), 'recall fallback stays inside the bank', wifeRecall);

        // Ids are per bank: wife's first memory is #1, not dave's #N+1.
        const w1 = (await memoryAgent.memory_get({ id: 1 }, { owner: 'wife' })).content[0].text;
        const d1 = (await memoryAgent.memory_get({ id: 1 }, { owner: 'herrbasan' })).content[0].text;
        ok(w1.includes('wife private note'), 'id #1 in the other bank is its own first memory', w1.split('\n')[1]);
        ok(d1.includes('dave pre-existing memory'), 'id #1 in the default bank is unchanged', d1.split('\n')[1]);
        const foreign = await memoryAgent.memory_get({ id: 999 }, { owner: 'wife' });
        ok(foreign.isError === true, 'unknown id in a bank is "not found", never a cross-bank hit');

        // Banks and their on-disk names.
        const owners = handle.owners().sort();
        ok(owners.join(',') === 'herrbasan,wife', 'owners() lists every mounted bank', owners.join(','));
        const mounted = (await createNdbClient(ndb.url).health()).dbs.sort();
        ok(mounted.includes('memories') && mounted.includes('memories_wife'), 'default keeps `memories`; the other bank created `memories_wife`', mounted.join(','));
        ok((await (await handle.forOwner('wife')).memories.count()) === 2, 'forOwner().memories.count() is per bank');

        await throws(() => list('bad owner!'), 'invalid owner name throws', /must match/);
        await throws(() => list(42), 'non-string owner throws', /must be a string/);

        try { await memoryAgent.shutdown(); } catch { /* timer cleanup best-effort */ }
    } finally {
        await ndb.stop();
    }
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
