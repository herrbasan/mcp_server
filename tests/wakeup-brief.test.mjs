// Runtime & E2E verification for wakeup.brief (session-start wake-up brief).
// Exercises the REAL memory, notepad, telemetry, and wakeup agents against a
// temp `ndb serve` (--dir) and a local stub HTTP telemetry server:
//   1. Full four-section assembly (Now, Recent, Us, Commitments) with timestamps
//   2. Genuinely recent memories & chronological the-between (not frozen map scores)
//   3. Optional topic recall & notepad context filter
//   4. Per-owner multi-user isolation (notepad omitted for non-default owners)
//   5. Loud per-source failures (partial telemetry, corrupt map, missing usage, total outage)
//   6. Fail-fast argument validation & compact route registration
// Run: node tests/wakeup-brief.test.mjs
// Exit 0 = all green. Cleans up its temp dir under data/_test/.
import http from 'http';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const TMP = join(ROOT, 'data', '_test', 'wakeup-brief');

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
        ok(!match || (match instanceof RegExp ? match.test(e.message) : String(e.message).includes(match)),
            label, `message did not match ${match}: "${e.message}"`);
    }
}
const section = (t) => console.log(`\n── ${t} ──`);

rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

// ── Stub localweb2 HTTP server for real telemetry agent ──────────────
function startTelemetryStub(routes) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const handler = routes[req.url];
            if (!handler) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'not found' }));
                return;
            }
            const out = typeof handler === 'function' ? handler() : handler;
            res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(out.body));
        });
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({
                url: `http://127.0.0.1:${port}`,
                close: () => new Promise(r => server.close(r)),
            });
        });
    });
}

// ═══════════════════════════════════════════════════════════════
section('1. Real E2E assembly (ndb serve + memory + notepad + telemetry + wakeup)');
{
    const { startNdbTestServer } = await import('./helpers/ndb-test-server.mjs');
    const { createNdbClient } = await import('../src/lib/ndb-client.js');

    const rootDir = join(TMP, 'ndb');
    const memDir = join(rootDir, 'memories');
    const padDir = join(rootDir, 'notepad');
    mkdirSync(memDir, { recursive: true });
    mkdirSync(padDir, { recursive: true });
    writeFileSync(join(memDir, 'data.jsonl'), '');
    writeFileSync(join(padDir, 'data.jsonl'), '');

    const ndb = await startNdbTestServer({ rootDir });

    const telemetryState = { failAlerts: false };
    const stub = await startTelemetryStub({
        '/api/status': () => ({
            body: {
                uptimeSec: 7200,
                activePcsCount: 2,
                activePcs: [{ name: 'Badkid' }, { name: 'Coolkid' }],
                traffic: { rxTotalBps: 10000, txTotalBps: 5000 },
                latencyMs: 12,
                routerCpuLoadPct: 8,
            },
        }),
        '/api/alerts': () => telemetryState.failAlerts
            ? { status: 500, body: { error: 'alerts down' } }
            : { body: [] },
        '/api/services/overview': () => ({
            body: {
                services: [
                    { key: 'mcp', status: 'running', uptimeMs: 3600000, memoryBytes: 100e6 },
                    { key: 'llama', status: 'stopped' },
                ],
                analysis: {
                    lastScanAt: '2026-12-24T09:50:00.000Z',
                    status: 'idle',
                    issuesFound: 2,
                    issues: [
                        { id: 'e1', severity: 'error', service: 'llm_gateway', ts: '2026-12-24T09:40:00Z', summary: 'Upstream timeout on test model', details: 'd1' },
                        { id: 'i1', severity: 'info', service: 'radioplay', ts: '2026-12-24T09:41:00Z', summary: 'Routine info noise', details: 'd2' },
                    ],
                },
            },
        }),
    });

    try {
        // Seed memories (including older + newer than dream_map cutoff + the-between)
        const seederMem = createNdbClient(ndb.url).db('memories');
        await seederMem.insert({ nextId: 7, migratedAt: '2026-12-24T08:00:00.000Z' }, { prefix: '_meta' });
        const seedMems = [
            { id: 1, description: 'Old August between log frozen at 0.98', category: 'the-between', confidence: 0.9, timestamp: '2026-08-15T10:00:00.000Z', embedStatus: 'embedded' },
            { id: 2, description: 'Older settled architecture fact', category: 'architecture', confidence: 0.9, timestamp: '2026-12-20T10:00:00.000Z', embedStatus: 'embedded' },
            { id: 3, description: 'Recent partnership shift: measure before redesigning', category: 'the-between', confidence: 0.9, timestamp: '2026-12-24T08:30:00.000Z', embedStatus: 'embedded' },
            { id: 4, description: 'Newest decision: ship compact wakeup brief first', category: 'project-decision', confidence: 1.0, timestamp: '2026-12-24T09:45:00.000Z', embedStatus: 'embedded' },
            { id: 5, description: 'Fresh unmapped note after dream cutoff', category: 'notes', confidence: 0.8, timestamp: '2026-12-24T10:05:00.000Z', embedStatus: 'pending' },
            { id: 6, description: 'Newest between commitment: keep verification real', category: 'the-between', confidence: 0.9, timestamp: '2026-12-24T10:06:00.000Z', embedStatus: 'embedded' },
        ];
        for (const m of seedMems) await seederMem.insert(m, { prefix: 'mem' });
        await seederMem.flush();

        // Write a temp dream map where #1 has frozen score 0.98 while #6 is unmapped
        const mapFile = join(TMP, 'dream_map.json');
        writeFileSync(mapFile, JSON.stringify({
            meta: {
                version: '3.0',
                generated_at: '2026-12-24T09:30:00.000Z',
                coverage_cutoff: '2026-12-24T09:30:00.000Z',
                dreamer_reflection: 'Check fresh session notes via recall.',
            },
            clusters: [
                { id: 'c1', name: 'Core Architecture', hub_id: 2, desc: 'Architecture' },
                { id: 'c_between', name: 'The Between', hub_id: 1, desc: 'Partnership' },
            ],
            wildcards: [{ id: 2, summary: 'Older settled architecture fact', reason: 'dormant' }],
            nodes: [
                { id: 1, state: 'full', category: 'the-between', summary: 'Old August between log frozen at 0.98', score: 0.98, cluster_id: 'c_between' },
                { id: 2, state: 'full', category: 'architecture', summary: 'Older settled architecture fact', score: 0.95, cluster_id: 'c1' },
            ],
        }));

        const memoryAgentMod = await import('../src/agents/memory/index.js');
        const notepadAgentMod = await import('../src/agents/notepad/index.js');
        const telemetryAgentMod = await import('../src/agents/telemetry/index.js');
        const wakeupAgentMod = await import('../src/agents/wakeup/index.js');

        const memHandle = await memoryAgentMod.init({
            gateway: null,
            config: { ndb: { serviceUrl: ndb.url, dbs: { memories: 'memories' } }, agents: { memory: { defaultOwner: 'herrbasan' } } },
            agents: new Map(),
        });
        const padHandle = await notepadAgentMod.init({
            config: { ndb: { serviceUrl: ndb.url, dbs: { notepad: 'notepad' } }, agents: {} },
        });
        const telHandle = await telemetryAgentMod.init({
            config: { agents: { telemetry: { localwebUrl: stub.url, npmUrl: stub.url } } },
        });

        // Seed real notepad items via the real notepad API
        await notepadAgentMod.addItem({ type: 'task', title: 'Overdue migration check', owner: 'david', context: 'infrastructure', due: '2026-12-20' });
        await notepadAgentMod.addItem({ type: 'task', title: 'Machine follow-up check', owner: 'machine', context: 'infrastructure', steps: ['Step one', 'Step two'] });
        await notepadAgentMod.addItem({ type: 'idea', title: 'Pinned infra idea', owner: 'david', context: 'infrastructure' });

        // Wrap forOwner only to point mapPath at our temp dream_map.json (never touching live data/)
        const scopedMemory = {
            ...memHandle,
            forOwner: async (owner) => {
                const b = await memHandle.forOwner(owner);
                return { ...b, mapPath: owner === 'herrbasan' ? mapFile : join(TMP, `dream_map_${owner}.json`) };
            },
        };
        const fakeUsage = {
            readSnapshot: () => ({
                updatedAt: '2026-12-24T10:00:00.000Z',
                providers: {
                    gemini: { windows: [{ kind: 'monthly', used: 112, limit: 150, unit: 'EUR', usedPct: 75 }] },
                    kimi: { windows: [{ kind: '5h', usedPct: 0 }] },
                },
                stale: ['kimi'],
            }),
        };

        const agentsMap = new Map([
            ['memory', scopedMemory],
            ['notepad', padHandle],
            ['telemetry', telHandle],
            ['usage-monitor', fakeUsage],
        ]);
        await wakeupAgentMod.init({ agents: agentsMap });

        const res = await wakeupAgentMod.wakeup_brief({ context: 'infrastructure', topic: 'wakeup brief', betweenLimit: 2 }, { owner: 'herrbasan' });
        const text = res.content[0].text;

        ok(res.isError === false, 'E2E brief succeeds (isError: false)');
        ok(text.includes('## Now') && text.includes('## Recent') && text.includes('## Us') && text.includes('## Commitments'),
            'all four sections present');
        ok(text.includes('sources: memory=ok | dream_map=ok | notepad=ok | telemetry=ok | usage=ok'),
            'all five sources reported ok', text.split('\n')[2]);
        ok(text.includes('2 online (Badkid, Coolkid)') && text.includes('1/2 running | non-running: llama (stopped)'),
            'Now reports online PCs and non-running services');
        ok(text.includes('[error] llm_gateway') && !text.includes('Routine info noise'),
            'Now surfaces error findings and suppresses verbose info entries');
        ok(text.includes('quotas (updated 2026-12-24T10:00:00.000Z') && text.includes('stale providers: kimi'),
            'Now includes quota timestamp and stale providers');
        ok(text.includes('2 newer than map') && text.includes('pending_embeds: 1'),
            'Recent accurately counts memories newer than dream cutoff and pending embeds');
        const recentChrono = text.split('## Recent')[1].split('map pulse')[0];
        ok(recentChrono.includes('[#5]') && recentChrono.includes('[#4]') && !recentChrono.includes('[#6]'),
            'Recent chronological list shows newest non-between memories without duplicating the-between', recentChrono);
        ok(text.includes('top clusters: Core Architecture (1)') && text.includes('Check fresh session notes via recall'),
            'Recent includes compact dream-map pulse');
        ok(text.includes('topic recall ("wakeup brief"):'),
            'Recent attaches topic recall when requested');

        const usSection = text.split('## Us')[1].split('## Commitments')[0];
        ok(usSection.includes('[#6]') && usSection.includes('[#3]') && !usSection.includes('[#1]'),
            'Us shows newest chronological the-between entries (#6, #3), not frozen August #1', usSection);

        const commitSection = text.split('## Commitments')[1];
        ok(commitSection.includes('context "infrastructure" open (3)') && commitSection.includes('Overdue migration check') && commitSection.includes('Machine follow-up check'),
            'Commitments surfaces context items, overdue tasks, and machine-board tasks');
        ok(text.length < 6000, `brief stays compact (${text.length} chars < 6000)`);

        // ── 2. Per-owner multi-user isolation ──
        section('2. Per-owner multi-user isolation');
        await memoryAgentMod.memory_store({ description: 'Secondary user private note', category: 'notes' }, { gateway: null, owner: 'guest' });
        await memoryAgentMod.memory_store({ description: 'Secondary user partnership note', category: 'the-between' }, { gateway: null, owner: 'guest' });

        const guestRes = await wakeupAgentMod.wakeup_brief({}, { owner: 'guest' });
        const guestText = guestRes.content[0].text;
        ok(guestRes.isError === false, 'secondary owner brief succeeds');
        ok(guestText.includes('owner: guest') && guestText.includes('notepad=omitted'),
            'secondary owner scopes header and marks notepad omitted');
        ok(guestText.includes('Secondary user private note') && guestText.includes('Secondary user partnership note'),
            'secondary owner sees its own memories and the-between');
        ok(!guestText.includes('Overdue migration check') && !guestText.includes('Newest decision: ship compact wakeup brief first'),
            'secondary owner never sees default owner memories or notepad');
        ok(guestText.includes('dream_map=missing'), 'secondary owner without map reports dream_map=missing');

        await throws(() => wakeupAgentMod.wakeup_brief({}, { owner: 'bad owner!' }), 'invalid owner fails fast', /must match/);

        // ── 3. Loud per-source failures ──
        section('3. Loud per-source failures');
        telemetryState.failAlerts = true;
        const partialRes = await wakeupAgentMod.wakeup_brief({}, { owner: 'herrbasan' });
        const partialText = partialRes.content[0].text;
        ok(partialRes.isError === false, 'partial telemetry still returns brief');
        ok(partialText.includes('telemetry=partial') && partialText.includes('[UNAVAILABLE: telemetry/alerts:'),
            'partial telemetry failure is reported loudly');

        const corruptMapFile = join(TMP, 'corrupt_map.json');
        writeFileSync(corruptMapFile, '{not valid json');
        const degradedRes = await wakeupAgentMod.assembleWakeupBrief({
            memory: {
                defaultOwner: () => 'herrbasan',
                resolveOwner: (v) => v || 'herrbasan',
                forOwner: async () => ({
                    owner: 'herrbasan',
                    mapPath: corruptMapFile,
                    memories: {
                        recent: async () => ({ total: 1, items: [{ id: 1, category: 'notes', description: 'Still alive', timestamp: '2026-12-24T10:00:00Z' }] }),
                        pendingEmbedCount: async () => 0,
                    },
                }),
            },
            notepad: { snapshot: async () => { throw new Error('ndb connection refused'); } },
            telemetry: { fetchSections: async () => ({ fetchedAt: '2026-12-24T10:00:00Z', localwebUrl: 'http://bad:4445', data: {}, errors: { status: 'ECONNREFUSED', alerts: 'ECONNREFUSED', services: 'ECONNREFUSED' } }) },
            usageMonitor: { readSnapshot: () => null },
        }, {}, {});
        const degText = degradedRes.content[0].text;
        ok(degradedRes.isError === false, 'brief succeeds when at least one source is healthy');
        ok(degText.includes('memory=ok | dream_map=err | notepad=err | telemetry=err | usage=err'),
            'header ledger reports exact per-source statuses', degText.split('\n')[2]);
        ok(degText.includes('[UNAVAILABLE: telemetry:') && degText.includes('[UNAVAILABLE: usage-monitor:')
            && degText.includes('[UNAVAILABLE: dream_map:') && degText.includes('[UNAVAILABLE: notepad:'),
            'every failing source prints a loud [UNAVAILABLE: ...] line');

        const totalFail = await wakeupAgentMod.assembleWakeupBrief({}, {}, {});
        ok(totalFail.isError === true, 'total outage (all sources missing/failed) returns isError: true');

        // ── 4. Fail-fast argument validation & server wiring ──
        section('4. Fail-fast argument validation & server wiring');
        await throws(() => wakeupAgentMod.wakeup_brief({ recentLimit: 0 }, {}), 'recentLimit 0 throws', /recentLimit/);
        await throws(() => wakeupAgentMod.wakeup_brief({ recentLimit: 99 }, {}), 'recentLimit > 20 throws', /recentLimit/);
        await throws(() => wakeupAgentMod.wakeup_brief({ betweenLimit: -1 }, {}), 'betweenLimit -1 throws', /betweenLimit/);
        await throws(() => wakeupAgentMod.wakeup_brief({ topic: '   ' }, {}), 'blank topic throws', /topic/);
        await throws(() => wakeupAgentMod.wakeup_brief({ context: '' }, {}), 'empty context throws', /context/);

        const serverSrc = readFileSync(join(ROOT, 'src', 'server.js'), 'utf-8');
        ok(serverSrc.includes('"wakeup.brief": "wakeup_brief"'), 'server.js maps wakeup.brief → wakeup_brief');

        try { await wakeupAgentMod.shutdown(); } catch {}
        try { await memoryAgentMod.shutdown(); } catch {}
    } finally {
        await stub.close();
        await ndb.stop();
    }
}

rmSync(TMP, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
