import test from 'node:test';
import assert from 'node:assert/strict';
import { kimiWindowsFromApi } from '../src/agents/usage-monitor/index.js';

const payload = (overrides = {}, wallet = {}) => ({
    usages: {
        limit_5h: { used_ratio: 0.0608, reset_time: '2026-12-05T08:08:04Z' },
        limit_7d: { used_ratio: 0.4095, reset_time: '2026-12-06T13:08:04Z' },
        ...overrides
    },
    booster_wallet: {
        monthlyChargeLimitEnabled: true,
        balance: { amount: '6000000000', amountLeft: '828592722', unit: 'UNIT_CURRENCY' },
        monthlyUsed: { currency: 'USD', priceInCents: '0' },
        monthlyChargeLimit: { currency: 'USD', priceInCents: '10000' },
        ...wallet
    }
});

test('used_ratio becomes a whole percent on both windows', () => {
    const { windows } = kimiWindowsFromApi(payload());
    assert.deepEqual(windows.slice(0, 2).map(w => [w.kind, w.usedPct]), [['5h', 6], ['weekly', 41]]);
});

test('reset times are iso', () => {
    const { windows } = kimiWindowsFromApi(payload());
    assert.equal(windows[0].resetAt, '2026-12-05T08:08:04.000Z');
});

test('the wallet balance is micro-currency and becomes dollars', () => {
    const pool = kimiWindowsFromApi(payload()).windows.find(w => w.kind === 'pool');
    assert.equal(pool.remaining, 8.29);
    assert.equal(pool.limit, 100);
    assert.equal(pool.used, 0);
    assert.equal(pool.usedPct, 0);
});

test('a wallet without an enforced monthly limit carries only the balance', () => {
    const pool = kimiWindowsFromApi(payload({}, { monthlyChargeLimitEnabled: false })).windows.find(w => w.kind === 'pool');
    assert.equal(pool.remaining, 8.29);
    assert.equal(pool.limit, undefined);
});

test('a payload without the usages block is refused', () => {
    assert.throws(() => kimiWindowsFromApi({ usage: { limit: '100' } }), /usages\.limit_5h missing/);
});

test('an unparseable ratio is refused instead of metering zero', () => {
    assert.throws(() => kimiWindowsFromApi(payload({ limit_7d: { used_ratio: 'n/a', reset_time: '2026-12-06T13:08:04Z' } })),
        /weekly used_ratio unparseable/);
});

test('migrated plans report 5h + monthly pools without a weekly window (live 2026-12-24 shape)', () => {
    const { windows } = kimiWindowsFromApi({
        usages: {
            limit_5h: { used_ratio: 0.0773, reset_time: '2026-12-24T12:08:04Z' },
            limit_month_total: { used_ratio: 0.3978, reset_time: '2027-01-03T00:00:00Z' },
            limit_month_code: { used_ratio: 0.3226, reset_time: '2027-01-03T00:00:00Z' }
        }
    });
    assert.deepEqual(windows.map(w => [w.kind, w.usedPct, w.note]), [
        ['5h', 8, undefined],
        ['monthly', 40, 'monthly total'],
        ['monthly', 32, 'Kimi Code']
    ]);
    assert.equal(windows[1].resetAt, '2027-01-03T00:00:00.000Z');
});
