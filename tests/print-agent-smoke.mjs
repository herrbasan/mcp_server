import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { init, shutdown, print_render, print_preview, renderDocument, chromeTemplate } from '../src/agents/print/index.js';
import express from 'express';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'print-agent-'));
const sourcePath = path.join(root, 'fixture.md');
const failures = [];
const check = (name, condition, detail = '') => {
    console.log(`${condition ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!condition) failures.push(name);
};

const source = `---
title: Print fixture
---
<!-- mb:block repeat=header -->
Fixture header
<!-- mb:/block -->
<!-- mb:block repeat=footer -->
Fixture footer

Page {{page}} of {{pages}}
<!-- mb:/block -->
<!-- mb:section id=first -->
# First page
A short fixture for real Chromium pagination.

A second paragraph, which is a place a break may reasonably go.

![One pixel](pixel.png)

<!-- mb:block preset=page-break -->
<!-- mb:/block -->
## After the explicit break
This heading follows the source-authored page-break block.

---

<!-- mb:section id=second -->
# Second section
The MCP caller can force this section onto its own page by ID.
`;
fs.writeFileSync(sourcePath, source, 'utf8');
fs.writeFileSync(path.join(root, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));

// PDFium lives with the nConvert engine installation now, so the agent has no
// repo-relative default — take the paths from the real config the server uses.
const repoPrint = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).agents.print;
const pdfiumModule = path.isAbsolute(repoPrint.pdfiumModule) ? repoPrint.pdfiumModule : path.resolve(repoPrint.pdfiumModule);

let apiServer;
try {
    const app = express();
    await init({ config: { agents: { storage: { root }, print: { ...repoPrint, previewWidth: 900 } } }, app });
    await new Promise((resolve, reject) => {
        apiServer = app.listen(0, '127.0.0.1', resolve);
        apiServer.once('error', reject);
    });

    const rendered = await print_render({ path: sourcePath, name: 'fixture' });
    console.log(rendered.content[0].text);
    check('render attaches no page images unless pages are named', rendered.content.filter((item) => item.type === 'image').length === 0);
    check('path render advertises the visual editor UI', rendered.ui?.mode === 'preview' && rendered.ui.url === '/print?path=fixture.md', JSON.stringify(rendered.ui ?? null));
    const manifestPath = rendered.content[0].text.match(/manifest\s+(\S+)/)[1];
    const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestPath), 'utf8'));
    const outputFolder = path.dirname(path.join(root, manifestPath));
    check('only the PDF and its sidecar are written', fs.readdirSync(outputFolder).sort().join(',') === 'document.pdf,render.json', fs.readdirSync(outputFolder).join(','));
    check('source page-break produces two PDF pages', manifest.pageCount === 2, `pages=${manifest.pageCount}`);
    check('the reply carries a page map', /^Page map \(2 pages/m.test(rendered.content[0].text) && /^  p1 +\d+ targets +last at +\d+%/m.test(rendered.content[0].text));
    check('break targets name their page and position', /^  second +section +p2@\d+%/m.test(rendered.content[0].text));
    check('page count and size come from the PDF itself', manifest.pageSize.width > 590 && manifest.pageSize.height > 840, JSON.stringify(manifest.pageSize));
    check('default print profile is editorial', manifest.options.style === 'editorial');
    check('semantic targets come from NUI', manifest.targets.some((target) => target.id === 'second' && target.kind === 'section'));
    check('semantic targets map to exact PDF pages', manifest.targets.find((target) => target.id === 'first')?.page === 1 && manifest.targets.find((target) => target.id === 'second')?.page === 2, JSON.stringify(manifest.targets.map((target) => ({ id: target.id, page: target.page }))));
    const native = require(pdfiumModule);
    const cleanPdf = JSON.parse(await native.convert(fs.readFileSync(path.join(root, manifest.pdf)), 'document.pdf', '{}'));
    check('mapping markers are absent from the final PDF', !cleanPdf.page_texts.some((text) => text.includes('MBTARGET')));

    const sheets = await print_render({ path: sourcePath, name: 'fixture-sheets', pages: [1, 2] });
    const sheetsManifest = JSON.parse(fs.readFileSync(path.join(root, sheets.content[0].text.match(/manifest\s+(\S+)/)[1]), 'utf8'));
    check('named pages are rasterized and attached inline', sheets.content.filter((item) => item.type === 'image').length === 2);
    check('preview PNGs are written', sheetsManifest.previews.length === 2 && sheetsManifest.previews.every((preview) => fs.existsSync(path.join(root, preview.path))));

    const every = await print_render({ path: sourcePath, name: 'fixture-every-page', preview: true });
    const everyManifest = JSON.parse(fs.readFileSync(path.join(root, every.content[0].text.match(/manifest\s+(\S+)/)[1]), 'utf8'));
    check('preview=true writes every page without attaching any', everyManifest.previews.length === everyManifest.pageCount && every.content.filter((item) => item.type === 'image').length === 0);
    const footerTemplate = chromeTemplate(manifest.chrome.footer, 'footer', manifest.options.margin, manifest.options.style, manifest.options.chrome);
    check('page placeholders become Chromium native fields', footerTemplate.includes('class="pageNumber"') && footerTemplate.includes('class="totalPages"'));
    check('bleed chrome uses the light gray surface', footerTemplate.includes('background:#e2e6e9!important'));
    const headerTemplate = chromeTemplate(manifest.chrome.header, 'header', manifest.options.margin, manifest.options.style, manifest.options.chrome);
    check('chrome bleed offsets the native inset', headerTemplate.includes('margin-top:-5mm') && footerTemplate.includes('margin-bottom:-5mm'));
    check(
        'unconfigured chrome resolves to the built-in colours',
        manifest.options.chrome?.background === '#e2e6e9' && manifest.options.chrome?.color === '#58646c' && manifest.options.chrome?.secondary === '#737d84',
        JSON.stringify(manifest.options.chrome ?? null)
    );

    const themedPath = path.join(root, 'themed-chrome.md');
    fs.writeFileSync(themedPath, source.replace('title: Print fixture', 'title: Print fixture\nprint:\n  chrome:\n    background: "#f4f5f6"\n    color: "#000000"'), 'utf8');
    const themed = await print_render({ path: themedPath, preview: false });
    const themedManifestPath = themed.content[0].text.match(/manifest\s+(\S+)/)[1];
    const themedManifest = JSON.parse(fs.readFileSync(path.join(root, themedManifestPath), 'utf8'));
    check(
        'document chrome colours are recorded in render.json',
        themedManifest.options.chrome?.background === '#f4f5f6' && themedManifest.options.chrome?.color === '#000000' && themedManifest.options.chrome?.secondary === '#000000',
        JSON.stringify(themedManifest.options.chrome ?? null)
    );
    const themedHeader = chromeTemplate(themedManifest.chrome.header, 'header', themedManifest.options.margin, themedManifest.options.style, themedManifest.options.chrome);
    const themedFooter = chromeTemplate(themedManifest.chrome.footer, 'footer', themedManifest.options.margin, themedManifest.options.style, themedManifest.options.chrome);
    check(
        'configured chrome colours reach both header and footer',
        themedHeader.includes('background:#f4f5f6!important') && themedHeader.includes('color:#000000') &&
        themedFooter.includes('background:#f4f5f6!important') && themedFooter.includes('color:#000000')
    );
    check(
        'configured chrome colour replaces the muted secondary text colour',
        themedHeader.includes('p+p{margin-top:1mm;color:#000000;font-size:7.5px}') && !themedHeader.includes('#737d84')
    );

    const badColorPath = path.join(root, 'bad-chrome.md');
    fs.writeFileSync(badColorPath, source.replace('title: Print fixture', 'title: Print fixture\nprint:\n  chrome:\n    color: "not-a-colour"'), 'utf8');
    let badColor = false;
    try {
        await print_render({ path: badColorPath, preview: false });
    } catch (error) {
        badColor = /print\.chrome\.color/.test(error.message);
    }
    check('invalid chrome colour fails loudly', badColor);

    let chromeArg = false;
    try {
        await print_render({ path: sourcePath, chrome: { color: '#000000' }, preview: false });
    } catch (error) {
        chromeArg = /document-defined/.test(error.message);
    }
    check('chrome cannot be overridden per render', chromeArg);

    const broken = await print_render({ path: sourcePath, name: 'fixture-break', breakBefore: ['second'], pages: [3] });
    const brokenManifestPath = broken.content[0].text.match(/manifest\s+(\S+)/)[1];
    const brokenManifest = JSON.parse(fs.readFileSync(path.join(root, brokenManifestPath), 'utf8'));
    check('breakBefore adds a real PDF page', brokenManifest.pageCount === 3, `pages=${brokenManifest.pageCount}`);
    check('selected inline page is attached', broken.content.filter((item) => item.type === 'image').length === 1);
    check('break settings survive in the sidecar', brokenManifest.breakBefore[0] === 'second');

    const preview = await print_preview({ path: brokenManifest.pdf, pages: [2], width: 700 });
    check('existing PDF preview returns one page', preview.content.filter((item) => item.type === 'image').length === 1);

    const tallPath = path.join(root, 'tall-chrome.md');
    fs.writeFileSync(tallPath, source.replace('Fixture header', Array.from({ length: 12 }, (_, index) => `Header line ${index + 1}`).join('\n\n')), 'utf8');
    const tall = await print_render({ path: tallPath, preview: false });
    const tallManifestPath = tall.content[0].text.match(/manifest\s+(\S+)/)[1];
    const tallManifest = JSON.parse(fs.readFileSync(path.join(root, tallManifestPath), 'utf8'));
    check('tall header automatically increases top margin', parseFloat(tallManifest.options.margin.top) > 18, tallManifest.options.margin.top);

    const excessivePath = path.join(root, 'excessive-chrome.md');
    fs.writeFileSync(excessivePath, source.replace('Fixture header', Array.from({ length: 100 }, (_, index) => `Header line ${index + 1}`).join('\n\n')), 'utf8');
    let excessive = false;
    try {
        await print_render({ path: excessivePath, preview: false });
    } catch (error) {
        excessive = /page-height limit/.test(error.message);
    }
    check('pathological chrome fails loudly', excessive);

    let rejected = false;
    try {
        await print_render({ path: sourcePath, breakBefore: ['does-not-exist'], preview: false });
    } catch (error) {
        rejected = /break target/.test(error.message);
    }
    check('unknown break target fails loudly', rejected);

    let badMargin = false;
    try {
        await print_render({ path: sourcePath, margin: [], preview: false });
    } catch (error) {
        badMargin = /margin must be/.test(error.message);
    }
    check('invalid margin fails loudly', badMargin);

    let badStyle = false;
    try {
        await print_render({ path: sourcePath, style: 'glossy', preview: false });
    } catch (error) {
        badStyle = /style must be/.test(error.message);
    }
    check('unknown print profile fails loudly', badStyle);

    let outOfRange = false;
    try {
        await print_preview({ path: brokenManifest.pdf, pages: [99] });
    } catch (error) {
        outOfRange = /out of range/.test(error.message);
    }
    check('out-of-range preview page fails loudly', outOfRange);

    const quotePath = path.join(root, 'quote.md');    fs.writeFileSync(quotePath, `<!-- mb:section id=q -->\n# Quote page\n\nIntro line before the box.\n\n> A quoted box that should be movable as a whole.\n`, 'utf8');
    const quoted = await renderDocument({ path: quotePath, name: 'quote' });
    const unit = quoted.manifest.targets.find((target) => target.kind === 'unit');
    check(
        'a quote box is offered as a break target',
        Boolean(unit) && unit.page === 1 && typeof unit.text === 'string' && unit.text.startsWith('A quoted box'),
        JSON.stringify(unit ?? null)
    );

    // Every profile styles headings differently; the markers must survive the
    // one that uppercases them (minimal), or geometry lookup fails.
    const minimal = await renderDocument({ path: quotePath, name: 'quote-minimal', style: 'minimal' });
    const minimalUnit = minimal.manifest.targets.find((target) => target.kind === 'unit');
    check(
        'target geometry survives a profile that uppercases headings',
        minimal.manifest.options.style === 'minimal' && Boolean(minimalUnit) && minimalUnit.page === 1,
        JSON.stringify({ style: minimal.manifest.options.style, page: minimalUnit?.page ?? null })
    );

    const apiBase = `http://127.0.0.1:${apiServer.address().port}`;
    const post = async (action, body) => {
        const response = await fetch(`${apiBase}/print/api/${action}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        return result;
    };
    const editorPage = await fetch(`${apiBase}/print`);    check('print editor HTML is served', editorPage.ok && (await editorPage.text()).includes('See the paper. Change the break.'));
    // The editor paginates in the browser: opening a session reads the source
    // and hands it over, it does not print anything.
    const editor = await post('open', { path: sourcePath });
    check(
        'opening a session hands back the source without printing',
        editor.source === source && typeof editor.sourceSha256 === 'string' && editor.pageCount === undefined && editor.targets === undefined,
        JSON.stringify(Object.keys(editor))
    );
    check(
        'the session names the media route and the chrome metrics',
        editor.sourceBase === `/print/source/${editor.token}/` && editor.chrome.insetMm > 0 && editor.chrome.maxFraction > 0,
        JSON.stringify({ sourceBase: editor.sourceBase, chrome: editor.chrome })
    );
    const sessionFolder = path.join(root, 'prints', '_editor', editor.token);
    check('opening a session writes nothing', !fs.existsSync(sessionFolder));
    const media = await fetch(`${apiBase}${editor.sourceBase}pixel.png`);
    check('the media route serves the document folder', media.ok && (await media.arrayBuffer()).byteLength > 0, String(media.status));
    const escape = await fetch(`${apiBase}${editor.sourceBase}${encodeURIComponent('../fixture.md')}`);
    check('the media route refuses to leave the document folder', escape.status === 403, String(escape.status));

    const verified = await post('verify', { token: editor.token });
    check(
        'verification returns the pagination the backend prints',
        verified.pageCount === 2 && verified.targets.find((target) => target.id === 'second')?.page === 2,
        JSON.stringify({ pageCount: verified.pageCount, second: verified.targets.find((target) => target.id === 'second')?.page ?? null })
    );
    check('verification prints no PDF', !('pdf' in verified) && !fs.existsSync(sessionFolder));
    const first = verified.targets.find((target) => target.id === 'first');
    const second = verified.targets.find((target) => target.id === 'second');
    check(
        'verified targets carry a vertical position on the page',
        first.y < 0.2 && second.y >= 0 && second.y < 1 && first.pageHeight > 700,
        JSON.stringify({ first: [first.page, first.y], second: [second.page, second.y], pageHeight: first.pageHeight })
    );
    const paragraph = verified.targets.find((target) => target.kind === 'paragraph');
    check(
        'paragraphs are offered as break targets',
        Boolean(paragraph) && paragraph.y >= 0 && typeof paragraph.text === 'string' && paragraph.text.length > 0,
        JSON.stringify(paragraph ?? null)
    );
    const paragraphBreak = await post('verify', { token: editor.token, breakBefore: [paragraph.id], breakAfter: [] });
    check(
        'breaking before a paragraph adds a real page',
        paragraphBreak.pageCount === verified.pageCount + 1,
        `${verified.pageCount} -> ${paragraphBreak.pageCount}`
    );
    const changed = await post('verify', { token: editor.token, breakBefore: ['second'], breakAfter: [] });
    check('a break toggle is measured by the backend too', changed.pageCount === 3 && changed.targets.find((target) => target.id === 'second')?.page === 3,
        JSON.stringify({ pageCount: changed.pageCount, secondPage: changed.targets.find((target) => target.id === 'second')?.page ?? null }));

    const deliverable = await post('pdf', { token: editor.token });
    check(
        'the deliverable is written only when asked for',
        deliverable.url === `/storage/prints/_editor/${editor.token}/document.pdf` && fs.existsSync(path.join(sessionFolder, 'document.pdf')),
        deliverable.url
    );
    const savedMarkdown = editor.source.replace('title: Print fixture', 'title: Print fixture\nprint:\n  breakBefore:\n    - second\n  breakAfter: []');
    await post('save', { token: editor.token, markdown: savedMarkdown, baseSha256: editor.sourceSha256 });
    const persisted = await post('verify', { token: editor.token });
    check('editor save persists frontmatter breaks', persisted.pageCount === 3 && persisted.options.breakBefore[0] === 'second');
    let gone = null;
    try {
        await post('pages', { token: editor.token, revision: 1, pages: [1], width: 300 });
    } catch (error) {
        gone = error.message;
    }
    check('the page-picture route is gone', gone !== null, gone ?? 'still served');
    await post('close', { token: editor.token });

    // The editor itself, driven in a real browser: the paper is paginated in
    // the page, and no page picture is ever asked for. Its own document, so the
    // counts do not depend on what the API checks above saved into the fixture.
    const editorPath = path.join(root, 'editor-fixture.md');
    fs.writeFileSync(editorPath, source, 'utf8');
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
    try {
        const page = await browser.newPage();
        const requests = [];
        page.on('request', (request) => requests.push(request.url()));
        await page.goto(`${apiBase}/print?path=${encodeURIComponent(editorPath)}`, { waitUntil: 'load' });
        await page.waitForFunction(() => document.body.dataset.state === 'idle'
            && document.getElementById('preview')?.contentWindow?.preview?.pageCount > 0, { timeout: 60000 });
        const state = await page.evaluate(() => {
            const frame = document.getElementById('preview').contentDocument;
            return {
                pages: frame.querySelectorAll('.print-page').length,
                rail: frame.querySelectorAll('.rail-entry').length,
                thumbs: frame.querySelectorAll('.rail-thumb .print-flow-clone').length,
                views: frame.querySelectorAll('.page-view .print-flow-clone').length,
                text: frame.querySelector('.page-view .print-flow-clone')?.textContent ?? '',
                spots: frame.querySelectorAll('.break-spot').length
            };
        });
        check('the editor shows the printed page count', state.pages === 2 && state.rail === 2, JSON.stringify(state));
        check('the rail carries live page thumbnails', state.thumbs > 0, JSON.stringify({ thumbs: state.thumbs }));
        check('the paper is the document itself, not a picture', state.views > 0 && state.text.includes('First page'), JSON.stringify({ views: state.views, text: state.text.slice(0, 40) }));
        check('no page picture or server render is requested', !requests.some((url) => /\/print\/api\/(pages|render)\b/.test(url)), requests.filter((url) => url.includes('/print/api/')).join(','));
        check('break spots are offered on the paper', state.spots > 0, String(state.spots));

        const toggleStarted = Date.now();
        await page.evaluate(() => document.getElementById('preview').contentDocument.querySelector('.break-spot').click());
        await page.waitForFunction(() => document.getElementById('preview').contentWindow.preview.pageCount > 2, { timeout: 30000 });
        const afterToggle = await page.evaluate(() => ({
            pages: document.getElementById('preview').contentDocument.querySelectorAll('.print-page').length,
            dirty: document.getElementById('dirty-state').textContent
        }));
        check('a break toggle paginates in the browser', afterToggle.pages === 3 && afterToggle.dirty === 'Unsaved changes', `${JSON.stringify(afterToggle)} in ${Date.now() - toggleStarted} ms`);    } finally {
        await browser.close();
    }

    // Longer than agents.print.maxPages. Page images used to be the only page
    // count, so a document like this failed instead of rendering.
    const prose = 'A line of ordinary prose that fills the page a little at a time, the way a long document does when nobody is watching the page count.';
    const longPath = path.join(root, 'long.md');
    fs.writeFileSync(longPath, `# Long document\n\n${Array.from({ length: 2400 }, (_, index) => `Paragraph ${index + 1}. ${prose}\n`).join('\n')}`, 'utf8');
    const longStarted = Date.now();
    const long = await print_render({ path: longPath, name: 'long' });
    const longManifest = JSON.parse(fs.readFileSync(path.join(root, long.content[0].text.match(/manifest\s+(\S+)/)[1]), 'utf8'));
    check(
        'a document longer than maxPages renders with a complete page map',
        longManifest.pageCount > repoPrint.maxPages && longManifest.targets.every((target) => target.page >= 1),
        `${longManifest.pageCount} pages, ${longManifest.targets.length} targets, ${Date.now() - longStarted} ms`
    );
    const longEditorStarted = Date.now();
    const longEditor = await post('open', { path: longPath });
    check('opening a long document does not print it', longEditor.pageCount === undefined && longEditor.source.length > 1000, `open ${Date.now() - longEditorStarted} ms`);
    const longVerifyStarted = Date.now();
    const longVerified = await post('verify', { token: longEditor.token });
    check(
        'verification measures a long document without printing its pictures',
        longVerified.pageCount === longManifest.pageCount && longVerified.targets.every((target) => target.page >= 1),
        `${longVerified.pageCount} pages, ${longVerified.targets.length} targets, ${Date.now() - longVerifyStarted} ms`
    );
    // Mid-page: a break moves its target to the top of the next page whether or
    // not the document's tail overflows onto an extra page.
    const midPage = longVerified.targets.find((target) => target.kind === 'paragraph' && target.y > 0.3 && target.y < 0.7);
    const longToggle = await post('verify', { token: longEditor.token, breakBefore: [midPage.id], breakAfter: [] });
    const moved = longToggle.targets.find((target) => target.id === midPage.id);
    check(
        'a break toggles on a long document',
        moved.page === midPage.page + 1 && moved.y < 0.08,
        `${midPage.id} p${midPage.page}@${midPage.y} -> p${moved.page}@${moved.y}`
    );
    await post('close', { token: longEditor.token });
} finally {
    if (apiServer) await new Promise((resolve) => apiServer.close(resolve));
    await shutdown();
    fs.rmSync(root, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} FAILED: ${failures.join(', ')}` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
