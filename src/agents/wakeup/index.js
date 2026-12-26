// Wake-up brief agent — deterministic session-start orientation.
// Assembles four compact sections (Now, Recent, Us, Commitments) from existing
// MCP-accessible sources (memory, dream map, the-between, notepad, telemetry,
// usage-monitor) with source timestamps and loud per-source failures.
// Read-only: never mutates memory, notepad, or any other store.

import { existsSync, readFileSync } from 'fs';
import { getLogger } from '../../utils/logger.js';

const logger = getLogger();

const BETWEEN_CATEGORY = 'the-between';
const BETWEEN_CLUSTER_ID = 'c_between';
const DEFAULT_RECENT_LIMIT = 6;
const MAX_RECENT_LIMIT = 20;
const DEFAULT_BETWEEN_LIMIT = 5;
const MAX_BETWEEN_LIMIT = 15;
const MAX_FINDINGS_SHOWN = 4;
const MAX_ACTIVE_TASKS_SHOWN = 6;
const MAX_CONTEXT_ITEMS_SHOWN = 6;

let AGENTS = null;

// ── helpers ──────────────────────────────────────────────────────────

function compactText(str, max) {
    if (typeof str !== 'string') return '';
    const flat = str.replace(/\s+/g, ' ').trim();
    if (flat.length <= max) return flat;
    return flat.slice(0, max - 1) + '…';
}

function dayOf(iso) {
    return typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : '?';
}

function ageMinutes(iso, nowMs) {
    if (!iso) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    return Math.max(0, Math.round((nowMs - ms) / 60000));
}

function validateArgs(args) {
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
        throw new Error('wakeup.brief: arguments must be an object');
    }
    const { topic, context, recentLimit, betweenLimit } = args || {};

    if (topic !== undefined && (typeof topic !== 'string' || !topic.trim())) {
        throw new Error('wakeup.brief: topic must be a non-empty string');
    }
    if (context !== undefined && (typeof context !== 'string' || !context.trim())) {
        throw new Error('wakeup.brief: context must be a non-empty string');
    }
    if (recentLimit !== undefined && (!Number.isInteger(recentLimit) || recentLimit < 1 || recentLimit > MAX_RECENT_LIMIT)) {
        throw new Error(`wakeup.brief: recentLimit must be an integer 1..${MAX_RECENT_LIMIT}, got: ${recentLimit}`);
    }
    if (betweenLimit !== undefined && (!Number.isInteger(betweenLimit) || betweenLimit < 1 || betweenLimit > MAX_BETWEEN_LIMIT)) {
        throw new Error(`wakeup.brief: betweenLimit must be an integer 1..${MAX_BETWEEN_LIMIT}, got: ${betweenLimit}`);
    }

    return {
        topic: topic?.trim() || null,
        context: context?.trim() || null,
        recentLimit: recentLimit ?? DEFAULT_RECENT_LIMIT,
        betweenLimit: betweenLimit ?? DEFAULT_BETWEEN_LIMIT,
    };
}

function readDreamMap(mapPath) {
    if (!mapPath || !existsSync(mapPath)) {
        return { status: 'missing', map: null, error: null };
    }
    try {
        const map = JSON.parse(readFileSync(mapPath, 'utf-8'));
        return { status: 'ok', map, error: null };
    } catch (err) {
        return { status: 'err', map: null, error: err.message || String(err) };
    }
}

function formatWindow(w) {
    if (w.kind === 'pool' || w.unit) {
        const val = w.remaining ?? w.used ?? '?';
        const lim = w.limit ?? '?';
        const pct = Number.isFinite(w.usedPct) ? ` (${w.usedPct}%)` : '';
        return `${w.kind} ${val}/${lim}${w.unit ? ` ${w.unit}` : ''}${pct}`.trim();
    }
    return `${w.kind} ${w.usedPct ?? '?'}%`;
}

// ── section renderers ────────────────────────────────────────────────

function renderNowSection(telemetryRes, usageRes, nowMs) {
    const lines = ['## Now'];

    if (telemetryRes.status === 'ok' || telemetryRes.status === 'partial') {
        const { fetchedAt, data, errors } = telemetryRes.value;
        const scanAt = data.services?.analysis?.lastScanAt ?? 'unknown';
        lines.push(`telemetry (fetched ${fetchedAt}, log-scan ${scanAt}):`);

        if (data.status) {
            const pcs = Array.isArray(data.status.activePcs) ? data.status.activePcs.map(p => p.name).join(', ') : '';
            lines.push(`- PCs: ${data.status.activePcsCount ?? '?'} online${pcs ? ` (${pcs})` : ''}`);
        } else if (errors.status) {
            lines.push(`- [UNAVAILABLE: telemetry/status: ${errors.status}]`);
        }

        if (data.services) {
            const svcs = Array.isArray(data.services.services) ? data.services.services : [];
            const running = svcs.filter(s => s.status === 'running').length;
            const notRunning = svcs.filter(s => s.status !== 'running').map(s => `${s.key} (${s.status})`);
            lines.push(`- services: ${running}/${svcs.length} running${notRunning.length ? ` | non-running: ${notRunning.join(', ')}` : ''}`);

            const an = data.services.analysis;
            if (an && Array.isArray(an.issues)) {
                const seen = new Set();
                const unique = an.issues.filter(i => {
                    const k = `${i.service}|${i.summary}|${i.details}`;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                });
                const errs = unique.filter(i => i.severity === 'error');
                const warns = unique.filter(i => i.severity === 'warn');
                const infos = unique.filter(i => i.severity !== 'error' && i.severity !== 'warn');
                lines.push(`- log findings: ${errs.length} error, ${warns.length} warn, ${infos.length} info`);
                const surfaced = [...errs, ...warns].slice(0, MAX_FINDINGS_SHOWN);
                for (const f of surfaced) {
                    lines.push(`  - [${f.severity}] ${f.service} (${dayOf(f.ts)}): ${compactText(f.summary, 120)}`);
                }
                const hidden = errs.length + warns.length - surfaced.length;
                if (hidden > 0) lines.push(`  - …and ${hidden} more error/warn finding(s) (see telemetry.report)`);
            }
        } else if (errors.services) {
            lines.push(`- [UNAVAILABLE: telemetry/services: ${errors.services}]`);
        }

        if (Object.hasOwn(data, 'alerts')) {
            const alerts = Array.isArray(data.alerts) ? data.alerts : [];
            if (alerts.length === 0) {
                lines.push('- alerts: none');
            } else {
                lines.push(`- alerts (${alerts.length}):`);
                for (const al of alerts.slice(0, 5)) {
                    lines.push(`  - [${al.level}] ${al.domain}/${al.source} → ${al.target}: ${compactText(al.message, 120)}`);
                }
            }
        } else if (errors.alerts) {
            lines.push(`- [UNAVAILABLE: telemetry/alerts: ${errors.alerts}]`);
        }
    } else {
        lines.push(`- [UNAVAILABLE: telemetry: ${telemetryRes.error}]`);
    }

    if (usageRes.status === 'ok') {
        const state = usageRes.value;
        const age = ageMinutes(state.updatedAt, nowMs);
        lines.push(`quotas (updated ${state.updatedAt ?? 'unknown'}${age !== null ? `, ${age}m ago` : ''}):`);
        const entries = [];
        for (const [name, prov] of Object.entries(state.providers || {})) {
            if (!prov || !Array.isArray(prov.windows) || prov.windows.length === 0) continue;
            entries.push(`${name}: ${prov.windows.map(formatWindow).join(' · ')}`);
        }
        if (entries.length > 0) {
            for (const line of entries) lines.push(`- ${line}`);
        } else {
            lines.push('- no provider windows recorded');
        }
        if (Array.isArray(state.stale) && state.stale.length > 0) {
            lines.push(`- stale providers: ${state.stale.join(', ')}`);
        }
    } else {
        lines.push(`- [UNAVAILABLE: usage-monitor: ${usageRes.error}]`);
    }

    return lines.join('\n');
}

function renderRecentSection(memoryRes, dreamMapRes, topicRes, topic) {
    const lines = ['## Recent'];

    if (memoryRes.status === 'ok') {
        const { total, items, pendingEmbeds } = memoryRes.value;
        const newestTs = items[0]?.timestamp ?? 'none';

        let mapSummary = 'dream_map: not generated';
        if (dreamMapRes.status === 'ok') {
            const m = dreamMapRes.map;
            const cutoff = m.meta?.coverage_cutoff ?? m.meta?.generated_at ?? null;
            const newer = cutoff ? items.filter(x => x.timestamp && x.timestamp > cutoff).length : 0;
            const newerNote = cutoff
                ? (newer === items.length && items.length > 0 ? `${newer}+ newer than map` : `${newer} newer than map`)
                : 'cutoff unknown';
            mapSummary = `dream_map: ${m.meta?.generated_at ?? 'unknown'} (${m.nodes?.length ?? 0} nodes, ${newerNote})`;
        } else if (dreamMapRes.status === 'err') {
            mapSummary = `[UNAVAILABLE: dream_map: ${dreamMapRes.error}]`;
        }

        lines.push(`memories: ${total} total (newest ${newestTs}) | ${mapSummary}${pendingEmbeds > 0 ? ` | pending_embeds: ${pendingEmbeds}` : ''}`);

        if (items.length === 0) {
            lines.push('- no memories stored yet');
        } else {
            for (const m of items) {
                lines.push(`- [#${m.id}] (${dayOf(m.timestamp)}) [${m.category || 'notes'}] ${compactText(m.description, 160)}`);
            }
        }

        if (dreamMapRes.status === 'ok') {
            const map = dreamMapRes.map;
            const nodesById = new Map((map.nodes || []).map(n => [n.id, n]));
            const clusters = (map.clusters || []).filter(c => c.id !== BETWEEN_CLUSTER_ID);
            if (clusters.length > 0) {
                const counts = new Map();
                for (const n of map.nodes || []) {
                    if (n.cluster_id) counts.set(n.cluster_id, (counts.get(n.cluster_id) || 0) + 1);
                }
                const topClusters = [...clusters]
                    .sort((a, b) => (nodesById.get(b.hub_id)?.score || 0) - (nodesById.get(a.hub_id)?.score || 0))
                    .slice(0, 3)
                    .map(c => `${c.name} (${counts.get(c.id) || 0})`);
                lines.push(`map pulse — top clusters: ${topClusters.join(' · ')}`);
            }
            if (map.meta?.dreamer_reflection) {
                lines.push(`map reflection: ${compactText(map.meta.dreamer_reflection, 200)}`);
            }
            if (Array.isArray(map.wildcards) && map.wildcards.length > 0) {
                const wc = map.wildcards.slice(0, 2).map(w => `#${w.id} ${compactText(w.summary || '', 80)} (${w.reason})`);
                lines.push(`wildcards: ${wc.join(' · ')}`);
            }
        }
    } else {
        lines.push(`- [UNAVAILABLE: memory: ${memoryRes.error}]`);
    }

    if (topic) {
        if (topicRes?.status === 'ok') {
            const raw = topicRes.value;
            const compactLines = raw.split('\n').filter(l => l.trim()).slice(0, 10);
            lines.push(`topic recall ("${topic}"):`);
            for (const l of compactLines) lines.push(`  ${compactText(l, 180)}`);
        } else {
            lines.push(`- [UNAVAILABLE: topic recall ("${topic}"): ${topicRes?.error ?? 'unknown error'}]`);
        }
    }

    return lines.join('\n');
}

function renderUsSection(betweenRes) {
    const lines = ['## Us'];

    if (betweenRes.status === 'ok') {
        const { total, items } = betweenRes.value;
        const newestTs = items[0]?.timestamp ?? 'none';
        lines.push(`the-between: ${total} entries (newest ${newestTs})`);
        if (items.length === 0) {
            lines.push('- no partnership entries yet — durable contributions, pushback, and shifts accumulate here');
        } else {
            for (const m of items) {
                lines.push(`- [#${m.id}] (${dayOf(m.timestamp)}) ${compactText(m.description, 200)}`);
            }
        }
    } else {
        lines.push(`- [UNAVAILABLE: the-between: ${betweenRes.error}]`);
    }

    return lines.join('\n');
}

function formatTaskLine(t) {
    const tag = [t.owner, t.context].filter(Boolean).join('/');
    const due = t.due ? ` due ${t.due}` : '';
    const steps = t.stepsTotal > 0 ? ` [${t.stepsDone}/${t.stepsTotal}${t.nextStep ? `; next: ${compactText(t.nextStep, 70)}` : ''}]` : '';
    return `- [#${t.id}]${tag ? ` [${tag}]` : ''}${due} ${compactText(t.title, 110)}${steps}`;
}

function renderCommitmentsSection(notepadRes, requestedContext) {
    const lines = ['## Commitments'];

    if (notepadRes.status === 'omitted') {
        lines.push(`notepad: ${notepadRes.reason}`);
        return lines.join('\n');
    }
    if (notepadRes.status !== 'ok') {
        lines.push(`- [UNAVAILABLE: notepad: ${notepadRes.error}]`);
        return lines.join('\n');
    }

    const snap = notepadRes.value;
    lines.push(`notepad (snapshot ${snap.generatedAt ?? 'unknown'}, today ${snap.today ?? '?'}):`);

    if (requestedContext && Array.isArray(snap.contextOpen)) {
        lines.push(`context "${snap.context ?? requestedContext}" open (${snap.contextOpen.length}):`);
        if (snap.contextOpen.length === 0) {
            lines.push('- none');
        } else {
            for (const item of snap.contextOpen.slice(0, MAX_CONTEXT_ITEMS_SHOWN)) {
                lines.push(`- [#${item.id}] [${item.owner ?? 'user'}] ${compactText(item.title, 110)}`);
            }
            if (snap.contextOpen.length > MAX_CONTEXT_ITEMS_SHOWN) {
                lines.push(`- …and ${snap.contextOpen.length - MAX_CONTEXT_ITEMS_SHOWN} more in context`);
            }
        }
    }

    const overdue = Array.isArray(snap.overdue) ? snap.overdue : [];
    const dueSoon = Array.isArray(snap.dueSoon) ? snap.dueSoon : [];
    const upcoming = Array.isArray(snap.upcoming) ? snap.upcoming : [];
    const openTasks = Array.isArray(snap.openTasks) ? snap.openTasks : [];

    if (overdue.length > 0) {
        lines.push(`overdue (${overdue.length}):`);
        for (const t of overdue) lines.push(formatTaskLine(t));
    } else {
        lines.push('overdue: none');
    }

    if (dueSoon.length > 0 || upcoming.length > 0) {
        lines.push(`due soon (≤${snap.dueSoonDays ?? 7}d: ${dueSoon.length}) / upcoming dates (${upcoming.length}):`);
        for (const t of dueSoon) lines.push(formatTaskLine(t));
        for (const d of upcoming) {
            lines.push(`- [date #${d.id}] ${d.when} (in ${d.daysUntil}d) ${compactText(d.title, 110)}`);
        }
    } else {
        lines.push('due soon / upcoming: none');
    }

    const shownIds = new Set([...overdue.map(t => t.id), ...dueSoon.map(t => t.id)]);
    const remaining = openTasks.filter(t => !shownIds.has(t.id));
    const machineCount = openTasks.filter(t => t.owner === 'machine').length;
    const userCount = openTasks.length - machineCount;

    // Prioritize machine-board commitments and tasks with explicit checklists
    // so active shared work surfaces ahead of passive backlog items.
    const prioritized = [...remaining].sort((a, b) => {
        const aMachine = a.owner === 'machine' ? 0 : 1;
        const bMachine = b.owner === 'machine' ? 0 : 1;
        if (aMachine !== bMachine) return aMachine - bMachine;
        const aSteps = (a.stepsTotal || 0) > 0 ? 0 : 1;
        const bSteps = (b.stepsTotal || 0) > 0 ? 0 : 1;
        if (aSteps !== bSteps) return aSteps - bSteps;
        return 0;
    });

    lines.push(`open tasks: ${openTasks.length} total (${machineCount} machine, ${userCount} user)`);
    for (const t of prioritized.slice(0, MAX_ACTIVE_TASKS_SHOWN)) {
        lines.push(formatTaskLine(t));
    }
    const moreTasks = prioritized.length - Math.min(prioritized.length, MAX_ACTIVE_TASKS_SHOWN);
    if (moreTasks > 0) {
        lines.push(`- …and ${moreTasks} more open task(s) (see notepad.snapshot)`);
    }

    const staleCount = Array.isArray(snap.stalePins) ? snap.stalePins.length : 0;
    if (staleCount > 0) {
        lines.push(`stale pins (>60d): ${staleCount} (surfaced for review, never auto-archived)`);
    }

    return lines.join('\n');
}

// ── core deterministic assembly (pure wrt injected dependencies) ─────

export async function assembleWakeupBrief(deps, args = {}, requestContext = {}) {
    const opts = validateArgs(args);
    const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
    const assembledAt = new Date(nowMs).toISOString();

    const memoryAgent = deps.memory ?? null;
    const notepadAgent = deps.notepad ?? null;
    const telemetryAgent = deps.telemetry ?? null;
    const usageAgent = deps.usageMonitor ?? null;
    const loadDreamMap = deps.readDreamMap ?? readDreamMap;

    // Resolve owner upfront so invalid owner values fail fast (consistent with
    // memory-owners isolation) and every downstream check sees one owner.
    const defaultOwner = typeof memoryAgent?.defaultOwner === 'function' ? memoryAgent.defaultOwner() : null;
    const resolvedOwner = typeof memoryAgent?.resolveOwner === 'function'
        ? memoryAgent.resolveOwner(requestContext.owner)
        : (requestContext.owner ?? defaultOwner ?? 'default');

    // Run all independent source fetches in parallel with loud per-source outcomes.
    const memoryPromise = (async () => {
        if (!memoryAgent?.forOwner) {
            return {
                memory: { status: 'err', error: 'memory agent not loaded' },
                between: { status: 'err', error: 'memory agent not loaded' },
                dreamMap: { status: 'err', error: 'memory agent not loaded' },
                topic: opts.topic ? { status: 'err', error: 'memory agent not loaded' } : null,
            };
        }
        let bank;
        try {
            bank = await memoryAgent.forOwner(resolvedOwner);
        } catch (err) {
            const msg = err.message || String(err);
            logger.warn(`[Wakeup] memory bank failed for owner "${resolvedOwner}": ${msg}`, null, 'Wakeup');
            return {
                memory: { status: 'err', error: msg },
                between: { status: 'err', error: msg },
                dreamMap: { status: 'err', error: msg },
                topic: opts.topic ? { status: 'err', error: msg } : null,
            };
        }

        const dreamMap = loadDreamMap(bank.mapPath);
        if (dreamMap.status === 'err') {
            logger.warn(`[Wakeup] dream_map unreadable at ${bank.mapPath}: ${dreamMap.error}`, null, 'Wakeup');
        }

        const [recentSettled, betweenSettled, pendingSettled, topicSettled] = await Promise.allSettled([
            bank.memories.recent({ limit: opts.recentLimit, excludeCategory: BETWEEN_CATEGORY }),
            bank.memories.recent({ limit: opts.betweenLimit, category: BETWEEN_CATEGORY }),
            typeof bank.memories.pendingEmbedCount === 'function' ? bank.memories.pendingEmbedCount() : Promise.resolve(0),
            opts.topic && typeof bank.memories.recall === 'function'
                ? bank.memories.recall({ query: opts.topic, limit: 4 }, requestContext)
                : Promise.resolve(null),
        ]);

        const memory = recentSettled.status === 'fulfilled'
            ? {
                status: 'ok',
                value: {
                    total: recentSettled.value.total,
                    items: recentSettled.value.items,
                    pendingEmbeds: pendingSettled.status === 'fulfilled' ? pendingSettled.value : 0,
                },
            }
            : { status: 'err', error: recentSettled.reason?.message ?? String(recentSettled.reason) };

        const between = betweenSettled.status === 'fulfilled'
            ? { status: 'ok', value: betweenSettled.value }
            : { status: 'err', error: betweenSettled.reason?.message ?? String(betweenSettled.reason) };

        let topic = null;
        if (opts.topic) {
            if (typeof bank.memories.recall !== 'function') {
                topic = { status: 'err', error: 'memory recall handler unavailable' };
            } else if (topicSettled.status === 'fulfilled') {
                const res = topicSettled.value;
                if (res?.isError) {
                    topic = { status: 'err', error: res.content?.[0]?.text || 'recall returned error' };
                } else {
                    topic = { status: 'ok', value: res?.content?.[0]?.text || '' };
                }
            } else {
                topic = { status: 'err', error: topicSettled.reason?.message ?? String(topicSettled.reason) };
            }
        }

        return { memory, between, dreamMap, topic };
    })();

    const notepadPromise = (async () => {
        const isDefaultOwner = defaultOwner !== null
            ? resolvedOwner === defaultOwner
            : (requestContext.owner == null);
        if (!isDefaultOwner) {
            return {
                status: 'omitted',
                reason: `omitted for owner "${resolvedOwner}" (notepad is currently single-owner)`,
            };
        }
        if (typeof notepadAgent?.snapshot !== 'function') {
            return { status: 'err', error: 'notepad agent not loaded' };
        }
        try {
            const snap = await notepadAgent.snapshot(opts.context ? { context: opts.context } : {});
            return { status: 'ok', value: snap };
        } catch (err) {
            const msg = err.message || String(err);
            logger.warn(`[Wakeup] notepad.snapshot failed: ${msg}`, null, 'Wakeup');
            return { status: 'err', error: msg };
        }
    })();

    const telemetryPromise = (async () => {
        if (typeof telemetryAgent?.fetchSections !== 'function') {
            return { status: 'err', error: 'telemetry agent not loaded' };
        }
        try {
            const wanted = ['status', 'alerts', 'services'];
            const fetched = await telemetryAgent.fetchSections(wanted);
            const errKeys = Object.keys(fetched.errors || {});
            if (errKeys.length === wanted.length) {
                const firstErr = fetched.errors[wanted[0]] || 'unreachable';
                return { status: 'err', error: `localweb2 unreachable at ${fetched.localwebUrl} (${firstErr})` };
            }
            return {
                status: errKeys.length > 0 ? 'partial' : 'ok',
                value: fetched,
            };
        } catch (err) {
            const msg = err.message || String(err);
            logger.warn(`[Wakeup] telemetry fetch failed: ${msg}`, null, 'Wakeup');
            return { status: 'err', error: msg };
        }
    })();

    const usagePromise = (async () => {
        if (typeof usageAgent?.readSnapshot !== 'function') {
            return { status: 'err', error: 'usage-monitor agent not loaded' };
        }
        try {
            const state = await usageAgent.readSnapshot();
            if (!state || !state.providers) {
                return { status: 'err', error: 'no cached usage snapshot yet (first cycle has not run)' };
            }
            return { status: 'ok', value: state };
        } catch (err) {
            const msg = err.message || String(err);
            logger.warn(`[Wakeup] usage-monitor snapshot failed: ${msg}`, null, 'Wakeup');
            return { status: 'err', error: msg };
        }
    })();

    const [memBundle, notepadRes, telemetryRes, usageRes] = await Promise.all([
        memoryPromise,
        notepadPromise,
        telemetryPromise,
        usagePromise,
    ]);

    const sourceStatus = [
        `memory=${memBundle.memory.status}`,
        `dream_map=${memBundle.dreamMap.status}`,
        `notepad=${notepadRes.status}`,
        `telemetry=${telemetryRes.status}`,
        `usage=${usageRes.status}`,
    ].join(' | ');

    const anyLiveSourceOk =
        memBundle.memory.status === 'ok' ||
        notepadRes.status === 'ok' ||
        telemetryRes.status === 'ok' ||
        telemetryRes.status === 'partial' ||
        usageRes.status === 'ok';

    const sections = [
        '# Session Wake-Up Brief',
        `assembled: ${assembledAt} | owner: ${resolvedOwner}`,
        `sources: ${sourceStatus}`,
        '',
        renderNowSection(telemetryRes, usageRes, nowMs),
        '',
        renderRecentSection(memBundle.memory, memBundle.dreamMap, memBundle.topic, opts.topic),
        '',
        renderUsSection(memBundle.between),
        '',
        renderCommitmentsSection(notepadRes, opts.context),
    ];

    return {
        content: [{ type: 'text', text: sections.join('\n') }],
        isError: !anyLiveSourceOk,
    };
}

// ── agent lifecycle & MCP handler ────────────────────────────────────

export async function init(context) {
    AGENTS = context.agents;
    logger.info('[Wakeup] Initialized session wake-up brief agent', null, 'Wakeup');
    return { assembleWakeupBrief };
}

export async function shutdown() {
    AGENTS = null;
}

export async function wakeup_brief(args, context = {}) {
    const agents = context.agents || AGENTS;
    if (!agents) {
        throw new Error('wakeup.brief: wakeup agent not initialized');
    }
    return assembleWakeupBrief(
        {
            memory: agents.get('memory'),
            notepad: agents.get('notepad'),
            telemetry: agents.get('telemetry'),
            usageMonitor: agents.get('usage-monitor'),
        },
        args,
        context
    );
}
