# LLM — direct model access

Reference documentation for one-shot queries and pinned sessions with clean
context. Last verified 2026-12-12 against `src/agents/llm/index.js`.

## What it is

The escape hatch from context-window tunnel vision: ask a model a question
with NO session baggage. Use for second opinions, sanity checks on
architectural decisions, and meta-analysis.

## Tools (6)

| Tool | Args | Behavior |
|---|---|---|
| `llm.query` (`query_model`) | `prompt*`, `files?` (absolute paths, inlined as `--- File: <path> ---` blocks), `systemPrompt?`, `timeout?` | One-shot streaming gateway chat, task `query`. Emits stream activity, content deltas, and supported Gateway phases as MCP progress when a progress token is supplied. Returns raw response text. |
| `llm.session_create` | `model*`, `files?`, `systemPrompt?`, `timeout?` | In-memory pinned session; files ingested once as user/assistant pairs. Model validated against `chat.models` — fail-fast with the valid-ID list. `timeout` is the session default. Returns `lls_<ts>_<rand>` id. |
| `llm.session_query` | `sessionId*`, `prompt*`, `model?` (per-call override; pin unchanged), `timeout?`, `async?` | Replays committed history plus the new user message. Per-call `timeout` overrides the session default. Default waits for the response; `async:true` immediately returns a `queryId` handle. One active query per session. |
| `llm.session_query_status` | `sessionId*`, `queryId*` | Poll `running`, `complete`, `error`, or `cancelled`; includes elapsed/last-activity timing, stream bytes/chars/deltas, terminal result or coded error, and `historyCommitted`. Latest 8 terminal runs per session are retained. |
| `llm.session_query_cancel` | `sessionId*`, `queryId*` | Abort an active Gateway/provider request. Late completion cannot commit history. Already-terminal queries are returned unchanged. |
| `llm.session_close` | `sessionId*` | Cancels the active query and frees the session. |

## System-prompt resolution (llm.query)

Chain, first hit wins:

1. `args.systemPrompt` — only pass one when the situation truly needs a
   different frame; the default is the point.
2. The `## Principles` section of
   `<storageRoot>/documentation/Workshop/Agents_Prime.md` — so second
   opinions reason from the same maxims, not human-conventional habits.
3. `prompts/system.txt` — exists but is EMPTY (0 bytes); effectively dead.
4. All missing → throw `'llm.query: no system prompt available'`.

## Limits

- Session TTL **60 min**, enforced lazily on create/query (no timer); active
  runs are not expired and stream activity refreshes session access time.
- Max **8** concurrent sessions (sweep evicts expired first).
- Pin routing: the pinned/override model is sent as `model`, never `task` —
  in the gateway client a `task` would win over `model`.
- Optional `timeout` is in **seconds**, must be `> 0` and `≤ 600`, and is a
  real total Gateway deadline for streaming and non-streaming calls. A
  separate **120 s without any SSE bytes** inactivity guard remains; bytes
  refresh only inactivity, never the total deadline.
- **The workshop MCP caller has its own ~120 s synchronous `tools/call`
  deadline.** The server cannot raise it, and progress/keepalives must not be
  assumed to reset it. Use `llm.session_query(async:true)` and poll status for
  long generations. Other MCP clients may have different limits.
- Caller cancellation propagates through the compact router and Gateway
  abort signal. `GATEWAY_TIMEOUT`, `GATEWAY_STALLED`, and `GATEWAY_CANCELLED`
  reject the call; timeout/cancellation partial content is never returned as
  a normal successful response.
- Session history commits the user and assistant messages together exactly
  once, only after successful completion. Failure, cancellation, session
  close, and late completion leave no partial turn. Overlapping queries on
  the same session are rejected instead of interleaving history.
- Async handles and terminal results are in memory, bounded to the latest 8
  terminal runs per session. Sessions and run handles die with the process
  (unlike chat-agent sessions, which persist to disk).

## Config

No `agents.llm` section exists in root config.json — code defaults apply.
(`agents.llm.sessionTtlMinutes` / `sessionMaxSessions` are the knobs if ever
needed.)
