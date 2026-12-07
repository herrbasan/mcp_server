import '/nui/nui.js';
import { createDocument, MARKED_KINDS, setBreaks } from './document.js';

const job = JSON.parse(document.getElementById('print-job').textContent);
const output = document.getElementById('output');

// A warm render rewrites the break classes of the loaded page; the page owns
// the implementation so the editor and the print path agree on what a break
// target is.
window.__PRINT_SET_BREAKS__ = (options) => setBreaks(output, options);

// One marker per position. Two markers a few pixels apart end up in the same
// text run in the PDF, interleaved, and no contiguous match can find either of
// them. Co-located targets share the first one's marker and inherit its
// measured geometry afterwards.
//
// Every position is read before the first one is written: a read after a write
// forces a layout, and one layout per target is quadratic on a long document.
function addMarkers(targets) {
    const targetElements = [...output.querySelectorAll('[id]')].filter((element) => element.getClientRects().length > 0);
    const markable = targets
        .map((target, index) => ({ target, index }))
        .filter(({ target }) => MARKED_KINDS.includes(target.kind) && target.preset !== 'page-break');
    const positions = markable.map(({ index }) => {
        const element = targetElements[index];
        const rect = element.getBoundingClientRect();
        return { element, x: rect.x, y: rect.y, staticallyPositioned: getComputedStyle(element).position === 'static' };
    });
    const marked = [];
    markable.forEach(({ target }, position) => {
        const { element, x, y, staticallyPositioned } = positions[position];
        // Two markers within a line of each other are merged into one text
        // run by the PDF text layer, and the merged run loses characters — no
        // query can match it. Anything inside one line therefore shares the
        // first marker and inherits its measured geometry; they would collapse
        // into a single break spot anyway.
        const owner = marked.find((entry) => Math.abs(entry.x - x) < 40 && Math.abs(entry.y - y) < 24);
        if (owner) {
            target.owner = owner.index;
            return;
        }
        const index = markable[position].index;
        marked.push({ index, x, y });
        // The trailing separator is load-bearing: without it the query for
        // index 572 also matches the marker text of index 5720, and the first
        // hit then reports a page the target never touched.
        target.marker = `MBTARGET_${job.token}_${index}_`;
        const marker = document.createElement('span');
        marker.className = 'nui-print-target-marker';
        marker.textContent = target.marker;
        // Anchored to the element itself: it rides along when a break pushes
        // the element to another page. Static position is not reliable (in a
        // flex or grid box it is not the element's own top-left), and screen
        // coordinates are meaningless in the print layout, so the element
        // becomes the containing block instead.
        if (staticallyPositioned) element.style.position = 'relative';
        marker.style.left = '0';
        marker.style.top = '0';
        element.prepend(marker);
    });
}

async function main() {
    const { frontmatter, options, chrome, targets } = await createDocument({
        output,
        nui: window.nui,
        source: job.source,
        base: `${location.origin}/source/${job.token}/`,
        requested: job.options
    });
    document.getElementById('print-page-options').textContent =
        `@page { size: ${options.format} ${options.orientation}; margin: ${options.margin.top} ${options.margin.right} ${options.margin.bottom} ${options.margin.left}; }`;
    document.title = String(frontmatter.title ?? 'MD-Blocks print');

    addMarkers(targets);

    window.__PRINT_RESULT__ = { options, chrome, targets };
}

// Chromium embeds a decoded WebP or PNG bitmap losslessly — seconds and tens
// of megabytes for a few large illustrations — but carries a JPEG source
// through untouched. The display mode prints large opaque rasters from a JPEG
// copy with the SAME pixel dimensions: an equal intrinsic size is an equal
// layout, so pagination cannot move. An image with a single transparent pixel
// keeps its source, because JPEG has no alpha channel.
const DISPLAY_IMAGE_MIN_PIXELS = 1000000;
const displayCopies = [];
let displayActive = false;

async function buildDisplayCopies() {
    for (const image of output.querySelectorAll('img')) {
        const { naturalWidth: width, naturalHeight: height } = image;
        if (width * height < DISPLAY_IMAGE_MIN_PIXELS || image.getClientRects().length === 0) continue;
        if (/\.svg$/i.test(new URL(image.currentSrc).pathname)) continue;
        if (displayCopies.some((copy) => copy.image === image)) continue;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        const alpha = context.getImageData(0, 0, width, height).data;
        let opaque = true;
        for (let index = 3; index < alpha.length; index += 4) {
            if (alpha[index] !== 255) {
                opaque = false;
                break;
            }
        }
        if (opaque) displayCopies.push({ image, original: image.getAttribute('src'), display: canvas.toDataURL('image/jpeg', 0.82), width, height });
    }
}

function setSource(copy, url) {
    const { image } = copy;
    if (image.getAttribute('src') === url) return Promise.resolve();
    return new Promise((resolve, reject) => {
        // The current image stays in place while the new source loads, so the
        // layout does not move meanwhile.
        image.addEventListener('load', () => {
            if (image.naturalWidth === copy.width && image.naturalHeight === copy.height) resolve();
            else reject(new Error(`print.render: the display copy of ${copy.original} is ${image.naturalWidth}x${image.naturalHeight}, not ${copy.width}x${copy.height}`));
        }, { once: true });
        image.addEventListener('error', () => reject(new Error(`print.render: image failed: ${url.slice(0, 80)}`)), { once: true });
        image.setAttribute('src', url);
    });
}

// Switches the page between the authored images and their display copies.
// Resolves to whether display copies are in use.
window.__PRINT_SET_IMAGES__ = async (mode) => {
    if (mode === 'original' && !displayActive) return false;
    if (mode === 'display') await buildDisplayCopies();
    await Promise.all(displayCopies.map((copy) => setSource(copy, mode === 'display' ? copy.display : copy.original)));
    displayActive = mode === 'display' && displayCopies.length > 0;
    return displayActive;
};

main().catch((error) => {
    window.__PRINT_ERROR__ = error.stack || error.message;
});
