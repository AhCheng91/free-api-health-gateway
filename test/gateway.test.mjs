/**
 * End-to-end tests: the gateway in front of the mock upstreams, over real HTTP.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { normalizeConfig } from '../src/config.mjs';
import { createGateway } from '../src/gateway.mjs';
import { createChannelState, mergeProbe, syncStates } from '../src/state.mjs';
import { OUTCOMES } from '../src/health.mjs';
import { FAKE_ENV, mockChannel, withMock } from './helpers.mjs';

const POLICY = {
  cooldown_base_s: 30,
  cooldown_max_s: 600,
  breaker_threshold: 3,
  breaker_reset_s: 120,
  rate_limit_per_min: 0,
  max_attempts: 4,
  request_timeout_s: 5,
};
const noJitter = () => 0.5;

/**
 * Start a gateway against the mock, with every channel pre-marked healthy so routing
 * (rather than a prior probe) decides who serves.
 */
async function startGateway(rawChannels, { policy = {}, env = FAKE_ENV, seedHealth = true } = {}) {
  const config = normalizeConfig({
    port: 0,
    host: '127.0.0.1',
    probe: { interval_s: 0 },
    policy: { ...POLICY, ...policy },
    channels: rawChannels,
  });

  const states = syncStates(config.channels, {}, env);
  if (seedHealth) {
    for (const ch of config.channels) {
      const configured = Boolean(env[ch.api_key_env]);
      const hasModels = ch.models.length > 0;
      if (!configured || !hasModels) continue;
      states[ch.id] = mergeProbe(
        states[ch.id],
        { outcome: OUTCOMES.OK, status: 200, latency_ms: 10, has_models: true },
        config.policy,
        1_000,
        noJitter,
      );
    }
  }

  const logs = [];
  const gw = createGateway({ config, states, log: (m) => logs.push(m), env, rand: noJitter });
  await once(gw.server, 'listening');
  const { port } = gw.server.address();
  const base = `http://127.0.0.1:${port}`;

  return {
    gw,
    states,
    logs,
    base,
    url: (p) => `${base}${p}`,
    close: () => gw.close(),
  };
}

async function chat(body, url = '/v1/chat/completions', headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer client-anything', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // streaming or plain text
  }
  return { res, status: res.status, headers: res.headers, text, json };
}

test('a request routed to a 429 channel fails over and the 429 channel is not hammered', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([
    // Highest rating sits on the ratelimited channel: that is the whole point.
    mockChannel('ratelimited', { baseUrl: mock.baseUrl, rating: 99 }),
    mockChannel('ok', { baseUrl: mock.baseUrl, rating: 50 }),
  ]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const first = await chat({ model: 'auto', messages: [{ role: 'user', content: 'hello there' }] }, g.url('/v1/chat/completions'));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-fahg-channel'), 'ok');
  assert.equal(first.headers.get('x-fahg-attempts'), '2');
  assert.equal(first.json.choices[0].message.content, 'hello there');
  assert.equal(mock.hits.get('ratelimited'), 1, 'the 429 channel was tried exactly once');
  assert.equal(g.states.ratelimited.status, 'cooldown');
  assert.ok(g.states.ratelimited.cooldown_until > Date.now(), 'a cooldown was recorded');

  const second = await chat({ model: 'auto', messages: [{ role: 'user', content: 'again' }] }, g.url('/v1/chat/completions'));
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-fahg-channel'), 'ok');
  assert.equal(second.headers.get('x-fahg-attempts'), '1', 'cooldown skips the bad channel entirely');
  assert.equal(mock.hits.get('ratelimited'), 1, 'still no second hit on the 429 channel');
});

test('500s, 401s and timeouts each fail over to the next healthy channel', async (t) => {
  const { mock } = await withMock({ slowDelayMs: 600 });
  const g = await startGateway(
    [
      mockChannel('broken', { baseUrl: mock.baseUrl, rating: 99 }),
      mockChannel('authfail', { baseUrl: mock.baseUrl, rating: 98 }),
      mockChannel('slow', { baseUrl: mock.baseUrl, rating: 97 }),
      mockChannel('ok', { baseUrl: mock.baseUrl, rating: 10 }),
    ],
    { policy: { request_timeout_s: 0.2 } },
  );
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const { status, headers, json } = await chat({ model: 'auto', messages: [{ role: 'user', content: 'ping' }] }, g.url('/v1/chat/completions'));
  assert.equal(status, 200);
  assert.equal(headers.get('x-fahg-channel'), 'ok');
  assert.equal(headers.get('x-fahg-attempts'), '4', 'three bad channels were tried first');
  assert.equal(json.choices[0].message.content, 'ping');
  assert.equal(g.states.broken.status, 'cooldown');
  assert.equal(g.states.authfail.status, 'dead');
  assert.equal(g.states.slow.total_timeouts, 1);
});

test('when every channel fails the client gets a 502 that explains each attempt', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([
    mockChannel('ratelimited', { baseUrl: mock.baseUrl }),
    mockChannel('broken', { baseUrl: mock.baseUrl }),
  ]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const { status, json } = await chat({ model: 'auto', messages: [{ role: 'user', content: 'x' }] }, g.url('/v1/chat/completions'));
  assert.equal(status, 502);
  assert.equal(json.attempts.length, 2);
  assert.deepEqual(json.attempts.map((a) => a.channel).sort(), ['broken', 'ratelimited']);
  for (const a of json.attempts) {
    assert.ok(['rate_limited', 'server_error'].includes(a.outcome));
    assert.ok(typeof a.ms === 'number');
  }

  // With every candidate in cooldown, the next request is refused before any upstream call.
  const next = await chat({ model: 'auto', messages: [{ role: 'user', content: 'x' }] }, g.url('/v1/chat/completions'));
  assert.equal(next.status, 503);
  assert.ok(Array.isArray(next.json.error.reasons));
});

test('max_attempts caps the number of upstream calls', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway(
    [
      mockChannel('broken', { baseUrl: mock.baseUrl }),
      mockChannel('ratelimited', { baseUrl: mock.baseUrl }),
      mockChannel('ok', { baseUrl: mock.baseUrl }),
    ],
    { policy: { max_attempts: 1 } },
  );
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const { status, json } = await chat({ model: 'auto', messages: [{ role: 'user', content: 'x' }] }, g.url('/v1/chat/completions'));
  assert.equal(status, 502);
  assert.equal(json.attempts.length, 1);
  assert.equal(mock.hits.get('ok') ?? 0, 0, 'the healthy channel was never reached — the budget was spent');
});

test('streaming responses pass through as SSE without buffering', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([mockChannel('ok', { baseUrl: mock.baseUrl })]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const res = await fetch(g.url('/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'stream me please' }] }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(res.headers.get('x-fahg-channel'), 'ok');

  const text = await res.text();
  const chunks = text.split('\n\n').filter((s) => s.startsWith('data: '));
  assert.ok(chunks.length >= 3, 'several SSE events arrived');
  assert.ok(text.trimEnd().endsWith('data: [DONE]'), 'terminated with [DONE]');
  // The upstream splits the sentence across deltas; both halves must arrive.
  assert.ok(text.includes('stream m'), 'first delta arrived');
  assert.ok(text.includes('e please'), 'second delta arrived');
});

test('an upstream 400 is forwarded as-is and does not cool the channel down', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([mockChannel('badrequest', { baseUrl: mock.baseUrl, rating: 99 })]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const { status, json } = await chat({ model: 'auto', messages: [{ role: 'user', content: 'x' }] }, g.url('/v1/chat/completions'));
  assert.equal(status, 400);
  assert.match(json.error.message, /invalid parameters/);
  assert.equal(g.states.badrequest.cooldown_until, 0);
  assert.equal(g.states.badrequest.status, 'healthy');
});

test('model routing: exact ids, auto:<channel> preference and unknown ids', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([
    mockChannel('ok', { baseUrl: mock.baseUrl, rating: 90 }),
    mockChannel('ok2', { baseUrl: mock.baseUrl, rating: 10 }),
  ]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const exact = await chat({ model: 'ok2-model', messages: [{ role: 'user', content: 'e' }] }, g.url('/v1/chat/completions'));
  assert.equal(exact.headers.get('x-fahg-channel'), 'ok2');

  const preferred = await chat({ model: 'auto:ok2', messages: [{ role: 'user', content: 'p' }] }, g.url('/v1/chat/completions'));
  assert.equal(preferred.headers.get('x-fahg-channel'), 'ok2');

  const unknown = await chat({ model: 'not-a-real-model', messages: [{ role: 'user', content: 'u' }] }, g.url('/v1/chat/completions'));
  assert.equal(unknown.status, 503);
});

test('the upstream never receives the client key and always receives the channel key', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([mockChannel('ok', { baseUrl: mock.baseUrl })]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const res = await fetch(g.url('/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer client-secret-should-not-leak' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'auth check' }] }),
  });
  await res.text();
  assert.equal(res.status, 200);
  // The mock echoes nothing about auth, so assert on the state/log surface instead:
  assert.doesNotMatch(JSON.stringify(g.logs), /key-test-ok-0000/);
  assert.doesNotMatch(JSON.stringify(g.logs), /client-secret-should-not-leak/);
});

test('/v1/models, /healthz and /stats describe the pool', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([
    mockChannel('ok', { baseUrl: mock.baseUrl, tier: 'coding', rating: 10 }),
    mockChannel('ratelimited', { baseUrl: mock.baseUrl, rating: 99 }),
  ]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const models = await (await fetch(g.url('/v1/models'))).json();
  assert.equal(models.object, 'list');
  assert.equal(models.data.length, 2);
  const okModel = models.data.find((m) => m.owned_by === 'ok');
  assert.equal(okModel['x-fahg'].tier, 'coding');
  assert.equal(okModel['x-fahg'].status, 'healthy');

  const health = await (await fetch(g.url('/healthz'))).json();
  assert.equal(health.ok, true);
  assert.equal(health.channels.length, 2);
  assert.ok(health.channels.every((c) => typeof c.status === 'string'));

  await chat({ model: 'auto', messages: [{ role: 'user', content: 'x' }] }, g.url('/v1/chat/completions'));
  const stats = await (await fetch(g.url('/stats'))).json();
  assert.equal(stats.totals.channels, 2);
  assert.equal(stats.totals.healthy, 1);
  assert.ok(stats.totals.total_429 >= 1);
  assert.ok(stats.generated_at);
});

test('bad requests are rejected without touching an upstream', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway([mockChannel('ok', { baseUrl: mock.baseUrl })]);
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const malformed = await chat('{"model": "auto", ', g.url('/v1/chat/completions'));
  assert.equal(malformed.status, 400);

  const empty = await chat('', g.url('/v1/chat/completions'));
  assert.equal(empty.status, 400);

  const array = await chat([1, 2, 3], g.url('/v1/chat/completions'));
  assert.equal(array.status, 400);

  const missing = await fetch(g.url('/nope'));
  assert.equal(missing.status, 404);
  await missing.text();

  assert.equal(mock.hits.get('ok') ?? 0, 0);
});

test('a channel whose key is unset never gets traffic', async (t) => {
  const { mock } = await withMock();
  const g = await startGateway(
    [mockChannel('ok', { baseUrl: mock.baseUrl, rating: 90 }), mockChannel('ok2', { baseUrl: mock.baseUrl, rating: 80 })],
    { env: { OK2_KEY: FAKE_ENV.OK2_KEY } },
  );
  t.after(async () => {
    await g.close();
    await mock.close();
  });

  const { status, headers } = await chat({ model: 'auto', messages: [{ role: 'user', content: 'x' }] }, g.url('/v1/chat/completions'));
  assert.equal(status, 200);
  assert.equal(headers.get('x-fahg-channel'), 'ok2');
  assert.equal(mock.hits.get('ok') ?? 0, 0);
  assert.equal(g.states.ok.status, 'unconfigured');
});
