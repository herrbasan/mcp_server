import { createRequire } from 'module';
import { getLogger } from './utils/logger.js';

const logger = getLogger();

function gatewayError(code, message, cause) {
    const error = new Error(message);
    error.code = code;
    if (cause !== undefined) error.cause = cause;
    return error;
}

function callerCancellation(signal, cause) {
    const reason = signal?.reason;
    const detail = reason?.message || (typeof reason === 'string' ? reason : 'caller cancelled the request');
    return gatewayError('GATEWAY_CANCELLED', `Gateway chat cancelled by caller: ${detail}`, cause);
}

function internalAbortReason(controller, cause) {
    const reason = controller.signal.reason;
    if (reason?.code) return reason;
    const detail = reason?.message || cause?.message || 'request aborted';
    return gatewayError('GATEWAY_ABORTED', `Gateway chat aborted: ${detail}`, cause);
}

// Identity on every gateway call. The gateway attaches these headers to its
// failure and warning lines (LLM-Gateway src/utils/client-identity.js) — after
// the 2026-10 context-window bursts, an anonymous "node @ 192.168.0.100" was
// the difference between a fixable incident and an unsolvable one.
const { version: SERVER_VERSION } = createRequire(import.meta.url)('../package.json');

/**
 * LLM Gateway client — SSE transport (chat only).
 *
 * Talks to the gateway exclusively over HTTP REST:
 *   chat()        → POST /v1/chat/completions (stream: true, SSE)
 *   listModels()  → GET /v1/models
 *
 * Cancellation uses AbortController; the gateway aborts the upstream
 * provider request when the client disconnects.
 *
 * The first argument (legacy wsUrl) is accepted for call-site compatibility
 * and ignored — the WS transport was removed from the gateway (2026-07-26).
 *
 * Embeds do NOT go through the gateway. Since 2026-08-04 they are delegated
 * to the embed client (src/embed-client.js), which talks directly to the
 * llama-cpp-wrapper. Background: the gateway's embed route leaked immortal
 * promises (no abort propagation, no body-read deadline); the wrapper +
 * llama-server already provide queueing and disconnect semantics, so the
 * gateway hop added only failure modes. No circuit breaker here — a breaker
 * papers over hangs, and hangs are now impossible by construction.
 */

export function createGatewayClient(_wsUrl, httpUrl, accessKey, embedClient) {
    if (!embedClient) throw new Error('createGatewayClient: embedClient is required');
    const baseUrl = httpUrl.replace(/\/+$/, '');

    function authHeaders(sessionId) {
        const headers = {
            'Content-Type': 'application/json',
            'X-Client-Name': 'mcp-server',
            'X-Client-Version': SERVER_VERSION
        };
        if (sessionId) headers['X-Session-Id'] = String(sessionId);
        if (accessKey) {
            headers['Authorization'] = `Bearer ${accessKey}`;
        }
        return headers;
    }

    function summarizeText(text, maxLength = 120) {
        if (!text) return '';
        return text.length > maxLength ? `${text.slice(0, maxLength)}... [${text.length} chars]` : text;
    }

    async function chat({ task, model, messages, systemPrompt, maxTokens, temperature, responseFormat, schema, enableThinking, reasoningEffort, onDelta, onProgress, onActivity, stream = true, tools, timeoutMs, stallTimeoutMs = 120 * 1000, signal: externalSignal, clientSession }) {
        const fullMessages = systemPrompt
            ? [{ role: 'system', content: systemPrompt }, ...messages]
            : messages;

        // A caller that has already aborted should not build a request body, log a
        // POST, or arm timers for a call that is dead on arrival.
        if (externalSignal?.aborted) {
            throw callerCancellation(externalSignal);
        }

        // Non-streaming mode (callers that explicitly need one JSON response):
        // one POST, returns content + tool_calls + finish_reason + usage.
        // Chat sessions use the SSE path below so long reasoning keeps the
        // connection alive instead of hitting undici's 300s header timeout.
        if (stream === false) {
            const body = {
                messages: fullMessages,
                stream: false
            };
            if (maxTokens != null) body.max_tokens = maxTokens;
            if (temperature != null) body.temperature = temperature;
            if (responseFormat != null) body.response_format = responseFormat;
            if (schema != null) body.schema = schema;
            if (enableThinking != null) body.enable_thinking = enableThinking;
            if (reasoningEffort != null) body.reasoning_effort = reasoningEffort;
            if (tools != null) body.tools = tools;
            if (task) body.task = task;
            else if (model) body.model = model;

            logger.info('[Gateway] POST /v1/chat/completions (non-streaming)', {
                task,
                model,
                messageCount: fullMessages.length,
                hasTools: Boolean(tools),
                timeoutMs
            });

            const controller = new AbortController();
            // Optional external cancellation, COMPOSED with the internal controller
            // rather than handled alongside it. AbortSignal.any holds only WEAK
            // references to its sources, so a long-lived signal passed to many
            // sequential calls — which is exactly what the forge relay does —
            // accumulates nothing on it and needs no listener removal. Callers that
            // pass no signal behave exactly as before.
            const callSignal = externalSignal
                ? AbortSignal.any([externalSignal, controller.signal])
                : controller.signal;
            const timer = timeoutMs != null
                ? setTimeout(() => controller.abort(gatewayError(
                    'GATEWAY_TIMEOUT',
                    `Gateway chat timed out after ${timeoutMs}ms (non-streaming total deadline)`
                )), timeoutMs)
                : null;
            try {
                const res = await fetch(`${baseUrl}/v1/chat/completions`, {
                    method: 'POST',
                    headers: authHeaders(clientSession),
                    body: JSON.stringify(body),
                    signal: callSignal
                });
                if (!res.ok) {
                    const errText = await res.text().catch(() => res.statusText);
                    throw new Error(`Gateway error ${res.status}: ${errText}`);
                }
                const data = await res.json();
                if (data.error) {
                    throw new Error(`Gateway error: ${data.error.message || JSON.stringify(data.error)}`);
                }
                const choice = data.choices?.[0];
                if (!choice) {
                    throw new Error(`Gateway returned no choices: ${JSON.stringify(data).slice(0, 300)}`);
                }
                return {
                    content: choice.message?.content ?? null,
                    tool_calls: choice.message?.tool_calls ?? null,
                    finish_reason: choice.finish_reason ?? null,
                    usage: data.usage ?? null
                };
            } catch (err) {
                if (externalSignal?.aborted) throw callerCancellation(externalSignal, err);
                if (controller.signal.aborted) throw internalAbortReason(controller, err);
                if (err instanceof TypeError) {
                    throw gatewayError('GATEWAY_CONNECTION', `Gateway connection failed: ${err.message}`, err);
                }
                throw err; // gateway error / parse failure — all loud
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        const body = {
            messages: fullMessages,
            stream: true,
            strip_thinking: true
        };
        if (tools != null) body.tools = tools;
        if (maxTokens != null) body.max_tokens = maxTokens;
        if (temperature != null) body.temperature = temperature;
        if (responseFormat != null) body.response_format = responseFormat;
        if (schema != null) body.schema = schema;
        if (enableThinking != null) body.enable_thinking = enableThinking;
        if (reasoningEffort != null) body.reasoning_effort = reasoningEffort;
        if (task) body.task = task;
        else if (model) body.model = model;

        logger.info('[Gateway] POST /v1/chat/completions', {
            task,
            model,
            messageCount: fullMessages.length,
            promptChars: fullMessages.reduce((total, message) => total + (message.content?.length || 0), 0),
            maxTokens,
            hasResponseFormat: Boolean(responseFormat)
        });

        const controller = new AbortController();
        // Composed, as in the non-streaming path above: an external abort must
        // actually cut the upstream stream rather than leave it generating into a
        // socket nobody reads. The internal controller owns both deadline guards.
        const callSignal = externalSignal
            ? AbortSignal.any([externalSignal, controller.signal])
            : controller.signal;
        const startedAt = Date.now();
        const response = { content: '', cancelled: false };
        const toolAcc = new Map();
        let finishReason = null;
        let usage = null;

        // Total runtime and inactivity are independent deadlines. Any received
        // bytes refresh only the inactivity timer; neither provider output nor
        // heartbeats can extend the caller's total timeoutMs budget.
        const STALL_TIMEOUT_MS = stallTimeoutMs;
        const stallTimer = setTimeout(() => {
            logger.warn(`[Gateway] Stream stalled — no data for ${STALL_TIMEOUT_MS / 1000}s; aborting`, null, 'Gateway');
            controller.abort(gatewayError(
                'GATEWAY_STALLED',
                `Gateway stream stalled: no data for ${STALL_TIMEOUT_MS / 1000}s`
            ));
        }, STALL_TIMEOUT_MS);
        const totalTimer = timeoutMs != null
            ? setTimeout(() => controller.abort(gatewayError(
                'GATEWAY_TIMEOUT',
                `Gateway chat timed out after ${timeoutMs}ms (streaming total deadline)`
            )), timeoutMs)
            : null;

        const hardLimit = maxTokens ? Math.floor(maxTokens * 4.5) : null;
        let deltaCount = 0;
        let totalChars = 0;
        let loggedFirstDelta = false;
        let lastProgressLog = 0;
        let contextReported = false;

        try {
        let res;
        try {
            res = await fetch(`${baseUrl}/v1/chat/completions`, {
                method: 'POST',
                headers: authHeaders(clientSession),
                body: JSON.stringify(body),
                signal: callSignal
            });
        } catch (err) {
            if (externalSignal?.aborted) throw callerCancellation(externalSignal, err);
            if (controller.signal.aborted) throw internalAbortReason(controller, err);
            throw gatewayError('GATEWAY_CONNECTION', `Gateway connection failed: ${err.message}`, err);
        }

        if (!res.ok) {
            const errText = await res.text().catch(() => res.statusText);
            throw new Error(`Gateway error ${res.status}: ${errText}`);
        }

        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('text/event-stream')) {
            const raw = await res.text();
            throw new Error(`Gateway returned non-SSE response (${contentType}): ${raw.slice(0, 300)}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                stallTimer.refresh(); // any bytes mean the stream is alive, not hung
                if (onActivity) {
                    onActivity({
                        type: 'bytes',
                        bytes: value.byteLength,
                        elapsedMs: Date.now() - startedAt
                    });
                }

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop();

                for (const line of lines) {
                    if (!line.startsWith('data:')) continue;
                    const data = line.slice(line.startsWith('data: ') ? 6 : 5).trim();
                    if (!data || data === '[DONE]') continue;

                    let chunk;
                    try {
                        chunk = JSON.parse(data);
                    } catch {
                        logger.warn('[Gateway] Unparseable SSE data line', { preview: data.slice(0, 200) }, 'Gateway');
                        continue;
                    }

                    if (chunk.error) {
                        const message = chunk.error.message || JSON.stringify(chunk.error);
                        throw gatewayError(
                            chunk.error.code || 'GATEWAY_PROVIDER_ERROR',
                            `Gateway stream error: ${message}`
                        );
                    }

                    // Gateway context telemetry rides the finish_reason chunk.
                    // Reported once via onProgress — mid-stream phase events
                    // (routing/reasoning_started) died with the WS transport.
                    if (!contextReported && chunk.context && onProgress) {
                        contextReported = true;
                        onProgress('context_stats', chunk.context);
                    }

                    const choice = chunk.choices?.[0];
                    if (chunk.usage && (usage == null || (chunk.usage.completion_tokens ?? 0) > 0)) {
                        usage = chunk.usage;
                    }
                    if (choice?.finish_reason) finishReason = choice.finish_reason;

                    // Tool calls arrive as incremental fragments. The chat-session
                    // tool loop needs the same complete {id, name, arguments} shape
                    // the non-streaming endpoint returns.
                    for (const tc of choice?.delta?.tool_calls ?? []) {
                        const index = tc.index ?? 0;
                        const acc = toolAcc.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
                        if (tc.id) acc.id = tc.id;
                        if (tc.type) acc.type = tc.type;
                        if (tc.function?.name) acc.function.name = tc.function.name;
                        if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
                        toolAcc.set(index, acc);
                    }

                    const content = choice?.delta?.content || '';
                    if (!content) continue;

                    deltaCount++;
                    totalChars += content.length;
                    response.content += content;

                    if (onDelta) {
                        onDelta(content, {
                            deltaCount,
                            totalChars,
                            chunkChars: content.length,
                            elapsedMs: Date.now() - startedAt,
                            hasContent: true
                        });
                    }

                    if (!loggedFirstDelta) {
                        loggedFirstDelta = true;
                        logger.info('[Gateway] First delta', {
                            preview: summarizeText(content),
                            chars: content.length
                        });
                    }

                    if (maxTokens) {
                        const pct = Math.floor((totalChars / (maxTokens * 4)) * 100);
                        const milestone = Math.floor(pct / 25) * 25;
                        if (milestone > lastProgressLog && milestone > 0 && milestone <= 75) {
                            lastProgressLog = milestone;
                            logger.info(`[Gateway] Stream at ${milestone}%`, { totalChars, deltaCount });
                        }
                    }

                    if (hardLimit && totalChars > hardLimit) {
                        const message = `Gateway stream exceeded hard character limit: ${totalChars} chars > ${hardLimit}`;
                        logger.warn(`[Gateway] ${message}. Aborting...`);
                        controller.abort(gatewayError('GATEWAY_CHAR_LIMIT', message));
                    }
                }
            }
        } catch (err) {
            if (externalSignal?.aborted) throw callerCancellation(externalSignal, err);
            if (controller.signal.aborted) throw internalAbortReason(controller, err);
            throw err;
        }

        if (externalSignal?.aborted) throw callerCancellation(externalSignal);
        if (controller.signal.aborted) throw internalAbortReason(controller);

        logger.info('[Gateway] chat complete', {
            durationMs: Date.now() - startedAt,
            deltaCount,
            totalChars
        });

        response.tool_calls = toolAcc.size > 0 ? [...toolAcc.values()] : null;
        response.finish_reason = finishReason;
        response.usage = usage;
        return response;
        } finally {
            clearTimeout(stallTimer);
            if (totalTimer) clearTimeout(totalTimer);
        }
    }

    return {
        get connected() {
            return true; // HTTP is connectionless; kept for interface compatibility
        },

        chat,

        async predict({ prompt, systemPrompt, task, temperature, maxTokens, responseFormat, enableThinking }) {
            let gatewayFormat = responseFormat;
            if (responseFormat && !responseFormat.type) {
                gatewayFormat = {
                    type: 'json_schema',
                    json_schema: { name: 'response', strict: true, schema: responseFormat }
                };
            }
            const response = await chat({
                task,
                messages: [{ role: 'user', content: prompt }],
                systemPrompt,
                maxTokens,
                temperature,
                responseFormat: gatewayFormat,
                enableThinking
            });
            if (gatewayFormat?.type === 'json_schema' || gatewayFormat?.type === 'json_object') {
                // response may be an already-parsed object (upstream honored
                // the format) or a raw string containing JSON (model ignored
                // the hint and emitted plain text). Handle both.
                if (response.content != null && typeof response.content === 'object') {
                    return response.content;
                }
                const text = response.content || '';
                const firstBrace = text.indexOf('{');
                const lastBrace = text.lastIndexOf('}');
                if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
                    throw new Error(`Gateway predict: no JSON object in response (${text.length} chars)`);
                }
                return JSON.parse(text.substring(firstBrace, lastBrace + 1));
            }
            return response.content;
        },

        // Embeds: delegated to the direct wrapper client (see header).
        async embed(text, opts) {
            return embedClient.embed(text, opts);
        },

        async embedText(text, opts) {
            return embedClient.embed(text, opts);
        },

        async embedBatch(texts, opts) {
            return embedClient.embedBatch(texts, opts);
        },

        // Background embeds (store/heal): generous deadlock-guard timeout — let
        // the wrapper queue work them off instead of aborting at the foreground cap.
        async embedBackground(text, opts) {
            return embedClient.embed(text, { ...opts, background: true });
        },

        async embedBatchBackground(texts, opts) {
            return embedClient.embedBatch(texts, { ...opts, background: true });
        },

        async listModels(type) {
            const url = type ? `${baseUrl}/v1/models?type=${encodeURIComponent(type)}` : `${baseUrl}/v1/models`;
            const res = await fetch(url, { headers: authHeaders() });
            if (!res.ok) throw new Error(`Gateway listModels failed: HTTP ${res.status} ${res.statusText}`);
            const data = await res.json();
            return data.data || [];
        },

        close() {
            // No persistent connection to close; per-request AbortControllers
            // die with their fetch.
        }
    };
}
