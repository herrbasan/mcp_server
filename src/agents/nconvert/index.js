// nConvert tool surface — thin HTTP proxy to the standalone nConvert service.
//
// Conversion and artefact storage live in D:\DEV\nConvert. The first
// filesystem-only slice exposes mechanical conversion and capabilities here;
// legacy queue/deep/summary/verify/UI calls refuse explicitly. No NAPI fallback
// and no nDB or nDeck process appear in the path.

import path from 'node:path';
import { getLogger } from '../../utils/logger.js';

const logger = getLogger();

const DEFAULT_SERVICE = 'http://127.0.0.1:3520';
const INGEST_TIMEOUT_MS = 10 * 60 * 1000;
const CALL_TIMEOUT_MS = 60 * 1000;

const INGEST_KEYS = ['path', 'depth', 'assets', 'keepOriginal', 'ocr', 'name', 'force'];

let serviceUrl = DEFAULT_SERVICE;
let storageRoot = '';

export async function init(context) {
    const configured = context.config.agents?.nconvert?.serviceUrl;
    serviceUrl = String(configured || DEFAULT_SERVICE).replace(/\/+$/, '');
    storageRoot = context.config.agents?.storage?.root || '';

    let reachable = true;
    let converter = null;
    try {
        const health = await serviceCall('GET', '/health');
        converter = health.converter;
        logger.info(`nconvert: proxying to standalone ${serviceUrl} (${converter}, ${health.items} item(s))`, null, 'nconvert');
    } catch (error) {
        reachable = false;
        logger.warn(`nconvert: service not reachable at ${serviceUrl} — ${error.message}`, null, 'nconvert');
    }
    return { status: reachable ? 'proxying' : 'unreachable', service: serviceUrl, converter };
}

export function serviceBaseUrl() {
    return serviceUrl;
}

export async function shutdown() {}

// ─── transport ───────────────────────────────────────────────────────────

export async function serviceCall(method, route, body, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
    const url = `${serviceUrl}${route}`;
    let response;
    try {
        response = await fetch(url, {
            method,
            headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs)
        });
    } catch (error) {
        throw new Error(
            `nconvert: standalone service unreachable at ${serviceUrl} (${method} ${route}) — ${error.message}. ` +
            'Build and start it from D:\\DEV\\nConvert, or use its nPM service entry.'
        );
    }
    const text = await response.text();
    let payload;
    try {
        payload = text ? JSON.parse(text) : {};
    } catch {
        throw new Error(`nconvert: ${method} ${route} returned non-JSON (${response.status}): ${text.slice(0, 400)}`);
    }
    if (!response.ok) {
        const kind = payload?.kind ? `${payload.kind}: ` : '';
        throw new Error(`nconvert: ${method} ${route} → ${response.status} ${kind}${payload?.error ?? text}`.trim());
    }
    return payload;
}

// ─── MCP tool handlers ───────────────────────────────────────────────────

function tool(text, extra = {}) {
    return { content: [{ type: 'text', text }], isError: false, ...extra };
}

function conversionText(payload) {
    const { manifest, result, reused } = payload;
    const heading = reused
        ? `Already ingested — reusing ${manifest.id}; no conversion work was needed.`
        : `Converted ${manifest.source} → ${manifest.id}`;
    return [
        heading,
        `${manifest.format} · ${manifest.depth} · ${manifest.layers.sections.count} section(s) · ${manifest.stats.words} word(s) · ${manifest.warnings.length} warning(s)`,
        `Item: ${result.path}`,
        reused ? 'Pass force:true to create a fresh conversion.' : `SHA-256: ${manifest.sha256}`
    ].join('\n');
}

function unavailable(tool, reason) {
    throw new Error(`${tool}: ${reason} in the standalone filesystem-only service slice`);
}

function ingestArgs(args) {
    if (typeof args?.path !== 'string' || !args.path.trim()) {
        throw new Error('nconvert.convert: "path" is required');
    }
    const body = {};
    const unknown = [];
    for (const [key, value] of Object.entries(args)) {
        if (INGEST_KEYS.includes(key)) body[key] = value;
        else if (value !== undefined) unknown.push(key);
    }
    if (unknown.length) {
        throw new Error(
            `nconvert: standalone service does not accept ${unknown.join(', ')}. ` +
            'Accepted: ' + INGEST_KEYS.join(', ')
        );
    }
    const requested = args.path.trim();
    body.path = path.isAbsolute(requested) || !storageRoot
        ? requested
        : path.resolve(storageRoot, requested);
    return body;
}

async function convertImpl(args) {
    const payload = await serviceCall('POST', '/v1/convert', ingestArgs(args), { timeoutMs: INGEST_TIMEOUT_MS });
    return tool(conversionText(payload), {
        result: payload.result,
        manifest: payload.manifest,
        reused: payload.reused
    });
}

export async function nconvert_convert(args) {
    return convertImpl(args);
}

export async function nconvert_enqueue(args) {
    return convertImpl(args);
}

export async function nconvert_jobs() {
    unavailable('nconvert.jobs', 'job history is not persisted');
}

export async function nconvert_job() {
    unavailable('nconvert.job', 'job history is not persisted');
}

export async function nconvert_cancel() {
    unavailable('nconvert.cancel', 'mechanical conversion runs inline without a cancellable queue');
}

export async function nconvert_items() {
    unavailable('nconvert.items', 'the item-list route is not exposed yet; use the convert result item id');
}

export async function nconvert_fetch() {
    unavailable('nconvert.fetch', 'layer reading is not exposed yet; read the returned artefact paths directly');
}

export async function nconvert_capabilities() {
    const capabilities = await serviceCall('GET', '/v1/capabilities');
    return tool(JSON.stringify(capabilities, null, 2), { capabilities });
}

export async function nconvert_verify() {
    unavailable('nconvert.verify', 'independent audit is not wired');
}

export async function nconvert_summarize() {
    unavailable('nconvert.summarize', 'L0 summary generation is not wired');
}

// Shared programmatic submit path for callers that do not need the MCP envelope.
export async function submitIngest(args) {
    return serviceCall('POST', '/v1/convert', ingestArgs(args), { timeoutMs: INGEST_TIMEOUT_MS });
}
