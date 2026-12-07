// Everything that turns Markdown plus print options into the DOM that gets
// paginated. The backend render page and the editor preview both import this
// file, so the delivered PDF and the on-screen preview fragment the same tree
// instead of two pipelines that drift apart.

export const PAGE_SIZES_MM = {
    A4: [210, 297],
    A5: [148, 210],
    Letter: [215.9, 279.4],
    Legal: [215.9, 355.6]
};
export const PX_PER_MM = 96 / 25.4;

// The target kinds a page break may be anchored to, and the classes that carry
// a break. Marker spans only exist for these kinds.
export const MARKED_KINDS = ['section', 'block', 'columns', 'heading', 'paragraph', 'item', 'unit'];
export const BREAK_CLASS = { breakBefore: 'nui-print-break-before', breakAfter: 'nui-print-break-after' };

const FORMATS = new Set(['A4', 'A5', 'Letter', 'Legal']);
const STYLES = new Set(['editorial', 'minimal', 'classic']);
const ORIENTATIONS = new Set(['portrait', 'landscape']);
const LENGTH = /^\d+(?:\.\d+)?(?:mm|cm|in|px)$/;
const CHROME_DEFAULTS = { background: '#e2e6e9', color: '#58646c', secondary: '#737d84' };
const CHROME_KEYS = new Set(['background', 'color']);

// Where a page break is *reasonable*: at the start of a self-contained flow
// unit, never inside one. Atomic structures (a quote, a table, a code block, a
// figure) forbid candidates inside them; a list's items are independent units,
// so `li` is a candidate too.
const STRUCTURED_UNITS = 'blockquote, pre, table, figure';
const BREAKABLE_ALL = 'p, h1, h2, h3, h4, h5, h6, li, .nui-blocks-block, blockquote, pre, table, ul, ol, figure';
const HEADINGS = 'h1, h2, h3, h4, h5, h6';

export function lengthToMm(value) {
    const match = /^(\d+(?:\.\d+)?)(mm|cm|in|px)$/.exec(value);
    if (!match) throw new Error(`print: cannot convert length "${value}" to millimetres`);
    return Number(match[1]) * ({ mm: 1, cm: 10, in: 25.4, px: 1 / PX_PER_MM }[match[2]]);
}

export function pageDimensions(options) {
    const [width, height] = PAGE_SIZES_MM[options.format];
    return options.orientation === 'landscape' ? [height, width] : [width, height];
}

function colorValue(value, name) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || !CSS.supports('color', text)) {
        throw new Error(`print.render: ${name} must be a valid CSS colour, got ${JSON.stringify(value)}`);
    }
    return text;
}

// print.chrome is document-defined. An authored `color` is the whole chrome's
// text colour — primary header line, secondary header lines, footer labels and
// page numbers — so it replaces the muted default rather than only the primary
// one. Unknown keys fail loudly: a typo would otherwise restyle nothing.
function resolveChrome(authored) {
    if (authored === undefined) return { ...CHROME_DEFAULTS };
    if (!authored || typeof authored !== 'object' || Array.isArray(authored)) {
        throw new Error('print.render: print.chrome must be a map with background and/or color');
    }
    const unknown = Object.keys(authored).filter((key) => !CHROME_KEYS.has(key));
    if (unknown.length) throw new Error(`print.render: print.chrome has unknown key(s): ${unknown.join(', ')}`);
    const color = authored.color === undefined ? CHROME_DEFAULTS.color : colorValue(authored.color, 'print.chrome.color');
    return {
        background: authored.background === undefined
            ? CHROME_DEFAULTS.background
            : colorValue(authored.background, 'print.chrome.background'),
        color,
        secondary: authored.color === undefined ? CHROME_DEFAULTS.secondary : color
    };
}

function resolveBreakIds(value, name) {
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || !id.trim())) {
        throw new Error(`print.render: ${name} must be an array of non-empty MD-Blocks IDs`);
    }
    if (new Set(value).size !== value.length) throw new Error(`print.render: ${name} contains duplicate IDs`);
    return value;
}

export function resolveOptions(frontmatter, requested = {}) {
    const authored = frontmatter?.print && typeof frontmatter.print === 'object' ? frontmatter.print : {};
    const format = String(requested.format ?? authored.format ?? 'A4');
    const normalizedFormat = format.length === 2 ? format.toUpperCase() : format[0].toUpperCase() + format.slice(1).toLowerCase();
    if (!FORMATS.has(normalizedFormat)) throw new Error(`print.render: unsupported page format "${format}"`);

    const orientation = String(requested.orientation ?? authored.orientation ?? 'portrait').toLowerCase();
    if (!ORIENTATIONS.has(orientation)) throw new Error('print.render: orientation must be portrait or landscape');

    const marginInput = requested.margin ?? authored.margin ?? { top: '18mm', right: '16mm', bottom: '18mm', left: '16mm' };
    if (typeof marginInput !== 'string' && (!marginInput || typeof marginInput !== 'object' || Array.isArray(marginInput))) {
        throw new Error('print.render: margin must be a CSS length or an object with page sides');
    }
    const margin = typeof marginInput === 'string'
        ? { top: marginInput, right: marginInput, bottom: marginInput, left: marginInput }
        : {
            top: marginInput.top ?? '18mm',
            right: marginInput.right ?? '16mm',
            bottom: marginInput.bottom ?? '18mm',
            left: marginInput.left ?? '16mm'
        };
    for (const [side, value] of Object.entries(margin)) {
        if (typeof value !== 'string' || !LENGTH.test(value)) {
            throw new Error(`print.render: margin.${side} must be a non-negative mm/cm/in/px value`);
        }
    }

    const style = String(requested.style ?? authored.style ?? 'editorial').toLowerCase();
    if (!STYLES.has(style)) throw new Error('print.render: style must be editorial, minimal, or classic');

    return {
        style,
        format: normalizedFormat,
        orientation,
        margin,
        chrome: resolveChrome(authored.chrome),
        sectionPages: Boolean(requested.sectionPages ?? authored.sectionPages ?? false),
        breakBefore: resolveBreakIds(requested.breakBefore ?? authored.breakBefore ?? [], 'breakBefore'),
        breakAfter: resolveBreakIds(requested.breakAfter ?? authored.breakAfter ?? [], 'breakAfter')
    };
}

// The header/footer Chromium prints natively. `scope` renders the same band
// inside a page element instead of a whole document: the preview draws the
// chrome itself, and a document-level `html,body` rule would restyle the
// preview's own surface.
export function chromeTemplate(html, slot, margin, style, chrome, { chromeInsetMm = 5, scope = null } = {}) {
    if (!html) return '<div></div>';
    if (!chrome?.background || !chrome?.color || !chrome?.secondary) {
        throw new Error('print: resolved chrome colours (background, color, secondary) are required to build the header/footer template');
    }
    // A background on the template's html/body paints the entire PDF page and
    // hides the document. Only the chrome containers may carry a background.
    const font = style === 'classic' ? 'Georgia,serif' : style === 'minimal' ? 'Arial,sans-serif' : '"Segoe UI",Arial,sans-serif';
    const root = scope ? `.${scope}` : 'html,body';
    const withPageFields = html
        .replaceAll('{{pages}}', '<span class="totalPages"></span>')
        .replaceAll('{{page}}', '<span class="pageNumber"></span>');
    return `<style>
${root}{margin:0;padding:0;background:transparent;font-family:${font};font-size:8px;color:${chrome.color};print-color-adjust:exact;-webkit-print-color-adjust:exact}
.print-chrome{box-sizing:border-box;width:100%;line-height:1.25;letter-spacing:.025em;background:${chrome.background}!important}
.print-chrome *{box-sizing:border-box;margin:0;padding:0;border:0;font:inherit;color:inherit;background:transparent}
.print-chrome .header,.print-chrome .footer{width:100%;padding:3mm ${margin.right} 3mm ${margin.left};background:${chrome.background}!important}
.print-chrome .header{text-align:left;border-bottom:.6px solid #c4cfd6;margin-top:-${chromeInsetMm}mm;padding-top:calc(3mm + ${chromeInsetMm}mm)}
.print-chrome .header p+p{margin-top:1mm;color:${chrome.secondary};font-size:7.5px}
.print-chrome .header p:first-child{font-size:9px;font-weight:600}
.print-chrome .footer{display:flex;justify-content:space-between;gap:12px;text-align:left;border-top:.6px solid #d2d9de;margin-bottom:-${chromeInsetMm}mm;padding-bottom:calc(3mm + ${chromeInsetMm}mm)}
.print-chrome .footer .nui-blocks-block{display:flex;justify-content:space-between;gap:12px;width:100%}
.print-chrome .footer p:last-child{text-align:right;white-space:nowrap}
</style><div class="print-chrome"><div class="${slot}">${withPageFields}</div></div>`;
}

// Grows the page margins until the measured chrome bands fit above and below
// the content. `heights` are the bands' heights in millimetres. Mutates
// options.margin, exactly as the print path does, so both sides agree on the
// content box.
export function fitChromeMargins(options, heights, { chromeInsetMm = 5, chromeGapMm = 8, maxChromeFraction = 0.35 } = {}) {
    const [, pageHeight] = pageDimensions(options);
    for (const [slot, side] of [['header', 'top'], ['footer', 'bottom']]) {
        const height = heights[slot];
        if (!height) continue;
        const required = height + chromeInsetMm + chromeGapMm;
        if (required > pageHeight * maxChromeFraction) {
            throw new Error(`print.render: ${slot} needs ${required.toFixed(1)}mm including body gap, exceeding the ${(maxChromeFraction * 100).toFixed(0)}% page-height limit`);
        }
        if (required > lengthToMm(options.margin[side])) options.margin[side] = `${required.toFixed(2)}mm`;
    }
    return options;
}

export function applyDocumentClasses(body, options) {
    for (const name of [...body.classList].filter((value) => value.startsWith('print-style-'))) body.classList.remove(name);
    body.classList.add(`print-style-${options.style}`);
    body.classList.toggle('print-section-pages', options.sectionPages);
}

// Print styles hide some content (narration blocks, player controls). It has
// no page position, so it can carry neither a break nor a marker.
function isPrinted(element) {
    return element.getClientRects().length > 0;
}

// Paragraphs can be broken at, but only where a break would not tear a box
// apart: skip anything inside a container the stylesheet marks unbreakable
// (break-inside: avoid) or that is visibly boxed (border on both edges or a
// fill). That keeps presets like band/card whole without a hard-coded list.
function insideUnbreakableBox(element, output) {
    for (let node = element.parentElement; node && node !== output; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.breakInside === 'avoid' || style.breakInside === 'avoid-page') return true;
        const borderTop = parseFloat(style.borderTopWidth) || 0;
        const borderBottom = parseFloat(style.borderBottomWidth) || 0;
        if (borderTop > 0 && borderBottom > 0) return true;
        if (style.backgroundColor && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent') return true;
    }
    return false;
}

// Content-addressed anchor: stable when other paragraphs move, and changed (so
// the break is reported missing rather than silently landing elsewhere) when
// the paragraph's own text is edited.
function paragraphAnchor(text, taken, prefix = 'p') {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    const base = `${prefix}-${hash.toString(16).padStart(8, '0')}`;
    if (!taken.has(base)) {
        taken.add(base);
        return base;
    }
    let suffix = 2;
    while (taken.has(`${base}-${suffix}`)) suffix += 1;
    const unique = `${base}-${suffix}`;
    taken.add(unique);
    return unique;
}

// nui emits a bare text node, not a <p>, when text sits tight against the
// preceding block (no blank line). A text node cannot carry break-before or an
// id, so promote it to a paragraph with a zero margin — the printed result is
// unchanged, but the line becomes a break target like any other paragraph.
function wrapLooseText(output) {
    const containers = output.querySelectorAll('.nui-blocks-section, .nui-blocks-block, .nui-blocks-columns, .nui-blocks-main');
    for (const container of containers) {
        for (const node of [...container.childNodes]) {
            if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
            const paragraph = document.createElement('p');
            paragraph.className = 'nui-print-loose';
            node.replaceWith(paragraph);
            paragraph.appendChild(node);
        }
    }
}

function startsCleanly(element) {
    let previous = element.previousElementSibling;
    while (previous && !previous.textContent.trim() && !previous.matches('img, hr, .nui-preset-page-break')) {
        previous = previous.previousElementSibling;
    }
    if (!previous) return true;
    // A break here would leave the heading alone at the bottom of the page.
    if (previous.matches(HEADINGS)) return false;
    // The source already forces a break at this point.
    if (previous.classList.contains('nui-preset-page-break')) return false;
    return true;
}

function labelOf(element) {
    // innerText keeps line breaks between list items; textContent glues them
    // together into an unreadable run. innerText is empty for content that is
    // not painted — the preview measures a hidden flow — so fall back rather
    // than label such a target with its id.
    const raw = element.innerText || element.textContent || '';
    return raw.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function anchorBreakables(output) {
    const taken = new Set([...output.querySelectorAll('[id]')].map((element) => element.id));
    for (const element of output.querySelectorAll(BREAKABLE_ALL)) {
        if (element.id) continue;
        if (!isPrinted(element)) continue;
        const box = element.closest(STRUCTURED_UNITS);
        if (box && box !== element) continue;
        const text = element.textContent.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        if (insideUnbreakableBox(element, output)) continue;
        if (!startsCleanly(element)) continue;
        const kind = element.matches(HEADINGS) ? 'heading'
            : element.tagName === 'P' ? 'paragraph'
                : element.tagName === 'LI' ? 'item' : 'unit';
        element.dataset.breakAnchor = kind;
        element.id = paragraphAnchor(text, taken, kind === 'heading' ? 'h' : kind === 'paragraph' ? 'p' : kind === 'item' ? 'i' : 'u');
    }
}

function extractChrome(output) {
    const chrome = { header: '', footer: '' };
    for (const slot of Object.keys(chrome)) {
        const elements = [...output.querySelectorAll(`.nui-blocks-chrome-${slot}`)];
        const variants = [...new Set(elements.map((el) => el.innerHTML.trim()).filter(Boolean))];
        if (variants.length > 1) {
            throw new Error(`print.render: multiple different ${slot} chrome scopes cannot be represented in one Chromium PDF`);
        }
        chrome[slot] = variants[0] ?? '';
        for (const el of elements) el.remove();
    }
    return chrome;
}

// Rewrites break classes in place. An id that resolves to anything but exactly
// one printed element fails here rather than silently moving nothing. `classes`
// lets a caller that is not the print page carry the break in its own classes —
// the preview does, because a page break is meaningless in its column flow.
export function setBreaks(output, { breakBefore = [], breakAfter = [] } = {}, classes = BREAK_CLASS) {
    for (const element of output.querySelectorAll(`.${classes.breakBefore}, .${classes.breakAfter}`)) {
        element.classList.remove(classes.breakBefore, classes.breakAfter);
    }
    for (const [ids, className] of [[breakBefore, classes.breakBefore], [breakAfter, classes.breakAfter]]) {
        for (const id of ids) {
            const matches = [...output.querySelectorAll('[id]')].filter((element) => element.id === id);
            if (matches.length !== 1) {
                throw new Error(`print.render: break target "${id}" resolves to ${matches.length} elements; expected exactly one element`);
            }
            if (!isPrinted(matches[0])) {
                throw new Error(`print.render: break target "${id}" is not printed, so a break there has no effect`);
            }
            matches[0].classList.add(className);
        }
    }
}

function collectTargets(output) {
    return [...output.querySelectorAll('[id]')].filter(isPrinted).map((el) => ({
        id: el.id,
        kind: el.dataset.breakAnchor
            ?? (el.classList.contains('nui-blocks-section') ? 'section'
                : el.classList.contains('nui-blocks-block') ? 'block'
                    : el.classList.contains('nui-blocks-columns') ? 'columns'
                        : el.classList.contains('nui-blocks-main') ? 'main' : 'element'),
        preset: [...el.classList].find((name) => name.startsWith('nui-preset-'))?.slice('nui-preset-'.length) ?? null,
        heading: el.querySelector(':is(h1,h2,h3)')?.textContent.trim() ?? null,
        text: el.dataset.breakAnchor ? labelOf(el) : undefined
    }));
}

// Images carry the pagination: an unloaded image has no intrinsic size, so the
// flow would break differently once it arrives.
async function settle(output) {
    for (const image of output.querySelectorAll('img')) image.loading = 'eager';
    await document.fonts.ready;
    const images = [...output.querySelectorAll('img')];
    await Promise.all(images.map((image) => image.complete
        ? Promise.resolve()
        : new Promise((resolve, reject) => {
            image.addEventListener('load', resolve, { once: true });
            image.addEventListener('error', () => reject(new Error(`print.render: image failed: ${image.src}`)), { once: true });
        })));
    const broken = images.filter((image) => image.naturalWidth === 0);
    if (broken.length) throw new Error(`print.render: image failed: ${broken.map((image) => image.src).join(', ')}`);
}

// Renders the document into `output` and returns the resolved options, the
// chrome bands and the semantic break targets. The caller paginates: the print
// path measures a PDF, the preview measures the browser's own columns.
export async function createDocument({ output, nui, source, base, requested }) {
    const frontmatter = nui.util.parseFrontmatter(source)?.data ?? {};
    const options = resolveOptions(frontmatter, requested);
    applyDocumentClasses(output.ownerDocument.body, options);

    output.innerHTML = nui.util.markdownToHtml(source, { frontmatter: 'strip', base });

    const refused = [...output.querySelectorAll('[data-refused-destination]')];
    if (refused.length) {
        throw new Error(`print.render: refused media destination: ${refused.map((el) =>
            `${el.dataset.refusedDestination} (${el.dataset.refusedReason})`).join(', ')}`);
    }

    const chrome = extractChrome(output);
    wrapLooseText(output);
    anchorBreakables(output);
    setBreaks(output, options);
    await settle(output);

    return { frontmatter, options, chrome, targets: collectTargets(output) };
}
