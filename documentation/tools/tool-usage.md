# Tool Usage

Execution metrics for workshop-owned tools. VS Code built-ins and separate HTTP
services (nMedia, nSpeech, etc.) are outside this dataset.

## Recording

`routeToolCall()` in `src/agent-loader.js` is the single instrumentation point for
compact MCP, legacy SSE, admin calls, and nested chat tools. One completed handler
produces one asynchronous record with:

- `ts` (UTC ISO timestamp), `day`, canonical native `tool` name (for example
  `vdb_search`), `ok`, and `duration_ms`;
- `client` and `session` when exposed by the transport, otherwise `null`;
- `error` on failure, truncated to 500 characters.

Arguments and payloads are never passed to the recorder. Both thrown exceptions
and returned `isError: true` results count as failures. Compact aliases are
resolved before recording, so `vdb.search` is stored as `vdb_search`.
`tool-usage.stats` itself is excluded.

The serial queue holds at most `maxQueue` waiting rows (default 10,000). A full
queue or a closed recorder drops the new row with `logger.error`; nDB write
failures are also logged and counted. Failed writes are not retried, avoiding
ambiguous duplicates. Shutdown stops maintenance, drains queued writes, then
flushes nDB.

## Storage and retention

The dedicated `tool_usage` database must be mounted in `ndb serve`. Configuration:

- `ndb.serviceUrl` and `ndb.dbs.tool_usage`;
- `agents.tool-usage.ndbUrl` / `dbName` optionally override the shared settings;
- `agents.tool-usage.maxQueue` (default 10,000);
- `agents.tool-usage.retentionDays` (default 30);
- `agents.tool-usage.maintenanceIntervalMinutes` (default 60).

Startup and the maintenance timer prune raw rows older than the rolling retention
window. Pruning failures are loud and leave the row for a later pass. Historical
volume therefore depends on retention; there is no persistent pre-aggregated
rollup that survives pruning.

## `tool-usage.stats`

Payload: `{ days?, tool?, client? }`.

- `days`: positive integer rolling window; omit for all retained rows.
- `tool`: exact canonical native name, such as `vdb_search`.
- `client`: exact recorded client identity.

The method drains prior queued writes, then returns total calls/errors plus
by-tool, by-client, and UTC daily aggregates. Each aggregate includes calls,
errors, total duration, and average duration. Operational counters report queued,
dropped, and failed writes since process start.

Transport identity is deliberately limited to available metadata: MCP user-agent
or legacy SSE `clientInfo.name`, streamable HTTP `mcp-session-id`, legacy SSE
session IDs, and nested `chat:<name>` sessions. No IP address or caller argument
is synthesized into an identity.

Validation: `npm run test:tool-usage`.
