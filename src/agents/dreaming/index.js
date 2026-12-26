import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'fs';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { getLogger } from '../../utils/logger.js';
import { createProgressReporter } from '../../utils/progress-reporter.js';
import { enforceBetween } from './between.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const logger = getLogger();

const DATA_DIR = join(__dirname, '..', '..', '..', 'data');
// Per-owner artifacts. The memory agent names the default owner's map file
// `dream_map.json` (unchanged) and every other owner's `dream_map_<owner>.json`;
// the distillate cache and the backup rotation follow the same stem so two
// owners never read each other's map or cache.
const MAPS_DIR = join(DATA_DIR, 'dream_maps');

function ownerPaths(mapPath) {
    const base = basename(mapPath, '.json');
    return {
        mapPath,
        distillatePath: join(DATA_DIR, `${base.replace(/^dream_map/, 'dream_distillate')}.json`),
        backupPrefix: `${base}_`,
    };
}

let gateway = null;
let prompts = null;
let memoryAgent = null;
let agentConfig = {};
let scheduler = null;
const runningOwners = new Set();

// Approximate token count (chars / 4 for English-heavy text)
function tokenEstimate(text) {
    return Math.ceil(text.length / 4);
}

// Escape premature string-closes guided by JSON.parse's own error position.
// LLMs emit unescaped inner quotes when re-emitting stored text containing
// quoted snippets (errors, log lines, nested JSON). A static state machine
// can't distinguish a real close from prose (a nested {"key":"value"} snippet
// makes the quote before `key` look like a structural key terminator), but the
// parser KNOWS where the structure broke: on failure, the offending quote is
// the nearest `"` before the reported error position. Escape it and retry.
// Each round is verified by JSON.parse — max 20 rounds guards pathological input.
function escapeInnerQuotes(text) {
    let current = text;
    for (let round = 0; round < 20; round++) {
        try { JSON.parse(current); return current; } catch (e) {
            const m = /position (\d+)/.exec(e.message);
            if (!m) return current;
            const pos = Number(m[1]);
            // Find the last unescaped quote before the error position — the
            // premature close. pos may point at the offending token or just
            // after the quote; scan back no further than 4 chars of whitespace.
            let i = Math.min(pos, current.length - 1);
            let skipped = 0;
            while (i >= 0 && current[i] !== '"' && skipped < 4) {
                if (!/\s/.test(current[i])) skipped++;
                i--;
            }
            if (i < 0 || current[i] !== '"') return current; // no quote to blame — give up
            if (i > 0 && current[i - 1] === '\\') return current; // already escaped — not a quote problem
            current = current.slice(0, i) + '\\"' + current.slice(i + 1);
        }
    }
    return current;
}

// Lenient JSON parser — handles common LLM output issues
// Exported for tests — pure function, no agent state.
export function parseJsonLenient(text, fullText) {
    // Try raw parse first
    try { return JSON.parse(text); } catch (e) {
        logger.warn(`[Dreaming] Raw JSON parse failed: ${e.message}`, null, 'Dream');
    }

    // Save raw output for debugging
    const debugPath = join(DATA_DIR, 'dream_raw_output.json');
    writeFileSync(debugPath, text);
    logger.info(`[Dreaming] Saved extracted JSON (${text.length} chars) to ${debugPath} for inspection`, null, 'Dream');

    // Also save the FULL response content if available and different from extracted
    if (fullText && fullText !== text && fullText.length > text.length) {
        const fullDebugPath = join(DATA_DIR, 'dream_raw_output_full.json');
        writeFileSync(fullDebugPath, fullText);
        logger.info(`[Dreaming] Saved FULL response (${fullText.length} chars) to ${fullDebugPath} for inspection`, null, 'Dream');
    }

    // Repair strategies
    let repaired = text;
    repaired = repaired.replace(/\/\/.*$/gm, '');
    repaired = repaired.replace(/\/\*[\s\S]*?\*\//g, '');
    repaired = repaired.replace(/,\s*([}\]])/g, '$1');
    repaired = repaired.replace(/\]\s*\[/g, '],[');
    repaired = repaired.replace(/\}\s*\{/g, '},{');

    try { return JSON.parse(repaired); } catch (e) {
        logger.warn(`[Dreaming] Repair attempt 1 failed: ${e.message}`, null, 'Dream');
    }

    // Fix unquoted keys
    repaired = repaired.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)\s*:/g, '$1"$2":');
    try { return JSON.parse(repaired); } catch (e) {
        logger.warn(`[Dreaming] Repair attempt 2 failed: ${e.message}`, null, 'Dream');
    }

    // Escape unescaped inner double quotes inside string values
    try { return JSON.parse(escapeInnerQuotes(repaired)); } catch (e) {
        logger.warn(`[Dreaming] Repair attempt 3 (inner-quote escape) failed: ${e.message}`, null, 'Dream');
    }

    // Truncation recovery: close any open arrays/objects
    let closed = repaired;
    const openBrackets = (closed.match(/\[/g) || []).length;
    const closeBrackets = (closed.match(/\]/g) || []).length;
    const openBraces = (closed.match(/\{/g) || []).length;
    const closeBraces = (closed.match(/\}/g) || []).length;
    // Remove last incomplete element (partial object/string)
    closed = closed.replace(/,?\s*\{?[^"\]}]*$/, '');
    // Close open structures
    for (let i = 0; i < openBrackets - closeBrackets; i++) closed += ']';
    for (let i = 0; i < openBraces - closeBraces; i++) closed += '}';
    try { return JSON.parse(closed); } catch (e) {
        logger.warn(`[Dreaming] Truncation recovery failed: ${e.message}`, null, 'Dream');
    }

    // Last resort: extract just the nodes array and build a minimal map
    const nodesMatch = repaired.match(/"nodes"\s*:\s*\[([\s\S]*?)\]\s*\}/);
    if (nodesMatch) {
        try {
            const nodes = JSON.parse('[' + nodesMatch[1] + ']');
            return { meta: { version: '3.0', generated_at: new Date().toISOString() }, nodes, clusters: [], bridges: [], wildcards: [] };
        } catch {}
    }

    throw new Error(`Failed to parse dreamer JSON output (${text.length} chars). First 200 chars: ${text.substring(0, 200)}`);
}

// Load JSON with fallback
function loadJson(path, fallback = null) {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf-8'));
}

function saveJson(path, data) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data, null, 2));
}

// Rotate map backups (keep last 5)
function rotateBackup(paths) {
    if (!existsSync(paths.mapPath)) return;
    mkdirSync(MAPS_DIR, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = join(MAPS_DIR, `${paths.backupPrefix}${ts}.json`);
    writeFileSync(backup, readFileSync(paths.mapPath));
    // Prune to 5 (per owner)
    const backups = readdirSync(MAPS_DIR)
        .filter(f => f.startsWith(paths.backupPrefix) && f.endsWith('.json'))
        .sort();
    while (backups.length > 5) {
        const old = join(MAPS_DIR, backups.shift());
        import('fs').then(fs => fs.unlinkSync(old));
    }
}

// Format a single memory for LLM consumption
function formatMemory(m) {
    const parts = [`[#${m.id}] [${m.category}] conf:${(m.confidence ?? 0.5).toFixed(1)}`];
    parts.push(m.description);
    if (m.data) parts.push(`Extended: ${m.data}`);
    return parts.join('\n');
}

// ─── Phase 1: Distillation ───

async function distill(allMemories, previousDistillate, contextBudget) {
    const distillerPrompt = prompts.distiller;
    if (!distillerPrompt) throw new Error('Distiller prompt not loaded');

    // Find what changed since last distillation
    // Compare each memory's timestamp against when it was last distilled
    const distilledSnapshot = previousDistillate?.meta?.snapshot || {};
    let changedMemories = allMemories;
    let cachedDistillate = '';
    let cacheHitRatio = 0;

    if (previousDistillate?.content && Object.keys(distilledSnapshot).length > 0) {
        // A memory needs re-distillation if it's new or its timestamp changed since last distillation
        const changed = allMemories.filter(m => distilledSnapshot[m.id] !== m.timestamp);
        const unchanged = allMemories.filter(m => distilledSnapshot[m.id] === m.timestamp);

        if (changed.length === 0) {
            // Nothing changed — reuse entire distillate
            logger.info('[Dreaming] No new/updated memories since last distillation, using cache', null, 'Dream');
            return {
                content: previousDistillate.content,
                stats: {
                    total_memories: allMemories.length,
                    distilled_chunks: previousDistillate.meta.distilled_chunks,
                    cache_hit_ratio: 1.0
                }
            };
        }

        // Partial cache hit — reuse distillate for older, re-distill changed
        cachedDistillate = previousDistillate.content;
        changedMemories = changed;
        cacheHitRatio = unchanged.length / allMemories.length;
        logger.info(`[Dreaming] Partial cache: ${unchanged.length} cached, ${changed.length} new/updated to distill`, null, 'Dream');
    }

    // Chunk memories to fit context budget
    const maxChunkTokens = contextBudget - tokenEstimate(distillerPrompt) - 2000; // reserve for output
    const chunks = [];
    let currentChunk = '';
    let chunkCount = 0;

    for (const m of changedMemories) {
        const entry = formatMemory(m) + '\n\n';
        if (tokenEstimate(currentChunk + entry) > maxChunkTokens && currentChunk) {
            chunks.push(currentChunk);
            currentChunk = entry;
        } else {
            currentChunk += entry;
        }
    }
    if (currentChunk) chunks.push(currentChunk);

    // Distill each chunk
    const distilledParts = [];
    for (let i = 0; i < chunks.length; i++) {
        logger.info(`[Dreaming] Distilling chunk ${i + 1}/${chunks.length} (${tokenEstimate(chunks[i])} tokens)`, null, 'Dream');
        const response = await gateway.chat({
            task: agentConfig.distillerTask || 'query',
            messages: [{ role: 'user', content: distillerPrompt + chunks[i] }],
            systemPrompt: 'You are a memory compression agent. Output plain text only. Preserve all facts and IDs.',
            temperature: 0.3
        });
        distilledParts.push(response.content);
        chunkCount++;
    }

    // Merge: cached + new distillate
    const fullDistillate = [cachedDistillate, ...distilledParts].filter(Boolean).join('\n\n');

    return {
        content: fullDistillate,
        stats: {
            total_memories: allMemories.length,
            distilled_chunks: chunkCount,
            cache_hit_ratio: cacheHitRatio
        }
    };
}

// ─── Phase 2: Dreaming ───

// Merge a delta patch from the dreamer into the previous map.
// Pure computation — no LLM calls. Carries forward unchanged nodes,
// applies add/update/remove operations for nodes, clusters, and bridges.
function mergeDelta(delta, previousMap) {
    const nodeMap = new Map();
    const clusterMap = new Map();
    let bridges = [];
    let wildcards = [];
    let meta = { ...previousMap.meta };
    let recallDirective = previousMap.recall_directive;

    // Seed with previous map's data
    for (const node of previousMap.nodes || []) {
        nodeMap.set(node.id, { ...node });
    }
    for (const cluster of previousMap.clusters || []) {
        clusterMap.set(cluster.id, { ...cluster });
    }
    bridges = (previousMap.bridges || []).map(b => ({ ...b }));

    // Apply cluster changes. MERGE on update — never replace: the dreamer is a
    // small model that sometimes emits partial cluster records (missing name or
    // hub_id); a blind replace destroys the existing fields permanently and the
    // husk is carried forward by every later delta (observed: 10 of 33 clusters
    // in the 2026-08-27 map had no name). Adds go in as-is; sanitizeClusters
    // heals any residual gaps after node membership is final.
    let clustersAdded = 0;
    let clustersUpdated = 0;
    for (const change of delta.cluster_changes || []) {
        if (change.op === 'add') {
            clusterMap.set(change.cluster.id, { ...change.cluster });
            clustersAdded++;
        } else if (change.op === 'update') {
            const existing = clusterMap.get(change.cluster.id);
            clusterMap.set(change.cluster.id, existing
                ? { ...existing, ...change.cluster }
                : { ...change.cluster });
            clustersUpdated++;
        }
    }

    // Apply bridge changes
    let bridgesAdded = 0;
    let bridgesRemoved = 0;
    for (const change of delta.bridge_changes || []) {
        if (change.op === 'add') {
            bridges.push({ ...change.bridge });
            bridgesAdded++;
        } else if (change.op === 'remove') {
            bridges = bridges.filter(b =>
                !(b.from_id === change.bridge.from_id && b.to_id === change.bridge.to_id)
            );
            bridgesRemoved++;
        }
    }

    // Apply node changes
    let nodesAdded = 0;
    let nodesUpdated = 0;
    for (const change of delta.node_changes || []) {
        if (change.op === 'add') {
            nodeMap.set(change.node.id, { ...change.node });
            nodesAdded++;
        } else if (change.op === 'update') {
            const existing = nodeMap.get(change.node.id);
            if (existing) {
                nodeMap.set(change.node.id, { ...existing, ...change.node });
                nodesUpdated++;
            }
        }
    }

    // Replace wildcards entirely if provided
    if (delta.wildcards) {
        wildcards = delta.wildcards;
    } else {
        wildcards = previousMap.wildcards || [];
    }

    // Bridge hygiene — after node changes are applied so cluster membership is
    // final. Dedupes and prunes the accumulation the dreamer produces.
    bridges = sanitizeBridges(bridges, nodeMap);

    // Cluster hygiene — same principle. Heals clusters the dreamer left
    // incomplete (missing name or hub_id) by deriving from member nodes,
    // deterministically, and drops clusters with neither name nor members.
    const healedClusters = sanitizeClusters(clusterMap, nodeMap);

    // Edge accounting for the dream-entry gate (activity). An "edge" is a
    // node→node connection ref present now that wasn't in the previous map —
    // the deterministic signal of map-tending. Node adds alone (memories
    // embedded) are not tending; new edges are.
    const prevEdges = new Set();
    for (const node of previousMap.nodes || []) {
        for (const c of node.connections || []) prevEdges.add(`${node.id}->${c}`);
    }
    const currEdges = new Set();
    for (const node of nodeMap.values()) {
        if (!node.connections) continue;
        for (const c of node.connections) {
            if (nodeMap.has(c)) currEdges.add(`${node.id}->${c}`);
        }
    }
    let edgesAdded = 0;
    for (const e of currEdges) if (!prevEdges.has(e)) edgesAdded++;

    // Update meta
    if (delta.meta) {
        meta = { ...meta, ...delta.meta };
        meta.version = '3.0';
        meta.generated_at = new Date().toISOString();
    }
    if (delta.recall_directive) {
        recallDirective = delta.recall_directive;
    }

    logger.info(`[Dreaming] Merge: ${nodesAdded} added, ${nodesUpdated} updated, ${edgesAdded} edges formed, ${bridgesAdded} bridges, ${nodeMap.size} total nodes${healedClusters ? `, ${healedClusters} clusters healed` : ''}`, null, 'Dream');

    return {
        meta: {
            ...meta,
            // Deterministic per-run tending record — observability only; the
            // dream-entry gate was removed (#66). compactMap appends its
            // compression count when it runs.
            activity: {
                nodes_added: nodesAdded,
                nodes_updated: nodesUpdated,
                bridges_added: bridgesAdded,
                bridges_removed: bridgesRemoved,
                clusters_added: clustersAdded,
                clusters_updated: clustersUpdated,
                edges_added: edgesAdded
            }
        },
        clusters: [...clusterMap.values()],
        bridges,
        wildcards,
        nodes: [...nodeMap.values()],
        recall_directive: recallDirective
    };
}

// Deterministic cluster hygiene. The dreamer sometimes emits cluster records
// missing `name` or `hub_id` (and the old merge destroyed fields on update —
// fixed above). This runs at apply time on every merge:
//   1. missing hub_id → highest-score member (tie: lowest id)
//   2. missing name → dominant member category (tie: alphabetical)
//   3. clusters with NO name and NO members → dropped (husks)
// Existing damage self-heals on the next merge, like sanitizeBridges.
// Mutates the cluster records in place; returns the number healed.
function sanitizeClusters(clusterMap, nodeMap) {
    const members = new Map(); // cluster_id -> [nodes]
    for (const n of nodeMap.values()) {
        if (!n.cluster_id) continue;
        if (!members.has(n.cluster_id)) members.set(n.cluster_id, []);
        members.get(n.cluster_id).push(n);
    }

    let healed = 0;
    const dropped = [];
    for (const [id, cluster] of clusterMap) {
        const mem = members.get(id) || [];
        let touched = false;

        if (cluster.hub_id == null || !nodeMap.has(cluster.hub_id)) {
            // Missing hub OR hub node no longer exists (forgotten memory) —
            // re-derive from the highest-score member.
            const hub = mem.slice().sort((a, b) =>
                (b.score || 0) - (a.score || 0) || a.id - b.id)[0];
            if (hub) { cluster.hub_id = hub.id; touched = true; }
        }

        if (!cluster.name) {
            const counts = new Map();
            for (const m of mem) {
                if (!m.category) continue;
                counts.set(m.category, (counts.get(m.category) || 0) + 1);
            }
            const top = [...counts.entries()].sort((a, b) =>
                b[1] - a[1] || a[0].localeCompare(b[0]))[0];
            if (top) { cluster.name = top[0]; touched = true; }
        }

        if (!cluster.name && mem.length === 0) {
            dropped.push(id);
            clusterMap.delete(id);
            continue; // unnamed husk with no members — nothing to show
        }
        if (!cluster.name) { cluster.name = `Cluster ${id}`; touched = true; } // members exist but no categories

        if (touched) {
            healed++;
            logger.info(`[Dreaming] Cluster healed: ${id} → "${cluster.name}" (hub #${cluster.hub_id})`, null, 'Dream');
        }
    }
    if (dropped.length) {
        logger.info(`[Dreaming] Dropped ${dropped.length} empty unnamed cluster(s): ${dropped.join(', ')}`, null, 'Dream');
    }
    return healed;
}

// Deterministic bridge hygiene. The dreamer is a small model that re-adds
// semantically-equivalent bridges each cycle and never removes the old ones,
// so bridges accumulate monotonically — the map reached 2036 bridges that
// collapsed to only 118 distinct cluster-pairs (1918 lines re-describing
// already-covered pairs, plus between↔between self-noise). These guards run
// at apply time (pure computation, no LLM) and keep the bridge set a faithful
// topology:
//   0. dead endpoints dropped — endpoint node no longer exists (forgotten
//      memory pruned by pruneDeadNodes)
//   1. self-loops (from === to) dropped
//   2. exact duplicate node-pairs dropped (first wins)
//   3. intra-cluster bridges dropped — a "cross-cluster" bridge that doesn't
//      cross a cluster is noise
//   4. one bridge per distinct cluster-pair (first wins) when both endpoints
//      are clustered; bridges to unclustered nodes dedupe by node-pair only
// Sanitized on every merge, so existing bloat self-heals on the next dream.
function sanitizeBridges(bridges, nodeMap) {
    const clusterOf = (id) => nodeMap.get(id)?.cluster_id ?? null;
    const nodeSeen = new Set();
    const pairSeen = new Set();
    const out = [];
    let deadEndpoints = 0;
    for (const b of bridges) {
        if (b.from_id === b.to_id) continue; // self-loop
        if (!nodeMap.has(b.from_id) || !nodeMap.has(b.to_id)) {
            deadEndpoints++;                 // endpoint node no longer exists
            continue;
        }
        const np = b.from_id < b.to_id ? `${b.from_id}|${b.to_id}` : `${b.to_id}|${b.from_id}`;
        if (nodeSeen.has(np)) continue;      // exact duplicate node-pair
        nodeSeen.add(np);
        const cf = clusterOf(b.from_id);
        const ct = clusterOf(b.to_id);
        if (cf && ct) {
            if (cf === ct) continue;         // intra-cluster
            const cp = cf < ct ? `${cf}|${ct}` : `${ct}|${cf}`;
            if (pairSeen.has(cp)) continue;  // cluster-pair already covered
            pairSeen.add(cp);
        }
        out.push(b);
    }
    if (deadEndpoints > 0) logger.info(`[Dreaming] Pruned ${deadEndpoints} bridge(s) with dead endpoints`, null, 'Dream');
    return out;
}

// Compact a map that exceeds the token budget by dropping low-value nodes.
// Keeps: all cluster hubs, all bridges, all wildcards, nodes above scoreFloor.
// Compresses remaining nodes to title-only state (id + cluster_id + score).
function compactMap(map, maxTokens) {
    const nodes = map.nodes || [];
    const estimate = (obj) => Math.ceil(JSON.stringify(obj).length / 4);

    if (estimate(map) <= maxTokens) return map;

    logger.info(`[Dreaming] Map exceeds budget (${estimate(map)} tokens > ${maxTokens}), compacting...`, null, 'Dream');

    const hubIds = new Set((map.clusters || []).map(c => c.hub_id));
    const bridgeIds = new Set();
    for (const b of map.bridges || []) {
        bridgeIds.add(b.from_id);
        bridgeIds.add(b.to_id);
    }
    const wildcardIds = new Set((map.wildcards || []).map(w => w.id));

    const kept = [];
    const dropped = [];
    let compressed = 0;
    const SCORE_FLOOR = 0.25;

    for (const node of nodes) {
        const isHub = hubIds.has(node.id);
        const isBridge = bridgeIds.has(node.id) || node.is_bridge;
        const isWildcard = wildcardIds.has(node.id);
        const score = node.score ?? 0.3;

        if (isHub || isBridge || isWildcard || score >= 0.5) {
            kept.push(node);
        } else if (score >= SCORE_FLOOR) {
            // Compress to minimal fields
            compressed++;
            kept.push({
                id: node.id,
                state: 'title',
                category: node.category,
                score: node.score,
                cluster_id: node.cluster_id
            });
        } else {
            dropped.push(node.id);
        }
    }

    logger.info(`[Dreaming] Compaction: kept ${kept.length}, dropped ${dropped.length} nodes`, null, 'Dream');

    return {
        ...map,
        meta: { ...map.meta, activity: { ...(map.meta?.activity || {}), compressed } },
        nodes: kept
    };
}

// Deterministic stale-node pruning. Memories get forgotten (memory.forget),
// but the map is delta-merged — nodes of deleted memories would linger forever
// (the distillate never mentions them again and the dreamer only adds/updates).
// Drops nodes whose id is no longer a live memory and wildcards pointing at
// them; sanitizeBridges/sanitizeClusters heal the dependent topology.
function pruneDeadNodes(map, liveIds) {
    const before = (map.nodes || []).length;
    map.nodes = (map.nodes || []).filter(n => liveIds.has(n.id));
    const dropped = before - map.nodes.length;
    if (dropped > 0) logger.info(`[Dreaming] Pruned ${dropped} node(s) whose memories no longer exist`, null, 'Dream');
    const wildBefore = (map.wildcards || []).length;
    map.wildcards = (map.wildcards || []).filter(w => liveIds.has(w.id));
    if (map.wildcards.length < wildBefore) {
        logger.info(`[Dreaming] Pruned ${wildBefore - map.wildcards.length} wildcard(s) pointing at dead nodes`, null, 'Dream');
    }
    return dropped;
}

// Deterministic connection hygiene. Dangling refs accumulate when compactMap()
// drops low-score nodes (their ids remain in other nodes' connections arrays)
// and when the dreamer echoes stale ids in delta mode. Pruned before every save
// so the on-disk map never carries dead references.
function pruneConnections(map) {
    const ids = new Set((map.nodes || []).map(n => n.id));
    let pruned = 0;
    for (const n of map.nodes || []) {
        if (!Array.isArray(n.connections)) continue;
        const before = n.connections.length;
        n.connections = n.connections.filter(c => ids.has(c));
        pruned += before - n.connections.length;
    }
    if (pruned > 0) logger.info(`[Dreaming] Pruned ${pruned} dangling connection refs`, null, 'Dream');
    return pruned;
}

async function dream(distillate, recentMemories, previousMap, contextBudget) {
    // Delta mode: if we have a previous map, only ask the dreamer for changes.
    // Full mode: no previous map, generate from scratch.
    const hasPreviousMap = previousMap?.nodes && previousMap.nodes.length > 0;
    const dreamerPrompt = hasPreviousMap ? (prompts['dreamer-delta'] || prompts.dreamer) : prompts.dreamer;
    if (!dreamerPrompt) throw new Error('Dreamer prompt not loaded');

    let input = '';

    if (hasPreviousMap) {
        // DELTA MODE: send the full previous map + only new memories
        input += '=== EXISTING MAP ===\n';
        input += JSON.stringify({
            meta: { generated_at: previousMap.meta?.generated_at },
            clusters: previousMap.clusters,
            bridges: previousMap.bridges,
            nodes: previousMap.nodes.map(n => ({
                id: n.id,
                state: n.state,
                summary: n.summary,
                category: n.category,
                score: n.score,
                connections: n.connections,
                cluster_id: n.cluster_id,
                is_bridge: n.is_bridge,
                momentum: n.momentum
            }))
        }, null, 2);
        input += '\n\n';

        if (recentMemories.length > 0) {
            input += '=== NEW/UPDATED MEMORIES (since last dream) ===\n';
            for (const m of recentMemories) {
                input += formatMemory(m) + '\n\n';
            }
        }
    } else {
        // FULL MODE: send distillate + recent memories (original behavior)
        if (distillate) {
            input += '=== DISTILLED HISTORY ===\n';
            input += distillate;
            input += '\n\n';
        }

        if (recentMemories.length > 0) {
            input += '=== FULL RECENT MEMORIES (since last dream) ===\n';
            for (const m of recentMemories) {
                input += formatMemory(m) + '\n\n';
            }
        }
    }

    // Check if input fits budget
    const promptTokens = tokenEstimate(dreamerPrompt);
    const inputTokens = tokenEstimate(input);
    const totalNeeded = promptTokens + inputTokens + 4000;

    if (totalNeeded > contextBudget) {
        logger.warn(`[Dreaming] Input (${inputTokens} tokens) + prompt (${promptTokens}) exceeds budget (${contextBudget}). Truncating.`, null, 'Dream');
        const maxInputTokens = contextBudget - promptTokens - 4000;
        if (maxInputTokens > 0) {
            input = input.slice(0, maxInputTokens * 4);
        }
    }

    logger.info(`[Dreaming] Running dreamer (${hasPreviousMap ? 'DELTA' : 'FULL'} mode, ${inputTokens} tokens input, ${promptTokens} prompt)`, null, 'Dream');

    const response = await gateway.chat({
        task: agentConfig.dreamerTask || 'query',
        messages: [{ role: 'user', content: dreamerPrompt + input }],
        systemPrompt: 'You are a memory topology agent. Output ONLY valid JSON. No markdown. No code blocks.',
        maxTokens: hasPreviousMap ? 16000 : 64000,
        temperature: 0.3,
        enableThinking: false
    });

    // Parse the JSON response with repair
    const fullContent = response.content || '';
    logger.info(`[Dreaming] Dreamer response: ${fullContent.length} chars`, null, 'Dream');

    // Strip ``` fences
    let mapText = fullContent
        .replace(/^```(?:json)?\s*\n?/gm, '')
        .replace(/\n?```\s*$/gm, '');

    // Extract outermost JSON object by tracking brace depth
    const firstBrace = mapText.indexOf('{');
    if (firstBrace !== -1) {
        let depth = 0;
        let lastBrace = -1;
        for (let i = firstBrace; i < mapText.length; i++) {
            const ch = mapText[i];
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) { lastBrace = i; break; }
            }
        }
        if (lastBrace !== -1) {
            mapText = mapText.substring(firstBrace, lastBrace + 1);
        }
    }
    logger.info(`[Dreaming] Brace extraction: ${fullContent.length} chars → ${mapText.length} chars`, null, 'Dream');

    const parsed = parseJsonLenient(mapText, fullContent);

    if (hasPreviousMap) {
        // DELTA MODE: merge the patch into the previous map
        if (!parsed.node_changes && !parsed.cluster_changes && !parsed.bridge_changes) {
            // Model may have output a full map instead of a delta — detect and handle
            if (parsed.nodes && Array.isArray(parsed.nodes)) {
                logger.info('[Dreaming] Delta mode but model output full map — using as-is', null, 'Dream');
                const map = parsed;
                map.meta = map.meta || {};
                map.meta.version = '3.0';
                map.meta.generated_at = new Date().toISOString();
                return map;
            }
            throw new Error('Dreamer delta output missing required fields (node_changes, cluster_changes, bridge_changes)');
        }

        const merged = mergeDelta(parsed, previousMap);

        // Compact if the merged map exceeds budget
        const MAX_MAP_TOKENS = 120000; // ~480K chars — leaves room for growth
        return compactMap(merged, MAX_MAP_TOKENS);
    } else {
        // FULL MODE: use the output directly (original behavior)
        if (!parsed.meta || !parsed.nodes || !Array.isArray(parsed.nodes)) {
            throw new Error('Dreamer output missing required fields (meta, nodes)');
        }

        parsed.meta.version = '3.0';
        parsed.meta.generated_at = new Date().toISOString();
        // First build — everything is new. Count node ids that actually
        // resolve so the counts stay honest.
        const ids = new Set(parsed.nodes.map(n => n.id));
        let edges = 0;
        for (const n of parsed.nodes) {
            for (const c of n.connections || []) if (ids.has(c)) edges++;
        }
        parsed.meta.activity = {
            nodes_added: parsed.nodes.length,
            nodes_updated: 0,
            bridges_added: (parsed.bridges || []).length,
            bridges_removed: 0,
            clusters_added: (parsed.clusters || []).length,
            clusters_updated: 0,
            edges_added: edges
        };
        return parsed;
    }
}

// ─── Phase 2b: Serendipity Injection ───
// Post-dream stochastic "sauce" — expands wildcards with random dormant nodes,
// applies small score jitter to mid-tier nodes, and tags everything so the
// consumer LLM knows what was surfaced randomly vs. by score.
//
// This runs AFTER the LLM produces its deterministic map. The LLM's structural
// decisions (clusters, bridges, node states) are preserved — we only add noise
// to what gets *surfaced*, not to the topology itself.

// Seeded PRNG (mulberry32) — reproducible when seed is set, true random otherwise
function createRng(seed) {
    const s = seed ?? Math.floor(Math.random() * 0xFFFFFFFF);
    let a = s >>> 0;
    return function () {
        a |= 0; a = a + 0x6D2B79F5 | 0;
        let t = Math.imul(a ^ a >>> 15, 1 | a);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}

function applySerendipity(map, allMemories, previousMap, config) {
    if (!config || config.enabled === false) {
        return { injected: 0, resurfaced: 0, jittered: 0, floored: 0, seed: null };
    }

    const rng = createRng(config.seed);
    const stats = { injected: 0, resurfaced: 0, jittered: 0, floored: 0, seed: config.seed };
    const nodes = map.nodes || [];
    if (nodes.length === 0) return stats;

    // --- Score Floor Enforcement (deterministic, not random) ---
    // No valid memory should sit at 0.0. Clamp anything below floor up to floor.
    // This is the "gradual fade" guarantee — memories fade to dormant (0.15),
    // never to dead (0.0). The dreamer prompt asks for this, but LLMs don't
    // always comply, so we enforce it structurally.
    const scoreFloor = config.scoreFloor ?? 0.15;
    for (const n of nodes) {
        if (n.state === 'title') continue; // title nodes omit score, skip
        const s = n.score ?? scoreFloor;
        if (s < scoreFloor) {
            n.score = scoreFloor;
            stats.floored++;
        }
    }

    // Build a lookup of how many cycles each node has gone untouched.
    // We approximate "untouched cycles" via consecutive_decay from momentum,
    // which the dreamer already tracks. Nodes with high consecutive_decay
    // are candidates for resurface decay.
    const existingWildcardIds = new Set((map.wildcards || []).map(w => w.id));

    // --- Resurface Decay: inject stale nodes that haven't surfaced in a while ---
    const resurfaceThreshold = config.resurfaceThresholdCycles ?? 5;
    const resurfaceChance = config.resurfaceChance ?? 0.3;
    const staleCandidates = nodes.filter(n =>
        n.state !== 'title' &&
        !existingWildcardIds.has(n.id) &&
        (n.momentum?.consecutive_decay ?? 0) >= resurfaceThreshold
    );

    const resurfaced = [];
    for (const n of staleCandidates) {
        if (rng() < resurfaceChance) {
            resurfaced.push(n);
            existingWildcardIds.add(n.id);
            // Gradual nudge: bump resurfaced nodes up slightly so they're not
            // stuck at floor. Don't reset to baseline — just lift toward it.
            const current = n.score ?? scoreFloor;
            n.score = Math.min(0.35, current + 0.10);
        }
    }

    // --- Wildcard Boost: add random dormant/low-score nodes ---
    const boostCount = config.wildcardBoost ?? 3;
    // Pool is now "below baseline" rather than "below 0.5" — we want the
    // genuinely dormant nodes, not mid-tier ones.
    const pool = nodes.filter(n =>
        n.state !== 'title' &&
        !existingWildcardIds.has(n.id) &&
        (n.score ?? scoreFloor) < 0.35
    );

    // Fisher-Yates partial shuffle for random selection
    const boosted = [];
    for (let i = 0; i < boostCount && pool.length > 0; i++) {
        const idx = Math.floor(rng() * pool.length);
        const picked = pool.splice(idx, 1)[0];
        boosted.push(picked);
        existingWildcardIds.add(picked.id);
    }

    // Merge new wildcards into the map
    if (!map.wildcards) map.wildcards = [];
    for (const n of [...resurfaced, ...boosted]) {
        const isResurface = resurfaced.includes(n);
        map.wildcards.push({
            id: n.id,
            summary: n.summary || `(score ${n.score?.toFixed(2)})`,
            reason: isResurface ? 'resurface' : 'serendipity',
            tag: '✨'
        });
        stats.injected++;
        if (isResurface) stats.resurfaced++;
    }

    // --- Score Jitter: gentle stochastic breathing on non-extreme nodes ---
    // Applies to everything between floor and 0.8 — dormant, mid-tier, and
    // semi-important nodes all get slight variation. Only the top tier (0.8+)
    // is held stable, and title-only nodes are skipped (no score field).
    // This creates the "alive" feeling — scores drift slightly each cycle
    // rather than sitting frozen.
    const jitter = config.scoreJitter ?? 0.05;
    const jitterCeiling = config.jitterCeiling ?? 0.80;
    if (jitter > 0) {
        for (const n of nodes) {
            if (n.state === 'title') continue;
            const s = n.score ?? scoreFloor;
            if (s >= scoreFloor && s <= jitterCeiling) {
                const delta = (rng() - 0.5) * 2 * jitter; // ±jitter
                n.score = Math.max(scoreFloor, Math.min(jitterCeiling, s + delta));
                stats.jittered++;
            }
        }
    }

    // Tag the map so consumers know serendipity was applied
    map.meta.serendipity = {
        applied: true,
        seed: stats.seed,
        injected: stats.injected,
        resurfaced: stats.resurfaced,
        jittered: stats.jittered,
        floored: stats.floored
    };

    return stats;
}

// ─── Full Pipeline ───

// One pipeline per owner at a time; different owners may dream in parallel.
async function runPipeline(owner, force = false, onProgress = null) {
    const tag = `Dream[${owner}]`;
    if (runningOwners.has(owner)) {
        logger.info(`[Dreaming] Pipeline already running for ${owner}, skipping`, null, tag);
        return { skipped: true, reason: 'already_running' };
    }
    const scope = await memoryAgent.forOwner(owner);
    const paths = ownerPaths(scope.mapPath);

    // Check freshness (skip if < 30min old unless forced)
    const existingMap = loadJson(paths.mapPath, null);
    if (!force && existingMap?.meta?.generated_at) {
        const age = Date.now() - new Date(existingMap.meta.generated_at).getTime();
        if (age < 30 * 60 * 1000) {
            logger.info('[Dreaming] Map is fresh (< 30min), skipping', null, tag);
            return { skipped: true, reason: 'fresh', age_minutes: Math.round(age / 60000) };
        }
    }

    onProgress?.(5, 'Starting dream pipeline...');

    runningOwners.add(owner);
    const startTime = Date.now();

    try {
        // Get memories from the memory agent (nDB-backed: async iter()).
        const iterMemories = scope.memories.iter;
        if (typeof iterMemories !== 'function') {
            logger.warn('[Dreaming] Memory agent exposes no memories.iter() — dreaming disabled', null, tag);
            return { skipped: true, reason: 'memory_iter_unavailable' };
        }
        const allMemories = await iterMemories();
        if (!allMemories || allMemories.length === 0) {
            logger.info('[Dreaming] No memories to dream on', null, tag);
            return { skipped: true, reason: 'no_memories' };
        }

        const contextBudget = agentConfig.contextBudget || 800000; // ~800K tokens

        // Stale-node pruning — BEFORE the between pre-pass and the dreamer
        // call, so neither ever sees nodes of forgotten memories.
        if (existingMap) {
            const liveIds = new Set(allMemories.map(m => m.id));
            pruneDeadNodes(existingMap, liveIds);
        }

        // Determine "recent" = memories newer than last dream
        const lastDreamTime = existingMap?.meta?.generated_at;
        const recentMemories = lastDreamTime
            ? allMemories.filter(m => m.timestamp > lastDreamTime)
            : allMemories.slice(-50); // First run: last 50 as "recent"

        logger.info(`[Dreaming] Starting pipeline: ${allMemories.length} total, ${recentMemories.length} recent`, null, tag);
        onProgress?.(10, `Loaded ${allMemories.length} memories (${recentMemories.length} recent)`);

        // Phase 1: Distillation
        const previousDistillate = loadJson(paths.distillatePath, null);

        // If nothing has changed since the last distillation AND there are no
        // new memories since the last dream, the existing map is still current.
        // Skip the expensive dreamer call rather than regenerating an identical map.
        const snapshot = {};
        for (const m of allMemories) snapshot[m.id] = m.timestamp;
        const snapshotUnchanged = previousDistillate?.meta?.snapshot &&
            Object.keys(snapshot).length === Object.keys(previousDistillate.meta.snapshot).length &&
            Object.entries(snapshot).every(([id, ts]) => previousDistillate.meta.snapshot[id] === ts);

        if (recentMemories.length === 0 && snapshotUnchanged) {
            logger.info('[Dreaming] No new memories and no memory changes since last dream; skipping regeneration', null, tag);
            return { skipped: true, reason: 'no_changes_since_last_dream' };
        }

        const { content: distillate, stats: distillateStats } = await distill(allMemories, previousDistillate, contextBudget);
        onProgress?.(40, `Phase 1 complete: distilled ${distillateStats.distilled_chunks} chunks from ${distillateStats.total_memories} memories`);

        // Save distillate cache with snapshot of memory timestamps
        saveJson(paths.distillatePath, {
            meta: {
                generated_at: new Date().toISOString(),
                total_memories: distillateStats.total_memories,
                distilled_chunks: distillateStats.distilled_chunks,
                snapshot
            },
            content: distillate
        });

        // Phase 2: Dreaming
        // Between pre-pass (spec: pre-segregation). Enforce invariants on the
        // previous map BEFORE the dreamer sees it, so it tends within a held
        // boundary instead of fighting one — and never gets the chance to
        // dissolve the region.
        enforceBetween(existingMap, allMemories);
        onProgress?.(45, 'Phase 2: Dreaming (building knowledge map)...');
        const map = await dream(distillate, recentMemories, existingMap, contextBudget);
        onProgress?.(75, 'Phase 2 complete: map built');

        // Phase 2b: Serendipity Injection (stochastic wildcard boost + score jitter)
        onProgress?.(80, 'Phase 2b: Injecting serendipity...');
        const serendipityStats = applySerendipity(map, allMemories, existingMap, agentConfig.serendipity);
        if (serendipityStats.injected > 0 || serendipityStats.jittered > 0 || serendipityStats.floored > 0) {
            logger.info(`[Dreaming] Serendipity: ${serendipityStats.floored} floored, +${serendipityStats.injected} wildcards (${serendipityStats.resurfaced} resurfaced), ${serendipityStats.jittered} jittered`, null, tag);
        }

        // Attach distillate stats
        map.meta.distillate_stats = distillateStats;

        // Coverage cutoff: timestamp of the dream run itself.
        // Memories created after this moment were not yet included in the map.
        // Using the dream run time (rather than the newest memory timestamp)
        // prevents the false impression that recent memories are unmapped when
        // the memory bank has simply not changed since the last dream.
        map.meta.coverage_cutoff = new Date().toISOString();

        // Ensure recall directive
        if (!map.recall_directive) {
            map.recall_directive = `Memories created or updated after ${map.meta.coverage_cutoff} are not reflected in this map. Use memory_recall for recent context.`;
        }

        // Between post-pass (spec: validation backstop). The VALIDATED map is
        // what gets persisted and fed back as the previous map next cycle —
        // no correction drift. Runs after serendipity and any compaction so
        // invariants hold on the final artifact (e.g. compactMap can demote
        // between nodes to title state; the floor rebuilds them).
        const betweenStats = enforceBetween(map, allMemories);
        if (betweenStats.locked > 0) {
            logger.info(`[Dreaming] Between: ${betweenStats.locked} nodes locked in reserved cluster, ${betweenStats.repaired} invariant repairs`, null, tag);
        }

        // No dream-entry write (#66, revises spec decision #3): the gate could
        // not hold — a map above its compactMap budget compresses every run
        // and a living map forms edges every run, so it fired ~every cycle
        // and flooded the-between with telemetry again (same failure class as
        // #24). The tending record stays in meta.activity + the run log; the
        //-between holds seat entries only.
        pruneConnections(map);

        // Phase 3: Save
        onProgress?.(92, 'Phase 3: Saving map...');
        rotateBackup(paths);
        saveJson(paths.mapPath, map);
        const duration = ((Date.now() - startTime) / 1000).toFixed(1);
        onProgress?.(100, `Dream complete in ${duration}s: ${map.clusters?.length || 0} clusters, ${map.nodes?.length || 0} nodes`);

        const summary = {
            generated: true,
            duration_seconds: parseFloat(duration),
            total_memories: allMemories.length,
            recent_memories: recentMemories.length,
            clusters: map.clusters?.length || 0,
            bridges: map.bridges?.length || 0,
            nodes: map.nodes?.length || 0,
            wildcards: map.wildcards?.length || 0,
            delta: map.meta?.delta || {},
            serendipity: serendipityStats,
            cache_hit_ratio: distillateStats.cache_hit_ratio,
            reflection: map.meta?.dreamer_reflection?.substring(0, 200)
        };

        logger.info(`[Dreaming] Pipeline complete in ${duration}s: ${summary.clusters} clusters, ${summary.bridges} bridges, ${summary.nodes} nodes`, null, tag);
        return summary;

    } catch (err) {
        logger.error('[Dreaming] Pipeline failed', err, null, tag);
        return { error: err.message };
    } finally {
        runningOwners.delete(owner);
    }
}

// ─── Scheduler ───

function scheduleRun(owner, force = false) {
    runPipeline(owner, force).then(result => {
        if (result?.skipped) logger.info(`[Dreaming] [${owner}] skipped: ${result.reason}`, null, 'Dream');
    }).catch(err => logger.error(`[Dreaming] [${owner}] pipeline crashed`, err, null, 'Dream'));
}

function startScheduler(intervalMinutes) {
    if (scheduler) clearInterval(scheduler);
    const ms = (intervalMinutes || 60) * 60 * 1000;
    logger.info(`[Dreaming] Scheduler started: every ${intervalMinutes || 60} minutes`, null, 'Dream');
    scheduler = setInterval(() => {
        for (const owner of memoryAgent.owners()) scheduleRun(owner, false);
    }, ms);
}

// ─── Agent Interface ───

export async function init(context) {
    gateway = context.gateway;
    prompts = context.prompts;
    agentConfig = context.config?.agents?.dreaming || {};
    memoryAgent = context.agents?.get('memory');

    if (!memoryAgent || typeof memoryAgent.owners !== 'function' || typeof memoryAgent.forOwner !== 'function' || typeof memoryAgent.resolveOwner !== 'function') {
    logger.warn('[Dreaming] Memory agent exposes no per-owner banks (owners/forOwner/resolveOwner) — dreaming disabled', null, 'Dream');
        return {};
    }

    const config = context.config?.agents?.dreaming || {};
    const autoStart = config.autoStart !== false; // default true

    if (autoStart) {
        // Always run on startup
        logger.info(`[Dreaming] Running initial dream on startup for ${memoryAgent.owners().join(', ')}`, null, 'Dream');
        setTimeout(() => { for (const owner of memoryAgent.owners()) scheduleRun(owner, true); }, 10000);
        startScheduler(config.intervalMinutes || 60);
    }

    return {};
}

export async function shutdown() {
    if (scheduler) clearInterval(scheduler);
}

// ─── Tool Handlers ───

// Resolves the calling owner through the memory agent, which owns the
// normalization and the default for calls that carry none. A memory.store
// with the same (absent) owner lands in that same bank.
async function dreamOwner(context) {
    return memoryAgent.resolveOwner(context?.owner);
}

export async function dream_generate(args, context) {
    const { force = false } = args;
    const owner = await dreamOwner(context);
    const pr = createProgressReporter(context?.progress);
    const result = await runPipeline(owner, force, (msg, pct) => pr.set(msg, pct));

    if (result.skipped) {
        pr.done(`Dream skipped: ${result.reason}`);
        return { content: [{ type: 'text', text: `Dream skipped: ${result.reason}` }] };
    }
    if (result.error) {
        pr.done('Dream failed');
        return { content: [{ type: 'text', text: `Dream failed: ${result.error}` }], isError: true };
    }

    const lines = [
        `✓ Dream complete in ${result.duration_seconds}s`,
        `  Memories: ${result.total_memories} total, ${result.recent_memories} recent`,
        `  Map: ${result.clusters} clusters, ${result.bridges} bridges, ${result.nodes} nodes, ${result.wildcards} wildcards`,
        `  Cache hit: ${(result.cache_hit_ratio * 100).toFixed(0)}%`,
    ];

    const delta = result.delta || {};
    const deltaParts = [];
    if (delta.promoted?.length) deltaParts.push(`${delta.promoted.length} promoted`);
    if (delta.demoted?.length) deltaParts.push(`${delta.demoted.length} demoted`);
    if (delta.compressed_to_summary?.length) deltaParts.push(`${delta.compressed_to_summary.length} → summary`);
    if (delta.compressed_to_title?.length) deltaParts.push(`${delta.compressed_to_title.length} → title`);
    if (deltaParts.length) lines.push(`  Delta: ${deltaParts.join(', ')}`);

    if (result.serendipity && (result.serendipity.injected > 0 || result.serendipity.jittered > 0 || result.serendipity.floored > 0)) {
        const parts = [];
        if (result.serendipity.floored > 0) parts.push(`${result.serendipity.floored} floored→0.15`);
        if (result.serendipity.injected > 0) parts.push(`+${result.serendipity.injected} wildcards (${result.serendipity.resurfaced} resurfaced)`);
        if (result.serendipity.jittered > 0) parts.push(`${result.serendipity.jittered} jittered`);
        lines.push(`  Serendipity: ${parts.join(', ')}${result.serendipity.seed !== null && result.serendipity.seed !== undefined ? ` [seed:${result.serendipity.seed}]` : ''}`);
    }

    if (result.reflection) lines.push(`  Reflection: ${result.reflection}`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
}

export async function dream_status(args, context) {
    const owner = await dreamOwner(context);
    const scope = await memoryAgent.forOwner(owner);
    const paths = ownerPaths(scope.mapPath);
    const map = loadJson(paths.mapPath, null);
    const distillate = loadJson(paths.distillatePath, null);
    const config = context.config?.agents?.dreaming || {};

    const lines = ['Dreaming System Status', ''];

    if (map) {
        const age = Date.now() - new Date(map.meta.generated_at).getTime();
        const ageMin = Math.round(age / 60000);
        lines.push(`Map: ${ageMin}min old (${map.nodes?.length || 0} nodes, ${map.clusters?.length || 0} clusters)`);
        lines.push(`Generated: ${map.meta.generated_at}`);
        lines.push(`Coverage cutoff: ${map.meta.coverage_cutoff || 'unknown'}`);
    } else {
        lines.push('Map: not yet generated');
    }

    if (distillate) {
        lines.push(`Distillate: cached (${distillate.meta?.total_memories || '?'} memories, ${distillate.meta?.distilled_chunks || '?'} chunks)`);
    } else {
        lines.push('Distillate: not yet cached');
    }

    lines.push(`Owner: ${owner}`);
    lines.push(`Pipeline: ${runningOwners.has(owner) ? 'RUNNING' : 'idle'}`);
    lines.push(`Interval: ${config.intervalMinutes || 60} minutes`);
    lines.push(`Context budget: ${(config.contextBudget || 800000).toLocaleString()} tokens`);

    const memCount = await scope.memories.count();
    lines.push(`Memory bank: ${memCount} memories`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
}

export async function dream_inject(args, context) {
    const { format = 'prompt' } = args;
    const owner = await dreamOwner(context);
    const map = loadJson(ownerPaths((await memoryAgent.forOwner(owner)).mapPath).mapPath, null);

    if (!map) {
        return { content: [{ type: 'text', text: 'No dream map available. Run dream_generate first.' }] };
    }

    if (format === 'json') {
        return { content: [{ type: 'text', text: JSON.stringify(map, null, 2) }] };
    }

    // Format for system prompt injection
    const lines = [
        `[MEMORY MAP v3.0 — generated ${map.meta.generated_at}]`,
        `Coverage cutoff: ${map.meta.coverage_cutoff}`,
        '',
    ];

    // Clusters summary
    if (map.clusters?.length) {
        lines.push('## Clusters');
        for (const c of map.clusters) {
            const hub = map.nodes?.find(n => n.id === c.hub_id);
            lines.push(`- ${c.name} (${c.id}): ${c.desc} [hub: #${c.hub_id}${hub ? ` score:${hub.score?.toFixed(2)}` : ''}]`);
        }
        lines.push('');
    }

    // Bridges
    if (map.bridges?.length) {
        lines.push('## Cross-Cluster Bridges');
        for (const b of map.bridges) {
            lines.push(`- #${b.from_id} ↔ #${b.to_id}: ${b.reason}`);
        }
        lines.push('');
    }

    // Nodes by cluster (compact)
    if (map.nodes?.length) {
        lines.push('## Nodes');
        const byCluster = {};
        const unclustered = [];
        for (const n of map.nodes) {
            if (n.cluster_id) {
                (byCluster[n.cluster_id] ??= []).push(n);
            } else {
                unclustered.push(n);
            }
        }
        for (const [cid, nodes] of Object.entries(byCluster)) {
            const cluster = map.clusters?.find(c => c.id === cid);
            lines.push(`[${cluster?.name || cid}]`);
            for (const n of nodes) {
                if (n.state === 'title') {
                    lines.push(`  #${n.id} [${n.category}] (title-only)`);
                } else if (n.state === 'summary') {
                    lines.push(`  #${n.id} [${n.category}] ${n.summary} (score:${n.score?.toFixed(2)})`);
                } else {
                    const bridge = n.is_bridge ? ' ★bridge' : '';
                    const type = n.type ? ` ${n.type}` : '';
                    lines.push(`  #${n.id}${type} [${n.category}] ${n.summary} (score:${n.score?.toFixed(2)}${bridge}) → [${(n.connections || []).join(',')}]`);
                }
            }
        }
        if (unclustered.length) {
            lines.push('[unclustered]');
            for (const n of unclustered) {
                lines.push(`  #${n.id} [${n.category}] ${n.summary || '(title-only)'}`);
            }
        }
        lines.push('');
    }

    // Wildcards
    if (map.wildcards?.length) {
        const hasSerendipity = map.wildcards.some(w => w.reason === 'serendipity' || w.reason === 'resurface');
        lines.push('## Wildcards (mental drift)');
        if (hasSerendipity) {
            lines.push('⚠ Some entries below (✨) were surfaced STOCHASTICALLY, not by importance score. Do NOT dismiss them on score alone — assess whether they connect to the current task. Random surfacing is deliberate.');
        }
        for (const w of map.wildcards) {
            const tag = w.tag || (w.reason === 'serendipity' || w.reason === 'resurface' ? '✨' : '');
            lines.push(`- ${tag} #${w.id}: ${w.summary} (${w.reason})`);
        }
        lines.push('');
    }

    // Reflection
    if (map.meta?.dreamer_reflection) {
        lines.push(`## Dreamer Reflection: ${map.meta.dreamer_reflection}`);
        lines.push('');
    }

    // Recall directive
    lines.push(map.recall_directive || `DIRECTIVE: Memories after ${map.meta.coverage_cutoff} are not in this map. Use memory_recall for recent context.`);

    return { content: [{ type: 'text', text: lines.join('\n') }] };
}
