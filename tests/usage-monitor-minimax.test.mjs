import test from 'node:test';
import assert from 'node:assert/strict';
import { minimaxWindowsFromApi } from '../src/agents/usage-monitor/index.js';

const payload = (overrides = {}) => ({
    model_remains: [{
        model_name: 'general',
        current_interval_remaining_percent: 100,
        end_time: 1796469548438,
        current_weekly_remaining_percent: 56,
        current_weekly_status: 1,
        weekly_end_time: 1796920187258,
        ...overrides
    }],
    base_resp: { status_code: 0, status_msg: 'success' }
});

test('remaining percent is converted to used percent', () => {
    const { windows } = minimaxWindowsFromApi(payload());
    assert.equal(windows[0].kind, '5h');
    assert.equal(windows[0].usedPct, 0);
    assert.equal(windows[1].usedPct, 44);
});

test('reset times are iso from epoch millis', () => {
    const { windows } = minimaxWindowsFromApi(payload());
    assert.equal(windows[1].resetAt, new Date(1796920187258).toISOString());
});

test('a weekly window that is not enforced (status 3) is omitted', () => {
    const { windows } = minimaxWindowsFromApi(payload({ current_weekly_status: 3 }));
    assert.deepEqual(windows.map(w => w.kind), ['5h']);
});

test('a non-zero base_resp is refused with its message', () => {
    assert.throws(() => minimaxWindowsFromApi({ model_remains: [], base_resp: { status_code: 1004, status_msg: 'auth failed' } }),
        /minimax API: auth failed/);
});

test('an empty model_remains is refused instead of metering nothing', () => {
    assert.throws(() => minimaxWindowsFromApi({ model_remains: [], base_resp: { status_code: 0 } }), /no model_remains/);
});

test('an unparseable remaining percent is refused', () => {
    assert.throws(() => minimaxWindowsFromApi(payload({ current_weekly_remaining_percent: 'n/a' })), /weekly remaining unparseable/);
});
