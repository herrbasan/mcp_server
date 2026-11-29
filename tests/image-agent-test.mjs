import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { image_generate, init } from '../src/agents/image/index.js';

const storageRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'image-agent-test-'));
const reference = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
await fsp.writeFile(path.join(storageRoot, 'reference.png'), reference);

let svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360"/></svg>';
let previewFailure = false;
let lastGenerationBody = null;

// nGen fixture — the service API the tool now dispatches through
// The collision pair is deliberate: nGen serves ids the gateway cloud also
// uses (minimax-h3-image) — routing must stay lexical, not discovery-based.
const ngenModels = [
    { id: 'z-image', engine: 'comfy', installed: true, modalities: ['image'], resident: false, busy: false },
    { id: 'ming-image-0.2-design', engine: 'comfy', installed: true, modalities: ['image'], resident: true, busy: false },
    { id: 'krea2', engine: 'comfy', installed: true, modalities: ['image'], resident: false, busy: false },
    { id: 'minimax-h3-image', engine: 'comfy', installed: true, modalities: ['image'], resident: false, busy: false }
];
// The gateway fixture's cloud catalog — mirrors the live gateway's image ids.
const cloudModelIds = ['krea-2-image', 'krea-2-large-image', 'qwen-image', 'muse-image', 'minimax-h3-image'];
const jobStore = new Map();
const jobsPosted = [];
const jobsDeleted = [];
let ngenBusy = false;
const busyBody = { error: 'model busy', activeModel: 'ming-image-0.2-design', pendingJobs: 2 };
// Minimal PNG with a readable IHDR — renderOriginal parses width/height from it.
const pngBytes = (w, h) => {
    const buf = Buffer.alloc(28);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write('IHDR', 12, 'ascii');
    buf.writeUInt32BE(w, 16);
    buf.writeUInt32BE(h, 20);
    return buf;
};

const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/images/generations') {
        let body = '';
        for await (const chunk of req) body += chunk;
        lastGenerationBody = JSON.parse(body);
        if (lastGenerationBody.model && !cloudModelIds.includes(lastGenerationBody.model)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `unknown model ${lastGenerationBody.model}` } }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            model: 'fixture-vector',
            data: [{ b64_json: Buffer.from(svg).toString('base64'), media_type: 'image/svg+xml' }]
        }));
        return;
    }
    if (req.method === 'POST' && req.url === '/v1/process/image') {
        if (previewFailure) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'fixture renderer unavailable' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ base64: Buffer.from('fixture-webp').toString('base64'), width: 640, height: 360 }));
        return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: ngenModels, queue: { pending: 0 } }));
        return;
    }
    if (req.method === 'GET' && req.url === '/v1/models?type=image') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: cloudModelIds.map((id) => ({ id, type: 'image' })) }));
        return;
    }
    if (req.method === 'POST' && req.url === '/v1/jobs') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const params = JSON.parse(body);
        if (ngenBusy) {
            res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '30' });
            res.end(JSON.stringify(busyBody));
            return;
        }
        jobsPosted.push(params);
        const id = `job-${jobsPosted.length}`;
        jobStore.set(id, { id, model: params.model, state: 'queued', polls: 0, hang: params.prompt === 'hang forever' });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ job: { id, state: 'queued', model: params.model } }));
        return;
    }
    if (req.method === 'GET' && /^\/v1\/jobs\/[^/]+$/.test(req.url)) {
        const id = req.url.split('/').pop();
        const job = jobStore.get(id);
        if (!job) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'unknown job' }));
            return;
        }
        job.polls += 1;
        const state = job.hang || job.polls < 2 ? 'running' : 'done';
        job.state = state;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            job: state === 'done'
                ? { id, state, usage: { seconds: 1.5 }, artifacts: [{ url: `/files/${job.model}/out.png` }] }
                : { id, state, progress: { percent: 42 } }
        }));
        return;
    }
    if (req.method === 'DELETE' && /^\/v1\/jobs\/[^/]+$/.test(req.url)) {
        const id = req.url.split('/').pop();
        jobsDeleted.push(id);
        const job = jobStore.get(id);
        if (job) job.state = 'cancelled';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ job: { id, state: 'cancelled' } }));
        return;
    }
    if (req.method === 'GET' && /^\/files\//.test(req.url)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes(1024, 1024));
        return;
    }
    res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let passed = 0;
function ok(condition, label) {
    assert.ok(condition, label);
    passed++;
    console.log(`  ok  ${label}`);
}

try {
    await init({
        config: {
            gateway: { httpUrl: base, accessKey: null },
            nMediaUrl: base,
            agents: {
                storage: { root: storageRoot },
                image: { defaultSize: '1920x1440', folder: 'images', sizes: [1280, 180], ngen: { baseUrl: base, pollMs: 40, jobTimeoutMs: 5000 } }
            }
        }
    });

    await image_generate({ prompt: 'reference geometry', name: 'with-reference', references: ['reference.png'] });
    ok(!('size' in lastGenerationBody), 'img2img omits invented default size');
    ok(lastGenerationBody.input_references[0].startsWith('data:image/png;base64,'), 'reference bytes still forwarded');

    await image_generate({ prompt: 'text to image', name: 'text-default' });
    ok(lastGenerationBody.size === '1920x1440', 'text-to-image keeps configured default size');

    previewFailure = true;
    const preserved = await image_generate({ prompt: 'preview failure', name: 'preview-failure' });
    const svgPath = path.join(storageRoot, 'images');
    const preservedSvg = fs.readdirSync(svgPath).find((name) => name.endsWith('_preview-failure.svg'));
    const preservedMeta = fs.readdirSync(svgPath).find((name) => name.endsWith('_preview-failure.json'));
    ok(Boolean(preservedSvg), 'valid SVG survives downstream preview failure');
    ok(preserved.isError === false && preserved.content[0].text.includes('Preview rendering failed'), 'preview failure returns usable artifact with visible warning');
    const sidecar = JSON.parse(await fsp.readFile(path.join(svgPath, preservedMeta), 'utf8'));
    ok(sidecar.preview.status === 'failed' && sidecar.preview.error.includes('fixture renderer unavailable'), 'sidecar records exact preview renderer error');
    ok(sidecar.files.svg && !sidecar.files.preview, 'sidecar names source artifact without inventing preview files');

    svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0';
    await assert.rejects(
        () => image_generate({ prompt: 'truncated vector', name: 'truncated' }),
        /missing closing <\/svg>.*source preserved/
    );
    const truncatedSvg = fs.readdirSync(svgPath).find((name) => name.endsWith('_truncated.svg'));
    const truncatedMeta = fs.readdirSync(svgPath).find((name) => name.endsWith('_truncated.json'));
    ok(Boolean(truncatedSvg && truncatedMeta), 'malformed SVG and diagnostic sidecar are preserved');
    const truncatedSidecar = JSON.parse(await fsp.readFile(path.join(svgPath, truncatedMeta), 'utf8'));
    ok(truncatedSidecar.validation.ok === false, 'malformed vector fails loudly with validation metadata');

    // ── #98: production call shapes route by exact id, never by discovery ──
    previewFailure = false;
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360"/></svg>';
    const jobsBefore = jobsPosted.length;

    // Blog hero — cloud krea2 via its gateway id (blog/Agents.md §6 shape).
    await image_generate({ prompt: 'hero', model: 'krea-2-image', aspect_ratio: '16:9', name: 'blog-hero' });
    ok(lastGenerationBody.model === 'krea-2-image' && lastGenerationBody.aspect_ratio === '16:9', 'blog shape: krea-2-image + aspect_ratio forwarded to the gateway');
    ok(!('size' in lastGenerationBody), 'blog shape: aspect_ratio suppresses the invented default size');
    ok(jobsPosted.length === jobsBefore, 'blog shape: no nGen job for the cloud hero model');

    // Older blog shape — explicit size instead of a ratio.
    await image_generate({ prompt: 'hero legacy', model: 'krea-2-image', size: '1920x1080', name: 'blog-hero-legacy' });
    ok(lastGenerationBody.model === 'krea-2-image' && lastGenerationBody.size === '1920x1080', 'older blog shape: explicit size forwarded verbatim');

    // Religion plate — the actual collision: bare minimax-h3-image is in BOTH
    // catalogs and MUST stay cloud at 3840x2160 (religion/visuals shape).
    await image_generate({ prompt: 'plate', model: 'minimax-h3-image', size: '3840x2160', name: 'religion-plate' });
    ok(lastGenerationBody.model === 'minimax-h3-image' && lastGenerationBody.size === '3840x2160', 'religion shape: bare minimax-h3-image stays cloud at 4K');
    ok(jobsPosted.length === jobsBefore, 'religion shape: the colliding cloud id creates no nGen job');
    const plateSidecarName = fs.readdirSync(path.join(storageRoot, 'images')).find((n) => n.endsWith('_religion-plate.json'));
    const plateSidecar = JSON.parse(await fsp.readFile(path.join(storageRoot, 'images', plateSidecarName), 'utf8'));
    ok(plateSidecar.backend === 'gateway', 'religion shape: sidecar records backend gateway');

    // qwen-image i2i — the edit path must stay intact.
    await image_generate({ prompt: 'edit', model: 'qwen-image', references: ['reference.png'], name: 'qwen-edit' });
    ok(lastGenerationBody.model === 'qwen-image' && lastGenerationBody.input_references[0].startsWith('data:image/png;base64,'), 'qwen-image i2i: reference bytes forwarded to the gateway');

    // Local variants live under the explicit coolkid- alias.
    const localMinimax = await image_generate({ prompt: 'local plate', model: 'coolkid-minimax-h3-image', name: 'ngen-minimax' });
    ok(jobsPosted[0].model === 'minimax-h3-image', 'local alias coolkid-minimax-h3-image dispatches nGen minimax-h3-image');
    ok(localMinimax.content[0].text.includes('model minimax-h3-image · nGen'), 'local minimax result names the nGen origin');
    await image_generate({ prompt: 'local hero', model: 'coolkid-krea2', name: 'ngen-krea2' });
    ok(jobsPosted[1].model === 'krea2', 'local alias coolkid-krea2 dispatches nGen krea2');

    // Fast model + pass-through (via the alias).
    const fast = await image_generate({ prompt: 'red circle', model: 'coolkid-z-image', size: '1024x1024', seed: 7, name: 'ngen-fast' });
    ok(jobsPosted[2].model === 'z-image' && jobsPosted[2].size === '1024x1024' && jobsPosted[2].seed === 7, 'z-image alias dispatches with verbatim size and seed');
    ok(fast.isError === false && fast.content[0].text.includes('· nGen'), 'nGen result names the backend origin');
    ok(fast.content[0].text.includes('nGen at dispatch:') && fast.content[0].text.includes('ming-image-0.2-design (resident)'), 'nGen residency state surfaced');
    const fastMetaName = fs.readdirSync(path.join(storageRoot, 'images')).find((n) => n.endsWith('_ngen-fast.json'));
    ok(Boolean(fastMetaName), 'nGen generation wrote its sidecar');
    const fastSidecar = JSON.parse(await fsp.readFile(path.join(storageRoot, 'images', fastMetaName), 'utf8'));
    ok(fastSidecar.backend === 'ngen' && fastSidecar.ngen?.jobId === 'job-3', 'sidecar records backend and nGen job id');
    ok(fastSidecar.usage?.seconds === 1.5, 'nGen usage recorded');
    ok(fastSidecar.files.png && fs.existsSync(path.join(storageRoot, fastSidecar.files.png.path)), 'artifact PNG fetched from /files and persisted');

    await image_generate({ prompt: 'second', model: 'coolkid-z-image', extra_body: { steps: 4 }, name: 'ngen-alias' });
    ok(jobsPosted[3].model === 'z-image', 'coolkid- alias normalizes to the nGen id');
    ok(jobsPosted[3].steps === 4, 'extra_body knobs pass through verbatim');
    ok(!('size' in jobsPosted[3]) && !('aspect_ratio' in jobsPosted[3]), 'no default size invented for nGen dispatch');

    // A bare id that only nGen serves must NOT render locally — it fails at
    // the gateway with both lists and the alias named (no substitution).
    await assert.rejects(
        () => image_generate({ prompt: 'x', model: 'z-image' }),
        /Gateway image generation failed: 404.*gateway cloud image models: krea-2-image.*"z-image" is served by nGen.*coolkid-z-image/
    );

    ngenBusy = true;
    await assert.rejects(
        () => image_generate({ prompt: 'third', model: 'coolkid-z-image' }),
        /"ming-image-0.2-design" holds the GPU/
    );
    ngenBusy = false;
    ok(jobsPosted.length === 4, '503 busy is surfaced once — no retry storm');

    await assert.rejects(
        () => image_generate({ prompt: 'x', model: 'coolkid-ghost' }),
        /nGen has no model "ghost" — live list: z-image \(idle\), ming-image-0.2-design \(resident\), krea2 \(idle\), minimax-h3-image \(idle\)/
    );

    const cancelJobId = `job-${jobsPosted.length + 1}`;
    const ac = new AbortController();
    const cancelPromise = image_generate({ prompt: 'hang forever', model: 'coolkid-z-image', name: 'ngen-cancel' }, { signal: ac.signal });
    setTimeout(() => ac.abort(new Error('test')), 120);
    await assert.rejects(() => cancelPromise, new RegExp(`cancelled — nGen job ${cancelJobId} interrupt requested`));
    ok(jobsDeleted.includes(cancelJobId) && jobStore.get(cancelJobId).state === 'cancelled', 'client abort DELETEs the running nGen job');

    await assert.rejects(
        () => image_generate({ prompt: 'x', model: 'ghost-cloud-model' }),
        /Gateway image generation failed: 404.*gateway cloud image models.*nGen \(local, /
    );
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360"/></svg>';
    await image_generate({ prompt: 'cloud path', model: 'krea-2-image', name: 'cloud-route' });
    ok(lastGenerationBody.model === 'krea-2-image', 'unknown-to-nGen id still routes to the gateway');

    // Service off — dead port, re-init: cloud must survive, local must refuse
    await init({
        config: {
            gateway: { httpUrl: base, accessKey: null },
            nMediaUrl: base,
            agents: {
                storage: { root: storageRoot },
                image: { defaultSize: '1920x1440', folder: 'images', sizes: [1280, 180], ngen: { baseUrl: 'http://127.0.0.1:9', pollMs: 40 } }
            }
        }
    });
    const cloudSurvives = await image_generate({ prompt: 'plate down', model: 'minimax-h3-image', size: '3840x2160', name: 'religion-plate-ngen-down' });
    ok(cloudSurvives.isError === false && lastGenerationBody.model === 'minimax-h3-image', 'nGen down: religion cloud call still succeeds');
    ok(jobsPosted.length === 5, 'nGen down: cloud call created no nGen job');
    await assert.rejects(
        () => image_generate({ prompt: 'x', model: 'coolkid-z-image' }),
        /nGen service is off/
    );

    console.log(`\n${passed} passed`);
} finally {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(storageRoot, { recursive: true, force: true });
}
