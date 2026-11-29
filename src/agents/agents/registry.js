// Endpoint discovery for locally published agent hosts.
//
// Contract source: microsoft/vscode src/vs/platform/agentHost/LOCAL_ENDPOINT.md
//   <userDataPath>/agent-host/local-endpoint/entries/<identity>.json
//   identity = sha256(`${type}\0${pid}\0${instanceId}`) lowercase hex
//   legacy shared metadata.json is read-only and loses to entry files
//
// Descriptors never carry a token and never carry a URL. The entry file path is
// kept on the descriptor because the token is read from it at connect time; no
// tool result is allowed to serialise a descriptor.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const PRODUCT_DIR = /^(Code|VSCodium|VSCode)(\s|$|-)/i;
const SUPPORTED_SCHEMA = 2;

export function identityOf({ type, pid, instanceId }) {
  return crypto.createHash('sha256').update(`${type}\0${pid}\0${instanceId}`, 'utf8').digest('hex');
}

function appDataRoot() {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

export function defaultRegistryRoots() {
  const root = appDataRoot();
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const roots = [];
  for (const entry of names) {
    if (!entry.isDirectory() || !PRODUCT_DIR.test(entry.name)) continue;
    const entriesDir = path.join(root, entry.name, 'agent-host', 'local-endpoint', 'entries');
    if (fs.existsSync(entriesDir)) roots.push({ product: entry.name, entriesDir });
  }
  return roots;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function describeTransport(endpoint) {
  if (!endpoint || typeof endpoint !== 'object') return null;
  if (endpoint.type === 'socket' && typeof endpoint.path === 'string' && endpoint.path) {
    return { kind: 'pipe', path: endpoint.path };
  }
  if (
    endpoint.type === 'tcp' &&
    typeof endpoint.host === 'string' &&
    endpoint.host &&
    Number.isInteger(endpoint.port) &&
    endpoint.port > 0 &&
    endpoint.port < 65536
  ) {
    return { kind: 'tcp', host: endpoint.host, port: endpoint.port };
  }
  return null;
}

// Pure: every entry is untrusted input, judged individually.
export function buildEndpoints({ product, files, legacy = [], isAlive = pidAlive }) {
  const descriptors = [];
  const problems = [];
  const seen = new Set();

  const consider = (raw, { fileName, entryFile }) => {
    if (!raw || typeof raw !== 'object') {
      problems.push({ product, file: fileName, reason: 'entry is not an object' });
      return;
    }
    if (raw.schemaVersion !== SUPPORTED_SCHEMA) {
      problems.push({ product, file: fileName, reason: `unsupported schemaVersion ${raw.schemaVersion}` });
      return;
    }
    if (!raw.type || !Number.isInteger(raw.pid) || typeof raw.instanceId !== 'string') {
      problems.push({ product, file: fileName, reason: 'entry is missing type/pid/instanceId' });
      return;
    }
    const transport = describeTransport(raw.endpoint);
    if (!transport) {
      problems.push({ product, file: fileName, reason: 'unsupported or malformed endpoint' });
      return;
    }
    if (entryFile && fileName !== `${identityOf(raw)}.json`) {
      problems.push({ product, file: fileName, reason: 'file name is not the entry identity' });
      return;
    }
    const key = `${raw.type}|${raw.pid}|${raw.instanceId}`;
    if (seen.has(key)) return;
    if (!isAlive(raw.pid)) {
      problems.push({ product, file: fileName, reason: `pid ${raw.pid} is not running` });
      return;
    }
    seen.add(key);
    descriptors.push({
      id: `${product.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${identityOf(raw).slice(0, 12)}`,
      product,
      type: raw.type,
      pid: raw.pid,
      instanceId: raw.instanceId,
      protocolVersion: typeof raw.protocolVersion === 'string' ? raw.protocolVersion : null,
      transport,
      entryFile: entryFile || null,
      alive: true,
    });
  };

  for (const file of files) consider(file.raw, { fileName: file.fileName, entryFile: file.entryFile });
  for (const entry of legacy) consider(entry.raw, { fileName: 'metadata.json', entryFile: null });

  descriptors.sort((a, b) => (a.type === b.type ? 0 : a.type === 'editor' ? -1 : 1));
  return { descriptors, problems };
}

export function discoverEndpoints({ roots = defaultRegistryRoots() } = {}) {
  const descriptors = [];
  const problems = [];

  for (const { product, entriesDir } of roots) {
    const files = [];
    let names;
    try {
      names = fs.readdirSync(entriesDir);
    } catch (e) {
      problems.push({ product, file: path.basename(entriesDir), reason: `unreadable entries directory (${e.code || 'error'})` });
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const entryFile = path.join(entriesDir, name);
      try {
        files.push({ fileName: name, entryFile, raw: JSON.parse(fs.readFileSync(entryFile, 'utf8')) });
      } catch (e) {
        problems.push({ product, file: name, reason: `unparsable entry (${e.code || 'error'})` });
      }
    }

    const legacy = [];
    const legacyPath = path.join(entriesDir, '..', 'metadata.json');
    if (fs.existsSync(legacyPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
        if (Array.isArray(parsed)) for (const raw of parsed) legacy.push({ raw });
      } catch (e) {
        problems.push({ product, file: 'metadata.json', reason: `unparsable legacy metadata (${e.code || 'error'})` });
      }
    }

    const built = buildEndpoints({ product, files, legacy });
    descriptors.push(...built.descriptors);
    problems.push(...built.problems);
  }

  return { descriptors, problems };
}

export function resolveToken(descriptor) {
  if (!descriptor.entryFile) throw new Error(`host ${descriptor.id} has no entry file to read a token from`);
  const raw = JSON.parse(fs.readFileSync(descriptor.entryFile, 'utf8'));
  if (typeof raw.connectionToken !== 'string' || raw.connectionToken.length === 0) {
    throw new Error(`host ${descriptor.id} publishes no connection token`);
  }
  return raw.connectionToken;
}
