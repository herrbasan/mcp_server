// gemini-gcp.js — Gemini usage from Google Cloud instead of the AI Studio DOM.
//
// Why: the scrape needs a live Google session, and that session expires every
// few days (88 consecutive failures by 2026-12-05). The numbers themselves are
// Google Cloud data, so read them where Google publishes them:
//
//   spend  → BigQuery billing export (the ONLY public source of cost; Cloud
//            Billing's REST API has no spend endpoint and the Budgets API
//            returns the cap but never the consumption — both verified against
//            the live discovery documents, 2026-12-05).
//   cap    → config. AI Studio's "Project Spend Cap" is an AI-Studio-side cap,
//            not necessarily a Cloud Billing budget, so there is nothing to
//            read it from. One number, rarely changed, stated explicitly.
//   rates  → Cloud Monitoring quota series (serviceruntime quota metrics).
//            Reported by quota_metric id — Google does not label these per
//            model, so the surface is coarser than AI Studio's table.
//
// Rate limits are advisory here: the dashboard hides Gemini's tpm-day window,
// and a missing quota series is a fact about Google's metric surface, not a
// broken monitor. It is logged and carried, never silently dropped.

import { loadServiceAccount, accessToken, listTimeSeries, bigQuery, SCOPES } from './gcp.js';
import { getLogger } from '../../utils/logger.js';

const logger = getLogger();
const GEMINI_SERVICE = 'generativelanguage.googleapis.com';
// The billing catalog renamed this service: the export says "Gemini API" where
// the API is generativelanguage.googleapis.com and older docs say "Generative
// Language API". Both names are queried — the export's own label is what
// matters, and a rename must not silently read as "no spend".
const DEFAULT_SERVICE_DESCRIPTIONS = ['Gemini API', 'Generative Language API'];

export function resolveGcpConfig(conf) {
    const problems = [];
    const credentialsPath = conf.credentialsPath;
    if (!credentialsPath) problems.push('gcp.credentialsPath');
    if (!(Number(conf.monthlyLimit) > 0)) problems.push('gcp.monthlyLimit (positive number)');
    if (!conf.billingExport?.table) problems.push('gcp.billingExport.table (project.dataset.table)');

    if (problems.length) {
        throw new Error(`gemini/gcp: config incomplete — set ${problems.join(', ')} under agents.usage-monitor.gemini in config.json`);
    }
    if (typeof credentialsPath !== 'string' || !/^[A-Za-z]:\\|^\\\\/.test(credentialsPath)) {
        throw new Error(`gemini/gcp: credentialsPath must be an absolute Windows path, got "${credentialsPath}"`);
    }
    const table = conf.billingExport.table;
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(table)) {
        throw new Error(`gemini/gcp: billingExport.table must be "project.dataset.table", got "${table}"`);
    }
    return {
        credentialsPath,
        monthlyLimit: Number(conf.monthlyLimit),
        currency: conf.currency || 'EUR',
        rateLimits: conf.rateLimits !== false,
        billingExport: {
            table,
            serviceDescriptions: Array.isArray(conf.billingExport.serviceDescriptions) && conf.billingExport.serviceDescriptions.length
                ? conf.billingExport.serviceDescriptions
                : conf.billingExport.serviceDescription
                    ? [conf.billingExport.serviceDescription]
                    : DEFAULT_SERVICE_DESCRIPTIONS,
            spendProjectId: conf.billingExport.spendProjectId || conf.projectId || null,
            queryProjectId: conf.billingExport.queryProjectId || conf.billingExport.spendProjectId || conf.projectId || null,
            basis: conf.billingExport.basis === 'net' ? 'net' : 'gross'
        },
        projectId: conf.projectId || null
    };
}

// ── spend ───────────────────────────────────────────────────────────────
// Cost is a line-item quantity in the billing export; there is no rollup
// endpoint. Credits live in a repeated field, so the net figure needs the
// correlated subquery — and a row with no credits yields NULL, not 0.
//
// The two literals come from config, so they are inlined rather than bound;
// a quote or backslash in either is a config error, not input to escape.
function literal(value, label) {
    if (/['\\\n]/.test(value)) throw new Error(`gemini/gcp: ${label} contains a quote or backslash — "${value}"`);
    return `'${value}'`;
}

function spendSql(cfg, projectFilter) {
    const names = cfg.billingExport.serviceDescriptions
        .map(name => literal(name, 'billingExport.serviceDescriptions[]'))
        .join(', ');
    const where = [
        'usage_start_time >= TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), MONTH)',
        `service.description IN (${names})`
    ];
    if (projectFilter) where.push(`project.id = ${literal(projectFilter, 'billingExport.spendProjectId')}`);
    return `
SELECT
  currency,
  SUM(cost) AS gross,
  SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS credits
FROM \`${cfg.billingExport.table}\`
WHERE ${where.join('\n  AND ')}
GROUP BY currency`.trim();
}

function servicesSql(cfg) {
    return `
SELECT FORMAT_TIMESTAMP('%Y-%m', usage_start_time) AS month, COUNT(*) AS n
FROM \`${cfg.billingExport.table}\`
GROUP BY month
ORDER BY month DESC
LIMIT 6`.trim();
}

function coverageSql(cfg) {
    return `
SELECT
  FORMAT_TIMESTAMP('%Y-%m-%d', MIN(usage_start_time)) AS oldest,
  FORMAT_TIMESTAMP('%Y-%m-%d', MAX(usage_start_time)) AS newest,
  COUNT(*) AS n
FROM \`${cfg.billingExport.table}\``.trim();
}

// The row→window conversion is pure: the export is the only place a currency
// or a credit sign can be wrong, and that is worth testing without a network.
export function spendWindow(row, cfg) {
    const currency = row.currency;
    if (currency !== cfg.currency) {
        throw new Error(`gemini/gcp: billing export reports ${currency} but monthlyLimit is declared in ${cfg.currency} — set gcp.currency to "${currency}"`);
    }
    const gross = Number(row.gross);
    const credits = Number(row.credits);
    if (!Number.isFinite(gross) || !Number.isFinite(credits)) {
        throw new Error(`gemini/gcp: unparseable spend row — gross "${row.gross}", credits "${row.credits}"`);
    }
    const used = cfg.billingExport.basis === 'net' ? gross + credits : gross;

    return {
        kind: 'monthly',
        used: Math.round(used * 100) / 100,
        limit: cfg.monthlyLimit,
        unit: currency,
        usedPct: Math.round((used / cfg.monthlyLimit) * 100),
        primary: true,
        note: `${cfg.billingExport.basis} Gemini API spend this month (gross ${gross.toFixed(2)}, credits ${credits.toFixed(2)})`
    };
}

async function monthlySpend(cfg, sa, projectId) {
    const token = await accessToken(sa, SCOPES.bigquery);
    const queryProjectId = cfg.billingExport.queryProjectId || projectId;
    const projectFilter = cfg.billingExport.spendProjectId || projectId;

    let rows;
    try {
        rows = await bigQuery({ token, projectId: queryProjectId, sql: spendSql(cfg, projectFilter) });
    } catch (err) {
        // The table does not exist until Google's first daily export run, which
        // can be up to a day after the export is enabled. That is a wait, not a
        // misconfiguration — say which it is.
        if (/Not found: Table/i.test(err.message)) {
            throw new Error(`gemini/gcp: billing export table ${cfg.billingExport.table} does not exist yet — Google writes it on its first daily export run (usually within 24h of enabling the export)`);
        }
        throw err;
    }

    if (!rows.length) {
        // An empty result has three different causes and the fix differs, so
        // report the export's actual coverage instead of "no usage": a table
        // that stops before this month, a service label that moved, or a newly
        // enabled export that has not written yet.
        const [months, coverage] = await Promise.all([
            bigQuery({ token, projectId: queryProjectId, sql: servicesSql(cfg) }),
            bigQuery({ token, projectId: queryProjectId, sql: coverageSql(cfg) })
        ]);
        const span = coverage[0];
        const covered = span?.oldest ? `${span.oldest} … ${span.newest}` : 'no rows at all';
        const monthsSeen = months.map(m => `${m.month} (${m.n})`).join(', ') || 'none';
        throw new Error(`gemini/gcp: no rows for ${cfg.billingExport.serviceDescriptions.join(' / ')} on project ${projectFilter} this month — export covers ${covered}; months present: ${monthsSeen}. Either the export has not written this month yet (it writes daily) or the spend is billed to another billing account`);
    }
    if (rows.length > 1) {
        throw new Error(`gemini/gcp: spend query returned ${rows.length} currencies (${rows.map(r => r.currency).join(', ')}) — scope billingExport.spendProjectId to one project`);
    }

    return spendWindow(rows[0], cfg);
}

// ── rate limits ─────────────────────────────────────────────────────────
const QUOTA_FAMILIES = [
    { type: 'serviceruntime.googleapis.com/quota/rate/net_usage', mode: 'rate', aligner: 'ALIGN_SUM', period: '60s' },
    { type: 'serviceruntime.googleapis.com/quota/allocation/usage', mode: 'allocation', aligner: 'ALIGN_MAX', period: '60s' },
    { type: 'serviceruntime.googleapis.com/quota/limit', mode: 'limit', aligner: 'ALIGN_MAX', period: '3600s' }
];

const pointValue = (point) => Number(point.value?.int64Value ?? point.value?.doubleValue ?? 0);

function unitOf(quota) {
    if (/token/i.test(quota)) return 'tokens';
    if (/request|call/i.test(quota)) return 'requests';
    return 'units';
}

async function rateWindows(sa, projectId, notes) {
    const token = await accessToken(sa, SCOPES.monitoring);
    const now = Date.now();
    const startMs = now - 24 * 3600 * 1000;

    const byQuota = new Map(); // quota_metric -> { total, peak, allocation, limit }
    for (const family of QUOTA_FAMILIES) {
        const filter = `metric.type="${family.type}" AND resource.type="consumer_quota" AND resource.labels.service="${GEMINI_SERVICE}"`;
        let series;
        try {
            series = await listTimeSeries({ token, projectId, filter, startMs, endMs: now, aligner: family.aligner, alignmentPeriod: family.period });
        } catch (err) {
            notes.push(`${family.mode}: ${err.message}`);
            continue;
        }
        if (!series.length) {
            notes.push(`${family.mode}: no ${GEMINI_SERVICE} series in ${projectId} for ${family.type}`);
            continue;
        }
        for (const s of series) {
            const quota = s.metric?.labels?.quota_metric;
            if (!quota) continue;
            const entry = byQuota.get(quota) || { quota, total: 0, peak: 0, allocation: 0, limit: null };
            const values = (s.points || []).map(pointValue);
            if (family.mode === 'rate') {
                entry.total += values.reduce((a, b) => a + b, 0);
                entry.peak = Math.max(entry.peak, ...values, 0);
            } else if (family.mode === 'allocation') {
                entry.allocation = Math.max(entry.allocation, ...values, 0);
            } else {
                entry.limit = Math.max(...values, entry.limit ?? 0);
            }
            byQuota.set(quota, entry);
        }
    }

    const entries = [...byQuota.values()];
    const rate = entries.filter(e => e.peak > 0);
    const allocation = entries.filter(e => e.allocation > 0);
    if (!rate.length && !allocation.length) {
        notes.push(`rate-limits: quota series exist but carry no usage in the last 24h (${entries.length} quota metric(s))`);
        return null;
    }

    const models = [
        ...rate.map(e => ({
            kind: 'tpm-day', model: e.quota.replace(`${GEMINI_SERVICE}/`, ''), status: 'rate',
            used: Math.round(e.total), limit: e.limit ?? null, unit: unitOf(e.quota),
            peakPerMinute: Math.round(e.peak),
            usedPct: e.limit ? Math.round((e.peak / e.limit) * 100) : null
        })),
        ...allocation.map(e => ({
            kind: 'tpm-day', model: e.quota.replace(`${GEMINI_SERVICE}/`, ''), status: 'day',
            used: Math.round(e.allocation), limit: e.limit ?? null, unit: unitOf(e.quota),
            usedPct: e.limit ? Math.round((e.allocation / e.limit) * 100) : null
        }))
    ];
    const top = models.reduce((a, b) => ((b.usedPct ?? -1) > (a.usedPct ?? -1) ? b : a));

    return {
        kind: 'tpm-day',
        model: top.model,
        status: top.status,
        used: top.used,
        limit: top.limit,
        unit: top.unit,
        usedPct: top.usedPct,
        peakPerMinute: top.peakPerMinute ?? null,
        primary: true,
        note: `Cloud Monitoring quota series — peak-per-minute for rate quotas, high-water for daily quotas (not per model)`,
        models
    };
}

// ── entry point ─────────────────────────────────────────────────────────

export async function extractGeminiGcp(conf) {
    const cfg = resolveGcpConfig(conf || {});
    const sa = loadServiceAccount(cfg.credentialsPath);
    const projectId = cfg.projectId || sa.project_id;
    const notes = [];

    const windows = [await monthlySpend(cfg, sa, projectId)];

    if (cfg.rateLimits) {
        try {
            const rate = await rateWindows(sa, projectId, notes);
            if (rate) windows.push(rate);
        } catch (err) {
            // Monitoring is IAM-separate from BigQuery: a key with billing
            // access only is a legitimate setup, so a failure here degrades the
            // advisory window and says why instead of costing the spend figure.
            notes.push(`rate-limits unavailable: ${err.message}`);
        }
    }
    for (const note of notes) logger.warn(`[UsageMonitor] gemini: ${note}`, null, 'Usage');

    return notes.length ? { windows, notes } : { windows };
}
