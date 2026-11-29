// HTTP surface for the /agents board.
//
// Self-registering from the agent's init(context.app), so the server core needs
// no route table of its own — the only core touchpoint stays the compact tool
// mapping. GET routes are observation; every mutation is POST + JSON + loopback
// + same-origin, because this server binds the LAN and none of these endpoints
// carry an auth token of their own.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  snapshotFor,
  attachSse,
  pinSession,
  unpinSession,
  sendToSession,
  cancelOnSession,
  approveOnSession,
  boardStatus,
  mutationFor,
} from './board.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function sendFile(res, name) {
  res.sendFile(path.join(__dirname, name));
}

function route(fn) {
  return async (req, res) => {
    try {
      const result = await fn(req, res);
      if (!res.headersSent) res.json(result);
    } catch (error) {
      // A refused operation must not read as success: the status carries the
      // failure, so the page's fetch rejects and no ribbon is painted.
      if (!res.headersSent) res.status(error.statusCode || 400).json({ error: error.message });
      else res.end();
    }
  };
}

// Rejects a state-changing request that a browser could have been tricked into
// making, and refuses one from another machine outright. A cross-site form post
// cannot set `Content-Type: application/json`, and cannot forge `Origin`; the
// loopback check is what makes "remote board is read-only" true rather than
// cosmetic.
export function mutationGuard(req, res, next) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'agents board mutations are POST-only' });
    return;
  }
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    res.status(415).json({ error: 'agents board mutations require Content-Type: application/json' });
    return;
  }
  const origin = req.headers.origin;
  const expected = req.headers.host ? `${req.protocol}://${req.headers.host}` : null;
  if (!origin || !expected || origin !== expected) {
    res.status(403).json({ error: `cross-origin mutation refused (Origin ${origin || 'missing'})` });
    return;
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') {
    res.status(403).json({ error: `cross-site mutation refused (Sec-Fetch-Site: ${site})` });
    return;
  }
  if (!LOOPBACK.has(req.socket.remoteAddress)) {
    res.status(403).json({ error: mutationFor(req).reason });
    return;
  }
  next();
}

export function initAgentsUi(context) {
  const app = context && context.app;
  if (!app) return false;

  app.get('/agents', (_req, res) => sendFile(res, 'ui.html'));
  app.get('/agents/ui.js', (_req, res) => sendFile(res, 'ui.js'));
  app.get('/agents/ui.css', (_req, res) => sendFile(res, 'ui.css'));

  // Only the two observation endpoints answer a GET under /agents/api; every
  // other method on that prefix is refused here, before routing, so a GET on a
  // mutation route is a visible 405 instead of a bare 404.
  app.use('/agents/api', (req, res, next) => {
    if (req.method === 'GET' && (req.path === '/board' || req.path === '/status')) {
      next();
      return;
    }
    if (req.method !== 'POST') {
      res.status(405).json({ error: `agents board: ${req.method} ${req.path} is not allowed` });
      return;
    }
    next();
  });

  app.get('/agents/api/board', (req, res) => res.json(snapshotFor(req)));
  app.get('/agents/api/status', (_req, res) => res.json(boardStatus()));
  app.get('/agents/events', (req, res) => attachSse(req, res));

  const json = express.json({ limit: '64kb' });
  const guard = mutationGuard;

  app.post('/agents/api/watch', guard, json, route((req) => pinSession(req.body || {})));
  app.post('/agents/api/unwatch', guard, json, route((req) => unpinSession(req.body || {})));
  app.post('/agents/api/send', guard, json, route((req) => sendToSession(req.body || {})));
  app.post('/agents/api/cancel', guard, json, route((req) => cancelOnSession(req.body || {})));
  app.post('/agents/api/approve', guard, json, route((req) => approveOnSession(req.body || {})));

  return true;
}
