import '/print/nui/nui.js';
import { createDocument, setBreaks, chromeTemplate, fitChromeMargins, pageDimensions, PX_PER_MM } from '/print/document.js';

const master = document.getElementById('output');
const pagesPane = document.getElementById('pages');
const rail = document.getElementById('rail');
const geometryStyle = document.createElement('style');
const chromeStyle = document.createElement('style');
document.head.append(geometryStyle, chromeStyle);

// Pages kept rendered above and below the visible ones, so scrolling does not
// run into blank paper.
const PAGE_BUFFER = 1;

// A break is a position on the paper, expressed in page-height units so that
// "start a new page at this target" and "page break after the target above it"
// are the same number instead of two different vocabularies.
const SAME_SPOT = 0.015;
// Paragraph spots sit close together, so the "close proximity" window that a
// click clears is measured in paragraph steps (~7 mm on A4), not in the roughly
// 17 mm that suited a section-only list.
const BREAK_MARGIN = 0.025;

const state = {
    source: null,
    base: null,
    requested: {},
    options: null,
    chrome: { header: '', footer: '' },
    chromeConf: { insetMm: 5, gapMm: 8, maxFraction: 0.35 },
    bands: {},
    targets: [],
    pageCount: 0,
    geometry: null,
    paperWidth: 760
};

// page number -> the clone that shows it. Clones survive a frame rebuild, so a
// break toggle relayouts the flow instead of re-cloning it.
const views = new Map();
// The rail's thumbnails are clones of the same flow, scaled down.
const thumbs = new Map();
let railTimer = null;

const api = {
    onSpotClick: null
};

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function toPx(value) {
    const match = /^(\d+(?:\.\d+)?)(mm|cm|in|px)$/.exec(value);
    if (!match) throw new Error(`print.preview: cannot convert length "${value}" to pixels`);
    return Number(match[1]) * ({ mm: PX_PER_MM, cm: PX_PER_MM * 10, in: 96, px: 1 }[match[2]]);
}

function computeGeometry(options) {
    const [widthMm, heightMm] = pageDimensions(options);
    const pageWidth = widthMm * PX_PER_MM;
    const pageHeight = heightMm * PX_PER_MM;
    const margin = {
        top: toPx(options.margin.top),
        right: toPx(options.margin.right),
        bottom: toPx(options.margin.bottom),
        left: toPx(options.margin.left)
    };
    return {
        pageWidth,
        pageHeight,
        margin,
        contentWidth: pageWidth - margin.left - margin.right,
        contentHeight: pageHeight - margin.top - margin.bottom
    };
}

// The chrome bands Chromium prints natively, rebuilt for the page element. The
// stylesheet is emitted once; the markup is per page because it carries the
// page numbers.
function chromeMarkup() {
    const { options, chrome, chromeConf } = state;
    const bands = {};
    const styles = [];
    for (const slot of ['header', 'footer']) {
        if (!chrome[slot]) continue;
        const template = chromeTemplate(chrome[slot], slot, options.margin, options.style, options.chrome, { chromeInsetMm: chromeConf.insetMm, scope: 'chrome-scope' });
        const end = template.indexOf('</style>') + '</style>'.length;
        styles.push(template.slice(0, end));
        bands[slot] = template.slice(end);
    }
    chromeStyle.textContent = styles.join('\n');
    return bands;
}

function measureBand(markup) {
    if (!markup) return 0;
    const probe = element('div', 'chrome-band');
    probe.style.cssText = `position:absolute;left:0;top:0;width:${state.geometry.pageWidth}px;visibility:hidden`;
    probe.innerHTML = markup;
    document.body.append(probe);
    const height = probe.querySelector('.print-chrome').getBoundingClientRect().height;
    probe.remove();
    // Negative margins extend the bleed visually but do not cancel the added
    // padding in getBoundingClientRect(); remove that padding for page fitting.
    return Math.max(0, height / PX_PER_MM - state.chromeConf.insetMm);
}

function applyGeometryStyle() {
    const { pageWidth, pageHeight, contentWidth, contentHeight, margin } = state.geometry;
    geometryStyle.textContent = `
#output, .print-flow { width: ${contentWidth}px; height: ${contentHeight}px; column-width: ${contentWidth}px; }
.paper, .rail-paper { width: ${pageWidth}px; height: ${pageHeight}px; }
.page-view { left: ${margin.left}px; top: ${margin.top}px; width: ${contentWidth}px; height: ${contentHeight}px; }`;
}

// The preview carries breaks in its own classes: the print classes also set the
// legacy page-break alias, which wins the cascade and leaves no break at all in
// a column flow.
const PREVIEW_BREAK_CLASS = { breakBefore: 'preview-break-before', breakAfter: 'preview-break-after' };

function applyBreaks(container, breaks) {
    for (const node of container.querySelectorAll('.nui-print-break-before, .nui-print-break-after')) {
        node.classList.remove('nui-print-break-before', 'nui-print-break-after');
    }
    setBreaks(container, breaks, PREVIEW_BREAK_CLASS);
}

// Where every target sits, read from the flow the browser itself fragmented.
// A fragmented box has several rects; the first one is where it starts.
function measure() {
    const { contentWidth, margin, pageHeight } = state.geometry;
    const origin = master.getBoundingClientRect();
    if (origin.width === 0) {
        throw new Error('print.preview: the flow has no layout — the preview surface must be on screen to paginate');
    }
    const elements = [...master.querySelectorAll('[id]')].filter((node) => node.getClientRects().length > 0);
    if (elements.length !== state.targets.length) {
        throw new Error(`print.preview: ${elements.length} printed targets, expected ${state.targets.length}`);
    }
    elements.forEach((node, index) => {
        const first = node.getClientRects()[0];
        const target = state.targets[index];
        target.page = Math.floor((first.left - origin.left + 0.5) / contentWidth) + 1;
        target.y = Math.round(((margin.top + (first.top - origin.top)) / pageHeight) * 10000) / 10000;
    });
    // A trailing forced break leaves a page with nothing on it; the tail marks
    // where the flow ends so that page is counted.
    const tail = master.querySelector('.print-flow-tail');
    const tailPage = tail ? Math.floor((tail.getBoundingClientRect().left - origin.left + 0.5) / contentWidth) + 1 : 1;
    state.pageCount = Math.max(tailPage, ...state.targets.map((target) => target.page), 1);
}

function orderedTargets() {
    return [...state.targets].sort((a, b) => a.page - b.page || a.y - b.y);
}

function rulePositions() {
    const ordered = orderedTargets();
    const rules = [];
    ordered.forEach((target, index) => {
        if (state.requested.breakBefore?.includes(target.id)) {
            rules.push({ key: `breakBefore:${target.id}`, id: target.id, pos: target.page + target.y });
        }
        if (state.requested.breakAfter?.includes(target.id)) {
            const next = ordered[index + 1];
            if (next) rules.push({ key: `breakAfter:${target.id}`, id: target.id, pos: next.page + next.y });
        }
    });
    return rules;
}

function spotsFor(pageNumber, rules, pageTargets, firstPos) {
    const spots = [];
    // Nothing precedes the document's first target, so a break at that position
    // only produces an empty page. Skip the position, not just that one target:
    // its heading (and anything else co-located) sits at the same y.
    for (const target of pageTargets) {
        const pos = pageNumber + target.y;
        if (firstPos !== null && Math.abs(pos - firstPos) < SAME_SPOT) continue;
        const twin = spots.find((spot) => Math.abs(spot.pos - pos) < SAME_SPOT);
        if (twin) {
            if (twin.kind !== 'section' && target.kind === 'section') Object.assign(twin, { id: target.id, kind: target.kind, heading: target.heading, text: target.text });
            continue;
        }
        spots.push({ id: target.id, kind: target.kind, heading: target.heading, text: target.text, page: pageNumber, y: target.y, pos });
    }
    for (const spot of spots) spot.rules = rules.filter((rule) => Math.abs(rule.pos - spot.pos) < SAME_SPOT);
    return spots;
}

function targetName(target) {
    return target.heading || target.text || target.id;
}

function breakSpot(spot) {
    const active = spot.rules.length > 0;
    const control = element('button', `break-spot${active ? ' active' : ''}`);
    control.type = 'button';
    control.style.setProperty('--y', String(spot.y));
    control.dataset.kind = spot.kind;
    control.title = `${active ? 'Remove this page break' : 'Start a new page here'} — ${spot.kind}: ${targetName(spot)}`;
    control.setAttribute('aria-label', control.title);
    control.setAttribute('aria-pressed', String(active));
    const handle = element('span', 'break-handle');
    handle.append(
        element('span', 'break-arrow'),
        element('span', 'break-kind', spot.kind),
        element('span', 'break-label', active ? 'Page break' : 'Break here')
    );
    control.append(element('span', 'break-rule'), handle);
    control.addEventListener('click', () => api.onSpotClick?.(spot));
    return control;
}

function bandElement(slot, markup, page) {
    const band = element('div', `chrome-band ${slot}`);
    band.innerHTML = markup
        .replaceAll('<span class="pageNumber"></span>', String(page))
        .replaceAll('<span class="totalPages"></span>', String(state.pageCount));
    band.style[slot === 'header' ? 'top' : 'bottom'] = `${state.chromeConf.insetMm * PX_PER_MM}px`;
    return band;
}

function pagesInView() {
    const bounds = pagesPane.getBoundingClientRect();
    let first = null;
    let last = 0;
    for (const node of pagesPane.querySelectorAll('.print-page')) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom < bounds.top || rect.top > bounds.bottom) continue;
        first ??= Number(node.dataset.page);
        last = Number(node.dataset.page);
    }
    if (first === null) return [];
    const from = Math.max(1, first - PAGE_BUFFER);
    const to = Math.min(state.pageCount, last + PAGE_BUFFER);
    return Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
}

function createClone(page) {
    const clone = master.cloneNode(true);
    clone.removeAttribute('id');
    clone.classList.add('print-flow-clone');
    clone.style.transform = `translateX(${-(page - 1) * state.geometry.contentWidth}px)`;
    return clone;
}

function createView(page) {
    return { clone: createClone(page), page };
}

function syncViews() {
    const wanted = pagesInView();
    for (const [page, view] of views) {
        if (wanted.includes(page)) continue;
        view.clone.remove();
        views.delete(page);
    }
    for (const page of wanted) {
        if (views.has(page)) continue;
        const host = pagesPane.querySelector(`.print-page[data-page="${page}"] .page-view`);
        if (!host) continue;
        const view = createView(page);
        host.append(view.clone);
        views.set(page, view);
    }
}

// Only the rail entries on screen carry a thumbnail: a clone is a full layout
// of the document, and a long document would otherwise pay for one per page.
function syncThumbnails() {
    const bounds = rail.getBoundingClientRect();
    const visible = [...rail.querySelectorAll('.rail-entry')].filter((entry) => {
        const rect = entry.getBoundingClientRect();
        return rect.bottom >= bounds.top && rect.top <= bounds.bottom;
    });
    const wanted = new Set(visible.map((entry) => Number(entry.dataset.page)));
    for (const [page, thumb] of thumbs) {
        if (wanted.has(page)) continue;
        thumb.clone.remove();
        thumbs.delete(page);
    }
    for (const entry of visible) {
        const page = Number(entry.dataset.page);
        if (thumbs.has(page)) continue;
        const frame = entry.querySelector('.rail-thumb');
        const scale = frame.getBoundingClientRect().width / state.geometry.pageWidth;
        if (!scale) continue;
        const paper = element('span', 'rail-paper');
        paper.style.transform = `scale(${scale})`;
        const view = element('span', 'page-view');
        const clone = createClone(page);
        view.append(clone);
        paper.append(view);
        frame.append(paper);
        thumbs.set(page, { clone, frame });
    }
}

function firstTargetPerPage() {
    const map = new Map();
    for (const target of orderedTargets()) {
        if (!map.has(target.page)) map.set(target.page, target);
    }
    return map;
}

function setActivePage(pageNumber) {
    for (const entry of rail.querySelectorAll('.rail-entry')) {
        entry.classList.toggle('active', Number(entry.dataset.page) === Number(pageNumber));
    }
}

function buildRail() {
    for (const thumb of thumbs.values()) thumb.clone.remove();
    thumbs.clear();
    const active = Number(rail.querySelector('.rail-entry.active')?.dataset.page ?? 1);
    rail.replaceChildren();
    const firstOnPage = firstTargetPerPage();
    for (let page = 1; page <= state.pageCount; page += 1) {
        const entry = element('button', 'rail-entry');
        entry.type = 'button';
        entry.dataset.page = String(page);
        const frame = element('span', 'rail-thumb');
        frame.style.aspectRatio = `${state.geometry.pageWidth} / ${state.geometry.pageHeight}`;
        const label = firstOnPage.get(page);
        entry.append(
            frame,
            element('strong', '', `Page ${page}`),
            element('span', 'rail-label', label ? targetName(label) : 'no break target')
        );
        entry.addEventListener('click', () => {
            scrollToPage(page);
            setActivePage(page);
        });
        rail.append(entry);
    }
    setActivePage(Math.min(active, state.pageCount));
    syncThumbnails();
}

// The rail keeps its entries and its scroll position when only the labels move;
// a changed page count rebuilds it.
function syncRailNow() {
    const entries = rail.querySelectorAll('.rail-entry');
    if (entries.length !== state.pageCount) {
        buildRail();
        return;
    }
    const firstOnPage = firstTargetPerPage();
    for (const entry of entries) {
        const label = firstOnPage.get(Number(entry.dataset.page));
        entry.querySelector('.rail-label').textContent = label ? targetName(label) : 'no break target';
    }
    syncThumbnails();
}

// The rail follows the paper. A break moves the paper first; the rail's
// thumbnails relayout a moment later, off the click that asked for the break.
function scheduleRail(breaks) {
    clearTimeout(railTimer);
    railTimer = setTimeout(() => {
        for (const thumb of thumbs.values()) applyBreaks(thumb.clone, breaks);
        syncRailNow();
    }, 80);
}

function activePage() {
    const bounds = pagesPane.getBoundingClientRect();
    for (const node of pagesPane.querySelectorAll('.print-page')) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > bounds.top + bounds.height * 0.25) return Number(node.dataset.page);
    }
    return 1;
}

// Frames are rebuilt on every geometry change (a break moves spots and may add
// pages); the clones are re-attached, so only the flow is laid out again.
function buildFrames() {
    const scrollTop = pagesPane.scrollTop;
    const survivors = new Map(views);
    views.clear();
    pagesPane.replaceChildren();

    const rules = rulePositions();
    const ordered = orderedTargets();
    // Grouped once: a long document would otherwise walk every target for
    // every page.
    const firstPos = ordered.length ? ordered[0].page + ordered[0].y : null;
    const byPage = new Map();
    for (const target of ordered) {
        if (!byPage.has(target.page)) byPage.set(target.page, []);
        byPage.get(target.page).push(target);
    }
    const scale = state.paperWidth / state.geometry.pageWidth;

    for (let page = 1; page <= state.pageCount; page += 1) {
        const article = element('article', 'print-page');
        article.dataset.page = String(page);
        const pageSpots = spotsFor(page, rules, byPage.get(page) ?? [], firstPos);
        const heading = element('div', 'page-heading');
        heading.append(
            element('strong', '', `Page ${page}`),
            element('span', '', pageSpots.length ? `${pageSpots.length} spot${pageSpots.length === 1 ? '' : 's'} to break at` : 'no break spots on this page')
        );

        const stage = element('div', 'page-stage');
        const frame = element('div', 'paper-frame');
        frame.style.aspectRatio = `${state.geometry.pageWidth} / ${state.geometry.pageHeight}`;
        const paper = element('div', 'paper');
        paper.style.transform = `scale(${scale})`;
        const view = element('div', 'page-view');
        paper.append(view);
        for (const slot of ['header', 'footer']) {
            if (state.bands[slot]) paper.append(bandElement(slot, state.bands[slot], page));
        }
        const layer = element('div', 'break-layer');
        for (const spot of pageSpots) layer.append(breakSpot(spot));
        frame.append(paper, layer);
        stage.append(frame);
        article.append(heading, stage);
        pagesPane.append(article);

        const survivor = survivors.get(page);
        if (survivor) {
            view.append(survivor.clone);
            views.set(page, survivor);
        }
    }
    // Instant on purpose: the pane's own smooth scrolling would animate the restore.
    pagesPane.scrollTo({ top: scrollTop, behavior: 'instant' });
    syncViews();
}

function scrollToPage(page) {
    pagesPane.querySelector(`.print-page[data-page="${page}"]`)?.scrollIntoView({ block: 'start' });
}

function report() {
    return {
        options: {
            ...state.options,
            breakBefore: state.requested.breakBefore ?? [],
            breakAfter: state.requested.breakAfter ?? []
        },
        pageCount: state.pageCount,
        pageSize: { width: state.geometry.pageWidth, height: state.geometry.pageHeight },
        targets: state.targets.map(({ id, kind, preset, heading, text, page, y }) => ({ id, kind, preset, heading, text, page, y }))
    };
}

async function renderDocument() {
    const rendered = await createDocument({
        output: master,
        nui: window.nui,
        source: state.source,
        base: `${location.origin}${state.base}`,
        requested: state.requested
    });
    state.options = rendered.options;
    state.chrome = rendered.chrome;
    state.targets = rendered.targets;
    // The document's own breaks (frontmatter) are now the ones being edited;
    // a later setBreaks replaces them wholesale.
    state.requested = { ...state.requested, breakBefore: state.options.breakBefore, breakAfter: state.options.breakAfter };

    // Marks where the flow ends, so a trailing forced break still counts its page.
    const tail = element('div', 'print-flow-tail');
    master.append(tail);

    state.geometry = computeGeometry(state.options);
    state.bands = chromeMarkup();
    const heights = {
        header: measureBand(state.bands.header),
        footer: measureBand(state.bands.footer)
    };
    fitChromeMargins(state.options, heights, state.chromeConf);
    // The bands pad themselves with the page margins, which fitting may have grown.
    state.bands = chromeMarkup();
    state.geometry = computeGeometry(state.options);
    applyGeometryStyle();

    // The flow is a new document: every clone of the old one is stale.
    for (const view of views.values()) view.clone.remove();
    views.clear();
    for (const thumb of thumbs.values()) thumb.clone.remove();
    thumbs.clear();

    applyBreaks(master, { breakBefore: state.requested.breakBefore ?? [], breakAfter: state.requested.breakAfter ?? [] });
    measure();
    buildFrames();
    syncRailNow();
    return report();
}

Object.assign(api, {
    async load({ source, base, requested, chromeConf }) {
        state.source = source;
        state.base = base;
        state.requested = requested;
        if (chromeConf) state.chromeConf = chromeConf;
        return renderDocument();
    },

    // Style, format, orientation and section-per-page are baked into the
    // document, so they re-render it; breaks only move classes.
    async setOptions(requested) {
        state.requested = requested;
        return renderDocument();
    },

    setBreaks({ breakBefore = [], breakAfter = [] }) {
        state.requested = { ...state.requested, breakBefore, breakAfter };
        const breaks = { breakBefore, breakAfter };
        applyBreaks(master, breaks);
        for (const view of views.values()) applyBreaks(view.clone, breaks);
        measure();
        buildFrames();
        scheduleRail(breaks);
        return report();
    },

    setZoom(paperWidth) {
        state.paperWidth = paperWidth;
        pagesPane.style.setProperty('--paper-width', `${paperWidth}px`);
        const scale = paperWidth / state.geometry.pageWidth;
        for (const paper of pagesPane.querySelectorAll('.paper')) paper.style.transform = `scale(${scale})`;
        syncViews();
    },

    setShowAll(value) {
        pagesPane.classList.toggle('show-all', Boolean(value));
    },

    // Where the current breaks sit on the paper, for the editor to decide what
    // a click on a spot replaces.
    rules() {
        return rulePositions();
    },

    scrollToPage
});

// Object.assign would copy the getter's value at assign time; the live count
// has to stay live for the editor to wait on it.
Object.defineProperty(api, 'pageCount', { get: () => state.pageCount });

window.preview = api;

// One lookup per frame at most: a scroll fires many events.
let frameRequested = false;
pagesPane.addEventListener('scroll', () => {
    if (frameRequested) return;
    frameRequested = true;
    requestAnimationFrame(() => {
        frameRequested = false;
        syncViews();
        setActivePage(activePage());
    });
}, { passive: true });
rail.addEventListener('scroll', () => syncThumbnails(), { passive: true });
window.addEventListener('resize', () => {
    syncViews();
    syncThumbnails();
});

window.__PREVIEW_READY__ = true;
