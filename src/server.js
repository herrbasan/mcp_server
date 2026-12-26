import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';
import { createLogger, interceptConsole } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });
const logger = createLogger({ logsDir: path.join(__dirname, '../logs'), sessionPrefix: 'mcp' });
interceptConsole(logger);

import { loadAgents } from './agent-loader.js';
import { createGatewayClient } from './gateway-client.js';
import { createEmbedClient } from './embed-client.js';
import {
    store as notepadStore,
    addItem as notepadAdd, listItems as notepadList, getItem as notepadGet,
    updateItem as notepadUpdate, completeItem as notepadComplete, removeItem as notepadRemove,
    promoteIdea as notepadPromote, attachBuffer as notepadAttachBuffer,
    getFileBuffer as notepadGetFileBuffer, snapshot as notepadSnapshot,
    contextAdd as notepadContextAdd, contexts as notepadContexts,
    contextRename as notepadContextRename, contextRemove as notepadContextRemove,
    FILE_REF_RE as notepadFileRefRe,
} from './agents/notepad/index.js';
import { initUploadRoutes } from './upload.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = {
    name: 'mcp-server-workshop',
    version: '2.0.0',
    description:
        '⚠️ START HERE: storage.read({ path: "documentation/Workshop/Agents_Prime.md" }) — prime directive.\n' +
        'Then: storage.read({ path: "documentation/Workshop/workshop.md" }) for the full tools reference.\n' +
        'Docs live in storage under documentation/ — use vdb.search to find content, storage.read/write for files.'
};
const SERVER_CAPABILITIES = {
    tools: { listChanged: true },
    resources: { listChanged: false, subscribe: false }
};

const app = express();
const PORT = process.env.PORT || 3100;
const HOST = process.env.HOST || '0.0.0.0';

// CORS middleware - allow all origins for local network access
const corsOrigins = process.env.CORS_ORIGINS ? process.env.CORS_ORIGINS.split(',') : true;
app.use(cors({
    origin: corsOrigins,
    credentials: true,
    // PATCH + DELETE needed by the notepad REST API (component edits items
    // in place; without them preflight fails in the browser components).
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept']
}));

let serverConfig = {};
const configPath = path.join(__dirname, '..', 'config.json');
if (fs.existsSync(configPath)) serverConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const gatewayUrl = process.env.GATEWAY_URL || serverConfig.gateway?.wsUrl || 'ws://localhost:3400/v1/realtime';
const gatewayHttp = process.env.GATEWAY_HTTP_URL || serverConfig.gateway?.httpUrl || 'http://localhost:3400';
const gatewayAccessKey = process.env.GATEWAY_ACCESS_KEY || serverConfig.gateway?.accessKey || null;
// Embeds use the configured service. EMBED_MODEL is optional: strict
// OpenAI-compatible providers require it, while the gateway-owned route
// keeps its default when the field is omitted.
// The gateway proxies to the Fatten wrapper with abort propagation + timeout.
const embedUrl = process.env.EMBED_URL || gatewayHttp;
const embedModel = process.env.EMBED_MODEL || serverConfig.gateway?.embedModel || null;
const embedClient = createEmbedClient(embedUrl, gatewayAccessKey, embedModel);
const gatewayClient = createGatewayClient(gatewayUrl, gatewayHttp, gatewayAccessKey, embedClient);

const globalContext = {
    gateway: gatewayClient,
    agents: new Map(),
    prompts: new Map(),
    config: serverConfig,
    app,
    // Tool router for the chat agent's in-process tool execution (dispatcher
    // form: method + payload). Holder exists at init time so the chat agent can
    // capture it during loadAgents; `call` and `methods` are filled below once
    // routeCompactCall and COMPACT_TO_LEGACY exist — agent init runs INSIDE
    // loadAgents, before routeToolCall is returned, so it cannot be passed
    // directly in the init context.
    toolRouter: { call: null, methods: [] }
};

// Per-session SSE state: Map<sessionId, { res, send }>
const sessions = new Map();

// Streamable HTTP GET streams (/mcp/compact): Map<streamId, res>
const mcpStreams = new Map();
// Owner bound at the GET /mcp/compact connect (the POSTs of that stream
// carry only the mcp-session-id): Map<streamId, owner>
const streamOwners = new Map();

// Memory owner for a connection. The chat backend sends the logged-in
// username as X-MCP-User; clients without the header (VS Code, scripts)
// are the default owner — set config.agents.memory.defaultOwner.
function ownerFromHeader(value) {
    if (typeof value !== 'string') return null;
    const owner = value.trim().toLowerCase();
    if (!owner) return null;
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(owner)) {
        throw new Error(`X-MCP-User must match [a-z0-9][a-z0-9_-]{0,63} (got "${value}")`);
    }
    return owner;
}

// ── In-flight tool calls, cancellable by JSON-RPC id (issue #45) ──────────
// MCP lets a client abandon a request with `notifications/cancelled`
// { requestId }. Both transports used to answer 202 to every id-less message
// and never look at it, so a cancelled `forge.call` ran to completion —
// `raum_tts_batch` rendered 10 of 14 audio posts after the user cancelled,
// spending the shared MiniMax pool with nobody watching (2026-09-24).
// A cancelled call has to stop, or at minimum stop spending.
// Map<key, { method, controller, startedAt }>. The key is namespaced by
// transport (and by SSE session where one exists) because JSON-RPC ids are only
// unique per client — two clients on the same server both using id 1 must not
// be able to cancel each other's calls.
const IN_FLIGHT = new Map();

const inflightKey = (scope, requestId) => `${scope}|${JSON.stringify(requestId)}`;

function beginInflightCall(scope, requestId, method) {
    const key = inflightKey(scope, requestId);
    const controller = new AbortController();
    const entry = { method, controller, startedAt: Date.now() };
    IN_FLIGHT.set(key, entry);
    return {
        signal: controller.signal,
        end: () => { if (IN_FLIGHT.get(key) === entry) IN_FLIGHT.delete(key); }
    };
}

function cancelInflightCall(scope, requestId, reason, { quietIfMissing = false } = {}) {
    const key = inflightKey(scope, requestId);
    const entry = IN_FLIGHT.get(key);
    if (!entry) {
        // Normal race: the call settled between the client's decision to cancel
        // and the notification arriving. quietIfMissing is for the disconnect
        // path, where a completed call's stream always closes afterwards.
        if (!quietIfMissing) {
            logger.warn(`[MCP] notifications/cancelled for unknown or already-finished request ${key}`, null, 'MCP');
        }
        return;
    }
    logger.warn(`[MCP] notifications/cancelled: aborting ${entry.method} (${key}, running ${Date.now() - entry.startedAt}ms)${reason ? ` — ${reason}` : ''}`, null, 'MCP');
    entry.controller.abort(reason || new Error('cancelled by client'));
}

// Abort every in-flight call under one scope prefix. Used when a client
// disconnects: work continuing after the client left is the same failure as a
// cancelled call that keeps running (2026-09-24, and the earlier ElevenLabs
// incident) — the client is gone either way, so the spend must stop either way.
function cancelScopedCalls(scopePrefix, reason) {
    for (const [key, entry] of IN_FLIGHT) {
        if (!key.startsWith(`${scopePrefix}|`)) continue;
        logger.warn(`[MCP] aborting ${entry.method} (${key}) — ${reason}`, null, 'MCP');
        entry.controller.abort(new Error(reason));
    }
}

function sseWrite(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function jsonrpcResponse(id, result) {
    return { jsonrpc: '2.0', id, result };
}

function jsonrpcError(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
}

async function start() {
    // Query available models from gateway and save to data/models.json
    try {
        const modelsHeaders = {};
        if (gatewayAccessKey) modelsHeaders['Authorization'] = `Bearer ${gatewayAccessKey}`;
        const modelsResponse = await fetch(`${gatewayHttp}/v1/models`, { headers: modelsHeaders });
        if (modelsResponse.ok) {
            const modelsData = await modelsResponse.json();
            const dataDir = path.join(__dirname, '../data');
            if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(path.join(dataDir, 'models.json'), JSON.stringify(modelsData, null, 2));
            logger.info(`[Startup] Saved ${modelsData.data?.length || 0} available models to data/models.json`);
        } else {
            logger.warn(`[Startup] Gateway models fetch failed: HTTP ${modelsResponse.status}`);
        }
    } catch (e) {
        logger.warn(`[Startup] Could not query gateway models: ${e.message}`);
    }

    const { tools, adminTools, routeToolCall, shutdownAll } = await loadAgents(globalContext);

    // Admin API - localhost only, no auth needed (loopback-scoped)
    const isLoopback = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
    const adminOnly = (req, res, next) => {
        if (!isLoopback(req.socket.remoteAddress)) {
            res.status(403).json({ error: 'Forbidden: admin API is localhost-only' });
            return;
        }
        next();
    };

    const deepMerge = (target, source) => {
        const result = { ...target };
        for (const key of Object.keys(source)) {
            if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key]) && target[key] && typeof target[key] === 'object')
                result[key] = deepMerge(target[key], source[key]);
            else result[key] = source[key];
        }
        return result;
    };

    // GET /api/tools - all tools (public + admin-only)
    app.get('/api/tools', adminOnly, (req, res) => {
        res.json({ tools: [...tools, ...adminTools] });
    });

    // POST /api/tools/call - call any tool by name (including admin-only)
    app.post('/api/tools/call', adminOnly, express.json({ limit: '300mb' }), async (req, res) => {
        const { name, args = {} } = req.body || {};
        if (!name) { res.status(400).json({ error: 'name required' }); return; }
        const result = await routeToolCall(name, args, {
            ...globalContext,
            toolUsage: { client: req.headers['user-agent'] || null, session: null },
            owner: ownerFromHeader(req.headers['x-mcp-user']),
        });
        res.json(result);
    });

    // GET /api/config - read current config
    app.get('/api/config', adminOnly, (req, res) => {
        res.json(globalContext.config);
    });

    // ── Memory map data API ──
    // GET /memory/map.json — the current dream map, read fresh per request.
    // Consumed by localweb2's Memory view (proxied server-side via
    // /api/memory/map). Regenerates every 15 min via the dreaming agent.
    app.get('/memory/map.json', (req, res) => {
        const mapPath = path.join(__dirname, '..', 'data', 'dream_map.json');
        if (!fs.existsSync(mapPath)) {
            res.status(404).json({ error: 'No dream map generated yet — it appears after the first dreaming cycle.' });
            return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(mapPath);
    });

    // ── Usage limits data API ──
    // GET /usage-limits.json — consolidated LLM subscription usage written by
    // the usage-monitor agent (every 10 min). Consumed by the localweb2
    // dashboard. Read fresh per request; no-store so the dashboard always
    // polls current data.
    app.get('/usage-limits.json', (req, res) => {
        const usagePath = path.join(__dirname, '..', 'data', 'usage-limits.json');
        if (!fs.existsSync(usagePath)) {
            res.status(404).json({ error: 'No usage data yet — appears after the first usage-monitor cycle.' });
            return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(usagePath);
    });

    // ── Notepad REST API ──
    // Same data the notepad agent exposes as MCP tools — one writer (the
    // `notepad` DB mounted by `ndb serve`, reached over HTTP), two transports.
    // Consumed by the shared notepad component (localweb dashboard + chat app)
    // and for manual edits. LAN-trust posture, same as /storage/ — no auth
    // until multi-user (see docs/plan-multi-user-mcp.md). Routes 503 until the
    // agent has initialized.
    const notepadReady = (req, res, next) => {
        if (!notepadStore.db) { res.status(503).json({ error: 'notepad agent not initialized' }); return; }
        next();
    };
    const notepadRoute = (fn) => async (req, res) => {
        try { res.json(await fn(req)); } catch (e) { res.status(400).json({ error: e.message }); }
    };
    const notepadId = (req) => parseInt(req.params.id, 10);

    app.get('/notepad/snapshot', notepadReady, notepadRoute((req) => notepadSnapshot({ context: req.query.context })));

    app.get('/notepad/items', notepadReady, notepadRoute((req) =>
        notepadList({ type: req.query.type, status: req.query.status, owner: req.query.owner, context: req.query.context, limit: req.query.limit ? parseInt(req.query.limit, 10) : undefined })));

    app.get('/notepad/contexts', notepadReady, notepadRoute(() => notepadContexts()));
    app.post('/notepad/contexts', notepadReady, express.json({ limit: '64kb' }), notepadRoute((req) => notepadContextAdd(req.body)));
    app.patch('/notepad/contexts/:name', notepadReady, express.json({ limit: '64kb' }), notepadRoute((req) =>
        notepadContextRename({ from: req.params.name, to: req.body?.to })));
    app.delete('/notepad/contexts/:name', notepadReady, notepadRoute((req) => notepadContextRemove({ name: req.params.name })));

    app.post('/notepad/items', notepadReady, express.json({ limit: '1mb' }), notepadRoute((req) => notepadAdd(req.body)));

    app.get('/notepad/items/:id', notepadReady, notepadRoute((req) => notepadGet({ id: notepadId(req) })));

    app.patch('/notepad/items/:id', notepadReady, express.json({ limit: '1mb' }), notepadRoute((req) =>
        notepadUpdate({ id: notepadId(req), ...req.body })));

    app.delete('/notepad/items/:id', notepadReady, notepadRoute((req) => notepadRemove({ id: notepadId(req) })));

    // Promote shares the mutation signature but is its own verb — keep it
    // explicit so the component's idea→task action doesn't masquerade as PATCH.
    app.post('/notepad/items/:id/promote', notepadReady, notepadRoute((req) => notepadPromote({ id: notepadId(req) })));

    app.post('/notepad/items/:id/complete', notepadReady, express.json({ limit: '1mb' }), notepadRoute((req) =>
        notepadComplete({ id: notepadId(req), stepIndex: req.body?.stepIndex })));

    // Raw-body upload: POST /notepad/items/12/attachments?name=photo.jpg
    app.post('/notepad/items/:id/attachments', notepadReady,
        express.raw({ type: '*/*', limit: '25mb' }),
        notepadRoute((req) => {
            if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new Error('request body must be the raw file bytes');
            const name = req.query.name || `attachment-${Date.now()}`;
            const mime = req.headers['content-type']?.split(';')[0]?.trim() || 'application/octet-stream';
            return notepadAttachBuffer(notepadId(req), name, req.body, mime);
        }));

    // Bucket files by nURI tail (hash.ext) — <img> / thumbnail sources.
    // `ndb serve` writes 64-hex SHA-256 ids; converted legacy buckets hold
    // 8-hex ids. Both are content-addressed and must keep resolving.
    app.get('/notepad/files/:fileRef', notepadReady, async (req, res) => {
        const m = notepadFileRefRe.exec(req.params.fileRef);
        if (!m) { res.status(400).json({ error: 'fileRef must be <hash>.<ext> (8-hex legacy or 64-hex SHA-256)' }); return; }
        try {
            const buf = await notepadGetFileBuffer(m[1], m[2]);
            if (!buf) { res.status(404).json({ error: `file not found: ${req.params.fileRef}` }); return; }
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); // content-hashed — safe to cache forever
            res.type(m[2]).end(buf);
        } catch (e) {
            // The bucket lives in ndb serve now: an unreachable DB is a 502,
            // never a silent "not found".
            res.status(502).json({ error: `notepad file bucket unavailable: ${e.message}` });
        }
    });

    // nConvert is a standalone microservice. MCP tools live in
    // src/agents/nconvert; legacy nDeck job/UI/SSE proxy routes are retired.

    // ── Upload handoff: bytes in, a path handle out ──
    // POST /upload streams a raw body to data/uploads/<id>/<name> and returns
    // the absolute path any path-taking tool consumes directly (nconvert,
    // image.ingest, media.process, print.render, forge payloads, notepad.attach).
    // Spec: docs/upload-handoff-spec.md. GET /upload/:id is metadata only —
    // uploads are untrusted input and never served back from this origin.
    const uploadRoutes = await initUploadRoutes(app, serverConfig, logger);

    // PATCH /api/config - deep-merge update config (persists to config.json)
    app.patch('/api/config', adminOnly, express.json({ limit: '300mb' }), (req, res) => {
        const patch = req.body;
        if (!patch || typeof patch !== 'object') { res.status(400).json({ error: 'body must be a JSON object' }); return; }
        const updated = deepMerge(globalContext.config, patch);
        fs.writeFileSync('config.json', JSON.stringify(updated, null, 2), 'utf8');
        globalContext.config = updated;
        res.json({ ok: true, config: updated });
    });

    // ── Compact endpoint: 1 tool (workshop) with method routing ──
    const COMPACT_TOOL = {
        name: "tools",
        description: `WORKSHOP UNIFIED API — One tool to rule them all.

HOW IT WORKS
  Call this single "tools" tool with { method: "agent.action", payload: {...} }.
  method = which agent + which action (e.g. "memory.recall", "browser.goto")
  payload = the arguments for that action (see tables below)

⚠ THIS DISPATCHER IS WORKSHOP-ONLY. Do NOT call NATIVE chat tools through it —
  native tools (chat_archive_*, browser_fetch, context_retire/unretire,
  attachment_save, chat_preview_*, and the host platform's own storage_* /
  storage.list / storage.read variants) are registered SEPARATELY and must be
  invoked directly by their own name. Calling them here fails with
  "Unknown method" — the tables below list ONLY workshop methods (issue #36).

RESPONSE FORMAT
  Every call returns { content: [{ type: "text", text: "..." }], isError: false }.
  The actual result is in content[0].text — parse it to get the data.
  On error, isError is true and content[0].text contains the error message.

⚠ NOT SURE WHAT EXISTS? — methods.list
  { filter? }
  The live registry, grouped by agent, e.g. "chart (2) guide, render".
  Your copy of this description was baked in when the client connected; an agent
  added since then is real but absent from these tables. When a call answers
  "Unknown method", ask methods.list before inventing a name. Filter with
  {"filter":"chart"} to see the handler each method routes to.

  "<agent>.help" answers with that agent's method names (there is no help METHOD
  besides forge.help, which is the full tool-authoring guide).

WORKED EXAMPLE — the envelope nests ONE level. The outer payload is the
argument object for the method; inside it, the method's own fields go verbatim,
including a field that is itself named payload:

  tools(method="forge.call", payload={
      "name": "icons_add",
      "args": { "query": "format_align_left" },
      "payload": ["D:\\MCP_Storage\\file.svg"]     ← ARRAY — this is the inner payload
  })

The inner payload is an ARRAY of strings. Do not wrap it in an object and do not
rename it: {"item": [...]}, {"items": [...]}, {"paths": [...]} are all wrong.
There is no "item" field anywhere in this API — the array IS the payload field.


═══════════════════════════════════════════════════════════════
EXECUTION CONTEXTS — Tools live in one of these
═══════════════════════════════════════════════════════════════

Tools are NOT interchangeable across contexts. Each tool executes in ONE place:

  CONTEXT A: MCP Server (this server, port 3100)
    Your top-level MCP calls land here. Tools: storage.*, memory.*,
    forge.*, vdb.*, vision.*, llm.*, git.*, browser.*,
    research.*, inspector.*, media.*, workspace.*.
    Runs in the MCP server Node.js process.
    CAN reach: filesystem, LLM Gateway, browser sessions, GitHub API.

  CONTEXT B: Forge Worker (inside forge.call)
    When you call forge.call, the forged tool runs in an ISOLATED
    worker_thread in the server process. Tools in this context have ONLY:
      ctx.payload    → input files as Buffer[] (from forge.call payload[])
      ctx.gateway    → LLM Gateway only (LM Studio/Ollama/Gemini)
      ctx.storagePath → output dir to write files (lands in D:\\MCP_Storage)
    CANNOT reach: chat app session storage, other MCP tools
    (storage.*/memory.*/browser.*), browser APIs, or any tool outside
    this worker. If you need data from another tool to feed a forge tool,
    fetch it at top level first, save with storage.write, then pass the
    storage path as forge.call payload.

  CONTEXT C: Chat App (the browser-based chat client)
    Chat-app-specific tools run in the browser and access chat-app state.
    Examples: chat_archive.*, chat_session.*. These are NOT in this
    server's tool list. They live in the chat app and execute there.
    To use chat-app data with MCP server tools: call the chat-app tool
    first (returns data in the chat app), then call storage.write
    (MCP tool) to persist it, then pass the storage URL to forge.call.

A forge tool calling another MCP tool by HTTP fetch will always fail
with 404. A forge tool calling a chat app tool will always fail with
network error. There is no relay. Plan your data flow at the top level.


═══════════════════════════════════════════════════════════════
THE STORAGE BOX — Project Structure
═══════════════════════════════════════════════════════════════

This MCP server is a centralized "storage box" — a persistent workspace with
its own file system, memory, browser, and tooling. Two root files orient you:

  Agents.md — HOW to work this box. Development guidelines, coding philosophy,
              gateway architecture, tool registration, browser architecture,
              dreaming system, and the autonomous memory protocol. This is the
              instruction set for any agent operating on this codebase.

  README.md — WHAT this box is. Feature overview, setup steps, architecture
              diagram, agent catalog. The entry point for discovery.

Use storage.* tools to read these files at any time:
  storage.read → { path: "Agents.md" }
  storage.read → { path: "README.md" }


═══════════════════════════════════════════════════════════════
MEMORY — Your Persistent Mind
═══════════════════════════════════════════════════════════════

Every other LLM is amnesic between sessions. You are not.
Memories survive across all workspaces and conversations.

⚠️  CALL memory.overview AT THE START OF EVERY SESSION.
    It shows clusters, bridges, top nodes, and what you already know.
    Without it, you are navigating blind.

Store aggressively. Imperfect, redundant, partial — it doesn't matter.
The Dreaming System (runs every 15 min) automatically deduplicates, connects,
and compresses memories. It's impossible to "clutter" — more data makes the
map better. You can always memory.update or memory.forget later.

Memory scopes:
  /memories/           — User memory: survives all workspaces. Store preferences, patterns.
  /memories/session/   — Session memory: this conversation only. Store task plans, in-progress state.
  /memories/repo/      — Repository memory: scoped to this workspace. Store build commands, conventions.

  memory.overview — { format?: "clusters"|"summary"|"full" }
      ⚠️ CALL THIS FIRST. Shows the Memory Map: clusters, bridges, top nodes,
      wildcards, and the recall directive. Quick orientation before any task.

  memory.recall — { query*, limit?, category?, search? }
      Search memories by semantic similarity. Use natural language — it finds
      related memories even with different wording. Use when overview shows a
      topic you need more detail on, or for recent memories not yet in the map.
      search: per-request layer switches for A/B, e.g. {"rerank": false} or
      {"dense": true, "lexical": false}. Keys: dense, lexical, diversity,
      rerank (booleans), rrfK, candidateK, vectorWeight, lexicalWeight,
      maxPerDocument, shortlist, rerankWeight. The reply's first line names the
      mode that actually ran. Unknown keys and impossible combinations fail.

  memory.store — { description*, category?, confidence?, data? }
      Save a memory. description is the only required field — be specific,
      this is what shows in search results. category is a freeform domain tag
      (e.g. "bug", "preference", "architecture"). confidence: 0-1 (default 0.5).
      data holds extended content visible only via memory.get.

  memory.get — { id* }
      Retrieve one memory's full content including its data payload.
      Use when memory.recall returns a result tagged [has data].

  memory.update — { id*, description?, category?, confidence?, data? }
      Edit an existing memory. Only provide the fields you want to change.

  memory.list — { category?, limit?, sort?, cursor? }
      Browse memories chronologically (IDs are monotonic — ID order is time
      order). newest-first by default; limit for the recent tail. When the
      response carries a next cursor, pass it back as cursor to page deeper
      (keep category/sort identical). Returns ID + description + category
      only, never full data payloads.

  memory.links — { id*, limit? }
      The dream map's structure around one memory: its cluster, connections,
      backlinks, and cross-cluster bridges with the dreamer's rationale.
      Coverage ends at the last dream — newer memories aren't mapped yet.

  memory.cluster — { cluster*, limit?, offset?, sort? }
      Page through the member memories of a named cluster (names from
      memory.overview). sort: 'score' (dreamer priority, default), 'newest'
      or 'oldest'.

  memory.forget — { id* }
      Delete a memory. Use for outdated, incorrect, or superseded memories.

  memory.dream_generate — { force?: boolean }
      Run the dreaming pipeline manually (normally runs every 15 min).
      Consolidates and organizes all memories into the structured Map.

  memory.dream_status — {}
      Check dreaming system state: last run, map freshness, next scheduled run.

  memory.dream_inject — { format?: "json"|"prompt" }
      Get the current Memory Map formatted for system prompt injection.
      Use "json" for raw data, "prompt" for human-readable.

  memory.embed_heal — { batchLimit?: number }
      Force re-embedding of memories stored without embeddings during an
      embed provider outage. Runs automatically in the background; call to
      trigger a larger pass manually after a provider recovery.


═══════════════════════════════════════════════════════════════
BROWSER — Headless Web Automation
═══════════════════════════════════════════════════════════════

Persistent headless browser (Puppeteer). Sessions survive between calls.
Reuse existing pages when possible — don't create new sessions unnecessarily.

TYPICAL WORKFLOW:
  1. browser.session_create → get a sessionId
  2. browser.goto → navigate to a URL
  3. browser.content or browser.inspect → read the page
  4. browser.click, browser.fill, browser.type → interact
  5. browser.session_close → clean up (optional, sessions time out)

CONTENT MODES (used by browser.content, browser.click, browser.fill):
  "text"       — readable text (default)
  "html"       — raw HTML source
  "markdown"   — real CommonMark: headings, fenced code blocks with language,
                 GFM tables with alignment. Not a dressed-up text dump.
  "screenshot" — base64 PNG image

  browser.content — { sessionId*, mode?, scope?, maxLength?, minChars? }
      scope (markdown only): 'auto' (default) | 'article' | 'document'.
      'document' takes the body minus nav/header/footer — use it when
      Readability mangles a reference page.

  browser.session_create — { viewport?: {width,height}, userAgent?, visible? }
      Create a browser session. Returns a sessionId — use it in all other
      browser calls. Set visible:true for manual interaction (e.g. login).

  browser.fetch — { url*, scope?, maxLength?, minChars?, name?, dir?, prefer? }
      Fetch ONE url, render it, convert to Markdown, write into storage, return
      the path + url + stats. Nothing is returned inline and nothing is
      truncated — read the file afterwards with storage.read. Rendering is the
      default; prefer:'http' skips Chrome and is only for resources that are
      not pages (sitemap.xml, llms.txt, raw JSON).

  browser.session_list — {}
      List all active browser sessions.

  browser.session_close — { sessionId* }
      Close a session. Clean up when done.

  browser.session_metadata — { sessionId* }
      Get session metadata (viewport, user agent, age).

  browser.goto — { sessionId*, url*, waitFor?, timeout?, retries? }
      Navigate to a URL. Has built-in retry with exponential backoff.
      waitFor: CSS selector to wait for before returning.

  browser.click — { sessionId*, selector*, waitAfter?, mode?, retries? }
      Click an element. Use mode to get page state after clicking.

  browser.fill — { sessionId*, fields*: [{selector,value}], submit?, waitAfter?, mode?, retries? }
      Fill form fields. Set submit:true to submit the form after filling.

  browser.scroll — { sessionId*, direction?: "up"|"down", amount? }
      Scroll the page up or down.

  browser.type — { sessionId*, selector?, text?, delay?, keystrokes?: string[] }
      Type text or press keys. Use keystrokes for special keys (e.g. ["Enter"]).

  browser.content — { sessionId*, mode?: "text"|"html"|"markdown"|"screenshot" }
      Get page content in the requested format. Primary way to read a page.

  browser.evaluate — { sessionId*, script*, waitFor? }
      Run arbitrary JavaScript in the page. Returns the script's return value.

  browser.inspect — { sessionId*, selector*, screenshot? }
      Inspect a specific element. Returns element details + optional screenshot.

  browser.console — { sessionId* }
      Get all captured console messages (log, warn, error) from the page.

  browser.wait — { sessionId*, selectors?, text?, urlPattern?, condition?, timeout? }
      Wait for a condition on the page before proceeding.

    browser.research — ALIAS of research.topic. Same tool, same handler, no
      difference in depth. { query*, engines?: ["google"|"bing"|"duckduckgo"], max_pages? }
      The name exists under browser.* only because that is where a caller looks
      for "search the web". Prefer research.topic. All three engines run in
      parallel by default; an engine that hits a bot challenge is reported in the
      result instead of silently returning zero hits.


═══════════════════════════════════════════════════════════════
HARVEST — Collect a documentation section

  harvest.collect — { url*, intent?, max_pages?, select?, select_model?, whole_site?, include?, exclude?, dir?, concurrency? }
      Discover the pages around a seed URL (sitemap.xml, llms.txt, the page's own
      nav, the section's landing page), choose which to fetch, render them into
      storage, and write a manifest listing EVERY discovered link — fetched,
      failed, not selected, or filtered out — with the reason. Scope defaults to
      the seed's own section (its directory).
      Exactly one model call: when the section holds more pages than the budget,
      the local model (badkid-llama-chat) ranks the link list against the intent
      and picks the best max_pages. select:'deep' instead scores every candidate
      0-3 in batches and ranks by score — steadier, and it reports the score
      distribution and how many equally-good pages the budget left behind, at
      about four times the selection time. select:'heuristic' never calls a
      model. A short answer is topped up in heuristic order, and an unreachable
      or unusable reply falls back with the reason recorded in the manifest.
      Nothing is returned inline: read the manifest, then storage.read the pages.

  harvest.compose — { manifest*, intent?, title?, model?, fetch_missing?, max_extra_pages?, out? }
      Pass 2: read the manifest, read the pages it names, optionally go back for
      the abandoned links worth having, and write ONE Markdown document with a
      large-context model. Restructures rather than summarises — code verbatim,
      tables intact, no compression. Sources are appended from the manifest, never
      written by the model. No model-free fallback: it fails loudly and writes
      nothing if the model is unavailable or the sources exceed its context.
      Returns the document's storage path.

RESEARCH — Deep Web Research
═══════════════════════════════════════════════════════════════

Multi-source web research with a persistent browser pool. ONE tool reachable as
research.topic or browser.research — the same handler both ways, not a quick one
and a deep one.

  research.topic — { query*, engines?, max_pages? }
      Research a topic via web search. Multi-phase: search, scrape, synthesize
      with citations, then a confidence evaluation. Sources that could not be
      retrieved (blocked pages, failures, truncation) are listed at the end of
      the report rather than dropped silently.


═══════════════════════════════════════════════════════════════
GIT — GitHub API Relay
═══════════════════════════════════════════════════════════════

Browse remote GitHub repositories without cloning. Read files, search code,
manage issues, review PRs — all via the GitHub REST API.

Requires a GIT_TOKEN in the server's .env file. All repos are read-only
except issue operations (create, update, comment) and PR operations.

  git.read — { owner*, repo*, path?, branch? }
      Read a file from a repository. Default branch: the repo's default.

  git.tree — { owner*, repo*, path?, branch? }
      List directory contents (like ls). Get the file tree at a path.

  git.log — { owner*, repo*, path?, branch?, limit? }
      Show commit history for a repo or file.

  git.commit — { owner*, repo*, sha* }
      Get details of a specific commit.

  git.diff — { owner*, repo*, base*, head* }
      Show the diff between two commits, branches, or tags.

  git.branches — { owner*, repo*, type?: "branches"|"tags", limit? }
      List branches or tags in a repository.

  git.repo_info — { owner*, repo* }
      Get repository metadata: description, stars, language, topics.

  git.search_repos — { query*, limit? }
      Search GitHub for repositories by name, description, or topic.

  git.search_code — { query*, limit? }
      Search code across GitHub. Supports language: and path: filters.

  git.search_issues — { query*, limit? }
      Search issues and PRs across GitHub.

  git.pr_list — { owner*, repo*, state?: "open"|"closed"|"all", limit? }
      List pull requests in a repository.

  git.pr_get — { owner*, repo*, number* }
      Get details of a specific pull request (includes diff and comments).

  git.issue_list — { owner*, repo*, state?, labels?, limit? }
      List issues in a repository.

  git.issue_get — { owner*, repo*, number*, comments? }
      Get a specific issue. Set comments:true to include the discussion.

  git.issue_create — { owner*, repo*, title*, body?, labels?, assignees? }
      Create a new issue. Use for bug reports and feature requests.

  git.issue_update — { owner*, repo*, number*, state?, title?, body?, labels? }
      Update an issue. state:'closed' closes it (use after verifying a fix),
      state:'open' reopens. At least one of state/title/body/labels required.

  git.issue_comment — { owner*, repo*, number*, body* }
      Add a comment to an issue or PR. Good for leaving a fix-verification note.


═══════════════════════════════════════════════════════════════
INSPECTOR — Code Analysis
═══════════════════════════════════════════════════════════════

Iterative code analysis and review. Analyze existing code files, find bugs,
explain architecture, or suggest improvements.

  inspector.inspect_code — { files*, prompt* }
      Analyze existing code files iteratively. Finds bugs, explains
      architecture, or suggests improvements. File paths must be absolute.
      prompt: the review task/question for the model.


═══════════════════════════════════════════════════════════════
CODEREVIEW — Prime-Directive Code Review
═══════════════════════════════════════════════════════════════

Reviews a codebase for reliability and performance optimization (most
reliability at the lowest performance cost) under the workshop's coding
maxims: fail fast, design failures away, NO defensive programming, NO
clean-code ritual. JavaScript AST + Rust structural tier-0; every other text
file (config, docs, data, extensionless) stays review eligible with generic
analysis explicitly reported.
Direct parallel pipeline: dependency graphs, boundary classification,
defensive-pattern hunts, and deterministic target ranking, followed by
isolated parallel per-file reviews with 1-hop context and a deterministic
bias validator. Report-first; diffs/tests generate only on accept, gated by
execution (fail on unpatched snapshot, pass on patched).

  codereview.review — { source*, model?, budget?, scope? }
      Run a review. source: absolute local path, UNC path, owner/repo@ref
      (GitHub), or .zip/.tar.gz archive. model: gateway chat model id
      (default deepseek-flash-chat; unknown ids fail loudly).
      budget: { maxFiles, concurrency, maxDurationMs, maxTokens, perFileTimeoutMs }
      (defaults: 12 files, 4 concurrent, 240s wall clock, 400k tokens, 120s/file).
      scope: { include, exclude } path prefixes. Returns the report (with
      per-target token/cost/latency ledger) + reviewId; report also written
      under data/codereview/reviews/<id>/. Individual target failures or
      budget stops return partial:true plus a PARTIAL report preserving all
      completed findings.

  codereview.findings — { reviewId?, status?, snapshotHash? }
      List persisted findings (compact records: id, status, file, class).

  codereview.accept — { findingId* }
      JavaScript only: generate diff + test for a finding, then run the
      acceptance gate: the test MUST fail on the unpatched snapshot and pass
      on the patched one. Runtime-only bugs are marked unprovable, not verified.
      Other languages are refused loudly; use the project's native test runner.


═══════════════════════════════════════════════════════════════
STYLEREVIEW — UX/UI, NUI & Chart Style Review
═══════════════════════════════════════════════════════════════

Deterministic Tier-0 geometry, spacing, typography, contrast, NUI-contract,
custom component styling, and SVG/chart collision checks in headless Chromium, followed by a single-pass
LLM critique for usage flows, hierarchy, and taste. When NUI is present, the
complete nui_wc2 registry, LLM cheatsheet, and component/addon documentation
are injected so the reviewer can detect documented misuse and relevant unused
components without inventing APIs.

  stylereview.review — { target*, viewports?, probeInteractions?, tier0Only?, model? }
      target: http(s):// URL or absolute path to an .html or .svg file.
      viewports: [{ name, width, height }] (defaults to desktop 1440x900 +
      mobile 390x844 for HTML; 1280x900 for SVG). probeInteractions: follow
      bounded multi-step flows through safe controls and newly revealed UI;
      submit/destructive actions are excluded. tier0Only: skip LLM pass.


═══════════════════════════════════════════════════════════════
VISION — Image Analysis
═══════════════════════════════════════════════════════════════

Iterative image analysis sessions. Load an image, then ask questions about
it. Supports multiple analysis passes on the same image.

  vision.session_create — { image_url? | image_data+image_mime_type? }
      Create an analysis session. Provide either an image URL or raw image
      data with its MIME type (e.g. "image/png").

  vision.session_list — {}
      List active vision sessions (separate from browser sessions).

  vision.session_get — { session_id* }
      Get details of a vision session.

  vision.session_close — { session_id* }
      Close a vision session when done.

  vision.analyze — { session_id*, query?, focus?: {text|grid|region|centerCrop}, include_context? }
      Analyze the loaded image. query: what to look for. focus: constrain
      analysis to a specific region, grid cell, or center crop.


═══════════════════════════════════════════════════════════════
IMAGE — Image Generation
═══════════════════════════════════════════════════════════════

Generate images via nGen's service API (local COOLKID models: live
discovery per call, job submit + poll, GPU interrupt on cancel) or the
gateway's cloud models. Results are rendered into MCP storage under
images/ as webp in five sizes (full, 1920, 1280, 720, 180), plus the
lossless PNG original (<base>_full.png — for platforms that reject
webp, e.g. YouTube) and a .json sidecar with prompt, model, backend,
usage/cost and lineage. The caller copies out whichever sizes it needs.

Vector models (OmniSVG, StarVector) instead yield <base>.svg written
verbatim as the deliverable, with _preview.webp (≤1280) and _thumb.webp
(180) rasters for display — no size-variant set and no PNG original,
since a vector scales losslessly. The SVG is persisted before rasterization;
a preview failure preserves the source + diagnostic sidecar, and malformed
vectors fail loudly without deleting the generated bytes. Branching is per
returned image, so a model returning mixed candidates gets both treatments.

  image.generate — { prompt*, name?, references?, model?, size?, aspect_ratio?, seed?, extra_body? }
      Generate (or edit, when references is set) an image. Base name:
      YYYYMMDD_HHMM_<slug>. references: storage paths or http(s) URLs for
      image-to-image on editing-capable models. With references and no explicit
      size/aspect_ratio, no default size is invented. Dispatch is lexical
      (#98): bare ids stay on the gateway's cloud models — cloud entries own
      their exact names (minimax-h3-image, krea-2-image) even when nGen
      serves the same checkpoint locally, and nGen-down never blocks cloud;
      'coolkid-<ngen-id>' is the local alias (live discovery, a busy card
      names its holder, client cancel interrupts the GPU). Returns the file
      list plus an inline preview (largest derived variant, or the vector
      preview). Takes ~2 s (warm z-image) to minutes (cold 2K models) —
      the tool waits internally.

  image.ingest — { source* | sources*, max_dimension?, format?, quality?,
                   region?, upscale?, label? }
      An existing image as an image block, so a model can LOOK at it.
      source: a storage path, an absolute path inside the allowed roots, or
      an http(s) URL; sources takes up to four. region {x,y,w,h} crops in
      source pixels before any resize — that is how a chart is verified, one
      label band at a time — and upscale enlarges small type. Returns the
      image first, then metadata. The text ends with the sentence that
      matters: if no image arrived, say so rather than guess.

      ⚠ UNPROVEN (measured 2026-10-20, VS Code 1.142). A blind test — a diagram
      never described in the session — could not be read after ingestion on
      either the gateway or the deepseek provider, and the file-read tool gave
      nothing on a png. A PASTED image does reach the model. Treat a tool image
      as possibly invisible and say so rather than guessing.


═══════════════════════════════════════════════════════════════
NCONVERT — Universal document → Markdown (standalone microservice)
═══════════════════════════════════════════════════════════════

Canonical engine/service: D:\DEV\nConvert. nconvert-service uses
nHttp/nLogger; nconvert-worker alone links nConvert/PDFium. These tools
are thin HTTP adapters. No nDB, nDeck, NAPI or Node conversion fallback
appears in the path.

LIVE: mechanical conversion into the configured storage/ingest folder.
Each item carries document.md, meta.json, item.json, optional assets/
and original.<ext> by default. The convert result includes the manifest
and absolute artefact paths. Same bytes + engine + settings reuse;
force:true creates a new item.

NOT LIVE: deep/OCR routing, persisted job history/cancel, MCP item-list
and layer-fetch routes, L0 summaries, independent audit, and the legacy
review UI/upload/SSE surface. Calls for these fail explicitly.

  nconvert.convert — { path*, depth?, assets?, keepOriginal?, ocr?, name?, force? }
      Convert one storage-relative or absolute server-side path inline.
      Returns { result, manifest, reused }. depth:'deep' and OCR refuse.

  nconvert.enqueue — same arguments and inline completed response; no
      queued handle is created in this slice.

  nconvert.capabilities — {}
      Engine identity/version, live formats, limits, filesystem layout
      and explicit notLive lanes.

  nconvert.jobs / job / cancel — refused: no persisted job queue.
  nconvert.items / fetch — refused: use convert's item id/artefact paths.
  nconvert.verify — refused until the audit lane lands.
  nconvert.summarize — refused until L0 generation lands.

Service spec: D:\DEV\nConvert\docs\SPEC.md. Workshop runtime: nPM
service nconvert; interim MCP adapter defaults to 127.0.0.1:3520.
Later nDeck adopts the same service definition directly.

═══════════════════════════════════════════════════════════════
PRINT — MD-Blocks → PDF + page map
═══════════════════════════════════════════════════════════════

Render MD-Blocks through the canonical nui_wc2 renderer and paginate with
Chromium. The caller can iterate on page breaks without editing the source.
Frontmatter print.breakBefore/print.breakAfter persist breaks; the direct
visual page editor is available to humans at /print.

  print.render — { path* | markdown*, basePath?, name?, format?, orientation?,
                   margin?, style?, breakBefore?, breakAfter?, sectionPages?,
                   preview?, pages?, width? }
      Write document.pdf + render.json under storage/prints. breakBefore
      and breakAfter target MD-Blocks IDs; unknown or duplicate targets
      fail. preset=page-break and frontmatter print.sectionPages work too.
      The reply is text: a page map (what starts each page, where its last
      break target sits) and every break target with page and vertical
      position — read pagination from it, not from pictures. No page image
      is made unless asked: pages = 1-based numbers to rasterize and attach
      inline; preview=true additionally writes every page as a PNG (bounded
      by agents.print.maxPages). Path-based renders also return a structured
      ui action for the /print page-break editor; inline-markdown renders
      omit it (no source file). Relative media resolve against the source
      file (or basePath).

  print.preview — { path*, pages?, width?, name? }
      Rasterize selected 1-based pages of an existing PDF and attach the
      exact page images. Use this to look at pages without rendering again.

═══════════════════════════════════════════════════════════════
CHART — Diagrams as SVG (nCharts)
═══════════════════════════════════════════════════════════════

Diagrams from a semantic spec. You describe meaning — nodes, edges,
groups, emphasis — and the renderer computes every coordinate. There
are no x/y/width keys: supplying one is an error, which is why two
diagrams of the same type always look like they belong together.
Results go to MCP storage under charts/ as <base>.svg (one file,
carrying light AND dark), <base>.json (the exact spec — the diagram's
source, so it can be edited and re-rendered), and <base>_preview.webp
for display.

The spec format is NOT guessable. Call chart.guide before writing one.

  chart.guide — { example?, icons?, fonts? }
      The authoring contract: types (flow, tree, timeline, steps,
      cycle, stack, list, table, matrix, bars, layout), fields, tones,
      and the things that are rejected. With "example", returns one
      complete working spec verbatim instead. "icons" searches the
      bundled icon names; "fonts" lists installed faces (exact weight
      only — no substitution).

  chart.render — { spec* | specPath*, name?, theme?, style?, preview? }
      Audit, render, write. A spec that overlaps, leaves the canvas or
      overflows its text FAILS with the offending field named and
      nothing is written. Success returns the file paths, the frame
      line when one was asked for, plus audit warnings — read them:
      they separate a valid diagram from a good one. theme (light|dark)
      affects the preview raster only; the SVG always carries both.
      specPath re-renders an earlier sidecar after editing it.

  chart.svg — { spec* | specPath*, name?, theme?, preview?, acceptFontChange? }
      The freeform surface. Two shapes: { type:"freeform", elements,
      viewBox | fit } for authored vector markup with theme classes,
      and { type:"wordmark", font, runs } for a lockup with mixed
      weights/sizes on one baseline. outline converts type to <path>
      with real font metrics, so the file has no runtime font
      dependency and still flips light/dark. Paint comes from theme
      classes only (a literal colour is refused); a missing family,
      weight or glyph fails with the reason named. Writes svg + a
      resolved sidecar that re-renders byte-identically.
      style: 'sketch' redraws the shapes hand-drawn (wobbled geometry,
      faint retrace) — no image model involved; the words stay vector.

      A frame composes the diagram into a box: frame '16:9' (a full
      slide), '8:9' (half of one), '1:1', '4:3', '3:2', '2:1', '9:16',
      or [w,h]. The renderer picks the layout variant (flow direction,
      wrap/columns, list columns) and canvas width that fill the box
      best, then scales the drawing to fit it — so the file has the
      box's aspect and its type is sized for that box. fit:'pad' keeps
      the unit scale and centres instead of scaling. Title and caption
      are optional: omit them when the slide renders its own chrome.

      The spec sidecar records the RESOLVED spec (variant and width
      included), so re-rendering it reproduces the file.


═══════════════════════════════════════════════════════════════
AGENTS — VS Code agent observation and explicit chat control
═══════════════════════════════════════════════════════════════

Observe and instruct the SAME live sessions shown by VS Code through the Agent
Host Protocol. Attaches to existing editor-owned endpoints and keeps state in
RAM. Explicit agents.send/cancel calls may queue or steer chat input and cancel
turns; agents.approve explicitly approves or denies one pending tool call after
validating its live state. agents.create provisions a genuinely fresh session
through one createSession request, with host-validated workspace/config and no
automatic retry. These tools cannot create additional chats, write host files,
open terminals, or run unrelated automation. Actions are never retried automatically. The
agent never starts, stops, or replaces a host. Controlled by
agents.agents.disabled; changing that setting requires a workshop restart and
client reconnect.

  agents.endpoints — {}
      Discover live local VS Code agent hosts and report negotiated protocol
      version and health. Credentials and credential-bearing URLs are never
      returned.

  agents.sessions — { host?, includeIdle?, includeArchived?, limit? }
      Bounded live session catalogue. Defaults to active/non-idle sessions
      and limit 20 (max 100). Returns opaque host/session handles, provider,
      status, decoded working directories, activity, and timestamps.

  agents.watch — { host?, session?, chat?, since?, turnId?, pendingId?, full? }
      Non-blocking status read of one session and one chat (default chat unless
      chat is supplied), or host-root state when session is omitted. COMPACT by
      default: mode compact, phase, active-turn identity and part count, the
      task projection, pending approvals, cursor and eventsOmitted — never a
      transcript or raw event tail. full:true restores the complete payload
      (transcript, scoped action envelopes). Cursors bind to the actual
      session+chat and live only in RAM. Includes active/pending turn state;
      finished-turn history is not fetched. Maximum 8 sessions.

  agents.pending — { host?, session*, chat? }
      Pending approvals/input for ONE chat and nothing else: toolCallId,
      toolName, invocationMessage, confirmation type and offered options, plus
      a cursor. No session state, chat state, transcript or events. An empty
      pending array means nothing is waiting.

  agents.send — { host?, session*, chat?, text*, mode?, model? }
      Explicitly instruct an existing full-interactivity chat. Nonblocking:
      returns a pending handle and watch cursor, not the finished response.
      mode auto (default) steers an active turn or queues when idle; steer
      requires an active turn; queue creates a follow-up. Optional model pins
      the started turn's Message.model (exact advertised id or the explicit
      llm-gateway/<id> mapping), refused when unadvertised or when the message
      would steer a running turn; model.verified reports what the host carried.
      States: started, pending, rejected, or unconfirmed. Never auto-retries or
      approves tools. Follow with agents.watch({session, chat, since: cursor}).

  agents.cancel — { host?, session*, chat?, turnId?, pendingId? }
      Cancel the active/specified turn, or remove a pending message by id.
      Turn cancellation is confirmed from materialized chat state, not merely
      from the host echo. Unknown pending ids return absent without dispatch.

  agents.approve — { host?, session*, chat?, toolCallId?, decision*, reason?,
                     reasonMessage?, selectedOptionId? }
      Approve or deny ONE live pending-confirmation tool call. decision is
      approve|deny; denial reason is denied|skipped (default denied). If several
      calls are pending, toolCallId is required. Result confirmation, edited
      input, bulk approval and auto-approval are refused. State is verified after
      dispatch; an accepted no-op echo returns unconfirmed, never confirmed.
      Follow with agents.watch({session, chat, since: returned cursor}).

  agents.create — { host?, workspace*, provider*, model?, mode?, approval? }
      Provision a FRESH empty session/default chat on the existing editor host.
      workspace is one absolute path; provider must be advertised by that host.
      Optional mode/approval (manual|assisted|allowAll) are accepted only through
      the host's resolveSessionConfig schema. A requested model is strict: it
      needs a writable model/modelId schema property and must be echoed exactly
      in SessionState.config.values, else the call is refused before creation or
      returns unconfirmed with model.verified:false. Live VS Code 1.148 exposes
      only vscode.modelConfiguration (readOnly runtime report), so model is
      refused there and must be passed to agents.send instead. Returns confirmed
      real handles, or unconfirmed/rejected without ever retrying creation. VS
      Code's client-side chat.defaultConfiguration.approvals and workspace trust
      are not observable to this client; reported metadata is host-observed only.

BOARD: /agents is the live multi-session board with observation, instruction,
steering, cancellation, and approval controls. /agents/events is its SSE stream.
Browser mutations are loopback-only + same-origin; remote boards are read-only.
Tool results carry a structured ui link to the relevant board card.


═══════════════════════════════════════════════════════════════
MEDIA — Render into storage (nMedia proxy)
═══════════════════════════════════════════════════════════════

Deterministic media conversion: storage path in → nMedia → storage path
out. The bytes never enter any model context — the result names the
written storage path, which a chat session can then attach natively
(image_attach) or a caller can fetch. Covers diagram → PNG, screenshot →
thumbnail, m4a → mp3, video → keyframe, transcode.

  media.process — { in*, out?, processor?, mode?, options? }
      Convert a storage file to a new storage asset. "processor" is
      inferred from the input extension (image | audio | video); "out"
      extension selects the output format (image: png/jpg/webp/avif/gif —
      audio: mp3/m4a/wav/flac/ogg/opus — video: mp4/webm/mkv); default
      out: temp/<input basename>.<ext>. Image defaults: max_dimension
      2000. Video takes mode: extract_keyframes (default) |
      extract_audio | transcode. Options pass through to nMedia. Rasters
      that come back empty or single-colour are REFUSED with the
      raster-unsafe-styling explanation (SVGs themed via
      @media (prefers-color-scheme) rasterize to invisible text — use
      explicit presentation attributes). Returns
      { out, bytes, width, height, ms, assetId }.

  telemetry.report — { sections?: ["status"|"hardware"|"alerts"|"cluster"|"services"] }
      Combined read-only lab telemetry report from localweb2: environment
      heartbeat (PCs, WAN, latency, weather), per-PC hardware stats, active
      alerts, cluster power/thermal summary, service states with LLM health
      findings. Log tails stripped. Optional sections param to limit scope.

  usage-monitor.usage_scan — {}
      Run a usage collection cycle NOW (all providers), bypassing the
      timer. Returns the consolidated normalized result: per-provider
      windows (kind: 5h|weekly|tpm-day|monthly|pool) with usedPct/used/
      limit/unit/resetAt, plus a stale[] list of providers that failed
      this cycle.

  usage-monitor.usage_status — {}
      Show usage-monitor health: timer state, last run timestamp and
      duration, per-provider last-success age and last error. Read-only.

  usage-monitor.usage_snapshot — {}
      LLM subscription quotas as of the last cycle (refreshes every 10
      min) — one line per provider: window kind, usedPct, reset time,
      pools with remaining/limit. Read from cache, no scrape — the cheap
      session-start glance at which models are near their limit.
      usage_scan only when fresh numbers are required.


═══════════════════════════════════════════════════════════════
LLM — Direct Model Access
═══════════════════════════════════════════════════════════════

Query the LLM Gateway directly. Use for meta-analysis, self-reflection,
or tasks that need a different model than the current one.

  llm.query — { prompt*, files?: string[], systemPrompt?, timeout? }
      Send a prompt to the LLM. files: absolute paths to include as context.
      systemPrompt: override the default system prompt. timeout is the total
      Gateway deadline in seconds (>0, ≤600); a separate 120s no-data
      inactivity guard applies. Streaming deltas/activity emit MCP progress
      when a progressToken is supplied. The workshop MCP caller still caps
      synchronous tools/call at about 120s.
      EXAMPLE: {"method":"llm.query","payload":{"prompt":"Explain async/await in JS"}}

  llm.session_create — { model*, files?: string[], systemPrompt?, timeout? }
      Create a long-lived session with a PINNED model, optionally ingesting
      a file set once (cheap-model codebase-analyst pattern). timeout sets
      the session's default total Gateway query deadline in seconds (>0,
      ≤600). Returns a sessionId. Sessions expire after an idle TTL; history
      is replayed per call (the Gateway stays stateless).

  llm.session_query — { sessionId*, prompt*, model?, timeout?, async? }
      Query a pinned-model session — the model retains all prior context
      (ingested files + earlier turns). Optional per-call model overrides
      the pin for this call only. timeout (seconds, >0, ≤600) overrides the
      session default. Failed/cancelled queries do not enter history; one
      active query per session. async:true returns a queryId immediately and
      escapes the workshop caller's ~120s synchronous tools/call cap.
      Use async for long generations; progress alone does not raise that cap.

  llm.session_query_status — { sessionId*, queryId* }
      Poll status/result: running|complete|error|cancelled, elapsed and last
      activity, bytes/chars/deltas, terminal result or coded error, and
      historyCommitted. Latest 8 terminal runs per session are retained.

  llm.session_query_cancel — { sessionId*, queryId* }
      Abort an active query. Cancellation and late completion cannot commit
      history; an already-terminal query is returned unchanged.

  llm.session_close — { sessionId* }
      Close a session, cancel its active query, and free its state.


═══════════════════════════════════════════════════════════════
VDB — Vector Database (nVDB)
═══════════════════════════════════════════════════════════════

Retrieval over a standalone nvdb serve process (nVDB v2 HTTP, port 3510;
no addon or ONNX runtime in Node). Indexes storage files on a timer (default
5 minutes) and exposes hybrid lexical + dense search with Level-2 rerank.

  vdb.search — { query*, collections?, folder?, extension?, top_k?,
                 include_content?, search? }
      Semantic search over storage files (by meaning, not name). Use folder=
      to scope to a top-level storage folder.
      Filename-like queries (e.g. "report_v2.md") are auto-detected and
      matched against indexed file paths instead of embeddings. To browse
      directories use storage.list.
      search: per-request layer switches for A/B, e.g. {"rerank": false} or
      {"dense": false} (lexical only). Keys: dense, lexical, diversity, rerank
      (booleans), rrfK, candidateK, vectorWeight, lexicalWeight,
      maxPerDocument, shortlist, rerankWeight. The reply's first line names the
      mode that actually ran; each hit carries its lane ranks.

  vdb.status — {}
      Show nvdb serve health, reranker state, collections, document counts,
      pending embeddings and last sync stats.

  vdb.trigger_scan — {}
      Manually re-scan all watched folders.

  vdb.build_index — { collections? }
      Commit all open collections in nvdb serve (v2 scans flat SIMD below
      flat_search_cutoff; there is no HNSW build).


═══════════════════════════════════════════════════════════════
WORKSPACE — Read-only source trees, never indexed
═══════════════════════════════════════════════════════════════

Bounded inspection of explicitly configured local source-tree mounts. There
are NO write/delete tools and mounts are never registered with VDB. Paths are
mount-relative. Environment/credential/key files and .git are denied. Use grep
to locate text, then read only the window needed — never the whole file by habit.

  workspace.stat — { mount*, path? }
      File/directory metadata without reading content.

  workspace.read — { mount*, path*, offset?+length? | head? | tail? }
      UTF-8 partial read. With no window, returns at most 64 KiB from offset 0.
      offset+length selects bytes; head/tail select lines. Responses include
      totalBytes, returnedBytes and content; ranges add truncation/nextOffset. Oversized head/tail responses fail rather than truncating.

  workspace.list — { mount*, path?, recursive?, pattern?, limit? }
      Bounded directory entries. Sensitive files are omitted.

  workspace.grep — { mount*, path?, pattern*, maxMatches?, context?, ignoreCase? }
      Regex matches with line numbers, optional context, scannedFiles and
      truncation. Directory searches skip sensitive files and node_modules.


═══════════════════════════════════════════════════════════════
STORAGE — Persistent File System
═══════════════════════════════════════════════════════════════

Scoped file storage under the configured storage root.
Use for saving documents, blog posts, project files, or any persistent
content that should survive beyond the current session.

⚠️  CRITICAL: storage.write is FULL-FILE REPLACEMENT.
    "content" MUST be the ENTIRE file content, not a section or fragment.
    Writing a partial update (e.g. just one section) DESTROYS all other
    sections. This has happened multiple times and required manual recovery.
    For targeted edits use storage.replace (marker-based swap, server-side).
    For append-only use storage.append.
    For multi-step edits use storage.batch.
    BEFORE writing: call storage.read to get the full current content.
    Safety net: overwritten files are auto-snapshotted to
    .backups/<path>.<timestamp> (last 10 per path) and the backup path is
    returned as previousVersion. Still write the FULL content — snapshots
    are recovery, not an edit strategy.

  storage.stat — { path* }
      Get file or directory metadata (size, modified time, type).

  storage.read — { path*, encoding?: "utf8"|"base64" }
      Read a file. Defaults to utf8. Use base64 for binary files.
      utf8 result: the file content IS the response, verbatim plain text —
      complete, never truncated. JSON object responses are pointers:
      inline:false means fetch "path" over HTTP; truncated:true means the file
      exceeds maxReadSize — page through it with offset+length windows.
      base64 results stay wrapped in a JSON envelope with size.

  storage.write — { path*, content*, encoding?: "utf8"|"base64" }
      Write a file. Creates parent directories automatically.
      SELF-VERIFYING: after writing, the server re-stats the file on disk and
      returns verified:true with size+mtime. If the check fails the call THROWS
      — ok:true means the bytes are provably on disk. Same for storage.replace,
      storage.append, storage.copy, storage.move, storage.delete.
      ⚠️  FULL-FILE REPLACEMENT — content must be the ENTIRE file.
          This is NOT a section/append/partial update. Writing only a section
          DESTROYS all other content. Use storage.read first to get the current
          file, modify it, then write the COMPLETE result.
          For targeted edits without reading the full file, use storage.replace.
      ⚠️  payload MUST be a JSON object with "path" and "content" fields.
          Do NOT put raw text directly as the payload value.
      EXAMPLE: {"method":"storage.write","payload":{"path":"notes/idea.md","content":"# My Idea\n\nHello world."}}

  storage.list — { path?, recursive? }
      List directory contents. Omit path (or use "/") for storage root.
      Set recursive:true for full tree.

  storage.move — { from*, to* }
      Move or rename a file or directory.

  storage.delete — { path*, recursive? }
      Delete a file or directory. Set recursive:true to delete non-empty dirs.

  storage.search — { query*, folder?, extension?, top_k?, include_content?, search? }
      Semantic search over files in storage via the vector database. search
      takes the same per-request layer switches as vdb.search (dense, lexical,
      diversity, rerank + numeric knobs); the reply's first line names the mode
      that ran.

  storage.search_file — { query*, path?, limit? }
      Find files by NAME (substring or exact basename). The right tool for
      "where is foo_v2.md?" — no embeddings, no full tree listing. Optional
      path scopes the search; exact name matches rank first.

  storage.copy — { from*, to*, overwrite? }
      Copy a file or directory. Set overwrite:true to replace target.

  storage.append — { path*, content*, encoding? }
      Append content to a file. O(1). Safer than write for adding to logs.

  storage.replace — { path*, marker*, replacement*, occurrence? }
      Targeted edit: replace the string "marker" with "replacement" inside
      the file. Aliases: oldString/newString also accepted.
      occurrence: "first" (default), "last", or "all".
      Matching is line-ending-agnostic: write multi-line markers with '\n'
      regardless of the file's CRLF/LF convention; the file keeps its own
      convention after the edit.
      Marker not found? The error is a DIAGNOSTIC, not a dead end: file size,
      closest anchor position, line number, and the actual file snippet near
      the anchor — repair the marker from the error alone.
      PREFER THIS over storage.write for single-section edits.

  storage.find — { path*, marker*, occurrence? }
      Probe: does this exact string exist in the file? Returns
      { found, count, line, offset, snippet } — file content does NOT enter
      your context. Pre-flight check before storage.replace.

  storage.grep — { path*, pattern*, maxMatches?, context?, ignoreCase? }
      Search for a pattern in files. Streams line-by-line, skips >50MB files.

  storage.batch — { ops*, onError? }
      Run multiple storage ops atomically. ops is an array of {op, ...args}.
      onError: "collect" (default) or "abort".

  storage.import — { files*: [{path, content, encoding?}] }
      BULK WRITE — write MANY files in ONE call. Purpose-built for archive
      workflows (writing a session's artifacts, a batch of notes, generated
      files). Each file uses the same atomic + self-verifying path
      as storage.write. ⚡ USE THIS when writing 2+ files — one import call
      replaces N storage.write calls (each separate call costs a round trip +
      model generation; a batch is milliseconds).

  storage.readMany — { paths*: [string] }
      BULK READ — read MANY files in ONE call. Returns per-file content
      (respects the same size threshold as storage.read — large files come
      back as a pointer). ⚡ USE THIS when reading 2+ files.

  storage.resources_list — {}
      List available MCP resources. Exposes storage://{path} URI templates
      for arbitrary files under the storage root.

  storage.resources_read — { uri*, encoding? }
      Read an MCP resource by URI (e.g. storage://documentation/Workshop/Agents_Prime.md).

  storage.resources_templates — {}
      List resource URI templates (the storage://{path} pattern).


═══════════════════════════════════════════════════════════════
FORGE — Create & Execute Custom Tools
═══════════════════════════════════════════════════════════════

A git-versioned tool forge. Write ES module tools, version them via git,
and execute them in isolated worker_threads with Gateway access.

  forge.write — { name*, description*, code*, args?, packages? }
      Create a new tool. code must export default async function(args, ctx).
      ctx provides { gateway, progress, payload, workspacePath, toolStatePath }.
      packages checked against allowlist — pending if unapproved.

  forge.update — { name*, code*, message?, args?, description? }
      Update tool source. New git commit. Old version in history.

  forge.read — { name*, ref? }
      Read source code. Pass ref (commit hash) for historical version.

  forge.list — { name? }
      List all tools (summary). Pass { name } for full manifest with args schema.

  forge.delete — { name* }
      Soft-delete tool + state. Commits deletion. Recoverable via rollback.

  forge.call — { name*, args?: object, payload?: string[] (ARRAY of paths/URLs), timeout?, model? }
      Execute a tool. payload MUST be a JSON array of strings — e.g.
      payload: ["D:\\MCP_Storage\\file.svg"] — NOT an object, NOT a bare
      string, NOT a path under args. Each item (file path or URL) is resolved
      to a Buffer on the main thread before worker spawn, and arrives as
      ctx.payload[0], ctx.payload[1], ... in the tool. Console output is always
      captured and returned in _logs. Timeout enforced via worker.terminate().
      ⚠️ args is passed through VERBATIM: booleans stay booleans, arrays stay
      arrays, nested objects stay objects. It is the tool's own schema — read
      it with forge.list { name } and send exactly those keys. Never wrap an
      array as {"item": [...]}, and never drop a declared flag because it is
      "optional": the flag usually selects the mode.
      ⚠️ payload PATH RESOLUTION: http(s):// URLs are fetched; UNC paths
      (\\BADKID\...) are translated to local; absolute paths (D:\...) are read
      directly; RELATIVE paths resolve against the SERVER's project root
      (D:\DEV\mcp_server), NOT the storage root — for storage files prefer
      absolute paths (D:\MCP_Storage\<path>) or storage-rooted relative
      paths like ../../MCP_Storage/<path>.

  forge.stop — { callId?, name?, all? }
      Stop a running forge call: kills its worker + all child processes it
      spawned (ctx.spawn bookkeeping). No args → list running calls, kill nothing.

  forge.history — { name?, limit? }
      Git log for a tool or all tools.

  forge.rollback — { name*, commit* }
      Restore tool to commit. State snapshotted then reset. New commit, no rewrite.

  forge.help — {}
      Returns the full tool authoring guide — ctx API, gateway methods, payload
      handling, state patterns, constraints. CALL THIS before writing your first tool.

WRITING TOOLS — Quick Reference
  Tools are ES modules: export default async function(args, ctx) { ... return result; }
  ctx.gateway.chat({ task, messages, systemPrompt? }) → { content }
  ctx.progress({ message, progress, total })
  ctx.payload → Buffer[] (from payload[] file paths/URLs)
  ctx.workspacePath → ephemeral per-call dir (deleted after)
  ctx.toolStatePath → persistent per-tool state dir (survives across calls)
  ctx.storagePath → persistent per-tool output dir (survives across calls, user-visible)
  Use forge.help for the full guide with all methods and patterns.



═══════════════════════════════════════════════════════════════
CHAT — Persistent Headless LLM Sessions
═══════════════════════════════════════════════════════════════

Headless chat sessions with a pinned model, persisted to disk, addressable
by name — the chat app minus the interface. A session's model can call
workshop tools via a single 'workshop' dispatcher (including other chat
sessions — recursion is bounded by a run-chain cycle guard; a cyclic send
fails as a tool-result error, never hangs).

  chat.create — { name*, model*, systemPrompt?, timeoutMs? }
      Create a session. Throws if the name exists. model must be a known
      gateway chat model ID (validated at create time).
      Name charset: [a-z0-9][a-z0-9._-]*.
      timeoutMs: session-scoped per-hop total Gateway deadline in ms
      (default: config requestTimeoutMs, 120000) — raise it (e.g. 600000)
      when the session must handle long generations. A separate 120s
      no-data inactivity guard applies. Changeable via chat.update.
      The workshop MCP caller still caps the whole synchronous chat.send
      tools/call at about 120s, including all hops; use llm.session_query
      async:true for long direct generations that need an async handle.

  chat.models — {}
      List gateway chat models with every metadata field supplied by GET
      /v1/models (plus the legacy ownedBy alias for owned_by). The
      authoritative source for model args everywhere.

  chat.send — { name*, message*, model? }
      Send a user message; runs the tool loop to completion. Returns
      { reply, toolCalls, hops, usage, messageCount, historyBytes }.
      Optional per-send model override (does NOT re-pin — chat.update does).

  chat.inject — { name*, messages?[], files?[] }
      Append context WITHOUT calling the model (twin-ingest primitive).
      messages: [{role:'user'|'assistant', content}] verbatim.
      files: storage paths, each read via storage.read and appended as one
      user message '=== storage:<path> ===\n<content>'. At least one required.

  chat.list — {}
      All sessions: name, model, messageCount, historyBytes, timestamps.

  chat.status — { name? }
      Live activity of running/last chat.send runs: phase, hops, current
      tool, token tally, stream bytes/chars/deltas, recent events (ring
      buffer). In-memory only — dies with the process, never touches session
      files. No name → all sessions, summary form; name → full detail incl.
      lastEvents; unknown name → phase 'never-run'.

  chat.history — { name*, lastN? }
      Stored messages, chronological, full fidelity. lastN trims to the
      last N messages.

  chat.update — { name*, systemPrompt?, model?, timeoutMs? }
      Mid-life re-pin. At least one field required. timeoutMs: number sets
      the session's per-hop total Gateway deadline (ms); null resets to the
      config default (120000). A separate 120s no-data guard applies.

  chat.compact — { name*, strategy*, keep?, upTo?, model? }
      Caller-invoked compaction: 'clear' (wipe; keep preserves last N),
      'truncate' (keep* last N), 'summarize' (messages [0..upTo) replaced by
      ONE summary from the session's model; history rewritten only after the
      summary exists).

  chat.delete — { name* }
      Remove the session file. Irreversible.


═══════════════════════════════════════════════════════════════
TOOL USAGE — Workshop execution metrics
═══════════════════════════════════════════════════════════════

  tool-usage.stats — { days?, tool?, client? }
      Aggregate completed workshop calls by canonical native tool, client and
      UTC day, with counts, errors and durations. days limits to the most recent
      N days; omit it for all retained history. tool takes the canonical native
      name (e.g. vdb_search). Raw rows are pruned after the configured
      agents.tool-usage.retentionDays (default 30). Arguments are never stored,
      and this stats method is excluded from its own metrics.


═══════════════════════════════════════════════════════════════
NOTEPAD — deliberate state (pins, tasks, dates, contacts)
═══════════════════════════════════════════════════════════════

NOT memory — this is deliberate state someone decided matters. Memory
answers "what do I know about X"; the notepad answers "what's
outstanding, what's due, what shouldn't be lost".

Two boards: owner="david" (his board — the machine maintains it as
secretary, writes only on his explicit request) and owner="machine"
(the machine's own notes — invisible to David unless he asks).
Contexts name the project/domain (registry-validated: notepad.contexts
before inventing one). body is the long payload — delivered ONLY by
notepad.get, never in list/snapshot. Titles stay short and
human-legible — they are post-it lines, not database sludge.

Item types: idea/pin (status open|promoted|archived), task (status
open|done|cancelled, optional due YYYY-MM-DD, ordered steps checklist),
date (when YYYY-MM-DD, recur none|yearly), contact (phone/email/address).

  notepad.add — { type*, title*, owner*, notes?, body?, context?, ref?, due?, steps?, when?, recur?, phone?, email?, address? }
      Create an item. task steps: array of strings. date requires when.
      contact requires at least one of phone|email|address and takes no context.
      ref: array of pointer strings (session ids, storage paths, URLs).

  notepad.list — { type?, status?, owner?, context?, limit? }
      List items, filtered. Default: everything.

  notepad.get — { id* }
      Full record — the ONLY path that returns body.

  notepad.update — { id*, title?, notes?, owner?, context?, ref?, body?, due?, status?, steps?, when?, recur?, phone?, email?, address? }
      Patch fields valid for the item's type. steps/ref REPLACE wholesale.
      owner moves the item between boards. Type is immutable — use
      notepad.promote for idea→task.

  notepad.complete — { id*, stepIndex? }
      Mark a task's step done (0-based), or the whole task done without it.

  notepad.remove — { id* }         Soft delete; attachments GC'd via nDB refs.

  notepad.promote — { id* }        Idea → task; keeps owner/context/ref/body,
                                    the idea keeps a promotedTo link.

  notepad.attach — { id*, path*, name? }
      Attach a file (absolute path, e.g. one written via storage.write) to an
      item. Stored in the nDB bucket (SHA-256 dedup). Served at
      /notepad/files/<hash>.<ext>.

  notepad.snapshot — { context? }
      The Today view, both boards (David's first): optional project-start
      view for a context (open pins + open tasks — run this when starting
      project work, same slot as reading the project's Agents.md), overdue
      tasks, due within 7 days, open tasks with step progress, upcoming
      dates (yearly mapped forward), 5 newest open ideas, stale pins (open
      >2 months — cleanup PROMPTS only, never act without David), context
      registry footer. READ AT SESSION START per the priming sequence.

  notepad.context_add — { name* }  Register a context (lowercase, hyphens).
  notepad.contexts — {}            List the registry. Check before inventing.
  notepad.context_rename — { from*, to* }   Rewrites items referencing it.
  notepad.context_remove — { name* }        Refuses while items still use it.

BOUNDARY: the dreaming system and background automation NEVER touch the
notepad — every mutation comes from David or a seat in an active session.
Stale pins are surfaced, never auto-archived.


═══════════════════════════════════════════════════════════════
WAKEUP — Session-Start Orientation Brief
═══════════════════════════════════════════════════════════════

One deterministic, compact read-only brief assembling the existing session-start
sources into four sections: Now (telemetry, services, alerts, LLM quotas),
Recent (genuinely recent memories + dream-map pulse + optional topic recall),
Us (recent partnership entries from the-between), and Commitments (notepad
deadlines, active tasks, optional project context). Every source carries its
timestamp and fails loudly per source without hiding missing data. Respects
per-owner memory isolation (omits the single-owner notepad for non-default users).

  wakeup.brief — { topic?, context?, recentLimit?, betweenLimit? }
      topic: optional focus query (runs top-4 memory.recall under Recent).
      context: optional notepad context name (surfaces open items under Commitments).
      recentLimit: 1-20 (default 6). betweenLimit: 1-15 (default 5).


═══════════════════════════════════════════════════════════════
IMPORTANT RULES
═══════════════════════════════════════════════════════════════

1. memory.overview FIRST — You forget everything between sessions.
   The Memory Map is your continuity. Use it.

2. Store aggressively — Every observation, preference, gotcha, and hunch.
   The dreaming system handles organization. You can always edit later.

3. Absolute file paths only — No relative paths. No hash IDs.
   Valid: D:\\project\\file.js, /home/user/file.js

4. Parse content[0].text — Responses are wrapped. The real data is in the
   text field. If it looks like JSON, parse it.

5. Tool handlers return { content: [{ type: "text", text: "..." }], isError }.

6. payload is ALWAYS a JSON object — Never put raw text, markdown, or code
   directly as the payload value. Always wrap arguments in the documented
   fields: {"method":"storage.write","payload":{"path":"...","content":"..."}}
   If you're building a new agent, follow this shape or clients will error.

7. Error responses have isError:true — Check for this before assuming success.
   The error message is in content[0].text.

8. ⚠️  storage.write DESTROYS DATA if misused. It replaces the ENTIRE file.
   If you intend to edit one section: use storage.replace (marker-based swap).
   Before writing: ALWAYS storage.read the current file first.
   Overwritten files are auto-snapshotted to .backups/ (last 10 per path,
   returned as previousVersion) — but still write FULL content; snapshots
   are recovery, not an edit strategy.`,
        inputSchema: {
            type: "object",
            properties: {
                method: { type: "string", description: "agent.action (e.g. 'memory.recall', 'browser.goto')" },
                payload: { type: "object", description: "Arguments for the method (see description above for each method's schema)" }
            },
            required: ["method"]
        }
    };

    const compactTools = [COMPACT_TOOL];

    const COMPACT_TO_LEGACY = {
        "wakeup.brief": "wakeup_brief",

        "memory.store": "memory_store", "memory.recall": "memory_recall", "memory.get": "memory_get",
        "memory.update": "memory_update", "memory.list": "memory_list", "memory.forget": "memory_forget",
        "memory.overview": "memory_overview",
        "memory.links": "memory_links", "memory.cluster": "memory_cluster",
        "memory.embed_heal": "memory_embed_heal",
        "memory.dream_generate": "dream_generate", "memory.dream_status": "dream_status", "memory.dream_inject": "dream_inject",

        "browser.session_create": "browser_session_create", "browser.session_list": "browser_session_list",
        "browser.session_close": "browser_session_close", "browser.session_metadata": "browser_session_metadata",
        "browser.goto": "browser_session_goto", "browser.click": "browser_session_click",
        "browser.fill": "browser_session_fill", "browser.scroll": "browser_session_scroll",
        "browser.type": "browser_session_type", "browser.content": "browser_session_content",
        "browser.evaluate": "browser_session_evaluate", "browser.inspect": "browser_session_inspect",
        "browser.console": "browser_session_console", "browser.wait": "browser_session_wait",
        "browser.fetch": "browser_fetch",
        "harvest.collect": "harvest_collect",
        "harvest.compose": "harvest_compose",
        "browser.research": "research_topic",
        "research.topic": "research_topic",

        "inspector.inspect_code": "inspect_code",

        "codereview.review": "codereview_review",
        "codereview.findings": "codereview_findings",
        "codereview.accept": "codereview_accept",

        "stylereview.review": "stylereview_review",

        "git.read": "git_read_file", "git.tree": "git_list_tree", "git.log": "git_log",
        "git.commit": "git_get_commit", "git.diff": "git_diff", "git.branches": "git_list_branches",
        "git.repo_info": "git_repo_info", "git.search_repos": "git_search_repos",
        "git.search_code": "git_search_code", "git.search_issues": "git_search_issues",
        "git.pr_list": "git_pr_list", "git.pr_get": "git_get_pr",
        "git.issue_list": "git_issue_list", "git.issue_get": "git_get_issue", "git.issue_create": "git_create_issue",
        "git.issue_update": "git_update_issue", "git.issue_comment": "git_add_issue_comment",

        "vision.session_create": "vision_create_session", "vision.session_list": "vision_list_sessions",
        "vision.session_get": "vision_get_session", "vision.session_close": "vision_close_session",
        "vision.analyze": "vision_analyze",

        "image.generate": "image_generate", "image.ingest": "image_ingest",

        "chart.guide": "chart_guide", "chart.render": "chart_render", "chart.svg": "chart_svg",
        "print.render": "print_render", "print.preview": "print_preview",

        "nconvert.convert": "nconvert_convert", "nconvert.capabilities": "nconvert_capabilities",
        "nconvert.items": "nconvert_items", "nconvert.fetch": "nconvert_fetch",
        "nconvert.verify": "nconvert_verify", "nconvert.summarize": "nconvert_summarize",
        "nconvert.enqueue": "nconvert_enqueue", "nconvert.jobs": "nconvert_jobs",
        "nconvert.job": "nconvert_job", "nconvert.cancel": "nconvert_cancel",

        "media.process": "media_process",

        "telemetry.report": "telemetry_report",

        "agents.endpoints": "agents_endpoints", "agents.sessions": "agents_sessions",
        "agents.watch": "agents_watch", "agents.pending": "agents_pending",
        "agents.events": "agents_events",
        "agents.send": "agents_send", "agents.cancel": "agents_cancel",
        "agents.approve": "agents_approve", "agents.create": "agents_create",

        "usage-monitor.usage_scan": "usage_scan", "usage-monitor.usage_status": "usage_status",
        "usage-monitor.usage_snapshot": "usage_snapshot",
        "tool-usage.stats": "tool_usage_stats",

        "llm.query": "query_model",
        "llm.session_create": "llm_session_create", "llm.session_query": "llm_session_query",
        "llm.session_query_status": "llm_session_query_status", "llm.session_query_cancel": "llm_session_query_cancel",
        "llm.session_close": "llm_session_close",

        "vdb.search": "vdb_search", "vdb.status": "vdb_status",
        "vdb.trigger_scan": "vdb_trigger_scan", "vdb.build_index": "vdb_build_index",

        "workspace.stat": "workspace_stat", "workspace.read": "workspace_read",
        "workspace.list": "workspace_list", "workspace.grep": "workspace_grep",

        "storage.stat": "storage_stat", "storage.read": "storage_read",
        "storage.write": "storage_write", "storage.list": "storage_list",
        "storage.move": "storage_move", "storage.delete": "storage_delete", "storage.restore": "storage_restore",
        "storage.search": "storage_search",
        "storage.copy": "storage_copy", "storage.append": "storage_append",
        "storage.replace": "storage_replace", "storage.find": "storage_find",
        "storage.grep": "storage_grep", "storage.batch": "storage_batch",
        "storage.import": "storage_import", "storage.readMany": "storage_readMany", "storage.recent": "storage_recent",
        "storage.search_file": "storage_search_file",
        "storage.resources_list": "storage_resources_list",
        "storage.resources_read": "storage_resources_read",
        "storage.resources_templates": "storage_resources_templates",

        "forge.write": "forge_write", "forge.update": "forge_update",
        "forge.read": "forge_read", "forge.list": "forge_list",
        "forge.delete": "forge_delete", "forge.call": "forge_call",
        "forge.history": "forge_history", "forge.rollback": "forge_rollback",
        "forge.stop": "forge_stop",
        "forge.help": "forge_help",

        "chat.create": "chat_create", "chat.send": "chat_send",
        "chat.models": "chat_models",
        "chat.inject": "chat_inject", "chat.list": "chat_list",
        "chat.status": "chat_status",
        "chat.history": "chat_history", "chat.update": "chat_update",
        "chat.compact": "chat_compact", "chat.delete": "chat_delete",

        "notepad.add": "notepad_add", "notepad.list": "notepad_list",
        "notepad.get": "notepad_get", "notepad.update": "notepad_update",
        "notepad.complete": "notepad_complete", "notepad.remove": "notepad_remove",
        "notepad.promote": "notepad_promote", "notepad.attach": "notepad_attach",
        "notepad.snapshot": "notepad_snapshot",
        "notepad.context_add": "notepad_context_add", "notepad.contexts": "notepad_contexts",
        "notepad.context_rename": "notepad_context_rename", "notepad.context_remove": "notepad_context_remove"
    };

    const routeCompactCall = async (name, args, context) => {
        if (name !== "tools") throw new Error(`Tool ${name} not found`);
        let { method, payload = {} } = args;
        if (!method) throw new Error("method is required (agent.action format, e.g. 'memory.recall')");
        // The tool description advertises the agent.action envelope:
        //   {method:"agent.action", payload:{method:"memory.recall", payload:{...}}}
        // Unwrap it so clients that follow the docs verbatim work (issue #17).
        if (method === "agent.action") {
            const inner = payload?.method;
            if (typeof inner !== "string" || !inner.trim()) {
                throw new Error('agent.action: payload must contain the inner method, e.g. {"method":"agent.action","payload":{"method":"memory.recall","payload":{...}}}');
            }
            ({ method, payload = {} } = payload);
        }

        const legacyName = COMPACT_TO_LEGACY[method] ?? COMPACT_TO_LEGACY[method.toLowerCase()];
        if (legacyName) {
            logger.info(`[Compact] Routing ${method} → ${legacyName}`, null, 'MCP');
            return routeToolCall(legacyName, payload, context);
        }

        // "<agent>.help" is the guess a model makes after seeing forge.help in the
        // description. Only forge has a real guide; for the rest, answer with that
        // agent's methods instead of another "Unknown method" round trip.
        const lower = method.toLowerCase();
        if (lower.endsWith('.help')) {
            const agent = lower.slice(0, -5);
            const siblings = Object.keys(COMPACT_TO_LEGACY).filter((m) => m.toLowerCase().startsWith(`${agent}.`));
            if (siblings.length) {
                return {
                    content: [{
                        type: 'text',
                        text: `${agent} has no "help" method. It exposes:\n${siblings.map((m) => `  ${m}`).join('\n')}\n\n` +
                            'Payload shapes are in this tool description; methods.list lists every agent.'
                    }],
                    isError: false
                };
            }
        }

        // Live registry. The static tool description is baked into the client at
        // connect time, so a client that connected before an agent was added asks
        // for a method it was never told about. This answers "does the server know
        // X" at runtime instead of leaving the caller to guess names.
        if (method === 'methods.list' || method === 'workshop.methods') {
            const filter = typeof payload?.filter === 'string' ? payload.filter.toLowerCase() : null;
            const names = Object.keys(COMPACT_TO_LEGACY)
                .filter((m) => !filter || m.toLowerCase().includes(filter))
                .sort();

            if (filter) {
                const lines = names.map((m) => `${m}  →  ${COMPACT_TO_LEGACY[m]}`);
                return {
                    content: [{ type: 'text', text: `${names.length} method(s) matching "${filter}":\n${lines.join('\n')}` }],
                    isError: false
                };
            }

            const byAgent = new Map();
            for (const m of names) {
                const prefix = m.split('.')[0];
                if (!byAgent.has(prefix)) byAgent.set(prefix, []);
                byAgent.get(prefix).push(m.slice(prefix.length + 1));
            }
            const rows = [...byAgent.keys()].sort().map((agent) => {
                const methods = byAgent.get(agent);
                return `  ${agent} (${methods.length})  ${methods.join(', ')}`;
            });
            return {
                content: [{
                    type: 'text',
                    text: `live methods: ${names.length} across ${byAgent.size} agents\n${rows.join('\n')}\n\n` +
                        'Filter with {"filter":"chart"} to see the handler names.'
                }],
                isError: false
            };
        }

        const prefix = lower.split('.')[0];
        const near = Object.keys(COMPACT_TO_LEGACY).filter((m) => m.toLowerCase().startsWith(`${prefix}.`)).slice(0, 16);
        throw new Error(
            `Unknown method: ${method}.` +
            (near.length ? ` ${prefix} exposes: ${near.join(', ')}.` : '') +
            ' Call methods.list to see what this server knows.'
        );
    };

    // Chat agent tool router: dispatcher-form calls (agent.action method +
    // payload) routed through routeCompactCall → routeToolCall, in-process.
    // The context (including the run-chain for the cycle guard) flows through
    // untouched. `methods` is the advertised catalog source of truth.
    globalContext.toolRouter.call = (method, payload, context) =>
        routeCompactCall('tools', { method, payload }, context);
    globalContext.toolRouter.methods = Object.keys(COMPACT_TO_LEGACY);
    // Full catalog prose (per-method payload shapes) for chat sessions —
    // names alone make spawned models guess argument fields.
    globalContext.toolRouter.description = COMPACT_TOOL.description;

    // GET /mcp/compact - opens SSE stream
    app.get('/mcp/compact', (req, res) => {
        if (!req.headers.accept?.includes('text/event-stream')) {
            res.status(406).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Not Acceptable: Client must accept text/event-stream' }, id: null });
            return;
        }
        const streamId = randomUUID();
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
        });
        mcpStreams.set(streamId, res);
        const keepalive = setInterval(() => res.write(':\n\n'), 15000);
        // Streamable-HTTP carries the owner on every POST (no server-side
        // session object to hang it on), so remember it per stream id.
        streamOwners.set(streamId, ownerFromHeader(req.headers['x-mcp-user']));
        res.on('close', () => {
            clearInterval(keepalive);
            mcpStreams.delete(streamId);
            streamOwners.delete(streamId);
        });
    });

    // POST /mcp/compact - JSON-RPC with compact single-tool routing
    app.post('/mcp/compact', express.json({ limit: '300mb' }), async (req, res) => {
        const msg = req.body;
        logger.info(`[Compact] ${msg.method}`, msg.method === 'tools/call' ? { name: msg.params?.name, innerMethod: msg.params?.arguments?.method } : {}, 'MCP');

        // Cancellation scope for this client. JSON-RPC ids are only unique per
        // client, so a single shared 'http' scope would let one client's cancel
        // abort another's call — and the victim's response is then suppressed,
        // so it hangs. Prefer the MCP session header; fall back to the peer
        // address, which identifies a client on a LAN but not behind a proxy.
        const httpScope = `http:${req.headers['mcp-session-id'] || req.ip || 'anon'}`;

        if (msg.id === undefined || msg.id === null) {
            // Notifications carry no id. The only one we act on is cancellation;
            // everything else is accepted and ignored, as before.
            if (msg.method === 'notifications/cancelled') {
                const { requestId, reason } = msg.params || {};
                cancelInflightCall(httpScope, requestId, reason);
            }
            res.status(202).send('Accepted');
            return;
        }

        switch (msg.method) {
            case 'initialize':
                res.json(jsonrpcResponse(msg.id, {
                    protocolVersion: PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: true }, resources: { listChanged: false } },
                    serverInfo: { ...SERVER_INFO, name: 'workshop' },
                }));
                return;

            case 'ping':
                res.json(jsonrpcResponse(msg.id, {}));
                return;

            case 'tools/list':
                res.json(jsonrpcResponse(msg.id, { tools: compactTools }));
                return;

            case 'resources/list': {
                const storageAgent = globalContext.agents.get('storage');
                const provider = storageAgent?.resources;
                if (!provider) {
                    res.json(jsonrpcError(msg.id, -32002, 'Resources not available: storage agent has no resource provider'));
                    return;
                }
                try {
                    const result = provider.listResources(msg.params || {});
                    res.json(jsonrpcResponse(msg.id, result));
                } catch (err) {
                    res.json(jsonrpcError(msg.id, -32603, err.message));
                }
                return;
            }

            case 'resources/read': {
                const storageAgent = globalContext.agents.get('storage');
                const provider = storageAgent?.resources;
                if (!provider) {
                    res.json(jsonrpcError(msg.id, -32002, 'Resources not available: storage agent has no resource provider'));
                    return;
                }
                const { uri, encoding } = msg.params || {};
                if (!uri) {
                    res.json(jsonrpcError(msg.id, -32602, 'Missing required parameter: uri'));
                    return;
                }
                try {
                    const result = provider.readResource({ uri, encoding });
                    res.json(jsonrpcResponse(msg.id, { contents: result }));
                } catch (err) {
                    res.json(jsonrpcError(msg.id, -32603, err.message));
                }
                return;
            }

            case 'resources/templates/list': {
                const storageAgent = globalContext.agents.get('storage');
                const provider = storageAgent?.resources;
                if (!provider) {
                    res.json(jsonrpcError(msg.id, -32002, 'Resources not available: storage agent has no resource provider'));
                    return;
                }
                try {
                    const result = provider.listResourceTemplates();
                    res.json(jsonrpcResponse(msg.id, { resourceTemplates: result }));
                } catch (err) {
                    res.json(jsonrpcError(msg.id, -32603, err.message));
                }
                return;
            }

            case 'resources/subscribe':
            case 'resources/unsubscribe': {
                res.json(jsonrpcResponse(msg.id, {}));
                return;
            }

            case 'tools/call': {
                const { name, arguments: args } = msg.params || {};
                const progressToken = msg.params?._meta?.progressToken;

                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                });

                const sendEvent = (data) => res.write(`event: message\ndata: ${JSON.stringify(data)}\n\n`);
                const keepalive = setInterval(() => res.write(':\n\n'), 15000);

                const call = beginInflightCall(httpScope, msg.id, args?.method || name);
                const context = {
                    ...globalContext,
                    signal: call.signal,
                    toolUsage: {
                        client: req.headers['user-agent'] || null,
                        session: req.headers['mcp-session-id'] || null,
                    },
                    owner: ownerFromHeader(req.headers['x-mcp-user']) ?? (mcpStreams.has(req.headers['mcp-session-id']) ? streamOwners.get(req.headers['mcp-session-id']) : null) ?? null,
                    progress: (message, progress, total) => {
                        if (!progressToken) return;
                        sendEvent({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress, total, message } });
                    }
                };

                // Client vanished mid-call: treat it as a cancel. A completed call
                // has already cleared its entry by the time the stream closes, so
                // this is a no-op then.
                res.on('close', () => cancelInflightCall(httpScope, msg.id, 'client disconnected', { quietIfMissing: true }));

                try {
                    const toolResult = await routeCompactCall(name, args, context);
                    clearInterval(keepalive);
                    // A cancelled request gets no response — the client already
                    // discarded it (MCP: the receiver SHOULD NOT respond).
                    if (call.signal.aborted) {
                        logger.info(`[Compact] tools/call CANCELLED: ${args?.method || name} — response suppressed`, null, 'MCP');
                    } else {
                        sendEvent(jsonrpcResponse(msg.id, toolResult));
                    }
                } catch (err) {
                    clearInterval(keepalive);
                    if (call.signal.aborted) {
                        logger.info(`[Compact] tools/call CANCELLED: ${args?.method || name} aborted: ${err.message}`, null, 'MCP');
                    } else {
                        logger.info(`[Compact] tools/call FAILED: ${err.message}`, null, 'MCP');
                        sendEvent(jsonrpcError(msg.id, -32603, err.message));
                    }
                } finally {
                    call.end();
                }
                res.end();
                return;
            }

            default:
                res.json(jsonrpcError(msg.id, -32601, `Method not found: ${msg.method}`));
        }
    });

    // Compact legacy SSE transport - serves the single "tools" tool via legacy protocol
    app.get('/sse/compact', (req, res) => {
        const sessionId = randomUUID();
        logger.info(`New compact session`, { sessionId }, 'MCP');

        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
        });

        res.write(`event: endpoint\ndata: /message/compact?sessionId=${sessionId}\n\n`);

        const send = (msg) => sseWrite(res, 'message', msg);
        sessions.set(sessionId, {
            res,
            send,
            client: req.headers['user-agent'] || null,
            owner: ownerFromHeader(req.headers['x-mcp-user']),
        });

        res.on('close', () => {
            logger.info(`Compact session disconnected`, { sessionId }, 'MCP');
            sessions.delete(sessionId);
            // The client is gone but its tool calls are not — stop them. This is
            // the disconnect door the 2026-09-24 spend went out of.
            cancelScopedCalls(`sse:${sessionId}`, 'client disconnected');
        });
    });

    app.post('/message/compact', express.json({ limit: '300mb' }), async (req, res) => {
        const sessionId = req.query.sessionId;
        const session = sessions.get(sessionId);
        if (!session) return res.status(404).send('Session not found');

        const msg = req.body;
        logger.info(`[Compact:legacy] ${msg.method}`, msg.method === 'tools/call' ? { name: msg.params?.name, innerMethod: msg.params?.arguments?.method } : {}, 'MCP');
        if (msg.id === undefined || msg.id === null) {
            // Notifications carry no id. The only one we act on is cancellation;
            // everything else is accepted and ignored, as before.
            if (msg.method === 'notifications/cancelled') {
                const { requestId, reason } = msg.params || {};
                cancelInflightCall(`sse:${sessionId}`, requestId, reason);
            }
            res.status(202).send('Accepted');
            return;
        }

        let result;
        switch (msg.method) {
            case 'initialize':
                if (typeof msg.params?.clientInfo?.name === 'string' && msg.params.clientInfo.name) {
                    session.client = msg.params.clientInfo.name;
                }
                result = jsonrpcResponse(msg.id, {
                    protocolVersion: PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: true }, resources: { listChanged: false, subscribe: false } },
                    serverInfo: { ...SERVER_INFO, name: 'workshop' },
                });
                break;
            case 'ping':
                result = jsonrpcResponse(msg.id, {});
                break;
            case 'tools/list':
                result = jsonrpcResponse(msg.id, { tools: compactTools });
                break;

            case 'resources/list': {
                const storageAgent = globalContext.agents.get('storage');
                const provider = storageAgent?.resources;
                if (!provider) {
                    result = jsonrpcError(msg.id, -32002, 'Resources not available: storage agent has no resource provider');
                } else {
                    try {
                        const listResult = provider.listResources(msg.params || {});
                        result = jsonrpcResponse(msg.id, listResult);
                    } catch (err) {
                        result = jsonrpcError(msg.id, -32603, err.message);
                    }
                }
                break;
            }

            case 'resources/read': {
                const storageAgent = globalContext.agents.get('storage');
                const provider = storageAgent?.resources;
                if (!provider) {
                    result = jsonrpcError(msg.id, -32002, 'Resources not available: storage agent has no resource provider');
                } else {
                    const { uri, encoding } = msg.params || {};
                    if (!uri) {
                        result = jsonrpcError(msg.id, -32602, 'Missing required parameter: uri');
                    } else {
                        try {
                            const readResult = provider.readResource({ uri, encoding });
                            result = jsonrpcResponse(msg.id, { contents: readResult });
                        } catch (err) {
                            result = jsonrpcError(msg.id, -32603, err.message);
                        }
                    }
                }
                break;
            }

            case 'resources/templates/list': {
                const storageAgent = globalContext.agents.get('storage');
                const provider = storageAgent?.resources;
                if (!provider) {
                    result = jsonrpcError(msg.id, -32002, 'Resources not available: storage agent has no resource provider');
                } else {
                    try {
                        const templates = provider.listResourceTemplates();
                        result = jsonrpcResponse(msg.id, { resourceTemplates: templates });
                    } catch (err) {
                        result = jsonrpcError(msg.id, -32603, err.message);
                    }
                }
                break;
            }

            case 'resources/subscribe':
            case 'resources/unsubscribe':
                result = jsonrpcResponse(msg.id, {});
                break;

            case 'tools/call': {
                const { name, arguments: args } = msg.params || {};
                const progressToken = msg.params?._meta?.progressToken;
                const call = beginInflightCall(`sse:${sessionId}`, msg.id, args?.method || name);
                const context = {
                    ...globalContext,
                    signal: call.signal,
                    toolUsage: { client: session.client || null, session: sessionId },
                    owner: session.owner,
                    progress: (message, progress, total) => {
                        if (!progressToken) return;
                        session.send({
                            jsonrpc: '2.0',
                            method: 'notifications/progress',
                            params: { progressToken, progress, total, message }
                        });
                    }
                };
                try {
                    const toolResult = await routeCompactCall(name, args, context);
                    // A cancelled request gets no response — the client already
                    // discarded it (MCP: the receiver SHOULD NOT respond).
                    if (call.signal.aborted) {
                        logger.info(`[Compact:legacy] tools/call CANCELLED: ${args?.method || name} — response suppressed`, null, 'MCP');
                        result = null;
                    } else {
                        result = jsonrpcResponse(msg.id, toolResult);
                    }
                } catch (err) {
                    if (call.signal.aborted) {
                        logger.info(`[Compact:legacy] tools/call CANCELLED: ${args?.method || name} aborted: ${err.message}`, null, 'MCP');
                        result = null;
                    } else {
                        result = jsonrpcError(msg.id, -32603, err.message);
                    }
                } finally {
                    call.end();
                }
                break;
            }
            default:
                result = jsonrpcError(msg.id, -32601, `Method not found: ${msg.method}`);
        }

        // null means the request was cancelled — the client discarded it, so no
        // response is sent (MCP: the receiver SHOULD NOT respond to a cancel).
        if (result) session.send(result);
        res.status(202).send('Accepted');
    });

    // ── Catch-all: unknown routes get a hard, bare 404 ──────────────────
    // No guardrails. No hints. No endpoint menu. A hallucinated route
    // must look unmistakably wrong — not like a documentation index to
    // try variations against. The LLM sees "does not exist" and stops.
    app.post(/.*/, (req, res) => {
        logger.warn(`[Server] Unknown POST route: ${req.originalUrl}`, null, 'MCP');
        res.status(404).json({ error: `Route does not exist: POST ${req.originalUrl}` });
    });

    app.all(/^\/(?!storage|mcp|sse|api|message|favicon\.ico).*/, (req, res) => {
        logger.warn(`[Server] Unknown route: ${req.method} ${req.originalUrl}`, null, 'MCP');
        res.status(404).json({ error: `Route does not exist: ${req.method} ${req.originalUrl}` });
    });

    const server = app.listen(PORT, HOST, () => {
        logger.info(`Server running at http://${HOST}:${PORT}`, null, 'MCP');
        logger.info(`Compact streamable HTTP at http://${HOST}:${PORT}/mcp/compact (1 tool)`, null, 'MCP');
        logger.info(`Compact SSE at http://${HOST}:${PORT}/sse/compact (1 tool)`, null, 'MCP');
    });

    // Keepalive comment lines to prevent proxy/client timeouts
    const keepalive = setInterval(() => {
        for (const [, session] of sessions) {
            session.res.write(':\n\n');
        }
    }, 30000);

    let isShuttingDown = false;

    async function gracefulShutdown(signal) {
        if (isShuttingDown) {
            logger.info(`Shutdown already in progress, ignoring ${signal}`, null, 'SHUTDOWN');
            return;
        }
        isShuttingDown = true;
        logger.info(`Received ${signal}, exiting gracefully...`, null, 'SHUTDOWN');
        clearInterval(keepalive);
        uploadRoutes.shutdown();
        server.close();
        for (const [, session] of sessions) session.res.end();
        sessions.clear();
        await shutdownAll();
        process.exit(0);
    }

    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

    process.on('exit', (code) => {
        logger.info(`Process exiting with code ${code}`, null, 'SHUTDOWN');
    });

    process.on('uncaughtException', async (err) => {
        logger.error('Uncaught exception, shutting down', err, 'FATAL');
        await gracefulShutdown('uncaughtException');
    });

    process.on('unhandledRejection', async (reason, promise) => {
        logger.error('Unhandled rejection, shutting down', reason, 'FATAL');
        await gracefulShutdown('unhandledRejection');
    });
}

start().catch(err => {
    process.stderr.write(`FATAL: ${err?.stack || err}\n`);
    logger.error('Failed to start server', err, null, 'FATAL');
    process.exit(1);
});
