import test from 'node:test';
import assert from 'node:assert/strict';
import { openaiCostWindow, anthropicCostWindow } from '../src/agents/usage-monitor/index.js';

const cfg = { monthlyLimit: 100 };

const openaiPayload = (values) => ({
    object: 'page',
    data: [{ object: 'bucket', start_time: 1796, end_time: 1797, results: values.map(v => ({ amount: { value: v, currency: 'usd' }, line_item: null })) }],
    has_more: false,
    next_page: null
});

const anthropicPayload = (cents) => ({
    data: [{ starting_at: '2026-12-01T00:00:00Z', ending_at: '2026-12-02T00:00:00Z', results: cents.map(a => ({ amount: a, currency: 'USD' })) }],
    has_more: false,
    next_page: null
});

test('openai buckets sum to one monthly window', () => {
    const { windows } = openaiCostWindow(openaiPayload([0.04, 0.02]), cfg);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].kind, 'monthly');
    assert.equal(windows[0].used, 0.06);
    assert.equal(windows[0].limit, 100);
    assert.equal(windows[0].unit, 'USD');
    assert.equal(windows[0].usedPct, 0);
});

test('openai says out loud that today is missing from a daily-bucket figure', () => {
    const { windows } = openaiCostWindow(openaiPayload([1]), cfg);
    assert.match(windows[0].note, /today is not included/);
});

test('openai refuses a non-usd cost instead of adding it to a usd limit', () => {
    const payload = openaiPayload([1]);
    payload.data[0].results[0].amount.currency = 'eur';
    assert.throws(() => openaiCostWindow(payload, cfg), /reported in eur/);
});

test('openai refuses an unparseable amount', () => {
    assert.throws(() => openaiCostWindow(openaiPayload(['x']), cfg), /unparseable amount/);
});

test('anthropic cents become dollars', () => {
    const { windows } = anthropicCostWindow(anthropicPayload(['25.000000', '17.000000']), cfg);
    assert.equal(windows[0].used, 0.42);
    assert.equal(windows[0].usedPct, 0);
});

test('anthropic carries a next-month reset', () => {
    const { windows } = anthropicCostWindow(anthropicPayload(['100.000000']), cfg);
    assert.match(windows[0].resetAt, /^\d{4}-\d{2}-01T00:00:00\.000Z$/);
});

test('anthropic refuses a payload without data[]', () => {
    assert.throws(() => anthropicCostWindow({ buckets: [] }, cfg), /has no data\[\]/);
});
