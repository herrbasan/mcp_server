import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createFileOps } from '../../lib/fileops.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

const DEFAULTS = {
    maxReadBytes: 64 * 1024,
    maxLines: 400,
    maxEntries: 200,
    maxMatches: 100,
    maxGrepFiles: 2000
};

const DENIED_DIRS = new Set(['.git', '.secrets', '.ssh']);
const DENIED_FILES = new Set([
    'credentials.json', 'secrets.json', 'tokens.json', 'id_rsa', 'id_ed25519',
    '.npmrc', '.pypirc', '.netrc', '.git-credentials'
]);

let CONFIG;
let MOUNTS = new Map();

function result(data) {
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError: false };
}

function mountFor(args) {
    if (!args || typeof args.mount !== 'string' || !args.mount.trim()) {
        throw new Error('workspace: mount is required');
    }
    const mount = MOUNTS.get(args.mount);
    if (!mount) {
        throw new Error(`workspace: unknown mount "${args.mount}" — available: ${[...MOUNTS.keys()].join(', ')}`);
    }
    return mount;
}

function deniedReason(rel) {
    const parts = rel.toLowerCase().split('/').filter(Boolean);
    if (parts.some(part => DENIED_DIRS.has(part))) return 'sensitive directory';
    const base = parts.at(-1) || '';
    if (base === '.env' || base.startsWith('.env.')) return 'environment file';
    if (DENIED_FILES.has(base)) return 'credential file';
    if (/\.(pem|key|p12|pfx)$/.test(base)) return 'key file';
    if (/^service[-_]?account.*\.json$/.test(base)) return 'service-account file';
    return null;
}

function assertAllowedPath(rel) {
    const denied = deniedReason(rel);
    if (denied) throw new Error(`workspace: access denied (${denied}): "${rel}"`);
}

function normalizeRel(input, { allowEmpty = false } = {}) {
    if (typeof input !== 'string') throw new Error('workspace: path must be a string');
    if (input.includes('\0')) throw new Error('workspace: path contains a null byte');
    const slashed = input.replace(/\\/g, '/');
    if (!slashed && allowEmpty) return '';
    if (!slashed || slashed === '.') {
        if (allowEmpty) return '';
        throw new Error('workspace: path is required');
    }
    if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed) || slashed.includes(':')) {
        throw new Error(`workspace: path must be mount-relative without drive/stream syntax: "${input}"`);
    }
    if (slashed.split('/').includes('..')) throw new Error(`workspace: parent traversal is not allowed: "${input}"`);
    const normalized = path.posix.normalize(slashed).replace(/^\.\//, '');
    const rel = normalized === '.' ? '' : normalized.replace(/\/$/, '');
    if (!rel && !allowEmpty) throw new Error('workspace: path is required');
    assertAllowedPath(rel);
    return rel;
}

function checkExistingTarget(mount, rel) {
    const candidate = path.resolve(mount.root, rel);
    if (!fs.existsSync(candidate)) return;
    const real = fs.realpathSync(candidate);
    if (real !== mount.root && !real.startsWith(mount.root + path.sep)) {
        throw new Error(`workspace: path escapes mount: "${rel}"`);
    }
    assertAllowedPath(path.relative(mount.root, real).replace(/\\/g, '/'));
}

function resolvePath(mount, input, options) {
    const rel = normalizeRel(input, options);
    checkExistingTarget(mount, rel);
    return rel;
}

function boundedInteger(value, name, { fallback, max, min = 1 }) {
    const resolved = value === undefined ? fallback : value;
    if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
        throw new Error(`workspace: ${name} must be an integer between ${min} and ${max}`);
    }
    return resolved;
}

function isoEntry(entry) {
    return {
        name: entry.name,
        type: entry.type,
        size: entry.size,
        created: new Date(entry.created).toISOString(),
        modified: new Date(entry.modified).toISOString(),
        path: entry.path
    };
}

export async function init(context) {
    const agentConfig = context.config?.agents?.workspace;
    if (!agentConfig) throw new Error('workspace.init: context.config.agents.workspace is required');
    CONFIG = {};
    for (const [key, fallback] of Object.entries(DEFAULTS)) {
        const value = agentConfig[key] ?? fallback;
        if (!Number.isInteger(value) || value <= 0) throw new Error(`workspace.init: ${key} must be a positive integer`);
        CONFIG[key] = value;
    }
    if (!agentConfig.mounts || typeof agentConfig.mounts !== 'object' || Array.isArray(agentConfig.mounts)) {
        throw new Error('workspace.init: mounts object is required');
    }
    const entries = Object.entries(agentConfig.mounts);
    if (!entries.length) throw new Error('workspace.init: at least one mount is required');
    const mounts = new Map();
    for (const [name, definition] of entries) {
        if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw new Error(`workspace.init: invalid mount name "${name}"`);
        if (!definition || typeof definition.root !== 'string' || !definition.root) {
            throw new Error(`workspace.init: mount "${name}" requires root`);
        }
        if (definition.readOnly !== true) throw new Error(`workspace.init: mount "${name}" must set readOnly:true`);
        if (definition.indexed !== false) throw new Error(`workspace.init: mount "${name}" must set indexed:false`);
        const root = path.resolve(PROJECT_ROOT, definition.root);
        if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
            throw new Error(`workspace.init: mount "${name}" root is not a directory: ${root}`);
        }
        const realRoot = fs.realpathSync(root);
        mounts.set(name, { root: realRoot, ops: createFileOps({ root: realRoot }), indexed: false, readOnly: true });
    }
    MOUNTS = mounts;
    return {
        mounts: [...MOUNTS.entries()].map(([name, mount]) => ({ name, root: mount.root, readOnly: true, indexed: false }))
    };
}

export async function workspace_stat(args) {
    const mount = mountFor(args);
    const rel = resolvePath(mount, args.path ?? '', { allowEmpty: true });
    const stat = await mount.ops.stat(rel);
    if (!stat.exists) return result({ mount: args.mount, path: rel, exists: false });
    return result({
        mount: args.mount,
        path: rel,
        exists: true,
        type: stat.type,
        size: stat.size,
        created: new Date(stat.created).toISOString(),
        modified: new Date(stat.modified).toISOString()
    });
}

export async function workspace_read(args) {
    const mount = mountFor(args);
    const rel = resolvePath(mount, args.path, { allowEmpty: false });
    const hasRange = args.offset !== undefined || args.length !== undefined;
    const hasHead = args.head !== undefined;
    const hasTail = args.tail !== undefined;
    if ([hasRange, hasHead, hasTail].filter(Boolean).length > 1) {
        throw new Error('workspace_read: use exactly one of offset+length, head, or tail');
    }

    let options;
    let mode;
    if (hasRange) {
        if (args.offset === undefined || args.length === undefined) {
            throw new Error('workspace_read: offset and length are required together');
        }
        const offset = boundedInteger(args.offset, 'offset', { max: Number.MAX_SAFE_INTEGER, min: 0 });
        const length = boundedInteger(args.length, 'length', { max: CONFIG.maxReadBytes });
        options = { offset, length };
        mode = 'range';
    } else if (hasHead) {
        options = { head: boundedInteger(args.head, 'head', { max: CONFIG.maxLines }) };
        mode = 'head';
    } else if (hasTail) {
        options = { tail: boundedInteger(args.tail, 'tail', { max: CONFIG.maxLines }) };
        mode = 'tail';
    } else {
        options = { offset: 0, length: CONFIG.maxReadBytes };
        mode = 'range';
    }

    const read = await mount.ops.readWindow(rel, options);
    const returnedBytes = Buffer.byteLength(read.content, 'utf8');
    if (returnedBytes > CONFIG.maxReadBytes) {
        throw new Error(`workspace_read: requested window is ${returnedBytes} bytes (limit ${CONFIG.maxReadBytes}); use offset+length instead`);
    }
    const out = {
        mount: args.mount,
        path: rel,
        totalBytes: read.size,
        returnedBytes,
        window: read.window,
        content: read.content
    };
    if (mode === 'range') {
        out.truncated = options.offset + read.window.bytesRead < read.size;
        out.nextOffset = out.truncated ? options.offset + read.window.bytesRead : null;
    }
    return result(out);
}

export async function workspace_list(args) {
    const mount = mountFor(args);
    const rel = resolvePath(mount, args.path ?? '', { allowEmpty: true });
    const stat = await mount.ops.stat(rel);
    if (stat.exists && stat.type !== 'dir') throw new Error(`workspace_list: "${rel}" is a file`);
    const limit = boundedInteger(args.limit, 'limit', { fallback: CONFIG.maxEntries, max: CONFIG.maxEntries });
    const listed = await mount.ops.list(rel, {
        recursive: args.recursive === true,
        pattern: args.pattern ?? null
    });
    const allowed = listed.entries.filter(entry => !deniedReason(entry.path));
    allowed.sort((a, b) => a.path.localeCompare(b.path));
    return result({
        mount: args.mount,
        path: rel,
        totalEntries: allowed.length,
        entries: allowed.slice(0, limit).map(isoEntry),
        truncated: allowed.length > limit
    });
}

export async function workspace_grep(args) {
    const mount = mountFor(args);
    const rel = resolvePath(mount, args.path ?? '', { allowEmpty: true });
    if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('workspace_grep: pattern is required');
    const maxMatches = boundedInteger(args.maxMatches, 'maxMatches', { fallback: CONFIG.maxMatches, max: CONFIG.maxMatches });
    const context = boundedInteger(args.context, 'context', { fallback: 0, max: 5, min: 0 });
    const stat = await mount.ops.stat(rel);
    if (!stat.exists) throw new Error(`workspace_grep: path does not exist: "${rel}"`);

    let files;
    let truncated = false;
    if (stat.type === 'file') {
        files = [rel];
    } else {
        const listed = await mount.ops.list(rel, { recursive: true });
        files = listed.entries.filter(entry => entry.type === 'file' && !deniedReason(entry.path)).map(entry => entry.path);
        if (files.length > CONFIG.maxGrepFiles) {
            files = files.slice(0, CONFIG.maxGrepFiles);
            truncated = true;
        }
    }

    const matches = [];
    const skipped = [];
    let scannedFiles = 0;
    for (const file of files) {
        if (matches.length >= maxMatches) {
            truncated = true;
            break;
        }
        try {
            checkExistingTarget(mount, file);
            const fileStat = await mount.ops.stat(file);
            if (!fileStat.exists || fileStat.type !== 'file') {
                skipped.push({ path: file, reason: 'not a regular file' });
                continue;
            }
        } catch (error) {
            skipped.push({ path: file, reason: error.message });
            continue;
        }
        const found = await mount.ops.grep(file, args.pattern, {
            maxMatches: maxMatches - matches.length,
            context,
            ignoreCase: args.ignoreCase === true
        });
        matches.push(...found.matches);
        scannedFiles++;
        if (found.truncated) truncated = true;
    }
    return result({
        mount: args.mount,
        path: rel,
        matches,
        scannedFiles,
        skippedFiles: skipped.length,
        ...(skipped.length ? { skipped: skipped.slice(0, 20) } : {}),
        truncated
    });
}
