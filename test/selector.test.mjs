/**
 * Tests for candidate ordering, scoring, capability filtering and the token bucket.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelState, mergeProbe } from '../src/state.mjs';
import { OUTCOMES } from '../src/health.mjs';
import { normalizeConfig } from '../src/config.mjs';
import {
  parseModelSpec,
  extractCapabilityNeed,
  scoreCandidate,
  checkChannelEligibility,
  selectCandidates,
  orderCandidates,
  TokenBucket,
} from '../src/selector.mjs';
import { mockChannel } from './helpers.mjs';

const POLICY = { cooldown_base_s: 20, cooldown_max_s: 600, breaker_threshold: 3, breaker_reset_s: 120 };
const noJitter = () => 0.5;

/** Build channels + matching healthy states. */
function scenario(channels, patches = {}) {
  const config = normalizeConfig({ channels });
  const states = {};
  for (const ch of config.channels) {
    states[ch.id] = mergeProbe(
      createChannelState(ch.id),
      { outcome: OUTCOMES.OK, status: 200, latency_ms: 20, ...(patches[ch.id] ?? {}) },
      POLICY,
      1_000,
      noJitter,
    );
  }
  return { config, states };
}

test('parseModelSpec separates auto, auto:<channel> and exact models', () => {
  assert.deepEqual(parseModelSpec(undefined), { mode: 'auto', preferredChannel: null, modelId: null });
  assert.deepEqual(parseModelSpec('auto'), { mode: 'auto', preferredChannel: null, modelId: null });
  assert.equal(parseModelSpec('auto:groq').mode, 'auto_channel');
  assert.equal(parseModelSpec('auto:groq').preferredChannel, 'groq');
  assert.deepEqual(parseModelSpec('llama-x'), { mode: 'exact', preferredChannel: null, modelId: 'llama-x' });
});

test('capability needs are read from an OpenAI-shaped body', () => {
  assert.deepEqual(extractCapabilityNeed({ messages: [{ role: 'user', content: 'hi' }] }), {
    tools: false, json: false, vision: false, min_context: undefined, tier: undefined,
  });
  const withTools = extractCapabilityNeed({ tools: [{ type: 'function', function: { name: 'f' } }] });
  assert.equal(withTools.tools, true);
  assert.equal(extractCapabilityNeed({ response_format: { type: 'json_object' } }).json, true);
  assert.equal(
    extractCapabilityNeed({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }).vision,
    true,
  );
});

test('higher-rated channels come first, latency and recent 429s demote', () => {
  const { config, states } = scenario([
    mockChannel('ok', { baseUrl: 'http://x/ok', rating: 80 }),
    mockChannel('ok2', { baseUrl: 'http://x/ok2', rating: 60 }),
  ], { ok2: { latency_ms: 0 } });

  const order = orderCandidates(config.channels, states, { model: 'auto' }, 2_000, { policy: POLICY });
  assert.deepEqual(order.map((c) => c.channel.id), ['ok', 'ok2']);

  // Same ratings: the slow channel loses.
  states.ok2.total_429 = 0;
  states.ok.latency_ms = 3000;
  states.ok2.latency_ms = 10;
  config.channels[0].models[0].rating = 50;
  config.channels[1].models[0].rating = 50;
  const fastFirst = orderCandidates(config.channels, states, { model: 'auto' }, 2_000, { policy: POLICY });
  assert.deepEqual(fastFirst.map((c) => c.channel.id), ['ok2', 'ok']);
});

test('channels in cooldown, unconfigured or model-less are excluded with a reason', () => {
  const { config, states } = scenario(
    [
      mockChannel('ok', { baseUrl: 'http://x/ok' }),
      mockChannel('ratelimited', { baseUrl: 'http://x/rl' }),
      mockChannel('broken', { baseUrl: 'http://x/broken' }),
    ],
    {},
  );
  states.ratelimited = mergeProbe(states.ratelimited, { outcome: OUTCOMES.RATE_LIMITED, status: 429 }, POLICY, 2_000, noJitter);
  states.broken = { ...states.broken, status: 'unconfigured' };

  const { candidates, reasons } = selectCandidates(config.channels, states, { model: 'auto' }, 2_500, { policy: POLICY });
  assert.deepEqual(candidates.map((c) => c.channel.id), ['ok']);
  const byChannel = Object.fromEntries(reasons.map((r) => [r.channel, r.reason]));
  assert.match(byChannel.ratelimited, /cooldown/);
  assert.match(byChannel.broken, /unconfigured/);
});

test('capability requirements filter models, not just channels', () => {
  const { config, states } = scenario([
    mockChannel('ok', { baseUrl: 'http://x/ok', tags: ['tools', 'json'], rating: 90 }),
    mockChannel('ok2', { baseUrl: 'http://x/ok2', tags: ['tools'], rating: 70 }),
  ]);

  const vision = orderCandidates(config.channels, states, { model: 'auto', vision: true }, 2_000, { policy: POLICY });
  assert.deepEqual(vision, [], 'no model can see images');

  const json = orderCandidates(config.channels, states, { model: 'auto', response_format: { type: 'json_object' } }, 2_000, { policy: POLICY });
  assert.deepEqual(json.map((c) => c.channel.id), ['ok']);
});

test('tier routing picks only models of that tier', () => {
  const { config, states } = scenario([
    mockChannel('ok', { baseUrl: 'http://x/ok', tier: 'coding', rating: 90 }),
    mockChannel('ok2', { baseUrl: 'http://x/ok2', tier: 'reasoning', rating: 95 }),
  ]);

  const coding = orderCandidates(config.channels, states, { model: 'auto', tier: 'coding' }, 2_000, { policy: POLICY });
  assert.deepEqual(coding.map((c) => c.channel.id), ['ok']);

  const reasoning = orderCandidates(config.channels, states, { model: 'auto', tier: 'reasoning' }, 2_000, { policy: POLICY });
  assert.deepEqual(reasoning.map((c) => c.channel.id), ['ok2']);
});

test('auto:<channel> prefers that channel but keeps the rest as fallback', () => {
  const { config, states } = scenario([
    mockChannel('ok', { baseUrl: 'http://x/ok', rating: 90 }),
    mockChannel('ok2', { baseUrl: 'http://x/ok2', rating: 10 }),
  ]);
  const order = orderCandidates(config.channels, states, { model: 'auto:ok2' }, 2_000, { policy: POLICY });
  assert.deepEqual(order.map((c) => c.channel.id), ['ok2', 'ok']);
});

test('an exact model id only rides the channel that hosts it', () => {
  const { config, states } = scenario([
    mockChannel('ok', { baseUrl: 'http://x/ok' }),
    mockChannel('ok2', { baseUrl: 'http://x/ok2' }),
  ]);
  const order = orderCandidates(config.channels, states, { model: 'ok2-model' }, 2_000, { policy: POLICY });
  assert.deepEqual(order.map((c) => c.channel.id), ['ok2']);
  assert.deepEqual(orderCandidates(config.channels, states, { model: 'nope' }, 2_000, { policy: POLICY }), []);
});

test('eligibility distinguishes cooldown, open breaker and an expired cooldown', () => {
  const config = normalizeConfig({ channels: [mockChannel('ok', { baseUrl: 'http://x/ok' })] });
  const ch = config.channels[0];
  const cooling = { ...createChannelState('ok'), status: 'cooldown', cooldown_until: 10_000 };
  assert.match(checkChannelEligibility(ch, cooling, 5_000, POLICY).reason, /cooldown/);
  assert.equal(checkChannelEligibility(ch, cooling, 10_001, POLICY).eligible, true);

  const open = { ...createChannelState('ok'), status: 'dead', breaker: { state: 'open', opened_at: 0, failures: 3 } };
  assert.equal(checkChannelEligibility(ch, open, 1_000, POLICY).eligible, false);
  assert.equal(checkChannelEligibility(ch, open, 999_999, POLICY).eligible, true, 'half-open after reset');
});

test('scoreCandidate penalises latency and 429 history', () => {
  const model = { id: 'm', rating: 100 };
  const clean = scoreCandidate(model, { latency_ms: 0, consecutive_429: 0, total_429: 0 });
  const slow = scoreCandidate(model, { latency_ms: 5000, consecutive_429: 0, total_429: 0 });
  const limited = scoreCandidate(model, { latency_ms: 0, consecutive_429: 3, total_429: 9 });
  assert.equal(clean, 100);
  assert.equal(slow, 90, 'latency penalty is capped at 10');
  assert.ok(limited < clean);
});

test('token bucket throttles and refills over time', () => {
  const bucket = new TokenBucket(60, { now: 0 }); // 1 per second, capacity 60
  assert.equal(bucket.tryTake(0), true);
  for (let i = 0; i < 59; i++) bucket.tryTake(0);
  assert.equal(bucket.canTake(0), false, 'empty after capacity is used');
  assert.equal(bucket.tryTake(0), false);
  assert.equal(bucket.canTake(1_000), true, 'one token refilled after a second');
  assert.equal(bucket.tryTake(1_000), true);

  const unlimited = new TokenBucket(0);
  for (let i = 0; i < 1000; i++) assert.equal(unlimited.tryTake(0), true);
});

test('rate-limited channels are skipped at selection time', () => {
  const { config, states } = scenario([
    mockChannel('ok', { baseUrl: 'http://x/ok' }),
    mockChannel('ok2', { baseUrl: 'http://x/ok2' }),
  ]);
  const buckets = new Map([['ok', new TokenBucket(60, { now: 0, capacity: 1 })]]);
  buckets.get('ok').tryTake(0);
  const { candidates, reasons } = selectCandidates(config.channels, states, { model: 'auto' }, 0, { policy: POLICY, buckets });
  assert.deepEqual(candidates.map((c) => c.channel.id), ['ok2']);
  assert.match(reasons.find((r) => r.channel === 'ok').reason, /rate limit/);
});
