/**
 * Local OpenAI-compatible HTTP gateway with health-aware routing, 429/5xx failover,
 * streaming passthrough, and observability endpoints.
 * @module gateway
 */

import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { resolveKey } from './config.mjs';
import {
  OUTCOMES,
  classifyError,
  classifyStatus,
  readErrorBody,
  isRetryableOutcome,
  tierOf,
} from './health.mjs';
import { buildReport, formatReportHtml } from './report.mjs';
import { TokenBucket, checkChannelEligibility, selectCandidates } from './selector.mjs';
import { effectiveBreakerState, mergeProbe } from './state.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB

/**
 * Create and start the HTTP gateway server.
 *
 * Exposes:
 * - `POST /v1/chat/completions`
 * - `GET /v1/models`
 * - `GET /healthz`
 * - `GET /stats`
 * - `GET /dashboard`
 *
 * The server begins listening immediately on `config.host:config.port` (`port: 0` allowed;
 * read the bound port from `server.address().port` after the `listening` event).
 *
 * @param {object} options
 * @param {object} options.config Normalised gateway config.
 * @param {Record<string, object>} options.states Mutable map of `channelId -> ChannelState`.
 * @param {object[]} [options.history] Shared probe snapshots for reports.
 * @param {object|null} [options.alerts] Shared alert state for the dashboard count.
 * @param {(msg:string) => void} [options.log] Logger callback (never called with secrets).
 * @param {Record<string,string|undefined>} [options.env=process.env] Environment for key resolution.
 * @param {typeof fetch} [options.fetchImpl=fetch] Injectable fetch implementation.
 * @param {() => number} [options.nowFn=Date.now] Injectable clock returning ms.
 * @param {() => number} [options.rand=Math.random] Injectable PRNG in [0, 1).
 * @param {(states:Record<string, object>) => void} [options.onStateChange] Optional hook after state mutation.
 * @returns {{server: import('node:http').Server, close: () => Promise<void>, buckets: Map<string, TokenBucket>}}
 */
export function createGateway({
  config,
  states,
  history = [],
  alerts = null,
  log = () => {},
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowFn = Date.now,
  rand = Math.random,
  trials = new Set(),
  onStateChange = null,
}) {
  const startedAt = nowFn();
  const buckets = new Map();
  const rateLimit = config.policy?.rate_limit_per_min ?? 0;

  if (rateLimit > 0) {
    for (const ch of config.channels) {
      buckets.set(ch.id, new TokenBucket(rateLimit, { now: startedAt }));
    }
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      safeLog(log, `Unhandled gateway error: ${err?.message ?? String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { message: 'Internal gateway error', type: 'internal_error' },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  server.listen(config.port, config.host);

  async function handleRequest(req, res) {
    const url = parseUrl(req.url);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/healthz') {
      return handleHealthz(res);
    }
    if (method === 'GET' && pathname === '/stats') {
      return handleStats(res);
    }
    if (method === 'GET' && pathname === '/dashboard') {
      const report = buildReport(config, states, nowFn(), history);
      const html = formatReportHtml(report, { refresh: true, alerts });
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      });
      return res.end(html);
    }
    if (method === 'GET' && pathname === '/v1/models') {
      return handleModels(res);
    }
    if (method === 'POST' && pathname === '/v1/chat/completions') {
      return handleChatCompletions(req, res);
    }

    const allowed = pathname === '/v1/chat/completions' ? 'POST'
      : ['/v1/models', '/stats', '/healthz', '/dashboard'].includes(pathname) ? 'GET' : null;
    if (allowed) {
      res.setHeader('allow', allowed);
      return sendJson(res, 405, { error: { message: 'Method not allowed', type: 'method_not_allowed' } });
    }
    return sendJson(res, 404, {
      error: { message: `Route not found: ${method} ${pathname}`, type: 'not_found' },
    });
  }

  function handleHealthz(res) {
    const now = nowFn();
    const policy = config.policy ?? {};
    const channels = config.channels.map((ch) => {
      const st = states[ch.id];
      const cooldownRemainingS = st && typeof st.cooldown_until === 'number' && st.cooldown_until > now
        ? Math.ceil((st.cooldown_until - now) / 1000)
        : 0;
      return {
        id: ch.id,
        label: ch.label,
        status: st?.status ?? 'unknown',
        breaker: st ? effectiveBreakerState(st, policy, now) : 'closed',
        latency_ms: st?.latency_ms ?? null,
        cooldown_remaining_s: cooldownRemainingS,
        last_http_status: st?.last_http_status ?? null,
        last_error: st?.last_error ?? null,
      };
    });

    const ok = channels.some((c) => c.status === 'healthy');
    const uptime_s = Math.max(0, Math.floor((now - startedAt) / 1000));
    sendJson(res, 200, { ok, uptime_s, channels });
  }

  function handleStats(res) {
    const report = buildReport(config, states, nowFn(), history);
    sendJson(res, 200, report);
  }

  function handleModels(res) {
    const now = nowFn();
    const created = Math.floor(startedAt / 1000);
    const data = [];

    for (const ch of config.channels) {
      const st = states[ch.id];
      if (st?.status === 'unconfigured' || !Array.isArray(ch.models) || ch.models.length === 0) {
        continue;
      }
      for (const model of ch.models) {
        data.push({
          id: model.id,
          object: 'model',
          created,
          owned_by: ch.id,
          'x-fahg': {
            channel: ch.id,
            tier: tierOf(model),
            status: st?.status ?? 'unknown',
            latency_ms: st?.latency_ms ?? null,
            context: model.context ?? null,
            tags: model.tags ?? [],
            cooldown_remaining_s: st && st.cooldown_until > now
              ? Math.ceil((st.cooldown_until - now) / 1000)
              : 0,
          },
        });
      }
    }

    sendJson(res, 200, { object: 'list', data });
  }

  async function handleChatCompletions(req, res) {
    let body;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      const status = err.statusCode ?? 400;
      return sendJson(res, status, {
        error: { message: err.message, type: 'invalid_request_error' },
      });
    }

    if (!body || typeof body !== 'object' || Array.isArray(body) || (body.model != null && typeof body.model !== 'string')) {
      return sendJson(res, 400, {
        error: { message: 'Expected a JSON object with an optional string model', type: 'invalid_request_error' },
      });
    }

    const now = nowFn();
    const policy = config.policy ?? {};
    const { candidates, reasons } = selectCandidates(
      config.channels,
      states,
      body,
      now,
      { policy, buckets: buckets.size > 0 ? buckets : null },
    );

    if (candidates.length === 0) {
      return sendJson(res, 503, {
        error: {
          message: 'No eligible upstream channels available for this request',
          type: 'service_unavailable',
          reasons,
        },
      });
    }

    const maxAttempts = Math.max(1, policy.max_attempts ?? 4);
    const timeoutMs = (policy.request_timeout_s ?? 30) * 1000;
    const attempts = [];
    const failedChannels = new Set();

    // Track downstream client disconnect so any in-flight upstream fetch is aborted.
    let clientAborted = false;
    let activeController = null;
    let trial = null;
    const onClientAbort = () => {
      if (res.writableEnded) return;
      clientAborted = true;
      if (activeController && !activeController.signal.aborted) {
        activeController.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };
    req.on('aborted', onClientAbort);
    res.on('close', onClientAbort);

    try {
      for (const candidate of candidates) {
        if (attempts.length >= maxAttempts || clientAborted) break;

        const { channel, model } = candidate;
        // Skip channels that already failed during this request (e.g. multiple models on one channel).
        if (failedChannels.has(channel.id)) continue;

        const key = resolveKey(channel, env);
        if (!key) continue;

        const attemptNow = nowFn();
        const st = states[channel.id];
        if (trials.has(channel.id) || !checkChannelEligibility(channel, st, attemptNow, policy).eligible) continue;

        if (buckets.has(channel.id) && !buckets.get(channel.id).tryTake(attemptNow)) {
          continue;
        }

        if (effectiveBreakerState(st, policy, attemptNow) === 'half_open') {
          trial = channel.id;
          trials.add(trial);
        }
        const upstreamBody = buildUpstreamPayload(body, model.id);
        const controller = new AbortController();
        activeController = controller;

        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort(new DOMException(`Upstream timed out after ${timeoutMs}ms`, 'TimeoutError'));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        const started = nowFn();
        let upRes = null;
        let outcome = null;
        let httpStatus = null;

        try {
          upRes = await fetchImpl(`${channel.base_url}/chat/completions`, {
            method: 'POST',
            redirect: 'error',
            headers: {
              ...(channel.headers ?? {}),
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(upstreamBody),
            signal: controller.signal,
          });
          httpStatus = upRes.status;
          outcome = classifyStatus(httpStatus);
        } catch (err) {
          if (clientAborted && !timedOut) {
            clearTimeout(timer);
            return;
          }
          outcome = timedOut ? OUTCOMES.TIMEOUT : classifyError(err);
        }

        const elapsedMs = Math.max(0, nowFn() - started);

        if (outcome === OUTCOMES.OK && upRes) {
          attempts.push({ channel: channel.id, status: httpStatus, outcome, ms: elapsedMs });


          const contentType = sanitizeSecret(upRes.headers.get('content-type') || 'application/json', key);
          const outHeaders = {
            'content-type': contentType,
            'x-fahg-channel': channel.id,
            'x-fahg-model': model.id,
            'x-fahg-attempts': String(attempts.length),
            'x-fahg-outcome': OUTCOMES.OK,
          };
          if (contentType.toLowerCase().includes('text/event-stream')) {
            outHeaders['cache-control'] = 'no-cache';
            outHeaders.connection = 'keep-alive';
          }

          res.writeHead(httpStatus, outHeaders);
          if (contentType.toLowerCase().includes('text/event-stream') && typeof res.flushHeaders === 'function') {
            res.flushHeaders();
          }

          try {
            await streamResponseBody(upRes, res, () => clientAborted);
            if (!clientAborted) {
              // An older success must not clear a concurrent failure's cooldown.
              if (states[channel.id] !== st && states[channel.id].consecutive_failures > 0) {
                states[channel.id] = { ...states[channel.id], total_ok: states[channel.id].total_ok + 1 };
                notifyChange();
              } else {
                updateState(channel, { outcome, status: httpStatus, latency_ms: elapsedMs }, nowFn());
              }
            }
          } catch (streamErr) {
            if (!clientAborted) {
              updateState(channel, { outcome: timedOut ? OUTCOMES.TIMEOUT : classifyError(streamErr),
                status: httpStatus, latency_ms: elapsedMs }, nowFn());
              safeLog(log, `Stream error on channel ${channel.id}: ${sanitizeSecret(streamErr?.message ?? String(streamErr), key)}`);
            }
            if (!res.writableEnded) res.destroy();
          } finally {
            clearTimeout(timer);
            activeController = null;
          }
          return;
        }

        // Keep the abort deadline active while reading a forwarded 4xx.
        try {
          if (upRes && outcome === OUTCOMES.BAD_REQUEST) {
            const rawText = await readErrorBody(upRes, key).catch(() => '');
            if (clientAborted) return;
            attempts.push({ channel: channel.id, status: httpStatus, outcome, ms: elapsedMs });
            updateState(channel, { outcome, status: httpStatus, latency_ms: elapsedMs }, nowFn());
            res.writeHead(httpStatus, {
              'content-type': sanitizeSecret(upRes.headers.get('content-type') || 'application/json', key),
              'x-fahg-channel': channel.id,
              'x-fahg-model': model.id,
              'x-fahg-attempts': String(attempts.length),
              'x-fahg-outcome': outcome,
            });
            res.end(rawText);
            return;
          }
          await upRes?.body?.cancel().catch(() => {});
        } finally {
          clearTimeout(timer);
          activeController = null;
        }
        if (clientAborted) return;
        attempts.push({ channel: channel.id, status: httpStatus, outcome, ms: elapsedMs });
        failedChannels.add(channel.id);
        if (trial) trials.delete(trial);
        trial = null;

        // Mark cooldown / failure state for retryable or channel-level failures (401/403/404/429/5xx/timeout/network).
        updateState(channel, {
          outcome,
          status: httpStatus,
          latency_ms: elapsedMs,
        }, nowFn());

        safeLog(log, `Failover from ${channel.id} (${model.id}): outcome=${outcome} http=${httpStatus ?? '-'} ms=${elapsedMs}`);

        // Continue to next candidate on retryable or channel-level failures.
        if (!isRetryableOutcome(outcome) && outcome !== OUTCOMES.AUTH_FAILED && outcome !== OUTCOMES.NOT_FOUND) {
          break;
        }
      }

      if (clientAborted || res.writableEnded) return;

      if (!attempts.length) return sendJson(res, 503, {
        error: { message: 'No upstream currently available', type: 'service_unavailable', reasons },
      });
      return sendJson(res, 502, {
        error: {
          message: `All ${attempts.length} upstream attempt(s) failed`,
          type: 'bad_gateway',
        },
        attempts,
      });
    } finally {
      if (trial) trials.delete(trial);
      req.off('aborted', onClientAbort);
      res.off('close', onClientAbort);
    }
  }

  function updateState(channel, result, now) {
    const prev = states[channel.id];
    const next = mergeProbe(
      prev ?? { id: channel.id },
      { ...result, has_models: Array.isArray(channel.models) && channel.models.length > 0 },
      config.policy,
      now,
      rand,
    );
    states[channel.id] = next;
    notifyChange();
  }

  function notifyChange() {
    if (typeof onStateChange === 'function') {
      try {
        onStateChange(states);
      } catch (err) {
        safeLog(log, `State hook error: ${err?.message ?? String(err)}`);
      }
    }
  }

  function close() {
    return new Promise((resolve, reject) => {
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  return { server, close, buckets };
}

/**
 * Pipe an upstream Fetch `Response` body to an HTTP `ServerResponse` chunk by chunk
 * without buffering to completion.
 * @param {Response} upRes
 * @param {import('node:http').ServerResponse} res
 * @param {() => boolean} isAborted
 * @returns {Promise<void>}
 */
async function streamResponseBody(upRes, res, isAborted) {
  if (!upRes.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(upRes.body);
  const sse = /^text\/event-stream/i.test(upRes.headers.get('content-type') ?? '');
  let tail = '';
  try {
    for await (const chunk of nodeStream) {
      if (isAborted() || res.destroyed) {
        nodeStream.destroy();
        return;
      }
      // Latin-1 gives a byte offset. Forward UTF-8 bytes unchanged even at split boundaries.
      let end = chunk.length;
      let done = false;
      if (sse) {
        const text = tail + chunk.toString('latin1');
        const match = /(?:^|\n)data: ?\[DONE\]\r?\n\r?\n/.exec(text);
        if (match) {
          end = match.index + match[0].length - tail.length;
          done = true;
        }
        tail = text.slice(-32);
      }
      if (!res.write(chunk.subarray(0, end))) {
        await new Promise((resolve) => {
          const onDone = () => {
            res.off('drain', onDone);
            res.off('close', onDone);
            res.off('error', onDone);
            resolve();
          };
          res.once('drain', onDone);
          res.once('close', onDone);
          res.once('error', onDone);
        });
      }
      if (done) break;
    }
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } finally {
    if (!nodeStream.destroyed) {
      nodeStream.destroy();
    }
  }
}

/**
 * Build the JSON payload forwarded to an upstream channel, substituting the concrete `model` id
 * and stripping internal FAHG routing-only fields.
 * @param {object} body Original client request body.
 * @param {string} modelId Concrete upstream model id.
 * @returns {object}
 */
function buildUpstreamPayload(body, modelId) {
  const payload = { ...body, model: modelId };
  delete payload.need;
  delete payload.min_context;
  delete payload.tier;
  delete payload.context;
  delete payload.vision;
  delete payload.json;
  if (typeof payload.tools === 'boolean') delete payload.tools;
  return payload;
}

/**
 * Read and parse a JSON HTTP request body with a size guard.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<unknown>}
 */
async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes`);
      req.resume();
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    const err = new Error('Request body is empty; expected JSON');
    err.statusCode = 400;
    throw err;
  }

  try {
    return JSON.parse(text);
  } catch (parseErr) {
    const err = new Error('Malformed JSON body');
    err.statusCode = 400;
    throw err;
  }
}

function parseUrl(rawUrl) {
  try {
    return new URL(rawUrl || '/', 'http://localhost');
  } catch {
    return new URL('/', 'http://localhost');
  }
}

function sendJson(res, statusCode, data) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sanitizeSecret(msg, secret) {
  if (!secret || typeof msg !== 'string') return msg;
  return msg.split(secret).join('[REDACTED]');
}

function safeLog(log, msg) {
  if (typeof log !== 'function') return;
  try {
    log(msg);
  } catch {
    // Logging errors must never crash request handling.
  }
}
