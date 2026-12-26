// One live connection per host, shared by every caller in this agent.
//
// The tool handlers and the /agents board observe the same sessions, so they
// must share one Host instance: duplicate connections would double the watch
// budget and show up twice in the host's activeClients. Settings live here too,
// because both callers need the same caps.

import path from 'node:path';
import { getLogger } from '../../utils/logger.js';
import { discoverEndpoints } from './registry.js';
import { Host, DEFAULTS } from './host.js';

const logger = getLogger();

let settings = { ...DEFAULTS, registryRoots: null };
const hosts = new Map();
const listeners = new Set();

export function configure(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (typeof config[key] === 'number' && Number.isFinite(config[key])) settings[key] = config[key];
    if (typeof DEFAULTS[key] === 'boolean' && typeof config[key] === 'boolean') settings[key] = config[key];
  }
  if (Array.isArray(config.protocolVersions) && config.protocolVersions.length) {
    settings.protocolVersions = config.protocolVersions.map(String);
  }
  settings.registryRoots = Array.isArray(config.registryRoots) ? config.registryRoots.map(String) : null;
  return settings;
}

export function settingsSnapshot() {
  return { ...settings };
}

// Every raw action envelope from every host, once. Subscribers must not each
// wire their own listener: a per-subscriber callback would run twice per action
// and the event projection would be deduped inconsistently.
export function onHostEvent(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hostFor(descriptor) {
  const existing = hosts.get(descriptor.id);
  if (existing) return existing;
  const host = new Host({ descriptor, config: settings });
  host.onEvent = (entry) => {
    for (const listener of listeners) listener({ host: descriptor.id, entry });
  };
  hosts.set(descriptor.id, host);
  return host;
}

export function discover() {
  const roots = settings.registryRoots
    ? settings.registryRoots.map((entriesDir) => ({
        product: path.basename(path.dirname(path.dirname(entriesDir))) || 'custom',
        entriesDir,
      }))
    : undefined;

  const result = discoverEndpoints(roots ? { roots } : undefined);

  for (const [id, host] of hosts) {
    if (result.descriptors.some((descriptor) => descriptor.id === id)) continue;
    hosts.delete(id);
    host.dispose().catch(() => {});
    logger.info(`Dropping agent host ${id}: it is no longer registered`, null, 'Agent:agents');
  }

  return result;
}

export function selectHosts(descriptors, requested) {
  if (requested) {
    const match = descriptors.find((descriptor) => descriptor.id === requested);
    if (!match) {
      throw new Error(
        `unknown host ${JSON.stringify(requested)}; registered: ${descriptors.map((d) => d.id).join(', ')}`,
      );
    }
    return [match];
  }
  if (descriptors.length === 1) return [descriptors[0]];
  throw new Error(
    `several hosts are registered (${descriptors.map((d) => d.id).join(', ')}); pass "host" to choose one`,
  );
}

export function cachedHost(id) {
  return hosts.get(id) || null;
}

export async function disposeAll() {
  const live = [...hosts.values()];
  hosts.clear();
  await Promise.all(live.map((host) => host.dispose()));
}
