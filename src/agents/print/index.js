import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { fork } from 'child_process';
import { createRequire } from 'module';
import puppeteer from 'puppeteer';
import { initEditor, shutdownEditor } from './editor-api.js';
import { chromeTemplate, fitChromeMargins, lengthToMm, pageDimensions, PX_PER_MM } from './document.js';

export { chromeTemplate };

const require = createRequire(import.meta.url);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const NUI_ROOT = path.join(PROJECT_ROOT, 'src', 'nui_wc2', 'NUI');

let storageRoot;
let outputRoot;
let conf;
let server;
let serverPort;
const jobs = new Map();

// The render page's own files, read once at start together with the code that
// drives them. Read from disk per request they would pair whatever is on disk
// now with the API of the last start, so an edit made while the server runs
// half-applies — markers in a delivered PDF, a front end without its routes.
// The render page and the editor preview share document.js; it is served next
// to page.js so the page's own import resolves.
const RENDER_FILES = {
    'page.js': 'text/javascript; charset=utf-8',
    'document.js': 'text/javascript; charset=utf-8',
    'print.css': 'text/css; charset=utf-8'
};
const renderAssets = {};

const MIME = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4'
};

function confined(root, relative) {
    const resolved = path.resolve(root, relative);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error('path escapes served root');
    return resolved;
}

function withinRoot(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

// The URL carries the document's directory below the token. URL normalization
// can then consume "../" segments without consuming the token itself. The
// server maps that virtual path back below this job's explicit allowed root.
export function sourceBaseUrl(token, sourceRoot, baseDir) {
    if (!withinRoot(sourceRoot, baseDir)) throw new Error('print.render: document base escapes source root');
    const relative = path.relative(sourceRoot, baseDir);
    const prefix = relative.split(path.sep).filter(Boolean).map(encodeURIComponent).join('/');
    return `/source/${token}/${prefix ? prefix + '/' : ''}`;
}

function serveFile(res, absolute) {
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
        res.writeHead(404).end('not found');
        return;
    }
    res.writeHead(200, {
        'content-type': MIME[path.extname(absolute).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store'
    });
    fs.createReadStream(absolute).pipe(res);
}

function renderHtml(token, source, options, base) {
    const payload = JSON.stringify({ token, source, options, base }).replaceAll('<', '\\u003c');
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MD-Blocks print</title>
<link rel="stylesheet" href="/nui/css/nui-theme.css">
<link rel="stylesheet" href="/agent/print.css">
<style id="print-page-options"></style>
</head>
<body>
<script type="application/json" id="print-job">${payload}</script>
<div id="output"></div>
<script type="module" src="/agent/page.js"></script>
</body>
</html>`;
}

async function handleRequest(req, res) {
    try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (req.method !== 'GET') {
            res.writeHead(405).end('method not allowed');
            return;
        }
        if (url.pathname === '/favicon.ico') {
            res.writeHead(204).end();
            return;
        }
        if (url.pathname.startsWith('/nui/')) {
            serveFile(res, confined(NUI_ROOT, decodeURIComponent(url.pathname.slice(5))));
            return;
        }
        if (url.pathname.startsWith('/agent/')) {
            const name = decodeURIComponent(url.pathname.slice(7));
            if (!(name in renderAssets)) {
                res.writeHead(404).end('not found');
                return;
            }
            res.writeHead(200, { 'content-type': RENDER_FILES[name], 'cache-control': 'no-store' }).end(renderAssets[name]);
            return;
        }
        const render = /^\/render\/([0-9a-f-]+)$/.exec(url.pathname);
        if (render) {
            const job = jobs.get(render[1]);
            if (!job) {
                res.writeHead(404).end('render not found');
                return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(renderHtml(job.token, job.source, job.options, job.base));
            return;
        }
        const source = /^\/source\/([0-9a-f-]+)\/(.*)$/.exec(url.pathname);
        if (source) {
            const job = jobs.get(source[1]);
            if (!job) {
                res.writeHead(404).end('source not found');
                return;
            }
            serveFile(res, confined(job.sourceRoot, decodeURIComponent(source[2])));
            return;
        }
        res.writeHead(404).end('not found');
    } catch (error) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(error.message);
    }
}

export async function init(context) {
    storageRoot = context.config.agents?.storage?.root;
    if (!storageRoot) throw new Error('[print] config agents.storage.root is required');
    storageRoot = path.resolve(storageRoot);

    conf = {
        folder: 'prints',
        maxPages: 100,
        previewWidth: 1240,
        previewTimeoutMs: 120000,
        chromeGapMm: 8,
        chromeInsetMm: 5,
        maxChromeFraction: 0.35,
        ...(context.config.agents?.print ?? {})
    };
    // PDFium left this repo with the nConvert engine (2026-11-11): the addon and
    // its DLLs are configured paths inside the engine installation. Missing config
    // keys are a config error and stop startup; a missing addon file is an external
    // dependency — it must not take the whole server down, so print fails per call
    // with the path in the message (same posture as the nconvert service).
    for (const key of ['pdfiumModule', 'pdfiumPath']) {
        if (!conf[key]) throw new Error(`[print] config agents.print.${key} is required (PDFium ships with the nConvert engine)`);
    }
    if (!fs.existsSync(pdfiumModulePath())) {
        console.warn(`[print] PDFium addon not found at ${pdfiumModulePath()} — print will fail until agents.print.pdfiumModule is corrected`);
    }
    outputRoot = path.join(storageRoot, conf.folder);
    fs.mkdirSync(outputRoot, { recursive: true });
    for (const name of Object.keys(RENDER_FILES)) renderAssets[name] = fs.readFileSync(path.join(__dirname, name));
    const parentOrigins = (conf.parentOrigins ?? []).map((value) => {
        const origin = new URL(value);
        if ((origin.protocol !== 'http:' && origin.protocol !== 'https:') || origin.origin !== value) {
            throw new Error(`[print] parentOrigins entries must be exact HTTP(S) origins: ${value}`);
        }
        return origin.origin;
    });

    server = http.createServer(handleRequest);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    serverPort = server.address().port;
    initEditor(context, {
        createRenderSession,
        resolveExisting,
        storageRoot,
        outputRoot,
        nuiRoot: NUI_ROOT,
        parentOrigins,
        chromeInsetMm: conf.chromeInsetMm,
        chromeGapMm: conf.chromeGapMm,
        maxChromeFraction: conf.maxChromeFraction
    });
    return { status: 'initialized', folder: conf.folder };
}

export async function shutdown() {
    await shutdownEditor();
    killRasterWorker();
    if (!server) return;
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server = null;
}

function slugify(value) {
    return String(value).toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .trim().split(/\s+/).slice(0, 6).join('-')
        .replace(/-+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '') || 'document';
}

function localTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function uniqueFolder(slug) {
    const stamp = localTimestamp();
    let candidate = path.join(outputRoot, `${stamp}_${slug}`);
    let index = 2;
    while (fs.existsSync(candidate)) candidate = path.join(outputRoot, `${stamp}_${slug}-${index++}`);
    return candidate;
}

function storageRelative(absolute) {
    return path.relative(storageRoot, absolute).replaceAll('\\', '/');
}

function resolveExisting(inputPath, kind) {
    if (typeof inputPath !== 'string' || !inputPath.trim()) throw new Error(`${kind}: "path" is required`);
    const absolute = path.isAbsolute(inputPath) ? path.resolve(inputPath) : confined(storageRoot, inputPath);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) throw new Error(`${kind}: file not found: ${inputPath}`);
    return absolute;
}

function resolveBase(inputPath) {
    if (!inputPath) return storageRoot;
    const absolute = path.isAbsolute(inputPath) ? path.resolve(inputPath) : confined(storageRoot, inputPath);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) throw new Error(`print.render: basePath is not a directory: ${inputPath}`);
    return absolute;
}

function stringArray(value, name) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new Error(`print.render: ${name} must be an array of non-empty MD-Blocks IDs`);
    }
    if (new Set(value).size !== value.length) throw new Error(`print.render: ${name} contains duplicate IDs`);
    return value;
}

function pageSelection(value, defaultValue = null) {
    if (value === undefined) return defaultValue;
    if (!Array.isArray(value) || value.length === 0 || value.some((page) => !Number.isInteger(page) || page < 1)) {
        throw new Error('print: pages must be a non-empty array of positive 1-based integers');
    }
    return [...new Set(value)].sort((a, b) => a - b);
}

function previewWidth(value) {
    const width = value ?? conf.previewWidth;
    if (!Number.isInteger(width) || width < 320 || width > 3000) throw new Error('print: width must be an integer from 320 to 3000');
    return width;
}

function pdfiumDir() {
    return path.isAbsolute(conf.pdfiumPath) ? conf.pdfiumPath : path.resolve(PROJECT_ROOT, conf.pdfiumPath);
}

function pdfiumModulePath() {
    const resolved = path.isAbsolute(conf.pdfiumModule) ? conf.pdfiumModule : path.resolve(PROJECT_ROOT, conf.pdfiumModule);
    if (!fs.existsSync(resolved)) {
        throw new Error(`[print] PDFium addon not found at ${resolved} — PDFium ships with the nConvert engine; set agents.print.pdfiumModule`);
    }
    return resolved;
}

// ── PDFium raster worker ──────────────────────────────────────────────────
// PDFium binds once per process, so all rasterization runs in one long-lived
// worker that every job reuses. Jobs are serialized: the work is CPU-bound, so
// concurrent jobs would only compete and peak in memory.
const RASTER_IDLE_MS = 5 * 60 * 1000;
const rasterState = { worker: null, nextId: 1, idleTimer: null };
let rasterQueue = Promise.resolve();

function spawnRasterWorker() {
    const child = fork(path.join(__dirname, 'pdfium-worker.js'), { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
    const worker = { child, pending: new Map(), failure: null, stderr: '' };
    rasterState.worker = worker;
    child.stderr.on('data', (chunk) => { worker.stderr = (worker.stderr + chunk.toString()).slice(-8192); });
    // A dead worker takes every job it still holds with it, and only those:
    // pending jobs belong to the worker they were sent to.
    const failPending = (error) => {
        clearTimeout(rasterState.idleTimer);
        if (rasterState.worker === worker) rasterState.worker = null;
        const pending = [...worker.pending.entries()];
        worker.pending.clear();
        for (const [, job] of pending) {
            clearTimeout(job.timer);
            job.reject(new Error(`${job.tool}: ${error.message}`));
        }
    };
    child.on('message', (message) => {
        const job = worker.pending.get(message.id);
        if (!job) return;
        worker.pending.delete(message.id);
        clearTimeout(job.timer);
        // Structured cloning delivers a Buffer as a plain Uint8Array.
        if (message.ok) job.resolve(message.pages.map((page) => ({ page: page.page, png: Buffer.from(page.png.buffer, page.png.byteOffset, page.png.byteLength) })));
        else job.reject(new Error(`${job.tool}: ${message.error}`));
        if (rasterState.worker === worker && !worker.pending.size) scheduleRasterIdle();
    });
    child.on('exit', (code, signal) => failPending(worker.failure
        ?? new Error(`PDFium worker exited (code ${code ?? signal})${worker.stderr.trim() ? `: ${worker.stderr.trim()}` : ''}`)));
    child.on('error', failPending);
    return worker;
}

function scheduleRasterIdle() {
    clearTimeout(rasterState.idleTimer);
    rasterState.idleTimer = setTimeout(killRasterWorker, RASTER_IDLE_MS);
    rasterState.idleTimer.unref();
}

function killRasterWorker() {
    clearTimeout(rasterState.idleTimer);
    const worker = rasterState.worker;
    rasterState.worker = null;
    if (worker) worker.child.kill();
}

function rasterJob(tool, pdfBytes, { width, pages, limit }) {
    return new Promise((resolve, reject) => {
        const modulePath = pdfiumModulePath();
        const worker = rasterState.worker ?? spawnRasterWorker();
        clearTimeout(rasterState.idleTimer);
        const id = rasterState.nextId++;
        // A wedged native call cannot be interrupted; the worker is replaced.
        const timer = setTimeout(() => {
            worker.failure = new Error(`PDFium raster timed out after ${conf.previewTimeoutMs}ms`);
            if (rasterState.worker === worker) rasterState.worker = null;
            worker.child.kill();
        }, conf.previewTimeoutMs);
        worker.pending.set(id, { tool, resolve, reject, timer });
        worker.child.send({ id, modulePath, dllDir: pdfiumDir(), pdf: pdfBytes, width, onlyPages: pages ? pages.map((page) => page - 1) : [], limit });
    });
}

// Rasterizes 1-based pages of a PDF; `pages` null means every page up to
// `limit`. A page that does not exist is simply absent from the result.
function rasterPages(tool, pdfBytes, selection) {
    const run = rasterQueue.then(() => rasterJob(tool, pdfBytes, selection));
    rasterQueue = run.then(() => undefined, () => undefined);
    return run;
}

function writePageImages(folder, images) {
    fs.mkdirSync(folder, { recursive: true });
    return images.map(({ page, png }) => {
        const absolute = path.join(folder, `page-${String(page).padStart(3, '0')}.png`);
        fs.writeFileSync(absolute, png);
        return { page, path: storageRelative(absolute) };
    });
}

async function measureChrome(browser, html, slot, options) {
    if (!html) return 0;
    const [pageWidth] = pageDimensions(options);
    const measure = await browser.newPage();
    try {
        await measure.setViewport({ width: Math.round(pageWidth * PX_PER_MM), height: 600 });
        await measure.setContent(chromeTemplate(html, slot, options.margin, options.style, options.chrome, { chromeInsetMm: conf.chromeInsetMm }), { waitUntil: 'load' });
        const height = await measure.$eval('.print-chrome', (element) => element.getBoundingClientRect().height);
        // Negative margins extend the bleed visually but do not cancel the added
        // padding in getBoundingClientRect(); remove that padding for page fitting.
        return Math.max(0, height / PX_PER_MM - conf.chromeInsetMm);
    } finally {
        await measure.close();
    }
}

async function fitChrome(page, browser, rendered) {
    const options = rendered.options;
    const heights = {
        header: await measureChrome(browser, rendered.chrome.header, 'header', options),
        footer: await measureChrome(browser, rendered.chrome.footer, 'footer', options)
    };
    fitChromeMargins(options, heights, conf);
    await page.addStyleTag({
        content: `@page { size: ${options.format} ${options.orientation}; margin: ${options.margin.top} ${options.margin.right} ${options.margin.bottom} ${options.margin.left}; }`
    });
}

function imageContent(images) {
    return images.map((image) => ({ type: 'image', data: image.png.toString('base64'), mimeType: 'image/png' }));
}

// Marker spans are absolutely positioned, so the probe PDF and the final PDF
// paginate identically — which makes a text search on the probe a valid
// geometry probe for the delivered pages, not just a page-number lookup.
// Never occurs in extracted text: a query that only yields the page boxes.
const ABSENT_QUERY = '\uFFFF';
const ANY_PAGE = 0xffffffff;

function pdfTextSearch(pdfBytes, queries) {
    const native = require(pdfiumModulePath());
    return native.searchText(pdfBytes, pdfiumDir(), queries, ANY_PAGE).then(JSON.parse);
}

function countPages(pdfBytes) {
    return pdfTextSearch(pdfBytes, [ABSENT_QUERY]).then((found) => found.pages.length);
}

function pageBox(box) {
    return { width: Math.round(box.width * 100) / 100, height: Math.round(box.height * 100) / 100 };
}

async function measureTargets(pdfBytes, targets) {
    const marked = targets.filter((target) => target.marker);
    if (process.env.PRINT_PROBE_PDF) fs.writeFileSync(process.env.PRINT_PROBE_PDF, pdfBytes);
    const found = await pdfTextSearch(pdfBytes, marked.length ? marked.map((target) => target.marker) : [ABSENT_QUERY]);
    const measure = { pageCount: found.pages.length, pageSize: pageBox(found.pages[0]) };
    if (!marked.length) return measure;

    const boxes = new Map(found.pages.map((box) => [box.page, box]));
    // First match wins: marker texts share their whole prefix and differ only
    // in a trailing index, so "_1" also matches inside "_10".."_19"; taking the
    // last hit let a later spurious match overwrite the real one and moved a
    // target to an unrelated page. The marker text now ends in a separator, so
    // a query can no longer match inside a longer marker — and a query that
    // still matches twice has not been located unambiguously, which the caller
    // is told instead of being handed a page that may be wrong.
    const hits = new Map();
    const ambiguous = new Set();
    for (const hit of found.hits) {
        if (hits.has(hit.query)) ambiguous.add(hit.query);
        else hits.set(hit.query, hit);
    }
    measure.ambiguous = ambiguous.size;

    for (const target of marked) {
        const hit = hits.get(target.marker);
        if (!hit) continue;
        const box = boxes.get(hit.page);
        target.page = hit.page;
        target.y = Math.round((hit.y / box.height) * 10000) / 10000;
        target.pageWidth = Math.round(box.width * 100) / 100;
        target.pageHeight = Math.round(box.height * 100) / 100;
    }

    const missing = marked.filter((target) => !target.page);
    if (missing.length) {
        throw new Error(`print.render: could not locate semantic target(s) in the PDF text layer: ${missing.map((target) => target.id).join(', ')}`);
    }

    // Targets that shared a marker inherit the geometry measured for it.
    for (const target of targets) {
        if (target.owner === undefined) continue;
        const source = targets[target.owner];
        target.page = source.page;
        target.y = source.y;
        target.pageWidth = source.pageWidth;
        target.pageHeight = source.pageHeight;
    }
    if (process.env.PRINT_DEBUG_MARKERS) {
        console.log('[print] markers', JSON.stringify(targets
            .filter((target) => target.marker || target.owner !== undefined)
            .map((target) => `${target.id}|${target.marker ? 'marked' : `owner:${target.owner}`}|p${target.page}:${target.y}`)));
    }
    return measure;
}

const positionOf = (target) => (target.page ? `p${target.page}@${Math.round(target.y * 100)}%` : 'unplaced');

function targetLines(targets) {
    if (!targets.length) return ['Break targets: none (add id= to MD-Blocks directives to create semantic targets)'];
    return [
        `Break targets (${targets.length}; page@position on the page):`,
        ...targets.map((target) => `  ${target.id}  ${target.kind}${target.preset ? `/${target.preset}` : ''}  ${positionOf(target)}${target.heading ? ` — ${target.heading}` : ''}`)
    ];
}

// The textual stand-in for page pictures: what starts each page, how many
// break targets sit on it, and where the last of them starts.
function pageMapLines(targets, pageCount) {
    const starting = new Map();
    for (const target of targets) {
        if (!target.page) continue;
        if (!starting.has(target.page)) starting.set(target.page, []);
        starting.get(target.page).push(target);
    }
    const lines = [`Page map (${pageCount} page${pageCount === 1 ? '' : 's'}; first target, targets on the page, position of the last):`];
    for (let page = 1; page <= pageCount; page += 1) {
        const list = starting.get(page);
        if (!list) {
            lines.push(`  p${page}  no break target starts here`);
            continue;
        }
        const first = list[0];
        const last = list[list.length - 1];
        const label = (first.heading || first.text || '').slice(0, 48);
        lines.push(`  p${page}  ${String(list.length).padStart(2)} targets  last at ${String(Math.round(last.y * 100)).padStart(3)}%  ${first.id}${label ? `  ${label}` : ''}`);
    }
    return lines;
}

async function printPdf(page, rendered) {
    return page.pdf({
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: Boolean(rendered.chrome.header || rendered.chrome.footer),
        headerTemplate: chromeTemplate(rendered.chrome.header, 'header', rendered.options.margin, rendered.options.style, rendered.options.chrome, { chromeInsetMm: conf.chromeInsetMm }),
        footerTemplate: chromeTemplate(rendered.chrome.footer, 'footer', rendered.options.margin, rendered.options.style, rendered.options.chrome, { chromeInsetMm: conf.chromeInsetMm })
    });
}

// Rewrites break classes in place, in the page's own shared implementation, so
// an unknown ID fails the same way whether it arrives at load or on a warm
// render.
async function applyBreaks(page, options) {
    await page.evaluate((value) => window.__PRINT_SET_BREAKS__(value), {
        breakBefore: options.breakBefore ?? [],
        breakAfter: options.breakAfter ?? []
    });
}

async function openPrintPage({ source, baseDir, sourceRoot, options }) {
    const token = crypto.randomUUID();
    const base = sourceBaseUrl(token, sourceRoot, baseDir);
    jobs.set(token, { token, source, options, sourceRoot, base });
    const started = Date.now();
    const marks = {};
    const stamp = (name) => { marks[name] = Date.now() - started; };
    let browser;
    try {
        browser = await puppeteer.launch({
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        });
        stamp('chromeLaunch');
        const page = await browser.newPage();
        const warnings = [];
        page.on('console', (message) => {
            if (message.type() === 'warning' || message.type() === 'error') warnings.push(`${message.type()}: ${message.text()}`);
        });
        page.on('pageerror', (error) => warnings.push(`pageerror: ${error.message}`));
        await page.setViewport({ width: 1280, height: 960 });
        await page.emulateMediaType('print');
        // domcontentloaded, not networkidle0: the render page sets
        // __PRINT_RESULT__ only after fonts and images are settled, so waiting
        // for it is stricter — networkidle0 only added its 500 ms idle window.
        await page.goto(`http://127.0.0.1:${serverPort}/render/${token}?skip-init`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        stamp('pageLoad');
        await page.waitForFunction(() => window.__PRINT_RESULT__ || window.__PRINT_ERROR__, { timeout: 60000 });
        const renderError = await page.evaluate(() => window.__PRINT_ERROR__);
        if (renderError) throw new Error(renderError);
        const rendered = await page.evaluate(() => window.__PRINT_RESULT__);
        if (!rendered) throw new Error('print.render: NUI renderer returned no result');
        stamp('rendered');

        if (rendered.chrome.header || rendered.chrome.footer) {
            await fitChrome(page, browser, rendered);
            stamp('chromeFit');
        }
        return { token, browser, page, rendered, warnings, marks, startedAt: started };
    } catch (error) {
        jobs.delete(token);
        if (browser) await browser.close().catch(() => {});
        throw error;
    }
}

// One Chromium print in one body mode. The mode is a body class, so a pass
// never alters the DOM the next pass needs.
async function printPass(page, rendered, bodyClass) {
    await page.evaluate((name) => document.body.classList.add(name), bodyClass);
    try {
        return await printPdf(page, rendered);
    } finally {
        // Unwinding from a failed print: the print's error is the one to report.
        await page.evaluate((name) => document.body.classList.remove(name), bodyClass).catch(() => {});
    }
}

// `original` prints the images as authored. `display` swaps large opaque
// rasters for same-size JPEG copies: Chromium embeds a JPEG source as is, but
// re-encodes anything else losslessly, which is what makes an illustrated
// document cost seconds per print. Reports whether anything was swapped.
async function printPictures(runtime, images) {
    runtime.swapped = await runtime.page.evaluate((mode) => window.__PRINT_SET_IMAGES__(mode), images);
    return printPass(runtime.page, runtime.rendered, 'print-deliver');
}

// One pagination of the loaded page. The page map comes first and without
// pictures: a hidden image keeps its box, so the image-free probe paginates
// exactly like the printed page at a fraction of its cost. Pictures are
// printed afterwards, for whichever purpose asked for them — `probe` stops
// after the measurement, which is all a caller comparing pagination needs.
async function paginate(runtime, source, options, { pictures, warm }) {
    const started = warm ? Date.now() : runtime.startedAt;
    const timings = {};
    const mark = (phase) => { timings[phase] = Date.now() - started; };
    if (warm) {
        timings.layout = 0;
    } else {
        timings.launch = runtime.marks.chromeLaunch;
        timings.load = runtime.marks.pageLoad;
        timings.rendered = runtime.marks.rendered;
        timings.layout = runtime.marks.chromeFit ?? runtime.marks.rendered;
    }
    const warningStart = runtime.warnings.length;

    // A page resolves its own breaks from frontmatter + the request when it
    // loads; only an explicit array means "replace them now". Without this a
    // warm render with no break arguments would wipe the authored breaks.
    if (options.breakBefore !== undefined || options.breakAfter !== undefined) await applyBreaks(runtime.page, options);
    const probe = await printPass(runtime.page, runtime.rendered, 'print-probe');
    mark('pdf');
    const { pageCount, pageSize, ambiguous } = await measureTargets(probe, runtime.rendered.targets);
    mark('geometry');
    if (ambiguous) {
        runtime.warnings.push(`print.render: ${ambiguous} break target marker(s) matched more than once in the PDF text layer; their page positions may be wrong`);
    }
    const probeOnly = pictures === 'probe';
    let pdf = probe;
    if (!probeOnly) {
        pdf = await printPictures(runtime, pictures);
        const printedPages = await countPages(pdf);
        if (printedPages !== pageCount) {
            throw new Error(`print.render: pagination changed between the geometry probe and the printed PDF (${pageCount} vs ${printedPages} pages)`);
        }
        mark('pdfFinal');
    }
    runtime.pictures = pdf;
    runtime.probeOnly = probeOnly;
    return {
        started,
        sourceSha256: crypto.createHash('sha256').update(source).digest('hex'),
        options: {
            ...runtime.rendered.options,
            breakBefore: options.breakBefore ?? runtime.rendered.options.breakBefore,
            breakAfter: options.breakAfter ?? runtime.rendered.options.breakAfter
        },
        chrome: runtime.rendered.chrome,
        targets: runtime.rendered.targets.map(({ marker, ...target }) => target),
        pageCount,
        pageSize,
        pdf,
        inline: [],
        timings,
        warnings: runtime.warnings.slice(warningStart)
    };
}

// Writes the deliverables of a render: the PDF, the sidecar and, when asked
// for, page images — every page (`raster: 'all'`) or the selected few.
async function persist(result, { sourcePath, name, raster, inline, width }) {
    const folder = uniqueFolder(slugify(name ?? (sourcePath ? path.basename(sourcePath, path.extname(sourcePath)) : 'document')));
    const pdfPath = path.join(folder, 'document.pdf');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(pdfPath, result.pdf);

    let previews = [];
    if (raster === 'all' || raster?.length) {
        fs.rmSync(path.join(folder, 'pages'), { recursive: true, force: true });
        const images = await rasterPages('print.render', result.pdf, raster === 'all'
            ? { width: previewWidth(width), limit: conf.maxPages + 1 }
            : { width: previewWidth(width), pages: raster });
        if (raster === 'all' && images.length > conf.maxPages) {
            throw new Error(`print.render: PDF exceeds the ${conf.maxPages}-page limit for writing every page image; raise agents.print.maxPages, or name the pages you need`);
        }
        const wanted = inline?.length ? inline : raster === 'all' ? [] : raster;
        const missing = wanted.filter((page) => !images.some((image) => image.page === page));
        if (missing.length) throw new Error(`print.render: requested page image(s) out of range: ${missing.join(', ')}`);
        previews = writePageImages(path.join(folder, 'pages'), images);
        result.inline = images.filter((image) => inline?.includes(image.page));
        result.timings.raster = Date.now() - result.started;
    }
    const manifest = {
        source: sourcePath ?? null,
        sourceSha256: result.sourceSha256,
        renderer: 'nui_wc2/NUI/nui.js',
        createdAt: new Date().toISOString(),
        pdf: storageRelative(pdfPath),
        pageCount: result.pageCount,
        pageSize: result.pageSize,
        options: result.options,
        chrome: result.chrome,
        breakBefore: result.options.breakBefore,
        breakAfter: result.options.breakAfter,
        targets: result.targets,
        previews,
        timings: result.timings,
        warnings: result.warnings
    };
    const manifestPath = path.join(folder, 'render.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    return { manifest, manifestPath };
}

// A render session owns one Chromium page for one document. Break-only changes
// reuse that page; anything that alters layout (source text, style, format,
// orientation, section-per-page) reloads it, because those are baked into the
// page at load time.
export async function createRenderSession(args = {}) {
    if (Boolean(args.path) === Boolean(args.markdown)) throw new Error('print.render: provide exactly one of path or markdown');
    const sourcePath = args.path ? resolveExisting(args.path, 'print.render') : null;
    const baseDir = sourcePath ? path.dirname(sourcePath) : resolveBase(args.basePath);
    const sourceRoot = sourcePath
        ? withinRoot(storageRoot, sourcePath) ? storageRoot : path.parse(sourcePath).root
        : baseDir;
    let runtime = null;
    let signature = null;

    const close = async () => {
        if (!runtime) return;
        const current = runtime;
        runtime = null;
        signature = null;
        jobs.delete(current.token);
        await current.browser.close().catch(() => {});
    };

    const ensure = async (options) => {
        const source = sourcePath ? fs.readFileSync(sourcePath, 'utf8') : args.markdown;
        if (typeof source !== 'string' || !source.trim()) throw new Error('print.render: source Markdown is empty');
        const sha = crypto.createHash('sha256').update(source).digest('hex');
        if (runtime && (runtime.page.isClosed() || runtime.browser.connected === false)) await close();
        // Unspecified options mean "whatever this page already resolved", so an
        // open that named no style and a later render that names the resolved
        // one are the same page, not a reason to reload.
        const resolved = runtime?.rendered.options;
        const signatureFor = (style, format, orientation, sectionPages) => JSON.stringify([sha, style, format, orientation, sectionPages]);
        const next = signatureFor(
            options.style ?? resolved?.style,
            options.format ?? resolved?.format,
            options.orientation ?? resolved?.orientation,
            options.sectionPages ?? resolved?.sectionPages
        );
        const warm = Boolean(runtime) && next === signature;
        if (runtime && !warm) await close();
        if (!runtime) {
            runtime = await openPrintPage({ source, baseDir, sourceRoot, options });
            const pageOptions = runtime.rendered.options;
            signature = signatureFor(pageOptions.style, pageOptions.format, pageOptions.orientation, pageOptions.sectionPages);
        }
        return { source, warm };
    };

    return {
        // extra.pictures is `original` (the deliverable) or `display` (what an
        // editor shows). extra.persist names the output to write; without it
        // the render stays in memory.
        async render(options, extra = {}) {
            const { source, warm } = await ensure(options);
            const result = await paginate(runtime, source, options, { pictures: extra.pictures ?? 'original', warm });
            if (!extra.persist) return result;
            const persisted = await persist(result, { ...extra.persist, sourcePath });
            return { ...result, ...persisted };
        },
        // The deliverable for the pagination last rendered: the pictures
        // already printed, unless the display mode swapped images — then the
        // page is printed again from the originals.
        async originals() {
            if (!runtime) throw new Error('print.render: nothing has been rendered in this session');
            if (runtime.probeOnly) throw new Error('print.render: the last render measured pagination only; render with pictures to print the deliverable');
            if (!runtime.swapped) return runtime.pictures;
            runtime.pictures = await printPictures(runtime, 'original');
            return runtime.pictures;
        },
        close
    };
}

export async function renderDocument(args = {}) {
    if (args.chrome !== undefined) {
        throw new Error('print.render: chrome is document-defined — set print.chrome in the document frontmatter, not as a render argument');
    }
    const requestedPages = pageSelection(args.pages);
    const options = {
        style: args.style,
        format: args.format,
        orientation: args.orientation,
        margin: args.margin,
        sectionPages: args.sectionPages,
        breakBefore: args.breakBefore === undefined ? undefined : stringArray(args.breakBefore, 'breakBefore'),
        breakAfter: args.breakAfter === undefined ? undefined : stringArray(args.breakAfter, 'breakAfter')
    };
    const session = await createRenderSession(args);
    try {
        return await session.render(options, {
            persist: {
                name: args.name,
                raster: args.preview === true ? 'all' : requestedPages,
                inline: requestedPages,
                width: args.width
            }
        });
    } finally {
        await session.close();
    }
}

export async function print_render(args = {}) {
    const { manifest, manifestPath, inline } = await renderDocument(args);
    const lines = [
        `PDF       ${manifest.pdf}`,
        `manifest  ${storageRelative(manifestPath)}`,
        `pages     ${manifest.pageCount} (${manifest.pageSize.width}x${manifest.pageSize.height} pt)`,
        `format    ${manifest.options.format} ${manifest.options.orientation}`,
        `style     ${manifest.options.style}`,
        `chrome    background=${manifest.options.chrome.background} color=${manifest.options.chrome.color}${manifest.options.chrome.secondary === manifest.options.chrome.color ? '' : ` secondary=${manifest.options.chrome.secondary}`}`,
        `margins   top=${manifest.options.margin.top} bottom=${manifest.options.margin.bottom} (auto-fitted to chrome)`,
        `breaks    before=[${manifest.breakBefore.join(', ')}] after=[${manifest.breakAfter.join(', ')}] sectionPages=${manifest.options.sectionPages}`
    ];
    if (manifest.previews.length) {
        const written = manifest.previews.length === manifest.pageCount ? 'every page' : `${manifest.previews.length} page(s)`;
        lines.push(`images    ${path.dirname(manifest.previews[0].path).replaceAll('\\', '/')} — ${written} written, ${inline.length} attached inline`);
    }
    lines.push('', ...pageMapLines(manifest.targets, manifest.pageCount), '', ...targetLines(manifest.targets));
    if (manifest.warnings.length) lines.push('', 'Renderer warnings:', ...manifest.warnings.map((warning) => `  ${warning}`));

    const ui = manifest.source ? {
        label: 'Edit page breaks',
        url: `/print?path=${encodeURIComponent(storageRelative(manifest.source))}`,
        mode: 'preview'
    } : undefined;
    return { content: [{ type: 'text', text: lines.join('\n') }, ...imageContent(inline)], isError: false, ...(ui ? { ui } : {}) };
}

export async function print_preview(args = {}) {
    const pdfPath = resolveExisting(args.path, 'print.preview');
    const pdfBytes = fs.readFileSync(pdfPath);
    if (pdfBytes.subarray(0, 5).toString() !== '%PDF-') throw new Error(`print.preview: not a PDF: ${args.path}`);
    const pages = pageSelection(args.pages, [1]);
    const images = await rasterPages('print.preview', pdfBytes, { width: previewWidth(args.width), pages });
    const missing = pages.filter((page) => !images.some((image) => image.page === page));
    if (missing.length) throw new Error(`print.preview: page(s) out of range: ${missing.join(', ')}`);
    const folder = uniqueFolder(slugify(args.name ?? `preview-${path.basename(pdfPath, path.extname(pdfPath))}`));
    const previews = writePageImages(folder, images);
    const lines = [
        `PDF       ${args.path}`,
        `previews  ${storageRelative(folder)}`,
        ...previews.map((preview) => `  page ${preview.page}: ${preview.path}`)
    ];
    return { content: [{ type: 'text', text: lines.join('\n') }, ...imageContent(images)], isError: false };
}
