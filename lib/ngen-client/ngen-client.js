/**
 * nGen Client SDK — single-file, zero-dependency ESM client for the nGen
 * service API (the image-generation sibling of nSpeech's nspeech-client).
 *
 * Exports:
 *   - NgenClient   REST client: models(), generate(), submit(), job(), jobs(),
 *                  cancel(), warm(), release() — with typed errors and
 *                  optional retry on 503 (model busy).
 *   - EventStream  SSE reader for GET /v1/events (job lifecycle + progress),
 *                  with auto-reconnect. Works in Node and the browser.
 *
 * Errors: NgenError (base), ModelBusyError (503, carries retryAfter),
 * NotFoundError (404), ValidationError (400/409), HTTPError (anything else).
 *
 * Quick start:
 *
 *   import { NgenClient } from './ngen-client.js';
 *   const ngen = new NgenClient({ baseUrl: 'http://coolkid:8100' });
 *
 *   const { models } = await ngen.models();          // discovery
 *   const { job } = await ngen.submit({ model: 'ming-image-0.2-design', prompt: '...' });
 *   const events = ngen.events({ types: ['progress', 'completed', 'failed'] });
 *   events.on('progress', (e) => console.log(e.progress));
 *   const { job: done } = await ngen.waitForJob(job.id); // or poll job(id)
 *   // ...or one call for short renders:
 *   const { artifacts } = await ngen.generate({ model: 'z-image', prompt: '...' });
 */

export class NgenError extends Error {
  constructor(message, props = {}) {
    super(message);
    this.name = 'NgenError';
    Object.assign(this, props);
  }
}

export class HTTPError extends NgenError {
  constructor(status, body, url) {
    super(`${status} on ${url}: ${typeof body === 'string' ? body : JSON.stringify(body)}`, { status, body, url });
    this.name = 'HTTPError';
  }
}

export class ModelBusyError extends NgenError {
  /**
   * 503 from the residency gate: another model holds the card. `retryAfter`
   * is the server's Retry-After hint in seconds; `body.activeModel` names the
   * model to switch to if you would rather render than wait.
   */
  constructor(status, body, url) {
    super(body.error || 'model busy', { status, body, url });
    this.name = 'ModelBusyError';
    this.retryAfter = Number(body.pendingJobs !== undefined ? Math.min(600, 30 * body.pendingJobs) : 30);
  }
}

export class NotFoundError extends NgenError {
  constructor(status, body, url) {
    super(body.error || 'not found', { status, body, url });
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends NgenError {
  constructor(status, body, url) {
    super(body.error || 'invalid request', { status, body, url });
    this.name = 'ValidationError';
  }
}

function errorFor(status, body, url) {
  if (status === 503) return new ModelBusyError(status, body, url);
  if (status === 404) return new NotFoundError(status, body, url);
  if (status === 400 || status === 409) return new ValidationError(status, body, url);
  return new HTTPError(status, body, url);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class NgenClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl   e.g. 'http://coolkid:8100' (no trailing slash)
   * @param {number} [opts.timeoutMs=600000]  per-request timeout; renders run
   *        16 s warm to minutes cold, so the default is generous
   * @param {number} [opts.busyRetries=0]     retry a 503 (model busy) this many
   *        times, sleeping Retry-After between attempts
   * @param {boolean} [opts.debug=false]     log requests/errors to console
   */
  constructor({ baseUrl, timeoutMs = 600000, busyRetries = 0, debug = false } = {}) {
    if (!baseUrl) throw new NgenError('NgenClient needs a baseUrl, e.g. http://coolkid:8100');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.timeoutMs = timeoutMs;
    this.busyRetries = busyRetries;
    this.debug = debug;
  }

  log(...parts) {
    if (this.debug) console.log('[ngen]', ...parts);
  }

  async #request(path, { method = 'GET', body, attempt = 0 } = {}) {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    this.log(method, url);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      if (error.name === 'AbortError') throw new NgenError(`timeout after ${this.timeoutMs}ms on ${url}`, { url });
      throw new NgenError(`${error.message} on ${url}`, { url });
    }
    clearTimeout(timer);

    if (response.status === 204) return null;
    const raw = await response.text();
    let parsed = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* non-JSON body — hand the text back */
    }
    if (response.ok) return parsed;

    const error = errorFor(response.status, parsed, url);
    if (error instanceof ModelBusyError && attempt < this.busyRetries) {
      const waitMs = (error.retryAfter ?? 30) * 1000;
      this.log(`503 model busy — retry ${attempt + 1}/${this.busyRetries} in ${waitMs}ms`);
      await sleep(waitMs);
      return this.#request(path, { method, body, attempt: attempt + 1 });
    }
    throw error;
  }

  // ---- discovery -----------------------------------------------------------

  /** Every model with residency/busy state. Cheap — does not spawn workers. */
  models() {
    return this.#request('/v1/models');
  }

  /** One model: residency, busy flag, queue state, capabilities pointer. */
  model(id) {
    return this.#request(`/v1/models/${encodeURIComponent(id)}`);
  }

  /** Full capability profile for a model (spawns the worker if not warm). */
  capabilities(id) {
    return this.#request(`/v1/engines/${encodeURIComponent(id)}/capabilities`);
  }

  // ---- generation ----------------------------------------------------------

  /**
   * Synchronous generation: resolves when the render is done. Artifacts carry
   * absolute fetch URLs (default).
   */
  async generate(params, { absoluteUrls = true } = {}) {
    const result = await this.#request('/v1/generate', { method: 'POST', body: params });
    if (absoluteUrls) {
      for (const artifact of result.artifacts ?? []) {
        if (artifact.url && artifact.url.startsWith('/')) artifact.url = `${this.baseUrl}${artifact.url}`;
      }
    }
    return result;
  }

  /** Sync alias pinned to one model: POST /v1/models/:model/generate. */
  generateWith(model, params) {
    return this.#request(`/v1/models/${encodeURIComponent(model)}/generate`, { method: 'POST', body: params });
  }

  // ---- jobs ----------------------------------------------------------------

  /**
   * Async submit. Resolves 202-fast with the queued job (unless busyRetries
   * kicks in on 503). Returns { job }.
   */
  submit(params) {
    return this.#request('/v1/jobs', { method: 'POST', body: params });
  }

  job(id) {
    return this.#request(`/v1/jobs/${encodeURIComponent(id)}`);
  }

  jobs() {
    return this.#request('/v1/jobs');
  }

  /** Interrupt a queued (dequeue) or running (ComfyUI interrupt) job. */
  cancel(id) {
    return this.#request(`/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /**
   * Submit and wait, polling until the job is terminal. Progress events are
   * handed to `onProgress` when given. Returns the final { job }.
   */
  async generateJob(params, { pollMs = 1000, onProgress, signal } = {}) {
    const { job } = await this.submit(params);
    return this.waitForJob(job.id, { pollMs, onProgress, signal });
  }

  async waitForJob(id, { pollMs = 1000, onProgress, signal } = {}) {
    for (;;) {
      if (signal?.aborted) throw new NgenError('waitForJob aborted');
      const { job } = await this.job(id);
      if (onProgress && job.progress) onProgress(job.progress, job);
      if (job.state === 'done') return { job };
      if (job.state === 'error') throw new NgenError(job.error || 'job failed', { job });
      if (job.state === 'cancelled') throw new NgenError('job cancelled', { job });
      await sleep(pollMs);
    }
  }

  // ---- lifecycle: warm, release, events --------------------------------------

  /** Load a model now so the first image does not pay the load. */
  warm(model) {
    return this.#request(`/v1/models/${encodeURIComponent(model)}/warm`, { method: 'POST', body: {} });
  }

  /** Free VRAM held by the resident model. Refused while jobs are queued. */
  release(model) {
    return this.#request(`/v1/models/${encodeURIComponent(model)}/residency`, { method: 'DELETE' });
  }

  health() {
    return this.#request('/health');
  }

  /**
   * SSE stream of the job lifecycle: submitted, started, progress, completed,
   * failed, cancelled. Attach handlers per type, call .close() when done.
   * Auto-reconnects (3 s) while open.
   */
  events({ types = [], onOpen } = {}) {
    return new EventStream({ client: this, types, onOpen });
  }
}

/**
 * SSE reader for GET /v1/events — Node (fetch stream) and the browser
 * (EventSource when available). Reconnects with a 3 s backoff while open.
 */
export class EventStream {
  constructor({ client, types = [], onOpen } = {}) {
    this.types = types;
    this.handlers = new Map();
    this.closed = false;
    this.#loop(client, onOpen);
  }

  on(type, handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(handler);
    return this;
  }

  close() {
    this.closed = true;
  }

  async #loop(client, onOpen) {
    let misses = 0;
    while (!this.closed && misses < 5) {
      try {
        if (typeof EventSource === 'function') {
          await this.#viaEventSource(client, onOpen);
        } else {
          await this.#viaFetch(client, onOpen);
        }
        misses = 0;
      } catch (error) {
        if (this.closed) return;
        client.log?.('events stream error:', error.message);
      }
      if (this.closed) return;
      misses += 1;
      await sleep(3000);
    }
  }

  async #viaFetch(client, onOpen) {
    const response = await fetch(`${client.baseUrl}/v1/events`);
    if (!response.ok) throw new HTTPError(response.status, await response.text(), '/v1/events');
    onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        this.#dispatch(JSON.parse(line.slice(6)));
      }
    }
  }

  async #viaEventSource(client, onOpen) {
    await new Promise((resolve, reject) => {
      const source = new EventSource(`${client.baseUrl}/v1/events`);
      source.onopen = () => {
        onOpen?.();
        resolve();
      };
      source.onmessage = (message) => this.#dispatch(JSON.parse(message.data));
      source.onerror = () => {
        source.close();
        reject(new NgenError('event stream closed'));
      };
      // Keep the loop alive until closed; the outer loop drives reconnection.
      const watch = setInterval(() => {
        if (this.closed) {
          clearInterval(watch);
          source.close();
          resolve();
        }
      }, 500);
    });
  }

  #dispatch(event) {
    if (this.types.length && !this.types.includes(event.type)) return;
    for (const handler of this.handlers.get(event.type) ?? []) handler(event);
    for (const handler of this.handlers.get('*') ?? []) handler(event);
  }
}

export default NgenClient;
