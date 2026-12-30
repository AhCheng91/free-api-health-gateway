/** Incremental, content-free telemetry for OpenAI-compatible SSE chat probes. */
import { resolveKey } from './config.mjs';
import { classifyError, classifyStatus, describeOutcome, OUTCOMES } from './health.mjs';

const MAX_EVENT_CHARS = 64 * 1024;
const FINISH_REASONS = new Set(['stop', 'length', 'content_filter', 'tool_calls', 'function_call']);

function nonEmpty(value) {
  if (value == null || value === '') return false;
  return typeof value !== 'object' || Object.keys(value).length > 0;
}

function consumeEvent(event, metrics, elapsed, key) {
  const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'));
  if (!data.length) return;
  const payload = data.map(line => line.slice(5).replace(/^ /, '')).join('\n').trim();
  if (payload === '[DONE]') {
    metrics.saw_done = true;
    return;
  }
  let json;
  try {
    json = JSON.parse(payload);
  } catch {
    metrics.malformed_chunks++;
    return;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    metrics.malformed_chunks++;
    return;
  }
  const choice = json.choices?.[0];
  const delta = choice?.delta;
  if (delta && typeof delta === 'object' && !Array.isArray(delta)
    && Object.entries(delta).some(([field, value]) => field !== 'role' && nonEmpty(value))) {
    metrics.chunks++;
    metrics.first_token_ms ??= elapsed;
  }
  const reason = choice?.finish_reason;
  if (reason != null) {
    // A provider can reflect arbitrary text here. Preserve the marker, never the text.
    metrics.finish_reason = FINISH_REASONS.has(reason) && reason !== key ? reason : 'other';
  }
}

async function readStream(body, metrics, elapsed, signal, key) {
  if (!body) return;
  // Injectable transports may expose an async iterable instead of a web stream.
  const reader = (body.getReader ? body : new Response(body).body).getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  const boundary = /\r?\n\r?\n/g;
  let pending = '';
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return; // An unterminated event cannot complete a stream.
      if (!value.byteLength) continue;
      const arrival = elapsed();
      metrics.ttft_ms ??= arrival;
      metrics.bytes += value.byteLength;
      // Only the last three characters can straddle a CRLF event boundary.
      boundary.lastIndex = Math.max(0, pending.length - 3);
      pending += decoder.decode(value, { stream: true });
      let offset = 0;
      let match;
      while ((match = boundary.exec(pending))) {
        if (match.index - offset > MAX_EVENT_CHARS) {
          metrics.malformed_chunks++;
          return;
        }
        consumeEvent(pending.slice(offset, match.index), metrics, arrival, key);
        if (metrics.saw_done) return;
        offset = boundary.lastIndex;
      }
      pending = pending.slice(offset);
      if (pending.length > MAX_EVENT_CHARS + 3) {
        metrics.malformed_chunks++;
        return;
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

/** Only generated descriptions and counters leave this function. */
export async function probeStream(channel, probeConfig = {}, options = {}) {
  const { env = process.env, fetchImpl = globalThis.fetch, nowFn = Date.now } = options;
  const key = resolveKey(channel, env);
  const metrics = {
    ttft_ms: null, first_token_ms: null, chunks: 0, bytes: 0,
    finish_reason: null, saw_done: false, malformed_chunks: 0,
  };
  const started = nowFn();
  const elapsed = (at = nowFn()) => Math.max(0, Math.round(at - started));
  let status = null;
  let outcome = OUTCOMES.AUTH_FAILED;

  if (key) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeConfig.timeout_ms ?? 8000);
    try {
      const response = await fetchImpl(`${channel.base_url}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { ...channel.headers, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: channel.models[0].id,
          messages: [{ role: 'user', content: probeConfig.prompt ?? 'ping' }],
          max_tokens: probeConfig.stream_max_tokens ?? 8,
          stream: true,
        }),
      });
      controller.signal.throwIfAborted();
      status = response.status;
      outcome = classifyStatus(status);
      if (outcome !== OUTCOMES.OK) {
        response.body?.cancel?.()?.catch(() => {});
      } else {
        await readStream(response.body, metrics, elapsed, controller.signal, key);
        if (metrics.malformed_chunks) outcome = OUTCOMES.STREAM_MALFORMED;
        else if (!metrics.saw_done && metrics.finish_reason == null) outcome = OUTCOMES.STREAM_TRUNCATED;
      }
    } catch (err) {
      outcome = controller.signal.aborted ? OUTCOMES.TIMEOUT : classifyError(err);
    } finally {
      clearTimeout(timer);
    }
  }

  const probed_at = nowFn();
  const total_ms = elapsed(probed_at);
  const successStatus = status >= 200 && status < 300;
  const complete = metrics.saw_done || metrics.finish_reason != null;
  const tokens_per_second = metrics.chunks && total_ms
    ? Number((metrics.chunks * 1000 / total_ms).toFixed(2)) : null;
  const error = outcome === OUTCOMES.OK ? null
    : status != null && !successStatus ? `HTTP ${status}` : describeOutcome({ outcome, status, latency_ms: total_ms });
  return {
    outcome, status, ...metrics, total_ms, tokens_per_second,
    clean_end: successStatus && complete, truncated: successStatus && !complete,
    error, probed_at,
  };
}
