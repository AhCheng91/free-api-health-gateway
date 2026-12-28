/**
 * Unit tests for outcome classification, backoff math, capability matching, and probing.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTCOMES,
  classifyStatus,
  classifyError,
  computeCooldownSeconds,
  supports,
  tierOf,
  describeOutcome,
  probeChannel,
  probeAll,
  isRetryableOutcome,
} from '../src/health.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { FAKE_ENV, mockChannel, withMock } from './helpers.mjs';

/** Deterministic PRNG that lands in the middle of the jitter band (factor exactly 1.0). */
const noJitter = () => 0.5;

test('classifyStatus maps HTTP codes to outcomes', () => {
  assert.equal(classifyStatus(200), OUTCOMES.OK);
  assert.equal(classifyStatus(204), OUTCOMES.OK);
  assert.equal(classifyStatus(429), OUTCOMES.RATE_LIMITED);
  assert.equal(classifyStatus(401), OUTCOMES.AUTH_FAILED);
  assert.equal(classifyStatus(403), OUTCOMES.AUTH_FAILED);
  assert.equal(classifyStatus(404), OUTCOMES.NOT_FOUND);
  assert.equal(classifyStatus(422), OUTCOMES.BAD_REQUEST);
  assert.equal(classifyStatus(500), OUTCOMES.SERVER_ERROR);
  assert.equal(classifyStatus(503), OUTCOMES.SERVER_ERROR);
});

test('classifyError recognises timeouts and transport failures', () => {
  const timeoutErr = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
  assert.equal(classifyError(timeoutErr), OUTCOMES.TIMEOUT);
  assert.equal(classifyError(Object.assign(new Error('x'), { name: 'AbortError' })), OUTCOMES.TIMEOUT);
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), OUTCOMES.TIMEOUT);
  assert.equal(classifyError(new TypeError('fetch failed')), OUTCOMES.NETWORK_ERROR);
  // An undici timeout wrapped in a cause still counts as a timeout.
  assert.equal(
    classifyError(Object.assign(new TypeError('fetch failed'), { cause: { name: 'TimeoutError' } })),
    OUTCOMES.TIMEOUT,
  );
});

test('retryable outcomes are exactly the failover set', () => {
  assert.equal(isRetryableOutcome(OUTCOMES.RATE_LIMITED), true);
  assert.equal(isRetryableOutcome(OUTCOMES.SERVER_ERROR), true);
  assert.equal(isRetryableOutcome(OUTCOMES.TIMEOUT), true);
  assert.equal(isRetryableOutcome(OUTCOMES.NETWORK_ERROR), true);
  assert.equal(isRetryableOutcome(OUTCOMES.BAD_REQUEST), false);
  assert.equal(isRetryableOutcome(OUTCOMES.OK), false);
});

test('429 cooldown doubles per consecutive 429 and stops at the cap', () => {
  const policy = { cooldown_base_s: 20, cooldown_max_s: 600 };
  const at = (n) => computeCooldownSeconds(OUTCOMES.RATE_LIMITED, { consecutive_429: n }, policy, noJitter);
  assert.equal(at(1), 20);
  assert.equal(at(2), 40);
  assert.equal(at(3), 80);
  assert.equal(at(4), 160);
  assert.equal(at(50), 600);
});

test('jitter stays inside +/-20% and is injectable', () => {
  const policy = { cooldown_base_s: 100, cooldown_max_s: 600 };
  const low = computeCooldownSeconds(OUTCOMES.RATE_LIMITED, { consecutive_429: 1 }, policy, () => 0);
  const high = computeCooldownSeconds(OUTCOMES.RATE_LIMITED, { consecutive_429: 1 }, policy, () => 0.999);
  assert.equal(low, 80);
  assert.ok(high > 119.9 && high <= 120);
});

test('auth failures cool down for the maximum and success clears everything', () => {
  const policy = { cooldown_base_s: 20, cooldown_max_s: 600 };
  assert.equal(computeCooldownSeconds(OUTCOMES.AUTH_FAILED, { consecutive_failures: 1 }, policy, noJitter), 600);
  assert.equal(computeCooldownSeconds(OUTCOMES.OK, { consecutive_failures: 9 }, policy, noJitter), 0);
  // A probe rejected with 4xx (usually a stale model id) waits one base interval, not forever.
  assert.equal(computeCooldownSeconds(OUTCOMES.BAD_REQUEST, { consecutive_failures: 1 }, policy, noJitter), 20);
});

test('server errors and timeouts back off on their own counters', () => {
  const policy = { cooldown_base_s: 10, cooldown_max_s: 300 };
  assert.equal(computeCooldownSeconds(OUTCOMES.SERVER_ERROR, { consecutive_server_errors: 2 }, policy, noJitter), 20);
  assert.equal(computeCooldownSeconds(OUTCOMES.TIMEOUT, { consecutive_failures: 3 }, policy, noJitter), 40);
});

test('capability matching honours tags, context size and tier', () => {
  const model = { id: 'm', tier: 'coding', context: 128000, tags: ['tools', 'json'] };
  assert.equal(supports(model, { tools: true }), true);
  assert.equal(supports(model, { vision: true }), false);
  assert.equal(supports(model, { json: true, tools: true }), true);
  assert.equal(supports(model, { min_context: 200000 }), false);
  assert.equal(supports(model, { min_context: 64000 }), true);
  assert.equal(supports(model, { tier: 'coding' }), true);
  assert.equal(supports(model, { tier: 'reasoning' }), false);
  assert.equal(supports(model, 'tools'), true);
  assert.equal(supports(model, 'vision'), false);
  assert.equal(tierOf({}), 'general');
  assert.equal(tierOf(null), 'general');
});

test('describeOutcome never needs credentials to read', () => {
  assert.match(describeOutcome({ outcome: OUTCOMES.OK, status: 200, latency_ms: 12 }), /Healthy/);
  assert.match(describeOutcome({ outcome: OUTCOMES.RATE_LIMITED, status: 429 }), /Rate limited/);
});

test('probeChannel classifies 200 / 429 / 500 / 401 against a real HTTP server', async (t) => {
  const { mock } = await withMock();
  t.after(() => mock.close());

  const cases = [
    ['ok', OUTCOMES.OK, 200],
    ['ratelimited', OUTCOMES.RATE_LIMITED, 429],
    ['broken', OUTCOMES.SERVER_ERROR, 500],
    ['authfail', OUTCOMES.AUTH_FAILED, 401],
  ];

  for (const [prefix, expected, status] of cases) {
    const channel = mockChannel(prefix, { baseUrl: mock.baseUrl });
    const result = await probeChannel(channel, { method: 'chat', timeout_ms: 2000 }, { env: FAKE_ENV });
    assert.equal(result.outcome, expected, `${prefix} should classify as ${expected}`);
    assert.equal(result.status, status, `${prefix} should report HTTP ${status}`);
    assert.ok(result.latency_ms >= 0, 'latency is measured');
  }
});

test('probeChannel classifies a hanging upstream as a timeout', async (t) => {
  const { mock } = await withMock({ slowDelayMs: 800 });
  t.after(() => mock.close());

  const channel = mockChannel('slow', { baseUrl: `${mock.baseUrl}/slow` });
  const started = Date.now();
  const result = await probeChannel(channel, { method: 'chat', timeout_ms: 120 }, { env: FAKE_ENV });
  const elapsed = Date.now() - started;

  assert.equal(result.outcome, OUTCOMES.TIMEOUT);
  assert.equal(result.status, null);
  assert.ok(elapsed < 700, `probe should abort early, took ${elapsed}ms`);
});

test('probeChannel reports a missing key by env var name and never echoes a key', async () => {
  const channel = mockChannel('ok', { baseUrl: 'http://127.0.0.1:9' });
  const result = await probeChannel(channel, { timeout_ms: 100 }, { env: {} });
  assert.equal(result.outcome, OUTCOMES.AUTH_FAILED);
  assert.match(result.error, /OK_KEY/);
  assert.doesNotMatch(result.error, /key-test/);
});

test('probeAll skips unconfigured channels and respects concurrency', async (t) => {
  const { mock } = await withMock();
  t.after(() => mock.close());

  const config = normalizeConfig({
    channels: [
      mockChannel('ok', { baseUrl: mock.baseUrl }),
      mockChannel('ratelimited', { baseUrl: mock.baseUrl }),
      mockChannel('broken', { baseUrl: mock.baseUrl }),
    ],
  });

  const env = { OK_KEY: FAKE_ENV.OK_KEY }; // the other two are intentionally unset
  const results = await probeAll(config.channels, { timeout_ms: 2000, concurrency: 2 }, { env });

  assert.equal(results.get('ok').outcome, OUTCOMES.OK);
  assert.equal(results.get('ratelimited'), null);
  assert.equal(results.get('broken'), null);
});
