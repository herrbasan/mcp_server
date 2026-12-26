// ============================================
// fileops — confined file operations
// ============================================

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import readline from 'readline';
import { createPathTranslator } from '../agents/storage/path-translator.js';

const SKIP_DIRS = new Set(['node_modules', '.git', '.backups']);
const GREP_MAX_FILE_BYTES = 50 * 1024 * 1024;
const TAIL_CHUNK = 64 * 1024;

// Snapshot-before-mutate (issue #26, reversing adca6b4's "model-owned
// rollback" — that failed with near data loss on 2026-09-03). Every
// destructive op preserves the prior content under <root>/.backups/<relpath>
// + '.' + timestamp, mirroring the chat app's storage-tools.js so ALL
// platforms share one recovery location. Retention: last 10 per path.
// Directories are never snapshotted (unbounded); _trash entries are their
// own backup. Callers get the backup path as previousVersion — recovery is
// discoverable, not folklore.
const SNAPSHOTS_DIR = '.backups';
const SNAPSHOTS_KEEP = 10;
const SNAP_SUFFIX_RE = /\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d{2})?$/;

let tmpCounter = 0;

// ============================================
// Glob → RegExp
// ============================================

function globToRegExp(pattern) {
    let out = '';
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '*') {
            if (pattern[i + 1] === '*') {
                i++;
                out += '[\\s\\S]*';
            } else {
                out += '[^/]*';
            }
        } else if (c === '?') {
            out += '[^/]';
        } else if ('\\^$.+(){}|[]'.includes(c)) {
            out += '\\' + c;
        } else {
            out += c;
        }
    }
    return new RegExp('^' + out + '$');
}

// ============================================
// Normalization-aware tail join (NFC/NFD fallback)
// ============================================

// Directory listings and LLM callers may emit a filename in a different
// Unicode normalization form than the disk stores (umlauts: 'ä' as U+00E4 vs
// 'a' + U+0308). Byte-exact lookup then fails ENOENT on a file that plainly
// exists. Walk the tail segments: exact match wins; otherwise match directory
// entries by NFC comparison and substitute the on-disk form. Every
// substitution is logged (tolerance WITH a trace); unmatched segments pass
// through unchanged so write-to-new-file and genuine ENOENT behave as before.
export function joinNormalizedTail(realBase, tail, log) {
    let cur = realBase;
    for (const seg of tail) {
        const exact = path.join(cur, seg);
        if (fs.existsSync(exact)) { cur = exact; continue; }
        let entries = null;
        try { entries = fs.readdirSync(cur); } catch { /* cur may not exist yet (write path) */ }
        const segNfc = seg.normalize('NFC');
        const hit = entries ? entries.find(e => e.normalize('NFC') === segNfc) : null;
        if (hit && hit !== seg) {
            if (log) log(`Unicode normalization fallback: '${seg}' → '${hit}'`);
            cur = path.join(cur, hit);
        } else {
            cur = exact;
        }
    }
    return cur;
}

// ============================================
// Frontmatter guard (issue #46)
// ============================================

// Models see every message stamped '[YYYY-MM-DD@HH:MM] ' (context injection)
// and echo that marker into file writes — glued before the YAML frontmatter
// opener, where it breaks the document (frontmatter must open at line 1 with
// exactly '---'). Proven fix ported from LLM-Gateway-Chat server/storage-tools.js
// (shipped 2026-09-25, 13 cases green): strip the marker, log loud, report it
// in the op result so the model self-corrects in-band. Narrow by design:
// bracketed timestamp/chunk-label tokens ONLY, and only directly before the
// '---' opener — a marker with no frontmatter behind it (journal opening
// line) and other bracketed text are content, never touched.
const FM_MARKER_TS = /\d{4}-\d{2}-\d{2}([@T ]\d{2}:\d{2}(:\d{2})?)?/;
const FM_MARKER_CHUNK = /chunk_[a-z0-9]+/;

function isMarkerToken(token) {
    if (typeof token !== 'string') return false;
    const inner = token.replace(/^\[/, '').replace(/\]$/, '');
    return FM_MARKER_TS.test(inner) || FM_MARKER_CHUNK.test(inner);
}

function stripFrontmatterMarkers(content) {
    if (typeof content !== 'string') return { content, stripped: [] };
    const stripped = [];
    let out = content;
    // Same-line: '[2026-09-25@22:39] ---' — marker glued onto the opener.
    out = out.replace(/^[ \t]*(\[[^\]\n]+\])[ \t]*(?=---[ \t]*(?:\r?\n|$))/, (m, tok) => {
        if (!isMarkerToken(tok)) return m;
        stripped.push(tok);
        return '';
    });
    // Own-line: marker line(s) directly above the '---' opener.
    out = out.replace(/^((?:[ \t]*\[[^\]\n]+\][ \t]*\r?\n)+)(?=[ \t]*---[ \t]*(?:\r?\n|$))/, (m, block) => {
        const lines = block.split(/\r?\n/).filter(l => l.trim() !== '');
        if (!lines.every(l => isMarkerToken(l.replace(/[ \t]/g, '')))) return m;
        stripped.push(...lines.map(l => l.trim()));
        return '';
    });
    return { content: out, stripped };
}

// ============================================
// Factory
// ============================================

export function createFileOps({ root, translator = null }) {
    if (!root) throw new Error('createFileOps: root required');
    if (typeof root !== 'string') throw new Error('createFileOps: root must be a string');

    fs.mkdirSync(root, { recursive: true });
    const REAL_ROOT = fs.realpathSync(root);
    const SEP = path.sep;

    // ============================================
    // Internal: resolve (confinement)
    // ============================================

    function resolve(userPath) {
        if (typeof userPath !== 'string') {
            throw new Error('resolve: userPath must be a string');
        }
        let p = userPath;
        if (translator) p = translator.toLocal(p);

        const resolved = path.isAbsolute(p) ? p : path.resolve(root, p);

        // Walk up to nearest existing ancestor, collect tail segments.
        const tail = [];
        let ancestor = resolved;
        while (tail.length < 256) {
            try {
                const real = fs.realpathSync(ancestor);
                const rejoined = tail.length === 0 ? real : joinNormalizedTail(real, tail, null);
                if (rejoined !== REAL_ROOT &&
                    rejoined !== REAL_ROOT + SEP &&
                    !rejoined.startsWith(REAL_ROOT + SEP)) {
                    throw new Error('Path escapes root: ' + userPath);
                }
                return rejoined;
            } catch (e) {
                if (e.message.startsWith('Path escapes root')) throw e;
                // ENOENT or EINVAL (broken symlink) — go up one level
                tail.unshift(path.basename(ancestor));
                ancestor = path.dirname(ancestor);
                if (ancestor === path.dirname(ancestor)) {
                    // reached filesystem root without finding existing dir
                    throw new Error('resolve: cannot find existing ancestor for ' + userPath);
                }
            }
        }
        throw new Error('resolve: path too deep: ' + userPath);
    }

    function rel(absPath) {
        let r = path.relative(REAL_ROOT, absPath);
        if (SEP !== '/') r = r.split(SEP).join('/');
        return r;
    }

    // ============================================
    // Internal: snapshots (issue #26)
    // ============================================

    // Copy the target's prior content into .backups. Returns the backup's
    // root-relative path, or null when there is nothing to preserve (target
    // missing, or a directory, or already inside .backups/_trash).
    function snapshotFile(targetAbs) {
        if (!fs.existsSync(targetAbs)) return null;
        const st = fs.statSync(targetAbs);
        if (!st.isFile()) return null;
        const relTarget = rel(targetAbs);
        if (relTarget === SNAPSHOTS_DIR ||
            relTarget.startsWith(SNAPSHOTS_DIR + '/') ||
            relTarget.startsWith('_trash/')) return null;
        // Windows-safe stamp (no colons), fixed width → name sort is
        // chronological. Same format the _trash path uses. Same-second
        // writes (batch loops!) must NOT collide — a collision would let a
        // later snapshot overwrite the earlier one and destroy the very
        // pre-write state this feature exists to preserve — so an existing
        // backup gets a zero-padded counter suffix, keeping sort order.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const backupBase = path.join(REAL_ROOT, SNAPSHOTS_DIR, relTarget);
        let backupAbs = backupBase + '.' + stamp;
        for (let n = 1; fs.existsSync(backupAbs); n++) {
            backupAbs = `${backupBase}.${stamp}-${String(n).padStart(2, '0')}`;
        }
        fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
        fs.copyFileSync(targetAbs, backupAbs);
        pruneSnapshots(backupAbs);
        return rel(backupAbs);
    }

    // Retention is best-effort and must never fail a write that already
    // succeeded; a failed prune is retried on the next snapshot.
    function pruneSnapshots(backupAbs) {
        try {
            const dir = path.dirname(backupAbs);
            const base = path.basename(backupAbs);
            const prefix = base.slice(0, base.lastIndexOf('.') + 1);
            const snaps = fs.readdirSync(dir)
                .filter(n => n.startsWith(prefix) && SNAP_SUFFIX_RE.test(n))
                .sort().reverse();
            for (const oldName of snaps.slice(SNAPSHOTS_KEEP)) {
                fs.unlinkSync(path.join(dir, oldName));
            }
        } catch { /* retention only — self-heals on next snapshot */ }
    }

    // ============================================
    // Internal: atomicWrite
    // ============================================

    function atomicWrite(targetAbs, buffer) {
        const previousVersion = snapshotFile(targetAbs);
        const dir = path.dirname(targetAbs);
        fs.mkdirSync(dir, { recursive: true });
        tmpCounter++;
        const tmp = path.join(dir, `.fileops-tmp-${process.pid}-${tmpCounter}`);
        fs.writeFileSync(tmp, buffer);
        try {
            fs.renameSync(tmp, targetAbs);
        } catch (err) {
            // A failed rename must not leak the temp file (issue #28: EPERM
            // left .fileops-tmp-* behind). Clean up, then surface the error.
            try { fs.unlinkSync(tmp); } catch { /* temp already gone */ }
            throw err;
        }
        return previousVersion;
    }

    // ============================================
    // Internal: iterative directory walk
    // ============================================

    function walkDir(startAbs) {
        const results = [];
        const stack = [startAbs];
        while (stack.length) {
            const cur = stack.pop();
            let entries;
            try {
                entries = fs.readdirSync(cur, { withFileTypes: true });
            } catch (e) {
                continue;
            }
            for (const ent of entries) {
                if (SKIP_DIRS.has(ent.name)) continue;
                const full = path.join(cur, ent.name);
                if (ent.isDirectory()) {
                    stack.push(full);
                } else if (ent.isFile()) {
                    results.push(full);
                }
            }
        }
        return results;
    }

    // ============================================
    // Public: stat
    // ============================================

    async function stat(userPath) {
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) return { exists: false };
        const st = fs.statSync(abs);
        if (st.isDirectory()) {
            return { exists: true, type: 'dir', size: st.size, created: st.birthtime, modified: st.mtime };
        }
        return { exists: true, type: 'file', size: st.size, created: st.birthtime, modified: st.mtime };
    }

    // ============================================
    // Public: read
    // ============================================

    async function read(userPath, { encoding = 'utf8' } = {}) {
        if (encoding !== 'utf8' && encoding !== 'base64') {
            throw new Error('read: encoding must be utf8 or base64');
        }
        const abs = resolve(userPath);
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error('read: cannot read a directory: ' + userPath);
        const content = fs.readFileSync(abs, encoding);
        return { content, size: st.size };
    }

    // ============================================
    // Public: write
    // ============================================

    async function write(userPath, content, { encoding = 'utf8', overwrite = false } = {}) {
        if (encoding !== 'utf8' && encoding !== 'base64') {
            throw new Error('write: encoding must be utf8 or base64');
        }
        // Guard utf8 text only — base64 payloads are binary, frontmatter is
        // not a concept there.
        const guard = encoding === 'utf8' ? stripFrontmatterMarkers(content) : { content, stripped: [] };
        const abs = resolve(userPath);
        if (fs.existsSync(abs) && !overwrite) {
            throw new Error('write: target exists, pass overwrite:true');
        }
        const buf = Buffer.from(guard.content, encoding);
        const previousVersion = atomicWrite(abs, buf);
        return { size: buf.length, previousVersion, strippedMarkers: guard.stripped };
    }

    // ============================================
    // Public: list
    // ============================================

    async function list(userPath = '', { recursive = false, pattern = null } = {}) {
        const abs = resolve(userPath);
        const matcher = pattern ? globToRegExp(pattern) : null;
        const entries = [];

        if (!fs.existsSync(abs)) return { entries: [] };

        const stack = [abs];
        while (stack.length) {
            const cur = stack.pop();
            let dirEntries;
            try {
                dirEntries = fs.readdirSync(cur, { withFileTypes: true });
            } catch (e) {
                continue;
            }
            for (const ent of dirEntries) {
                if (SKIP_DIRS.has(ent.name)) continue;
                const full = path.join(cur, ent.name);
                const entRel = rel(full);
                const type = ent.isDirectory() ? 'dir' : 'file';
                if (type === 'dir' && recursive) {
                    stack.push(full);
                }
                if (matcher && !matcher.test(entRel)) continue;
                let st;
                try { st = fs.statSync(full); } catch (e) { continue; }
                entries.push({
                    name: ent.name,
                    type,
                    size: st.size,
                    created: st.birthtime,
                    modified: st.mtime,
                    path: entRel
                });
            }
        }
        return { entries };
    }

    // ============================================
    // Public: move
    // ============================================

    async function move(fromPath, toPath) {
        const fromAbs = resolve(fromPath);
        const toAbs = resolve(toPath);
        if (!fs.existsSync(fromAbs)) throw new Error('move: source does not exist: ' + fromPath);
        if (fs.existsSync(toAbs)) throw new Error('move: destination exists: ' + toPath);
        const fromRel = rel(fromAbs);
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        fs.renameSync(fromAbs, toAbs);
        const type = fs.statSync(toAbs).isDirectory() ? 'dir' : 'file';
        return { from: fromRel, to: rel(toAbs), type };
    }

    // ============================================
    // Public: remove
    // ============================================

    async function remove(userPath, { recursive = false } = {}) {
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('remove: path does not exist: ' + userPath);
        const st = fs.statSync(abs);
        if (st.isDirectory()) {
            const contents = fs.readdirSync(abs);
            if (contents.length > 0 && !recursive) {
                throw new Error('remove: directory not empty, pass recursive:true');
            }
            // Directories are not snapshotted (unbounded size) — the agent
            // layer warns loudly so the unrecoverable scope stays visible.
            fs.rmSync(abs, { recursive: true });
            return { deleted: true, previousVersion: null };
        }
        // File delete is destructive: snapshot before unlink (issue #26).
        const previousVersion = snapshotFile(abs);
        fs.unlinkSync(abs);
        return { deleted: true, previousVersion };
    }

    // ============================================
    // Public: copy
    // ============================================

    async function copy(fromPath, toPath, { overwrite = false } = {}) {
        const fromAbs = resolve(fromPath);
        const toAbs = resolve(toPath);
        if (!fs.existsSync(fromAbs)) throw new Error('copy: source does not exist: ' + fromPath);
        if (fs.existsSync(toAbs) && !overwrite) {
            throw new Error('copy: target exists, pass overwrite:true');
        }
        const st = fs.statSync(fromAbs);
        // Target can only exist here when overwrite:true was passed — that
        // destroy snapshots the target's prior content first (issue #26).
        const previousVersion = fs.existsSync(toAbs) ? snapshotFile(toAbs) : null;
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        if (st.isDirectory()) {
            fs.cpSync(fromAbs, toAbs, { recursive: true });
        } else {
            fs.copyFileSync(fromAbs, toAbs);
        }
        const finalStat = fs.statSync(toAbs);
        return { from: rel(fromAbs), to: rel(toAbs), size: finalStat.size, previousVersion };
    }

    // ============================================
    // Public: append
    // ============================================

    async function append(userPath, content, { encoding = 'utf8' } = {}) {
        if (encoding !== 'utf8' && encoding !== 'base64') {
            throw new Error('append: encoding must be utf8 or base64');
        }
        const abs = resolve(userPath);
        // Guard only when this append CREATES the file — a marker prepended to
        // an existing journal is a legitimate stamp, not context echo.
        const fresh = !fs.existsSync(abs) || fs.statSync(abs).size === 0;
        const guard = (fresh && encoding === 'utf8') ? stripFrontmatterMarkers(content) : { content, stripped: [] };
        const buf = Buffer.from(guard.content, encoding);
        const fd = fs.openSync(abs, 'a');
        fs.writeSync(fd, buf);
        fs.closeSync(fd);
        return { size: fs.statSync(abs).size, strippedMarkers: guard.stripped };
    }

    // ============================================
    // Public: replace
    // ============================================

    // Build a diagnostic error when a marker isn't found. The goal: the caller
    // (usually an LLM) should be able to fix its next attempt from THIS message
    // alone — file size, how much of the marker anchored, and what the file
    // actually contains at the best-guess location. No blind retries.
    function markerNotFoundError(op, userPath, original, marker) {
        const size = Buffer.byteLength(original, 'utf8');
        // Longest prefix of marker (>=8 chars) that exists in the file — tells
        // the caller whether the marker diverges early (wrong section) or late
        // (whitespace/escaping near the tail).
        let anchorLen = 0;
        const maxProbe = Math.min(marker.length, 256);
        for (let n = maxProbe; n >= 8; n--) {
            const probe = marker.slice(0, n);
            if (original.includes(probe)) { anchorLen = n; break; }
        }
        const lines = [
            `${op}: marker not found in ${userPath}`,
            `  file: ${size} bytes, ${original.split('\n').length} lines`,
            `  marker: ${marker.length} chars`
        ];
        if (anchorLen > 0) {
            const idx = original.indexOf(marker.slice(0, anchorLen));
            const lineNum = original.slice(0, idx).split('\n').length;
            const fileLines = original.split('\n');
            const from = Math.max(0, lineNum - 2);
            const to = Math.min(fileLines.length, lineNum + 3);
            const snippet = fileLines.slice(from, to)
                .map((l, i) => `  ${from + i + 1}| ${l.slice(0, 200)}`)
                .join('\n');
            lines.push(
                `  closest anchor: first ${anchorLen}/${marker.length} chars match at line ${lineNum}`,
                `  marker diverges after: ${JSON.stringify(marker.slice(0, anchorLen).slice(-60))}`,
                `  marker continues with: ${JSON.stringify(marker.slice(anchorLen, anchorLen + 60))}`,
                `  file near anchor:\n${snippet}`,
                `  hint: re-read the target region (storage.read with offset/length or storage.grep) and rebuild the marker byte-exact — check whitespace, quotes and unicode dashes.`
            );
        } else {
            lines.push(
                `  no prefix of the marker (>=8 chars) appears anywhere in the file`,
                `  marker starts with: ${JSON.stringify(marker.slice(0, 80))}`,
                `  hint: the target content is not in this file (already changed, wrong path, or wrong section). Probe first with storage.find or locate it with storage.grep.`
            );
        }
        return new Error(lines.join('\n'));
    }

    // Line-ending-agnostic matching (issue #22). A caller writing '\n'
    // markers against a CRLF file (or vice versa) must still match: line
    // endings are invisible byte detail that read output does not surface,
    // and a purely textual edit must not depend on them. Both ops work in
    // LF-land and write back in the file's dominant convention.
    //
    // detectEol: dominant convention of a string. Ties (mixed/empty) → LF.
    function detectEol(content) {
        const crlf = (content.match(/\r\n/g) || []).length;
        const loneLf = (content.match(/\n/g) || []).length - crlf;
        return crlf > loneLf ? '\r\n' : '\n';
    }

    // toLfLand: normalize to '\n' for matching. No-op scan when the string
    // contains no '\r' (the 99% case — avoids a full regex pass).
    function toLfLand(s) {
        return s.includes('\r') ? s.replace(/\r\n/g, '\n') : s;
    }

    // Map an index from LF-land back to raw coordinates: every normalized
    // '\n' left of the index corresponds to one inserted '\r' in the raw
    // string, because raw = expand(normalized) with the same relative layout.
    function lfIdxToRaw(normalized, raw, idx) {
        let crlfBefore = 0;
        for (let i = 0; i < idx; i++) if (normalized[i] === '\n') crlfBefore++;
        return idx + crlfBefore;
    }

    // Server-side marker swap: read file, replace occurrence(s) of marker
    // with replacement, write back via atomicWrite. This is the
    // large-file edit path — content never leaves the server.
    // occurrence: 'first' (default) | 'last' | 'all'.
    // Matching is line-ending-agnostic (see detectEol/toLfLand); the file is
    // written back in its own dominant convention, so untouched bytes stay
    // stable for uniform files (mixed files get normalized to the dominant
    // convention — that normalization IS the write-back convention).
    // Throws when marker is absent (fail loud — the caller's mental model
    // of the file is wrong, silently no-op'ing would hide that).
    async function replace(userPath, marker, replacement, { occurrence = 'first' } = {}) {
        if (typeof marker !== 'string' || marker.length === 0) {
            throw new Error('replace: marker must be a non-empty string');
        }
        if (typeof replacement !== 'string') {
            throw new Error('replace: replacement must be a string');
        }
        if (occurrence !== 'first' && occurrence !== 'last' && occurrence !== 'all') {
            throw new Error('replace: occurrence must be first, last, or all');
        }
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('replace: path does not exist: ' + userPath);
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error('replace: cannot replace in a directory: ' + userPath);

        const raw = fs.readFileSync(abs, 'utf8');
        const eol = detectEol(raw);
        const original = toLfLand(raw);                       // matching happens here
        const matchMarker = toLfLand(marker);
        const matchReplacement = toLfLand(replacement);
        let updated;
        let count = 0;

        if (occurrence === 'all') {
            // Count first so a zero-match fails the same way as first/last
            const parts = original.split(matchMarker);
            count = parts.length - 1;
            if (count === 0) throw markerNotFoundError('replace', userPath, original, matchMarker);
            updated = parts.join(matchReplacement);
        } else if (occurrence === 'last') {
            const idx = original.lastIndexOf(matchMarker);
            if (idx === -1) throw markerNotFoundError('replace', userPath, original, matchMarker);
            updated = original.slice(0, idx) + matchReplacement + original.slice(idx + matchMarker.length);
            count = 1;
        } else {
            const idx = original.indexOf(matchMarker);
            if (idx === -1) throw markerNotFoundError('replace', userPath, original, matchMarker);
            updated = original.slice(0, idx) + matchReplacement + original.slice(idx + matchMarker.length);
            count = 1;
        }

        if (updated === original) {
            throw new Error('replace: replacement is identical to marker — no change');
        }

        // Guard the RESULT (issue #46): a marker the model prepended inside its
        // replacement, now sitting before the frontmatter opener, breaks the
        // document exactly like a full-file write would.
        const guarded = stripFrontmatterMarkers(updated);
        updated = guarded.content;

        // Size MUST describe the bytes on disk, not the in-memory LF-land
        // string: verifyFile re-stats and compares. On a CRLF file the written
        // buffer is longer than `updated` by one byte per line break, so the
        // old LF-land size failed the self-verify on every CRLF file — and the
        // same number recurred across edits, looking like a stale cache
        // (issues #54/#55, 2026-10-02: no cache existed, one wrong number did).
        const finalRaw = eol === '\r\n' ? updated.replace(/\n/g, '\r\n') : updated;
        const buf = Buffer.from(finalRaw, 'utf8');
        const previousVersion = atomicWrite(abs, buf);
        return { size: buf.length, replacements: count, previousVersion, strippedMarkers: guarded.stripped };
    }

    // ============================================
    // Public: find
    // ============================================

    // Probe whether a byte-exact string exists in a file — without mutating
    // anything and without pulling the file through the caller's context.
    // The pre-flight check for replace: call find first, replace only when
    // found:true. Returns position/line plus a small snippet on hit so the
    // caller can confirm it's the RIGHT occurrence.
    async function find(userPath, marker, { occurrence = 'first' } = {}) {
        if (typeof marker !== 'string' || marker.length === 0) {
            throw new Error('find: marker must be a non-empty string');
        }
        if (occurrence !== 'first' && occurrence !== 'last' && occurrence !== 'all') {
            throw new Error('find: occurrence must be first, last, or all');
        }
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('find: path does not exist: ' + userPath);

        // Directory mode: probe every file under the tree (same walk/skip/
        // size rules as grep) and report per-file hits. Root default lands here.
        if (fs.statSync(abs).isDirectory()) {
            const files = walkDir(abs);
            const hits = [];
            let scanned = 0;
            for (const file of files) {
                let fst;
                try { fst = fs.statSync(file); } catch (e) { continue; }
                if (fst.size > GREP_MAX_FILE_BYTES) continue;
                scanned++;
                let content;
                try { content = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
                // LF-land matching, consistent with replace (issue #22)
                const lf = toLfLand(content);
                const count = lf.split(marker).length - 1;
                if (count === 0) continue;
                const firstIdx = lf.indexOf(marker);
                hits.push({
                    path: rel(file),
                    count,
                    line: lf.slice(0, firstIdx).split('\n').length,
                    offset: lfIdxToRaw(lf, content, firstIdx)
                });
            }
            return {
                found: hits.length > 0,
                count: hits.reduce((s, h) => s + h.count, 0),
                files: hits,
                scanned
            };
        }

        const raw = fs.readFileSync(abs, 'utf8');
        // LF-land matching, consistent with replace (issue #22). Offsets are
        // reported in raw coordinates; line numbers are convention-invariant.
        const original = toLfLand(raw);
        const m = toLfLand(marker);
        const idx = occurrence === 'last' ? original.lastIndexOf(m) : original.indexOf(m);
        if (occurrence === 'all') {
            const parts = original.split(m);
            const count = parts.length - 1;
            if (count === 0) return { found: false, count: 0 };
            const firstIdx = original.indexOf(m);
            const line = original.slice(0, firstIdx).split('\n').length;
            return { found: true, count, line, offset: lfIdxToRaw(original, raw, firstIdx) };
        }
        if (idx === -1) return { found: false, count: 0 };
        const line = original.slice(0, idx).split('\n').length;
        const fileLine = original.split('\n')[line - 1] ?? '';
        return {
            found: true,
            count: original.split(m).length - 1,
            line,
            offset: lfIdxToRaw(original, raw, idx),
            snippet: fileLine.slice(0, 200)
        };
    }

    // ============================================
    // Public: readWindow
    // ============================================

    async function readWindow(userPath, opts = {}) {
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('readWindow: path does not exist: ' + userPath);
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error('readWindow: cannot window a directory');

        const hasOffset = opts.offset !== undefined && opts.length !== undefined;
        const hasHead = opts.head !== undefined;
        const hasTail = opts.tail !== undefined;
        const modeCount = [hasOffset, hasHead, hasTail].filter(Boolean).length;
        if (modeCount === 0) throw new Error('readWindow: must specify offset/length, head, or tail');
        if (modeCount > 1) throw new Error('readWindow: specify exactly one mode');

        if (hasOffset) {
            const { offset, length } = opts;
            if (typeof offset !== 'number' || typeof length !== 'number') {
                throw new Error('readWindow: offset and length must be numbers');
            }
            const fd = await fs.promises.open(abs, 'r');
            const buf = Buffer.alloc(length);
            const { bytesRead } = await fd.read(buf, 0, length, offset);
            await fd.close();
            return {
                content: buf.slice(0, bytesRead).toString('utf8'),
                size: st.size,
                window: { offset, length, bytesRead }
            };
        }

        if (hasHead) {
            const n = opts.head;
            if (typeof n !== 'number' || n < 0) throw new Error('readWindow: head must be a non-negative number');
            const rl = readline.createInterface({
                input: fs.createReadStream(abs),
                crlfDelay: Infinity
            });
            const lines = [];
            for await (const line of rl) {
                lines.push(line);
                if (lines.length >= n) break;
            }
            return { content: lines.join('\n'), size: st.size, window: { head: n } };
        }

        // tail
        const n = opts.tail;
        if (typeof n !== 'number' || n < 0) throw new Error('readWindow: tail must be a non-negative number');

        const fd = await fs.promises.open(abs, 'r');
        const fileSize = (await fd.stat()).size;
        const chunks = [];
        let pos = fileSize;
        let lineCount = 0;
        let trailing = '';

        while (pos > 0 && lineCount <= n) {
            const readSize = Math.min(TAIL_CHUNK, pos);
            pos -= readSize;
            const buf = Buffer.alloc(readSize);
            await fd.read(buf, 0, readSize, pos);
            const text = buf.toString('utf8') + trailing;
            const parts = text.split('\n');
            trailing = parts[0];
            // A terminal newline is the delimiter after the last content line,
            // not an additional empty line to count toward tail N.
            const last = pos + readSize === fileSize && parts.at(-1) === '' ? parts.length - 2 : parts.length - 1;
            for (let i = last; i >= 1; i--) {
                chunks.unshift(parts[i]);
                lineCount++;
                if (lineCount >= n) break;
            }
            if (lineCount >= n) break;
        }
        await fd.close();

        if (pos === 0 && trailing) {
            chunks.unshift(trailing);
        }
        const result = chunks.slice(-n);
        return { content: result.join('\n'), size: st.size, window: { tail: n } };
    }

    // ============================================
    // Public: grep
    // ============================================

    async function grep(userPath, pattern, { maxMatches = 100, context = 0, ignoreCase = false, onProgress = null } = {}) {
        if (typeof pattern !== 'string') throw new Error('grep: pattern must be a string');
        const testRegex = new RegExp(pattern, ignoreCase ? 'i' : '');
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('grep: path does not exist: ' + userPath);

        const files = [];
        const st = fs.statSync(abs);
        if (st.isFile()) {
            files.push(abs);
        } else if (st.isDirectory()) {
            files.push(...walkDir(abs));
        }

        const matches = [];
        let truncated = false;

        fileLoop:
        for (let fi = 0; fi < files.length; fi++) {
            const file = files[fi];
            if (onProgress) onProgress(fi + 1, files.length, `Searching ${rel(file)}`);
            let fst;
            try { fst = fs.statSync(file); } catch (e) { continue; }
            if (fst.size > GREP_MAX_FILE_BYTES) {
                console.warn(`[fileops] grep: skipping ${fst.size} byte file ${rel(file)}`);
                continue;
            }

            const rl = readline.createInterface({
                input: fs.createReadStream(file),
                crlfDelay: Infinity
            });

            const beforeBuffer = [];
            let lineNum = 0;
            let pendingMatch = null;
            let pendingAfter = 0;

            for await (const line of rl) {
                lineNum++;
                if (pendingAfter > 0 && pendingMatch) {
                    pendingMatch.after.push(line);
                    pendingAfter--;
                    if (pendingAfter === 0) {
                        pendingMatch = null;
                        if (matches.length >= maxMatches) {
                            truncated = true;
                            break fileLoop;
                        }
                    }
                }
                if (testRegex.test(line)) {
                    const match = {
                        path: rel(file),
                        line: lineNum,
                        text: line
                    };
                    if (context > 0) {
                        match.before = [...beforeBuffer];
                        match.after = [];
                        pendingMatch = match;
                        pendingAfter = context;
                    }
                    matches.push(match);
                    if (context === 0 && matches.length >= maxMatches) {
                        truncated = true;
                        break fileLoop;
                    }
                }
                if (context > 0) {
                    beforeBuffer.push(line);
                    if (beforeBuffer.length > context) beforeBuffer.shift();
                }
            }
            rl.close();
            // If a match's after-context ran past EOF, it stays as-is.
            if (matches.length >= maxMatches) {
                truncated = true;
                break fileLoop;
            }
        }

        return { matches, truncated };
    }

    // ============================================
    // Public: batch
    // ============================================

    // pickOpts: build an options object from a batch item, including only the
    // named keys that are present. Returns undefined when nothing matched so
    // the callee's default options kick in.
    function pickOpts(item, keys) {
        const out = {};
        let found = false;
        for (const k of keys) {
            if (item[k] !== undefined) { out[k] = item[k]; found = true; }
        }
        return found ? out : undefined;
    }

    function reqContent(item) {
        if (item.content === undefined || item.content === null) {
            throw new Error('batch: op requires content');
        }
        return item.content;
    }

    async function batch(opsList, { onError = 'collect', onProgress = null } = {}) {
        if (!Array.isArray(opsList)) throw new Error('batch: opsList must be an array');
        if (onError !== 'collect' && onError !== 'abort') {
            throw new Error('batch: onError must be collect or abort');
        }
        const results = [];
        // Each entry maps an op name to a function taking the batch item object.
        // Args are routed by NAME, never by position — a batch item is a bag of
        // named fields, and spreading them positionally breaks any op whose
        // options object isn't the last field in the item.
        const knownOps = {
            stat:         (a) => stat(a.path),
            read:         (a) => read(a.path, pickOpts(a, ['encoding'])),
            write:        (a) => write(a.path, reqContent(a), pickOpts(a, ['encoding', 'overwrite'])),
            list:         (a) => list(a.path, pickOpts(a, ['recursive', 'pattern'])),
            move:         (a) => move(a.from, a.to),
            remove:       (a) => remove(a.path, pickOpts(a, ['recursive'])),
            copy:         (a) => copy(a.from, a.to, pickOpts(a, ['overwrite'])),
            append:       (a) => append(a.path, reqContent(a), pickOpts(a, ['encoding'])),
            // Alias support: LLMs trained on other editors reach for
            // oldString/newString — accept them so a reasonable guess works
            // instead of erroring into a retry loop.
            replace:      (a) => replace(a.path, a.marker ?? a.oldString, a.replacement ?? a.newString, pickOpts(a, ['occurrence'])),
            find:         (a) => find(a.path, a.marker ?? a.oldString ?? a.pattern, pickOpts(a, ['occurrence'])),
            readWindow:   (a) => readWindow(a.path, pickOpts(a, ['offset', 'length', 'head', 'tail'])),
            grep:         (a) => grep(a.path, a.pattern, pickOpts(a, ['maxMatches', 'context', 'ignoreCase'])),
            hash:         (a) => hash(a.path, pickOpts(a, ['algo'])),
            snapshotDir:  (a) => snapshotDir(a.path),
            writeFromUrl: (a) => writeFromUrl(a.path, a.url, pickOpts(a, ['allowedPrefixes', 'overwrite']))
        };

        for (let i = 0; i < opsList.length; i++) {
            const item = opsList[i];
            const { op } = item;
            if (onProgress) onProgress(i + 1, opsList.length, `Batch ${op || '(missing)'} (${i + 1}/${opsList.length})`);
            if (!op || typeof knownOps[op] !== 'function') {
                results.push({ op: op || '(missing)', ok: false, error: `batch: unknown op "${op}"` });
                if (onError === 'abort') break;
                continue;
            }
            try {
                const returnValue = await knownOps[op](item);
                results.push({ op, ok: true, ...returnValue });
            } catch (e) {
                results.push({ op, ok: false, error: e.message });
                if (onError === 'abort') break;
            }
        }
        return { results };
    }

    // ============================================
    // Public: writeFromUrl
    // ============================================

    async function writeFromUrl(userPath, url, { allowedPrefixes = [], overwrite = false } = {}) {
        if (typeof url !== 'string') throw new Error('writeFromUrl: url must be a string');
        if (!Array.isArray(allowedPrefixes) || allowedPrefixes.length === 0) {
            throw new Error('writeFromUrl: no allowedPrefixes configured');
        }
        const ok = allowedPrefixes.some((p) => url.startsWith(p));
        if (!ok) throw new Error('writeFromUrl: url not in allowedPrefixes');

        const abs = resolve(userPath);
        if (fs.existsSync(abs) && !overwrite) {
            throw new Error('writeFromUrl: target exists, pass overwrite:true');
        }

        const res = await fetch(url);
        if (!res.ok) throw new Error(`writeFromUrl: fetch failed ${res.status} ${res.statusText}`);

        const mime = res.headers.get('content-type') || 'application/octet-stream';
        const buf = Buffer.from(await res.arrayBuffer());
        const previousVersion = atomicWrite(abs, buf);
        return { size: buf.length, mime, previousVersion };
    }

    // ============================================
    // Public: hash
    // ============================================

    async function hash(userPath, { algo = 'sha256' } = {}) {
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('hash: path does not exist: ' + userPath);
        const st = fs.statSync(abs);
        if (st.isDirectory()) throw new Error('hash: cannot hash a directory');
        return new Promise((resolveP, rejectP) => {
            const h = crypto.createHash(algo);
            const stream = fs.createReadStream(abs);
            stream.on('data', (chunk) => h.update(chunk));
            stream.on('end', () => resolveP({ hash: h.digest('hex'), size: st.size }));
            stream.on('error', rejectP);
        });
    }

    // ============================================
    // Public: snapshotDir / diffSnapshots
    // ============================================

    async function snapshotDir(userPath) {
        const abs = resolve(userPath);
        if (!fs.existsSync(abs)) throw new Error('snapshotDir: path does not exist: ' + userPath);
        const files = walkDir(abs);
        const manifest = {};
        for (const f of files) {
            const st = fs.statSync(f);
            manifest[rel(f)] = { size: st.size, mtimeMs: st.mtimeMs };
        }
        return { files: manifest };
    }

    function diffSnapshots(before, after) {
        const beforeFiles = before?.files || {};
        const afterFiles = after?.files || {};
        const added = [];
        const removed = [];
        const modified = [];

        for (const key of Object.keys(afterFiles)) {
            if (!beforeFiles[key]) {
                added.push(key);
            } else if (beforeFiles[key].size !== afterFiles[key].size ||
                       beforeFiles[key].mtimeMs !== afterFiles[key].mtimeMs) {
                modified.push(key);
            }
        }
        for (const key of Object.keys(beforeFiles)) {
            if (!afterFiles[key]) removed.push(key);
        }
        return { added, removed, modified };
    }

    // ============================================
    // Assemble frozen API
    // ============================================

    return Object.freeze({
        stat,
        read,
        write,
        list,
        move,
        remove,
        copy,
        append,
        replace,
        find,
        readWindow,
        grep,
        batch,
        writeFromUrl,
        hash,
        snapshotDir,
        diffSnapshots
    });
}
