# Workspace — read-only source-tree tools

`workspace` gives models bounded read access to explicitly configured local
source trees. It is a utility for inspection and orchestration, not a document
store, editor, versioning system, or VDB surface.

## Configuration

```json
"workspace": {
  "mounts": {
    "dev": { "root": "D:\\DEV", "readOnly": true, "indexed": false }
  }
}
```

Every mount must explicitly set `readOnly: true` and `indexed: false`; startup
fails otherwise. There are no mutation tools and no VDB/watch registration.
Optional caps: `maxReadBytes` (64 KiB), `maxLines` (400), `maxEntries` (200),
`maxMatches` (100), and `maxGrepFiles` (2000).

Paths are mount-relative. Absolute paths and `..` traversal are rejected;
fileops supplies realpath containment. Environment files, credential/key files,
service-account JSON, `.secrets`, `.ssh`, and `.git` are denied. Recursive list
and grep omit them as well. `node_modules` and `.backups` are skipped by fileops.

## Methods

Call through `tools` as `{ method: "workspace.<action>", payload: {...} }`.

- `workspace.stat` — `{ mount, path? }`; metadata only.
- `workspace.read` — `{ mount, path, offset?, length?, head?, tail? }`.
  `offset+length`, `head`, and `tail` are mutually exclusive. Without a window,
  reads at most `maxReadBytes` from offset zero. Responses include `totalBytes`,
  `returnedBytes`, `window`, and `content`; range reads also include
  `truncated` and `nextOffset`. A head/tail request exceeding the byte cap fails rather than
  silently truncating; retry with `offset+length`.
- `workspace.list` — `{ mount, path?, recursive?, pattern?, limit? }`.
  Bounded directory entries with `totalEntries` and `truncated`.
- `workspace.grep` — `{ mount, path?, pattern, maxMatches?, context?, ignoreCase? }`.
  JavaScript regex over one file or a recursive directory walk. Returns matching
  lines, `scannedFiles`, `skippedFiles`, and `truncated`; skipped realpath aliases
  are named in `skipped`, and directory scans are capped by `maxGrepFiles`.

Typical flow: `workspace.grep` to locate a symbol, then `workspace.read` for the
relevant line/byte window. Only the requested window enters model context.

## Validation

`node --test tests/workspace-agent.test.mjs`
