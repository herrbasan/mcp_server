// /agents board client. Vanilla, no framework, no markdown rendering: host text
// is untrusted and every string goes through textContent.

const ui = {
  link: document.getElementById('link'),
  budget: document.getElementById('budget'),
  hosts: document.getElementById('hosts'),
  filter: document.getElementById('filter'),
  notice: document.getElementById('notice'),
  readonly: document.getElementById('readonly'),
  cards: document.getElementById('cards'),
};

const state = {
  seq: 0,
  cards: new Map(),
  hosts: [],
  budgets: null,
  mutation: { allowed: true, reason: null },
  expanded: new Set(),
  ribbons: new Map(),
  events: null,
  focus: new URLSearchParams(location.search),
  focused: false,
};

const PHASE_ORDER = { 'input-needed': 0, 'in-progress': 1, error: 2, unknown: 3, idle: 4 };
// There is no `succeeded` in this phase: a terminal turn is `complete` at best,
// and only the outcome says whether anything can be believed about it.
const OUTCOME_LABEL = {
  interrupted: 'interrupted · low confidence',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'outcome unknown',
};

function cardKey(card) {
  return `${card.host}|${card.session}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function notice(message, kind) {
  ui.notice.textContent = message || '';
  if (kind) ui.notice.dataset.kind = kind;
  else delete ui.notice.dataset.kind;
}

function setLink(value, stateName) {
  ui.link.textContent = value;
  ui.link.dataset.state = stateName;
}

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

function setRibbon(key, text, kind) {
  state.ribbons.set(key, { text, kind });
  render();
}

function describeResult(payload, action) {
  const stateName = payload.state || 'unknown';
  const observed = payload.observed ? ` (observed ${payload.observed.status || 'absent'}${payload.observed.reason ? `/${payload.observed.reason}` : ''})` : '';
  const note = payload.note ? ` — ${payload.note}` : '';
  return { text: `${action}: ${stateName}${observed}${note}`, kind: stateName };
}

function render() {
  ui.cards.textContent = '';
  const filter = ui.filter.value.trim().toLowerCase();
  const cards = [...state.cards.values()].filter((card) => {
    if (!filter) return true;
    const haystack = [card.title, card.provider, card.session, ...(card.paths || [])].filter(Boolean).join(' ').toLowerCase();
    return haystack.includes(filter);
  });
  cards.sort((a, b) => {
    const byPhase = (PHASE_ORDER[a.phase] ?? 5) - (PHASE_ORDER[b.phase] ?? 5);
    if (byPhase !== 0) return byPhase;
    return String(b.modifiedAt || b.observedAt || '').localeCompare(String(a.modifiedAt || a.observedAt || ''));
  });

  if (!cards.length) {
    ui.cards.append(el('p', 'empty', state.hosts.length ? 'no sessions match' : 'no agent host is registered for this user'));
    return;
  }
  for (const card of cards) ui.cards.append(renderCard(card));
}

function renderCard(card) {
  const key = cardKey(card);
  const node = el('article', 'card');
  node.dataset.phase = card.phase || 'unknown';
  node.dataset.key = key;

  const head = el('div', 'card-head');
  head.append(el('span', 'card-title', card.title || card.session));
  const phase = el('span', 'phase', card.phase || 'unknown');
  phase.dataset.phase = card.phase || 'unknown';
  head.append(phase);
  if (card.watched) head.append(el('span', 'phase', card.watchReason === 'input-needed' ? 'auto' : 'watched'));
  else head.append(el('span', 'phase', 'catalogue only'));
  node.append(head);

  const body = el('div', 'card-body');
  body.append(row('host', card.host));
  body.append(row('provider', card.provider || 'unknown'));
  if (card.paths && card.paths.length) body.append(row('path', card.paths.join(', ')));
  body.append(activityRow(card));
  body.append(toolRow(card));
  body.append(turnRow(card));
  if (card.pending && card.pending.length) body.append(row('attention', `${card.pending.length} waiting`));
  if (card.error) body.append(row('error', card.error));
  if (!card.watched) body.append(el('p', 'unobserved', 'detail not observed — pin the session to read its chat'));
  node.append(body);

  const actions = el('div', 'card-actions');
  const watched = card.watched;
  const watchButton = el('button', 'primary', watched ? 'Release' : 'Watch');
  watchButton.disabled = !state.mutation.allowed;
  watchButton.addEventListener('click', () => {
    const call = watched
      ? post('/agents/api/unwatch', { host: card.host, session: card.session })
      : post('/agents/api/watch', { host: card.host, session: card.session });
    call.then(() => notice(watched ? 'released' : 'pinned', 'ok')).catch((error) => notice(error.message, 'error'));
  });
  actions.append(watchButton);

  if (watched) {
    const toggle = el('button', 'ghost', state.expanded.has(key) ? 'Close' : 'Open');
    toggle.addEventListener('click', () => {
      if (state.expanded.has(key)) state.expanded.delete(key);
      else state.expanded.add(key);
      render();
    });
    actions.append(toggle);
  }
  node.append(actions);

  const ribbon = state.ribbons.get(key);
  if (ribbon) {
    const line = el('p', 'ribbon', ribbon.text);
    line.dataset.state = ribbon.kind || 'info';
    node.append(line);
  }

  if (watched && state.expanded.has(key)) node.append(renderPanel(card));
  return node;
}

function row(label, value) {
  const wrap = el('div', 'row');
  wrap.append(el('dt', null, label));
  wrap.append(el('dd', null, value));
  return wrap;
}

function activityRow(card) {
  if (card.activity) return row('activity', card.activity);
  return row('activity', 'not reported by host');
}

function toolRow(card) {
  if (!card.watched) return row('last tool', 'not observed');
  const tool = card.lastTool;
  if (!tool) return row('last tool', 'none observed');
  const text = `${tool.displayName || tool.toolName || 'tool'} · ${tool.status}${tool.invocationMessage ? ` · ${tool.invocationMessage}` : ''}`;
  return row('last tool', text);
}

function turnRow(card) {
  if (!card.watched) return row('last turn', 'not observed');
  const turn = card.lastTurn;
  if (!turn) return row('last turn', 'none in retained state');
  const parts = [`${turn.terminalState || turn.hostState || 'unknown'}`];
  // `complete` is not success. Only the outcome line carries a judgement, and
  // `unknown` stays neutral.
  parts.push(OUTCOME_LABEL[turn.outcome || 'unknown'] || turn.outcome);
  if (turn.outcomeBasis) parts.push(turn.outcomeBasis);
  if (turn.error && turn.error.message) parts.push(turn.error.message);
  else if (turn.error && (turn.error.errorType || turn.error.code)) parts.push(turn.error.errorType || turn.error.code);
  const dd = row('last turn', parts.join(' · '));
  const value = dd.lastChild;
  value.dataset.outcome = turn.outcome || 'unknown';
  return dd;
}

function chatWritable(card) {
  const interactivity = card.chatState ? card.chatState.interactivity : null;
  if (interactivity === undefined || interactivity === null) return { allowed: true, reason: null };
  if (interactivity === 'full') return { allowed: true, reason: null };
  return {
    allowed: false,
    reason: `this chat is ${interactivity} in VS Code; the host refuses writes from another client`,
  };
}

// A result confirmation is not an approval this workshop may send: the action
// for it is outside the whitelist, so presenting usable buttons would be a lie.
function entryWritable(entry, writable) {
  if (entry.kind === 'approval' && entry.confirmation === 'result') {
    return { allowed: false, reason: 'this call needs a RESULT confirmation — answer it in VS Code' };
  }
  if (entry.kind === 'input') {
    return { allowed: false, reason: 'this is a question for the editor — answer it in VS Code' };
  }
  return writable;
}

function renderPanel(card) {
  const panel = el('div', 'panel');
  const writable = chatWritable(card);
  if (!writable.allowed) {
    const line = el('p', 'ribbon', writable.reason);
    line.dataset.state = 'unknown';
    panel.append(line);
  }

  const chats = card.chats && card.chats.handles ? card.chats.handles : [];
  if (chats.length > 1) {
    const header = el('h2', null, 'chat');
    const select = el('select');
    for (const handle of chats) {
      const option = el('option', null, handle === card.chats.defaultChat ? `${handle} (default)` : handle);
      option.value = handle;
      if (handle === card.chat) option.selected = true;
      select.append(option);
    }
    select.disabled = !state.mutation.allowed;
    select.addEventListener('change', () => {
      post('/agents/api/watch', { host: card.host, session: card.session, chat: select.value })
        .catch((error) => notice(error.message, 'error'));
    });
    panel.append(header, select);
  }

  const interested = state.focus.get('approve');
  for (const entry of card.pending || []) {
    panel.append(renderPending(card, entry, interested && entry.toolCallId === interested, writable));
  }

  panel.append(el('h2', null, 'transcript tail'));
  const transcript = el('div', 'transcript');
  if (!card.transcript || !card.transcript.length) transcript.append(el('p', 'unobserved', 'nothing observed in the current turn'));
  for (const part of card.transcript || []) transcript.append(renderPart(part));
  panel.append(transcript);

  if (card.chatState && card.chatState.queued && card.chatState.queued.length) {
    panel.append(el('h2', null, 'queued input'));
    for (const queued of card.chatState.queued) {
      const line = el('div', 'part');
      line.append(el('div', 'part-text', queued.text || '(empty)'));
      line.append(el('div', 'part-meta', `${queued.kind} · ${queued.id}`));
      const cancel = el('button', 'danger', 'Withdraw');
      cancel.disabled = !state.mutation.allowed || !writable.allowed;
      if (!writable.allowed) cancel.title = writable.reason;
      cancel.addEventListener('click', () => {
        post('/agents/api/cancel', { host: card.host, session: card.session, chat: card.chat, pendingId: queued.id })
          .then((payload) => {
            const result = describeResult(payload, 'withdraw');
            setRibbon(cardKey(card), result.text, result.kind);
          })
          .catch((error) => setRibbon(cardKey(card), error.message, 'rejected'));
      });
      line.append(cancel);
      panel.append(line);
    }
  }

  panel.append(renderComposer(card, writable));

  if (card.chatState && card.chatState.activeTurn) {
    const cancelTurn = el('button', 'danger', `Cancel turn ${card.chatState.activeTurn.id}`);
    cancelTurn.disabled = !state.mutation.allowed || !writable.allowed;
    if (!writable.allowed) cancelTurn.title = writable.reason;
    cancelTurn.addEventListener('click', () => {
      post('/agents/api/cancel', { host: card.host, session: card.session, chat: card.chat })
        .then((payload) => {
          const result = describeResult(payload, 'cancel');
          setRibbon(cardKey(card), result.text, result.kind);
        })
        .catch((error) => setRibbon(cardKey(card), error.message, 'rejected'));
    });
    panel.append(cancelTurn);
  }
  return panel;
}

function renderPart(part) {
  if (part.kind === 'toolCall' && part.tool) {
    const node = el('div', 'part');
    node.dataset.kind = 'toolCall';
    node.append(el('div', 'part-text', part.tool.invocationMessage || part.tool.displayName || 'tool call'));
    node.append(el('div', 'part-meta', `${part.tool.displayName || part.tool.toolName || 'tool'} · ${part.tool.status}`));
    return node;
  }
  const node = el('div', 'part');
  node.dataset.kind = part.kind || 'markdown';
  node.append(el('div', 'part-text', part.text || ''));
  return node;
}

function renderPending(card, entry, focused, writable) {
  const node = el('div', 'pending');
  node.dataset.kind = entry.kind;
  if (focused) {
    node.style.outline = '2px solid #4aa3ff';
    node.scrollIntoView({ block: 'center' });
  }

  if (entry.kind === 'input') {
    node.append(el('h2', null, 'input requested'));
    node.append(el('div', 'pending-msg', entry.message || entry.inputId));
    node.append(el('div', 'part-meta', 'answer it in VS Code — this board does not answer prompts'));
    return node;
  }

  const local = entryWritable(entry, writable);

  node.append(el('h2', null, entry.confirmationTitle || 'tool confirmation'));
  node.append(el('div', 'part-meta', `${entry.displayName || 'tool'} · ${entry.confirmation} confirmation`));
  node.append(el('div', 'pending-msg', entry.invocationMessage || '(no invocation message)'));
  if (entry.riskAssessment && entry.riskAssessment.reason) {
    node.append(el('div', 'part-meta', `risk: ${entry.riskAssessment.reason}${typeof entry.riskAssessment.safety === 'number' ? ` (safety ${entry.riskAssessment.safety})` : ''}`));
  }

  if (!local.allowed) {
    const reason = el('p', 'ribbon', local.reason);
    reason.dataset.state = 'unknown';
    node.append(reason);
  }

  const row = el('div', 'pending-actions');
  const reason = el('select');
  for (const value of ['denied', 'skipped']) {
    const option = el('option', null, value);
    option.value = value;
    reason.append(option);
  }
  const message = el('input');
  message.placeholder = 'optional reason message';
  message.setAttribute('aria-label', 'reason message');

  const options = entry.options || [];
  let optionSelect = null;
  if (options.length) {
    optionSelect = el('select');
    const blank = el('option', null, 'choose an option');
    blank.value = '';
    optionSelect.append(blank);
    for (const option of options) {
      const node2 = el('option', null, option.label || option.id);
      node2.value = option.id;
      optionSelect.append(node2);
    }
  }

  const decide = (decision) => {
    const body = {
      host: card.host,
      session: card.session,
      chat: card.chat,
      toolCallId: entry.toolCallId,
      decision,
    };
    if (decision === 'deny') {
      body.reason = reason.value;
      if (message.value.trim()) body.reasonMessage = message.value.trim();
    }
    if (optionSelect) {
      if (!optionSelect.value) {
        setRibbon(cardKey(card), 'this confirmation requires choosing one of its options', 'unconfirmed');
        return;
      }
      body.selectedOptionId = optionSelect.value;
    }
    for (const button of row.querySelectorAll('button')) button.disabled = true;
    post('/agents/api/approve', body)
      .then((payload) => {
        const result = describeResult(payload, decision === 'approve' ? 'approve' : 'deny');
        setRibbon(cardKey(card), result.text, result.kind);
      })
      .catch((error) => setRibbon(cardKey(card), error.message, 'rejected'));
  };

  const approve = el('button', 'primary', 'Approve');
  approve.addEventListener('click', () => decide('approve'));
  const deny = el('button', 'danger', 'Deny');
  deny.addEventListener('click', () => decide('deny'));
  const enabled = state.mutation.allowed && local.allowed;
  approve.disabled = !enabled;
  deny.disabled = !enabled;
  if (!enabled) {
    approve.title = local.allowed ? 'board is read-only here' : local.reason;
    deny.title = approve.title;
  }

  if (optionSelect) {
    optionSelect.disabled = !enabled;
    row.append(optionSelect);
  }
  reason.disabled = !enabled;
  message.disabled = !enabled;
  row.append(approve, deny, reason, message);
  node.append(row);
  return node;
}

function renderComposer(card, writable) {
  const wrap = el('div', 'composer');
  wrap.append(el('h2', null, 'instruct this chat'));
  const textarea = el('textarea');
  textarea.placeholder = writable.allowed
    ? 'instruction for the existing VS Code chat'
    : writable.reason;
  textarea.setAttribute('aria-label', 'Instruction');
  const row = el('div', 'composer-row');
  const mode = el('select');
  for (const value of ['auto', 'steer', 'queue']) {
    const option = el('option', null, value);
    option.value = value;
    mode.append(option);
  }
  const send = el('button', 'primary', 'Send');
  const enabled = state.mutation.allowed && writable.allowed;
  send.disabled = !enabled;
  textarea.disabled = !enabled;
  mode.disabled = !enabled;
  if (!writable.allowed) {
    send.title = writable.reason;
    mode.title = writable.reason;
  }
  send.addEventListener('click', () => {
    const text = textarea.value.trim();
    if (!text) return;
    send.disabled = true;
    post('/agents/api/send', { host: card.host, session: card.session, chat: card.chat, text, mode: mode.value })
      .then((payload) => {
        const result = describeResult(payload, 'send');
        // `unconfirmed` is not success: the ribbon says exactly what was seen.
        setRibbon(cardKey(card), result.text, result.kind);
      })
      .catch((error) => setRibbon(cardKey(card), error.message, 'rejected'))
      .finally(() => {
        send.disabled = !enabled;
      });
  });
  row.append(mode, send);
  wrap.append(textarea, row);
  return wrap;
}

function applySnapshot(payload) {
  state.seq = payload.seq || 0;
  state.cards = new Map();
  for (const card of payload.cards || []) state.cards.set(cardKey(card), card);
  state.hosts = payload.hosts || [];
  state.budgets = payload.budgets || null;
  state.mutation = payload.mutation || { allowed: true, reason: null };
  ui.readonly.hidden = state.mutation.allowed;
  if (!state.mutation.allowed) ui.readonly.textContent = state.mutation.reason;
  renderChrome();
  render();
  focusRequest();
}

function renderChrome() {
  const budget = state.budgets;
  ui.budget.textContent = budget
    ? `watched ${budget.watchedSessions}/${budget.maxWatchedSessions} · chats ${budget.watchedChats}/${budget.maxWatchedChats}`
    : '';
  ui.hosts.textContent = '';
  for (const host of state.hosts) {
    ui.hosts.append(el('span', 'chip', `${host.host}${host.status === 'live' ? '' : ` · ${host.status}`}`));
  }
}

function focusRequest() {
  if (state.focused) return;
  const session = state.focus.get('session');
  if (!session) return;
  const host = state.focus.get('host');
  const card = [...state.cards.values()].find((entry) => entry.session === session && (!host || entry.host === host));
  // The card may not exist on the first snapshot (the catalogue is still
  // loading), so the focus request stays pending until it does.
  if (!card) return;
  state.focused = true;
  const key = cardKey(card);
  state.expanded.add(key);
  // A deep link is user intent: always (re)pin so an auto-pinned card becomes a
  // caller-owned pin, and so a requested chat is selected. Idempotent.
  if (state.mutation.allowed) {
    post('/agents/api/watch', { host: card.host, session: card.session, chat: state.focus.get('chat') || undefined })
      .then(() => {
        state.expanded.add(key);
        render();
      })
      .catch((error) => notice(error.message, 'error'));
    return;
  }
  render();
}

function connect() {
  if (state.events) state.events.close();
  const source = new EventSource('/agents/events');
  state.events = source;

  source.addEventListener('open', () => setLink('live', 'live'));
  source.addEventListener('error', () => setLink('retrying', 'retrying'));

  source.addEventListener('board.snapshot', (event) => {
    setLink('live', 'live');
    applySnapshot(JSON.parse(event.data));
  });

  source.addEventListener('session.updated', (event) => {
    const payload = JSON.parse(event.data);
    if (!payload.card) return;
    state.cards.set(cardKey(payload.card), payload.card);
    render();
    focusRequest();
  });

  source.addEventListener('session.released', (event) => {
    const payload = JSON.parse(event.data);
    state.cards.delete(`${payload.host}|${payload.session}`);
    state.expanded.delete(`${payload.host}|${payload.session}`);
    render();
  });

  source.addEventListener('session.catalogue', (event) => {
    const payload = JSON.parse(event.data);
    state.hosts = payload.hosts || state.hosts;
    const incoming = new Map();
    for (const card of payload.cards || []) incoming.set(cardKey(card), card);
    // Catalogue cards are a cache of the host's list, so they are replaced, not
    // accumulated: a session the host no longer lists must disappear. A pinned
    // card is never replaced by a catalogue card and never dropped here.
    for (const [key, card] of [...state.cards]) {
      if (card.watched) continue;
      if (!incoming.has(key)) state.cards.delete(key);
    }
    for (const [key, card] of incoming) {
      const existing = state.cards.get(key);
      if (existing && existing.watched) continue;
      state.cards.set(key, card);
    }
    renderChrome();
    render();
    focusRequest();
  });

  for (const name of ['turn.ended', 'turn.attention-required']) {
    source.addEventListener(name, (event) => {
      const payload = JSON.parse(event.data);
      const key = `${payload.host}|${payload.session}`;
      if (name === 'turn.ended') {
        const parts = [payload.terminalState, OUTCOME_LABEL[payload.outcome] || payload.outcome];
        if (payload.error && payload.error.message) parts.push(payload.error.message);
        setRibbon(key, `${payload.turnId}: ${parts.join(' · ')}`, payload.outcome || 'unknown');
      } else {
        const what = payload.attention && payload.attention.kind === 'approval' ? 'approval needed' : 'input needed';
        notice(`${what} · ${payload.chat}`, payload.attention && payload.attention.kind === 'approval' ? 'error' : undefined);
      }
    });
  }

  source.addEventListener('toolCall.pending', (event) => {
    const payload = JSON.parse(event.data);
    notice(`tool confirmation waiting · ${payload.displayName || payload.toolCallId} · ${payload.chat}`, 'error');
  });
}

ui.filter.addEventListener('input', () => render());
connect();
