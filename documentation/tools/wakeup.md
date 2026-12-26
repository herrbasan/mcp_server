# Wake-Up Brief (`wakeup.*`)

Deterministic, read-only session-start orientation brief assembling existing
MCP-accessible sources into four compact sections: **Now**, **Recent**, **Us**,
and **Commitments**.

- **Agent:** `src/agents/wakeup/` (`dependsOn`: `memory`, `notepad`, `telemetry`, `usage-monitor`)
- **No new store, no LLM calls, no hidden mutations.** Existing tools (`memory.*`,
  `notepad.*`, `telemetry.report`, `usage-monitor.*`) are untouched.

## Method

### `wakeup.brief` (`wakeup_brief`)

```json
{
  "method": "wakeup.brief",
  "payload": {
    "topic": "optional recall query",
    "context": "optional notepad context name",
    "recentLimit": 6,
    "betweenLimit": 5
  }
}
```

All fields are optional; `{}` is the standard session-start call.

- `topic` (non-empty string): runs `memory.recall({ query: topic, limit: 4 })`
  scoped to the resolved owner and appends the top hits under `## Recent`.
- `context` (non-empty string): forwards `{ context }` to `notepad.snapshot`
  (default owner only) and surfaces open tasks/pins for that project under
  `## Commitments`.
- `recentLimit` (integer `1..20`, default `6`): newest non-`the-between`
  memories shown under `## Recent`.
- `betweenLimit` (integer `1..15`, default `5`): newest `the-between` entries
  shown under `## Us`.

Invalid argument types or out-of-range limits fail fast with an error.

## Output Sections & Provenance

Header carries `assembled` ISO timestamp, resolved `owner`, and a one-line
per-source status ledger:
`sources: memory=… | dream_map=… | notepad=… | telemetry=… | usage=…`

1. **Now** — live telemetry (`status`, `alerts`, `services` + error/warn log
   findings with fetch and scan timestamps) and cached LLM subscription quotas
   (`usage-monitor` with `updatedAt` and age).
2. **Recent** — chronological newest memories directly from the owner's nDB bank
   (never lagging behind the dream cadence), compact dream-map pulse (map
   timestamp, coverage cutoff, count newer than map, top 3 clusters, reflection,
   up to 2 wildcards), and optional `topic` recall hits.
3. **Us** — newest entries directly from the owner's `the-between` category
   (chronological, not frozen dream-map scores) with total count and newest
   timestamp.
4. **Commitments** — read-only `notepad.snapshot` summary: optional context
   items, overdue tasks, due-soon tasks + upcoming dates, prioritized open tasks
   (machine board and checklist tasks first, capped at 6 + totals), and stale
   pin count.

## Failure & Isolation Semantics

- **Loud per-source failures:** every source runs in parallel via
  `Promise.allSettled`. An unreachable or unloaded source emits an explicit
  `[UNAVAILABLE: <source>: <reason>]` line and marks `err` in the header while
  healthy sources still render. If *every* live source fails, `isError: true`.
- **Per-owner isolation:** memory, dream map, `the-between`, and topic recall
  use `memory.resolveOwner(context.owner)`. Because `notepad` is currently a
  single-owner store, non-default owners never receive notepad items — the
  section explicitly notes `notepad: omitted for owner "<owner>" (notepad is
  currently single-owner)`.
