import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveGcpConfig, spendWindow } from '../src/agents/usage-monitor/gemini-gcp.js';
import { loadServiceAccount } from '../src/agents/usage-monitor/gcp.js';

const baseConf = {
    credentialsPath: 'D:\\DEV\\mcp_server\\.secrets\\usage-monitor-gcp.json',
    monthlyLimit: 150,
    currency: 'EUR',
    billingExport: { table: 'gemini-prod.billing_export.gcp_billing_export_v1_01E8B7_BC1F3B_6D0E1F' }
};

function cfg(overrides = {}, billing = {}) {
    return resolveGcpConfig({ ...baseConf, ...overrides, billingExport: { ...baseConf.billingExport, ...billing } });
}

test('names every missing config key in one error', () => {
    assert.throws(() => resolveGcpConfig({}), (err) => {
        for (const key of ['gcp.credentialsPath', 'gcp.monthlyLimit', 'gcp.billingExport.table']) {
            assert.match(err.message, new RegExp(key.replace(/[.]/g, '\\.')));
        }
        return true;
    });
});

test('rejects a billing export table that is not project.dataset.table', () => {
    assert.throws(() => cfg({}, { table: 'gcp_billing_export_v1_only' }), /project\.dataset\.table/);
});

test('rejects a relative credentials path', () => {
    assert.throws(() => cfg({ credentialsPath: '.secrets\\key.json' }), /absolute Windows path/);
});

test('service-account keys default the project and leave rate limits on', () => {
    const c = cfg();
    assert.equal(c.monthlyLimit, 150);
    assert.equal(c.rateLimits, true);
    assert.equal(c.billingExport.basis, 'gross');
    assert.deepEqual(c.billingExport.serviceDescriptions, ['Gemini API', 'Generative Language API']);
});

test('a single legacy serviceDescription still works', () => {
    const c = cfg({}, { serviceDescription: 'Generative Language API' });
    assert.deepEqual(c.billingExport.serviceDescriptions, ['Generative Language API']);
});

test('gross basis meters list cost and keeps credits in the note only', () => {
    const w = spendWindow({ currency: 'EUR', gross: '82.93', credits: '-1.50' }, cfg());
    assert.equal(w.used, 82.93);
    assert.equal(w.limit, 150);
    assert.equal(w.usedPct, 55);
    assert.equal(w.unit, 'EUR');
    assert.match(w.note, /gross 82\.93, credits -1\.50/);
});

test('net basis adds the credit amounts to the meter', () => {
    const w = spendWindow({ currency: 'EUR', gross: '82.93', credits: '-2.93' }, cfg({}, { basis: 'net' }));
    assert.equal(w.used, 80);
    assert.equal(w.usedPct, 53);
});

test('a currency the limit was not declared in is refused, not converted', () => {
    assert.throws(() => spendWindow({ currency: 'USD', gross: '10', credits: '0' }, cfg()), /reports USD but monthlyLimit is declared in EUR/);
});

test('an unparseable cost is refused instead of metering NaN', () => {
    assert.throws(() => spendWindow({ currency: 'EUR', gross: '—', credits: '0' }, cfg()), /unparseable spend row/);
});

test('loadServiceAccount refuses a file that is not a service-account key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-sa-'));
    const asUser = path.join(dir, 'user.json');
    fs.writeFileSync(asUser, JSON.stringify({ type: 'authorized_user', client_email: 'a@b.c', private_key: 'k', project_id: 'p' }));
    assert.throws(() => loadServiceAccount(asUser), /not "service_account"/);

    const incomplete = path.join(dir, 'sa.json');
    fs.writeFileSync(incomplete, JSON.stringify({ type: 'service_account', client_email: 'a@b.c', project_id: 'p' }));
    assert.throws(() => loadServiceAccount(incomplete), /missing private_key/);

    assert.throws(() => loadServiceAccount(path.join(dir, 'absent.json')), /not found/);
});
