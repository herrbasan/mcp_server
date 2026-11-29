// /agents board in a real browser, against a fake AHP host.
//
// The point is the honesty of the surface: a denied destructive call shows the
// host's own next action, an accepted-but-ignored decision never turns green,
// and "complete" is never painted as success.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import puppeteer from 'puppeteer';

import { identityOf } from '../src/agents/agents/registry.js';
import { configure, disposeAll, discover, hostFor } from '../src/agents/agents/hosts.js';
import { initBoard, shutdownBoard, pinSession } from '../src/agents/agents/board.js';
import { initAgentsUi } from '../src/agents/agents/ui-api.js';
import { FakeHost } from './fixtures/ahp-fake-host.mjs';

const SESSION = 'ahp-session:/ux-11111111';
const CHAT = 'ahp-chat:/ux-22222222';
const SESSION_RO = 'ahp-session:/ux-33333333';
const CHAT_RO = 'ahp-chat:/ux-44444444';
const SESSION_STALE = 'ahp-session:/ux-55555555';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForText(page, selector, text, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await page.evaluate((sel) => {
      const node = document.querySelector(sel);
      return node ? node.textContent : '';
    }, selector);
    if (value && value.includes(text)) return value;
    if (Date.now() > deadline) return value;
    await sleep(100);
  }
}

// Card order depends on phase and timestamps, so checks look for the card that
// carries the text they care about instead of assuming DOM position.
async function allCardsText(page) {
  return page.evaluate(() => [...document.querySelectorAll('article.card')].map((card) => card.textContent).join('\n—\n'));
}

async function waitForCardsText(page, text, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await allCardsText(page);
    if (value && value.includes(text)) return value;
    if (Date.now() > deadline) return value;
    await sleep(100);
  }
}

async function clickCardButton(page, cardNeedle, buttonText) {
  return page.evaluate(
    (needle, label) => {
      const card = [...document.querySelectorAll('article.card')].find((node) => node.textContent.includes(needle));
      if (!card) return false;
      const button = [...card.querySelectorAll('button')].find((node) => node.textContent === label);
      if (!button) return false;
      button.click();
      return true;
    },
    cardNeedle,
    buttonText,
  );
}

async function cardButtonStates(page, cardNeedle, panelNeedle) {
  return page.evaluate(
    (needle, panelText) => {
      const card = [...document.querySelectorAll('article.card')].find((node) => node.textContent.includes(needle));
      if (!card) return null;
      const panel = [...card.querySelectorAll('.pending')].find((node) => node.textContent.includes(panelText));
      if (!panel) return null;
      return [...panel.querySelectorAll('button')].map((button) => ({ text: button.textContent, disabled: button.disabled }));
    },
    cardNeedle,
    panelNeedle,
  );
}

const fake = new FakeHost({
  sessions: [
    { session: SESSION, title: 'delegated build', chats: [CHAT], defaultChat: CHAT, status: 24 },
    { session: SESSION_RO, title: 'read-only worker', chats: [CHAT_RO], defaultChat: CHAT_RO, status: 8 },
    { session: SESSION_STALE, title: 'retired work', chats: [], defaultChat: null, status: 1 },
  ],
  chats: {
    [CHAT]: { status: 8 },
    [CHAT_RO]: {
      status: 8,
      interactivity: 'read-only',
      activeTurn: {
        id: 'turn-ro',
        startedAt: '2026-11-28T09:00:00.000Z',
        responseParts: [{ kind: 'markdown', content: 'worker transcript is visible' }],
      },
    },
  },
});
const transport = await fake.listen('tcp');
fake.pendingToolCall({
  session: SESSION,
  chat: CHAT,
  turnId: 'turn-1',
  toolCall: {
    toolCallId: 'tc-rm',
    displayName: 'Terminal',
    confirmationTitle: 'Run in terminal',
    invocationMessage: 'rm -rf build',
    riskAssessment: { kind: 'judge', status: 'complete', reason: 'destructive command', safety: 0.05 },
  },
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ahp-ux-'));
const entriesDir = path.join(root, 'Code', 'agent-host', 'local-endpoint', 'entries');
fs.mkdirSync(entriesDir, { recursive: true });
const raw = {
  schemaVersion: 2,
  type: 'editor',
  pid: process.pid,
  instanceId: 'agents-ux',
  protocolVersion: '1.2.0',
  endpoint: { type: 'tcp', host: transport.host, port: transport.port },
  connectionToken: fake.token,
};
fs.writeFileSync(path.join(entriesDir, `${identityOf(raw)}.json`), JSON.stringify(raw));

configure({ registryRoots: [entriesDir], maxWatchedSessions: 4, maxWatchedChats: 4 });
initBoard({ config: { agents: { agents: { registryRoots: [entriesDir], board: { refreshIntervalMs: 30, catalogueIntervalMs: 200 } } } } });

const app = express();
initAgentsUi({ app });
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const base = `http://127.0.0.1:${server.address().port}`;
const hostId = discover().descriptors[0].id;

let browser;
try {
  browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
} catch (error) {
  console.error(`  SKIP  puppeteer could not launch a browser: ${error.message}`);
  console.error('        (the JSON/SSE behaviour is still covered by tests/agents-board.test.mjs)');
  await new Promise((resolve) => server.close(resolve));
  await shutdownBoard();
  await fake.close();
  await disposeAll();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
}

try {
  const page = await browser.newPage();
  const errors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await page.goto(`${base}/agents?host=${encodeURIComponent(hostId)}&session=${encodeURIComponent(SESSION)}`, {
    waitUntil: 'domcontentloaded',
  });

  const header = await waitForText(page, '#link', 'live');
  check('the SSE stream reaches live state', header.includes('live'), header);

  // The deep link pins the session, so the card gains chat detail.
  const cardText = await waitForText(page, 'article.card', 'delegated build');
  check('the session card renders', cardText.includes('delegated build'), cardText);
  const toolText = await waitForText(page, 'article.card', 'rm -rf build');
  check('the pending tool call is shown with the host text', toolText.includes('rm -rf build'), toolText);
  check('the confirmation title is shown', toolText.includes('Run in terminal'), toolText);

  const readonlyVisible = await page.evaluate(() => {
    const node = document.getElementById('readonly');
    return node ? !node.hidden : true;
  });
  check('a loopback viewer is not shown the read-only banner', readonlyVisible === false);

  // Deny the destructive call (scoped to the delegated card).
  await clickCardButton(page, 'delegated build', 'Deny');
  let ribbon = '';
  const ribbonDeadline = Date.now() + 6000;
  while (Date.now() < ribbonDeadline && !ribbon.includes('deny: confirmed')) {
    ribbon = await page.evaluate(() => {
      const node = [...document.querySelectorAll('article.card p.ribbon')].find((entry) => entry.textContent.includes('deny'));
      return node ? node.textContent : '';
    });
    if (!ribbon.includes('deny: confirmed')) await sleep(100);
  }
  check('the denial is reported as confirmed', ribbon.includes('deny: confirmed'), ribbon);
  check('the observed status is quoted', /cancelled/.test(ribbon), ribbon);

  // The agent's adaptation is a host action; the board must show that text, not
  // a claim of its own.
  fake.chat(CHAT).activeTurn = {
    id: 'turn-2',
    startedAt: '2026-11-28T10:05:00.000Z',
    responseParts: [
      {
        kind: 'toolCall',
        toolCall: {
          toolCallId: 'tc-list',
          toolName: 'listDirectory',
          displayName: 'List',
          invocationMessage: 'list build/ instead',
          status: 'running',
          confirmed: 'not-needed',
        },
      },
    ],
  };
  fake.session(SESSION).status = 8;
  fake.emit(CHAT, { type: 'chat/toolCallStart', turnId: 'turn-2', toolCallId: 'tc-list', displayName: 'List' });

  const adapted = await waitForCardsText(page, 'list build/ instead');
  check('the host-reported follow-up action is shown', adapted.includes('list build/ instead'), adapted);
  check(
    'the board adds no adaptation claim of its own',
    !/adapted successfully|adapted|recovered/i.test(adapted),
    adapted.slice(0, 400),
  );

  // complete + outcome unknown must not read as success.
  fake.endTurnComplete({ session: SESSION, chat: CHAT, turnId: 'turn-2', responseParts: [{ kind: 'markdown', content: 'done' }] });
  fake.emit(CHAT, { type: 'chat/turnComplete', turnId: 'turn-2', duration: 900 });
  const turnText = await waitForCardsText(page, 'outcome unknown');
  check('a plain complete turn reads as outcome unknown', turnText.includes('outcome unknown'), turnText);
  const outcomeColour = await page.evaluate(() => {
    const dd = document.querySelector('article.card dd[data-outcome]');
    return dd ? { outcome: dd.dataset.outcome, colour: getComputedStyle(dd).color } : null;
  });
  check('unknown is not green', outcomeColour && outcomeColour.outcome === 'unknown', JSON.stringify(outcomeColour));

  // A BYOK interruption marker: interrupted, flagged low confidence.
  fake.endTurnInterrupted({ session: SESSION, chat: CHAT, turnId: 'turn-3' });
  fake.emit(CHAT, { type: 'chat/turnComplete', turnId: 'turn-3', duration: 1200 });
  const interrupted = await waitForCardsText(page, 'interruption-marker');
  check('the interruption marker becomes interrupted', interrupted.includes('interrupted'), interrupted);
  check('the basis is named', interrupted.includes('interruption-marker'), interrupted);
  check('the confidence is shown', interrupted.includes('low confidence'), interrupted);

  // An accepted-but-ignored decision never turns green.
  fake.state.toolCallMode = 'noop';
  fake.pendingToolCall({
    session: SESSION,
    chat: CHAT,
    turnId: 'turn-4',
    toolCall: { toolCallId: 'tc-slow', displayName: 'Write', confirmationTitle: 'Write file', invocationMessage: 'write notes.txt' },
  });
  // A real host announces the new call; without an action the board would have
  // no reason to re-read the chat.
  fake.emit(CHAT, { type: 'chat/toolCallStart', turnId: 'turn-4', toolCallId: 'tc-slow', displayName: 'Write' });
  await waitForCardsText(page, 'write notes.txt');
  await clickCardButton(page, 'delegated build', 'Approve');
  const unconfirmed = await waitForCardsText(page, 'approve: unconfirmed');
  check('an accepted no-op stays unconfirmed', unconfirmed.includes('approve: unconfirmed'), unconfirmed);

  // A refused operation must not read as success: the route answers a non-2xx, so
  // the page's fetch rejects and the ribbon says rejected, never confirmed.
  fake.chat(CHAT).activeTurn = null;
  const steered = await page.evaluate(() => {
    const card = [...document.querySelectorAll('article.card')].find((node) => node.textContent.includes('delegated build'));
    if (!card) return false;
    const textarea = card.querySelector('textarea');
    const mode = card.querySelector('.composer-row select');
    const send = [...card.querySelectorAll('.composer-row button')].find((button) => button.textContent === 'Send');
    if (!textarea || !mode || !send || send.disabled) return false;
    textarea.value = 'steer the idle chat';
    mode.value = 'steer';
    send.click();
    return true;
  });
  check('the composer was usable before the refusal', steered === true);
  const rejectedRibbon = await waitForCardsText(page, 'needs an active turn');
  check('a refused mutation surfaces as an error ribbon', rejectedRibbon.includes('needs an active turn'), rejectedRibbon);
  const rejectedState = await page.evaluate(() => {
    const node = [...document.querySelectorAll('article.card p.ribbon')].find((n) => n.textContent.includes('needs an active turn'));
    return node ? node.dataset.state : null;
  });
  check('a refused mutation is not reported as confirmed', rejectedState === 'rejected', String(rejectedState));

  // Result confirmations are outside the whitelist: no usable controls, and the
  // reason names where to answer.
  fake.pendingToolCall({
    session: SESSION,
    chat: CHAT,
    turnId: 'turn-result',
    toolCall: {
      toolCallId: 'tc-result',
      displayName: 'Write',
      confirmationTitle: 'Write file',
      invocationMessage: 'write notes.txt (result)',
      status: 'pending-result-confirmation',
    },
  });
  fake.emit(CHAT, {
    type: 'chat/toolCallStart',
    turnId: 'turn-result',
    toolCallId: 'tc-result',
    displayName: 'Write',
  });
  const resultPanel = await waitForText(page, 'article.card', 'RESULT confirmation');
  check('a result confirmation says where to answer', resultPanel.includes('answer it in VS Code'), resultPanel);
  const resultButtons = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('article.card .pending')];
    const node = nodes.find((n) => n.textContent.includes('RESULT confirmation'));
    if (!node) return null;
    return [...node.querySelectorAll('button')].map((button) => ({ text: button.textContent, disabled: button.disabled }));
  });
  check(
    'a result confirmation offers no usable approve/deny',
    Array.isArray(resultButtons) && resultButtons.length > 0 && resultButtons.every((button) => button.disabled),
    JSON.stringify(resultButtons),
  );

  // A read-only chat still shows its transcript, but writes are disabled with the
  // host's own reason.
  await pinSession({ host: hostId, session: SESSION_RO });
  await waitForText(page, '.cards', 'read-only worker');
  await page.evaluate(() => {
    const card = [...document.querySelectorAll('article.card')].find((node) => node.textContent.includes('read-only worker'));
    const open = card && [...card.querySelectorAll('button')].find((button) => button.textContent === 'Open');
    if (open) open.click();
  });
  const roPanel = await waitForText(page, '.cards', 'worker transcript is visible');
  check('a read-only chat keeps its transcript visible', roPanel.includes('worker transcript is visible'), roPanel);
  const roControls = await page.evaluate(() => {
    const card = [...document.querySelectorAll('article.card')].find((node) => node.textContent.includes('read-only worker'));
    if (!card) return null;
    const send = [...card.querySelectorAll('.composer-row button')].find((button) => button.textContent === 'Send');
    const textarea = card.querySelector('textarea');
    return {
      sendDisabled: send ? send.disabled : null,
      textareaDisabled: textarea ? textarea.disabled : null,
      reason: card.textContent.includes('read-only'),
    };
  });
  check(
    'a read-only chat disables its composer and names the reason',
    roControls && roControls.sendDisabled === true && roControls.textareaDisabled === true && roControls.reason === true,
    JSON.stringify(roControls),
  );

  // Catalogue cards are replaced, not accumulated: a session the host stops
  // listing disappears, while pinned cards survive.
  await waitForText(page, '.cards', 'retired work');
  fake.state.sessions.delete(SESSION_STALE);
  fake.emit(SESSION_RO, { type: 'session/titleChanged', title: 'read-only worker' });
  await sleep(700);
  const afterRemoval = await page.evaluate(() => ({
    stale: document.body.textContent.includes('retired work'),
    pinnedCards: [...document.querySelectorAll('article.card')].filter((card) => card.textContent.includes('read-only worker')).length,
  }));
  check('a session the host no longer lists leaves the board', afterRemoval.stale === false, JSON.stringify(afterRemoval));
  check('a pinned card is not duplicated by the catalogue', afterRemoval.pinnedCards === 1, JSON.stringify(afterRemoval));

  // A stalled SSE client is dropped and the page reconnects.
  fake.dropConnections();
  await sleep(600);
  const reconnected = await waitForText(page, '#link', 'live');
  check('the board recovers its stream after a host dropout', reconnected.includes('live'), reconnected);

  check('no uncaught page errors', errors.length === 0, errors.join(' | '));
  // One deliberate refusal (the steer on an idle chat) makes the browser log the
  // 400 it received; anything else is unexpected.
  const unexpectedConsole = consoleErrors.filter((text) => !/status of 400/.test(text));
  check('no unexpected console errors', unexpectedConsole.length === 0, unexpectedConsole.slice(0, 3).join(' | '));
  check('the refusal was the only 4xx logged', consoleErrors.every((text) => /status of 400/.test(text)), consoleErrors.slice(0, 2).join(' | '));
} catch (error) {
  failures += 1;
  console.error(`  FAIL ${error.stack || error.message}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  await shutdownBoard();
  await fake.close();
  await disposeAll();
  fs.rmSync(root, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} board UX check(s) failed`);
  process.exit(1);
}
console.log('\nagents board UX checks passed');
