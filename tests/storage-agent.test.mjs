import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { init, storage_copy } from '../src/agents/storage/index.js';

let root;
let server;
let base;

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-agent-test-'));
    const app = express();
    await init({ config: { agents: { storage: { root } } }, app });
    await new Promise(resolve => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        await new Promise((resolve, reject) => {
            server.close(err => err ? reject(err) : resolve());
        });
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('storage_copy verifies a nested directory copy as a directory', async () => {
    fs.mkdirSync(path.join(root, 'source/audio/chapter 1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'source/audio/chapter 1/track.mp3'), 'audio');
    fs.writeFileSync(path.join(root, 'source/ledger.json'), '{"tracks":1}\n');

    const response = await storage_copy({ from: 'source', to: 'destination/nested' });
    const payload = JSON.parse(response.content[0].text);

    assert.equal(payload.ok, true);
    assert.equal(payload.verified, true);
    assert.ok(fs.statSync(path.join(root, 'destination/nested')).isDirectory());
    assert.equal(fs.readFileSync(path.join(root, 'destination/nested/audio/chapter 1/track.mp3'), 'utf8'), 'audio');
    assert.equal(fs.readFileSync(path.join(root, 'destination/nested/ledger.json'), 'utf8'), '{"tracks":1}\n');
});

test('GET and HEAD percent-decode directory and file path segments', async () => {
    fs.mkdirSync(path.join(root, 'documentation/The Project'), { recursive: true });
    fs.writeFileSync(path.join(root, 'documentation/The Project/release notes.txt'), 'encoded path\n');

    const directory = await fetch(`${base}/storage/documentation/The%20Project`);
    assert.equal(directory.status, 200);
    const listing = await directory.json();
    assert.equal(listing.path, '/documentation/The Project');
    assert.ok(listing.entries.some(entry => entry.name === 'release notes.txt' && entry.type === 'file'));

    const file = await fetch(`${base}/storage/documentation/The%20Project/release%20notes.txt`);
    assert.equal(file.status, 200);
    assert.equal(await file.text(), 'encoded path\n');

    const head = await fetch(`${base}/storage/documentation/The%20Project/release%20notes.txt`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength('encoded path\n')));
});

test('GET and HEAD reject malformed percent-encoding with 400', async () => {
    for (const method of ['GET', 'HEAD']) {
        const response = await fetch(`${base}/storage/documentation/bad%`, { method });
        assert.equal(response.status, 400);
        if (method === 'GET') {
            const body = await response.json();
            assert.match(body.error, /Malformed percent-encoding/);
        }
    }
});
