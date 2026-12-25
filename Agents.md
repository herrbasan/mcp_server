# MCP Server Workshop — LLM Briefing

**Project**: `mcp_server` (herrbasan/mcp_server)
**Purpose**: Centralized MCP server running as an independent HTTP service. Meta-MCP with nested agent modules.
**Prime directive**: `D:\MCP_Storage\documentation\Workshop\Agents_Prime.md` (in storage) — read this first on every session.
**Tool reference**: `D:\MCP_Storage\documentation\Workshop\workshop.md` (in storage) — full tool catalog and usage patterns.

> **Documentation is a storage citizen.** The `documentation` agent was removed (2026-07-25). All curated docs live under `D:\MCP_Storage\documentation\` and are indexed by the VDB `storage` collection (folder `documentation`). Access them with `storage.read`/`storage.write` (paths like `documentation/Workshop/workshop.md`) and `vdb.search` (folder `documentation`). There is no separate documentation endpoint.

## Architecture

- **Entry point**: `src/server.js` — HTTP server on port 3100.
- **Transport**: Per-session SSE mapped by `sessionId`.
- **Gateway client**: `src/gateway-client.js` — WebSocket to central LLM Gateway at localhost:3400.
- **Agents**: `src/agents/` — agents (read-only VS Code agent-host observation), browser, chart, chat, codereview, dreaming, forge, github, harvest, image, inspector, llm, memory, nconvert, notepad, print, research, storage, stylereview, telemetry, vision.
- **Loader**: `src/agent-loader.js` — loads agents and registers tools.
- **Config**: `config.json` (non-sensitive) + `.env` (sensitive).

## Important Conventions

- **Vanilla JS only** (ES modules). No TypeScript. No unnecessary abstractions.
- **Fail fast, fail loud**: no silent fallbacks, no defensive defaults.
- **Use IDE file tools** for edits; do not use terminal scripts to modify files.
- **Absolute paths only** for file references in tools (`D:\...` or `\\server\share\...`).
- **Local git state wins**: never pull/fetch/rebase/merge/reset/checkout over uncommitted changes without explicit user approval.

## MCP Endpoints

The server exposes the single unified `tools` tool on two transports (the legacy per-tool endpoints were removed 2026-08-04):

- **`/mcp/compact`** — streamable HTTP. For modern MCP clients.
- **`/sse/compact`** + **`/message/compact`** — legacy SSE transport. For VS Code Copilot and older SSE-only clients.

Both route all agent methods via `agent.action` (e.g. `storage.write`, `memory.recall`).

## Adding a New Tool

1. Create agent under `src/agents/<name>/`:
   - `config.json` with `agent`, `description`, `tools[]`
   - `index.js` exporting `init(context)` + one handler per tool
2. Add defaults to `config.json` under `agents.<name>` if needed.
3. Wire into `src/server.js`:
   - Add methods to `COMPACT_TOOL` description.
   - Add `agent.action` → `legacy_tool_name` mappings in `COMPACT_TO_LEGACY`.
4. Restart server **and reconnect every client**. A client copies the tool
   description when it connects, so a newly registered agent is invisible to a
   session that was already open — it will answer "Unknown method" for a method
   the server has. `methods.list` returns the live registry, which is how you tell
   "not registered" apart from "stale client copy".

## Tool Handler Return Format

All handlers must return:

```javascript
{ content: [{ type: 'text', text: '...' }], isError: false }
```

Plain objects cause compact-endpoint clients to fail with `r.content is not iterable`.

## Gateway Client

Use task-based routing. Examples:

```javascript
const gateway = createGatewayClient(wsUrl, httpUrl);
await gateway.chat({ task: 'query', messages: [...], systemPrompt: '...' });
await gateway.embedText('query');
```

Model routing is handled by the Gateway. Do not rely on a `models` section in `config.json`.

## Key Directories

- `src/` — server, gateway client, agent loader, agents.
- `src/agents/` — agent implementations.
- `src/upload.js` — upload handoff: `POST /upload` streams bytes to
  `data/uploads/<id>/<name>` and returns the absolute path any path-taking tool
  consumes directly; `/nconvert/upload` reuses the same writer. Spec:
  `docs/upload-handoff-spec.md`, reference: `documentation/tools/upload.md`,
  tests: `npm run test:upload`.
- `src/agents/agents/` — disposable VS Code Agent Host Protocol observer, explicit chat controller, and approval surface. Attaches to existing editor-owned named-pipe hosts and exposes `agents.endpoints`, `agents.sessions`, `agents.watch`, `agents.send`, `agents.cancel`, `agents.approve`, and `agents.create`, plus the `/agents` board and `/agents/events` SSE. Fresh creation uses only host-supported `resolveSessionConfig` + `createSession`; no additional chat creation, host files/terminals, persistence, model calls, host lifecycle operations, or new dependencies. Chat/approval dispatches are explicit and never auto-retried; terminal state is separated from conservative outcome classification. Controlled by `agents.agents.disabled`; connections and bounded event rings are RAM-only. The browser-independent durable receiver is `D:\SRV\LLM-Gateway-Chat\server\agent-tasks.js`. Spec/gates: `docs/agent-host-integration-proposal.md`; references: `documentation/tools/agents.md`, `D:\SRV\LLM-Gateway-Chat\docs\agent-task-receiver.md`; tests: `npm run test:agents` and `npm --prefix D:\SRV\LLM-Gateway-Chat run test:agent-tasks`.
- `src/agents/codereview/` — Prime-Directive code review agent (spec: `docs/codereview-spec.md`, reference: `documentation/tools/codereview.md`). JavaScript AST + Rust structural tier-0 analysis; **every snapshotted text file** (code, config, docs, data, extensionless) stays model-review eligible, with generic tier-0 coverage explicitly reported. Direct parallel pipeline: tier-0 ranks targets deterministically and dispatches isolated parallel per-file reviews with 1-hop context, hard file/time/token budgets, per-call telemetry ledger, and the deterministic bias validator; per-target failures or budget stops return a persisted PARTIAL report instead of discarding completed findings; snapshots under `data/codereview/`; automated acceptance gate is JavaScript-only and refuses other languages loudly; tests: `npm run test:codereview`.
- `src/agents/stylereview/` — UX/UI, NUI-pattern, and SVG/chart style review agent. Tier-0 deterministic Chromium geometry/spacing/typography/contrast/SVG/NUI probe + single-pass LLM UX/taste critique (`stylereview.review`). NUI pages inject the complete nui_wc2 registry, LLM cheatsheet, and component/addon docs; deterministic checks distinguish definite contract misuse from component opportunities and flag bespoke inline/stylesheet overrides on NUI components and their documented native children. The full-DOM audit includes dormant controls, and `probeInteractions` follows bounded multi-step usage flows while avoiding submit/destructive actions; reference: `documentation/tools/stylereview.md`; tests: `npm run test:stylereview`.
- `docs/` — working documents (plans, handovers, notes). (Curated reference docs live in storage under `D:\MCP_Storage\documentation\`, not here.)
- `documentation/` — in-repo reference docs: `fileops.md` (shared file-ops engine), `html-to-markdown.md` (shared HTML→CommonMark converter) and `documentation/tools/` (the full tool catalog — one doc per system plus `tools/overview.md` index).
- `data/` — runtime data: dream maps, forge tools, storage, VDB index. Memories, notepad items and code-review findings live in the nDB service (`ndb serve`), not in this tree.
- `data/chat/sessions/` — persistent headless chat sessions (one pretty-printed JSON per session, owned by the `chat` agent).
- `src/nCharts` — nCharts submodule (SVG diagrams).
- `src/nui_wc2` — nui_wc2 submodule, canonical MD-Blocks renderer used by the print agent.
### nConvert (universal document ingest)

**The engine is not in this repo.** Conversion, job records and the artefact
folders belong to `ndeck-server` (`D:\DEV\nDeck`); the tools below are
an HTTP proxy to it (`agents.nconvert.serviceUrl`, default
`http://127.0.0.1:3300`) and keep their names, arguments and response shapes.
The `nConvert/` submodule, its N-API build, the ingest queue and the native
process pool were removed from mcp_server on 2026-11-11 — do not reintroduce
them here. Engine spec: `nDeck/nConvert/docs/SPEC.md`; backend plan:
`nDeck/docs/rust-backend-plan.md`.

Lane status (2026-11-11): **mechanical is live** for every format the engine
supports — txt/csv/tsv/md (validated passthrough), json/yaml/toml/xml, pdf text,
docx/doc, pptx, xlsx/xlsb/xls, odt/odp/ods, epub, eml/mbox, rtf. `depth: "deep"`,
OCR of scans/standalone images, `nconvert.summarize` (L0) and `nconvert.verify`
(audit) are not implemented in the service yet: each answers with an explicit
refusal naming what is missing, never a silent downgrade to mechanical output.
An unreachable service is a loud error naming the URL and the start command.

- **MCP tools**: `nconvert.convert` / `nconvert.enqueue` (mechanical inline;
  identical bytes with the same settings reuse the item, `force: true`
  reconverts), `nconvert.jobs`, `nconvert.job` (`since`, `activityLimit`),
  `nconvert.cancel`, `nconvert.capabilities`, `nconvert.items`,
  `nconvert.fetch`, `nconvert.summarize`, `nconvert.verify`.
- **Artefact**: a self-contained item under storage `ingest/<id>/` —
  `original.<ext>` (provenance), `document.md` (L1 MD-Blocks + conversion
  frontmatter), `meta.json` (detection verdict, stats, ALL warnings),
  `item.json` (manifest), `assets/` (extracted binaries). The folder relocates
  as a unit.
- **NUI UX** (`/nconvert`): source harness with drag/drop upload and server paths,
  live route totals + timed steps + filterable decision log, and NUI-rendered
  L0/L1 results with layer links. Uploads use raw octet-stream bodies under the
  existing input cap and are cleaned at completion. MCP submit/job responses carry
  structured `ui` actions (`/nconvert?job=…` or `?item=…`), so an LLM can open the
  progress/result surface directly. Files: `ui-api.js`, `ui.html`, `ui.js`, `ui.css`.
- **REST + SSE** (dashboard surface): `GET/POST /nconvert/jobs`,
  `GET /nconvert/jobs/:id` (`?since=N`), `POST /nconvert/jobs/:id/cancel`,
  `POST /nconvert/upload`, `GET /nconvert/items/:id`,
  `GET /nconvert/events` (SSE: `queue.snapshot` on connect, then `job.*`), and
  `GET /files/<path>` — a proxy to the engine's artefact namespace, which stays
  same-origin for the review UI (the service binds loopback).
- **Tests**: `npm run test:nconvert` runs `nconvert-service-smoke.mjs` (the MCP
  proxy against a live service) and `nconvert-ux-test.mjs` (page, upload, item
  payload, `/files` proxy). Both require nDeck to be running.
- Operator doc: `documentation/tools/nconvert.md`; handover:
  `docs/nconvert-handover.md`. The MCP server is nPM service
  `agent_orchestrator` — restart via
  `POST http://192.168.0.100:9333/api/services/agent_orchestrator/restart`
  (permitted for this project).
- `tests/` — benchmarks and quick tests.
- `_Archive/` — archived modules and old plans.

### Print (MD-Blocks → PDF)

- **MCP tools**: `print.render` (NUI → Chromium PDF + exact PDFium page previews)
  and `print.preview` (rasterize selected pages of an existing PDF).
- **PDFium** left this repo with the nConvert engine: `agents.print.pdfiumModule`
  and `agents.print.pdfiumPath` name the addon and its DLLs inside the engine
  installation. Both are required at startup, so a missing addon stops the agent
  with the path in the message rather than failing the first preview.
- **Visual page editor**: path-based `print.render` results advertise a structured
  `ui` action (`Edit page breaks`, `/print?path=…`, `mode: preview`) so chat can
  open the editor from the tool bubble; inline-markdown renders omit it. At
  `/print?path=vita/vita_ai_change_manager_v4.md`, the editor shows exact PDF
  pages and breaks them on the paper itself — hovering a page reveals a
  line and handle at each semantic target's real vertical position; clicking sets
  that break and clears any other within 2.5% of a page height. Targets are
  sections, blocks, columns **and paragraphs** (content-addressed `p-<hash>`
  IDs; boxed presets are excluded so a break cannot tear a card). Break-only changes
  reuse the session's loaded Chromium page (~1 s); style/format/orientation/
  section-per-page reload it (~2.5 s). Changes rerender
  non-destructively; Save writes `print.breakBefore`/`print.breakAfter` plus the
  visible design options to frontmatter. Target geometry comes from nConvert
  `searchText` reading absolute-positioned marker spans out of the PDF text
  layer (page **and** y), not from DOM guesses.
- **Hosted editor lifecycle events** (#74): the chat parent may append an opaque
  `hostInstanceId` and exact `parentOrigin` to `/print`. When that origin is in
  `agents.print.parentOrigins`, the editor posts `saved` and `closed`
  `workshop-app` messages to that parent only. `saved` fires after the source
  write and verification render, with path/new SHA/pdfUrl; save success never
  depends on host notification, and notification failure is reported separately.
  The editor never learns the chat conversation id or calls the chat backend.
  `/print` sends a route-scoped CSP `frame-ancestors` for the same configured
  origins; other routes are unchanged. Headless `print.render` has no events.
- Canonical renderer: `src/nui_wc2` submodule (`nui.util.markdownToHtml`), not a
  second Markdown implementation. Semantic `breakBefore`/`breakAfter` IDs
  (caller or frontmatter), source `preset=page-break`, and section-per-page are
  supported.
- Editorial/minimal/classic profiles; larger type gets lighter. Full four-edge
  bleed chrome with automatic inset/gap sizing and native `{{page}}`/`{{pages}}`.
- Full contract and examples: `documentation/tools/print.md`.
  Validation: `npm run test:print`.

## Memory System (nDB + nVDB)

The `memory` agent uses a two-database architecture (mirrors the LLM Gateway Chat app):

- **nDB** (`memories` DB mounted by `ndb serve` at `ndb.serviceUrl`, default `http://127.0.0.1:8323`) — standalone Rust document service (`D:\DEV\nDB`, **v3.0.0**). RAM-first: authoritative `DocVal` documents in RAM with persisted typed Hash/BTree indexes, an op-level WAL with a `Commit` boundary and group commit, non-blocking compaction (`pending_wal_gen`), bounded change ring, soft-delete via tombstones. Nothing is mmap'ed. Reached over HTTP through `src/lib/ndb-client.js` — zero NAPI addons anywhere. The standalone contract (Phase 4A) also gives us `POST /search`, `query.text`, `sort_keys`, `cursor`, `max_scan_docs`, `GET|PUT /schema`, `POST /profile/classification` and `POST /doc/:id/peek`.
- **nVDB** (`memory` collection in the shared `nvdb serve` at `agents.vdb.serviceUrl`, default `http://127.0.0.1:3510`) — vector index for embedding search. The memory agent receives the VDB agent's HTTP client via `dependsOn: "vdb"` (plus the effective `embeddingPath`, `queryInstruct`, `fuzzyEdits`, `relevanceFloor`, `rerankerLoaded`, `hybrid`/`rerank` settings) and searches `memory` directly; it caches no index state. The serve process owns the on-disk collection.
- **Query facade** (`src/lib/ndb-query-facade.js`) — the embedded coordinator for both engines (spec §1/§5, no third service): objects, writes, peeks and schema always go to nDB; list/search run on nVDB only when it is online, not rebuilding, its `as_of_seq` covers the read-your-writes watermark and the field mapping projects every requested field; `vector`/`hybrid`/`rerank` raise `NvdbUnavailableError` rather than silently degrading to a lexical scan. Every result names the engine that served it (`engine: 'ndb' | 'nvdb'`).
- **Incremental sync** (`syncMemoryIndex({ forceRebuild })`, `src/agents/memory/index.js`) — the `memories` DB's monotonic `seq` change feed is the sync source, not a full scan. `GET /v2/dbs/memories/lineage` gives `{ source_epoch_uuid, last_seq, min_available_seq }`; `GET /changes?since=&limit=500` is drained in batches (deduped per `_id`, highest seq wins; `_meta` ignored; upserts/deletes committed to nVDB **before** `POST /v2/collections/memory/watermark`). A malformed change is skipped and logged instead of thrown (one bad record must never hold the watermark behind and wedge every write — #106); `description` is validated as a non-empty string at the write boundary before any nDB write. Startup, every `memory.store/update/forget` (watermark advanced directly only on a provably contiguous `prev+1 === seq`) and a light periodic catch-up (`agents.memory.syncIntervalMinutes`, default 5, `0` off) all run it — normal restarts are O(changes).
- **Auto-rebuild**: no watermark, a changed `source_epoch_uuid`, a degraded watermark, `409 cursor_expired` after compaction, or `forceRebuild: true` rebuild from a pinned `GET /v2/dbs/memories/snapshot` (paged by `snapshot_id`), hash-diffed against `fingerprints` so unchanged docs keep their vectors, then catch up incrementally. A same-epoch watermark with `synced_seq > last_seq` throws — never silently repaired.

The legacy `data/memories.json` (37MB, inline embeddings) is kept as a cold backup and vector source for backfill. It is no longer read or written by the memory agent at runtime.

The dreaming agent accesses memories via `await memoryAgent.memories.iter()` (async, backed by a pinned `GET /v2/dbs/memories/snapshot`) and counts them with `await memoryAgent.memories.count()`.

## Notepad (deliberate state)

The `notepad` agent (`src/agents/notepad/`) stores ideas (pins), tasks with flat
step checklists, important dates (optionally yearly recurring), contacts, and
file attachments (nDB bucket, SHA-256 dedup). It is deliberate state — NOT
memory; don't merge the two. Two boards (`owner: david | machine`);
registry-validated contexts; `body` long-payload delivered only via
`notepad.get`.

Its `notepad` database is mounted by `ndb serve` (`config.ndb.serviceUrl`, name
`config.ndb.dbs.notepad`; `agents.notepad.ndbUrl` / `agents.notepad.dbName`
override) and reached over HTTP through `src/lib/ndb-client.js`. The agent
fails loudly at startup when the service is unhealthy or the DB is not mounted.
List filtering runs Rust-side (`POST /query`), mutations are single atomic
`PATCH` operations (including dotted `steps.<i>.done`), and attachments use the
service's file buckets — new uploads carry the full 64-hex SHA-256, while
converted databases keep serving 8-hex legacy filenames.

- **MCP tools**: `notepad.add/list/get/update/complete/remove/promote/attach/snapshot`
  + `notepad.context_add/contexts/context_rename/context_remove`.
- **`notepad.snapshot`** is the Today view (optional per-context project-start
  view / overdue / due-soon / open tasks with step progress / upcoming dates /
  recent ideas / stale pins / context footer), computed on read. Session-start
  priming reads this; project work starts with `snapshot(context)` (pin check).
- **REST API** on the same server: `/notepad/items*`, `/notepad/snapshot`,
  `/notepad/files/:hash.:ext`, `/notepad/items/:id/attachments` (raw upload),
  `/notepad/contexts*`. Consumed by the shared notepad component (localweb
  dashboard + chat app).
- **Boundary**: the dreaming system and background automation never touch the
  notepad — mutations only via explicit `notepad.*` calls from David or an
  active session. Stale pins are surfaced, never auto-archived.
- Details: `documentation/tools/notepad.md` (spec: `scratch/notepad-proposal.md`).

## VDB Retrieval

**Production retrieval runs on `nvdb serve` (nVDB v2 HTTP, zero NAPI in Node; verified at `main` `24ac535`, 2026-11-22).** `mcp_server` talks to `nvdb serve --dir <path> --host 127.0.0.1 --port 3510 --reranker-model <modelDir>` over localhost HTTP via `src/agents/vdb/v2-client.js` (no `.node` addon, no 268 MB ONNX runtime in Node). Embeddings come from the Gateway `/v1/embeddings` route (`qwen3-embedding-4b`, hosted on Fatten / nBed).

- **Hybrid + Level-2 rerank**: Tantivy BM25F (exact titles, paths, German compound `body_parts`, bounded 1-edit fuzzy, native columnar `folder`/`ext`/`category` pre-filters) + `content_hash`-keyed 2560-dim dense vectors (`qwen3-embedding-4b`, Qwen3 `Instruct:` query prefix) fused by **adaptive query-shape RRF** (`src/agents/vdb/search-options.js`, `rrfK: 20`, `candidateK: 200`, `maxPerDocument: 2`, `diversityField: parent_id`: `exact-id` `l=1.0/v=0.2/rw=0.2`, `exact-short` `l=1.0/v=0.3/rw=0.2`, `mixed-exact` `l=0.5/v=1.0/rw=0.6`, `single-term` `l=0.8/v=1.0/rw=0.6`, `semantic` `l=0.3/v=1.0/rw=0.6`; explicit per-request `search` overrides — including `adaptive: false` — always win), then Level-2 ONNX cross-encoder reranking (`/level2`, `shortlist: 12`, auto-expanded to `max(top_k, shortlist)` unless the caller passes an explicit `search.shortlist`; weight 0.6 default, adaptive 0.2/0.6; `relevanceFloor: 0.05`). If `agents.vdb.rerank.enabled` is true and `/health` reports `reranker_loaded: false`, startup aborts loudly.
- **Multi-collection merge** (`src/agents/vdb/merge.js`): concurrent `Promise.all` per collection, then a rank-preserving merge (`1/(5+rank) × (0.35 + 0.65 × best rerank score)`) that never re-sorts one collection's own order; rejected collections are dropped when another collection has accepted hits, and a single collection returns verbatim.
- **Shared serve**: `nvdb serve` holds the `storage`, `memory` and `chat` collections. `mcp_server` creates/uses only `storage` and `memory`; `chat` belongs to the chat app.
- **Connectors & integrity**: `src/agents/vdb/storage-connector.js` (non-blocking `fs.promises.readdir` with 50ms yield budget, `.nvdb_ignore` + `agents.vdb.ignore`, BLAKE3 `v2-hash.js` envelope diffing, async `/pending_embeddings` → page-batched `/attach_vectors` CAS drain) and `src/agents/memory/index.js` (authoritative `nDB` + `nvdb serve` `memory` collection with promoted `category` filter). Both expose `integrityCheck({ checkVectors })` against `POST /v2/collections/:name/integrity_check`.
- **Verification**: `npm run test:v2` runs `tests/v2-hash.test.mjs`, `tests/search-options.test.mjs`, `tests/vdb-merge.test.mjs`, and `tests/nvdb-v2-e2e.test.mjs` (full local `nvdb.exe serve --reranker-model` E2E gate; its Phase 4a block proves incremental catch-up from direct `ndb` writes, `409 cursor_expired` → automatic snapshot rebuild after compaction, epoch-change rebuild, and the loud same-epoch watermark-ahead failure). Live benchmarks: `node scripts/eval-hybrid-fusion.mjs` (golden-query fusion) and `node scripts/eval-realworld-e2e.mjs` (multi-collection end-to-end).

## Running

```bash
npm start       # production
npm run dev     # watch mode
```

Bind `HOST=0.0.0.0` in `.env` for remote access.

## Useful Links

- Prime directive: `D:\MCP_Storage\documentation\Workshop\Agents_Prime.md`
- Tool reference: `D:\MCP_Storage\documentation\Workshop\workshop.md`
- LLM Gateway WebSocket API: `docs/LLM_GATEWAY_WEBSOCKET_API.md`
- LLM Gateway REST API: `docs/LLM_GATEWAY_REST_API.md`
