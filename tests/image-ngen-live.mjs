// Live verification of the image.generate → nGen dispatch path.
// Requires the real nGen service (nPM-managed on COOLKID) — like test:nconvert,
// this is a live-service gate, not a unit test. Run: npm run test:image-ngen-live
// Checklist (handover 2026-11-29):
//   1. live discovery with residency state, surfaced through the tool
//   2. fast model (z-image, 1024²) → image bytes returned
//   3. slow model (ming-image-0.2-design, 2048²) via jobs → completes
//   4. cross-model submit during a render → clean 503 message (no retry storm)
//   5. cancel a running render → nGen job ends cancelled
//   6. service off → tool reports service-off without crashing
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { image_generate, init } from '../src/agents/image/index.js';
import { NgenClient } from '../lib/ngen-client/ngen-client.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config.json'), 'utf8'));
const ngenUrl = config.agents.image.ngen.baseUrl;
const ngen = new NgenClient({ baseUrl: ngenUrl });

let passed = 0;
let failed = 0;
const ok = (cond, label) => {
    if (cond) { passed++; console.log(`  ok  ${label}`); }
    else { failed++; console.error(`FAIL  ${label}`); }
};

await init({ config });

// 1. Discovery is live and its residency state reaches the user through the
// tool's unknown-model error — never a hardcoded copy.
const { models } = await ngen.models();
console.log(`nGen ${ngenUrl}: ${models.map((m) => `${m.id}${m.busy ? ' (busy)' : m.resident ? ' (resident)' : ''}`).join(', ')}`);
ok(models.length >= 9, `discovery lists ${models.length} models`);
const unknown = await image_generate({ prompt: 'x', model: 'coolkid-no-such-model' }).then(
    () => null,
    (err) => err
);
ok(unknown && models.every((m) => unknown.message.includes(m.id)), 'unknown-model error names every live model');

// 2. Fast model, explicit grid size.
const fast = await image_generate({
    prompt: 'a single red circle centered on a white background, flat minimal',
    model: 'coolkid-z-image', size: '1024x1024', seed: 42, name: 'ngen-live-fast'
});
const fastText = fast.content[0].text;
ok(fast.isError === false && fastText.includes('model z-image · nGen'), 'z-image render reports nGen origin');
ok(fast.content.some((c) => c.type === 'image'), 'inline preview block returned');
const fastSidecarName = fs.readdirSync(path.join(config.agents.storage.root, config.agents.image.folder ?? 'images'))
    .find((n) => n.endsWith('_ngen-live-fast.json'));
const fastSidecar = JSON.parse(fs.readFileSync(path.join(config.agents.storage.root, config.agents.image.folder ?? 'images', fastSidecarName), 'utf8'));
ok(fastSidecar.backend === 'ngen' && fastSidecar.files.png?.bytes > 0, `artifact persisted (${fastSidecar.files.png?.bytes ?? 0} byte PNG)`);
console.log(`      ${fastText.split('\n')[0]}`);

// 3 + 4. Slow model via the job API, with a cross-model submit while it runs.
console.log('ming-image-0.2-design 2048² via jobs — this takes a few minutes…');
const blocker = image_generate({
    prompt: 'a quiet lighthouse harbor at dawn, muted watercolor palette',
    model: 'coolkid-ming-image-0.2-design', size: '2048x2048', name: 'ngen-live-ming'
});
await new Promise((r) => setTimeout(r, 5000)); // let the ming job reach the gate
const busy = await image_generate({ prompt: 'quick sketch', model: 'coolkid-z-image', size: '1024x1024' }).then(
    () => null,
    (err) => err
);
ok(busy && /holds the GPU/.test(busy.message) && busy.message.includes('ming-image-0.2-design'), `busy submit names the card holder: ${busy?.message.slice(0, 140)}`);
const slow = await blocker;
ok(slow.isError === false && slow.content[0].text.includes('model ming-image-0.2-design · nGen'), 'ming 2048² completes via jobs');

// 5. Cancel: abort mid-render, then confirm the job actually ended cancelled.
const ac = new AbortController();
const cancelled = image_generate({
    prompt: 'an extremely elaborate mandala, ultra detailed, fine linework',
    model: 'coolkid-ming-image-0.2-design', size: '2048x2048', name: 'ngen-live-cancel'
}, { signal: ac.signal });
await new Promise((r) => setTimeout(r, 8000)); // reach the GPU, get some steps in
ac.abort(new Error('test cancel'));
const cancelErr = await cancelled.then(() => null, (err) => err);
const jobId = cancelErr ? (/job ([0-9a-f-]{36})/.exec(cancelErr.message) ?? [])[1] : null;
ok(Boolean(jobId), `cancel error carries the job id: ${cancelErr?.message.slice(0, 120)}`);
if (jobId) {
    let state = '(unknown)';
    for (let i = 0; i < 45; i++) {
        const { job } = await ngen.job(jobId);
        state = job.state;
        if (['cancelled', 'done', 'error'].includes(state)) break;
        await new Promise((r) => setTimeout(r, 1000));
    }
    ok(state === 'cancelled', `interrupted job final state on nGen: ${state}`);
}

// 6. Service off — dead port simulates the service being down (the real
// service is nPM-managed and must not be restarted from here).
config.agents.image.ngen.baseUrl = 'http://127.0.0.1:9';
await init({ config });
const off = await image_generate({ prompt: 'x', model: 'coolkid-z-image' }).then(() => null, (err) => err);
ok(off && /nGen service is off/.test(off.message), `service-off reported as service-off: ${off?.message.slice(0, 120)}`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
