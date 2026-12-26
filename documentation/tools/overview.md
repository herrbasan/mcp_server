# Tool Catalog — Overview

Index of every agent and tool in the MCP server with links to the detailed
reference docs. Last verified 2026-12-12.

Detailed docs live in this folder, one file per system. Shared infrastructure is
documented alongside: `documentation/fileops.md` (root-confined file operations)
and `documentation/html-to-markdown.md` (HTML→CommonMark conversion, used by
`browser.content` `mode: 'markdown'`).

## How tools are invoked

One unified tool: **`tools`**. Every call is
`{ method: "<agent>.<action>", payload: { …args } }` — ALL arguments go inside
`payload`, never top-level. `args.X is required` almost always means wrong
nesting level.

- Transports: `/mcp/compact` (streamable HTTP) and `/sse/compact` +
  `/message/compact` (legacy SSE). Both route identically via the server's
  compact→legacy method map (`COMPACT_TO_LEGACY` in `src/server.js`).
- Every tool returns `{ content: [{ type: "text", text: "…" }], isError? }`.
  Plain objects break compact clients.
- Errors are `isError: true` with the message in `content[0].text` — check it
  before assuming success.
- Loader guarantees: agents load in `dependsOn` topological order; a
  config-advertised tool without an exported handler kills the server at boot
  (`process.exit(1)`); shutdown runs in reverse order. Agents can be disabled
  via `agents.<name>.disabled`.

## The systems

| Agent(s) | Methods | One-liner | Doc |
|---|---|---|---|
| **wakeup** | `wakeup.brief` | Deterministic, read-only session-start wake-up brief assembling Now (telemetry + quotas), Recent (newest memories + dream-map pulse + optional topic recall), Us (recent `the-between`), and Commitments (notepad) with per-source timestamps and loud per-source failures. | [wakeup.md](wakeup.md) |
| **memory** | `memory.store/recall/get/forget/list/update/overview/embed_heal` | Persistent cross-session memory: nDB store + nVDB vectors, hybrid semantic+lexical recall, knowledge-map overview. | [memory.md](memory.md) |
| **dreaming** | `memory.dream_generate/dream_status/dream_inject` | Consolidation pipeline (every 15 min): clusters, bridges, scores, wildcards. No `dream.*` namespace. | [memory.md](memory.md) |
| **storage** | `storage.*` (18 file ops + `storage.resources_*`) | Root-confined file store (`D:\MCP_Storage`) with snapshots, trash, bulk ops, semantic search, REST + MCP resources. | [storage.md](storage.md) |
| **workspace** | `workspace.stat/read/list/grep` | Read-only source-tree mounts with realpath confinement, sensitive-file denial, bounded partial reads and grep; never indexed or mutated. | [workspace.md](workspace.md) |
| **vdb** | `vdb.search/status/trigger_scan/build_index` | nVDB v2 over the shared `nvdb serve` (`:3510`): hybrid BM25F + dense search with adaptive RRF, Level-2 ONNX rerank and rank-preserving multi-collection merge; syncs storage files every 5 min and owns the `memory` collection. No addon or ONNX runtime in Node. | [vdb.md](vdb.md) |
| **browser** | `browser.fetch`, `browser.session_*`, `browser.goto/content/click/fill/type/evaluate/scroll/inspect/console/wait` (15) | Persistent headless Chrome (Puppeteer) with idle-timeout session lifecycle, plus `browser.fetch`: one URL in, rendered Markdown written to storage, path returned. | [browser.md](browser.md) |
| **harvest** | `harvest.collect` | Pass 1 of docs harvesting: discover a seed's section, render every page into storage, write a manifest listing every discovered link. No model. | [harvest.md](harvest.md) |
| **research** | `research.topic` | Multi-engine search → scrape → cite-tracked synthesis + confidence evaluation, with unretrieved sources named in the report. | [browser.md](browser.md) |
| **forge** | `forge.write/update/read/list/delete/call/stop/history/rollback/help` | Git-versioned custom tools executing in isolated worker threads. | [forge.md](forge.md) |
| **agents** | `agents.endpoints/sessions/watch/send/cancel/approve/create` | Observe and orchestrate live VS Code sessions over AHP, including genuinely fresh session provisioning. Includes `/agents` board + SSE, bounded scoped watches, explicit send/steer/cancel/approve, conservative terminal outcomes, and the durable chat-task watch contract. | [agents.md](agents.md) |
| **chat** | `chat.create/models/send/inject/list/status/history/update/compact/delete` | Named headless LLM sessions, persisted to disk, full workshop tool access. | [chat.md](chat.md) |
| **llm** | `llm.query`, `llm.session_create`, `llm.session_query`, `llm.session_query_status`, `llm.session_query_cancel`, `llm.session_close` | One-shot clean-context queries + in-memory pinned sessions with opt-in async query handles, polling, and cancellation. | [llm.md](llm.md) |
| **github** | `git.read/tree/log/commit/diff/branches/repo_info`, `git.search_repos/code/issues`, `git.issue_*`, `git.pr_list/get` (17) | GitHub REST relay (read-heavy; issue writes). Needs `GIT_TOKEN`. | [github.md](github.md) |
| **vision** | `vision.session_create/analyze/get/list/close` | Multi-pass image analysis with region/grid focus, preprocessed via nMedia. | [vision.md](vision.md) |
| **image** | `image.generate`, `image.ingest` | Generation via the gateway (webp sizes + PNG original + sidecar), and `image.ingest`: an existing image returned as an image block. Whether the caller actually sees it depends on the model provider extension — see [vision.md](vision.md). | [image.md](image.md) |
| **media** | `media.process` | nMedia proxy: storage path in → rasterize/transcode → storage path out (SVG→PNG, thumbnails, m4a→mp3, video→keyframe). Blank-render guard. Bytes never enter a context. | [media.md](media.md) |
| **chart** | `chart.guide`, `chart.render` | Deterministic SVG diagrams from a semantic spec (nCharts, vendored submodule). A `frame` composes the drawing into a slide box (16:9 full, 8:9 half); `style: "sketch"` draws it hand-drawn as pure vector. No geometry keys; audits before writing; the spec sidecar is the diagram's source. | [chart.md](chart.md) |
| **nconvert** | `nconvert.convert`, `enqueue`, `capabilities` live; legacy `jobs`, `job`, `cancel`, `items`, `fetch`, `summarize`, `verify` refuse explicitly | Standalone `D:\DEV\nConvert` nHttp/nLogger microservice with isolated PDFium worker. Mechanical inline conversion into configured `storage/ingest`: `document.md`, `meta.json`, optional `assets/`, `original`, and `item.json`; returns manifest + absolute paths, with hash/settings reuse and `force`. No nDB, nDeck, NAPI fallback, review UI, job queue or MCP layer reader in this slice. | [nconvert.md](nconvert.md) |
| **upload** | — (HTTP routes, no MCP tool) | `POST /upload` streams a raw body to `data/uploads/<id>/<name>` and returns an absolute `path` handle any path-taking tool consumes directly; `GET /upload/:id` metadata-only, `DELETE /upload/:id`. Streamed 4 GB cap, TTL sweep, disk guard; never serves bytes back. The legacy `/nconvert/upload` specialization is not registered by the standalone nConvert adapter slice. | [upload.md](upload.md) |
| **print** | `print.render`, `print.preview` | MD-Blocks → PDF through canonical nui_wc2 + Chromium. Semantic `breakBefore`/`breakAfter`, source page-break presets, section pages and repeated chrome. The reply is a text page map (page and position per break target); PDFium rasters of the actual PDF are made only for named pages. | [print.md](print.md) |
| **inspector** | `inspector.inspect_code` | Whole-file code review through the gateway with the house system prompt. | [inspector.md](inspector.md) |
| **codereview** | `codereview.review`, `codereview.findings`, `codereview.accept` | Prime-Directive codebase review: tier-0 deterministic ranking + parallel isolated per-file reviews with 1-hop context, hard budgets, per-call telemetry ledger, bias validator, report-first, acceptance gate runs the paired test (fail before, pass after). | [codereview.md](codereview.md) |
| **stylereview** | `stylereview.review` | Chromium UX/UI/SVG review with deterministic geometry, NUI-contract/custom-style checks, full nui_wc2 documentation injection, semantic UX inventories, and opt-in bounded multi-step usage flows. | [stylereview.md](stylereview.md) |
| **telemetry** | `telemetry.report` | Lab report from localweb2: environment, hardware, alerts, cluster, services + nPM LLM log findings. | [telemetry.md](telemetry.md) |
| **notepad** | `notepad.add/list/get/update/complete/remove/promote/attach/snapshot` | Deliberate state — ideas, tasks with step checklists, dates, contacts, bucket attachments. `snapshot` = Today view; REST at `/notepad/*` for manual edits and dashboard components. | [notepad.md](notepad.md) |
| **usage-monitor** | `usage_scan`, `usage_status` | LLM subscription usage collector: 8 providers (browser sessions + direct APIs) folded into one normalized snapshot on a 10-min timer, served as `/usage-limits.json` for the localweb2 card. | [usage-monitor.md](usage-monitor.md) |
| **tool-usage** | `tool-usage.stats` | One asynchronous nDB row per completed workshop call (canonical name, outcome, duration, exposed identity; never arguments), bounded queue, shutdown drain, 30-day raw retention, and on-demand tool/client/daily aggregates. | [tool-usage.md](tool-usage.md) |

## Cross-cutting dependencies

- **nVDB v2 serve** (`http://127.0.0.1:3510`, `agents.vdb.serviceUrl`) — the
  retrieval engine, a standalone process started with
  `nvdb serve --dir <path> --port 3510 --reranker-model <modelDir>`. It hosts
  the `storage`, `memory` and `chat` collections; `mcp_server` creates/uses
  only `storage` and `memory`. Startup aborts if the serve is unreachable or if
  `agents.vdb.rerank.enabled` is true while `/health` reports
  `reranker_loaded: false`.
- **LLM Gateway** (`ws://localhost:3400`, `http://localhost:3400`) — all model
  traffic: chat (tasks: query, synthesis, analysis, vision, inspect, local,
  dreamer/distiller), embeddings (foreground + background batch), predict.
  Routing is task-based; `chat.models` / `forge.help` / `llm.session_create`
  are the model-discovery points.
- **nMedia** (`http://localhost:3500`) — media processing: `/v1/process` jobs
  (media.agent), `/v1/process/image` inline (image + vision preprocessing,
  `image_attach` downscale in the chat app).
- **localweb2 / nPM** (`:4445` / `:9333`) — telemetry sources.
- **nDB submodule** (`nDB/`) — native document store (memories). The memory
  agent refuses to boot on a binary older than the v1.3 delta-op index fix.
- **fileops** (`src/lib/fileops.js`) — the shared confinement/snapshot/atomic-
  write engine under storage (and forge ctx). See `documentation/fileops.md`.

How the contexts interoperate — render→attach→inspect, describe vs see, the
storage box as the only interchange — is formalized in
[`documentation/pathways.md`](../pathways.md).

## Gotchas register

Things that bite if you don't know them (each detailed in the linked doc):

- Storage utf8 reads return RAW TEXT; a JSON object response is a pointer
  (`inline:false` → HTTP fetch; `truncated:true` → window with offset+length).
  64 KB inline threshold. [storage.md](storage.md)
- `storage.write` is FULL-FILE replacement — for sections use `storage.replace`.
  [storage.md](storage.md)
- Forge `maxTimeout` is 600 000 ms (config), not the 900 000 code default;
  timeouts are idle-based with a 30-min absolute cap. [forge.md](forge.md)
- Chat recursion is cycle-guarded; hop cap 25; `chat.status` is in-memory
  only. [chat.md](chat.md)
- `research.topic`: engines are `google`, `bing`, `duckduckgo` — all three run in
  parallel by default; `max_pages` default is 5. [browser.md](browser.md)
- Root config `agents.browser.viewport/userDataDir` and the whole
  `agents.research` section are dead config — never read. [browser.md](browser.md)
- `git.search_*` don't validate `query` — an undefined query searches for the
  literal string "undefined". [github.md](github.md)
- The dream map lags memory by up to the 15-minute dreaming cadence — recall
  for anything recent. [memory.md](memory.md)
- Legacy tool names (`storage_read`, `memory_store`, …) still work — the
  server maps them — but `agent.action` form is canonical.
