// Runtime verification for issue #92 — memory browsing APIs.
// Exercises the REAL handlers in-process:
//   - memory.list cursor pagination (temp `ndb serve`, real memory agent init)
//   - memory.links / memory.cluster (real dream map, read-only)
// Run: node tests/memory-browse.test.mjs
// Exit 0 = all green. Cleans up its temp dir under data/_test/.
import { mkdirSync, readFileSync, rmSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const TMP = join(ROOT, 'data', '_test', 'memory-browse');

// Cursor pagination is a v3 (RAM-first) contract — v1 databases return
// next_cursor: None and refuse the cursor param. Production memories DB is v3.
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

rmSync(TMP, { recursive: true, force: true });

// ═══════════════════════════════════════════════════════════════
section('#92 memory.list: cursor pagination (temp nDB, real agent init)');
{
    const { startNdbTestServer } = await import('./helpers/ndb-test-server.mjs');
    const { createNdbClient } = await import('../src/lib/ndb-client.js');
    const memDir = join(TMP, 'memory');

    const ndb = await startNdbTestServer({ dbs: [['memories', memDir]] });
    try {
        // Seed BEFORE the agent opens it: _meta + 7 memories, ids 1..7
        const seederDb = createNdbClient(ndb.url).db('memories');
        await seederDb.insert({ nextId: 8, migratedAt: new Date().toISOString() }, { prefix: '_meta' });
        const seeds = [
            { id: 1, description: 'seed one', category: 'seed', confidence: 0.5, timestamp: '2026-11-20T10:00:00Z', embedStatus: 'embedded' },
            { id: 2, description: 'seed two', category: 'seed', confidence: 0.5, timestamp: '2026-11-20T11:00:00Z', embedStatus: 'embedded' },
            { id: 3, description: 'seed three', category: 'other', confidence: 0.5, timestamp: '2026-11-20T12:00:00Z', embedStatus: 'embedded' },
            { id: 4, description: 'seed four', category: 'seed', confidence: 0.5, timestamp: '2026-11-20T13:00:00Z', embedStatus: 'embedded' },
            { id: 5, description: 'seed five', category: 'other', confidence: 0.5, timestamp: '2026-11-20T14:00:00Z', embedStatus: 'embedded' },
            { id: 6, description: 'seed six', category: 'seed', confidence: 0.5, timestamp: '2026-11-20T15:00:00Z', embedStatus: 'embedded' },
            { id: 7, description: 'seed seven', category: 'other', confidence: 0.5, timestamp: '2026-11-20T16:00:00Z', embedStatus: 'embedded' }
        ];
        for (const s of seeds) await seederDb.insert(s, { prefix: 'mem' });
        await seederDb.flush();

        const memoryAgent = await import('../src/agents/memory/index.js');
        await memoryAgent.init({
            gateway: null,
            config: { ndb: { serviceUrl: ndb.url, dbs: { memories: 'memories' } }, agents: {} },
            agents: new Map()
        });
        const list = async (args) => (await memoryAgent.memory_list(args, {})).content[0].text;
        const idsIn = (text) => [...text.matchAll(/\[#(\d+)\]/g)].map(m => Number(m[1]));
        const cursorIn = (text) => text.match(/next cursor: (.+)$/m)?.[1] ?? null;

        const p1 = await list({ limit: 3 });
        ok(idsIn(p1).join(',') === '7,6,5', 'page 1: newest-first 7,6,5', idsIn(p1).join(','));
        ok(p1.includes('3 this page of 7 total'), 'page 1: cursor footer with totals');
        const c1 = cursorIn(p1);
        ok(c1 !== null && c1.length > 0, 'page 1: next cursor exposed');

        const p2 = await list({ limit: 3, cursor: c1 });
        ok(idsIn(p2).join(',') === '4,3,2', 'page 2: continues 4,3,2', idsIn(p2).join(','));
        const c2 = cursorIn(p2);
        ok(c2 !== null, 'page 2: next cursor exposed');

        const p3 = await list({ limit: 3, cursor: c2 });
        ok(idsIn(p3).join(',') === '1', 'page 3: last item');
        ok(cursorIn(p3) === null, 'page 3: exhausted — no next cursor');
        ok(!p3.includes('narrow with category'), 'page 3: no misleading legacy footer in cursor mode');

        // Filtered paging keeps the same shape
        const f1 = await list({ category: 'seed', limit: 2 });
        ok(f1.includes('category "seed"'), 'category filter header');
        ok(idsIn(f1).join(',') === '6,4', 'filtered page 1: 6,4', idsIn(f1).join(','));
        const fc = cursorIn(f1);
        ok(fc !== null, 'filtered page 1: next cursor exposed');
        const f2 = await list({ category: 'seed', limit: 2, cursor: fc });
        ok(idsIn(f2).join(',') === '2,1', 'filtered page 2: 2,1', idsIn(f2).join(','));

        // Legacy behaviour preserved
        const all = await list({});
        ok(idsIn(all).length === 7, 'no cursor + no limit: full dump (legacy)');
        ok(!all.includes('next cursor:'), 'full dump has no cursor footer');
        // The issue's exact complaint: a capped list exposes the way forward.
        const capped = await list({ limit: 3 });
        ok(capped.includes('next cursor:') && idsIn(capped).length === 3, 'no cursor + limit: first page advertises cursor');

        const concurrent = await Promise.all(Array.from({ length: 12 }, (_, i) =>
            memoryAgent.memory_store({ description: `concurrent store ${i}`, category: 'concurrency' }, { gateway: null })
        ));
        const storedIds = concurrent.map(r => Number(r.content[0].text.match(/^✓ #(\d+)/)?.[1]));
        ok(storedIds.every(Number.isInteger) && new Set(storedIds).size === 12,
            '#94 parallel stores allocate twelve distinct ids', storedIds.join(','));
        const fetched = await Promise.all(storedIds.map(id => memoryAgent.memory_get({ id }, {})));
        ok(fetched.every((r, i) => r.isError !== true && r.content[0].text.includes(`concurrent store ${i}`)),
            '#94 every concurrently stored document is addressable by its returned id');

        // Real past-end case: the final cursor after its document was deleted
        const lastDoc = (await seederDb.query({ filter: { id: { $eq: 1 } } })).results[0];
        await seederDb.delete(lastDoc._id);
        await seederDb.flush();
        const past = await list({ limit: 3, cursor: c2 });
        ok(past.includes('No further memories past this cursor.'), 'cursor past end (doc deleted) says so');

        // Validation
        await throws(() => list({ cursor: 123 }), 'cursor validation: number throws', /non-empty string/);
        await throws(() => list({ cursor: '' }), 'cursor validation: empty throws', /non-empty string/);
        await throws(() => list({ limit: 'ten' }), 'limit validation survives', /positive integer/);

        try { await memoryAgent.shutdown(); } catch { /* timer cleanup best-effort */ }
    } finally {
        await ndb.stop();
    }
}

// ═══════════════════════════════════════════════════════════════
section('#92 memory.links + memory.cluster (real dream map, read-only)');
{
    const mapPath = join(ROOT, 'data', 'dream_map.json');
    if (!existsSync(mapPath)) {
        console.error('  ✗ SKIP: no dream map at data/dream_map.json — run a dream first');
        fail++;
    } else {
        const map = JSON.parse(readFileSync(mapPath, 'utf-8'));
        const agent = await import('../src/agents/memory/index.js');
        const links = async (args) => (await agent.memory_links(args, {})).content[0].text;
        const cluster = async (args) => (await agent.memory_cluster(args, {})).content[0].text;
        const clusterRaw = async (args) => await agent.memory_cluster(args, {});

        // A hub node that also touches a bridge, if one exists
        const hubCluster = map.clusters.find(c => {
            const hub = map.nodes.find(n => n.id === c.hub_id);
            return hub && Array.isArray(hub.connections) && hub.connections.length > 0
                && (map.bridges || []).some(b => b.from_id === hub.id || b.to_id === hub.id);
        }) ?? map.clusters.find(c => Array.isArray(map.nodes.find(n => n.id === c.hub_id)?.connections));
        ok(hubCluster !== undefined, 'test setup: found a usable hub cluster');
        const hub = map.nodes.find(n => n.id === hubCluster.hub_id);

        const t = await links({ id: hub.id, limit: 5 });
        ok(t.startsWith(`[#${hub.id}]`), 'links: opens with the node header', t.split('\n')[0]);
        ok(t.includes('cluster: ') && t.includes(hubCluster.name), 'links: cluster membership resolved');
        ok(t.includes('Connections ('), 'links: connections section');
        const firstConn = hub.connections.map(cid => map.nodes.find(n => n.id === cid))
            .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
        ok(t.includes(`→ #${firstConn.id}`), 'links: strongest connection listed first', `expected → #${firstConn.id}`);
        const touching = (map.bridges || []).filter(b => b.from_id === hub.id || b.to_id === hub.id);
        if (touching.length) {
            ok(t.includes('Bridges (') && t.includes(touching[0].reason), 'links: bridge with reason');
        }
        ok(t.includes('coverage cutoff'), 'links: coverage cutoff footer');
        ok(t.includes('limit: 5') || t.includes('…and'), 'links: cap respected or noted');

        // Backlinks: a node that is referenced by others
        const referenced = map.nodes.find(n => n.connections?.length
            && map.nodes.some(o => o.id !== n.id && o.connections?.includes(n.id)));
        if (referenced) {
            const bt = await links({ id: referenced.id, limit: 3 });
            ok(bt.includes('Backlinks ('), 'links: backlinks section present', `#${referenced.id}`);
        }

        const unmapped = await links({ id: 99999999 });
        ok(unmapped.includes('not in the dream map') && unmapped.includes('memory_recall'), 'links: unmapped id explains coverage');
        await throws(() => links({}), 'links: missing id throws', /id/);

        const members = map.nodes.filter(n => n.cluster_id === hubCluster.id);
        const ct = await cluster({ cluster: hubCluster.name, limit: 5 });
        ok(ct.includes(`[${hubCluster.name}]`) && ct.includes(`${members.length} nodes`), 'cluster: header with member count');
        ok(ct.includes(`hub: #${hubCluster.hub_id}`), 'cluster: hub named');
        const listedIds = [...ct.matchAll(/\[#(\d+)\]/g)].map(m => Number(m[1]));
        ok(listedIds.length === 5 && listedIds.every(id => members.some(m => m.id === id)), 'cluster: page contains only members');
        const topScored = [...members].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 5).map(n => n.id);
        ok(listedIds.join(',') === topScored.join(','), 'cluster: default sort is score desc', `${listedIds.join(',')} vs ${topScored.join(',')}`);
        ok(ct.includes('more — offset: 5'), 'cluster: paging footer with offset');

        const cp2 = await cluster({ cluster: hubCluster.name, limit: 5, offset: 5 });
        const p2Ids = [...cp2.matchAll(/\[#(\d+)\]/g)].map(m => Number(m[1]));
        ok(p2Ids.length > 0 && !p2Ids.some(id => listedIds.includes(id)), 'cluster: offset 5 continues without overlap');

        const byId = await cluster({ cluster: hubCluster.id, limit: 1 });
        ok(byId.includes(`[${hubCluster.name}]`), 'cluster: id accepted as well as name');

        const ci = await cluster({ cluster: hubCluster.name, sort: 'newest', limit: 3 });
        const newestIds = [...members].sort((a, b) => b.id - a.id).slice(0, 3).map(n => n.id);
        ok([...ci.matchAll(/\[#(\d+)\]/g)].map(m => Number(m[1])).join(',') === newestIds.join(','), 'cluster: newest sort');

        const bad = await clusterRaw({ cluster: 'No Such Cluster Anywhere' });
        ok(bad.isError === true && bad.content[0].text.includes('Known clusters:'), 'cluster: unknown name → isError with suggestions');
        await throws(() => cluster({ cluster: '' }), 'cluster: empty name throws');
        await throws(() => cluster({ cluster: hubCluster.name, limit: 0 }), 'cluster: limit validation', /positive integer/);
        await throws(() => cluster({ cluster: hubCluster.name, sort: 'random' }), 'cluster: sort validation', /score.*newest.*oldest/);
    }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
