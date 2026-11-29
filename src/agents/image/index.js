import fs from 'fs';
import path from 'path';
import { getLogger } from '../../utils/logger.js';
import { NgenClient, ModelBusyError, NotFoundError, NgenError } from '../../../lib/ngen-client/ngen-client.js';

const logger = getLogger();

let gatewayHttp;
let gatewayAccessKey;
let nMediaUrl;
let storageRoot;
let imageDir;
let sizes;      // [{ name, maxDimension }] — first entry is always the "full" transcode
let quality;
let timeoutMs;
let defaultSize;
let ngen;                // NgenClient — direct dispatch to the COOLKID service
let ngenBaseUrl;
let ngenJobTimeoutMs;
let ngenPollMs;
let ingestAllowedRoots = [];
let ingestMaxSourceBytes = 24 * 1048576;
let ingestMaxBlockBytes = 4 * 1048576;

export async function init(context) {
    gatewayHttp = context.config.gateway?.httpUrl ?? 'http://localhost:3400';
    gatewayAccessKey = context.config.gateway?.accessKey ?? null;
    nMediaUrl = context.config.nMediaUrl ?? 'http://localhost:3500';
    storageRoot = context.config.agents?.storage?.root;
    if (!storageRoot) throw new Error('[image] config agents.storage.root is required');

    const conf = context.config.agents?.image ?? {};
    imageDir = conf.folder ?? 'images';
    quality = conf.quality ?? 85;
    timeoutMs = conf.timeoutMs ?? 300000;
    defaultSize = conf.defaultSize ?? '1920x1440'; // 4:3 at 2K — works cropped to 16:9 or 1:1
    ingestAllowedRoots = conf.ingestRoots ?? [];
    ingestMaxSourceBytes = conf.ingestMaxSourceBytes ?? 24 * 1048576;
    ingestMaxBlockBytes = conf.ingestMaxBlockBytes ?? 4 * 1048576;
    sizes = [
        { name: 'full', maxDimension: 10000 }, // shrink-only → transcode at source resolution
        ...(conf.sizes ?? [1920, 1280, 720, 180]).map(s => ({ name: String(s), maxDimension: s }))
    ];

    // nGen service API — local COOLKID renders dispatch straight to the
    // service (lib/ngen-client), no gateway roundtrip. The URL is required:
    // without it the tool cannot discover models, and quietly degrading to
    // gateway-only would hide the whole local lane.
    const ngenConf = conf.ngen;
    if (!ngenConf?.baseUrl) throw new Error('[image] config agents.image.ngen.baseUrl is required (nGen service URL, e.g. http://coolkid:8100)');
    ngenBaseUrl = ngenConf.baseUrl;
    ngen = new NgenClient({ baseUrl: ngenBaseUrl });
    ngenJobTimeoutMs = ngenConf.jobTimeoutMs ?? 900000;
    ngenPollMs = ngenConf.pollMs ?? 1000;

    fs.mkdirSync(path.join(storageRoot, imageDir), { recursive: true });
    return { status: 'initialized', imageDir, sizes: sizes.map(s => s.name), ngen: ngenBaseUrl };
}

function slugify(text) {
    const slug = text.toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .trim()
        .split(/\s+/)
        .slice(0, 6)
        .join('-')
        .replace(/-+/g, '-')
        .slice(0, 60)
        .replace(/^-+|-+$/g, '');
    return slug || 'image';
}

function localTimestamp(d = new Date()) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function uniqueBase(slug) {
    const dir = path.join(storageRoot, imageDir);
    const stamp = localTimestamp();
    let candidate = `${stamp}_${slug}`;
    let i = 2;
    while (fs.existsSync(path.join(dir, `${candidate}.json`))) {
        candidate = `${stamp}_${slug}-${i++}`;
    }
    return candidate;
}

function mimeFromExt(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const map = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif' };
    return map[ext] ?? 'application/octet-stream';
}

function resolveReference(ref) {
    if (/^https?:\/\//i.test(ref)) return ref; // remote URL — gateway fetches it
    const abs = path.join(storageRoot, ref);
    if (!abs.startsWith(path.resolve(storageRoot))) throw new Error(`image_generate: reference escapes storage root: ${ref}`);
    if (!fs.existsSync(abs)) throw new Error(`image_generate: reference not found in storage: ${ref}`);
    const b64 = fs.readFileSync(abs).toString('base64');
    return `data:${mimeFromExt(ref)};base64,${b64}`;
}

function stripDataUri(b64) {
    const m = b64.match(/^data:[^;]+;base64,(.+)$/s);
    return m ? m[1] : b64;
}

// Most image upstreams inline the bytes as b64_json. MiniMax's H3 models default
// to response_format "url" and hand back a CDN link instead, so a url is a valid
// payload that simply has to be fetched before the renderer can touch it. Bounded
// on both axes: an upstream that returns an unbounded body would otherwise land
// in this process's memory.
const REMOTE_IMAGE_MAX_BYTES = 64 * 1048576;
const REMOTE_IMAGE_TIMEOUT_MS = 60000;

async function fetchImageBytes(url) {
    let res;
    try {
        res = await fetch(url, { signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS) });
    } catch (err) {
        throw new Error(`image_generate: fetching the returned image failed: ${err.message} (${url})`);
    }
    if (!res.ok) throw new Error(`image_generate: fetching the returned image failed: ${res.status} ${res.statusText} (${url})`);
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > REMOTE_IMAGE_MAX_BYTES) {
        throw new Error(`image_generate: returned image declares ${declared} bytes, over the ${REMOTE_IMAGE_MAX_BYTES / 1048576} MB cap (${url})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error(`image_generate: returned image URL served 0 bytes (${url})`);
    if (buf.length > REMOTE_IMAGE_MAX_BYTES) {
        throw new Error(`image_generate: returned image is ${buf.length} bytes, over the ${REMOTE_IMAGE_MAX_BYTES / 1048576} MB cap (${url})`);
    }
    return { b64: buf.toString('base64'), mediaType: res.headers.get('content-type')?.split(';')[0] ?? null };
}

// A 200 with a failed slot is normal for MiniMax: it reports per-image content
// safety rejections in data[].error while the request itself succeeded. Skipping
// the slot (and saying so) beats throwing away the images that did come back.
async function resolveImageSlot(item, idx, failed) {
    if (item && typeof item.b64_json === 'string' && item.b64_json.length > 0) {
        return { raw: stripDataUri(item.b64_json), mediaType: item.media_type ?? null, item };
    }
    if (item && typeof item.url === 'string' && item.url.length > 0) {
        const { b64, mediaType } = await fetchImageBytes(item.url);
        return { raw: b64, mediaType: item.media_type ?? mediaType, item };
    }
    const reason = item?.error?.message ?? item?.error?.code ?? 'no b64_json and no url';
    failed.push(`slot ${idx + 1}: ${reason}`);
    logger.warn(`[image] Upstream returned no image for slot ${idx + 1}: ${reason}`, null, 'Image');
    return null;
}

async function renderVariant(rawBase64, maxDimension) {
    const res = await fetch(`${nMediaUrl}/v1/process/image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64: rawBase64, max_dimension: maxDimension, quality, format: 'webp', response_type: 'base64' })
    });
    if (!res.ok) throw new Error(`nMedia render failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return { base64: stripDataUri(data.base64), width: data.width, height: data.height };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SVG_SNIFF_LEN = 512;
function isSvgPayload(mediaType, rawB64) {
    if (typeof mediaType === 'string' && /svg/i.test(mediaType)) return true;
    const head = Buffer.from(rawB64, 'base64').subarray(0, SVG_SNIFF_LEN).toString('utf8');
    return /<svg[\s>]/i.test(head);
}

// Vector intrinsic size — the SVG's own width/height attrs, falling back to the
// viewBox. A preview raster reports the nMedia cap, not the vector's size.
function svgIntrinsicSize(buf) {
    const root = buf.subarray(0, SVG_SNIFF_LEN).toString('utf8').match(/<svg[^>]*>/i)?.[0] ?? '';
    const attr = name => root.match(new RegExp(`\\b${name}\\s*=\\s*["']([\\d.]+)`, 'i'))?.[1];
    const w = Number(attr('width'));
    const h = Number(attr('height'));
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: w, height: h };
    const vb = root.match(/viewBox\s*=\s*["']([^"']+)["']/i)?.[1]?.trim().split(/[\s,]+/).map(Number);
    if (vb?.length === 4 && vb[2] > 0 && vb[3] > 0) return { width: vb[2], height: vb[3] };
    return null;
}

// The lossless PNG original (#58): platforms with format allowlists (YouTube et al.) reject webp.
// Providers normally return PNG — those bytes are written untouched (dimensions read from IHDR).
// Any other source format gets one nMedia re-encode to PNG under the same shrink-only cap as full.
async function renderOriginal(rawBase64) {
    const buf = Buffer.from(rawBase64, 'base64');
    if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
        if (buf.length < 24 || buf.readUInt32BE(12) !== 0x49484452) throw new Error('image_generate: gateway PNG is malformed (no IHDR at offset 12)');
        return { buf, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    const res = await fetch(`${nMediaUrl}/v1/process/image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64: rawBase64, max_dimension: sizes[0].maxDimension, format: 'png', response_type: 'base64' })
    });
    if (!res.ok) throw new Error(`nMedia PNG render failed: ${res.status} ${await res.text()}`);
    const data = await res.json();
    return { buf: Buffer.from(stripDataUri(data.base64), 'base64'), width: data.width, height: data.height };
}

// ── image.generate dispatch ─────────────────────────────────────────────────
// Two backends, one contract: `coolkid-<ngen-id>` renders locally on COOLKID
// through the service API (lib/ngen-client), every bare id stays on the
// gateway's cloud routing (issue #98). The split is purely lexical — cloud
// entries own their exact names, so `minimax-h3-image` is always cloud even
// though nGen serves a same-named local checkpoint, and nGen being down can
// never touch cloud availability. No silent substitution in either direction:
// a bare id that only nGen serves fails loudly with the `coolkid-` alias, and
// a `coolkid-*` typo fails against nGen's live list instead of a paid model.

// nGen models are addressed by their service ids behind the explicit
// 'coolkid-' alias prefix — historical gateway naming, kept as THE local
// alias. The alias is handled here, not by gateway entries, so it survives
// the gateway's coolkid-* retirement.
const NGEN_ALIAS_PREFIX = 'coolkid-';

function ngenCandidate(model) {
    return model.startsWith(NGEN_ALIAS_PREFIX) ? model.slice(NGEN_ALIAS_PREFIX.length) : model;
}

function formatNgenModels(models) {
    return models.map((m) => `${m.id} (${m.busy ? 'busy' : m.resident ? 'resident' : 'idle'})`).join(', ');
}

async function ngenDiscoverModels() {
    const res = await ngen.models();
    return Array.isArray(res?.models) ? res.models : [];
}

// The gateway's live cloud image model ids — used to enrich failures so a
// mistyped or shadowed id is obvious. Cloud entries own their exact bare
// names; the local variants of shared checkpoints are addressed as
// coolkid-<id> (issue #98).
async function gatewayImageModels() {
    const headers = {};
    if (gatewayAccessKey) headers['Authorization'] = `Bearer ${gatewayAccessKey}`;
    const res = await fetch(`${gatewayHttp}/v1/models?type=image`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`gateway model list failed: ${res.status} ${await res.text()}`);
    const list = await res.json();
    return (Array.isArray(list?.data) ? list.data : []).map((m) => m.id).filter(Boolean);
}

// Gateway failure — enrich with both live lists. Never substitutes: a bare
// id that only nGen serves is named as needing its coolkid- alias, not
// rerouted, and an unreachable nGen is stated, not fallen through.
async function gatewayFailureNote(status, text, requestedModel) {
    const parts = [`Gateway image generation failed: ${status} ${text}`];
    const [cloudIds, ngenModels] = await Promise.all([
        gatewayImageModels().catch(() => null),
        ngenDiscoverModels().catch(() => null),
    ]);
    if (cloudIds?.length) parts.push(`gateway cloud image models: ${cloudIds.join(', ')}`);
    const candidate = requestedModel ? ngenCandidate(requestedModel) : null;
    if (candidate && ngenModels?.some((m) => m.id === candidate)) {
        parts.push(`"${requestedModel}" is served by nGen (${ngenBaseUrl}) — use "${NGEN_ALIAS_PREFIX}${candidate}" for the local render; bare ids stay on the gateway`);
    } else if (ngenModels) {
        parts.push(`nGen (local, ${ngenBaseUrl}) serves: ${formatNgenModels(ngenModels)}`);
    } else {
        parts.push(`nGen (${ngenBaseUrl}) is unreachable — local models are down too`);
    }
    return parts.join(' — ');
}

async function routeModel(requestedModel) {
    if (!requestedModel) return { backend: 'gateway' };
    // Bare ids are the gateway's: cloud entries keep their exact names and
    // cloud calls never touch nGen (issue #98).
    if (!requestedModel.startsWith(NGEN_ALIAS_PREFIX)) return { backend: 'gateway' };
    const candidate = ngenCandidate(requestedModel);
    let models;
    try {
        models = await ngenDiscoverModels();
    } catch (err) {
        throw new Error(`nGen service is off (${ngenBaseUrl}: ${err.message}) — "${requestedModel}" names an nGen model and has no dispatch path`);
    }
    if (models.some((m) => m.id === candidate)) return { backend: 'ngen', model: candidate, models };
    throw new Error(`nGen has no model "${candidate}" — live list: ${formatNgenModels(models)}`);
}

// MCP progress notifications carry numbers; nGen progress shape is the
// engine's own, so pick the common numeric fields and skip the rest.
function progressPercent(progress) {
    if (typeof progress === 'number') return progress;
    if (!progress || typeof progress !== 'object') return null;
    if (Number.isFinite(progress.percent)) return progress.percent;
    if (Number.isFinite(progress.value) && Number.isFinite(progress.max) && progress.max > 0) {
        return (progress.value / progress.max) * 100;
    }
    return null;
}

// Submit to nGen's job API and poll to a terminal state. The residency gate
// (503 + activeModel) is normal one-GPU service behavior — surfaced as
// guidance, never retried behind the user's back. Client cancellation and the
// wall-clock deadline DELETE the job: nGen then dequeues or interrupts the
// GPU work itself, unlike a caller that merely stops waiting. Jobs are
// in-memory server-side — a 404 mid-poll means nGen restarted; resubmit.
async function ngenGenerate(params, ctx) {
    const model = params.model;
    let models;
    try {
        models = await ngenDiscoverModels();
    } catch (err) {
        throw new Error(`nGen service is off (${ngenBaseUrl}: ${err.message}) — local models unavailable`);
    }
    if (!models.some((m) => m.id === model)) {
        throw new Error(`nGen has no model "${model}" — live list: ${formatNgenModels(models)}`);
    }

    let job;
    try {
        ({ job } = await ngen.submit(params));
    } catch (err) {
        if (err instanceof ModelBusyError) {
            const active = err.body?.activeModel ?? 'another model';
            throw new Error(`nGen is busy: "${model}" can't start — "${active}" holds the GPU. Retry in ~${err.retryAfter}s or switch to "${active}".`);
        }
        if (err instanceof NgenError) throw new Error(`nGen dispatch failed (${ngenBaseUrl}: ${err.message})`);
        throw err;
    }

    const deadline = Date.now() + ngenJobTimeoutMs;
    let lastProgress = '';
    for (;;) {
        if (ctx?.signal?.aborted) {
            await ngen.cancel(job.id).catch((err) => logger.warn(`[image] nGen cancel after client abort failed: ${err.message}`, null, 'Image'));
            throw new Error(`image_generate: cancelled — nGen job ${job.id} interrupt requested (GET /v1/jobs/${job.id} confirms the final state)`);
        }
        if (Date.now() > deadline) {
            await ngen.cancel(job.id).catch((err) => logger.warn(`[image] nGen cancel after deadline failed: ${err.message}`, null, 'Image'));
            throw new Error(`image_generate: nGen job ${job.id} exceeded ${Math.round(ngenJobTimeoutMs / 1000)}s and was cancelled`);
        }
        let current;
        try {
            ({ job: current } = await ngen.job(job.id));
        } catch (err) {
            if (err instanceof NotFoundError) {
                throw new Error(`nGen job ${job.id} is gone (404) — the service restarted and dropped its in-memory job list; resubmit`);
            }
            if (err instanceof NgenError) throw new Error(`nGen poll failed (${err.message})`);
            throw err;
        }
        const progressText = current.progress == null ? '' : (typeof current.progress === 'string' ? current.progress : JSON.stringify(current.progress));
        if (progressText !== lastProgress) {
            lastProgress = progressText;
            logger.info(`[image] nGen job ${job.id.slice(0, 8)} ${current.state}${progressText ? ` ${progressText}` : ''}`, null, 'Image');
            const pct = progressPercent(current.progress);
            if (pct != null) ctx?.progress?.(`nGen ${model}`, Math.round(pct), 100);
        }
        if (current.state === 'done') return current;
        if (current.state === 'error') throw new Error(`nGen job failed: ${current.error ?? 'engine error without a message'}`);
        if (current.state === 'cancelled') throw new Error('nGen job was cancelled');
        await new Promise((resolve) => setTimeout(resolve, ngenPollMs));
    }
}

export async function image_generate(args, ctx) {
    if (typeof args?.prompt !== 'string' || args.prompt.length === 0) {
        throw new Error('image_generate: "prompt" (non-empty string) is required');
    }

    const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null;
    const route = await routeModel(requestedModel);
    const hasReferences = Array.isArray(args.references) && args.references.length > 0;
    let slots;
    let meta;

    if (route.backend === 'ngen') {
        // Params pass through verbatim — the engine validates them against the
        // model's own profile (size grid, ratio enum, PNG-only init_image) and
        // a 400 names the violated knob. No default size is invented here:
        // each model carries its own default_size.
        const params = { model: route.model, prompt: args.prompt };
        if (args.size) params.size = args.size;
        if (args.aspect_ratio) params.aspect_ratio = args.aspect_ratio;
        if (args.seed != null) params.seed = args.seed;
        if (hasReferences) {
            params.init_image = resolveReference(args.references[0]);
            if (args.references.length > 1) params.reference_images = args.references.slice(1).map(resolveReference);
        }
        if (args.extra_body) Object.assign(params, args.extra_body);

        logger.info(`[image] nGen: "${args.prompt.slice(0, 80)}" on ${route.model}${hasReferences ? ` (${args.references.length} refs)` : ''}`, null, 'Image');
        const done = await ngenGenerate(params, ctx);

        const artifacts = Array.isArray(done.artifacts) ? done.artifacts : [];
        if (artifacts.length === 0) throw new Error(`image_generate: nGen job ${done.id} finished but carried no artifacts`);
        slots = [];
        const failed = [];
        for (const [idx, artifact] of artifacts.entries()) {
            if (typeof artifact?.url !== 'string' || !artifact.url) {
                failed.push(`artifact ${idx + 1} carries no url`);
                continue;
            }
            // The jobs API returns relative /files/... URLs; the sync path
            // returns absolute ones. Normalize at this boundary.
            const url = artifact.url.startsWith('/') ? `${ngenBaseUrl}${artifact.url}` : artifact.url;
            const { b64, mediaType } = await fetchImageBytes(url);
            slots.push({ raw: b64, mediaType, item: {} });
        }
        if (slots.length === 0) {
            throw new Error(`image_generate: nGen returned ${artifacts.length} artifact(s) but none had a url${failed.length ? `: ${failed.join('; ')}` : ''}`);
        }
        meta = { backend: 'ngen', model: route.model, baseUrl: ngenBaseUrl, jobId: done.id, usage: done.usage ?? null, models: route.models, failed };
    } else {
        // Gateway cloud path — unchanged behavior. Failures now carry both
        // live lists, so a bare id that only nGen serves points at its alias
        // instead of silently rendering anywhere (issue #98).
        const body = { prompt: args.prompt };
        if (args.model) body.model = args.model;
        if (args.size) body.size = args.size;
        if (args.aspect_ratio) body.aspect_ratio = args.aspect_ratio;
        if (!args.size && !args.aspect_ratio && !hasReferences) body.size = defaultSize;
        if (args.seed != null) body.seed = args.seed;
        if (args.extra_body) body.extra_body = args.extra_body;
        if (hasReferences) {
            body.input_references = args.references.map(resolveReference);
        }

        const headers = { 'Content-Type': 'application/json' };
        if (gatewayAccessKey) headers['Authorization'] = `Bearer ${gatewayAccessKey}`;

        logger.info(`[image] Generating: "${args.prompt.slice(0, 80)}"${body.input_references ? ` (${body.input_references.length} refs)` : ''}`, null, 'Image');

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let gen;
        try {
            const res = await fetch(`${gatewayHttp}/v1/images/generations`, {
                method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal
            });
            if (!res.ok) {
                const text = await res.text();
                throw new Error(await gatewayFailureNote(res.status, text, args.model));
            }
            gen = await res.json();
        } catch (err) {
            if (err.name === 'AbortError') throw new Error(`image_generate: gateway did not respond within ${timeoutMs / 1000}s`);
            throw err;
        } finally {
            clearTimeout(timer);
        }

        const images = Array.isArray(gen?.data) ? gen.data : [];
        if (images.length === 0) {
            throw new Error('image_generate: gateway returned no images');
        }

        const failed = [];
        slots = [];
        for (const [idx, item] of images.entries()) {
            const slot = await resolveImageSlot(item, idx, failed);
            if (slot) slots.push(slot);
        }
        if (slots.length === 0) {
            throw new Error(`image_generate: ${images.length} image slot(s) came back but none carried bytes${failed.length > 0 ? ` — upstream: ${failed.join('; ')}` : ''}`);
        }
        meta = { backend: 'gateway', model: gen.model ?? args.model ?? null, usage: gen.usage ?? null, failed };
    }

    // Render variants + persist, one output set per returned image
    const slug = slugify(args.name ?? args.prompt);
    const outputs = [];

    for (let idx = 0; idx < slots.length; idx++) {
        const { raw, mediaType, item: img } = slots[idx];
        const base = uniqueBase(slots.length > 1 ? `${slug}-${idx + 1}` : slug);
        const dir = path.join(storageRoot, imageDir);
        const files = {};
        let thumb = null;
        let vector = false;
        let previewError = null;
        const sidecarName = `${base}.json`;
        const writeSidecar = (extra = {}) => {
            const sidecar = {
                name: base,
                created: new Date().toISOString(),
                prompt: args.prompt,
                model: meta.model,
                backend: meta.backend,
                ...(meta.backend === 'ngen' ? { ngen: { baseUrl: meta.baseUrl, jobId: meta.jobId } } : {}),
                request: {
                    size: args.size ?? null,
                    aspect_ratio: args.aspect_ratio ?? null,
                    seed: args.seed ?? null,
                    extra_body: args.extra_body ?? null
                },
                references: args.references ?? [],
                lineage: (args.references ?? []).filter(r => !/^https?:\/\//i.test(r)),
                source: { media_type: mediaType, revised_prompt: img.revised_prompt ?? null },
                usage: meta.usage ?? null,
                cost: meta.usage?.cost ?? null,
                ...extra,
                files
            };
            fs.writeFileSync(path.join(dir, sidecarName), JSON.stringify(sidecar, null, 2));
        };

        if (isSvgPayload(mediaType, raw)) {
            // Vector output: the SVG source IS the deliverable — the size-variant
            // set is meaningless (unbounded rescaling) and the PNG re-encode would
            // replace the vector original with a raster copy. Persist the source
            // verbatim plus two raster derivatives for inline display.
            const svgBuf = Buffer.from(raw, 'base64');
            const svgName = `${base}.svg`;
            fs.writeFileSync(path.join(dir, svgName), svgBuf);
            const intrinsic = svgIntrinsicSize(svgBuf);
            files.svg = { path: `${imageDir}/${svgName}`, width: intrinsic?.width ?? null, height: intrinsic?.height ?? null, bytes: svgBuf.length };
            vector = true;

            const validationError = !/<\/svg>\s*$/i.test(svgBuf.toString('utf8'))
                ? 'vector output is not a complete, well-formed SVG (missing closing </svg>)'
                : null;
            if (validationError) {
                writeSidecar({ validation: { ok: false, error: validationError } });
                throw new Error(`image_generate: ${validationError}; generated source preserved at ${files.svg.path}, metadata at ${imageDir}/${sidecarName}`);
            }

            try {
                const preview = await renderVariant(raw, 1280); // shrink-only → intrinsic size when smaller
                const thumbRender = await renderVariant(raw, 180);
                const previewName = `${base}_preview.webp`;
                const thumbName = `${base}_thumb.webp`;
                fs.writeFileSync(path.join(dir, previewName), Buffer.from(preview.base64, 'base64'));
                fs.writeFileSync(path.join(dir, thumbName), Buffer.from(thumbRender.base64, 'base64'));
                files.svg.width ??= preview.width;
                files.svg.height ??= preview.height;
                files.preview = { path: `${imageDir}/${previewName}`, width: preview.width, height: preview.height, bytes: Buffer.from(preview.base64, 'base64').length };
                files.thumb = { path: `${imageDir}/${thumbName}`, width: thumbRender.width, height: thumbRender.height, bytes: Buffer.from(thumbRender.base64, 'base64').length };
                thumb = preview.base64;
            } catch (err) {
                previewError = err.message;
                logger.error(`[image] Preview render failed for ${files.svg.path}; SVG and sidecar preserved: ${previewError}`, null, 'Image');
            }
        } else {
            const variants = await Promise.all(sizes.map(s => renderVariant(raw, s.maxDimension)));
            const original = await renderOriginal(raw);

            for (let v = 0; v < sizes.length; v++) {
                const fileName = `${base}_${sizes[v].name}.webp`;
                const buf = Buffer.from(variants[v].base64, 'base64');
                fs.writeFileSync(path.join(dir, fileName), buf);
                const relPath = `${imageDir}/${fileName}`;
                files[sizes[v].name] = { path: relPath, width: variants[v].width, height: variants[v].height, bytes: buf.length };
                if (sizes[v].name === '1280') thumb = variants[v].base64; // largest derived variant — inline preview keeps the detail
            }

            // PNG original — last entry in files so the text table lists it after the sizes
            const pngName = `${base}_full.png`;
            fs.writeFileSync(path.join(dir, pngName), original.buf);
            files.png = { path: `${imageDir}/${pngName}`, width: original.width, height: original.height, bytes: original.buf.length };
        }

        writeSidecar({ preview: previewError ? { status: 'failed', error: previewError } : { status: 'rendered' } });
        outputs.push({ base, sidecar: `${imageDir}/${sidecarName}`, files, thumb, vector, previewError });
        logger.info(`[image] Wrote ${base} (${vector ? `svg source${previewError ? ' (preview failed)' : ' + preview/thumb raster'}` : `${sizes.length} webp sizes + png original`} + sidecar)`, null, 'Image');
    }

    // 3. Result: text file list + inline thumbnail of the first image
    const lines = outputs.map(o => {
        const fileLines = Object.entries(o.files)
            .map(([size, f]) => `  ${size.padEnd(5)} ${f.width ?? '?'}x${f.height ?? '?'}  ${(f.bytes / 1024).toFixed(0).padStart(5)} KB  ${f.path}`)
            .join('\n');
        return `${o.base}\n${fileLines}\n  meta  ${o.sidecar}`;
    });
    const model = meta.model ?? '(gateway default)';
    const cost = meta.usage?.cost != null ? ` · cost ${meta.usage.cost}` : '';
    const origin = meta.backend === 'ngen' ? ` · nGen ${meta.baseUrl} · job ${meta.jobId.slice(0, 8)}` : '';
    const vectors = outputs.filter(o => o.vector).length;
        const guidance = vectors === outputs.length
        ? 'The .svg is the source of truth — it scales to any size losslessly, so use it wherever the target accepts vectors. The _preview/_thumb webp files are rasters of it for display only (regenerate them at any size with nMedia instead of rescaling these).'
            : vectors === 0
                ? 'Copy whichever sizes you need from storage (images/) — use the _full.png original for platforms that reject webp (YouTube et al.).'
                : `Mixed output: ${vectors} vector and ${outputs.length - vectors} raster image${outputs.length - vectors > 1 ? 's' : ''}. The .svg files are losslessly scalable sources; the raster sets carry the webp sizes plus a _full.png original (for platforms that reject webp, e.g. YouTube).`;
    const previewFailures = outputs.filter((o) => o.previewError);
    const previewWarning = previewFailures.length > 0
        ? `\n\nPreview rendering failed for ${previewFailures.map((o) => o.base).join(', ')}. The generated SVG source and .json sidecar were preserved; the sidecar records the renderer error.`
        : '';
    const ngenStatus = meta.backend === 'ngen' && Array.isArray(meta.models) && meta.models.length > 0
        ? `\n\nnGen at dispatch: ${formatNgenModels(meta.models)} — a busy/resident model holds the one GPU; other models answer 503 until it drains.`
        : '';
    const text = `Generated ${outputs.length} image${outputs.length > 1 ? 's' : ''} · model ${model}${origin}${cost}\n\n${lines.join('\n\n')}\n\n${guidance} Full prompt, parameters, usage and lineage are in the .json sidecar.${previewWarning}${ngenStatus}${meta.failed.length > 0 ? `\n\n${meta.failed.length} of ${slots.length} upstream slot(s) returned no image: ${meta.failed.join('; ')}` : ''}`;

    const content = [{ type: 'text', text }];
    if (outputs[0].thumb) {
        content.push({ type: 'image', data: outputs[0].thumb, mimeType: 'image/webp' });
    }
    return { content, isError: false };
}

// ── image.ingest ────────────────────────────────────────────────────────────
// Hand an existing image to the calling model as an MCP image block. The point is
// perception, not conversion: resizing exists only to keep the block cheap.
// Everything is bounded — count, source bytes, block bytes — because the output
// goes straight into a context window and an unbounded tool is a denial of service
// against the caller.

const INGEST_MAX_SOURCES = 4;

function imageSize(buf) {
    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime: 'image/png' };
    }
    if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
        return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), mime: 'image/gif' };
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        for (let i = 2; i + 9 < buf.length;) {
            if (buf[i] !== 0xff) { i += 1; continue; }
            const marker = buf[i + 1];
            if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
            const len = buf.readUInt16BE(i + 2);
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), mime: 'image/jpeg' };
            }
            i += 2 + len;
        }
        return { width: null, height: null, mime: 'image/jpeg' };
    }
    const head = buf.subarray(0, 1024).toString('utf8');
    if (/<svg[\s>]/i.test(head)) {
        const w = /<svg[^>]*\bwidth="([\d.]+)/i.exec(head);
        const h = /<svg[^>]*\bheight="([\d.]+)/i.exec(head);
        if (w && h) return { width: Math.round(Number(w[1])), height: Math.round(Number(h[1])), mime: 'image/svg+xml' };
        const vb = /viewBox="([\d.\s,-]+)"/i.exec(head);
        if (vb) {
            const p = vb[1].trim().split(/[\s,]+/).map(Number);
            if (p.length === 4) return { width: Math.round(p[2]), height: Math.round(p[3]), mime: 'image/svg+xml' };
        }
    }
    return { width: null, height: null, mime: null };
}

function ingestRoots() {
    return [path.resolve(storageRoot), ...(ingestAllowedRoots ?? []).map((r) => path.resolve(r))];
}

function resolveIngestSource(source) {
    if (/^https?:\/\//i.test(source)) return { kind: 'url', url: source };
    if (/^data:/i.test(source)) return { kind: 'data', uri: source };
    const abs = path.isAbsolute(source) ? path.resolve(source) : path.resolve(storageRoot, source);
    const roots = ingestRoots();
    const allowed = roots.some((root) => abs === root || abs.startsWith(root + path.sep));
    if (!allowed) {
        throw new Error(`image_ingest: "${source}" resolves to ${abs}, outside the allowed roots (${roots.join(', ')}). Add a root to agents.image.ingestRoots.`);
    }
    if (!fs.existsSync(abs)) throw new Error(`image_ingest: no such file: ${source}`);
    return { kind: 'file', path: abs };
}

async function nmediaCrop(base64, region, sourceSize, format, qualityValue) {
    const [sourceWidth, sourceHeight] = sourceSize;
    if (!sourceWidth || !sourceHeight) {
        throw new Error('cannot crop: the source dimensions could not be read from its header');
    }
    // nMedia's region takes FRACTIONS of the raster (left * width), not pixels.
    const clamp = (v) => Math.min(1, Math.max(0, v));
    const crop = {
        type: 'region',
        left: clamp(region.x / sourceWidth),
        top: clamp(region.y / sourceHeight),
        right: clamp((region.x + region.w) / sourceWidth),
        bottom: clamp((region.y + region.h) / sourceHeight)
    };
    if (crop.right <= crop.left || crop.bottom <= crop.top) {
        throw new Error(`cannot crop: region ${JSON.stringify(region)} falls outside the ${sourceWidth}x${sourceHeight} source`);
    }

    const res = await fetch(`${nMediaUrl}/v1/process/image/crop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base64, crop, quality: qualityValue, format })
    });
    if (!res.ok) throw new Error(`nMedia crop ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    const first = (json.crops ?? json.data?.crops ?? [])[0];
    if (!first?.base64) throw new Error('nMedia crop returned no image');
    return {
        base64: stripDataUri(first.base64),
        width: first.width ?? region.w,
        height: first.height ?? region.h
    };
}

async function nmediaFit(base64, { format, maxDimension, qualityValue }) {
    const res = await fetch(`${nMediaUrl}/v1/process/image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            base64,
            format,
            max_dimension: maxDimension,
            quality: qualityValue,
            response_type: 'base64'
        })
    });
    if (!res.ok) throw new Error(`nMedia ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    const payload = json.data ?? json;
    if (!payload.base64) throw new Error('nMedia returned no image');
    return { base64: stripDataUri(payload.base64), width: payload.width, height: payload.height };
}

export async function image_ingest(args) {
    const sources = Array.isArray(args?.sources) ? args.sources : [args?.source];
    if (sources.length === 0 || sources.some((s) => typeof s !== 'string' || !s.trim())) {
        throw new Error('image_ingest: "source" (string) or "sources" (array of strings) is required');
    }
    if (sources.length > INGEST_MAX_SOURCES) {
        throw new Error(`image_ingest: at most ${INGEST_MAX_SOURCES} images per call (${sources.length} given). A contact sheet is the caller's job.`);
    }

    const maxDimension = args?.max_dimension ?? 1600;
    const format = ['webp', 'jpeg', 'png'].includes(args?.format) ? args.format : 'png';
    const qualityValue = Math.min(100, Math.max(1, args?.quality ?? 82));
    const region = args?.region ?? null;
    const upscale = Math.min(3, Math.max(1, args?.upscale ?? 1));

    if (region && !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(region[k]))) {
        throw new Error('image_ingest: region needs numeric x, y, w, h in source pixels');
    }

    const images = [];
    const metas = [];

    for (const source of sources) {
        const resolved = resolveIngestSource(source);
        let buf;
        let mime = null;

        if (resolved.kind === 'url') {
            const res = await fetch(resolved.url, { signal: AbortSignal.timeout(30000) });
            if (!res.ok) throw new Error(`image_ingest: ${resolved.url} → ${res.status}`);
            buf = Buffer.from(await res.arrayBuffer());
            mime = res.headers.get('content-type');
        } else if (resolved.kind === 'data') {
            const m = /^data:([^;]+);base64,(.*)$/s.exec(resolved.uri);
            if (!m) throw new Error('image_ingest: malformed data URI');
            mime = m[1];
            buf = Buffer.from(m[2], 'base64');
        } else {
            buf = fs.readFileSync(resolved.path);
        }

        if (buf.length > ingestMaxSourceBytes) {
            throw new Error(`image_ingest: ${source} is ${(buf.length / 1048576).toFixed(1)} MB — over the ${Math.round(ingestMaxSourceBytes / 1048576)} MB source limit`);
        }

        const probed = imageSize(buf);
        const originalSize = [probed.width, probed.height];
        let current = {
            base64: buf.toString('base64'),
            width: probed.width,
            height: probed.height,
            mime: probed.mime ?? mime ?? mimeFromExt(source)
        };
        let resizedBy = 'passthrough';
        let cropApplied = null;
        let upscaled = false;
        const isSvg = /<svg[\s>]/i.test(buf.subarray(0, 1024).toString('utf8'));
        const longest = Math.max(current.width ?? 0, current.height ?? 0);
        const cap = maxDimension > 0 ? maxDimension : 0;
        const wantLongest = upscale > 1 && longest > 0 ? Math.round(longest * upscale) : null;

        // Order matters, and nMedia's limits dictate it: max_dimension is a TARGET
        // for an SVG (it rasterizes bigger) but a cap for a raster (it never
        // enlarges), and crop and resize do not combine in one call. So an SVG is
        // rendered at the working size first, the region is cut from that raster,
        // and a bitmap is only ever shrunk afterwards.
        if (isSvg) {
            const renderTarget = wantLongest ?? (cap && (longest === 0 || longest > cap) ? cap : null);
            if (renderTarget && renderTarget !== longest) {
                try {
                    const fitted = await nmediaFit(current.base64, { format, maxDimension: renderTarget, qualityValue });
                    current = { ...fitted, mime: `image/${format}` };
                    resizedBy = 'nmedia';
                    upscaled = renderTarget > longest;
                } catch (err) {
                    logger.warn(`[image] ingest rasterize failed for ${source}: ${err.message}`, null, 'Image');
                }
            }
        }

        // A requested format is a promise. Without this, asking for png on an image
        // that needs no resize returned the original webp bytes labelled webp —
        // which is how a host that rejects webp rejected a call that asked for png.
        if (current.mime !== `image/${format}`) {
            try {
                const native = Math.max(current.width ?? 0, current.height ?? 0) || cap || 1024;
                const fitted = await nmediaFit(current.base64, { format, maxDimension: Math.round(native), qualityValue });
                current = { ...fitted, mime: `image/${format}` };
                resizedBy = 'nmedia';
            } catch (err) {
                logger.warn(`[image] ingest format conversion failed for ${source}: ${err.message}`, null, 'Image');
            }
        }

        if (region) {
            try {
                // The region is in SOURCE pixels, so the fractions are computed from
                // the source size — not from the working raster, which may already
                // have been rendered larger.
                const sourceDims = [probed.width ?? current.width, probed.height ?? current.height];
                const cropped = await nmediaCrop(current.base64, region, sourceDims, format, qualityValue);
                current = { ...cropped, mime: `image/${format}` };
                cropApplied = region;
                resizedBy = 'nmedia';
                if (upscale > 1) upscaled = true;
            } catch (err) {
                logger.warn(`[image] ingest crop failed for ${source}: ${err.message}`, null, 'Image');
            }
        }

        // A bitmap is only ever shrunk, and only after cropping.
        if (!isSvg && cap) {
            const l = Math.max(current.width ?? 0, current.height ?? 0);
            if (l > cap) {
                try {
                    const fitted = await nmediaFit(current.base64, { format, maxDimension: cap, qualityValue });
                    current = { ...fitted, mime: `image/${format}` };
                    resizedBy = 'nmedia';
                } catch (err) {
                    logger.warn(`[image] ingest resize failed for ${source}: ${err.message}`, null, 'Image');
                }
            }
        }

        // A block over the ceiling is worse than a smaller picture: halve until it
        // fits rather than truncating, which would corrupt it.
        let guard = 0;
        while (current.base64.length > ingestMaxBlockBytes && guard < 3) {
            const next = Math.max(320, Math.round((current.width || cap) * 0.6));
            const fitted = await nmediaFit(current.base64, { format, maxDimension: next, qualityValue });
            current = { ...fitted, mime: `image/${format}` };
            resizedBy = 'nmedia';
            guard += 1;
        }
        if (current.base64.length > ingestMaxBlockBytes) {
            throw new Error(`image_ingest: ${source} still returns ${(current.base64.length / 1048576).toFixed(1)} MB of base64 after three downscales — reduce max_dimension or crop a region`);
        }

        images.push({ type: 'image', data: current.base64, mimeType: current.mime });
        metas.push({
            source,
            resolved: resolved.path ?? resolved.url ?? '(data uri)',
            originalBytes: buf.length,
            returnedBytes: Buffer.from(current.base64, 'base64').length,
            originalSize,
            returnedSize: [current.width, current.height],
            crop: cropApplied,
            upscale: upscale > 1 ? (upscaled ? upscale : 'refused: nMedia cannot enlarge a bitmap — pass an SVG or a larger source') : null,
            format,
            quality: qualityValue,
            resizedBy
        });
    }

    const label = typeof args?.label === 'string' && args.label.trim() ? `${args.label.trim()}\n\n` : '';
    const text = `${label}${JSON.stringify({ images: metas, count: metas.length }, null, 2)}\n\n` +
        'if you cannot see an image above, this client or model did not accept the image block — say so rather than guessing what it contained.';

    return { content: [...images, { type: 'text', text }], isError: false };
}
