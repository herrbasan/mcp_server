// Probe the Gemini/GCP route without the scheduler and without touching
// usage-limits.json — the gate before switching agents.usage-monitor.gemini
// .source to "gcp", and the fastest way to see WHICH hop is broken when the
// cycle reports stale.
//
//   node scripts/probe-gemini-gcp.mjs
//
// Every step is independent and named: a key that cannot mint a token, a key
// that mints but cannot read Monitoring, and a billing export that has no rows
// yet are three different fixes.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadServiceAccount, accessToken, listTimeSeries, bigQuery, SCOPES } from '../src/agents/usage-monitor/gcp.js';
import { extractGeminiGcp } from '../src/agents/usage-monitor/gemini-gcp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const conf = config.agents?.['usage-monitor']?.gemini || {};

let failed = 0;
async function step(label, fn) {
    try {
        const detail = await fn();
        console.log(`OK    ${label}${detail ? ` — ${detail}` : ''}`);
        // The detail is the step's product (a token, verbatim); a step with no
        // product returns true so guards stay simple. Returning `true`
        // unconditionally handed "Bearer true" to the next call once.
        return detail === undefined ? true : detail;
    } catch (err) {
        failed++;
        console.log(`FAIL  ${label} — ${err.message}`);
        return false;
    }
}

console.log(`source: ${conf.source || '(unset — the scrape route is active)'}`);if (conf.source !== 'gcp') {
    console.log('\nThe configured source is not "gcp", so the monitor is not using this path.');
    console.log('Set agents.usage-monitor.gemini.source to "gcp" once the steps below pass.');
}

const placeholderTable = /REPLACE_WITH/.test(conf.billingExport?.table || '');
const sa = await step('service-account key', () => {
    const key = loadServiceAccount(conf.credentialsPath);
    return `${key.client_email} (project ${key.project_id})`;
}) ? loadServiceAccount(conf.credentialsPath) : null;

if (!sa) process.exit(1);
const projectId = conf.projectId || sa.project_id;

let bigQueryToken = false;
let monitoringToken = false;
await step('token / bigquery.readonly', async () => {
    bigQueryToken = await accessToken(sa, SCOPES.bigquery);
    return `${bigQueryToken.length} chars`;
});
await step('token / monitoring.read', async () => {
    monitoringToken = await accessToken(sa, SCOPES.monitoring);
    return `${monitoringToken.length} chars`;
});

if (bigQueryToken) {
    const table = conf.billingExport.table;
    if (placeholderTable) {
        console.log('\nSKIP  billing export table — still the placeholder.');
        console.log('      Billing → Billing export → BigQuery export → "Standard usage cost",');
        console.log('      then copy PROJ.DATASET.TABLE from that page into agents.usage-monitor.gemini.billingExport.table.');
    } else await step(`billing export table ${table}`, async () => {
        const rows = await bigQuery({
            token: bigQueryToken,
            projectId: conf.billingExport.queryProjectId || projectId,
            sql: `SELECT COUNT(*) AS n, FORMAT_TIMESTAMP('%Y-%m-%d', MIN(usage_start_time)) AS first_row FROM \`${table}\` WHERE usage_start_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 400 DAY)`
        });
        const n = rows[0]?.n;
        if (!n || Number(n) === 0) throw new Error('table exists but holds no rows in the last 400 days — export not populated yet');
        return `${n} row(s), oldest ${rows[0].first_row}`;
    });
    if (!placeholderTable) await step('this month by service', async () => {
        const rows = await bigQuery({
            token: bigQueryToken,
            projectId: conf.billingExport.queryProjectId || projectId,
            sql: `SELECT service.description AS service, ROUND(SUM(cost), 2) AS gross FROM \`${table}\` WHERE usage_start_time >= TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), MONTH) GROUP BY service ORDER BY gross DESC LIMIT 6`
        });
        if (!rows.length) return 'no rows this month yet';
        return rows.map(r => `${r.service}: ${r.gross}`).join(' | ');
    });
}

if (monitoringToken) {
    const now = Date.now();
    await step(`Monitoring quota series for ${projectId}`, async () => {
        const found = [];
        for (const type of ['serviceruntime.googleapis.com/quota/rate/net_usage', 'serviceruntime.googleapis.com/quota/allocation/usage', 'serviceruntime.googleapis.com/quota/limit']) {
            try {
                const series = await listTimeSeries({
                    token: monitoringToken, projectId,
                    filter: `metric.type="${type}" AND resource.type="consumer_quota" AND resource.labels.service="generativelanguage.googleapis.com"`,
                    startMs: now - 3600 * 1000, endMs: now, aligner: 'ALIGN_SUM', alignmentPeriod: '60s'
                });
                const quotas = new Set(series.map(s => s.metric?.labels?.quota_metric).filter(Boolean));
                found.push(`${type.split('/').pop()}: ${quotas.size} quota metric(s)`);
            } catch (err) {
                found.push(`${type.split('/').pop()}: ${err.message.slice(0, 120)}`);
            }
        }
        return found.join(' | ');
    });
}

console.log('\n— extractor —');
if (placeholderTable) {
    console.log('SKIP  extractGeminiGcp — the monthly window needs a real billing-export table first.');
} else await step('extractGeminiGcp', async () => {
    const result = await extractGeminiGcp(conf);
    console.log(JSON.stringify(result, null, 2));
    return `${result.windows.length} window(s)`;
});

process.exitCode = failed ? 1 : 0;
