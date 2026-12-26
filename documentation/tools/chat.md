# Chat — persistent headless LLM sessions

Reference documentation for named, disk-persisted LLM sessions. Last verified
2026-12-12 against `src/agents/chat/index.js` and root `config.json`.

## What it is

The chat app minus the interface: named sessions with a pinned model, full
conversation history persisted to disk, and the ability to call workshop
tools through a single `workshop` dispatcher. Sessions survive restarts and
are addressable by name from any platform.

## Persistence

- One pretty-printed JSON per session: `data/chat/sessions/<name>.json` =
  `{name, model, systemPrompt, timeoutMs, createdAt, updatedAt, messages[]}`.
- Name charset `/^[a-z0-9][a-z0-9._-]*$/`; create throws if the name exists.
- Stored messages are a superset of the wire format (`createdAt, toolName,
  toolStatus, model, usage, tool_calls, tool_call_id`) — `toWire()` strips
  them for API calls.
- **Atomicity**: a user message persists only with its first completed hop;
  each completed hop (assistant message + its tool results) is one atomic
  write. Malformed tool-call arguments are sanitized to `'{}'` BEFORE
  persisting (prevents history poisoning → provider 502).

## Tools (10)

| Tool | Args | Returns (JSON in text) |
|---|---|---|
| `chat.create` | `name*`, `model*`, `systemPrompt?`, `timeoutMs?` (session-scoped per-hop gateway timeout ms; null/absent → config `requestTimeoutMs` 120000) | `{ok, name, model, timeoutMs, messageCount: 0, historyBytes: 0}`. Model validated against `chat.models` at create. |
| `chat.models` | — | `{models: [{id, owned_by?, ownedBy?, type?, ...}]}` — every metadata field returned by the gateway is preserved; `ownedBy` remains as a compatibility alias for `owned_by`. The authoritative model-ID source. |
| `chat.send` | `name*`, `message*`, `model?` (per-send override, pin unchanged) | `{reply, toolCalls: [{name,status,error?}], hops, usage, messageCount, historyBytes}`. Timeout comes from the session (`timeoutMs`, set via create/update). |
| `chat.inject` | `name*`, `messages? [{role,content}]`, `files? [storage paths]` | Appends context WITHOUT calling the model. Files: `storage.stat` → size check (≤5 MB) → full read, appended as `=== storage:<path> ===\n<content>`. |
| `chat.list` | — | All sessions with counts and sizes. |
| `chat.status` | `name?` | Live/last run detail: phase, hops, current tool, token tally, stream bytes/chars/deltas, last 20 events. In-memory only (dies with the process); unknown name → phase `never-run`. |
| `chat.history` | `name*`, `lastN?` | Stored messages, chronological, full fidelity. |
| `chat.update` | `name*`, `systemPrompt?`, `model?`, `timeoutMs?` (≥1 required; `timeoutMs: null` resets to config default) | Mid-life re-pin. |
| `chat.compact` | `name*`, `strategy*` clear\|truncate\|summarize, `keep?`, `upTo?`, `model?` | clear: wipe (keep last N); truncate: keep last N; summarize: messages [0..upTo) replaced by ONE model-generated summary — history rewritten only after the summary exists. |
| `chat.delete` | `name*` | Irreversible. |

## Tool loop (chat.send)

- The model sees exactly ONE function tool: **`workshop`** —
  `{method: 'agent.action', payload: {…}}`. Its description is built live
  from the server's method catalog minus `toolsExclude` prefixes.
- `finish_reason: 'tool_calls'` → tools execute sequentially; unknown tool /
  bad JSON / excluded method / router throw → stored as tool-result with
  `toolStatus: 'error'` and the loop CONTINUES. `'stop'` → persist + reply.
  Anything else → throw.
- **Hop cap** 25 (`maxHopsPerSend`); exceeding throws with guidance (history
  persists through the last completed hop).
- **Concurrency**: per-session arrival-order queue + global cap of 4
  concurrent runs (`maxConcurrentRuns`); over → throw. A caller cancelled
  while queued never starts its Gateway request. Active cancellation aborts
  the current Gateway call; an unfinished hop persists nothing.
- **Retry**: exactly 1 retry after 3 s on connection-level failures
  (ECONNREFUSED/ECONNRESET/EPIPE/…); retry failure explicitly says the
  session is intact. Cancellation is checked before and after the retry delay.
- **Recursion guard**: a session calling `chat.send` on an ancestor in its
  run-chain fails as a tool-result error before queueing (bounded recursion).
- Gateway call: `stream: true`, `timeoutMs: 120000` (`requestTimeoutMs`).
  The timeout is a real total deadline per Gateway round-trip (per hop), not
  for the whole loop; a separate **120 s without SSE bytes** inactivity guard
  applies. A session can override the total via its `timeoutMs` field
  (`chat.create`/`chat.update`; `null` → config default). Stream activity and
  content deltas update MCP progress and `chat.status`; tokens from usage are
  added after each response.
- **The workshop MCP caller still imposes its own ~120 s synchronous
  `tools/call` deadline on the entire chat.send loop, including all hops.**
  Server keepalives/progress do not raise that client cap. `chat.send` remains
  synchronous; for long direct generations requiring a handle, use
  `llm.session_query(async:true)` and its status/cancel methods.
- `chat.compact(strategy:'summarize')` uses non-streaming mode with the same
  configured total timeout and forwards caller cancellation.

## Config (`agents.chat`, effective)

`dir: 'data/chat/sessions'`, `maxHopsPerSend: 25`, `maxConcurrentRuns: 4`,
`toolsExclude: []`, `requestTimeoutMs: 120000`, `maxInjectFileBytes: 5 MB`
(code default — not overridden).
