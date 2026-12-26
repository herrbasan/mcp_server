import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    init,
    workspace_read,
    workspace_list,
    workspace_stat,
    workspace_grep
} from '../src/agents/workspace/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-agent-'));
fs.mkdirSync(path.join(root, 'src'));
fs.mkdirSync(path.join(root, '.secrets'));
fs.writeFileSync(path.join(root, 'src', 'lines.txt'), 'zero\none\ntwo\nthree\nfour\n');
fs.writeFileSync(path.join(root, 'src', 'code.js'), 'const a = "NEEDLE";\nconst b = "NEEDLE";\nconst c = "NEEDLE";\n');
fs.writeFileSync(path.join(root, 'src', 'longline.txt'), 'x'.repeat(100) + '\n');
fs.writeFileSync(path.join(root, '.env'), 'NEEDLE=do-not-expose\n');
fs.writeFileSync(path.join(root, '.secrets', 'token.json'), '{"token":"do-not-expose"}\n');
fs.writeFileSync(path.join(root, 'src', 'credentials.json'), '{"password":"do-not-expose"}\n');
fs.writeFileSync(path.join(root, 'safe.txt'), 'safe\n');

await init({
    config: {
        agents: {
            workspace: {
                mounts: { dev: { root, readOnly: true, indexed: false } },
                maxReadBytes: 32,
                maxLines: 3,
                maxEntries: 50,
                maxMatches: 2,
                maxGrepFiles: 10
            }
        }
    }
});

function payload(response) {
    assert.equal(response.isError, false);
    return JSON.parse(response.content[0].text);
}

test('range reads return only requested bytes and continuation metadata', async () => {
    const data = payload(await workspace_read({ mount: 'dev', path: 'src/lines.txt', offset: 2, length: 5 }));
    assert.equal(data.content, 'ro\non');
    assert.equal(data.totalBytes, 24);
    assert.equal(data.returnedBytes, 5);
    assert.equal(data.truncated, true);
    assert.equal(data.nextOffset, 7);
});

test('default reads are bounded instead of ingesting the whole file', async () => {
    const data = payload(await workspace_read({ mount: 'dev', path: 'src/longline.txt' }));
    assert.equal(data.returnedBytes, 32);
    assert.equal(data.content.length, 32);
    assert.equal(data.nextOffset, 32);
});

test('head and tail reads return only the requested lines', async () => {
    const head = payload(await workspace_read({ mount: 'dev', path: 'src/lines.txt', head: 2 }));
    const tail = payload(await workspace_read({ mount: 'dev', path: 'src/lines.txt', tail: 2 }));
    assert.equal(head.content, 'zero\none');
    assert.equal(tail.content, 'three\nfour');
});

test('oversized requests fail loudly', async () => {
    await assert.rejects(() => workspace_read({ mount: 'dev', path: 'src/lines.txt', offset: 0, length: 33 }), /length/);
    await assert.rejects(() => workspace_read({ mount: 'dev', path: 'src/longline.txt', head: 1 }), /offset\+length/);
});

test('listing and stat enforce scope and hide sensitive files', async () => {
    const listed = payload(await workspace_list({ mount: 'dev', path: '', recursive: true }));
    assert.ok(listed.entries.some(entry => entry.path === 'src/lines.txt'));
    assert.ok(listed.entries.every(entry => !entry.path.includes('.env') && !entry.path.includes('.secrets') && !entry.path.includes('credentials')));
    const limited = payload(await workspace_list({ mount: 'dev', path: '', recursive: true, limit: 1 }));
    assert.equal(limited.entries.length, 1);
    assert.equal(limited.truncated, true);
    const stat = payload(await workspace_stat({ mount: 'dev', path: 'src/lines.txt' }));
    assert.equal(stat.type, 'file');
    assert.equal(stat.size, 24);
    await assert.rejects(() => workspace_stat({ mount: 'dev', path: '.env' }), /access denied/);
    await assert.rejects(() => workspace_stat({ mount: 'dev', path: '../outside.txt' }), /traversal/);
    await assert.rejects(() => workspace_stat({ mount: 'dev', path: 'src/../safe.txt' }), /traversal/);
    await assert.rejects(() => workspace_stat({ mount: 'dev', path: 'src/lines.txt:secret' }), /drive\/stream/);
});

test('recursive grep never returns matches from sensitive files', async () => {
    const data = payload(await workspace_grep({ mount: 'dev', path: '', pattern: 'NEEDLE' }));
    assert.equal(data.matches.length, 2);
    assert.ok(data.matches.every(match => match.path === 'src/code.js'));
    assert.equal(data.truncated, true);
    await assert.rejects(() => workspace_grep({ mount: 'dev', path: '.env', pattern: 'NEEDLE' }), /access denied/);
});

test('recursive grep skips realpath aliases to sensitive files', async (t) => {
    const alias = path.join(root, 'src', 'env-alias.txt');
    try {
        fs.symlinkSync(path.join(root, '.env'), alias);
    } catch {
        t.skip('symlinks not permitted on this platform');
        return;
    }
    const data = payload(await workspace_grep({ mount: 'dev', path: '', pattern: 'do-not-expose' }));
    assert.equal(data.matches.length, 0);
    assert.ok(data.skippedFiles >= 1);
});

test('read-only and indexing opt-outs are startup invariants', async () => {
    await assert.rejects(() => init({
        config: { agents: { workspace: { mounts: { dev: { root, readOnly: false, indexed: false } } } } }
    }), /readOnly:true/);
    await assert.rejects(() => init({
        config: { agents: { workspace: { mounts: { dev: { root, readOnly: true, indexed: true } } } } }
    }), /indexed:false/);
});

test.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
});
