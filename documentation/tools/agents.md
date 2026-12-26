# Agents — VS Code session observation and chat control

Reference for the `agents` agent. Last verified 2026-11-28 against
`src/agents/agents/` and VS Code 1.148.0 / AHP 1.2.0.

## What it is

A second view of the **same live sessions** shown in VS Code, with explicit
chat instruction and cancellation. It attaches to existing editor-owned Agent
Host Protocol (AHP) endpoints; it does not create a separate agent runtime. VS
Code remains the place for code, diffs, and browser previews. The workshop tools
expose health, session state, and live actions; `agents.send` can queue or steer
user input into that same editor chat.

Phase 1 observation passed its chat-app E2E gate. Phase 2 implements
`agents.send`/`agents.cancel`; Phase 3 adds `agents.approve`, the `/agents`
board/SSE stream, and restart-safe delegated-task observation. Phase 4a adds
`agents.create` for genuinely fresh empty sessions through real `createSession`.
Live control/creation gates await David's explicit authorization. Additional
chat creation, fan-out, remote hosts, files/terminals, automation, and full
turn-history retrieval remain later phases.

## Activation and isolation

Controlled by root `config.json` and currently enabled for testing:

```json
{ "agents": { "agents": { "disabled": false } } }
```

Set `disabled: true` to disable it. Changes require a user-controlled workshop
restart and a client reconnect. No VS Code setting or host process is changed.

All AHP code is under `src/agents/agents/`. Connections, snapshots, and the
bounded event ring exist only in RAM. There are no model/storage/memory calls,
database migrations, or new package dependencies. The board self-registers its
HTTP routes when the agent initializes with the server app. Observation requests
are limited to `initialize`, `reconnect`, `subscribe`, `unsubscribe`,
`listSessions`, `ping`, and bounded read-only `fetchTurns` recovery. The only
write carrier for existing chats is `dispatchAction`, and its action gate permits exactly
`chat/pendingMessageSet`, `chat/pendingMessageRemoved`, `chat/turnCancelled`,
and `chat/toolCallConfirmed`. Fresh provisioning has a separate single-attempt
`createSession` request gate; read-only `resolveSessionConfig` discovers its
schema. Additional chat creation, disposal, host files/terminals, and
automation remain unreachable.

## Discovery and credentials

- Reads schema-v2 entries from Code-like product user-data directories under
  the current user's app-data root. `agents.agents.registryRoots` can override
  the entries directories, primarily for tests.
- Validates each entry's canonical identity, transport, and live PID; dedupes
  editor/standalone entries. Unsupported legacy entries are counted in
  `agents.endpoints.warnings`, not silently treated as live hosts.
- Named-pipe and TCP endpoints are supported. The editor pipe is the Phase 1
  target. A standalone host has a separate session catalogue: `--replace` does
  not replace or absorb the editor's host.
- VS Code transport authentication requires the registry token in the Upgrade
  `?tkn=` query. Tokens are resolved only for a connection, never included in
  descriptors or persisted. Errors use code-only transport diagnostics and all
  results pass token/URL redaction checks. Never paste `code agent endpoints`
  output into a model context; that CLI command includes tokens.

## Tools

All return JSON in `content[0].text`.

### `agents.endpoints`

Arguments: none.

Returns `{hosts, warnings?}`. A live host includes its opaque `host` handle,
product/type/pid, transport, negotiated `protocolVersion`, current root
`activeSessions`, available agent providers, watched-session count, and buffered
event count. An unreachable host has `status:"unreachable"` and a structured,
redacted error; protocol-version refusal includes `supportedVersions` when the
host supplies it.

### `agents.sessions`

| Argument | Meaning |
|---|---|
| `host?` | Host handle from `agents.endpoints`. Required when more than one host is registered. |
| `includeIdle?` | Include idle sessions. Default `false`. |
| `includeArchived?` | Include archived sessions. Default `false`. |
| `limit?` | Returned-session cap, 1–100. Default 20; invalid values are refused, not clamped. |

The host catalogue is fetched and paged on every call. Results are sorted by
phase priority and modification time and include `scanned`, `matched`, and
`returned` counts. Each session carries opaque `host` + `session` handles,
provider/title, raw status bitset, derived `phase`, read/archived flags, decoded
native absolute working directories, `defaultChat`, activity, and modification
time. Summary chat counts are deliberately omitted because they are incomplete.

`cwd` is not a unique identifier; many sessions can share one folder. Use the
session URI and host handle. A catalogue exceeding `catalogueScanCap` or
`maxCataloguePages` while another page remains fails loudly rather than claiming
a complete scan.

### `agents.watch`

| Argument | Meaning |
|---|---|
| `session?` | Session handle from `agents.sessions`. Omit for host-root state. |
| `chat?` | Chat handle from the session projection's `chatHandles`. Defaults to `defaultChat`; read-only worker chats remain observable. |
| `host?` | Host handle; required when several hosts are registered. |
| `since?` | Opaque cursor bound to the resolved session+chat. Omit for a fresh snapshot with no event drain. |
| `turnId?` | Observe one delegated turn; bounded older-turn recovery is attempted when it has aged out of the retained tail. |
| `pendingId?` | Observe one pending handle returned as `handle` by `agents.send`. Mutually exclusive with `turnId`. |
| `full?` | Opt in to the full pre-#102 payload: session/chat projections with their transcript tail, the scoped raw `events` array, and `truncated`. Default `false` (compact). |

**Compact by default (#102).** A watch call returns `mode:"compact"`, the
session and chat phase/lifecycle/activity, active-turn identity (`id`,
`startedAt`, and a `parts` count — never `partKinds`), queued message entries,
the delegated `task` projection, `cursor`, `truncated`, and `eventsOmitted`
(count of events drained since `since`, without their bodies). Transcript and
raw action envelopes never enter a compact response; long turns no longer fill a
caller's context with event history. `full: true` restores the complete
pre-#102 payload (`session.defaultChat`, `chatHandles`, `chat.transcript`,
`chat.activeTurn.partKinds`, `events`). The delegated chat receiver consumes
only `task` and `cursor`, which compact preserves.

A session watch re-reads the session and selected chat on every call, so
repeated calls do not reuse stale turn state. In full mode the session projection
includes bounded `chatHandles`; the chat projection includes
lifecycle/interactivity, active-turn timing and `responseParts` kind/count
information, queued message ids/kinds/text, materialized turn states, and
background work. Tool-call arguments and output are not separately reconstructed
from the summary.

The response includes a fresh `cursor`; in full mode, scoped raw AHP `events`
(including `origin` and `rejectionReason` when present) and `truncated`. Chat
drains contain only that session and selected chat; host drains contain only
root actions. Implicit and explicit selection of the same default chat produce
the same scope. A cursor cannot be reused against another session, sibling chat,
or root scope. Cursors and the 500-event ring are RAM-only and do not survive a
workshop restart; omit `since` to re-base.

This is live state, not finished-turn history (`fetchTurns` is not implemented).
A response-part snapshot can be empty immediately after a turn starts. At most
8 sessions are watched; the ninth fails instead of evicting an existing watcher.
While connected, the workshop is an additional client visible to the host.

### Delegated `task` projection

`agents.watch` adds `task` for the receiver/orchestrator. Its `state` is
`pending|active|complete|failed|cancelled|unknown`; `terminal` is always a
boolean and is true exactly for `complete|failed|cancelled`. `terminalState`
preserves the host's `complete|error|cancelled`. `outcome` is a
separate conservative verdict: `unknown|interrupted|failed|cancelled`. There is
no `succeeded` outcome. Plain `turnComplete` therefore yields
`terminalState:'complete', outcome:'unknown'`.

The fixed VS Code BYOK sentence `Response interrupted: the model stopped before
finishing. Try again.` is ordinary Markdown, not a protocol error. Its exact
presence in any Markdown response part yields `outcome:'interrupted'` with
`outcomeBasis:'interruption-marker'` and low confidence; missing parts never
supply that verdict. Protocol error parts yield `failed` with their error type,
message, resumability, and part reference. `result.duration` is host-supplied,
never recomputed. `references` is a bounded array of turn/pending/watch handles.
`task.turn` carries available progress fields (`id`, `startedAt`, `parts`, and
materialized `state` where applicable).

`task.pending` is always an **array** merging chat-local approvals with the
session's input-needed entries, deduped by approval/input identity. Approval
entries use `kind:'approval'` and `confirmation:'parameters'|'result'`; chat
input uses `kind:'input'`. Queued user input is separate optional
`pendingMessage:{id,kind,textLength}` metadata. It never supplies turn identity;
`task.turnId` remains null until authoritative consumption evidence exists.

Fresh watches support restart recovery. A named turn absent from the tail gets
up to 3 `fetchTurns` pages; exhaustion returns `unknown`. A vanished active turn,
a truncated history, or an absent pending handle is also `unknown`, never a
synthesized terminal. A **queued** pending handle has no `turnId` until live
`chat/turnStarted.queuedMessageId` proves the mapping; `activeTurnId` is advisory
only and is never a substitute. A **steering** handle is different (#108): it is
injected into the running turn, so it binds to that turn — `steering:true`,
`state:'active'` with the live `turn` progress while it runs, and its terminal
verdict once it ends. The binding survives the entry leaving `queuedMessages`
through the send-time handle hint (RAM-only; after a workshop restart an absent
handle degrades to `unknown`). An unbound handle watched while a turn is active
still reports `activeTurnId` and `activeTurn:{id,startedAt,parts}` as live-work
evidence, never as its own turn and never as stall evidence.

### `agents.pending`

Arguments: `{session*, chat?, host?}`. Reads fresh session and chat state and
returns **only** the pending confirmations and input requests for that chat:

```json
{
  "host": "…", "protocolVersion": "1.2.0", "session": "ahp-session:/…",
  "chat": "ahp-chat:/…", "activeTurnId": "turn-1", "observedAt": "…",
  "cursor": "v3:…", "pending": [ { "kind": "approval", "toolCallId": "…", "options": [...] } ]
}
```

This is the dedicated pending-approvals surface (#102): no session state, no
chat state, no transcript, no events. Each approval entry carries `toolCallId`,
`toolName`/`displayName`, `invocationMessage`, `confirmation`
(`parameters`|`result`), `riskAssessment`, and offered `options`
(`id`/`label`/`description`) — exactly the values `agents.approve` requires. The
returned `cursor` continues in `agents.watch`. An empty `pending` array means
nothing is waiting right now.

### `agents.events` (#104)

Arguments: `{session*, chat?, host?, since?, turnId?, pendingId?, diagnostics?, limit?}`.

A scoped, normalized event feed for chat-native orchestration: one host+session+chat
(optionally narrowed to one `turnId` or delegated `pendingId` — never both). Each
event is a compact projection of one of five kinds:

- `started` — a turn started (`turnId`, optional `pendingId`, model id, message length)
- `progress` — delta char count, activity label, tool start metadata, or pending-message set/removed
- `attention` — an approval or input prompt awaiting a person
- `artifact` — a file-mutating tool call (`write|edit|create|patch|replace|apply|save|delete|remove|rename|move|mkdir`)
- `terminal` — turn ended with `hostState`, `terminalState`, `outcome`/`outcomeBasis`, duration and (on `chat/error`) the redacted error summary

Raw reasoning, response text, terminal output and tool arguments/results are omitted;
diagnostic text is a privileged opt-in (`diagnostics:true`, refused unless
`agents.agents.allowDiagnostics: true`) and is then truncated and redacted.

Cursor + snapshot reconnect mirrors `agents.watch`: a call without `since` returns
`snapshot:true`, the compact current `state` and a cursor; pass the cursor back to drain
only newer events (exact, no duplicates). `limit` caps events (default 200, max 500);
a cut page sets `truncated:true` and its cursor resumes at the last included event.
Multi-user boundary: mcp_server supplies target-scoped data only — the chat backend
authorizes the owning user/conversation before relaying to any browser client.

### `agents.send`

Arguments: `{session*, chat?, text*, mode?, model?, host?}`. `text` is nonempty
and capped at 32 KiB. The target must belong to the session, be ready, and have
full interactivity. `mode:auto` (default) dispatches a **steering** pending
message when a turn is active and a **queued** message when idle. `steer`
refuses an idle chat; `queue` deliberately queues a follow-up.

`model?` pins the model for the turn this message starts through AHP's
supported per-message selection: `Message.model = {id}` on the dispatched
`chat/pendingMessageSet` message. The id is validated before dispatch against
the host root's advertised catalogue for the session's provider: an exact
`ModelSelection.id`, or the one explicit gateway mapping
`llm-gateway/<id>` (so `deepseek-flash-chat` resolves to
`llm-gateway/deepseek-flash-chat` on the live 1.148 host and is reported as
`model:{requested, id, mapped:true}`). An id not advertised by the provider, or
a provider advertising no model catalogue, is refused with no dispatch. A
steering message cannot change the model of a turn already running, so `model`
with an active turn is refused unless `mode:"queue"`. After dispatch the result
carries `model:{requested, id, mapped, reported, source, verified}` —
`source:'turn-message'` when the started turn's message records the selection,
`source:'queued-message'` while it sits in `queuedMessages`,
`source:'none'` when nothing could be observed; `verified:false` always comes
with a note, never a silent default.

The tool dispatches `chat/pendingMessageSet` with a generated pending id and a
user-origin message, waits only for the host echo plus one state read, and
returns promptly. It does **not** hold the MCP call open for the model's answer.
The returned `cursor` predates dispatch; use
`agents.watch({session, chat, since: cursor})` for progress.

States: `started` only when an observed consumption event ties the handle to a
turn; `pending` while the entry remains queued; `rejected` with the host's
reason; `unconfirmed` when the echo or consumption evidence is inconclusive.
`unconfirmed` is not failure or success—inspect the watch stream before any
manual retry. Dispatches are never automatically retried because VS Code does
not deduplicate client sequences.

### `agents.cancel`

Arguments: `{session*, chat?, turnId?, pendingId?, host?}`. Pass `pendingId` to
remove a pending message, `turnId` for a specific active turn, or neither to
cancel the current active turn; both ids together are refused. Pending removal
matches id and kind from live state and returns `absent` without dispatch when
the id is gone. Any visible pending id is eligible, whoever submitted it.

Turn cancellation sends `chat/turnCancelled{turnId,duration:0}`. VS Code can
echo an inactive-turn cancellation without rejecting it, so an echo is not
proof: `confirmed` requires a materialized `turns[]` entry with
`state:"cancelled"`. Otherwise the result is `rejected` or `unconfirmed` with a
note. No tool-call approval is implied or sent by cancellation.

### `agents.approve`

Arguments: `{session*, chat?, toolCallId?, decision*, reason?, reasonMessage?,
selectedOptionId?, host?}`. `decision` is `approve|deny`; `toolCallId` may be
omitted only when exactly one call is pending. The target is re-read immediately
before dispatch and must be in `pending-confirmation` in the exact session, chat,
and turn. Approval sends `confirmed:'user-action'`; denial requires/defaults
`reason:'denied'` and also accepts `skipped`. Offered options require a valid
`selectedOptionId`. Result confirmation, edited input, bulk approval, and
automatic policy are not implemented.

The only new control action is `chat/toolCallConfirmed`. VS Code echoes stale or
duplicate decisions without applying them, so the echo is not proof. Fresh chat
state settles `confirmed`, `rejected`, `unconfirmed`, or `absent` with observed
status/confirmation/reason. A denied call must be `cancelled` with the requested
reason; an approved call must show a valid post-approval state. A socket failure
never causes a second dispatch.

### `/agents` board and `/agents/events`

The board shares the tools' host connections and watch budgets. Cards cover
multiple hosts/sessions, active and idle catalogue entries, selected-chat live
activity/transcript tail, host-reported tool/diff summaries, pending approvals,
and queued input. Expanded cards expose send (`auto|steer|queue`), withdraw,
turn cancellation, and explicit approve/deny. Result confirmations and
read-only chats direct the user back to VS Code instead of offering dead
controls. Missing host detail says `not observed`; no reducer or UI text invents
state.

SSE starts with `board.snapshot`, then emits `session.*`, `turn.*`, and
`toolCall.*` projections. `turn.ended` carries exact host/session/chat/turnId,
terminalState/outcome, source and result/error references;
`turn.attention-required` distinguishes approval from input and is not terminal.
Replayed host sequence events are deduped. Reads are shared/coalesced, the
catalogue refreshes every 5 s only while a client is attached, and a stalled
client is dropped rather than buffered without bound.

All browser mutations require POST + JSON + same-machine peer + same-origin
`Origin`/`Sec-Fetch-Site`. A peer is same-machine when it uses loopback or when
the socket's local and remote addresses match. A remote board is observation-only
and says why. Tool results carry top-level `ui:{label:'Open agents board',url:'/agents?…',
mode:'preview'}` links; the page honours host/session/chat/approve focus.

### Durable chat receiver

LLM-Gateway-Chat owns the wake side in `server/agent-tasks.js` (contract:
`docs/agent-task-receiver.md`). It intercepts successful/ambiguous
`agents.send`, stores one durable `agent_task` per delegation in the owning
user's nDB, and follows this watch projection without a browser. Stable task and
completion-event IDs are independent of AHP `serverSeq`. Startup resumes
unfinished tasks and recorded-but-undelivered completions; an invalid cursor
re-bases on a fresh snapshot.

A terminal task records exactly one completion and injects it through the
originating ConversationRunner. The stored user message carries the completion
event ID, so restart/crash recovery cannot append or wake the same event twice.
The message states terminalState/outcome/basis honestly and never calls a plain
complete turn successful. AHP push and MCP-side owner metadata are deliberately
not used.

### `agents.create`

Provisions a genuinely fresh, empty VS Code Agent Host session/default chat on
an existing editor-owned host. Arguments:

- `workspace*`: one absolute folder path. Relative, multi-target, and ambiguous
  paths are refused; no host file is read to guess or normalize intent.
- `provider*`: one provider advertised in that host's root `agents[]`.
- `host?`: required when several endpoints are registered.
- `model?`: **strict**. Mapped only onto a writable (`readOnly !== true`)
  `model`/`modelId` property of the `resolveSessionConfig` schema, with offered
  enum values validated. The new session is `confirmed` only when
  `SessionState.config.values` reports exactly that model; an unobserved or
  different value returns `unconfirmed` with `model.verified:false` and a note
  (the session exists, but is not confirmed on the requested model).
  **Live finding (VS Code 1.148 / AHP 1.2.0, issue #105):** the schema has no
  writable model property. Its only model key is `vscode.modelConfiguration`
  = `{type:'object', title:'Runtime Model Configuration', readOnly:true}` — a
  per-chat runtime report, not an input. `agents.create({model})` is therefore
  refused **before** any `createSession` frame (never a session on the host
  default model) and the refusal names `vscode.modelConfiguration` and points
  to `agents.send({model})`, which carries `Message.model` per message.
- `mode?`: accepted only when the host's `resolveSessionConfig` schema
  advertises a writable `mode` property; offered enum values are validated.
- `approval?`: `manual|assisted|allowAll`, mapped only through an advertised
  permission property. `autoApprove` uses `default|assisted|autoApprove`;
  `approvalMode` uses `manual|assisted|allow-all`. Unsupported preferences are
  refused before creation, never silently dropped.
- `worktree?`: boolean (#107). Mapped onto whichever writable
  `resolveSessionConfig` key the host advertises: a boolean `worktree` /
  `useWorktree` property, or the `isolation` enum (`false → folder`,
  `true → worktree`; live VS Code 1.148 shape `isolation: folder|worktree`,
  default `worktree`). The session is `confirmed` only when
  `SessionState.config.values` reports that mapped value; a missing or
  different report returns `unconfirmed` with `worktree.verified:false`. When
  the host exposes no worktree key the call is refused before any
  `createSession` frame, naming the reported keys and pointing to the
  first-message instruction (work directly on master) or the editor setting.

The request is exactly one `createSession` with a fresh client-chosen
`ahp-session:/<uuid>`, one workspace file URI, schema-resolved config, and a
unique progress token. Its success result is `null`. The session URI is a
reconciliation key, not proof: the client then subscribes and requires matching
identity/provider/workspace plus a host-advertised default chat whose observed
state has no active turn, retained/paged history, or queued input. No chat URI is
synthesized and no `createChat` call is made.

Results are `confirmed`, `unconfirmed`, or `rejected`, with `requestedSession`,
`requestId`, and only observed real `session`/`chat` handles. `ready` is separate
from identity. A confirmed-empty `creating` session also returns
`provisional:true`: Copilot CLI deliberately defers its provider backing until
the first queued send. That send is allowed and triggers `session/ready` during
the turn; no active client or editor action is required. Only lifecycle `failed`
or a `creationError` refuses control. A first-send materialization failure can
leave `creating` without `creationError`, so inspect the chat's turn/error state. Timeout/disconnect/mismatch/unproven emptiness is
`unconfirmed`, with a note that a real session may exist and must be found via
`agents.sessions` before any manual retry. Creation is **never auto-retried**;
VS Code 1.148 documents that duplicate same-URI creation is accepted rather than
reliably rejected. The create timeout defaults to 120000 ms for cold provider
startup; readiness observation is separately bounded.

Only `SessionState.config.values` supplies observable model/mode/approval
metadata. A requested preference absent from that state is explicitly not
claimed as applied. VS Code's `chat.defaultConfiguration.approvals` is applied
by its editor client, not read by the AHP host, so this external client cannot
inherit or verify it; use explicit `approval` when required. Workspace trust is
also editor-client behavior and is returned as `not-observed`.

Returned handles use the ordinary watch/send/cancel/approve paths and appear in
`agents.sessions` (use `includeIdle:true` for an unused session) and the board's
next catalogue refresh. Creation preflights and retains one session + one chat
watch slot so the returned cursor keeps working. There is no disposal operation.

## Configuration defaults (`agents.agents`)

`connectTimeoutMs: 2000`, `requestTimeoutMs: 5000`, `eventRingCapacity: 500`,
`maxWatchedSessions: 8`, `maxWatchedChats: 8`, `catalogueScanCap: 500`,
`maxCataloguePages: 20`, `dispatchEchoTimeoutMs: 2000`,
`maxSendTextBytes: 32768`, `approveVerifyReads: 2`, `approveVerifyDelayMs: 150`,
`createTimeoutMs: 120000`, `createReadyTimeoutMs: 15000`,
`createReadyPollMs: 250`,
`protocolVersions: ["1.2.0", "1.1.0", "1.0.0"]`. The board defaults to 4
watched sessions/chats, 60 cards, 500 ms coalesced reads, 5 s catalogue refresh,
15 s keepalive, and a 64-frame lag limit. `registryRoots` is unset by
default. Host connections reconnect lazily on the next tool call; board timers
run only while a board client is attached.

## Shutdown and abandonment

`shutdown()` unsubscribes and closes every cached host connection. If a registry
entry disappears, its cached host is disposed.

To abandon the feature, remove `src/agents/agents/`,
`tests/agents-ahp.test.mjs`, the `agents.agents` config block, the eight
`agents.*` compact mappings and their server tool-description section, and the
documentation entries. No runtime data migration or VS Code cleanup is needed.
To abandon orchestration entirely, also remove the LLM-Gateway-Chat receiver
(`server/agent-tasks.js` and its runner/server wiring). Its durable records can
remain inert; no history deletion is required.

## Validation

```text
npm run test:agents
# Durable receiver, in its repo:
npm --prefix D:\SRV\LLM-Gateway-Chat run test:agent-tasks
```

The 142-test mcp_server suite plus 28 browser checks cover Phase 1/2 behavior,
approvals, task projection, bounded turn recovery, conservative interruption
outcomes, multi-session/chat isolation, SSE/backpressure, route guards, board
controls, and fresh creation with schema/default/preference validation,
no-retry ambiguity, empty-chat proof, catalogue visibility, and subsequent
watch/send/cancel/approve. A consumer-shaped watch test covers terminal booleans for every
state, turn progress fields, pendingMessage metadata, and simultaneous
approval/chat-input arrays. The chat receiver has 52 tests for durable identity, cursor and
restart recovery, exactly-once completion, crash windows, and startup without a
browser. Existing chat unit suites also pass. No live VS Code control or real
backend wake was used during development; the combined live gates remain pending.
