import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import express from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sessions = new Map();
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
// A session owns the document's source and, from the moment a PDF is asked
// for, a warm Chromium. Browsers that were never closed (crash, killed tab)
// would otherwise accumulate until the TTL, so the oldest idle one is evicted.
const MAX_SESSIONS = 4;
const BREAK_TARGET_KINDS = ['section', 'block', 'columns', 'heading', 'paragraph', 'item', 'unit'];
const SOURCE_MIME = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4'
};
let editorRoot;
let deps;

const sha256 = (source) => crypto.createHash('sha256').update(source).digest('hex');
const storageUrl = (relative) => '/storage/' + relative.split('/').map(encodeURIComponent).join('/');
const log = (message) => console.log(`[Print] ${message}`);

function route(fn) {
    return async (req, res) => {
        try {
            const result = await fn(req, res);
            if (!res.headersSent) res.json(result);
        } catch (error) {
            res.status(error.statusCode ?? 400).json({ error: error.message });
        }
    };
}

function sessionFor(req) {
    const session = sessions.get(req.body?.token);
    if (!session) throw new Error('print.editor: session not found; reopen the document');
    session.lastTouched = Date.now();
    return session;
}

function conflict(message) {
    const error = new Error(message);
    error.statusCode = 409;
    return error;
}

function assertIdle(session) {
    if (session.rendering) throw conflict('print.editor: another operation is still rendering this session');
}

async function cleanupExpired() {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const session of sessions.values()) {
        if (session.rendering || session.lastTouched > cutoff) continue;
        sessions.delete(session.token);
        if (session.renderer) await session.renderer.close();
        fs.rmSync(session.folder, { recursive: true, force: true });
    }
}

async function evictOldestIdle() {
    while (sessions.size >= MAX_SESSIONS) {
        const oldest = [...sessions.values()]
            .filter((session) => !session.rendering)
            .sort((left, right) => left.lastTouched - right.lastTouched)[0];
        if (!oldest) return;
        sessions.delete(oldest.token);
        if (oldest.renderer) await oldest.renderer.close();
        fs.rmSync(oldest.folder, { recursive: true, force: true });
    }
}

function printOptions(body) {
    const options = {};
    for (const key of ['style', 'format', 'orientation', 'margin', 'sectionPages', 'breakBefore', 'breakAfter']) {
        if (body[key] !== undefined) options[key] = body[key];
    }
    return options;
}

// The preview paginates in the browser, so a session starts without a browser
// at all; Chromium is opened the first time a caller asks for the PDF itself.
async function ensureRenderer(session) {
    if (!session.renderer) session.renderer = await deps.createRenderSession({ path: session.inputPath });
    return session.renderer;
}

async function printWith(session, body, pictures) {
    assertIdle(session);
    session.rendering = true;
    try {
        const renderer = await ensureRenderer(session);
        const result = await renderer.render(printOptions(body), { pictures });
        return {
            token: session.token,
            sourceSha256: result.sourceSha256,
            externallyChanged: result.sourceSha256 !== session.sourceSha256,
            options: result.options,
            targets: result.targets.filter((target) => target.page && BREAK_TARGET_KINDS.includes(target.kind)),
            pageCount: result.pageCount,
            pageSize: result.pageSize,
            timings: result.timings,
            warnings: result.warnings,
            pdf: result.pdf
        };
    } finally {
        session.rendering = false;
    }
}

// The pagination the backend's own Chromium prints, for the preview to compare
// against. Measurement only — no pictures are printed, which is what makes it
// affordable on a long document.
async function verify(req) {
    const session = sessionFor(req);
    const { pdf, ...result } = await printWith(session, req.body, 'probe');
    return result;
}

// The deliverable, printed from the source with the options the preview shows.
async function pdf(req) {
    const session = sessionFor(req);
    const { pdf: bytes, ...result } = await printWith(session, req.body, 'original');
    fs.mkdirSync(session.folder, { recursive: true });
    const pdfPath = path.join(session.folder, 'document.pdf');
    fs.writeFileSync(pdfPath, bytes);
    return {
        url: storageUrl(path.relative(deps.storageRoot, pdfPath).split(path.sep).join('/')),
        sourceSha256: result.sourceSha256,
        pageCount: result.pageCount
    };
}

async function open(req) {
    await cleanupExpired();
    await evictOldestIdle();
    const remote = req.socket.remoteAddress;
    const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (path.isAbsolute(String(req.body?.path ?? '')) && !loopback) {
        const error = new Error('print.editor: absolute source paths are loopback-only; use a storage-relative path');
        error.statusCode = 403;
        throw error;
    }
    const sourcePath = deps.resolveExisting(req.body?.path, 'print.editor');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const token = crypto.randomUUID();
    sessions.set(token, {
        token,
        sourcePath,
        inputPath: req.body.path,
        source,
        sourceSha256: sha256(source),
        // Only the deliverable is written here, and only when it is asked for.
        folder: path.join(editorRoot, token),
        lastTouched: Date.now(),
        rendering: false,
        renderer: null
    });
    log(`open ${req.body.path} ${source.length} bytes`);
    return {
        token,
        path: req.body.path,
        source,
        sourceSha256: sha256(source),
        // The preview resolves the document's own media against this, the way
        // the print page resolves it against its source route.
        sourceBase: `/print/source/${token}/`,
        chrome: { insetMm: deps.chromeInsetMm, gapMm: deps.chromeGapMm, maxFraction: deps.maxChromeFraction }
    };
}

// The document's own media, for the preview to load. Confined to the folder the
// document lives in, and reachable only with the session's token.
function source(req, res) {
    const session = sessions.get(req.params.token);
    if (!session) {
        res.status(404).json({ error: 'print.editor: session not found; reopen the document' });
        return;
    }
    session.lastTouched = Date.now();
    const base = path.dirname(session.sourcePath);
    const relative = (req.params.splat ?? []).map((segment) => decodeURIComponent(segment)).join('/');
    const absolute = path.resolve(base, relative);
    if (absolute !== base && !absolute.startsWith(base + path.sep)) {
        res.status(403).json({ error: 'print.editor: path escapes the document folder' });
        return;
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
        res.status(404).json({ error: 'print.editor: file not found' });
        return;
    }
    res.writeHead(200, {
        'content-type': SOURCE_MIME[path.extname(absolute).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store'
    });
    fs.createReadStream(absolute).pipe(res);
}

async function save(req) {
    const session = sessionFor(req);
    assertIdle(session);
    if (typeof req.body.markdown !== 'string' || !req.body.markdown.trim()) {
        throw new Error('print.editor: markdown must be a non-empty string');
    }
    if (req.body.baseSha256 !== session.sourceSha256) {
        throw conflict('print.editor: save base is stale; reopen the document');
    }
    const current = fs.readFileSync(session.sourcePath, 'utf8');
    if (sha256(current) !== session.sourceSha256) {
        throw conflict('print.editor: source changed on disk; reopen before saving');
    }
    const temporary = session.sourcePath + `.print-editor-${process.pid}-${crypto.randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, req.body.markdown, 'utf8');
        fs.renameSync(temporary, session.sourcePath);
    } finally {
        if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
    }
    session.source = req.body.markdown;
    session.sourceSha256 = sha256(session.source);
    return { token: session.token, source: session.source, sourceSha256: session.sourceSha256 };
}

async function close(req) {
    const session = sessionFor(req);
    assertIdle(session);
    sessions.delete(session.token);
    if (session.renderer) await session.renderer.close();
    fs.rmSync(session.folder, { recursive: true, force: true });
    return { closed: true };
}

export function initEditor(context, dependencies) {
    deps = dependencies;
    editorRoot = path.join(deps.outputRoot, '_editor');
    // Session folders are owned by this process only: anything still on disk
    // belongs to a previous run whose renderers are gone.
    fs.rmSync(editorRoot, { recursive: true, force: true });
    fs.mkdirSync(editorRoot, { recursive: true });
    const app = context.app;
    if (!app) return;
    // The editor's own files are read once, with the API they call. Read per
    // request instead, a file edited while the server runs would give the
    // editor a new front end over the previous start's routes.
    const assets = Object.fromEntries(['editor.html', 'editor.js', 'editor.css', 'preview.html', 'preview.js', 'preview.css', 'print.css', 'document.js', 'host-events.js']
        .map((name) => [name, fs.readFileSync(path.join(__dirname, name))]));
    const asset = (name, type) => (_req, res) => res.type(type).send(assets[name]);
    app.get('/print', (req, res, next) => {
        if (deps.parentOrigins?.length) {
            res.setHeader('Content-Security-Policy', `frame-ancestors ${deps.parentOrigins.join(' ')}`);
        }
        next();
    }, asset('editor.html', 'text/html'));
    app.get('/print/host-config.json', (_req, res) => res.json({ parentOrigins: deps.parentOrigins ?? [] }));
    app.get('/print/host-events.js', asset('host-events.js', 'text/javascript'));
    app.get('/print/editor.js', asset('editor.js', 'text/javascript'));
    app.get('/print/editor.css', asset('editor.css', 'text/css'));
    app.get('/print/preview.html', asset('preview.html', 'text/html'));
    app.get('/print/preview.js', asset('preview.js', 'text/javascript'));
    app.get('/print/preview.css', asset('preview.css', 'text/css'));
    app.get('/print/print.css', asset('print.css', 'text/css'));
    app.get('/print/document.js', asset('document.js', 'text/javascript'));
    app.use('/print/nui', express.static(deps.nuiRoot, { fallthrough: false, index: false }));
    app.get('/print/source/:token/*splat', source);
    app.post('/print/api/open', express.json({ limit: '64kb' }), route(open));
    app.post('/print/api/verify', express.json({ limit: '64kb' }), route(verify));
    app.post('/print/api/pdf', express.json({ limit: '64kb' }), route(pdf));
    app.post('/print/api/save', express.json({ limit: '4mb' }), route(save));
    app.post('/print/api/close', express.json({ limit: '64kb' }), route(close));
}

export async function shutdownEditor() {
    for (const session of sessions.values()) {
        if (session.renderer) await session.renderer.close();
        fs.rmSync(session.folder, { recursive: true, force: true });
    }
    sessions.clear();
}
