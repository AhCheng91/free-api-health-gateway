import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeConfig } from '../src/config.mjs';
import { isRetryableOutcome, probeChannel } from '../src/health.mjs';
import { loadLedger, mergeProbe, saveState, syncStates } from '../src/state.mjs';
import { probeStream } from '../src/stream-probe.mjs';
import { cliWorkspace, FAKE_ENV, mockChannel, withMock } from './helpers.mjs';

const channel = mockChannel('ok', { extra: { headers: { 'x-probe': 'check' } } });
const env = FAKE_ENV;
const done = 'data: [DONE]\n\n';
const event = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;

// Pull only in response to a read. Advancing the clock on prefetch would
// attribute the second chunk's delay to the first.
function timedStream(parts) {
  let clock = 1000;
  let i = 0;
  let request;
  const options = {
    env, nowFn: () => clock,
    fetchImpl(url, init) {
      request = { url, init };
      return new Response(new ReadableStream({
        pull(controller) {
          if (i === parts.length) return controller.close();
          const [delay, part] = parts[i++];
          clock += delay;
          if (part instanceof Error) controller.error(part);
          else controller.enqueue(Buffer.from(part));
        },
      }, { highWaterMark: 0 }));
    },
  };
  return { options, request: () => request };
}

async function mockProbe(t, prefix, config = {}) {
  const { mock } = await withMock();
  t.after(() => mock.close());
  return probeStream(mockChannel(prefix, { baseUrl: mock.baseUrl }), config, { env });
}

test('chat stream sends the chosen prompt and measures bytes, first delta, total and rate separately', async () => {
  const parts = [
    [10, ': ready\n\n'], [20, event({ role: 'assistant' })], [30, event({ content: 'pi' })],
    [15, event({ content: 'ng' })], [20, event({}, 'stop')], [5, done],
  ];
  const stream = timedStream(parts);
  const result = await probeStream(channel, { prompt: 'check', stream_max_tokens: 11 }, stream.options);
  const { url, init } = stream.request();
  assert.equal(url, channel.base_url + '/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, 'Bearer ' + env.OK_KEY);
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers['x-probe'], 'check');
  assert.deepEqual(JSON.parse(init.body), {
    model: 'ok-model', messages: [{ role: 'user', content: 'check' }], max_tokens: 11, stream: true,
  });
  assert.deepEqual(result, {
    status: 200, outcome: 'ok', bytes: Buffer.byteLength(parts.map(p => p[1]).join('')),
    ttft_ms: 10, first_token_ms: 60, total_ms: 100, probed_at: 1100,
    chunks: 2, tokens_per_second: 20, malformed_chunks: 0, finish_reason: 'stop',
    clean_end: true, truncated: false, saw_done: true, error: null,
  });
});

test('split UTF-8, split CRLF, comments, metadata and multi-line data survive byte-at-a-time reads', async () => {
  const body = ': comment\nevent: delta\nid: 1\nretry: 30\n\n'
    + 'data: {"choices":\ndata: [{"delta":{"content":"雪🌳"}}]}\n\n' + done;
  const bytes = Buffer.from(body.replaceAll('\n', '\r\n'));
  const { options } = timedStream([...bytes].map(byte => [1, [byte]]));
  const result = await probeStream(channel, {}, options);
  assert.equal(result.outcome, 'ok');
  assert.equal(result.chunks, 1);
  assert.equal(result.ttft_ms, 1);
  assert.equal(result.first_token_ms, bytes.length - Buffer.byteLength('data: [DONE]\r\n\r\n'));
  assert.equal(result.bytes, bytes.length);
  assert.equal(result.saw_done, true);
});

test('role and empty fields are ignored, reasoning and tool deltas count once each', async () => {
  const stream = timedStream([
    [7, event({ role: 'assistant', content: '', tool_calls: [], extra: {} })],
    [4, event({ reasoning_content: 'thinking' })], [8, event({ tool_calls: [{ index: 0 }], content: 'x' })],
    [1, event({}, 'stop') + event({}, 'tool_calls')],
  ]);
  const result = await probeStream(channel, {}, stream.options);
  assert.equal(result.outcome, 'ok');
  assert.equal(result.first_token_ms, 11);
  assert.equal(result.chunks, 2);
  assert.equal(result.finish_reason, 'tool_calls');
  assert.equal(result.saw_done, false);
  assert.equal(result.clean_end, true);
  assert.equal(JSON.parse(stream.request().init.body).max_tokens, 8);
});

test('a terminator alone is complete and trailing data is never parsed', async () => {
  const result = await probeStream(channel, {}, timedStream([[0, done + 'data: bad\n\n'], [1, new Error()]]).options);
  assert.equal(result.outcome, 'ok');
  assert.equal(result.ttft_ms, 0);
  assert.equal(result.first_token_ms, null);
  assert.equal(result.chunks, 0);
  assert.equal(result.tokens_per_second, null);
  assert.equal(result.finish_reason, null);
});

test('real mock emits two chunks and a clean finish', async t => {
  const result = await mockProbe(t, 'ok');
  assert.equal(result.outcome, 'ok');
  assert.equal(result.chunks, 2);
  assert.equal(result.finish_reason, 'stop');
  assert.ok(result.saw_done && result.clean_end);
  assert.ok(result.bytes > 0 && result.total_ms >= result.first_token_ms);
});

test('delayed SSE includes the pre-body wait in TTFT and all three deltas in throughput', async t => {
  const result = await mockProbe(t, 'sse-slow');
  assert.equal(result.outcome, 'ok');
  assert.equal(result.chunks, 3);
  assert.ok(result.ttft_ms >= 25);
  assert.ok(result.total_ms >= 95);
  assert.ok(result.tokens_per_second > 0);
});

test('EOF without a finish marker triggers retryable truncation and a cooldown', async t => {
  const result = await mockProbe(t, 'sse-truncated');
  assert.equal(result.outcome, 'stream_truncated');
  assert.ok(isRetryableOutcome(result.outcome));
  assert.equal(result.truncated, true);
  assert.equal(result.clean_end, false);
  assert.equal(result.chunks, 1);
  const next = mergeProbe({ id: 'ok' }, result, {}, 500);
  assert.equal(next.status, 'cooldown');
  assert.equal(next.cooldown_until, 20500);
  assert.equal(next.last_stream_ok, false);
  assert.match(next.last_error, /finish marker/);
});

test('a clean terminator does not erase malformed payload failures', async t => {
  const result = await mockProbe(t, 'sse-malformed');
  assert.equal(result.outcome, 'stream_malformed');
  assert.ok(isRetryableOutcome(result.outcome));
  assert.equal(result.malformed_chunks, 1);
  assert.equal(result.chunks, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.clean_end, true);
  const next = mergeProbe({ id: 'ok' }, result);
  assert.equal(next.status, 'cooldown');
  assert.equal(next.last_malformed_chunks, 1);
  assert.doesNotMatch(result.error, /not-json/);
});

test('malformed JSON and non-object data take precedence over a missing end marker', async () => {
  const body = ['null', '[]', '"word"', '42', '{'].map(text => `data: ${text}\n\n`).join('');
  const result = await probeStream(channel, {}, timedStream([[1, body + 'data: [DONE]\n']]).options);
  assert.equal(result.malformed_chunks, 5);
  assert.equal(result.outcome, 'stream_malformed');
  assert.equal(result.truncated, true);
});

test('an oversized unfinished event aborts parsing with bounded telemetry', async () => {
  const result = await probeStream(channel, {}, timedStream([[1, 'data: ' + 'x'.repeat(65536)], [4, done]]).options);
  assert.equal(result.outcome, 'stream_malformed');
  assert.equal(result.saw_done, false);
  assert.ok(JSON.stringify(result).length < 500);
});

for (const [prefix, status, outcome] of [['sse-ratelimited', 429, 'rate_limited'], ['broken', 500, 'server_error']]) {
  test(`stream HTTP ${status} is classified without reading a provider error`, async t => {
    const result = await mockProbe(t, prefix);
    assert.equal(result.status, status);
    assert.equal(result.outcome, outcome);
    assert.equal(result.error, `HTTP ${status}`);
    assert.equal(result.bytes, 0);
    assert.equal(result.ttft_ms, null);
    assert.equal(result.truncated, false);
  });
}

test('a stalled body is cancelled by the probe deadline and preserves the HTTP status', async () => {
  let cancelled = false;
  const result = await probeStream(channel, { timeout_ms: 10 }, {
    env, fetchImpl: () => new Response(new ReadableStream({
      start(c) { c.enqueue(Buffer.from(': partial\n')); }, cancel() { cancelled = true; },
    })),
  });
  assert.equal(result.status, 200);
  assert.equal(result.truncated, true);
  assert.equal(result.outcome, 'timeout');
  assert.equal(cancelled, true);
});

test('missing key short-circuits before the fetch', async () => {
  let calls = 0;
  const result = await probeStream(channel, {}, { env: {}, fetchImpl() { calls++; } });
  assert.equal(calls, 0);
  assert.equal(result.outcome, 'auth_failed');
  assert.equal(result.status, null);
  assert.equal(result.first_token_ms, null);
});

test('neither reflected finish data, error bodies nor transport exceptions can leak the key', async () => {
  const key = env.OK_KEY;
  const reflected = await probeStream(channel, {}, timedStream([[1, event({ content: key }, key)]]).options);
  const dropped = await probeStream(channel, {}, timedStream([[1, event({ content: key })], [1, new Error(key)]]).options);
  const denied = await probeStream(channel, {}, { env, fetchImpl: () => new Response(key, { status: 401 }) });
  assert.equal(reflected.clean_end, true);
  assert.equal(dropped.truncated, true);
  assert.equal(dropped.outcome, 'network_error');
  assert.equal(denied.outcome, 'auth_failed');
  assert.doesNotMatch(JSON.stringify([reflected, dropped, denied]), /key-test-/);
});

test('probeChannel delegates chat only and keeps catalog fallback intact', async () => {
  const stream = timedStream([[6, event({ content: 'ok' })], [4, done]]);
  const result = await probeChannel(channel, { stream: true }, stream.options);
  assert.equal(result.latency_ms, result.total_ms);
  assert.equal(result.ttft_ms, 6);
  for (const [ch, method] of [[channel, 'models'], [{ ...channel, models: [] }, 'chat']]) {
    const check = timedStream([]);
    const models = await probeChannel(ch, { stream: true, method }, check.options);
    assert.equal(check.request().url, channel.base_url + '/models');
    assert.equal(check.request().init.method, 'GET');
    assert.equal(models.ttft_ms, undefined);
  }
});

test('stream metrics survive live traffic and disk, invalid telemetry normalizes on sync and save', t => {
  const { statePath } = cliWorkspace(t);
  const state = mergeProbe({ id: 'ok' }, {
    outcome: 'ok', ttft_ms: 21, tokens_per_second: 1.23, clean_end: true, malformed_chunks: 0,
  });
  const live = mergeProbe(state, { outcome: 'ok', latency_ms: 1 });
  const bad = { ttft_ms: -1, chunks_per_second: Infinity, last_stream_ok: 1, last_malformed_chunks: 1.5 };
  saveState(statePath, { ok: live, bad });
  const { channels } = loadLedger(statePath);
  assert.equal(channels.ok.ttft_ms, 21);
  assert.equal(channels.ok.chunks_per_second, 1.23);
  assert.equal(channels.ok.last_stream_ok, true);
  for (const st of [channels.bad, syncStates([channel], { ok: bad }, env).ok]) {
    assert.deepEqual([st.ttft_ms, st.chunks_per_second, st.last_stream_ok, st.last_malformed_chunks], [null, null, null, 0]);
  }
});

test('stream and history configuration enforce defaults, bounds and strict types', () => {
  const config = probe => normalizeConfig({ channels: [channel], probe }).probe;
  const defaults = config({});
  assert.deepEqual([defaults.stream, defaults.stream_max_tokens, defaults.history_cycles], [false, 8, 24]);
  for (const probe of [{ stream: 'true' }, { stream: null }, { stream_max_tokens: 0 }, { stream_max_tokens: 4097 },
    { stream_max_tokens: 1.1 }, { history_cycles: 501 }, { history_cycles: 0 }, { history_cycles: 1.2 }]) {
    assert.throws(() => config(probe), /probe\./);
  }
  assert.equal(config({ stream: true, stream_max_tokens: 4096, history_cycles: 500 }).stream, true);
});

test('CLI probe --stream --json reports streaming metrics and appends one bounded cycle per manual run', async t => {
  const { mock } = await withMock();
  t.after(() => mock.close());
  const ws = cliWorkspace(t, {
    channels: [mockChannel('ok', { baseUrl: mock.baseUrl })], probe: { history_cycles: 1 },
  });
  const first = await ws.run(['probe', '--stream', '--json']);
  assert.equal(first.code, 0);
  const report = JSON.parse(first.stdout);
  assert.equal(report.channels[0].ttft_ms, 0);
  assert.equal(report.channels[0].last_stream_ok, true);
  assert.equal(report.channels[0].stream.chunks, 2);
  assert.equal(report.channels[0].stream.first_token_ms, 0);
  assert.equal(report.channels[0].stream.saw_done, true);
  assert.equal(report.channels[0].stream.finish_reason, 'stop');
  assert.equal(report.heatmap.channels[0].ttft.samples, 1);
  const second = await ws.run(['probe']);
  assert.match(second.stdout, /^CHANNEL\s+STATUS\s+LATENCY\s+HTTP\s+LAST ERROR\n/);
  const { history } = loadLedger(ws.statePath);
  assert.equal(history.length, 1);
  assert.equal(history[0].entries.ok.ttft_ms, null);
  assert.doesNotMatch(first.stdout + second.stdout + readFileSync(ws.statePath, 'utf8'), /key-test-/);
});

test('the deadline covers the HTTP handshake and discards any transport exception detail', async () => {
  const result = await probeStream(channel, { timeout_ms: 5 }, {
    env, fetchImpl(_, { signal }) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(env.OK_KEY))));
    },
  });
  assert.equal(result.outcome, 'timeout');
  assert.equal(result.ttft_ms, null);
  assert.equal(result.status, null);
  assert.doesNotMatch(JSON.stringify(result), /key-test-/);
});

test('stream probes accept incremental byte iterators from injectable transports', async () => {
  async function* chunks() {
    yield Buffer.from(event({ content: 'x' }));
    yield Buffer.from(done);
  }
  const result = await probeStream(channel, {}, { env, fetchImpl: () => ({ status: 200, body: chunks() }) });
  assert.equal(result.chunks, 1);
  assert.equal(result.saw_done, true);
});

test('a rejected HTTP response cancels an open body without pulling a single byte', async () => {
  let reads = 0;
  let cancels = 0;
  const body = new ReadableStream({
    pull() { reads++; }, cancel() { cancels++; },
  }, { highWaterMark: 0 });
  const result = await probeStream(channel, {}, { env, fetchImpl: () => new Response(body, { status: 429 }) });
  assert.equal(result.outcome, 'rate_limited');
  assert.equal(reads, 0);
  assert.equal(cancels, 1);
});

test('configured SSE failures retain HTTP 200 in history but fail the CLI and success rate', async t => {
  const { mock } = await withMock();
  t.after(() => mock.close());
  const ws = cliWorkspace(t, {
    channels: ['sse-malformed', 'sse-truncated'].map(id => mockChannel(id, { baseUrl: mock.baseUrl })),
    probe: { stream: true },
  });
  const probe = await ws.run(['probe', '--json']);
  assert.equal(probe.code, 1);
  const report = JSON.parse(probe.stdout);
  const [malformed, truncated] = report.channels;
  assert.equal(malformed.last_malformed_chunks, 1);
  assert.equal(malformed.stream.outcome, 'stream_malformed');
  assert.equal(truncated.stream.truncated, true);
  assert.equal(report.heatmap.channels[0].success_rate, 0);
  const { channels, history } = loadLedger(ws.statePath);
  assert.equal(channels['sse-malformed'].last_stream_ok, true);
  assert.equal(channels['sse-truncated'].last_stream_ok, false);
  assert.equal(history[0].entries['sse-truncated'].http, 200);
  assert.equal(history[0].entries['sse-truncated'].outcome, 'stream_truncated');
  assert.doesNotMatch(probe.stdout + readFileSync(ws.statePath, 'utf8'), /not-json|key-test-/);
});
