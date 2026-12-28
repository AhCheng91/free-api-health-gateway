/**
 * Tests for channel state transitions, breaker behaviour, and atomic persistence.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createChannelState,
  mergeProbe,
  effectiveBreakerState,
  loadState,
  saveState,
  syncStates,
} from '../src/state.mjs';
import { OUTCOMES } from '../src/health.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { mockChannel } from './helpers.mjs';

const POLICY = { cooldown_base_s: 20, cooldown_max_s: 600, breaker_threshold: 3, breaker_reset_s: 120 };
const noJitter = () => 0.5;

test('a healthy probe resets counters, cooldown and breaker', () => {
  let state = createChannelState('ok');
  const failed = mergeProbe(state, { outcome: OUTCOMES.RATE_LIMITED, status: 429 }, POLICY, 1_000, noJitter);
  assert.equal(failed.status, 'cooldown');
  assert.ok(failed.cooldown_until > 1_000);
  assert.equal(failed.consecutive_429, 1);
  assert.equal(failed.total_429, 1);

  const healthy = mergeProbe(failed, { outcome: OUTCOMES.OK, status: 200, latency_ms: 42 }, POLICY, 2_000, noJitter);
  assert.equal(healthy.status, 'healthy');
  assert.equal(healthy.cooldown_until, 0);
  assert.equal(healthy.consecutive_429, 0);
  assert.equal(healthy.consecutive_failures, 0);
  assert.equal(healthy.latency_ms, 42);
  assert.equal(healthy.breaker.state, 'closed');
  assert.equal(healthy.total_ok, 1);
  assert.equal(healthy.total_429, 1, 'lifetime counters survive a success');
});

test('repeated 429s escalate the cooldown and trip the breaker', () => {
  let state = createChannelState('rl');
  const t0 = 10_000;
  state = mergeProbe(state, { outcome: OUTCOMES.RATE_LIMITED }, POLICY, t0, noJitter);
  assert.equal(state.cooldown_until - t0, 20_000);

  const t1 = state.cooldown_until;
  state = mergeProbe(state, { outcome: OUTCOMES.RATE_LIMITED }, POLICY, t1, noJitter);
  assert.equal(state.cooldown_until - t1, 40_000);

  const t2 = state.cooldown_until;
  state = mergeProbe(state, { outcome: OUTCOMES.RATE_LIMITED }, POLICY, t2, noJitter);
  assert.equal(state.cooldown_until - t2, 80_000, 'third 429 doubles again');
  assert.equal(state.breaker.state, 'open', 'breaker opens at threshold');
  assert.equal(state.status, 'dead');
});

test('an auth failure is dead-and-max-cooldown but still recoverable by a half-open probe', () => {
  const now = 5_000;
  let state = mergeProbe(createChannelState('auth'), { outcome: OUTCOMES.AUTH_FAILED, status: 401 }, POLICY, now, noJitter);
  assert.equal(state.status, 'dead');
  assert.equal(state.cooldown_until - now, 600_000);
  assert.equal(effectiveBreakerState(state, POLICY, now), 'closed');

  const later = now + 601_000;
  const recovered = mergeProbe(state, { outcome: OUTCOMES.OK, status: 200, latency_ms: 30 }, POLICY, later, noJitter);
  assert.equal(recovered.status, 'healthy');
});

test('breaker opens, then reports half_open once the reset window passes', () => {
  let state = createChannelState('b');
  let now = 1_000;
  for (let i = 0; i < 3; i++) {
    state = mergeProbe(state, { outcome: OUTCOMES.SERVER_ERROR, status: 500 }, POLICY, now, noJitter);
    now = state.cooldown_until;
  }
  assert.equal(state.breaker.state, 'open');
  assert.equal(effectiveBreakerState(state, POLICY, now), 'open');
  assert.equal(effectiveBreakerState(state, POLICY, state.breaker.opened_at + 120_001), 'half_open');
});

test('a failed half-open trial re-opens the breaker immediately', () => {
  let state = createChannelState('b');
  state = { ...state, breaker: { state: 'open', opened_at: 0, failures: 3 }, status: 'dead', cooldown_until: 0 };
  const now = 200_000; // well past breaker_reset_s
  const next = mergeProbe(state, { outcome: OUTCOMES.SERVER_ERROR, status: 502 }, POLICY, now, noJitter);
  assert.equal(next.breaker.state, 'open');
  assert.equal(next.breaker.opened_at, now);
});

test('a proxied 400 does not poison the channel, a probe 400 does', () => {
  const base = mergeProbe(createChannelState('x'), { outcome: OUTCOMES.OK, status: 200, latency_ms: 10 }, POLICY, 0, noJitter);
  const proxied = mergeProbe(base, { outcome: OUTCOMES.BAD_REQUEST, status: 400, error: 'bad params' }, POLICY, 1_000, noJitter);
  assert.equal(proxied.status, 'healthy');
  assert.equal(proxied.cooldown_until, 0);
  assert.equal(proxied.consecutive_failures, 0);
  assert.equal(proxied.last_http_status, 400);

  const probed = mergeProbe(base, { outcome: OUTCOMES.BAD_REQUEST, status: 400, is_probe: true }, POLICY, 1_000, noJitter);
  assert.equal(probed.consecutive_failures, 1);
  assert.ok(probed.cooldown_until >= 1_000);
});

test('state round-trips through disk and never contains key material', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fahg-'));
  const file = join(dir, 'state.json');
  try {
    const states = {
      ok: mergeProbe(createChannelState('ok'), { outcome: OUTCOMES.OK, status: 200, latency_ms: 12 }, POLICY, 1_000, noJitter),
      rl: mergeProbe(createChannelState('rl'), { outcome: OUTCOMES.RATE_LIMITED, status: 429 }, POLICY, 1_000, noJitter),
    };
    // Inject a secret-looking field: saveState must only persist known telemetry fields.
    states.ok.api_key = 'key-test-leak-canary';
    saveState(file, states);

    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /key-test-leak-canary/, 'arbitrary fields are not serialised');
    assert.doesNotMatch(text, /key-test-/, 'the test key placeholder is not written');

    const loaded = loadState(file);
    assert.equal(loaded.ok.status, 'healthy');
    assert.equal(loaded.ok.latency_ms, 12);
    assert.equal(loaded.rl.consecutive_429, 1);
    assert.ok(loaded.rl.cooldown_until > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt state file is ignored with a warning instead of throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fahg-'));
  const file = join(dir, 'state.json');
  try {
    writeFileSync(file, '{ not json');
    const warnings = [];
    const loaded = loadState(file, (m) => warnings.push(m));
    assert.deepEqual(loaded, {});
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /corrupt/i);

    const missing = loadState(join(dir, 'nope.json'));
    assert.deepEqual(missing, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('syncStates marks unconfigured and model-less channels and keeps counters', () => {
  const config = normalizeConfig({
    channels: [
      mockChannel('ok', { baseUrl: 'http://127.0.0.1:1/ok' }),
      mockChannel('ratelimited', { baseUrl: 'http://127.0.0.1:1/ratelimited' }),
    ],
  });
  const existing = {
    ok: { ...createChannelState('ok'), total_ok: 7, status: 'healthy' },
    gone: createChannelState('gone'),
  };

  const states = syncStates(config.channels, existing, { OK_KEY: 'key-test-ok-0000' });
  assert.equal(states.ok.total_ok, 7, 'counters carry over');
  assert.equal(states.ratelimited.status, 'unconfigured');
  assert.equal(states.gone, undefined, 'channels removed from config are dropped');
});
