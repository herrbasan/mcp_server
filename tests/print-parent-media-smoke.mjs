import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { init, shutdown, print_render, sourceBaseUrl } from '../src/agents/print/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'print-parent-media-'));
const book = path.join(root, 'book');
const visuals = path.join(root, 'visuals');
fs.mkdirSync(book);
fs.mkdirSync(visuals);
const documentPath = path.join(book, 'doc.md');
fs.writeFileSync(documentPath, '# Parent media\n\n![Pixel](../visuals/pixel.png)\n', 'utf8');
fs.writeFileSync(path.join(visuals, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));

const failures = [];
const check = (name, condition, detail = '') => {
    console.log(`${condition ? 'pass' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
    if (!condition) failures.push(name);
};

try {
    const token = crypto.randomUUID();
    const base = sourceBaseUrl(token, root, book);
    const resolved = new URL('../visuals/pixel.png', `http://127.0.0.1${base}`);
    check(
        'parent-relative media keeps the source token',
        base === `/source/${token}/book/` && resolved.pathname === `/source/${token}/visuals/pixel.png`,
        resolved.pathname
    );

    const repoPrint = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).agents.print;
    await init({ config: { agents: { storage: { root }, print: repoPrint } } });
    const rendered = await print_render({ path: documentPath, name: 'parent-media' });
    const manifestPath = rendered.content[0].text.match(/manifest\s+(\S+)/)?.[1];
    const manifest = manifestPath ? JSON.parse(fs.readFileSync(path.join(root, manifestPath), 'utf8')) : null;
    check(
        'book/doc.md renders ../visuals/pixel.png',
        rendered.isError === false && manifest?.pageCount === 1 && manifest.warnings.length === 0,
        JSON.stringify({ pageCount: manifest?.pageCount, warnings: manifest?.warnings })
    );
} catch (error) {
    check('parent-relative media smoke completes', false, error.stack || error.message);
} finally {
    await shutdown();
    fs.rmSync(root, { recursive: true, force: true });
}

console.log(failures.length ? `\n${failures.length} FAILED: ${failures.join(', ')}` : '\nall checks passed');
process.exitCode = failures.length ? 1 : 0;
