// The /agents board: a live projection of the same sessions the tools observe.
//
// Deliberate properties:
//   * the board is the only owner of its own watch budget. It never evicts a
//     subscription silently and never exceeds its slot count; a card that cannot
//     be watched says so instead of showing guessed detail;
//   * state comes from the host on every refresh. Nothing here reduces AHP
//     actions into local state — a partial reducer drifts, and drift on turn or
//     tool state is a lie;
//   * refreshes are coalesced per channel (single flight + a floor interval), so
//     a 300-action streaming burst costs two reads, not 300, and an idle session
//     costs none. Timers exist only while a caller is attached;
//   * every SSE frame names host+session+chat exactly. A chat whose session is
//     unknown produces no frame at all.

import { getLogger } from '../../utils/logger.js';import { discover, hostFor, selectHosts, onHostEvent, settingsSnapshot } from './hosts.js';
import { redactUrls } from './redact.js';
import {
  projectSessionSummary,
  projectSessionState,
  projectLastTurn,
  classifyTurn,
  findTurn,
  pendingConfirmations,
  pendingFromChat,
  pickLastToolCall,
  transcriptTail,
  changesOf,
  phaseOf,
} from './project.js';
import { mapTurnEvents, createDeduper } from './turns.js';

const logger = getLogger();

const SESSION_PREFIX = 'ahp-session:/';
const CHAT_PREFIX = 'ahp-chat:/';
const PHASE_PRIORITY = { 'input-needed': 0, 'in-progress': 1, error: 2, unknown: 3, idle: 4 };

const BOARD_DEFAULTS = Object.freeze({
  maxWatchedSessions: 4,
  maxWatchedChats: 4,
  maxCards: 60,
  refreshIntervalMs: 500,
  catalogueIntervalMs: 5000,
  keepaliveMs: 15000,
  maxBacklogEvents: 64,
  idleLingerMs: 3000,
  transcriptParts: 10,
});

let conf = { ...BOARD_DEFAULTS };
let settings = null;

const pins = new Map();
const clients = new Set();
const dedupe = createDeduper(500);
let unsubscribeHostEvents = null;

let seq = 0;
let catalogue = { hosts: [], sessions: [], at: null };
let catalogueTimer = null;
let catalogueInFlight = false;
let lingerTimer = null;

function nextSeq() {
  seq += 1;
  return seq;
}

export function initBoard(context) {
  const raw = context && context.config && context.config.agents && context.config.agents.agents;
  const boardConf = (raw && raw.board) || {};
  conf = { ...BOARD_DEFAULTS };
  for (const key of Object.keys(BOARD_DEFAULTS)) {
    if (typeof boardConf[key] === 'number' && Number.isFinite(boardConf[key])) conf[key] = boardConf[key];
  }
  settings = settingsSnapshot();
  unsubscribeHostEvents = onHostEvent(({ host, entry }) => ingestHostEvent({ host, entry }));
  logger.info(
    `Agents board armed: ${conf.maxWatchedSessions} watched sessions, ${conf.maxWatchedChats} chats`,
    null,
    'Agent:agents',
  );
  return { status: 'initialized', ...conf };
}

export async function shutdownBoard() {
  if (unsubscribeHostEvents) unsubscribeHostEvents();
  unsubscribeHostEvents = null;
  stopCatalogue();
  userReleased.clear();
  userPinned.clear();
  if (lingerTimer) clearTimeout(lingerTimer);
  lingerTimer = null;
  for (const client of [...clients]) dropClient(client, 'board shutdown');
  clients.clear();
  for (const pin of [...pins.values()]) {
    if (pin.refreshTimer) clearTimeout(pin.refreshTimer);
    await releaseChannels(pin).catch(() => {});
  }
  pins.clear();
}

// ---------- mutation entry points (tools and the page share these) ----------

export async function pinSession(args) {
  return pinWithOwner(args, { reason: 'pinned', user: true });
}

// Ownership is explicit on the pin (`userOwned`) and not inferred from `reason`:
// the auto path used to call pinSession and therefore adopted caller ownership,
// which made every auto pin permanent. Race protection is the same field — an
// auto pin that resumes after a caller pinned the same session leaves it alone.
async function pinWithOwner({ host, session, chat }, { reason, user }) {
  if (typeof session !== 'string' || !session.startsWith(SESSION_PREFIX)) {
    throw new Error(`session must be an ${SESSION_PREFIX}<uuid> handle from agents.sessions`);
  }
  if (chat !== undefined && chat !== null && (typeof chat !== 'string' || !chat.startsWith(CHAT_PREFIX))) {
    throw new Error(`chat must be an ${CHAT_PREFIX}<uuid> handle`);
  }
  const key = `${host}|${session}`;
  const existing = pins.get(key);
  if (existing) {
    // An auto pass never takes ownership from a caller, and never downgrades it.
    if (user) {
      existing.reason = 'pinned';
      existing.userOwned = true;
      userPinned.add(key);
    }
    if (chat && chat !== existing.chat) await switchChat(existing, chat);
    await refreshPin(existing);
    publishCard(existing);
    ensureCatalogue();
    return describePin(existing);
  }

  const counts = budget();
  if (counts.sessions >= conf.maxWatchedSessions) {
    const evictable = [...pins.values()].find((pin) => !pin.userOwned);
    if (!evictable) {
      throw new Error(
        `the board already watches ${counts.sessions}/${conf.maxWatchedSessions} sessions ` +
          `(${[...pins.keys()].join(', ')}); release one before pinning ${session}`,
      );
    }
    await releasePin(evictable, 'auto-evicted');
  }

  const descriptor = discover().descriptors.find((entry) => entry.id === host);
  if (!descriptor) throw new Error(`unknown host ${JSON.stringify(host)}`);

  const pin = {
    key,
    host,
    session,
    chat: chat || null,
    reason,
    userOwned: user,
    card: null,
    lastHash: null,
    error: null,
    errorBudget: null,
    refreshTimer: null,
    inFlight: false,
    trailing: false,
    lastRefreshAt: 0,
    pendingSeen: new Map(),
    subscribedChat: null,
    observedAt: null,
  };
  pins.set(key, pin);
  if (user) userPinned.add(key);
  else userPinned.delete(key);
  try {
    await refreshPin(pin);
  } catch (error) {
    pin.error = redactUrls(error.message);
  }
  // A refused chat budget leaves no half-pin behind: the pin is dropped and the
  // caller hears about it.
  if (pin.errorBudget) {
    pins.delete(key);
    userPinned.delete(key);
    await releaseChannels(pin).catch(() => {});
    throw new Error(pin.error);
  }
  publishCard(pin);
  ensureCatalogue();
  return describePin(pin);
}

export async function unpinSession({ host, session }) {
  const key = `${host}|${session}`;
  const pin = pins.get(key);
  if (!pin) return { host, session, released: false, note: 'that session is not pinned' };
  // An explicit release is user intent: auto-pin must not undo it while the same
  // attention is still standing.
  userReleased.add(key);
  userPinned.delete(key);
  await releasePin(pin, 'unpinned');
  return { host, session, released: true };
}

export async function sendToSession(args) {
  const host = hostFor(selectHosts(discover().descriptors, args.host)[0]);
  const payload = await host.send({ session: args.session, chat: args.chat, text: args.text, mode: args.mode });
  afterMutation(host.id, payload);
  return payload;
}

export async function cancelOnSession(args) {
  const host = hostFor(selectHosts(discover().descriptors, args.host)[0]);
  const payload = await host.cancel({
    session: args.session,
    chat: args.chat,
    turnId: args.turnId,
    pendingId: args.pendingId,
  });
  afterMutation(host.id, payload);
  return payload;
}

export async function approveOnSession(args) {
  const host = hostFor(selectHosts(discover().descriptors, args.host)[0]);
  const payload = await host.approve({
    session: args.session,
    chat: args.chat,
    toolCallId: args.toolCallId,
    decision: args.decision,
    reason: args.reason,
    reasonMessage: args.reasonMessage,
    selectedOptionId: args.selectedOptionId,
  });
  afterMutation(host.id, payload);
  return payload;
}

// A control call changed the session, so its card is refreshed immediately
// rather than waiting for the next action to arrive.
function afterMutation(host, payload) {
  if (!payload || !payload.session) return;
  const pin = pins.get(`${host}|${payload.session}`);
  if (!pin) return;
  scheduleRefresh(pin, { immediate: true });
}

// ---------- observation ----------

function ingestHostEvent({ host, entry }) {
  for (const pin of pins.values()) {
    if (pin.host !== host) continue;
    if (entry.channel === pin.session || entry.channel === pin.chat) scheduleRefresh(pin);
  }

  const events = mapTurnEvents({ host, entry });
  for (const event of events) {
    // Deduped synchronously, before any await, so a replay can never slip past.
    if (!dedupe.check(`${host}:${entry.seq}:${event.type}`)) continue;
    void publishTurnEvent(event);
  }
}

// A terminal action is only half the story: `chat/turnComplete` carries turnId
// and duration, while the interruption evidence lives in the chat state. For a
// chat this board already watches, one state read upgrades `unknown` to the
// verdict the host actually reported — same basis as the card, so the two views
// cannot disagree. No extra subscription is created for an unwatched chat.
async function publishTurnEvent(event) {
  const enriched = await enrichTerminal(event);
  broadcast(enriched.type, enriched);

  const pin = pins.get(`${enriched.host}|${enriched.session}`);
  if (pin && (enriched.chat === pin.chat || enriched.chat === pin.session)) {
    scheduleRefresh(pin, { immediate: true });
  }
}

async function enrichTerminal(event) {
  if (event.type !== 'turn.ended' || event.terminalState !== 'complete') return event;
  const descriptor = discover().descriptors.find((entry) => entry.id === event.host);
  if (!descriptor) return event;
  const host = hostFor(descriptor);
  if (!host.isWatched(event.chat)) return event;

  let state;
  try {
    state = (await host.readChannel(event.chat)).state || {};
  } catch {
    return event;
  }
  const found = findTurn(state, event.turnId);
  if (!found || found.active) return event;
  const verdict = classifyTurn(found.turn);
  if (!verdict.terminalState || verdict.outcome === 'unknown') return event;
  return {
    ...event,
    hostState: found.turn.state,
    terminalState: verdict.terminalState,
    outcome: verdict.outcome,
    outcomeBasis: verdict.outcomeBasis,
    outcomeSource: 'chat-state',
    ...(verdict.outcomeConfidence ? { outcomeConfidence: verdict.outcomeConfidence } : {}),
    ...(verdict.error ? { error: verdict.error } : {}),
  };
}

function scheduleRefresh(pin, { immediate = false } = {}) {
  if (pin.inFlight) {
    pin.trailing = true;
    return;
  }
  if (pin.refreshTimer) {
    if (immediate) {
      clearTimeout(pin.refreshTimer);
      pin.refreshTimer = null;
    } else {
      return;
    }
  }
  const due = pin.lastRefreshAt + conf.refreshIntervalMs;
  const delayMs = immediate ? 0 : Math.max(0, due - Date.now());
  pin.refreshTimer = setTimeout(() => {
    pin.refreshTimer = null;
    refreshPin(pin)
      .then(() => publishCard(pin))
      .catch((error) => {
        pin.error = redactUrls(error.message);
        publishCard(pin);
      })
      .finally(() => {
        if (pin.trailing) {
          pin.trailing = false;
          scheduleRefresh(pin);
        }
      });
  }, delayMs);
  pin.refreshTimer.unref?.();
}

async function refreshPin(pin) {
  if (pin.inFlight) {
    pin.trailing = true;
    return;
  }
  pin.inFlight = true;
  try {
    await readPin(pin);
    pin.error = null;
    pin.errorBudget = null;
  } catch (error) {
    pin.error = redactUrls(error.message);
    pin.errorBudget = error.budget || null;
  } finally {
    pin.inFlight = false;
    pin.lastRefreshAt = Date.now();
  }
}

async function readPin(pin) {
  const descriptor = discover().descriptors.find((entry) => entry.id === pin.host);
  if (!descriptor) throw new Error(`host ${pin.host} is no longer registered`);
  const host = hostFor(descriptor);

  const sessionEntry = await host.readChannel(pin.session);
  const sessionState = sessionEntry.state || {};
  const wantedChat =
    pin.chat && typeof pin.chat === 'string'
      ? pin.chat
      : typeof sessionState.defaultChat === 'string'
        ? sessionState.defaultChat
        : null;

  let chatState = null;
  if (wantedChat) {
    if (pin.chat && pin.chat !== wantedChat && pin.subscribedChat) {
      await host.release(pin.subscribedChat).catch(() => {});
      pin.subscribedChat = null;
    }
    assertChatBudget(pin, wantedChat);
    const chatEntry = await host.readChannel(wantedChat);
    chatState = chatEntry.state || {};
    pin.chat = wantedChat;
    pin.subscribedChat = wantedChat;
  } else {
    pin.chat = null;
  }

  pin.observedAt = new Date().toISOString();
  pin.card = projectCard({
    pin,
    sessionUri: pin.session,
    sessionState,
    chat: pin.chat,
    chatState,
    observedAt: pin.observedAt,
  });
  announceToolTransitions(pin, sessionState, chatState);
}

// The session-level aggregate is authoritative; a chat's own parked tool calls
// are the fallback when the host publishes none.
function mergedPending(sessionState, chat, chatState) {
  const fromChat = chatState ? pendingFromChat(chatState) : [];
  const fromSession = chat ? pendingConfirmations(sessionState, chat) : [];
  return fromSession.some((entry) => entry.kind === 'approval') ? fromSession : fromChat;
}

function announceToolTransitions(pin, sessionState, chatState) {
  const pending = mergedPending(sessionState, pin.chat, chatState);
  const approvals = pending.filter((entry) => entry.kind === 'approval');
  const now = new Map(approvals.map((entry) => [`${entry.turnId}:${entry.toolCallId}`, entry]));

  for (const [key, entry] of now) {
    if (pin.pendingSeen.has(key)) continue;
    broadcast('toolCall.pending', {
      seq: nextSeq(),
      at: Date.now(),
      host: pin.host,
      session: pin.session,
      chat: pin.chat,
      turnId: entry.turnId ?? null,
      toolCallId: entry.toolCallId,
      displayName: entry.displayName,
      confirmationTitle: entry.confirmationTitle ?? null,
      invocationMessage: entry.invocationMessage ?? null,
      confirmation: entry.confirmation,
      options: entry.options ?? null,
      riskAssessment: entry.riskAssessment ?? null,
      observedAt: pin.observedAt,
    });
  }

  for (const [key, entry] of pin.pendingSeen) {
    if (now.has(key)) continue;
    const observed = observeTool(pin, key);
    broadcast('toolCall.settled', {
      seq: nextSeq(),
      at: Date.now(),
      host: pin.host,
      session: pin.session,
      chat: pin.chat,
      turnId: entry.turnId ?? null,
      toolCallId: entry.toolCallId,
      observed,
      observedAt: pin.observedAt,
    });
  }
  pin.pendingSeen = now;
}

function observeTool(pin, key) {
  const card = pin.card;
  const tool = card && card.lastTool;
  if (tool && `${tool.turnId}:${tool.toolCallId}` === key) {
    return {
      found: true,
      status: tool.status,
      ...(tool.confirmed ? { confirmed: tool.confirmed } : {}),
      ...(tool.reason ? { reason: tool.reason } : {}),
    };
  }
  return { found: false };
}

function projectCard({ pin, sessionUri, sessionState, chat, chatState, observedAt }) {
  const status = sessionState.status;
  const chats = Array.isArray(sessionState.chats) ? sessionState.chats : [];
  const chatHandles = chats.map((entry) => entry && entry.resource).filter(Boolean);
  const merged = mergedPending(sessionState, chat, chatState);

  return {
    host: pin.host,
    session: sessionUri,
    provider: sessionState.provider,
    title: typeof sessionState.title === 'string' ? sessionState.title : undefined,
    phase: phaseOf(status),
    status: typeof status === 'number' ? status : undefined,
    lifecycle: sessionState.lifecycle,
    paths: projectSessionState(sessionState, { host: pin.host, pathStyle: null }).paths,
    activity: typeof sessionState.activity === 'string' ? sessionState.activity : null,
    activitySource: typeof sessionState.activity === 'string' ? 'session' : null,
    watched: true,
    watchReason: pin.reason,
    chats: { count: chatHandles.length, handles: chatHandles.slice(0, 20), defaultChat: sessionState.defaultChat ?? null },
    chat: chat || null,
    chatState: chatState
      ? {
          phase: phaseOf(chatState.status),
          interactivity: chatState.interactivity ?? null,
          lifecycle: chatState.lifecycle ?? null,
          activeTurn: chatState.activeTurn
            ? { id: chatState.activeTurn.id, startedAt: chatState.activeTurn.startedAt, parts: (chatState.activeTurn.responseParts || []).length }
            : null,
          queued: (Array.isArray(chatState.queuedMessages) ? chatState.queuedMessages : []).map((entry) => ({
            id: entry && entry.id,
            kind: entry && entry.kind === 'steering' ? 'steering' : 'queued',
            text: entry && entry.message && typeof entry.message.text === 'string' ? entry.message.text.slice(0, 200) : '',
          })),
          turnsTail: (Array.isArray(chatState.turns) ? chatState.turns : []).slice(-5).map((turn) => ({
            id: turn && turn.id,
            state: turn && turn.state,
          })),
          turnsNextCursor: typeof chatState.turnsNextCursor === 'string' ? true : false,
        }
      : null,
    pending: merged,
    lastTool: chatState ? pickLastToolCall(chatState) : null,
    lastTurn: chatState ? projectLastTurn(chatState) : null,
    changes: chatState ? changesOf(chatState) : null,
    changesSource: chatState && changesOf(chatState) ? 'chat' : null,
    transcript: chatState ? transcriptTail(chatState, conf.transcriptParts) : [],
    observedAt,
    detail: chat ? 'session+chat' : 'session',
    error: pin.error,
  };
}

function catalogueCard(summary) {
  return {
    host: summary.host,
    session: summary.session,
    provider: summary.provider,
    title: summary.title,
    phase: summary.phase,
    status: summary.status,
    flags: summary.flags,
    paths: summary.paths,
    activity: summary.activity ?? null,
    activitySource: summary.activity ? 'session-summary' : null,
    modifiedAt: summary.modifiedAt,
    watched: false,
    watchReason: null,
    chats: null,
    chat: null,
    chatState: null,
    pending: [],
    lastTool: null,
    lastTurn: null,
    changes: null,
    changesSource: null,
    transcript: [],
    observedAt: null,
    detail: 'catalogue',
    error: null,
  };
}

// ---------- catalogue ----------

function ensureCatalogue() {
  if (lingerTimer) {
    clearTimeout(lingerTimer);
    lingerTimer = null;
  }
  // A timer with nobody watching is exactly the polling storm this board must
  // not create: the loop runs only while an SSE client is attached.
  if (!clients.size) {
    if (pins.size) void refreshCatalogue();
    return;
  }
  if (catalogueTimer) return;
  void refreshCatalogue();
  catalogueTimer = setInterval(() => void refreshCatalogue(), conf.catalogueIntervalMs);
  catalogueTimer.unref?.();
}

function stopCatalogue() {
  if (catalogueTimer) clearInterval(catalogueTimer);
  catalogueTimer = null;
}

function scheduleLingerStop() {
  if (clients.size) return;
  stopCatalogue();
  if (lingerTimer) clearTimeout(lingerTimer);
  lingerTimer = setTimeout(() => {
    lingerTimer = null;
    if (!clients.size) stopCatalogue();
  }, conf.idleLingerMs);
  lingerTimer.unref?.();
}

async function refreshCatalogue() {
  if (catalogueInFlight) return;
  catalogueInFlight = true;
  try {
    const { descriptors } = discover();
    const hosts = [];
    const sessions = [];
    for (const descriptor of descriptors) {
      const host = hostFor(descriptor);
      try {
        const items = await host.listSessions();
        hosts.push({ host: descriptor.id, status: 'live', sessions: items.length });
        for (const summary of items) {
          if (summary && summary.archived) continue;
          sessions.push(projectSessionSummary(summary, { host: descriptor.id, pathStyle: host.pathStyle }));
        }
      } catch (error) {
        hosts.push({ host: descriptor.id, status: 'unreachable', error: host.describeError(error) });
      }
    }
    catalogue = { hosts, sessions, at: Date.now() };
    await autoPin(sessions);
    const cards = sessions.slice(0, conf.maxCards).map((summary) => catalogueCard(summary));
    broadcast('session.catalogue', {
      seq: nextSeq(),
      at: catalogue.at,
      hosts,
      sessions: sessions.slice(0, conf.maxCards),
      cards,
      truncated: sessions.length > conf.maxCards,
    });
  } catch (error) {
    broadcast('session.catalogue', {
      seq: nextSeq(),
      at: Date.now(),
      hosts: [],
      sessions: [],
      truncated: false,
      error: redactUrls(error.message),
    });
  } finally {
    catalogueInFlight = false;
  }
}

// Sessions blocked on input are the board's reason to exist, so they get a slot
// ahead of idle ones. Auto pins never outrank a user pin, are released once the
// block clears, and never resurrect a session the user just released while the
// same block is still standing.
const userReleased = new Set();
const userPinned = new Set();

async function autoPin(sessions) {
  if (!clients.size && !pins.size) return;

  for (const key of [...userReleased]) {
    const summary = sessions.find((entry) => `${entry.host}|${entry.session}` === key);
    if (!summary || summary.phase !== 'input-needed') userReleased.delete(key);
  }

  for (const summary of sessions) {
    const key = `${summary.host}|${summary.session}`;
    if (pins.has(key)) continue;
    if (userReleased.has(key)) continue;
    if (summary.phase !== 'input-needed') continue;
    if (budget().sessions >= conf.maxWatchedSessions) return;
    try {
      await pinWithOwner({ host: summary.host, session: summary.session }, { reason: 'input-needed', user: false });
    } catch (error) {
      logger.warn(`agents board: could not auto-pin ${summary.session}: ${redactUrls(error.message)}`, null, 'Agent:agents');
      continue;
    }
    const pin = pins.get(key);
    if (!pin) continue;
    // A caller may have pinned this session while the auto pass was awaiting host
    // I/O; caller ownership wins and the auto bookkeeping leaves it alone.
    if (pin.userOwned || userPinned.has(key)) continue;
    pin.reason = 'input-needed';
    pin.userOwned = false;
  }

  for (const pin of [...pins.values()]) {
    if (pin.reason !== 'input-needed') continue;
    // A session a caller pinned explicitly is never released by the auto-pin
    // bookkeeping, whatever the catalogue says.
    if (pin.userOwned || userPinned.has(pin.key)) continue;
    const summary = sessions.find((entry) => entry.host === pin.host && entry.session === pin.session);
    if (summary && summary.phase === 'input-needed') continue;
    if (pin.card && pin.card.pending && pin.card.pending.length) continue;
    await releasePin(pin, 'attention-cleared');
  }
}

// The chat budget is a board cap on top of the Host's own; a pinned session whose
// default chat would exceed it is refused instead of silently sharing slots.
function chatBudget(otherKey) {
  const used = new Set();
  for (const pin of pins.values()) {
    if (pin.key === otherKey) continue;
    if (pin.subscribedChat) used.add(pin.subscribedChat);
  }
  return used;
}

function assertChatBudget(pin, chat) {
  if (pin.subscribedChat === chat) return;
  const used = chatBudget(pin.key);
  if (!used.has(chat) && used.size >= conf.maxWatchedChats) {
    const error = new Error(
      `the board already watches ${used.size}/${conf.maxWatchedChats} chats (${[...used].join(', ')}); ` +
        `release one before watching ${chat}`,
    );
    error.budget = 'chats';
    throw error;
  }
}

async function switchChat(pin, chat) {
  const descriptor = discover().descriptors.find((entry) => entry.id === pin.host);
  if (!descriptor) throw new Error(`host ${pin.host} is no longer registered`);
  assertChatBudget(pin, chat);
  const host = hostFor(descriptor);
  if (pin.subscribedChat && pin.subscribedChat !== chat) await host.release(pin.subscribedChat);
  pin.chat = chat;
  pin.subscribedChat = chat;
}

async function releaseChannels(pin) {
  const descriptor = discover().descriptors.find((entry) => entry.id === pin.host);
  if (!descriptor) return;
  const host = hostFor(descriptor);
  if (pin.subscribedChat) await host.release(pin.subscribedChat).catch(() => {});
  await host.release(pin.session).catch(() => {});
  pin.subscribedChat = null;
}

async function releasePin(pin, reason) {
  if (pin.refreshTimer) clearTimeout(pin.refreshTimer);
  pin.refreshTimer = null;
  pins.delete(pin.key);
  await releaseChannels(pin);
  broadcast('session.released', {
    seq: nextSeq(),
    at: Date.now(),
    host: pin.host,
    session: pin.session,
    chat: pin.chat,
    reason,
  });
}

function describePin(pin) {
  return {
    host: pin.host,
    session: pin.session,
    chat: pin.chat,
    watchReason: pin.reason,
    card: pin.card,
    error: pin.error,
  };
}

// ---------- snapshot + SSE ----------

function budget() {
  let chats = 0;
  for (const pin of pins.values()) if (pin.subscribedChat) chats += 1;
  return { sessions: pins.size, chats };
}

export function snapshotFor(req) {
  return { ...buildSnapshot(), mutation: mutationFor(req) };
}

function buildSnapshot() {
  const cards = [];
  const pinned = new Set();
  for (const pin of pins.values()) {
    pinned.add(pin.key);
    if (pin.card) cards.push(pin.card);
    else {
      cards.push({
        host: pin.host,
        session: pin.session,
        phase: 'unknown',
        watched: true,
        watchReason: pin.reason,
        detail: 'unobserved',
        pending: [],
        lastTool: null,
        changes: null,
        transcript: [],
        observedAt: null,
        error: pin.error,
        note: 'this session is pinned but its state has not been read yet',
      });
    }
  }
  for (const summary of catalogue.sessions) {
    if (cards.length >= conf.maxCards) break;
    if (pinned.has(`${summary.host}|${summary.session}`)) continue;
    cards.push(catalogueCard(summary));
  }
  cards.sort((a, b) => {
    const byPhase = (PHASE_PRIORITY[a.phase] ?? 5) - (PHASE_PRIORITY[b.phase] ?? 5);
    if (byPhase !== 0) return byPhase;
    return String(b.modifiedAt || b.observedAt || '').localeCompare(String(a.modifiedAt || a.observedAt || ''));
  });

  return {
    seq,
    at: Date.now(),
    hosts: catalogue.hosts,
    cards,
    budgets: {
      watchedSessions: budget().sessions,
      maxWatchedSessions: conf.maxWatchedSessions,
      watchedChats: budget().chats,
      maxWatchedChats: conf.maxWatchedChats,
      hostMaxWatchedSessions: settings ? settings.maxWatchedSessions : null,
    },
    catalogueAt: catalogue.at,
    transcriptParts: conf.transcriptParts,
  };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Mutations are same-machine-only: either loopback or a socket whose local and
// remote addresses match because the browser reached this machine's LAN address.
export function mutationFor(req) {
  const socket = req && req.socket;
  const remote = socket ? socket.remoteAddress : null;
  const local = socket ? socket.localAddress : null;
  const sameSocketAddress = Boolean(remote && local && remote === local);
  if (!LOOPBACK.has(remote) && !sameSocketAddress) {
    return {
      allowed: false,
      reason: `the board is read-only from ${remote || 'a non-local address'}; open it on the workshop machine to send, cancel or decide`,
    };
  }
  return { allowed: true, reason: null };
}

export function attachSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const client = { res, head: false, buffer: [], lagged: 0, closed: false, timer: null };
  clients.add(client);

  const cleanup = () => {
    client.closed = true;
    clients.delete(client);
    if (client.timer) clearInterval(client.timer);
    client.timer = null;
    scheduleLingerStop();
  };
  res.on('close', cleanup);
  res.on('finish', cleanup);
  res.on('error', cleanup);
  res.on('drain', () => {
    client.lagged = 0;
  });

  // Snapshot first, without an event gap: the client is registered before the
  // snapshot is built, so anything emitted in between is buffered and replayed
  // after it by sequence number.
  const snapshot = { ...buildSnapshot(), mutation: mutationFor(req) };
  writeRaw(client, 'board.snapshot', snapshot);
  client.head = true;
  const buffered = client.buffer;
  client.buffer = [];
  for (const [name, payload] of buffered) {
    if (typeof payload.seq === 'number' && payload.seq <= snapshot.seq) continue;
    frame(client, name, payload);
  }

  client.timer = setInterval(() => heartbeat(client), conf.keepaliveMs);
  client.timer.unref?.();
  ensureCatalogue();
  return client;
}

function heartbeat(client) {
  if (client.closed) return;
  if (client.lagged > conf.maxBacklogEvents / 2) {
    dropClient(client, 'client is not consuming events');
    return;
  }
  try {
    client.res.write(': keepalive\n\n');
  } catch {
    dropClient(client, 'write failed');
  }
}

function dropClient(client, reason) {
  if (client.closed) return;
  client.closed = true;
  clients.delete(client);
  if (client.timer) clearInterval(client.timer);
  client.timer = null;
  try {
    client.res.end();
  } catch {
    /* already gone */
  }
  logger.warn(`agents board: dropped an SSE client (${reason})`, null, 'Agent:agents');
  scheduleLingerStop();
}

function frame(client, name, payload) {
  if (client.closed) return false;
  if (!client.head) {
    client.buffer.push([name, payload]);
    if (client.buffer.length > conf.maxBacklogEvents) dropClient(client, 'backlog before snapshot');
    return false;
  }
  return writeRaw(client, name, payload);
}

// The wire write itself, used by the snapshot (before `head`) and by frames.
function writeRaw(client, name, payload) {
  if (client.closed) return false;
  let ok;
  try {
    ok = client.res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch {
    dropClient(client, 'write failed');
    return false;
  }
  if (!ok) {
    client.lagged += 1;
    if (client.lagged > conf.maxBacklogEvents) dropClient(client, 'client is not consuming events');
  }
  return ok;
}

export function broadcast(name, payload) {
  if (!clients.size) return;
  for (const client of clients) frame(client, name, payload);
}

function publishCard(pin) {
  if (!pin.card) return;
  const hash = JSON.stringify(pin.card);
  if (hash === pin.lastHash) return;
  pin.lastHash = hash;
  broadcast('session.updated', { seq: nextSeq(), at: Date.now(), card: pin.card });
}

export function boardStatus() {
  return {
    clients: clients.size,
    pins: [...pins.values()].map((pin) => ({
      host: pin.host,
      session: pin.session,
      chat: pin.chat,
      reason: pin.reason,
      userOwned: pin.userOwned === true,
      error: pin.error,
    })),
    budgets: budget(),
    limits: conf,
    catalogueAt: catalogue.at,
  };
}
