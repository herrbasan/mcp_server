// usage-monitor — LLM subscription usage collector.
//
// Consolidates per-provider usage/limits into ONE normalized JSON on a timer:
//   { updatedAt, providers: { <name>: { windows: [...] } }, stale: [...] }
// Window kinds: "5h" | "weekly" | "tpm-day" | "monthly" | "pool".
//
// Extraction routes (see documentation/tools/usage-monitor.md):
//   z.ai      direct API with gateway-config key (quota endpoint)
//   gemini    two routes, selected by agents.usage-monitor.gemini.source:
//             "gcp"    — BigQuery billing export (spend) + Cloud Monitoring
//                        quota series (rate limits). No browser, no session to
//                        expire. Service-account key, see gemini-gcp.js.
//             "scrape" — DOM scrape of the AI Studio rate-limit table + spend
//                        page. Needs an account that has an AI Studio project;
//                        the Google session expires every few days.
//   kimi      direct REST with gateway key (coding/v1/usages); "browser"
//             source keeps the console RPC for the monthly credit ratio
//   minimax   direct REST with gateway key (token_plan/remains); "browser"
//             source uses the console cookies for the M Plan credit balance
//   openai    org admin key → /v1/organization/costs (daily buckets);
//             "browser" source scrapes the "$X / $Y" span
//   anthropic org admin key → /v1/organizations/cost_report (daily buckets);
//             "browser" source reads the console JSON (current_spend /
//             spend_limits / prepaid credits)
//   deepseek  direct API with gateway-config key
//   openrouter direct API with gateway-config key
//
// Browser work runs on the monitor's OWN Chrome profile (data/chrome-profile-usage,
// port 9223) — never the browser agent's shared one. It attaches to a running
// Chrome on that port, else launches headless, so the logins Dave established in
// a visible session persist. Profiles live in ./profiles.js.

import puppeteer from 'puppeteer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getLogger } from '../../utils/logger.js';
import { PROFILES } from './profiles.js';
import { extractGeminiGcp } from './gemini-gcp.js';

const logger = getLogger();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

const OUT_PATH = path.join(PROJECT_ROOT, 'data', 'usage-limits.json');

const DEFAULT_INTERVAL_MIN = 10;
const GATEWAY_CONFIG = 'D:\\DEV\\LLM Gateway\\config.json';

let scheduler = null;
let running = false;
let lastRun = null;
let lastDurationMs = null;
let nextRunAt = null;
const providerHealth = new Map(); // name -> { lastOk, lastError, okCount, errCount }

// ── browsers, one per profile ───────────────────────────────────────────
// The monitor owns the `usage` profile outright: every provider session and the
// AI Studio account live there. The browser agent's `shared` profile is never
// opened from here — sharing one cookie jar is what let a scrape and an
// interactive session log each other out (2026-11-02: the shared profile's
// Google account had no AI Studio project, so Gemini could only recover by
// replacing the session the other tools depended on).
const browsers = new Map(); // profile key -> { browser, launchedByUs }

async function getBrowser(key) {
    const live = browsers.get(key);
    if (live) return live.browser;
    const profile = PROFILES[key];
    if (!profile) throw new Error(`usage-monitor: unknown browser profile "${key}"`);
    let candidate;
    let launchedByUs = false;
    try {
        // browserURL, NOT browserWSEndpoint: a bare `ws://localhost:PORT` is
        // not a CDP endpoint (answers 404), so that branch never succeeded —
        // every cycle fell through to launch and died on the profile lock
        // whenever a Chrome already held the profile (same bug the browser
        // agent fixed; see its initBrowser comment).
        candidate = await puppeteer.connect({ browserURL: `http://localhost:${profile.port}`, timeout: 3000 });
        logger.info(`[UsageMonitor] attached to the running ${key} Chrome on ${profile.port}`, null, 'Usage');
    } catch {
        // HEADLESS. All extraction routes verified working headless 2026-09-27;
        // openai's Cloudflare passes once the UA override in runCycle strips the
        // 'Headless' marker. The old headed off-screen launch was dropped because
        // Chrome clamps restored window bounds back on-screen before the CDP move
        // lands — a visible window flash every cycle.
        candidate = await puppeteer.launch({
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-blink-features=AutomationControlled',
                // Pin the Chrome profile directory: without it Chrome may open
                // whichever profile was used last, which is how a window and a
                // headless cycle can end up looking at different cookie jars
                // (2026-11-02: Profile 1 appeared beside Default).
                `--profile-directory=${profile.chromeProfile}`,
                `--remote-debugging-port=${profile.port}`,
                `--user-data-dir=${profile.dir}`
            ]
        });
        launchedByUs = true;
    }
    const entry = { browser: candidate, launchedByUs };
    browsers.set(key, entry);
    candidate.on('disconnected', () => { if (browsers.get(key) === entry) browsers.delete(key); });
    if (!launchedByUs) return candidate;
    // A profile accumulates tabs, and a browser we launched owns all of them —
    // nothing else can be using it (the profile lock guarantees that). The
    // browser agent sweeps only its own visible launches, so a pile restored
    // from the profile's session state rode along on every headless cycle: 62
    // tabs, 53 of them about:blank, on 2026-10-14. Only sweep what we launched;
    // an attached browser may be Dave's, or may be running a live scraper page.
    const pages = await candidate.pages();
    const keeper = pages.find(p => p.url() === 'about:blank') || pages[0];
    let closed = 0;
    for (const page of pages) {
        if (page === keeper) continue;
        try { await page.close(); closed++; } catch { /* already gone */ }
    }
    if (closed) logger.info(`[UsageMonitor] swept ${closed} leftover tab(s) restored on the ${key} profile`, null, 'Usage');
    logger.info(`[UsageMonitor] launched headless Chrome on the ${key} profile`, null, 'Usage');
    return candidate;
}

// A close/disconnect that never resolves would keep runCycle's `running` guard
// set forever — the scheduler would then skip every later cycle, silently, with
// nothing in the log after the failure (measured 2026-11-02: cycles stopped at
// 11:12 and the state file aged for an hour).
function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms); })
    ]).finally(() => clearTimeout(timer));
}

async function releaseBrowsers() {
    for (const key of [...browsers.keys()]) {
        const entry = browsers.get(key);
        browsers.delete(key);
        try {
            // Only a browser WE launched may be closed. An attached one (e.g.
            // Dave's visible session, or the browser agent's shared instance)
            // must keep running — disconnect leaves it untouched.
            if (entry.launchedByUs) await withTimeout(entry.browser.close(), 20000, 'browser.close');
            else await withTimeout(entry.browser.disconnect(), 5000, 'browser.disconnect');
        } catch (err) {
            logger.warn(`[UsageMonitor] ${key}: browser release failed — ${err.message}`, null, 'Usage');
        }
    }
}

// page.evaluate treats a string as an expression; our extractors are async
// function bodies, so we wrap them in `(async () => { ... })()` strings.
async function evalOn(page, script) {
    return await page.evaluate(`(async () => { ${script} })()`);
}

// On failure, capture URL + body text + screenshot so the broken selector or
// login state is visible instead of guessable.
async function debugCapture(page, name, err) {
    try {
        const dir = path.join(PROJECT_ROOT, 'data', 'usage-monitor-debug');
        fs.mkdirSync(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        let url = 'unknown', text = '';
        try { url = page.url(); text = (await page.evaluate(() => (document.body?.innerText || '').slice(0, 3000))) || ''; } catch { /* page gone */ }
        fs.writeFileSync(path.join(dir, `${name}-${stamp}.txt`), `url: ${url}\nerror: ${err.message}\n\n${text}`, 'utf8');
        await page.screenshot({ path: path.join(dir, `${name}-${stamp}.png`) }).catch(() => {});
        // One capture per failed provider per cycle, and nothing ever pruned
        // them: 1694 files / 21.5 MB had accumulated by 2026-10-14. Keep the
        // newest 30 (5 h of 10-min cycles) — the stamp sorts chronologically.
        const mine = fs.readdirSync(dir).filter(f => f.startsWith(`${name}-`)).sort().reverse();
        for (const old of mine.slice(30)) fs.unlinkSync(path.join(dir, old));
    } catch { /* never mask the real error */ }
}

// ── per-provider extractors ─────────────────────────────────────────────
// Each returns { windows: [...] }. Windows: { kind, usedPct?, used?, limit?, unit?, resetAt?, extra? }
// Every extractor throws on missing data — never fabricates values.

// z.ai omits nextResetTime on unused windows (proto3 JSON drops zero
// values — verified 2026-09-27: a 0% window ships no reset time in API
// and DOM). The window itself is still valid; carry the absence as a note.
const zaiReset = (l) => l.nextResetTime
    ? { resetAt: new Date(l.nextResetTime).toISOString() }
    : { note: 'no reset time — window unused' };

const K_M = { K: 1e3, M: 1e6, B: 1e9 };
function parseNum(s) {
    const m = String(s).trim().match(/^([\d,.]+)\s*([KMB])?$/i);
    if (!m) throw new Error(`parseNum: cannot parse "${s}"`);
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isNaN(n)) throw new Error(`parseNum: NaN from "${s}"`);
    return m[2] ? n * K_M[m[2].toUpperCase()] : n;
}

// ── gemini session ──────────────────────────────────────────────────────
// AI Studio answers every /u/N with the account Google holds as the signed-in
// default, so the index selects nothing while a single account is signed in
// (measured 2026-10-14: /u/0 … /u/3 all resolved to /u/0 and the same email).
// Which account owns the Gemini project is a fact about accounts, not URLs —
// so select by reading the account the page actually shows, and only walk the
// indices when the first one is not the account we want.
const GEMINI_INDEXES = [0, 1, 2, 3];
let geminiAccount = null;     // agents.usage-monitor.geminiAccount
let geminiSource = 'scrape';  // agents.usage-monitor.gemini.source: "gcp" | "scrape"
let geminiConf = {};          // agents.usage-monitor.gemini, per source
let minimaxSource = 'api';    // agents.usage-monitor.minimax.source: "api" | "browser"
let kimiSource = 'api';       // agents.usage-monitor.kimi.source: "api" | "browser"
let openaiSource = 'api';     // agents.usage-monitor.openai.source: "api" | "browser"
let anthropicSource = 'api';  // agents.usage-monitor.anthropic.source: "api" | "browser"
let openaiConf = {};
let anthropicConf = {};
let signInAttempted = false;  // one credential sign-in per process, never a retry loop

function geminiPassword() { return process.env.USAGE_MONITOR_GEMINI_PASSWORD || null; }

// Serialized into the page by Puppeteer, so this must stay self-contained.
// AI Studio's account switcher is hidden from innerText (2026-12-01), while its
// aria-label/textContent still identify the signed-in account.
export function readGeminiAccount() {
    const switcher = document.querySelector('.account-switcher-button, button[aria-label^="Google Account:"]');
    const sources = [switcher?.getAttribute('aria-label'), switcher?.textContent, document.body?.innerText];
    for (const source of sources) {
        const match = String(source || '').match(/[\w.+-]+@[\w.-]+\.\w+/);
        if (match) return match[0];
    }
    return null;
}

export function parseGeminiTpmCell(text) {
    const m = String(text).match(/^([\d.,]+\s*[KMB]?)\s*\/\s*([\d.,]+\s*[KMB]?|Unlimited)$/i);
    if (!m) throw new Error(`gemini: TPM cell unparseable: "${text}"`);
    const used = parseNum(m[1]);
    if (/^unlimited$/i.test(m[2].trim())) return { used, limit: null, usedPct: 0, unlimited: true };
    const limit = parseNum(m[2]);
    return { used, limit, usedPct: Math.round((used / limit) * 100) };
}

async function geminiProbe(page, index) {
    await page.goto(`https://aistudio.google.com/u/${index}/rate-limit`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (page.url().includes('accounts.google.com')) {
        // Not just "signed out": Google's account chooser names every account
        // this device remembers and whether it is live (measured 2026-10-14 —
        // david@raum.com listed, "Signed out"). That distinction is the whole
        // diagnosis, so carry it.
        const chooser = await page.evaluate(() => ({
            chooser: /Choose an account/i.test(document.body.innerText),
            accounts: [...new Set((document.body.innerText.match(/[\w.+-]+@[\w.-]+\.\w+/g) || []))],
        })).catch(() => ({ chooser: false, accounts: [] }));
        return { index, state: chooser.chooser ? 'chooser' : 'signin', accounts: chooser.accounts };
    }
    // The shell is server-rendered but the account and the table are not: read
    // them only once the app has painted, or "no account found" and "table
    // missing" are just statements about page load timing.
    await page.waitForFunction(() => /Time Range|No Cloud Projects Available/.test(document.body.innerText), { timeout: 20000 }).catch(() => {});
    await page.waitForFunction(() => document.querySelector('.account-switcher-button, button[aria-label^="Google Account:"]')
        || document.querySelector('table tbody tr') || /No Cloud Projects Available/.test(document.body.innerText), { timeout: 20000 }).catch(() => {});
    const page1 = await page.evaluate(() => ({
        hasTable: !!document.querySelector('table'),
        noProject: /No Cloud Projects Available/i.test(document.body.innerText),
    }));
    page1.account = await page.evaluate(readGeminiAccount);
    return { index, state: 'ok', ...page1 };
}

async function findGeminiAccount(page, seen) {
    const remembered = new Set();
    for (const index of GEMINI_INDEXES) {
        let probe;
        try {
            probe = await geminiProbe(page, index);
        } catch (err) {
            // One index can be broken while another works (measured 2026-11-02:
            // /u/1 answered ERR_TOO_MANY_REDIRECTS while /u/0 rendered as
            // herrbasan@googlemail.com). That is a fact about the index, not
            // about the account — letting it throw aborted the whole gemini
            // extraction and hid /u/0's state for four days.
            seen.push(`/u/${index}: navigation failed (${String(err.message).replace(/^net::/, '').slice(0, 90)})`);
            continue;
        }
        seen.push(probe.state === 'ok' ? `/u/${index}: ${probe.account || 'no account'}`
            : probe.state === 'chooser' ? `/u/${index}: account chooser (${(probe.accounts || []).join(', ') || 'no accounts'})`
            : `/u/${index}: signed out`);
        if (probe.state === 'chooser') (probe.accounts || []).forEach(a => remembered.add(a));
        if (probe.state !== 'ok') continue;
        if (!geminiAccount || probe.account === geminiAccount) return { probe, remembered };
    }
    return { probe: null, remembered };
}

// is-same-host test, never a substring of the whole URL: Google's sign-in pages
// carry continue=https://aistudio.google.com/… so /aistudio\.google\.com/.test(url)
// answers true for a password prompt sitting on accounts.google.com.
function onAistudio(url) {
    try { return new URL(url).hostname === 'aistudio.google.com'; } catch { return false; }
}

// Driven only when the configured account is absent AND a password is
// configured. Google decides whether it will accept an automated sign-in at
// all: a 2FA/device challenge, a captcha, or "this browser may not be secure"
// all end here as a loud, named failure rather than a retry — the visible
// path (scripts/gemini-login.mjs) is the one that always works.
//
// Entry point matters: the plain sign-in URL redirects straight to
// myaccount.google.com when another account holds the session (measured
// 2026-10-14), so nothing can be typed. AddSession shows the account chooser
// instead, which already lists david@raum.com — remembered, "Signed out" —
// and one click leads to the password step. That is the human flow, and the
// only one Google offers.
async function signInGoogle(page, email, password) {
    signInAttempted = true;
    logger.warn(`[UsageMonitor] gemini: ${email} is not signed in — attempting credential sign-in`, null, 'Usage');
    await page.goto('https://accounts.google.com/AddSession?hl=en&continue=' + encodeURIComponent('https://aistudio.google.com/u/0/rate-limit'), { waitUntil: 'domcontentloaded', timeout: 60000 });

    let emailField = await page.waitForSelector('input[type="email"]', { timeout: 8000 }).catch(() => null);
    if (!emailField) {
        const picked = await page.evaluate((wanted) => {
            const hits = [...document.querySelectorAll('div, li, button')].filter(e => (e.textContent || '').includes(wanted));
            // innermost node that carries the address, so the click lands on the row
            const hit = hits[hits.length - 1];
            if (!hit) return false;
            (hit.closest('[data-authuser]') || hit).click();
            return true;
        }, email).catch(() => false);
        if (!picked) {
            const shown = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 160)).catch(() => '');
            throw new Error(`gemini: Google offered no account matching ${email} (${page.url().slice(0, 90)}) — page reads: ${shown}`);
        }
        emailField = await page.waitForSelector('input[type="email"]', { timeout: 15000 }).catch(() => null);
        if (!emailField) {
            // The remembered session was still valid — no password needed.
            if (onAistudio(page.url())) return;
        }
        if (!emailField) throw new Error(`gemini: picking ${email} in the account chooser led somewhere unexpected (${page.url().slice(0, 100)}) — sign in visibly with scripts/gemini-login.mjs`);
    }
    if (emailField) {
        await emailField.type(email, { delay: 25 });
        await page.click('#identifierNext');
    }

    const passField = await page.waitForSelector('input[type="password"]', { timeout: 20000 }).catch(() => null);
    if (!passField) {
        if (onAistudio(page.url())) return;
        throw new Error(`gemini: no password step for ${email} — Google is asking for something else (2-Step Verification / "verify it is you"); sign in visibly with scripts/gemini-login.mjs`);
    }
    await passField.type(password, { delay: 25 });
    await page.click('#passwordNext');
    await page.waitForFunction(() => !/accounts\.google\.com\/v3\/signin/.test(location.href), { timeout: 30000 }).catch(() => {});
    const body = await page.evaluate(() => document.body.innerText.slice(0, 400)).catch(() => '');
    if (/Wrong password|find your Google Account|browser or app may not be secure/i.test(body)) {
        throw new Error('gemini: Google refused the credentials — "USAGE_MONITOR_GEMINI_PASSWORD" wrong, or automation refused (' + body.replace(/\s+/g, ' ').slice(0, 120) + ')');
    }
    logger.info(`[UsageMonitor] gemini: sign-in submitted for ${email}`, null, 'Usage');
}

async function geminiSession(page) {
    const seen = [];
    const { probe: found, remembered } = await findGeminiAccount(page, seen);
    if (found) return found;
    if (geminiAccount && geminiPassword() && !signInAttempted) {
        await signInGoogle(page, geminiAccount, geminiPassword());
        const after = await findGeminiAccount(page, []);
        if (after.probe) return after.probe;
    }
    const knowsAccount = geminiAccount && remembered.has(geminiAccount);
    const remedy = !geminiAccount
        ? 'set agents.usage-monitor.geminiAccount in config.json'
        : knowsAccount
            ? `Google remembers ${geminiAccount} on this device but it is signed out — one interactive sign-in (scripts/gemini-login.mjs) restores it, or set USAGE_MONITOR_GEMINI_PASSWORD in .env for the automated path`
            : signInAttempted
                ? 'the credential sign-in already ran this process — the visible path is scripts/gemini-login.mjs'
                : 'sign in once via scripts/gemini-login.mjs, or set USAGE_MONITOR_GEMINI_PASSWORD in .env for the automated path';
    throw new Error(`gemini: ${geminiAccount || 'the configured account'} is not signed in in the gemini profile (${seen.join('; ')}) — ${remedy}`);
}

async function extractGeminiScrape(page) {
    // 1) rate-limit table with range forced to "1 Day"
    const target = await geminiSession(page);
    const base = `https://aistudio.google.com/u/${target.index}`;
    // A bare "Waiting for selector `table` failed" says nothing about why; the
    // page does. The table renders per *project*, and an account with no
    // imported AI Studio project renders an empty state instead — 43 cycles ran
    // blind against that on 2026-10-13/14.
    const tableReady = target.hasTable || await page.waitForSelector('table', { timeout: 25000 }).then(() => true).catch(() => false);
    if (!tableReady) {
        const state = await page.evaluate(() => ({
            noProject: /No Cloud Projects Available/i.test(document.body.innerText),
        }));
        state.account = await page.evaluate(readGeminiAccount) || 'unknown account';
        throw new Error(state.noProject
            ? `gemini: no AI Studio project for ${state.account} — the page shows "No Cloud Projects Available", so no rate-limit table can render. Import a project into that account, or point geminiAccount at the one that owns the Gemini API project (config.json), then re-run.`
            : `gemini: rate-limit table never rendered (url ${page.url().slice(0, 110)}, account ${state.account})`);
    }
    // force the time range (default 28 Days shows 28-day peaks — misleading)
    const switched = await evalOn(page, `
        const sel = [...document.querySelectorAll('mat-select')].find(s => /Last Hour|1 Day|7 Days|28 Days/i.test(s.textContent || ''));
        if (!sel) return 'no-select';
        sel.click();
        await new Promise(r => setTimeout(r, 900));
        const opt = [...document.querySelectorAll('mat-option')].find(o => (o.textContent || '').trim() === '1 Day');
        if (!opt) return 'no-option';
        opt.click();
        return 'ok';
    `).catch(() => 'error');
    if (switched !== 'ok') throw new Error('gemini: could not set 1 Day range (' + switched + ')');
    await new Promise(r => setTimeout(r, 2500));
    const tpmRows = await evalOn(page, `
        const t = document.querySelector('table');
        if (!t) throw new Error('gemini: no rate table');
        // Header-driven columns — the dashboard reordered its table once
        // (2026-10-14: Model, Category, RPM, TPM, RPD after the project
        // column appeared). Hardcoded indices would silently read the
        // wrong column on the next reorder.
        const heads = [...t.querySelectorAll('thead th')].map(th => (th.textContent || '').trim().toLowerCase());
        const col = (name) => heads.findIndex(h => h.startsWith(name));
        const cModel = col('model'), cRpm = col('rpm'), cTpm = col('tpm'), cRpd = col('rpd');
        if (cModel < 0 || cTpm < 0) throw new Error('gemini: unexpected table columns: ' + heads.join('|'));
        const rows = [...t.querySelectorAll('tbody tr')].map(tr => [...tr.querySelectorAll('td')].map(td => (td.textContent || '').trim()));
        if (!rows.length) throw new Error('gemini: empty rate table');
        return rows.map(r => ({ status: r[cModel - 1] ?? '', model: r[cModel], rpm: cRpm >= 0 ? r[cRpm] : '', tpm: r[cTpm], rpd: cRpd >= 0 ? r[cRpd] : '' }));
    `);
    const tpmWindows = [];
    for (const row of tpmRows) {
        tpmWindows.push({
            kind: 'tpm-day', model: row.model, status: row.status,
            ...parseGeminiTpmCell(row.tpm)
        });
    }
    if (!tpmWindows.length) throw new Error('gemini: no TPM rows after parse');
    // primary chip = the model closest to its TPM limit today (what Dave trips);
    // full per-model detail rides along in `models`
    const top = tpmWindows.reduce((a, b) => (b.usedPct > a.usedPct ? b : a));
    // 2) spend cap — same account, so the same index
    await page.goto(`${base}/spend`, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (page.url().includes('accounts.google.com')) {
        throw new Error('gemini: Google session died between the rate-limit and spend pages — landed on ' + page.url().slice(0, 120));
    }
    const spendReady = await page.waitForSelector('span.usage', { timeout: 25000 }).then(() => true).catch(() => false);
    if (!spendReady) throw new Error(`gemini: spend spans never rendered (url ${page.url().slice(0, 110)})`);
    const spend = await evalOn(page, `
        const u = document.querySelector('span.usage');
        const l = document.querySelector('span.limit');
        if (!u || !l) throw new Error('gemini: spend spans missing');
        return { used: u.textContent.trim(), limit: l.textContent.trim() };
    `);
    // Throws on unparseable text: a NaN here would serialize as null and
    // look like a successful 0-info window instead of a broken scrape
    // (observed 2026-09-30 — spend spans rendered a placeholder mid-load).
    const eur = (s) => {
        const n = Number(String(s).replace(/[€\s]/g, ''));
        if (!Number.isFinite(n)) throw new Error(`gemini: spend span unparseable: "${s}"`);
        return n;
    };
    const usedEur = eur(spend.used), limitEur = eur(spend.limit);
    if (limitEur <= 0) throw new Error(`gemini: spend limit not positive: "${spend.limit}"`);
    return { windows: [
        { kind: 'tpm-day', model: top.model, used: top.used, limit: top.limit, usedPct: top.usedPct, primary: true, models: tpmWindows },
        { kind: 'monthly', used: usedEur, limit: limitEur, unit: 'EUR', usedPct: Math.round((usedEur / limitEur) * 100), primary: true }
    ] };
}

// The source is a deployment decision, not a fallback: "gcp" means the browser
// path is never attempted, and a misconfigured GCP setup fails loudly instead of
// quietly falling back to the scraper that keeps logging itself out.
async function extractGemini(page) {
    if (geminiSource === 'gcp') return extractGeminiGcp(geminiConf);
    if (geminiSource !== 'scrape') throw new Error(`gemini: unknown source "${geminiSource}" — set agents.usage-monitor.gemini.source to "gcp" or "scrape"`);
    return extractGeminiScrape(page);
}

// Kimi Code subscription — verified live 2026-12-05 with the gateway's sk-kimi
// key. The same numbers the console reports arrive here without a browser:
// the `usages` entries carry the already-computed used_ratio (0.4095 → 41%,
// matching the console) and booster_wallet carries the Extra Usage wallet in
// micro-currency (amountLeft 828592722 → $8.29, the figure the card shows).
//
// The window set depends on the plan and changed under us (probed live
// 2026-12-24): legacy plans return limit_5h + limit_7d; migrated plans drop
// limit_7d and return limit_month_total + limit_month_code (shared membership
// pool and the Kimi Code sub-pool). limit_5h is on every plan — it is the one
// required window.
//
// Not in this payload: the console's subscription-credit ratio (the
// GetSubscriptionStats.subscriptionBalance), so that one window still needs
// `source: "browser"`.
export function kimiWindowsFromApi(payload) {
    const u = payload?.usages;
    if (!u?.limit_5h) throw new Error('kimi API: usages.limit_5h missing');

    const usedPct = (ratio, label) => {
        const n = Number(ratio);
        if (!Number.isFinite(n)) throw new Error(`kimi API: ${label} used_ratio unparseable ("${ratio}")`);
        return Math.round(n * 100);
    };
    const resetAt = (iso, label) => {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) throw new Error(`kimi API: ${label} reset_time unparseable ("${iso}")`);
        return d.toISOString();
    };
    const window = (entry, kind, label, note) => ({
        kind,
        usedPct: usedPct(entry.used_ratio, label),
        resetAt: resetAt(entry.reset_time, label),
        primary: true,
        ...(note ? { note } : {})
    });

    const windows = [window(u.limit_5h, '5h', '5h')];
    if (u.limit_7d) windows.push(window(u.limit_7d, 'weekly', 'weekly'));
    if (u.limit_month_total) windows.push(window(u.limit_month_total, 'monthly', 'month_total', 'monthly total'));
    if (u.limit_month_code) windows.push(window(u.limit_month_code, 'monthly', 'month_code', 'Kimi Code'));

    const wallet = payload?.booster_wallet;
    if (wallet?.balance) {
        const remaining = Number(wallet.balance.amountLeft) / 1e8;
        if (!Number.isFinite(remaining)) throw new Error(`kimi API: wallet amountLeft unparseable ("${wallet.balance.amountLeft}")`);
        const pool = { kind: 'pool', unit: 'USD', remaining: Math.round(remaining * 100) / 100, note: 'Extra Usage wallet' };
        if (wallet.monthlyChargeLimitEnabled) {
            const cents = (money, label) => {
                const n = Number(money?.priceInCents);
                if (!Number.isFinite(n)) throw new Error(`kimi API: wallet ${label} unparseable`);
                return n / 100;
            };
            pool.limit = cents(wallet.monthlyChargeLimit, 'monthlyChargeLimit');
            pool.used = cents(wallet.monthlyUsed, 'monthlyUsed');
            pool.usedPct = Math.round((pool.used / pool.limit) * 100);
        }
        windows.push(pool);
    }

    return { windows };
}

async function extractKimiApi() {
    const m = gatewayModel(/api\.kimi\.ai/);
    if (!m.apiKey) throw new Error('kimi: the gateway model carries no apiKey');
    const res = await fetch(new URL(m.endpoint).origin + '/coding/v1/usages', {
        headers: { Authorization: `Bearer ${m.apiKey}` }, signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`kimi API HTTP ${res.status}`);
    return kimiWindowsFromApi(await res.json());
}

async function extractKimiBrowser(page) {
    await page.goto('https://www.kimi.ai/code/console', { waitUntil: 'domcontentloaded', timeout: 45000 });
    // The SPA refreshes the short-lived access_token on load. Give it time,
    // then re-read the token fresh right before the call.
    await page.waitForSelector('text/Console', { timeout: 20000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 4000));
    const res = await evalOn(page, `
        const call = async () => {
            const tok = localStorage.getItem('access_token');
            if (!tok) throw new Error('kimi: no access_token — logged out');
            const r = await fetch('https://www.kimi.ai/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats', {
                method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: '{}'
            });
            if (r.status === 401) return { retry: true };
            if (r.status !== 200) throw new Error('kimi RPC HTTP ' + r.status);
            return await r.json();
        };
        let res = await call();
        if (res.retry) {
            // token stale — let the app rotate it, then re-read and retry once
            await new Promise(r => setTimeout(r, 5000));
            res = await call();
            if (res.retry) throw new Error('kimi: token stale after retry — session expired, needs login');
        }
        return res;
    `);
    const w5 = res.ratelimitCode5h, w7 = res.ratelimitCode7d, sub = res.subscriptionBalance, booster = (res.boosterWallets || [])[0];
    if (!w5 || !w7 || !sub) throw new Error('kimi: expected fields missing');
    // proto3 JSON omits zero-valued fields: an absent ratio IS 0% used
    // (verified 2026-09-27 — the 5h window at zero usage ships
    // {enabled, resetTime} with no ratio, while the weekly window has one).
    const pct = (r) => Math.round((r ?? 0) * 100);
    const windows = [
        { kind: '5h', usedPct: pct(w5.ratio), resetAt: w5.resetTime, primary: true },
        { kind: 'weekly', usedPct: pct(w7.ratio), resetAt: w7.resetTime, primary: true },
        { kind: 'monthly', usedPct: pct(sub.amountUsedRatio), resetAt: sub.expireTime, note: 'subscription credits' }
    ];
    if (booster) {
        windows.push({
            kind: 'pool', unit: 'USD',
            remaining: booster.moneyLeft.priceInCents / 100,
            used: booster.monthlyUsed.priceInCents / 100,
            limit: booster.monthlyChargeLimit.priceInCents / 100,
            usedPct: Math.round((booster.monthlyUsed.priceInCents / booster.monthlyChargeLimit.priceInCents) * 100),
            note: 'Extra Usage wallet'
        });
    }
    return { windows };
}

// "api" is the default: the key does not expire. "browser" is kept for the
// monthly subscription-credit ratio, which only the console RPC exposes.
async function extractKimi(page) {
    if (kimiSource === 'api') return extractKimiApi();
    if (kimiSource !== 'browser') throw new Error(`kimi: unknown source "${kimiSource}" — set agents.usage-monitor.kimi.source to "api" or "browser"`);
    return extractKimiBrowser(page);
}

// Verified live 2026-12-05 with the gateway's MiniMax key: this endpoint answers
// an API key with the same plan windows the console renders from cookies (console
// 43% weekly used vs API 56% remaining at the same minute — the same figure with
// the rounding on the other side). Unlike the console call it reports REMAINING
// percent, so used = 100 − remaining.
//
// Plan windows only. The M Plan credit balance lives on the console
// (`backend/account/token_plan_credit`) and `/v1/account/balance` answers
// "api key is not an admin key", so credits are the one reason to keep the
// browser route available.
export function minimaxWindowsFromApi(payload) {
    const base = payload?.base_resp;
    if (base && base.status_code !== 0) {
        throw new Error(`minimax API: ${base.status_msg || `status_code ${base.status_code}`}`);
    }
    const list = payload?.model_remains;
    if (!Array.isArray(list) || !list.length) throw new Error('minimax API: no model_remains');
    const m = list.find(x => x.model_name === 'general') || list[0];

    const usedPct = (remaining, label) => {
        const n = Number(remaining);
        if (!Number.isFinite(n)) throw new Error(`minimax API: ${label} remaining unparseable ("${remaining}")`);
        return Math.round(100 - n);
    };
    const resetAt = (ms, label) => {
        const d = new Date(Number(ms));
        if (Number.isNaN(d.getTime())) throw new Error(`minimax API: ${label} end_time unparseable ("${ms}")`);
        return d.toISOString();
    };

    const windows = [{
        kind: '5h',
        usedPct: usedPct(m.current_interval_remaining_percent, '5h'),
        resetAt: resetAt(m.end_time, '5h'),
        primary: true
    }];
    // status 3 = unlimited / not enforced, same signature the console route reads.
    if (m.current_weekly_status !== 3) {
        windows.push({
            kind: 'weekly',
            usedPct: usedPct(m.current_weekly_remaining_percent, 'weekly'),
            resetAt: resetAt(m.weekly_end_time, 'weekly'),
            primary: true
        });
    }
    return { windows };
}

async function extractMinimaxApi() {
    const m = gatewayModel(/api\.minimax\.io/);
    if (!m.apiKey) throw new Error('minimax: the gateway model carries no apiKey');
    const res = await fetch(new URL(m.endpoint).origin + '/v1/token_plan/remains', {
        headers: { Authorization: `Bearer ${m.apiKey}` }, signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`minimax API HTTP ${res.status}`);
    return minimaxWindowsFromApi(await res.json());
}

async function extractMinimaxBrowser(page) {
    await page.goto('https://platform.minimax.io/console/usage', { waitUntil: 'domcontentloaded', timeout: 45000 });
    const res = await evalOn(page, `
        const r = await fetch('https://platform.minimax.io/backend/account/token_plan/remains_percent', { credentials: 'include' });
        if (r.status !== 200) throw new Error('minimax HTTP ' + r.status);
        return await r.json();
    `);
    if (res.base_resp && res.base_resp.status_code !== 0) {
        throw new Error('minimax API: ' + (res.base_resp.status_msg || res.base_resp.status_code));
    }
    const m = (res.model_remains || []).find(x => x.model_name === 'general') || (res.model_remains || [])[0];
    if (!m) throw new Error('minimax: no model_remains');
    // The response carries explicit per-window USED-percent fields. The sibling
    // *_total_percent field is a fixed "100%" label, NOT a remaining figure —
    // computing used as (100 - total_percent) pinned every window to 0% used
    // (bug fixed 2026-09-28). The *_count fields are -1 on credit/PAYG accounts
    // and are unusable; upstream *also* mislabels *_usage_count as "used" when
    // it actually returns REMAINING (MiniMax-AI/MiniMax-M2#99). The percent
    // fields are the authoritative source.
    const pct = (s) => {
        const n = Number(String(s).replace('%', ''));
        if (Number.isNaN(n)) throw new Error(`minimax: unparseable percent "${s}"`);
        return n;
    };
    const windows = [
        { kind: '5h', usedPct: pct(m.current_interval_used_percent), resetAt: new Date(m.end_time).toISOString(), primary: true }
    ];
    // Window status: 1 = enforced, 3 = unlimited / not enforced
    // (community-documented signature: total=0, remaining=100%, status=3).
    // Under the Token Plan weekly was status 3 and stayed out; the M Plan
    // (2026-09-30) enforces it — a genuine 7-day second limit — so it emits.
    // The API names it "weekly" even though the plan bills monthly; the
    // reset timestamp (weekly_end_time, exactly +7d) is the truth.
    if (m.current_weekly_status !== 3) {
        windows.push({ kind: 'weekly', usedPct: pct(m.current_weekly_used_percent), resetAt: new Date(m.weekly_end_time).toISOString(), primary: true });
    }
    // M Plan credit balance — consumed automatically once plan quota is
    // exhausted ("Credit balance" card on the usage console).
    const cred = await evalOn(page, `
        const r = await fetch('https://platform.minimax.io/backend/account/token_plan_credit', { credentials: 'include' });
        if (r.status !== 200) throw new Error('minimax HTTP ' + r.status);
        return await r.json();
    `);
    if (cred.base_resp && cred.base_resp.status_code !== 0) {
        throw new Error('minimax credits: ' + (cred.base_resp.status_msg || cred.base_resp.status_code));
    }
    if (typeof cred.total_credits !== 'number' || typeof cred.used_credits !== 'number' || typeof cred.remaining_credits !== 'number') {
        throw new Error('minimax credits: fields missing');
    }
    if (cred.total_credits > 0) {
        windows.push({
            kind: 'pool', unit: 'credits',
            used: cred.used_credits, limit: cred.total_credits, remaining: cred.remaining_credits,
            usedPct: Math.round((cred.used_credits / cred.total_credits) * 100)
        });
    }
    return { windows };
}

// "api" is the default because it cannot be signed out; "browser" is kept for
// the one figure the API does not expose (the M Plan credit balance).
async function extractMinimax(page) {
    if (minimaxSource === 'api') return extractMinimaxApi();
    if (minimaxSource !== 'browser') throw new Error(`minimax: unknown source "${minimaxSource}" — set agents.usage-monitor.minimax.source to "api" or "browser"`);
    return extractMinimaxBrowser(page);
}

// ── admin-key providers (no browser) ────────────────────────────────────
// Both vendors report *cost by day*, and only for finished days, so the current
// day is always missing from the figure — the trade for a key that never logs
// out. Neither exposes the console's self-selected monthly budget, so the limit
// is config (agents.usage-monitor.<provider>.monthlyLimit).

function monthWindowUtc() {
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { start, end: now, next };
}

function adminConfig(provider, conf) {
    const key = process.env[conf.adminKeyEnv];
    if (!key) throw new Error(`${provider}: ${conf.adminKeyEnv} is not set in .env — create an admin key in the ${provider} console and add it`);
    if (!(Number(conf.monthlyLimit) > 0)) {
        throw new Error(`${provider}: set agents.usage-monitor.${provider}.monthlyLimit (USD) — the admin API reports spend but not the console budget`);
    }
    return { key, monthlyLimit: Number(conf.monthlyLimit) };
}

function monthlySpendWindow({ used, cfg, provider, note }) {
    const rounded = Math.round(used * 100) / 100;
    const { next } = monthWindowUtc();
    return {
        kind: 'monthly', used: rounded, limit: cfg.monthlyLimit, unit: 'USD',
        usedPct: Math.round((rounded / cfg.monthlyLimit) * 100),
        resetAt: next.toISOString(),
        note: `${provider} admin API, daily buckets — today is not included${note ? `; ${note}` : ''}`,
        primary: true
    };
}

// OpenAI: GET /v1/organization/costs, buckets of results carrying
// amount {value, currency}. Values are already USD decimals.
export function openaiCostWindow(payload, cfg) {
    const buckets = payload?.data;
    if (!Array.isArray(buckets)) throw new Error('openai admin: costs payload has no data[]');
    let used = 0;
    for (const bucket of buckets) {
        for (const row of bucket.results || []) {
            const currency = row.amount?.currency;
            if (currency && String(currency).toLowerCase() !== 'usd') {
                throw new Error(`openai admin: cost reported in ${currency}, expected usd`);
            }
            const value = Number(row.amount?.value);
            if (!Number.isFinite(value)) throw new Error(`openai admin: unparseable amount "${row.amount?.value}"`);
            used += value;
        }
    }
    return { windows: [monthlySpendWindow({ used, cfg, provider: 'openai' })] };
}

async function extractOpenaiAdmin(conf) {
    const cfg = adminConfig('openai', conf);
    const { start } = monthWindowUtc();
    const url = new URL('https://api.openai.com/v1/organization/costs');
    url.searchParams.set('start_time', String(Math.floor(start.getTime() / 1000)));
    url.searchParams.set('bucket_width', '1d');
    url.searchParams.set('limit', '31');
    const res = await fetch(url, { headers: { Authorization: `Bearer ${cfg.key}` }, signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`openai admin HTTP ${res.status} — ${text.slice(0, 200)}`);
    return openaiCostWindow(JSON.parse(text), cfg);
}

// Anthropic: GET /v1/organizations/cost_report, daily buckets whose rows carry
// `amount` as decimal strings in cents. Needs a Console *organization* admin key
// (an individual Console account cannot mint one).
export function anthropicCostWindow(payload, cfg) {
    const buckets = payload?.data;
    if (!Array.isArray(buckets)) throw new Error('anthropic admin: cost payload has no data[]');
    let cents = 0;
    for (const bucket of buckets) {
        for (const row of bucket.results || []) {
            const currency = row.currency ?? 'USD';
            if (String(currency).toUpperCase() !== 'USD') {
                throw new Error(`anthropic admin: cost reported in ${currency}, expected USD`);
            }
            const value = Number(row.amount);
            if (!Number.isFinite(value)) throw new Error(`anthropic admin: unparseable amount "${row.amount}"`);
            cents += value;
        }
    }
    return { windows: [monthlySpendWindow({ used: cents / 100, cfg, provider: 'anthropic' })] };
}

async function extractAnthropicAdmin(conf) {
    const cfg = adminConfig('anthropic', conf);
    const { start, end } = monthWindowUtc();
    const url = new URL('https://api.anthropic.com/v1/organizations/cost_report');
    url.searchParams.set('starting_at', start.toISOString());
    url.searchParams.set('ending_at', end.toISOString());
    url.searchParams.set('bucket_width', '1d');

    let payload;
    for (let page = 0; page < 5; page++) {
        const res = await fetch(url, {
            headers: { 'x-api-key': cfg.key, 'anthropic-version': '2026-10-21' },
            signal: AbortSignal.timeout(20000)
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`anthropic admin HTTP ${res.status} — ${text.slice(0, 200)}`);
        const body = JSON.parse(text);
        payload = payload || { data: [] };
        payload.data.push(...(body.data || []));
        if (!body.has_more) break;
        if (!body.next_page) throw new Error('anthropic admin: has_more without next_page');
        url.searchParams.set('page', body.next_page);
    }
    return anthropicCostWindow(payload, cfg);
}

async function extractOpenai(page) {
    if (openaiSource === 'api') return extractOpenaiAdmin(openaiConf);
    if (openaiSource !== 'browser') throw new Error(`openai: unknown source "${openaiSource}" — set agents.usage-monitor.openai.source to "api" or "browser"`);
    return extractOpenaiBrowser(page);
}

async function extractAnthropic(page) {
    if (anthropicSource === 'api') return extractAnthropicAdmin(anthropicConf);
    if (anthropicSource !== 'browser') throw new Error(`anthropic: unknown source "${anthropicSource}" — set agents.usage-monitor.anthropic.source to "api" or "browser"`);
    return extractAnthropicBrowser(page);
}

async function extractOpenaiBrowser(page) {
    await page.goto('https://platform.openai.com/usage', { waitUntil: 'networkidle2', timeout: 60000 });
    // SPA renders late; poll for the spend span instead of a fixed wait
    const res = await evalOn(page, `
        for (let i = 0; i < 30; i++) {
            const span = [...document.querySelectorAll('span')].find(s => /^\\$[\\d.]+ \\/ \\$[\\d.]+$/.test((s.textContent || '').trim()));
            if (span) return span.textContent.trim();
            await new Promise(r => setTimeout(r, 1000));
        }
        throw new Error('openai: spend span not found after 30s (url: ' + location.pathname + ')');
    `);
    const m = res.match(/^\$([\d.]+) \/ \$([\d.]+)$/);
    const used = Number(m[1]), limit = Number(m[2]);
    return { windows: [
        { kind: 'monthly', used, limit, unit: 'USD', usedPct: Math.round((used / limit) * 100), note: 'calendar-month budget', primary: true }
    ] };
}

const ANTHROPIC_ORG = '1880fff6-d300-41e2-b981-7d13e4869b58';

// The console UI is localized (the shared profile renders it in German), so the
// DOM scrape read "17,35 $" where the English regexes expected "$17.35" — and
// the class `text-primary text-3xl` is shared by the credits badge and the
// spend metric, so querySelector returned the credit *balance* as the month's
// spend (the dashboard read 35% used while the console said 1%). Both faults
// vanish against the JSON the dashboard itself consumes: same numbers, in
// cents, locale-free, with an ISO reset timestamp instead of a translated word.
async function extractAnthropicBrowser(page) {
    await page.goto('https://platform.claude.com/dashboard', { waitUntil: 'domcontentloaded', timeout: 60000 });
    const base = `https://platform.claude.com/api/organizations/${ANTHROPIC_ORG}`;
    let res;
    try {
        res = await evalOn(page, `
            const get = async (p) => {
                const r = await fetch('${base}' + p, { credentials: 'include' });
                const t = await r.text();
                if (r.status !== 200) throw new Error(p + ' HTTP ' + r.status + ' — ' + t.slice(0, 120));
                try { return JSON.parse(t); } catch { throw new Error(p + ' returned non-JSON: ' + t.slice(0, 120)); }
            };
            return { spend: await get('/current_spend'), limits: await get('/spend_limits'), credits: await get('/prepaid/credits') };
        `);
    } catch (err) {
        throw new Error('anthropic: ' + String(err.message).replace(/^Evaluation failed: /, ''));
    }
    if (typeof res.spend.amount !== 'number') throw new Error('anthropic: current_spend.amount missing');
    if (typeof res.spend.resets_at !== 'string') throw new Error('anthropic: current_spend.resets_at missing');
    if (typeof res.credits.amount !== 'number') throw new Error('anthropic: prepaid credits amount missing');
    // The console's "of $X limit" line is the self-selected limit; the org
    // ceiling (enforced_limit_usd, in cents) is the fallback when none is set.
    const configured = res.limits.spend_limits || [];
    const pause = configured.find(l => l.limit_action === 'notify_and_pause');
    const chosen = pause || configured.find(l => l.limit_action === 'notify_only');
    const limitCents = chosen ? chosen.limit_usd : res.limits.enforced_limit_usd;
    if (typeof limitCents !== 'number' || limitCents <= 0) {
        throw new Error(`anthropic: no usable spend limit (configured ${configured.length}, enforced ${res.limits.enforced_limit_usd})`);
    }
    const used = res.spend.amount / 100, limit = limitCents / 100;
    const windows = [
        { kind: 'monthly', used, limit, unit: 'USD', usedPct: Math.round((used / limit) * 100), resetAt: res.spend.resets_at,
          note: chosen ? 'spend this month' : 'spend this month vs org ceiling', primary: true },
        { kind: 'pool', remaining: res.credits.amount / 100, unit: 'USD', note: 'prepaid credits' }
    ];
    if (pause) windows[0].hardLimit = pause.limit_usd / 100;
    return { windows };
}

// ── direct-API providers (no browser) ───────────────────────────────────

function gatewayModel(matchRe) {
    const cfgPath = GATEWAY_CONFIG;
    if (!fs.existsSync(cfgPath)) throw new Error(`usage-monitor: gateway config not found at ${cfgPath}`);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const entry = Object.entries(cfg.models || {}).find(([, m]) => matchRe.test(m.endpoint || ''));
    if (!entry) throw new Error('usage-monitor: no matching gateway model for direct API provider');
    return entry[1];
}

// z.ai answers this quota endpoint to an API key exactly as it did to the
// dashboard's session token (verified 2026-11-10: same windows, same values).
// The session route is what died — logged out 2026-11-08, 182 failed cycles of
// "no token in localStorage" — while the gateway's GLM key never expired. The
// browser is out of this path entirely, so nothing here can be signed out.
async function extractZai() {
    const m = gatewayModel(/api\.z\.ai/);
    if (!m.apiKey) throw new Error('z.ai: the gateway model carries no apiKey');
    const res = await fetch(new URL(m.endpoint).origin + '/api/monitor/usage/quota/limit', {
        headers: { Authorization: `Bearer ${m.apiKey}` }, signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`z.ai HTTP ${res.status}`);
    const j = await res.json();
    // HTTP 200 carries the verdict in the body (measured 2026-11-10: an invalid
    // token answered 200 with {"code":401}) — status alone would read it as ok.
    if (j.code !== 200) throw new Error(`z.ai API code ${j.code}${j.msg ? ' — ' + j.msg : ''}`);
    const win = {};
    for (const l of j.data?.limits || []) {
        if (l.type === 'TOKENS_LIMIT' && l.unit === 3) win.fiveHour = l;
        if (l.type === 'TOKENS_LIMIT' && l.unit === 6) win.weekly = l;
    }
    if (!win.fiveHour || !win.weekly) throw new Error('z.ai: expected windows missing');
    return { windows: [
        { kind: '5h', usedPct: win.fiveHour.percentage, ...zaiReset(win.fiveHour), primary: true },
        { kind: 'weekly', usedPct: win.weekly.percentage, ...zaiReset(win.weekly), primary: true }
    ] };
}

async function extractDeepseek() {
    const m = gatewayModel(/api\.deepseek\.com/);
    const res = await fetch(new URL(m.endpoint).origin + '/user/balance', {
        headers: { Authorization: `Bearer ${m.apiKey}` }, signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`deepseek HTTP ${res.status}`);
    const j = await res.json();
    const b = (j.balance_infos || []).find(x => x.currency === 'USD') || (j.balance_infos || [])[0];
    if (!b) throw new Error('deepseek: no balance_infos');
    return { windows: [
        { kind: 'pool', remaining: Number(b.total_balance), unit: 'USD', note: 'topped-up balance', primary: true }
    ] };
}

async function extractOpenrouter() {
    const m = gatewayModel(/openrouter\.ai/);
    const res = await fetch('https://openrouter.ai/api/v1/auth/key', {
        headers: { Authorization: `Bearer ${m.apiKey}` }, signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`openrouter HTTP ${res.status}`);
    const j = await res.json();
    const d = j.data;
    if (d.limit == null) throw new Error('openrouter: no limit in response');
    return { windows: [
        { kind: 'monthly', used: d.usage, limit: d.limit, unit: 'USD', usedPct: Math.round((d.usage / d.limit) * 100), note: `resets ${d.limit_reset}`, primary: true }
    ] };
}

// ── orchestration ───────────────────────────────────────────────────────

// Array order = listing order in usage-limits.json (Dave's priority,
// 2026-09-30): kimi, z.ai, minimax, deepseek, gemini, openrouter, openai,
// anthropic. Key insertion order follows this loop, so reordering here
// reorders the dashboard. Execution order follows too — providers are
// independent, interleaving browser/direct is harmless.
const PROVIDERS = [
    { name: 'kimi', browser: () => (kimiSource === 'browser' ? 'usage' : false), fn: extractKimi },
    { name: 'zai', browser: false, fn: extractZai },
    { name: 'minimax', browser: () => (minimaxSource === 'browser' ? 'usage' : false), fn: extractMinimax },
    { name: 'deepseek', browser: false, fn: extractDeepseek },
    // Browser only when the scrape route is configured; the GCP route must not
    // pay for a Chrome launch it never looks at.
    { name: 'gemini', browser: () => (geminiSource === 'scrape' ? 'usage' : false), fn: extractGemini },
    { name: 'openrouter', browser: false, fn: extractOpenrouter },
    { name: 'openai', browser: () => (openaiSource === 'browser' ? 'usage' : false), fn: extractOpenai },
    { name: 'anthropic', browser: () => (anthropicSource === 'browser' ? 'usage' : false), fn: extractAnthropic }
];

// A provider's browser slot is either a profile key or a predicate that answers
// whether one is needed this cycle. Callers outside runCycle (probe scripts)
// resolve it the same way instead of guessing.
export function providerProfile(p) {
    return typeof p.browser === 'function' ? p.browser() : p.browser;
}

async function runCycle() {
    if (running) return { skipped: true, reason: 'already running' };
    running = true;
    const started = Date.now();
    const previous = readState();
    const providers = {};
    const stale = [];
    // Escalation threshold: log at ERROR (nPM's LLM monitor surfaces mcp_server
    // ERROR lines in localweb2's health view) once per breakage episode.
    const ESCALATE_AFTER = 3;

    const pages = new Map(); // profile key -> page
    try {
        for (const p of PROVIDERS) {
            const profile = providerProfile(p);
            try {
                let result;
                if (profile) {
                    let page = pages.get(profile);
                    if (!page) {
                        const b = await getBrowser(profile);
                        page = await b.newPage();
                        // New headless still advertises 'HeadlessChrome' in the
                        // UA — OpenAI's Cloudflare gates on it. Stripping the
                        // marker passes (verified 2026-09-27). On a normal UA
                        // the replace is a no-op, so attach mode is unaffected.
                        await page.setUserAgent((await b.userAgent()).replace('Headless', ''));
                        pages.set(profile, page);
                    }
                    result = await p.fn(page);
                } else {
                    result = await p.fn();
                }
                providers[p.name] = result;
                providerHealth.set(p.name, { lastOk: new Date().toISOString(), lastError: null, consecutiveFailures: 0,
                    okCount: ((providerHealth.get(p.name) || {}).okCount || 0) + 1, errCount: (providerHealth.get(p.name) || {}).errCount || 0 });
                logger.info(`[UsageMonitor] ${p.name}: ok (${result.windows.length} windows)`, null, 'Usage');
            } catch (err) {
                stale.push(p.name);
                const prevHealth = providerHealth.get(p.name) || {};
                const consecutive = (prevHealth.consecutiveFailures || 0) + 1;
                providerHealth.set(p.name, { lastOk: prevHealth.lastOk || null, lastError: err.message, consecutiveFailures: consecutive,
                    okCount: prevHealth.okCount || 0, errCount: (prevHealth.errCount || 0) + 1 });
                logger.warn(`[UsageMonitor] ${p.name}: FAILED (${consecutive}x consecutive) — ${err.message} (keeping last-good)`, null, 'Usage');
                const failedPage = profile ? pages.get(profile) : null;
                if (failedPage) await debugCapture(failedPage, p.name, err);
                if (consecutive === ESCALATE_AFTER) {
                    // Once per episode (exactly on the 3rd), not every cycle.
                    // Debug captures for every failure sit in data/usage-monitor-debug/.
                    logger.error(`[UsageMonitor] ${p.name}: extraction broken for ${consecutive} consecutive cycles — ${err.message}. Selectors may have drifted; debug captures in data/usage-monitor-debug/`, null, 'Usage');
                }
                // keep last-good values, marked stale, WITH the reason so the
                // dashboard can show what broke and since when
                const prev = previous?.providers?.[p.name];
                const staleSince = prev?.staleSince || new Date().toISOString();
                if (prev) providers[p.name] = { ...prev, stale: true, staleError: err.message, staleSince };
                else providers[p.name] = { windows: [], stale: true, staleError: err.message, staleSince };
            }
        }
    } finally {
        for (const page of pages.values()) { try { await withTimeout(page.close(), 10000, 'page.close'); } catch { /* closed */ } }
        await releaseBrowsers();
        // Reset the guard HERE, not after writeState: anything that escapes the
        // try would otherwise leave `running` true forever, and the scheduler
        // would skip every following cycle with nothing in the log (2026-11-02).
        running = false;
    }

    const state = { updatedAt: new Date().toISOString(), providers, stale };
    writeState(state);
    lastRun = state.updatedAt;
    lastDurationMs = Date.now() - started;
    return state;
}

function readState() {
    try { return JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')); } catch { return null; }
}

function writeState(state) {
    fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    fs.writeFileSync(OUT_PATH, JSON.stringify(state, null, 2), 'utf8');
}

// ── agent interface ─────────────────────────────────────────────────────

export async function init(context) {
    const conf = context.config?.agents?.['usage-monitor'] || {};
    const intervalMin = conf.intervalMinutes ?? DEFAULT_INTERVAL_MIN;
    const autoStart = conf.autoStart !== false;
    geminiAccount = conf.geminiAccount || process.env.USAGE_MONITOR_GEMINI_ACCOUNT || null;
    geminiConf = conf.gemini || {};
    geminiSource = geminiConf.source || 'scrape';
    minimaxSource = conf.minimax?.source || 'api';
    kimiSource = conf.kimi?.source || 'api';
    // Defaults for the admin routes carry the env-var name the key must live in,
    // so a missing key names itself instead of reading as "extraction failed".
    openaiConf = { adminKeyEnv: 'USAGE_MONITOR_OPENAI_ADMIN_KEY', ...(conf.openai || {}) };
    anthropicConf = { adminKeyEnv: 'USAGE_MONITOR_ANTHROPIC_ADMIN_KEY', ...(conf.anthropic || {}) };
    openaiSource = conf.openai?.source || 'api';
    anthropicSource = conf.anthropic?.source || 'api';

    if (autoStart) {
        // first run shortly after boot, then on the timer
        setTimeout(() => { runCycle().catch(e => logger.error('[UsageMonitor] initial cycle failed', e, null, 'Usage')); }, 15000);
        scheduler = setInterval(() => { runCycle().catch(e => logger.error('[UsageMonitor] cycle failed', e, null, 'Usage')); }, intervalMin * 60 * 1000);
        nextRunAt = new Date(Date.now() + intervalMin * 60 * 1000).toISOString();
        logger.info(`[UsageMonitor] started — every ${intervalMin} min, output ${OUT_PATH}, gemini source ${geminiSource}${geminiSource === 'scrape' ? ` (account ${geminiAccount || 'unset'})` : ''}`, null, 'Usage');
    }
    return {
        readSnapshot: () => {
            if (!fs.existsSync(OUT_PATH)) return null;
            return JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
        },
        outputPath: OUT_PATH,
    };
}

export async function shutdown() {
    if (scheduler) clearInterval(scheduler);
    await releaseBrowsers();
}

// Exported for scripts/probe-usage.mjs — the pre-restart gate runs providers
// one by one, without the scheduler and without touching the state file.
// ANTHROPIC_ORG is exported for scripts/usage-login.mjs, which verifies the
// session against the same org endpoint the extractor reads.
export { PROVIDERS, ANTHROPIC_ORG };

export async function usage_scan(args, context) {
    const state = await runCycle();
    return { content: [{ type: 'text', text: JSON.stringify(state, null, 2) }] };
}

export async function usage_status(args, context) {
    const health = {};
    for (const p of PROVIDERS) {
        const h = providerHealth.get(p.name);
        health[p.name] = h ? { lastOk: h.lastOk, lastError: h.lastError, consecutiveFailures: h.consecutiveFailures || 0, okCount: h.okCount, errCount: h.errCount } : { lastOk: null, lastError: null, consecutiveFailures: 0, okCount: 0, errCount: 0 };
    }
    return { content: [{ type: 'text', text: JSON.stringify({
        lastRun, lastDurationMs, nextRunAt, running,
        output: OUT_PATH, health
    }, null, 2) }] };
}

// The last completed cycle, read from the cache — no scrape, no browser.
// The dashboard at localweb shows this; this is the same numbers for a model.
// One line per provider so a session-start glance costs ~30 tokens.
export async function usage_snapshot(args, context) {
    const state = readState();
    if (!state || !state.providers) {
        return { content: [{ type: 'text', text: 'No usage data yet — the first collection cycle has not run (use usage_scan to run one now).' }], isError: true };
    }
    const ageMin = state.updatedAt ? Math.round((Date.now() - Date.parse(state.updatedAt)) / 60000) : null;
    const lines = [];
    for (const [name, prov] of Object.entries(state.providers)) {
        if (!prov || !Array.isArray(prov.windows)) continue;
        const parts = prov.windows.map(w => {
            if (w.kind === 'pool' || w.unit) return `${w.kind}: ${w.remaining ?? w.used}/${w.limit ?? '?'} ${w.unit || ''}${w.usedPct ? ` (${w.usedPct}%)` : ''}`.trim();
            return `${w.kind}: ${w.usedPct ?? '?'}%${w.resetAt ? ` ↻ ${w.resetAt.slice(5, 16).replace('T', ' ')}` : ''}`;
        });
        lines.push(`${name}: ${parts.join(' · ')}`);
    }
    const text = [
        `LLM subscription usage — updated ${state.updatedAt}${ageMin !== null ? ` (${ageMin} min ago)` : ''}`,
        ...lines,
        state.stale?.length ? `stale (failed this cycle): ${state.stale.join(', ')}` : null,
    ].filter(Boolean).join('\n');
    return { content: [{ type: 'text', text }] };
}
