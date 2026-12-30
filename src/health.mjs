/**
 * Outcome classification, exponential backoff cooldown math, model capability helpers,
 * and channel probing.
 *
 * All classification, backoff, and capability functions are pure and never mutate globals.
 * @module health
 */

import { resolveKey } from './config.mjs';

/**
 * Valid probe / request outcome codes.
 * @readonly
 */
export const OUTCOMES = Object.freeze({
  OK: 'ok',
  RATE_LIMITED: 'rate_limited',
  AUTH_FAILED: 'auth_failed',
  SERVER_ERROR: 'server_error',
  TIMEOUT: 'timeout',
  NOT_FOUND: 'not_found',
  NETWORK_ERROR: 'network_error',
  BAD_REQUEST: 'bad_request',
  STREAM_TRUNCATED: 'stream_truncated',
  STREAM_MALFORMED: 'stream_malformed',
});

const RETRYABLE_OUTCOMES = new Set([
  OUTCOMES.RATE_LIMITED,
  OUTCOMES.SERVER_ERROR,
  OUTCOMES.TIMEOUT,
  OUTCOMES.NETWORK_ERROR,
  OUTCOMES.STREAM_TRUNCATED,
  OUTCOMES.STREAM_MALFORMED,
]);

/**
 * Classify an HTTP status code into a health outcome.
 * @param {number} status HTTP status code.
 * @returns {string} One of `ok | rate_limited | auth_failed | server_error | not_found | bad_request`.
 */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return OUTCOMES.OK;
  if (status === 429) return OUTCOMES.RATE_LIMITED;
  if (status === 401 || status === 403) return OUTCOMES.AUTH_FAILED;
  if (status === 404) return OUTCOMES.NOT_FOUND;
  if (status >= 400 && status < 500) return OUTCOMES.BAD_REQUEST;
  if (status >= 500 && status < 600) return OUTCOMES.SERVER_ERROR;
  return OUTCOMES.NETWORK_ERROR;
}

/**
 * Classify a thrown error from `fetch` into `timeout` or `network_error`.
 * @param {unknown} err Error thrown by fetch.
 * @returns {'timeout'|'network_error'}
 */
export function classifyError(err) {
  if (isTimeoutError(err)) return OUTCOMES.TIMEOUT;
  return OUTCOMES.NETWORK_ERROR;
}

/**
 * Classify either an HTTP response status or a thrown error.
 * @param {{status?:number|null, error?:unknown}} input
 * @returns {string} Outcome string.
 */
export function classifyOutcome({ status = null, error = null } = {}) {
  if (error != null) return classifyError(error);
  if (typeof status === 'number') return classifyStatus(status);
  return OUTCOMES.NETWORK_ERROR;
}

/**
 * Whether an outcome should trigger failover to the next candidate channel.
 * @param {string} outcome Outcome string.
 * @returns {boolean}
 */
export function isRetryableOutcome(outcome) {
  return RETRYABLE_OUTCOMES.has(outcome);
}

/**
 * Compute cooldown duration in seconds for a given outcome and consecutive failure counters.
 *
 * - `rate_limited`: `min(base * 2^(consecutive429 - 1), max)` with +/-20% jitter.
 * - `server_error`: `min(base * 2^(consecutiveServerError - 1), max)` with +/-20% jitter.
 * - `auth_failed`: `max` (key needs human attention, still recoverable via half-open probe).
 * - `timeout` / `network_error` / `not_found` / `bad_request`: `min(base * 2^(n - 1), max)`.
 * - `ok`: `0`.
 *
 * A `bad_request` only ever reaches this function from a health probe (a proxied 4xx is
 * returned to the client and never cools the channel down), and a probe that is rejected
 * usually means a stale model id: retry it later rather than excluding the channel forever.
 *
 * @param {string} outcome Classified outcome string.
 * @param {{consecutive_429?:number, consecutive_server_errors?:number, consecutive_failures?:number}} counts
 * @param {{cooldown_base_s?:number, cooldown_max_s?:number}} policy
 * @param {() => number} [rand=Math.random] Injectable PRNG returning [0, 1).
 * @returns {number} Cooldown duration in seconds (always >= 0).
 */
export function computeCooldownSeconds(outcome, counts = {}, policy = {}, rand = Math.random) {
  const base = policy.cooldown_base_s ?? 20;
  const max = policy.cooldown_max_s ?? 600;

  if (outcome === OUTCOMES.OK) {
    return 0;
  }

  if (outcome === OUTCOMES.AUTH_FAILED) {
    return max;
  }

  if (outcome === OUTCOMES.RATE_LIMITED) {
    const n = Math.max(1, counts.consecutive_429 ?? 1);
    return Math.min(max, applyJitter(expBackoff(base, max, n), rand));
  }

  if (outcome === OUTCOMES.SERVER_ERROR) {
    const n = Math.max(1, counts.consecutive_server_errors ?? counts.consecutive_failures ?? 1);
    return Math.min(max, applyJitter(expBackoff(base, max, n), rand));
  }

  // timeout, network_error, not_found, bad_request
  const n = Math.max(1, counts.consecutive_failures ?? 1);
  return expBackoff(base, max, n);
}

/**
 * Compute cooldown duration in milliseconds.
 * @param {string} outcome Classified outcome string.
 * @param {{consecutive_429?:number, consecutive_server_errors?:number, consecutive_failures?:number}} counts
 * @param {{cooldown_base_s?:number, cooldown_max_s?:number}} policy
 * @param {() => number} [rand=Math.random] Injectable PRNG returning [0, 1).
 * @returns {number} Cooldown duration in milliseconds.
 */
export function computeCooldownMs(outcome, counts = {}, policy = {}, rand = Math.random) {
  return Math.round(computeCooldownSeconds(outcome, counts, policy, rand) * 1000);
}

/**
 * Return the tier label of a model, defaulting to `"general"`.
 * @param {{tier?:string}} model
 * @returns {string}
 */
export function tierOf(model) {
  return (model && typeof model.tier === 'string' && model.tier) ? model.tier : 'general';
}

/**
 * Check whether a model satisfies capability requirements.
 *
 * `need` may be:
 * - a string tag (`"tools"`, `"json"`, `"vision"`), or
 * - an object `{ tools?: boolean, json?: boolean, vision?: boolean, context?: number, min_context?: number, tier?: string }`.
 *
 * @param {{tier?:string, context?:number, tags?:string[]}} model
 * @param {string|{tools?:boolean,json?:boolean,vision?:boolean,context?:number,min_context?:number,tier?:string}|null|undefined} need
 * @returns {boolean}
 */
export function supports(model, need) {
  if (!model) return false;
  if (!need) return true;

  const tags = new Set(Array.isArray(model.tags) ? model.tags.map((t) => String(t).toLowerCase()) : []);

  if (typeof need === 'string') {
    return tags.has(need.toLowerCase());
  }

  if (need.tools && !tags.has('tools')) return false;
  if (need.json && !tags.has('json')) return false;
  if (need.vision && !tags.has('vision')) return false;

  const minContext = need.min_context ?? need.context;
  if (typeof minContext === 'number' && minContext > 0) {
    if (typeof model.context !== 'number' || model.context < minContext) {
      return false;
    }
  }

  if (typeof need.tier === 'string' && need.tier) {
    if (tierOf(model) !== need.tier) return false;
  }

  return true;
}

/**
 * Produce a short human-readable sentence describing a probe or request result.
 * Never includes credentials or raw headers.
 * @param {{outcome:string, status?:number|null, latency_ms?:number|null, error?:string|null}} result
 * @returns {string}
 */
export function describeOutcome(result) {
  if (!result || typeof result !== 'object') return 'Unknown probe result.';
  const latency = typeof result.latency_ms === 'number' ? ` (${Math.round(result.latency_ms)}ms)` : '';
  const http = typeof result.status === 'number' ? `HTTP ${result.status}` : null;
  const detail = result.error ? `: ${truncate(result.error, 120)}` : '';

  switch (result.outcome) {
    case OUTCOMES.OK:
      return `Healthy${http ? ` (${http})` : ''}${latency}.`;
    case OUTCOMES.RATE_LIMITED:
      return `Rate limited (${http ?? '429'})${detail}.`;
    case OUTCOMES.AUTH_FAILED:
      return `Authentication failed (${http ?? '401/403'}); check API key env var${detail}.`;
    case OUTCOMES.NOT_FOUND:
      return `Endpoint or model not found (${http ?? '404'})${detail}.`;
    case OUTCOMES.BAD_REQUEST:
      return `Rejected request (${http ?? '4xx'})${detail}.`;
    case OUTCOMES.SERVER_ERROR:
      return `Upstream server error (${http ?? '5xx'})${detail}.`;
    case OUTCOMES.TIMEOUT:
      return `Request timed out${latency}${detail}.`;
    case OUTCOMES.STREAM_TRUNCATED:
      return 'Stream ended without a finish marker.';
    case OUTCOMES.STREAM_MALFORMED:
      return 'Stream contained malformed data.';
    case OUTCOMES.NETWORK_ERROR:
      return `Network error reaching upstream${detail}.`;
    default:
      return `Probe outcome ${String(result.outcome)}${detail}.`;
  }
}

/**
 * Probe a single configured channel according to `probeConfig`.
 *
 * Uses `POST <base_url>/chat/completions` (`max_tokens: 1`) when `probeConfig.method === "chat"`
 * and the channel has at least one model; otherwise falls back to `GET <base_url>/models`.
 *
 * @param {{id:string, base_url:string, api_key_env:string, models:object[], headers?:Record<string,string>}} channel
 * @param {{method?:string, stream?:boolean, stream_max_tokens?:number, timeout_ms?:number, prompt?:string}} probeConfig
 * @param {object} [options]
 * @param {Record<string,string|undefined>} [options.env=process.env] Environment object for key lookup.
 * @param {typeof fetch} [options.fetchImpl=fetch] Injectable fetch implementation.
 * @param {() => number} [options.nowFn=Date.now] Injectable clock returning ms.
 * @returns {Promise<{outcome:string, status:number|null, latency_ms:number, error:string|null, probed_at:number}>}
 */
export async function probeChannel(channel, probeConfig = {}, options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowFn = options.nowFn ?? Date.now;

  const method = probeConfig.method ?? 'chat';
  const useChat = method === 'chat' && Array.isArray(channel.models) && channel.models.length > 0;
  if (useChat && probeConfig.stream === true) {
    const { probeStream } = await import('./stream-probe.mjs');
    const result = await probeStream(channel, probeConfig, options);
    return { ...result, latency_ms: result.total_ms };
  }

  const key = resolveKey(channel, env);
  if (!key) {
    return {
      outcome: OUTCOMES.AUTH_FAILED,
      status: null,
      latency_ms: 0,
      error: `Missing env var ${channel.api_key_env}`,
      probed_at: nowFn(),
    };
  }

  const timeoutMs = probeConfig.timeout_ms ?? 8000;
  const prompt = probeConfig.prompt ?? 'ping';

  const url = useChat ? `${channel.base_url}/chat/completions` : `${channel.base_url}/models`;

  const headers = {
    ...(channel.headers ?? {}),
    authorization: `Bearer ${key}`,
  };

  const init = {
    redirect: 'error',
    method: useChat ? 'POST' : 'GET',
    headers,
  };

  if (useChat) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify({
      model: channel.models[0].id,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 1,
    });
  }

  const controller = new AbortController();
  init.signal = controller.signal;
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Probe timed out after ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const startedAt = nowFn();
  try {
    const res = await fetchImpl(url, init);
    const latency_ms = Math.max(0, nowFn() - startedAt);
    const outcome = classifyStatus(res.status);
    // Error bodies can contain credentials, prompts or an unbounded stream.
    const error = outcome === OUTCOMES.OK ? null : `HTTP ${res.status}`;
    await res.body?.cancel?.().catch(() => {});
    return {
      outcome,
      status: res.status,
      latency_ms,
      error,
      probed_at: nowFn(),
    };
  } catch (err) {
    const latency_ms = Math.max(0, nowFn() - startedAt);
    const outcome = classifyError(err);
    const message = describeOutcome({ outcome, latency_ms });
    return {
      outcome,
      status: null,
      latency_ms,
      error: message,
      probed_at: nowFn(),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run probes across all channels with bounded concurrency.
 * Unconfigured channels are skipped and returned as `null` results.
 *
 * @param {object[]} channels Normalised channel list.
 * @param {{method?:string, stream?:boolean, stream_max_tokens?:number, timeout_ms?:number, concurrency?:number, prompt?:string}} probeConfig
 * @param {object} [options]
 * @param {Record<string,string|undefined>} [options.env=process.env]
 * @param {typeof fetch} [options.fetchImpl=fetch]
 * @param {() => number} [options.nowFn=Date.now]
 * @returns {Promise<Map<string, object|null>>} Map of channel id -> probe result (or null if unconfigured).
 */
export async function probeAll(channels, probeConfig = {}, options = {}) {
  const env = options.env ?? process.env;
  const concurrency = Math.max(1, probeConfig.concurrency ?? 4);
  const results = new Map();
  const queue = [];

  for (const ch of channels) {
    if (!resolveKey(ch, env)) {
      results.set(ch.id, null);
    } else {
      queue.push(ch);
    }
  }

  let cursor = 0;
  const workerCount = Math.min(concurrency, queue.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < queue.length) {
      const idx = cursor++;
      const ch = queue[idx];
      const result = await probeChannel(ch, probeConfig, options);
      results.set(ch.id, result);
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Extract a short, safe error message from a failed HTTP response.
 * @param {Response} res
 * @returns {Promise<string|null>}
 */
export async function extractErrorMessage(res) {
  try {
    const text = await readErrorBody(res);
    if (!text) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text);
      const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail;
      if (typeof msg === 'string' && msg.trim()) {
        return truncate(msg.trim(), 200);
      }
    } catch {
      // Plain text error body
    }
    return truncate(text.replace(/\s+/g, ' ').trim(), 200);
  } catch {
    return `HTTP ${res.status}`;
  }
}

// Limit even chunked upstream errors. Never forward a truncated credential.
export async function readErrorBody(res, secret) {
  if (!res.body) return '';
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > 65536) return JSON.stringify({ error: { message: `HTTP ${res.status}` } });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!secret) return text;
  const redact = value => value.split(secret).join('[REDACTED]');
  try {
    const decoded = JSON.stringify(JSON.parse(text));
    if (decoded.includes(secret)) return redact(decoded);
  } catch { /* plain text */ }
  return redact(text);
}

function expBackoff(base, max, attempt) {
  const exp = Math.min(attempt - 1, 1024);
  return Math.min(base * (2 ** exp), max);
}

function applyJitter(seconds, rand) {
  // +/-20% jitter: multiplier in [0.8, 1.2)
  const r = typeof rand === 'function' ? rand() : Math.random();
  const clamped = Math.min(1, Math.max(0, r));
  const factor = 0.8 + clamped * 0.4;
  return seconds * factor;
}

function isTimeoutError(err) {
  if (!err || typeof err !== 'object') return false;
  const name = err.name ?? '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  if (err.code === 'ABORT_ERR' || err.code === 'UND_ERR_HEADERS_TIMEOUT' || err.code === 'UND_ERR_BODY_TIMEOUT' || err.code === 'ETIMEDOUT') {
    return true;
  }
  if (err.cause && err.cause !== err) return isTimeoutError(err.cause);
  return false;
}

function truncate(str, maxLen) {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 3)}...`;
}
