// gcp.js — Google Cloud REST clients for the usage monitor, zero dependencies.
//
// Only what the monitor needs: a service-account access token (RS256 JWT
// assertion → OAuth2 token endpoint), Cloud Monitoring timeSeries, and a
// BigQuery query job. No googleapis SDK — the four calls are small enough to
// own, and the SDK drags a dependency tree in for them.
//
// Every failure throws with the API's own message. A token that minted but
// cannot read a resource is a different fact from a key that does not exist,
// and the caller must be able to tell them apart.

import crypto from 'crypto';
import fs from 'fs';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MONITORING = 'https://monitoring.googleapis.com/v3';
const BIGQUERY = 'https://bigquery.googleapis.com/bigquery/v2';

export const SCOPES = {
    monitoring: 'https://www.googleapis.com/auth/monitoring.read',
    bigquery: 'https://www.googleapis.com/auth/bigquery.readonly'
};

export function loadServiceAccount(credentialsPath) {
    if (!credentialsPath) throw new Error('gcp: no credentialsPath configured');
    if (!fs.existsSync(credentialsPath)) throw new Error(`gcp: service-account key not found at ${credentialsPath}`);
    let sa;
    try {
        sa = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
    } catch (err) {
        throw new Error(`gcp: ${credentialsPath} is not valid JSON — ${err.message}`);
    }
    if (sa.type !== 'service_account') {
        throw new Error(`gcp: ${credentialsPath} has type "${sa.type}", not "service_account" — download a service-account key, not OAuth client credentials`);
    }
    for (const key of ['client_email', 'private_key', 'project_id']) {
        if (!sa[key]) throw new Error(`gcp: ${credentialsPath} is missing ${key}`);
    }
    return sa;
}

const tokens = new Map(); // scope -> { value, expiresAt }

// A cached token is reused until 60s before expiry; a fresh process mints once
// and every call in the cycle shares it.
export async function accessToken(sa, scope) {
    const cached = tokens.get(scope);
    if (cached && cached.expiresAt - 60000 > Date.now()) return cached.value;

    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
        iss: sa.client_email, scope, aud: TOKEN_URL, iat: now, exp: now + 3600
    })).toString('base64url');
    const signingInput = `${header}.${claims}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), sa.private_key).toString('base64url');

    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${signingInput}.${signature}`
        })
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`gcp: token exchange for token_uri "${sa.token_uri || TOKEN_URL}" failed (HTTP ${res.status}) — ${text.slice(0, 300)}`);
    }
    const json = JSON.parse(text);
    if (!json.access_token) throw new Error(`gcp: token response carried no access_token — ${text.slice(0, 200)}`);
    tokens.set(scope, { value: json.access_token, expiresAt: Date.now() + (json.expires_in || 3600) * 1000 });
    return json.access_token;
}

async function getJson(url, token, label) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    const text = await res.text();
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status} — ${text.slice(0, 400)}`);
    return JSON.parse(text);
}

function rfc3339(ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }

// Cloud Monitoring caps a single page at 100k points. Ten pages is far beyond
// any quota-metric set this monitor reads, so crossing it means the filter is
// wrong — say so instead of silently returning a truncated view.
const MAX_PAGES = 10;

export async function listTimeSeries({ token, projectId, filter, startMs, endMs, aligner, alignmentPeriod, pageSize = 1000 }) {
    let pageToken;
    const series = [];
    for (let page = 0; page < MAX_PAGES; page++) {
        const params = new URLSearchParams({
            filter,
            'interval.startTime': rfc3339(startMs),
            'interval.endTime': rfc3339(endMs),
            pageSize: String(pageSize)
        });
        // Sent only together and only when asked for: an empty value is not the
        // API default, it is a malformed Duration the API rejects with 400.
        if (aligner && alignmentPeriod) {
            params.set('aggregation.perSeriesAligner', aligner);
            params.set('aggregation.alignmentPeriod', alignmentPeriod);
        }
        if (pageToken) params.set('pageToken', pageToken);
        const body = await getJson(`${MONITORING}/projects/${projectId}/timeSeries?${params}`, token,
            `gcp: monitoring timeSeries (${filter.slice(0, 80)}…)`);
        series.push(...(body.timeSeries || []));
        pageToken = body.nextPageToken;
        if (!pageToken) return series;
    }
    throw new Error(`gcp: monitoring returned more than ${MAX_PAGES} pages for filter ${filter} — narrow it`);
}

// BigQuery returns every value as a string (INT64/FLOAT64 included) with a
// parallel schema. Rows become objects so the query defines the shape.
function rowsToObjects(body) {
    const fields = body.schema?.fields;
    if (!fields) return [];
    return (body.rows || []).map(row => {
        const out = {};
        fields.forEach((f, i) => {
            const cell = row.f[i];
            out[f.name] = cell.v ?? null;
        });
        return out;
    });
}

export async function bigQuery({ token, projectId, sql, timeoutMs = 30000, deadlineMs = 90000 }) {
    const res = await fetch(`${BIGQUERY}/projects/${projectId}/queries`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: sql, useLegacySql: false, timeoutMs })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`gcp: bigquery query rejected (HTTP ${res.status}) — ${text.slice(0, 500)}`);
    let body = JSON.parse(text);
    if (body.errors?.length) {
        throw new Error(`gcp: bigquery query failed — ${body.errors.map(e => e.message).join('; ').slice(0, 400)}`);
    }

    const jobId = body.jobReference?.jobId;
    const location = body.jobReference?.location;
    const deadline = Date.now() + deadlineMs;
    while (!body.jobComplete) {
        if (Date.now() > deadline) throw new Error(`gcp: bigquery job ${jobId} did not complete within ${deadlineMs}ms`);
        await new Promise(r => setTimeout(r, 1000));
        const params = new URLSearchParams({ timeoutMs: String(timeoutMs) });
        if (location) params.set('location', location);
        if (body.pageToken) params.set('pageToken', body.pageToken);
        body = await getJson(`${BIGQUERY}/projects/${projectId}/queries/${jobId}?${params}`, token, `gcp: bigquery results ${jobId}`);
        if (body.errors?.length) {
            throw new Error(`gcp: bigquery job ${jobId} failed — ${body.errors.map(e => e.message).join('; ').slice(0, 400)}`);
        }
    }

    const rows = rowsToObjects(body);
    let pageToken = body.pageToken;
    while (pageToken) {
        const params = new URLSearchParams({ pageToken });
        if (location) params.set('location', location);
        body = await getJson(`${BIGQUERY}/projects/${projectId}/queries/${jobId}?${params}`, token, `gcp: bigquery page ${jobId}`);
        rows.push(...rowsToObjects(body));
        pageToken = body.pageToken;
    }
    return rows;
}
