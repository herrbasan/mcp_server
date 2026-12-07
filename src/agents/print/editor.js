import '/print/nui/nui.js';
import { resolveHostedParent } from '/print/host-events.js';

const hostConfig = await fetch('/print/host-config.json').then(response => response.json());
const hostedParent = resolveHostedParent(location.search, hostConfig.parentOrigins);
if (!hostedParent && (new URLSearchParams(location.search).has('hostInstanceId') || new URLSearchParams(location.search).has('parentOrigin'))) {
    console.warn('[Print] hosted notifications disabled: invalid or unapproved host correlation');
}

function notifyHost(type, details = {}) {
    if (!hostedParent || window.parent === window) return;
    window.parent.postMessage({
        source: 'workshop-app',
        version: 1,
        app: 'print',
        instance: hostedParent.instance,
        type,
        ...details
    }, hostedParent.parentOrigin);
}

window.addEventListener('message', (event) => {
    if (!hostedParent || event.origin !== hostedParent.parentOrigin || event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.source !== 'chat-host' || data.version !== 1 || data.app !== 'print' || data.instance !== hostedParent.instance) return;
    if (data.type === 'event-result' && data.eventType === 'saved' && data.accepted === false) {
        showNotice(`Print settings saved, but chat notification failed: ${data.error || 'unknown host error'}`, 'error');
    }
});

const $ = (id) => document.getElementById(id);
const ui = {
    form: $('open-form'), path: $('source-path'), bar: $('document-bar'), workspace: $('workspace'), empty: $('empty-state'),
    name: $('document-name'), pathLabel: $('document-path'), style: $('style'), format: $('format'), orientation: $('orientation'),
    styleSelect: $('style-select'), formatSelect: $('format-select'), orientationSelect: $('orientation-select'),
    sectionPages: $('section-pages'), save: $('save'), dirty: $('dirty-state'), pdf: $('download-pdf'), notice: $('notice'), status: $('status-bar'),
    thumbnails: $('thumbnails'), preview: $('preview'), zoom: $('zoom'), zoomSelect: $('zoom-select'), showAll: $('show-all')
};

const BREAK_TARGET_KINDS = ['section', 'block', 'columns', 'heading', 'paragraph', 'item', 'unit'];

const state = {
    token: null,
    source: '',
    sourceSha256: null,
    options: null,
    savedOptions: null,
    targets: [],
    pageCount: 0,
    busy: false,
    externallyChanged: false,
    path: null,
    // The deliverable, once it was printed for these options.
    pdf: null
};

// The paper lives in its own document so the printed stylesheet cannot reach
// the editor's own surface; the two talk through this handle.
function previewWindow() {
    const preview = ui.preview.contentWindow?.preview;
    if (!preview) throw new Error('print.editor: the preview surface did not load');
    return preview;
}

async function readyPreview() {
    if (ui.preview.contentWindow?.preview) return ui.preview.contentWindow.preview;
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('print.editor: the preview surface did not load')), 30000);
        ui.preview.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    return previewWindow();
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

async function api(action, body) {
    const response = await fetch(`/print/api/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
    return result;
}

function editableOptions(options = state.options) {
    return {
        style: options.style,
        format: options.format,
        orientation: options.orientation,
        sectionPages: options.sectionPages,
        breakBefore: [...options.breakBefore],
        breakAfter: [...options.breakAfter]
    };
}

function isDirty() {
    return state.options && state.savedOptions && JSON.stringify(editableOptions()) !== JSON.stringify(state.savedOptions);
}

function showNotice(message, type = '') {
    ui.notice.textContent = message;
    ui.status.className = `status-bar${type ? ` ${type}` : ''}`;
}

function updateActions() {
    const dirty = isDirty();
    ui.dirty.textContent = state.externallyChanged ? 'File changed on disk' : dirty ? 'Unsaved changes' : '';
    ui.save.disabled = state.busy || !dirty || state.externallyChanged;
    ui.pdf.disabled = !state.token;
    for (const control of [ui.style, ui.format, ui.orientation, ui.sectionPages, ui.path]) control.disabled = state.busy;
    // nui-select renders its own control button and ignores the inner select's
    // disabled state, so the host carries it too.
    for (const host of [ui.styleSelect, ui.formatSelect, ui.orientationSelect, ui.zoomSelect]) {
        host.toggleAttribute('disabled', state.busy);
    }
}

function setBusy(busy, message = '') {
    state.busy = busy;
    // The paper is not interactive while a document is being rendered; this is
    // also what a caller waits on to know the editor has settled.
    document.body.dataset.state = busy ? 'busy' : 'idle';
    updateActions();
    if (message) showNotice(message);
}

function syncOptionControls() {
    const assign = (host, select, value) => {
        select.value = value;
        // The visible control is NUI's; it only learns about a value change
        // through its own setter.
        host.setValue?.(value);
    };
    assign(ui.styleSelect, ui.style, state.options.style);
    assign(ui.formatSelect, ui.format, state.options.format);
    assign(ui.orientationSelect, ui.orientation, state.options.orientation);
    ui.sectionPages.checked = state.options.sectionPages;
}

// The preview owns the paper and the rail; the editor keeps the options it
// edits.
function applyGeometry(report) {
    state.options = report.options;
    state.targets = report.targets.filter((target) => target.page && BREAK_TARGET_KINDS.includes(target.kind));
    state.pageCount = report.pageCount;
    syncOptionControls();
    updateActions();
}

function targetName(target) {
    return target.heading || target.text || target.id;
}

// A break is a position on the paper, expressed in page-height units so that
// "start a new page at this target" and "page break after the target above it"
// are the same number instead of two different vocabularies.
const SAME_SPOT = 0.015;
// Paragraph spots sit close together, so the "close proximity" window that a
// click clears is measured in paragraph steps (~7 mm on A4), not in the roughly
// 17 mm that suited a section-only list.
const BREAK_MARGIN = 0.025;

function orderedTargets() {
    return [...state.targets].sort((a, b) => a.page - b.page || a.y - b.y);
}

// Style, format, orientation and section-per-page are baked into the document,
// so they re-render it. Breaks only move classes and never come back here.
async function render() {
    if (!state.token || state.busy) return;
    setBusy(true, 'Rendering the document…');
    try {
        const report = await previewWindow().setOptions(editableOptions());
        applyGeometry(report);
        showNotice(`Rendered ${report.pageCount} page${report.pageCount === 1 ? '' : 's'}.`);
    } catch (error) {
        showNotice(error.message, 'error');
    } finally {
        setBusy(false);
    }
}

// Clicking a spot that already carries a break removes it; clicking an empty
// spot makes it the break and clears any other break close enough that the two
// would fight over the same stretch of paper.
function clickSpot(spot) {
    if (state.busy) return;
    const preview = previewWindow();
    const rules = preview.rules();
    const here = rules.filter((rule) => Math.abs(rule.pos - spot.pos) < SAME_SPOT);
    const near = rules.filter((rule) => Math.abs(rule.pos - spot.pos) < BREAK_MARGIN);
    const dropped = new Set((here.length ? here : near).map((rule) => rule.key));
    const kept = (id, kind) => !dropped.has(`${kind}:${id}`);
    const breakBefore = state.options.breakBefore.filter((id) => kept(id, 'breakBefore'));
    state.options = {
        ...state.options,
        breakBefore: here.length ? breakBefore : [...breakBefore, spot.id],
        breakAfter: state.options.breakAfter.filter((id) => kept(id, 'breakAfter'))
    };
    try {
        const report = preview.setBreaks({
            breakBefore: state.options.breakBefore,
            breakAfter: state.options.breakAfter
        });
        applyGeometry(report);
        showNotice(`Rendered ${report.pageCount} page${report.pageCount === 1 ? '' : 's'}.`);
    } catch (error) {
        showNotice(error.message, 'error');
    }
}

async function openDocument(path) {
    if (state.busy) return;
    setBusy(true, 'Opening the document…');
    try {
        if (state.token) {
            try { await api('close', { token: state.token }); } catch (error) { console.warn(error.message); }
        }
        const result = await api('open', { path });
        // The preview measures a laid-out document: the workspace has to be on
        // screen before the flow is rendered, or every rect is empty.
        ui.bar.hidden = false;
        ui.workspace.hidden = false;
        ui.empty.hidden = true;
        const preview = await readyPreview();
        preview.onSpotClick = clickSpot;
        const report = await preview.load({
            source: result.source,
            base: result.sourceBase,
            requested: {},
            chromeConf: result.chrome
        });
        state.token = result.token;
        state.source = result.source;
        state.sourceSha256 = result.sourceSha256;
        state.externallyChanged = false;
        state.pdf = null;
        applyGeometry(report);
        state.savedOptions = editableOptions();
        updateActions();
        preview.setZoom(Number(ui.zoom.value));
        preview.setShowAll(ui.showAll.checked);
        ui.name.textContent = path.split(/[\\/]/).pop();
        state.path = path;
        ui.pathLabel.textContent = path;
        ui.pathLabel.title = path;
        const nextUrl = new URL(location.href);
        nextUrl.search = '';
        nextUrl.searchParams.set('path', path);
        if (hostedParent) {
            nextUrl.searchParams.set('hostInstanceId', hostedParent.instance);
            nextUrl.searchParams.set('parentOrigin', hostedParent.parentOrigin);
        }
        history.replaceState(null, '', nextUrl);
        showNotice(`Rendered ${report.pageCount} page${report.pageCount === 1 ? '' : 's'}. Hover a page and click a spot to place a break.`);
    } catch (error) {
        showNotice(error.message, 'error');
    } finally {
        setBusy(false);
    }
}

function markdownWithPrintOptions() {
    const frontmatter = window.nui.util.parseFrontmatter(state.source);
    if (frontmatter?.data != null && (typeof frontmatter.data !== 'object' || Array.isArray(frontmatter.data))) {
        throw new Error('print.editor: document frontmatter must be a map before print settings can be saved');
    }
    const data = frontmatter?.data ? structuredClone(frontmatter.data) : {};
    if (data.print != null && (typeof data.print !== 'object' || Array.isArray(data.print))) {
        throw new Error('print.editor: frontmatter "print" must be a map before print settings can be saved');
    }
    const authoredPrint = data.print ?? {};
    const options = editableOptions();
    data.print = { ...authoredPrint, ...options };
    const eol = state.source.includes('\r\n') ? '\r\n' : '\n';
    const yaml = window.nui.util.serializeYaml(data).replaceAll('\n', eol);
    const bom = state.source.startsWith('\uFEFF') ? '\uFEFF' : '';
    const body = frontmatter ? frontmatter.content : state.source.replace(/^\uFEFF/, '');
    return `${bom}---${eol}${yaml}${eol}---${eol}${body}`;
}

async function save() {
    if (state.busy || !isDirty()) return;
    setBusy(true, 'Saving print settings to the document…');
    let saved = false;
    try {
        const markdown = markdownWithPrintOptions();
        const result = await api('save', { token: state.token, markdown, baseSha256: state.sourceSha256 });
        state.source = result.source;
        state.sourceSha256 = result.sourceSha256;
        state.savedOptions = editableOptions();
        saved = true;

        showNotice('Saved print settings to the document. Checking the printed pages…');
        const verified = await api('verify', { token: state.token, ...editableOptions() });
        reportVerification(verified);
        if (!hostedParent) return;
        // The host is told where the saved document's PDF is.
        showNotice('Saved. Printing the PDF for chat…');
        const pdf = await api('pdf', { token: state.token, ...editableOptions() });
        state.pdf = { options: JSON.stringify(editableOptions()), url: pdf.url };
        reportVerification(verified);
        try {
            notifyHost('saved', { path: state.path, sourceSha256: state.sourceSha256, pdfUrl: pdf.url });
        } catch (error) {
            showNotice(`Print settings saved, but chat notification failed: ${error.message}`, 'error');
        }
    } catch (error) {
        showNotice(saved
            ? `Print settings saved, but verification failed; chat was not notified: ${error.message}`
            : error.message, 'error');
    } finally {
        setBusy(false);
    }
}

// The preview is the browser's own pagination; the PDF is the backend's
// Chromium. Saving compares them, so a divergence is said out loud instead of
// being discovered on paper.
function reportVerification(verified) {
    if (verified.externallyChanged) {
        state.externallyChanged = true;
        updateActions();
        showNotice('The source changed on disk. Reopen before saving.', 'warning');
        return;
    }
    for (const warning of verified.warnings ?? []) console.warn(warning);
    const local = new Map(state.targets.map((target) => [target.id, target]));
    let moved = 0;
    let worst = 0;
    for (const target of verified.targets) {
        const mine = local.get(target.id);
        if (!mine) continue;
        if (mine.page !== target.page) {
            moved += 1;
            continue;
        }
        worst = Math.max(worst, Math.abs(mine.y - target.y));
    }
    const pages = verified.pageCount === state.pageCount
        ? ''
        : ` The PDF has ${verified.pageCount} pages, the preview ${state.pageCount}.`;
    if (moved || verified.pageCount !== state.pageCount) {
        showNotice(`Saved, but the printed PDF differs from the preview at ${moved} break target(s).${pages} The PDF is authoritative.`, 'warning');
        return;
    }
    showNotice(`Saved and verified against the printed PDF (${verified.pageCount} pages, largest offset ${(worst * 100).toFixed(1)}% of a page).`);
}

// The deliverable carries the original images, so it is printed only when
// wanted — for an illustrated document that is seconds, not the fraction a
// page edit takes.
async function openPdf() {
    if (state.busy || !state.token) return;
    const options = JSON.stringify(editableOptions());
    if (state.pdf?.options === options) {
        window.open(state.pdf.url, '_blank', 'noopener');
        return;
    }
    // Opened inside the click, while the browser still allows a new tab; the
    // PDF takes the tab over once it exists.
    const tab = window.open('about:blank', '_blank');
    if (tab) {
        tab.document.title = 'Preparing PDF';
        tab.document.body.textContent = 'Preparing the PDF…';
    }
    setBusy(true, 'Printing the PDF with the original images…');
    try {
        const result = await api('pdf', { token: state.token, ...editableOptions() });
        state.pdf = { options, url: result.url };
        showNotice(tab ? 'The PDF is open in a new tab.' : 'The PDF is ready — click PDF again to open it.');
        if (tab) tab.location.replace(result.url);
    } catch (error) {
        if (tab) tab.close();
        showNotice(error.message, 'error');
    } finally {
        setBusy(false);
    }
}

ui.form.addEventListener('submit', (event) => {
    event.preventDefault();
    openDocument(ui.path.value.trim());
});
for (const control of [ui.style, ui.format, ui.orientation]) {
    control.addEventListener('change', () => {
        state.options = { ...state.options, ...editableOptions(), [control.id]: control.value };
        updateActions();
        render();
    });
}
ui.sectionPages.addEventListener('change', () => {
    state.options.sectionPages = ui.sectionPages.checked;
    updateActions();
    render();
});
ui.zoom.addEventListener('change', () => previewWindow().setZoom(Number(ui.zoom.value)));
ui.showAll.addEventListener('change', () => previewWindow().setShowAll(ui.showAll.checked));
// Off on load. Chromium restores form-control state across reloads, so the
// markup default alone is not enough for a review-only toggle.
ui.showAll.checked = false;
ui.pdf.addEventListener('click', openPdf);
ui.save.addEventListener('click', save);
window.addEventListener('pagehide', () => {
    if (!state.token) return;
    navigator.sendBeacon('/print/api/close', new Blob([JSON.stringify({ token: state.token })], { type: 'application/json' }));
});
window.addEventListener('beforeunload', (event) => {
    notifyHost('closed', { path: state.path || undefined });
    if (!isDirty()) return;
    event.preventDefault();
    event.returnValue = '';
});

const initialPath = new URLSearchParams(location.search).get('path');
if (initialPath) {
    ui.path.value = initialPath;
    openDocument(initialPath);
}
