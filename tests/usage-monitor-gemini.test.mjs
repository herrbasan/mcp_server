import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { readGeminiAccount, parseGeminiTpmCell } from '../src/agents/usage-monitor/index.js';

const originalDocument = globalThis.document;
afterEach(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
});

function useDocument(html, innerText = '') {
    const dom = new JSDOM(html);
    globalThis.document = dom.window.document;
    document.body.innerText = innerText;
}

test('reads the account from the current AI Studio switcher when hidden from innerText', () => {
    useDocument('<button class="account-switcher-button" aria-label="Google Account: David Renelt (david@raum.com)"><span>david@raum.com</span></button>');
    assert.equal(readGeminiAccount(), 'david@raum.com');
});

test('reads a hidden switcher textContent when its aria-label has no email', () => {
    useDocument('<button class="account-switcher-button" aria-label="Current account"><span>david@raum.com</span></button>');
    assert.equal(readGeminiAccount(), 'david@raum.com');
});

test('retains the legacy visible-body fallback', () => {
    useDocument('<div>AI Studio</div>', 'Gemini API Rate Limit david@raum.com');
    assert.equal(readGeminiAccount(), 'david@raum.com');
});

test('returns null when AI Studio exposes no account', () => {
    useDocument('<div>Gemini API Rate Limit</div>', 'Gemini API Rate Limit');
    assert.equal(readGeminiAccount(), null);
});

test('parses an unlimited TPM row without fabricating a numeric cap', () => {
    assert.deepEqual(parseGeminiTpmCell('0 / Unlimited'), { used: 0, limit: null, usedPct: 0, unlimited: true });
});

test('preserves numeric TPM parsing', () => {
    assert.deepEqual(parseGeminiTpmCell('1.82M / 8M'), { used: 1820000, limit: 8000000, usedPct: 23 });
});
