import { createRequire } from 'module';

const require = createRequire(import.meta.url);

// PDFium binds once per process, so this worker stays alive and every raster
// job of the server reuses that binding. Page images are made one at a time on
// demand; a process per image would pay startup and DLL load each time.
let native = null;

process.on('message', async (job) => {
    try {
        if (!native) native = require(job.modulePath);
        // The PDF arrives transferred, as a plain Uint8Array.
        const pdf = Buffer.from(job.pdf.buffer, job.pdf.byteOffset, job.pdf.byteLength);
        const envelope = JSON.parse(await native.renderPages(pdf, job.dllDir, job.width, job.limit, job.onlyPages));
        const pages = envelope.pages.map((page) => ({ page: page.index + 1, png: Buffer.from(page.pngBase64, 'base64') }));
        process.send({ id: job.id, ok: true, pages });
    } catch (error) {
        process.send({ id: job.id, ok: false, error: error.stack || error.message });
    }
});
