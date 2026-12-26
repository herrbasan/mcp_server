# Agent Host (AHP) Integration — Proposal

**Status:** Phase 1 E2E passed; Phases 2–3 implemented; Phase 4a fresh-session creation implemented, all live control/creation gates pending, 2026-11-28
**Author:** workshop session (mcp_server, deepseek-flash-chat), with David
**Scope:** monitoring and controlling agent sessions running in VS Code instances from the workshop (chat app + MCP server)

---

## 1. The question

Can the workshop orchestrate code work happening in VS Code instances — watch several agents work, approve or deny what they do, steer them, and collect results — without rebuilding an editor?

Prior assumption was that the alternative (replicating VS Code's editing, terminals and preview) had to be built. That assumption is now wrong, and this document says why.

---

## 2. Verified facts (evidence, not recall)

| Fact | Evidence |
|---|---|
| VS Code ships a standalone agent host with a protocol | `code --version` → 1.148.0; `code --help` → `agent  Start and interact with AI agent hosts` |
| Host subcommands exist | `code agent --help` → `host`, `ps`, `stop`, `kill`, `logs`, `endpoints`, `sandbox` |
| Sessions live in one host, not in windows | [VS Code blog 2026-08-26](https://code.visualstudio.com/blogs/2026/08/26/agent-host-architecture): host owns sessions; editor windows and the Agents window are *clients*; closing a folder no longer ends a session |
| A live session is observable from a terminal today | `code agent ps` → `editor (pid 17824, \\.\pipe\vscode-agent-host-…)`, one session `ahp-session:/891c2a56-…`, `provider: copilotcli`, `cwd: file:///d%3A/DEV/mcp_server` (this very chat) |
| Local endpoint registry is plain JSON with a bearer token | `%APPDATA%\Code\agent-host\local-endpoint\entries\<sha>.json` → `{schemaVersion:2, type:"editor", pid, instanceId, endpoint:{type:"socket", path:"\\.\pipe\…"}, connectionToken, protocolVersion:"1.2.0"}` |
| Transport is JSON-RPC 2.0 over WebSocket/MessagePort-style streams | [AHP getting started](https://microsoft.github.io/agent-host-protocol/guide/getting-started) |
| Chat channel is stability 2 (semantic versioning guaranteed) | [Chat channel reference](https://microsoft.github.io/agent-host-protocol/reference/chat) |
| Node has a built-in WebSocket | `typeof WebSocket === 'function'` on Node v24.9.0; useful for TCP, but unable to dial a named pipe |
| A non-editor client can attach to the live editor host | Read-only G0 probe: HTTP Upgrade over the named pipe → 101; `initialize` negotiated 1.2.0; `listSessions` returned this chat |
| Pipe authentication is the `tkn` query parameter | VS Code `webSocketTransport.ts` + live probe: `?tkn=` accepted; bearer header and other query names rejected with 403 |
| `listSessions` is paginated | Live result `{items:[…], nextCursor?}`; `SessionSummary.defaultChat` identifies the chat channel to watch |
| An official TS client exists | `npm view @microsoft/agent-host-protocol version` → 1.1.0 |
| Copilot CLI can also act as an ACP agent (headless, no editor) | [Copilot CLI ACP server docs](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server): `copilot --acp --stdio|--port`, NDJSON JSON-RPC, permission callbacks |

---

## 3. What AHP already gives us (nothing to build)

The protocol surface is broader than "chat with an agent". From the [messages reference](https://microsoft.github.io/agent-host-protocol/reference/messages):

- **Sessions & chats:** `listSessions`, `createSession`, `disposeSession`, `createChat`, `disposeChat`, `moveChat`, `fetchTurns`, `resolveSessionConfig`, `completions`.
- **Observation:** `subscribe` to `ahp-root://`, `ahp-session:/<uuid>`, `ahp-chat:/<cid>`, `ahp-terminal:/<id>`, `ahp-changeset:/<id>` → snapshot + ordered Redux-like `action` envelopes with `serverSeq`.
- **Control:** `dispatchAction` — `chat/turnStarted`, `chat/toolCallConfirmed {approved, reason}`, plus ordering/working-directory actions.
- **Terminals:** `createTerminal`, `disposeTerminal`, terminal channel state.
- **Files on the host:** `resourceRead/Write/List/Copy/Move/Delete/Resolve/Mkdir`, `createResourceWatch`.
- **Networking:** `createTcpConnection` (host-side TCP proxy, `tcp/data|eof|reset`).
- **Changesets:** `invokeChangesetOperation` — review/apply surface for what an agent changed (git-backed in VS Code's implementation).
- **Automation:** `listAutomationTriggerDefinitions`, `runAutomation`.
- **Telemetry:** OTLP logs/traces/metrics export over a channel.
- **Auth:** `authenticate`, `auth/required`.

Consequence: the "alternative" from the earlier discussion — replicating editing, terminals, preview — is largely *already in the protocol*. What we would build is one thin client and a UI, not an editor.

---

## 4. Proposed architecture

### 4.1 Process model

```
per machine                     per workshop
┌───────────────────────────┐   ┌────────────────────────────────────┐
│ code agent host (TCP)     │◄──│ mcp_server: agents agent (AHP ws)  │
│  ├ session A (cwd …)      │   │  ├ session registry (in RAM)       │
│  ├ session B (cwd …)      │   │  ├ /agents page + /agents/events   │
│  └ session C (cwd …)      │   │  └ tools: agents.*                 │
│ editor windows ───────────┘   │        │                           │
└───────────────────────────┘   │        ▼                           │
                                │   chat app (orchestrator)          │
                                └────────────────────────────────────┘
```

One host process per machine; many sessions inside it; many clients (editor windows, Agents window, browser, our client) attached to the same session state. This matches the verified process model — no per-session VS Code instance is required.

### 4.2 Transport decision (verified)

The editor-managed host listens on a **Windows named pipe**. WHATWG `WebSocket` cannot dial a pipe, but Node's `http.request({socketPath, headers:{Upgrade:'websocket'}})` performs the HTTP handshake and yields the upgraded socket. Only the RFC 6455 frame codec is ours; no handshake implementation or dependency is required. VS Code authenticates the Upgrade with `?tkn=<connectionToken>`; every diagnostic must redact URLs and query strings because the credential is part of the request target.

- **(A) Attach to the editor's pipe host — Phase 1.** This is the only option that observes existing editor sessions. G0 verified a non-editor client can connect, negotiate, list sessions, subscribe, and reconnect. When VS Code closes, its editor-owned sessions becoming unavailable is expected, not a persistence defect.
- **(B) Run a standalone host on loopback TCP — separate future use case.** Verified against VS Code's CLI source: `--replace` replaces only the existing **standalone** supervisor. The editor keeps its own `type:"editor"` host and registry entry. A standalone host therefore cannot see the editor's sessions and is not an alternative for Phase 1. It may later host workshop-owned sessions, but then the workshop explicitly owns that host's lifecycle.

**Decision: (A).** No `--replace`, no VS Code settings changes, and no host lifecycle management.

### 4.3 Where the client lives

A new agent at `src/agents/agents/`, vanilla ESM, no dependencies:

- Minimal JSON-RPC 2.0 client over Node's HTTP-upgraded pipe socket: request/response ids, notification dispatch, and lazy `reconnect` for missed actions. Read-only methods include observation/config resolution; explicit chat controls use a four-action dispatch whitelist; `createSession` has a separate single-attempt mutation gate. Files, terminals, additional chats, disposal, and unrelated automation remain unreachable.
- Per-channel state map: `subscribe` returns `{snapshot?: {resource, state, fromSeq}, flowControl?}`. Root session listings are imperative, not root state; refresh `listSessions` per catalogue call and after reconnect. Tool-level history uses a bounded in-RAM action ring, not a fictitious `subscribe(since)` parameter.
- **Not** a full Redux implementation — only root/session/chat subscriptions. Unknown actions remain verbatim in the event stream instead of requiring a parallel workshop event vocabulary.
- Endpoint registry: read schema-v2 entries from the resolved VS Code user-data directory; ignore unsupported legacy entries visibly, dedupe identities, and drop confirmed-dead PIDs. Configured remotes are Phase 4.
- **Tokens are resolved from registry files only at connect time. They are never persisted in storage, memory, config, descriptors, results, or logs. Because transport auth is a query parameter, all error paths redact the token and full request URL.**

### 4.4 Isolation and clean abandonment

Phase 1 is a disposable read-only adapter; Phase 2 preserves the same isolation
while adding three explicitly invoked chat-control actions:

- All protocol code lives under `src/agents/agents/`; no AHP types leak into workshop core or other agents.
- The agent is controlled by `agents.agents.disabled` and connects lazily only when a tool is called.
- State is RAM-only: no migrations, nDB records, storage writes, automatic memory writes, or changes to `chat.*`.
- No HTTP routes, dashboard, package dependency, or chat-app customization in Phase 1.
- Phase 1 performs no VS Code writes. Phase 2 permits only explicit `chat/pendingMessageSet`, `chat/pendingMessageRemoved`, and `chat/turnCancelled` dispatches; no `--replace` or process lifecycle operations.
- Shared-code touchpoints are limited to the compact-tool description and seven method mappings in `src/server.js`; agent discovery and `/agents` route registration are automatic.

**Abandonment gate:** remove the agent folder, its test, its config block, and those registrations; after the normal user-controlled restart, the workshop behaves exactly as before. No runtime migration or VS Code cleanup is needed; any previously sent instructions remain ordinary chat history.

---

## 5. Tool surface

### Phase 1 — read-only observation

| Tool | Purpose |
|---|---|
| `agents.endpoints` | Discovered hosts with transport, negotiated protocol version, health, and live session count. No tokens, credential-bearing URLs, or token-source paths. |
| `agents.sessions` | Bounded live catalogue across hosts. Defaults to active/non-idle sessions (`limit:20`, max 100); `includeIdle` and `host` are optional. Returns opaque host + session handles, provider, title, raw/derived status, decoded native working directories, activity, and timestamps. |
| `agents.watch` | Non-blocking drain of one live session and a selected/default chat: current snapshots plus verbatim action envelopes after a workshop cursor bound to that session+chat. A bounded RAM ring (500 actions) reports `truncated` rather than silently dropping history. Maximum 8 watched sessions. |

Phase 1 exposes **live** state, not finished-turn history; `fetchTurns` belongs to a later read-only extension. Watching appears as an `activeClients` connection in VS Code. Cwd is not a unique session discriminator — dozens of sessions can share one folder.

### Phase 2 — explicit instruction and cancellation

| Tool | Purpose |
|---|---|
| `agents.send` | Non-blocking `chat/pendingMessageSet` into an existing full-interactivity chat. `auto` steers an active turn or queues while idle; returns a pending handle and pre-dispatch watch cursor. `started` requires consumption evidence; ambiguity returns `unconfirmed`, never an automatic retry. |
| `agents.cancel` | Remove a pending message by id/kind or dispatch `chat/turnCancelled{duration:0}`. Turn cancellation is `confirmed` only from materialized chat state, because VS Code can echo an inactive-turn cancel without applying it. |

Both validate live session/chat membership, host-described identity, creation
failure, and interactivity before control. The only outbound control carrier is `dispatchAction`; its whitelist
contains exactly the three actions above. `clientSeq` remains monotonic across
reconnects, and no action is automatically retried because VS Code does not
deduplicate dispatches. Tool approvals and session/chat creation stay unreachable.

### Phase 3 — approvals, board, and durable observation

| Tool / surface | Purpose |
|---|---|
| `agents.approve` | Explicitly approve or deny one live `pending-confirmation` call through `chat/toolCallConfirmed`. Approval sends `confirmed:"user-action"`; denial sends `reason:"denied"|"skipped"`. State—not the echo—settles confirmed/rejected/unconfirmed/absent. No bulk/result approval or edited input. |
| `agents.watch.task` | Stable delegated-turn projection: `pending|active|complete|failed|cancelled|unknown`, raw `terminalState`, separate `outcome`, stable target references, and bounded `fetchTurns` recovery. Absence is never terminal evidence. |
| `/agents` | Multi-host/session board with bounded watches, selected-chat transcript/activity tail, instruction/steering, cancellation, and approval controls. Browser mutations are same-machine-only (loopback or matching socket local/remote addresses) + same-origin; remote viewers are read-only. |
| `/agents/events` | Snapshot-first SSE with board/session/turn/toolCall projections, `turn.ended` and `turn.attention-required`, exact host/session/chat identity, replay dedupe, and bounded backpressure. |

`complete` is not success: the live VS Code counterexample appended
`Response interrupted: the model stopped before finishing. Try again.` as
ordinary Markdown and then emitted `turnComplete`. The outcome remains `unknown`
without evidence; that exact marker maps to low-confidence `interrupted`, a
protocol `error` turn maps to `failed`, and cancellation stays `cancelled`.
There is no `succeeded` outcome in v1.

The durable receiver lives in LLM-Gateway-Chat (`server/agent-tasks.js`), not in
mcp_server. It intercepts each successful/ambiguous `agents.send`, persists one
`agent_task` per delegation, follows `agents.watch` without a browser, recovers
unfinished tasks at startup, and records/injects one idempotent completion event
into the originating conversation. Pending→turn mapping is persisted only from
`turnStarted.queuedMessageId` or an already-started send; a pending/advisory turn
id is never adopted. AHP push and MCP owner metadata are deliberately absent.

### Phase 4a — genuinely fresh session creation

`agents.create {host?, workspace*, provider*, model?, mode?, approval?}` calls the
installed VS Code 1.148 protocol's real `createSession` operation once, with a
fresh client-chosen `ahp-session:/<uuid>` and one absolute workspace file URI.
`resolveSessionConfig` supplies host-resolved defaults and validates optional
model/mode/approval values before creation. No `createChat` is used: the host
creates the default chat and advertises its opaque URI through session state.

The success response is `null`, so a claimed URI is not enough. `confirmed`
requires a host snapshot matching the requested identity/provider/workspace and
an observed empty default chat. `ready` is separate from identity. A
confirmed-empty `creating` Copilot CLI session is provisional: its first queued
send performs provider materialization and triggers `session/ready`; no active
client or editor action is required. Only observed creation failure blocks
control. First-send failure may leave `creating` without `creationError`, so
materialization errors are read from chat turn/error state. Timeout,
disconnect, identity mismatch, or unproven emptiness returns `unconfirmed`;
RPC/lifecycle failure returns `rejected`. Creation is never auto-retried. This is
load-bearing because VS Code 1.148 documents that duplicate same-URI creation is
accepted rather than reliably rejected.

Permission preference, when explicitly requested, is discovered through the
schema (`autoApprove` or `approvalMode`, including their exact allowed values).
Without it, host-resolved defaults are used. VS Code's
`chat.defaultConfiguration.approvals` and workspace-trust checks are editor-client
behavior, not readable or enforceable by this external AHP client; results report
that limitation and only expose configuration actually observed in session state.

### Later phases

| Tool | Purpose |
|---|---|
| `agents.fanout` | N sessions, same brief, different cwd/model; returns handles. Phase 4. |
| `agents.files` / `agents.terminal` | `resource*` and `createTerminal` on a remote host. Phase 4. |

Conventions that must hold, same as every other agent: handlers return `{content:[{type:'text',text}], isError}`; absolute paths only; a stale client copy answers "Unknown method" — check `methods.list` before inventing a name.

---

## 6. Surfaces

- **MCP (Phases 1–3):** observation plus explicit send/cancel/approve tools, reachable from the chat app through the existing `tools` method router.
- **`/agents` page (Phase 3, implemented):** live multi-session board with bounded watches, activity/transcript tail, instruction, cancellation, and approval controls.
- **`/agents/events` SSE (Phase 3, implemented):** snapshot-first board/session/turn/toolCall events plus terminal and attention signals.
- **Structured `ui` actions (Phase 3, implemented):** tool results carry `{label:'Open agents board', url:'/agents?…', mode:'preview'}`.

---

## 7. Phases, each with a testable gate

1. **Observe.** Client + `agents.endpoints` + `agents.sessions` + `agents.watch`.
   *G0 (passed):* a read-only non-editor probe attached to the existing pipe host, negotiated 1.2.0, listed this live chat, and reconnected without writes.
   *Gate (passed):* `agents.endpoints` reported the host live; `agents.sessions` identified the active session by host + URI; consecutive chat-app `agents.watch` calls preserved the same session/chat/turn while its response advanced from 15 to 16 parts. The scoped drain returned no foreign events and no truncation. Credential redaction and clean shutdown passed separately.
2. **Control one existing session.** `send` + `cancel`, with progress and tool calls surfaced through `watch`. Session/chat creation is deferred.
   *Implementation gate (passed):* 44 fake-host tests cover dispatch shape, three-action whitelist, echo/rejection/ambiguity, turn correlation, monotonic non-retried dispatches, cancellation state verification, and session+chat-scoped drains.
   *E2E gate (pending):* in a visible scratch VS Code session, an idle send starts an ACK-only turn; a second send steers a running turn; cancellation is visible in the editor and confirmed from chat state; withdrawing a queued follow-up removes its pending entry. No approval is sent by the workshop.
3. **Approve + dashboard + durable stop signal.** `approve`, `/agents`, `/agents/events`, and the chat backend's durable watch receiver.
   *Implementation gate (passed):* 95 mcp_server protocol/API tests + 28 browser checks cover approval/no-op matrices, multi-session/chat isolation, SSE/security/backpressure, denied-call host-reported adaptation, and the receiver-shaped terminal/pending/turn contract. Fifty-two chat receiver tests cover durable identity, cursor/fresh-snapshot recovery, conservative terminal outcomes, exactly-once completion, crash windows, status/progress, and browser-independent startup recovery.
   *Live gate (pending David's explicit authorization):* in a visible scratch session, deny a destructive tool call from chat and observe the editor prompt clear plus the agent's next step; delegate a turn, restart the backend without a browser, and verify exactly one honest completion message/wake. No live control was used during development.
4. **Phase 4a — fresh session creation.** `agents.create`.
   *Implementation gate (passed):* 133 mcp_server tests + 28 browser checks preserve earlier behavior and cover real createSession/request identity, schema defaults and preferences, capacity/identity/readiness/empty-chat proof, no-retry ambiguity, catalogue visibility, and subsequent watch/send/cancel/approve.
   *Live gate (pending David's authorization):* restart the workshop, create one session in a visible empty scratch workspace, verify it appears as a fresh editor session and board card, then instruct/observe/cancel it. No real creation was used during development.
5. **Fanout + remote hosts.** `fanout`, configured remotes, token files, optional tunnel, `agents.files` / `agents.terminal`.
   *Gate:* three machines, one brief, one board.

---

## 8. Alternatives considered and rejected

- **ACP (`copilot --acp --port`)** — clean NDJSON JSON-RPC, permission callbacks, but headless: no editor, no LSP, no diff UI, no shared session state across clients. Good for CI batch jobs; wrong for "watch work happen in VS Code". Keep as a fallback for machines with no editor host.
- **Rebuild an editor** (file tools + terminal + preview + diff view) — the protocol already ships `resource*`, `createTerminal`, changesets. Building our own would duplicate state and drift.
- **pixel/DOM-level remote control of VS Code** — brittle, no semantic approval surface, and it does not survive version upgrades.
- **Standalone TCP as a replacement for the editor pipe** — disproved for this goal: `--replace` affects only the standalone supervisor, while editor sessions remain on the editor's separate host. Standalone remains an option for explicitly workshop-owned sessions later.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| AHP is young; root/session/chat are stability 2, while some later-phase channels are still developmental | Negotiate on `initialize`; offer the registry version plus released baselines; fail loudly on `-32005` with supported versions; keep the surface small |
| Tokens in endpoint registry are credentials, and pipe auth places one in the Upgrade URL | Resolve at connect, never cache in descriptors; structurally redact tokens and query-bearing URLs from every result/error/log; refuse `code agent endpoints` output into a model context |
| Host restart rotates credentials and invalidates connections | Re-read the registry at reconnect; never treat a cached token as durable |
| Hundreds of mostly idle sessions (135 observed) | Default to active-only, bounded projections; page server-side; cap watched sessions and the event ring |
| Watching changes observable client presence | Document that the workshop appears in `activeClients`; close every socket on shutdown |
| `--host 0.0.0.0` exposure (future standalone/remote phase) | Loopback + dev tunnel by default; LAN bind only with an explicit token file |
| Each session is its own runtime + context | Concurrency cap, per-run token ledger, `agents.fanout` requires an explicit budget |
| Dispatched input has no request/response acknowledgement and VS Code does not deduplicate `clientSeq` | Match echoes by client id + sequence; return `unconfirmed` on ambiguity; never auto-retry; correlate turns through pending-message consumption |
| A cancellation echo can be a no-op | Prevalidate the active turn and confirm from `turns[].state === "cancelled"` |
| Creation is ambiguous and VS Code 1.148 accepts duplicate same-URI creates | Fresh UUID per call; exactly one create frame; reconcile by that requested identity through reads; never auto-retry |
| External creation cannot inherit VS Code's client-side approval/workspace-trust behavior | Discover schema defaults and expose only observed config; report both limitations instead of claiming the editor setting or trust state |
| Creation consumes watch capacity and has no disposal path | Preflight session/chat slots; retain observations; failed/ambiguous sessions stay visible rather than being hidden |
| The orchestrating model can approve a destructive call it caused | Only a named live pending call; ambiguity/result approval refused; state verification; same-machine-only board mutations; no auto/bulk approval |
| `complete` can still be an interrupted provider response | Separate terminal state from outcome; default unknown; classify interruption only from the exact low-confidence VS Code marker |
| Session-driven recursion (a session calling `agents.send` on another) | Durable backend task IDs are idempotent; do not add unattended fanout; the run-chain/cycle policy remains a control-phase risk |
| Orchestrated sessions burning model quota unattended | Notepad/dreaming boundary untouched; fanout is explicit, never scheduled |

---

## 10. Review decisions and open questions

Resolved during cross-model review:

- **OQ-1 — host topology:** `--replace` replaces only the standalone supervisor. Editor windows keep a separate editor-owned host, so Phase 1 must attach to that pipe host.
- **OQ-4 — client implementation:** use the minimal dependency-free client for the six read-only methods. Reassess the official TS client only if control-phase reducer fidelity justifies it.
- **OQ-7 — naming:** `agents.*` names the workshop capability and hides the transport/protocol implementation.
- **OQ-3 — approval policy:** explicit per-call decisions only. No auto-approve-all; ambiguity and result approvals are refused.
- **OQ-6 — board location:** separate `/agents` page, with structured tool-result links into the relevant card.

Still open:

1. **OQ-2** — Who owns a future workshop-owned standalone host? Workshop rules forbid agents starting/stopping services, so its supervised lifecycle is David's call, not the agent's. Current phases own no host.
2. **OQ-5** — Do orchestrated sessions get the `workshop` MCP server (memory, storage, notepad)? If yes, the loop closes but recursion and cost controls must be airtight.
3. **OQ-8** — Is `provider:copilotcli` right for orchestrated work, or should fanout prefer the Claude harness where its Agent SDK maps subagents into AHP?
4. **OQ-9** — Is `automation` out of scope until unattended approvals are solved?

---

## 11. Out of scope (v1)

- Replacing the editor at all — no file editor, no preview pane.
- Cloud sessions (`/docs/agents/run/cloud-sandbox-sessions`).
- Migrating existing `chat.*` headless sessions; they stay the cheaper path for pure text work.
- Notepad/dreaming integration beyond a manual "promote session finding" call.

---

## 12. References

- VS Code blog: <https://code.visualstudio.com/blogs/2026/08/26/agent-host-architecture>
- AHP guide: <https://microsoft.github.io/agent-host-protocol/guide/what-is-ahp>, `.../guide/getting-started`
- AHP message index: <https://microsoft.github.io/agent-host-protocol/reference/messages>
- Chat channel: <https://microsoft.github.io/agent-host-protocol/reference/chat>
- Remote agent sessions: <https://code.visualstudio.com/docs/agents/run/remote-agent-sessions>
- Copilot CLI ACP: <https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server>
- AHP specification: <https://github.com/microsoft/agent-host-protocol/tree/main/docs/specification> (transport, lifecycle, versioning)
- AHP wire types: <https://github.com/microsoft/agent-host-protocol/tree/main/types>
- VS Code local endpoint contract: <https://github.com/microsoft/vscode/blob/main/src/vs/platform/agentHost/LOCAL_ENDPOINT.md>
- VS Code standalone-host lifecycle: <https://github.com/microsoft/vscode/blob/main/cli/src/commands/agent_host.rs>
- Local registry sample: `%APPDATA%\Code\agent-host\local-endpoint\entries\<sha>.json` (Stable default; resolve the actual user-data path rather than assuming it)
