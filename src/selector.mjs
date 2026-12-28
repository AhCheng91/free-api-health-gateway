/**
 * Candidate selection, scoring, capability filtering, and per-channel token bucket rate limiting.
 * @module selector
 */

import { supports } from './health.mjs';
import { effectiveBreakerState } from './state.mjs';

/**
 * Parse a `model` specifier into routing mode and optional target.
 *
 * - `"auto"` or omitted -> `{ mode: 'auto', preferredChannel: null, modelId: null }`
 * - `"auto:<channel-id>"` -> `{ mode: 'auto_channel', preferredChannel: '<channel-id>', modelId: null }`
 * - anything else -> `{ mode: 'exact', preferredChannel: null, modelId: '<model>' }`
 *
 * @param {string|undefined|null} modelSpec
 * @returns {{mode:'auto'|'auto_channel'|'exact', preferredChannel:string|null, modelId:string|null}}
 */
export function parseModelSpec(modelSpec) {
  if (!modelSpec || modelSpec === 'auto') {
    return { mode: 'auto', preferredChannel: null, modelId: null };
  }
  if (typeof modelSpec === 'string' && modelSpec.startsWith('auto:')) {
    const channelId = modelSpec.slice('auto:'.length).trim();
    if (channelId) {
      return { mode: 'auto_channel', preferredChannel: channelId, modelId: null };
    }
    return { mode: 'auto', preferredChannel: null, modelId: null };
  }
  return { mode: 'exact', preferredChannel: null, modelId: String(modelSpec) };
}

/**
 * Extract capability requirements from either an explicit capability request object
 * or an OpenAI-shaped `/v1/chat/completions` body.
 *
 * @param {object} [request={}]
 * @returns {{tools:boolean, json:boolean, vision:boolean, min_context:(number|undefined), tier:(string|undefined)}}
 */
export function extractCapabilityNeed(request = {}) {
  const need = request?.need && typeof request.need === 'object' ? request.need : {};

  const tools = Boolean(
    need.tools
    || request?.tools === true
    || (Array.isArray(request?.tools) && request.tools.length > 0)
    || (Array.isArray(request?.functions) && request.functions.length > 0),
  );

  const rfType = request?.response_format?.type;
  const json = Boolean(
    need.json
    || request?.json === true
    || rfType === 'json_object'
    || rfType === 'json_schema',
  );

  const vision = Boolean(
    need.vision
    || request?.vision === true
    || hasVisionContent(request?.messages),
  );

  const minContext = need.min_context ?? need.context ?? request?.min_context ?? request?.context;
  const tier = need.tier ?? request?.tier;

  return {
    tools,
    json,
    vision,
    min_context: typeof minContext === 'number' && minContext > 0 ? minContext : undefined,
    tier: typeof tier === 'string' && tier ? tier : undefined,
  };
}

/**
 * Compute the selection score for a `(channel, model)` pair.
 *
 * `score = rating (model.rating ?? 50) - penalty(latency) - penalty(recent_429)`
 * where `penalty(latency) = min(10, latency_ms / 500)`.
 *
 * @param {object} model Normalised model entry.
 * @param {object} state ChannelState.
 * @returns {number} Numeric score (higher is better).
 */
export function scoreCandidate(model, state) {
  const rating = typeof model?.rating === 'number' ? model.rating : 50;
  const latencyPenalty = typeof state?.latency_ms === 'number' && state.latency_ms > 0
    ? Math.min(10, state.latency_ms / 500)
    : 0;
  // Penalise channels with recent or repeated 429s so cleaner channels win ties and close scores.
  const consecutive429 = state?.consecutive_429 ?? 0;
  const total429 = state?.total_429 ?? 0;
  const rateLimitPenalty = Math.min(20, consecutive429 * 8 + Math.min(10, total429 * 2));
  return rating - latencyPenalty - rateLimitPenalty;
}

/**
 * Determine whether a channel is currently eligible for routing and explain why if not.
 *
 * Eligible channels must:
 * - have at least one model and not be `unconfigured` / `no-models`,
 * - NOT be in cooldown (`cooldown_until > now`), and
 * - be `healthy`, OR have an expired temporary `cooldown` (closed breaker), OR have a
 *   `half_open` breaker with expired cooldown.
 *
 * @param {object} channel Normalised channel entry.
 * @param {object|undefined} state ChannelState.
 * @param {number} [now=Date.now()] Current timestamp in ms.
 * @param {{breaker_reset_s?:number}} [policy={}]
 * @returns {{eligible:boolean, reason:string|null}}
 */
export function checkChannelEligibility(channel, state, now = Date.now(), policy = {}) {
  if (!state) {
    return { eligible: false, reason: 'no state' };
  }
  if (state.status === 'unconfigured') {
    return { eligible: false, reason: `unconfigured (${channel.api_key_env} not set)` };
  }
  if (state.status === 'no-models' || !Array.isArray(channel.models) || channel.models.length === 0) {
    return { eligible: false, reason: 'no models configured' };
  }

  const cooldownUntil = typeof state.cooldown_until === 'number' ? state.cooldown_until : 0;
  if (cooldownUntil > now) {
    const remainingS = Math.ceil((cooldownUntil - now) / 1000);
    return { eligible: false, reason: `in cooldown (${remainingS}s remaining)` };
  }

  const breakerState = effectiveBreakerState(state, policy, now);
  if (breakerState === 'open') {
    return { eligible: false, reason: 'circuit breaker open' };
  }

  if (state.status === 'healthy') {
    return { eligible: true, reason: null };
  }

  // Allow half-open recovery probe once cooldown has expired.
  if (breakerState === 'half_open') {
    return { eligible: true, reason: null };
  }

  // A channel that entered short cooldown without tripping the breaker becomes eligible again
  // once its cooldown window expires.
  if (state.status === 'cooldown' && cooldownUntil <= now) {
    return { eligible: true, reason: null };
  }

  return { eligible: false, reason: `status is ${state.status}` };
}

/**
 * Filter and order `(channel, model)` candidates, also returning per-channel rejection reasons
 * for diagnostics (e.g. HTTP 503 error responses when no candidate matches).
 *
 * @param {object[]} channels Normalised channel list.
 * @param {Record<string, object>} states Map of channelId -> ChannelState.
 * @param {object} [request={}] Routing request / chat completion body.
 * @param {number} [now=Date.now()] Current timestamp in ms.
 * @param {{policy?:object, buckets?:Map<string, TokenBucket>}} [options={}]
 * @returns {{candidates:Array<{channel:object, model:object}>, reasons:Array<{channel:string, reason:string}>}}
 */
export function selectCandidates(channels, states, request = {}, now = Date.now(), options = {}) {
  const policy = options.policy ?? {};
  const buckets = options.buckets ?? null;
  const spec = parseModelSpec(request?.model);
  const need = extractCapabilityNeed(request);

  const scored = [];
  const reasons = [];

  for (const channel of channels ?? []) {
    const st = states?.[channel.id];
    const check = checkChannelEligibility(channel, st, now, policy);
    if (!check.eligible) {
      reasons.push({ channel: channel.id, reason: check.reason });
      continue;
    }

    if (buckets && buckets.has(channel.id)) {
      const bucket = buckets.get(channel.id);
      if (!bucket.canTake(now)) {
        reasons.push({ channel: channel.id, reason: 'local rate limit reached' });
        continue;
      }
    }

    let matchedAny = false;
    for (const model of channel.models) {
      if (spec.mode === 'exact' && model.id !== spec.modelId) {
        continue;
      }
      if (!supports(model, need)) {
        continue;
      }
      matchedAny = true;
      scored.push({
        channel,
        model,
        preferred: spec.mode === 'auto_channel' && channel.id === spec.preferredChannel ? 1 : 0,
        score: scoreCandidate(model, st),
        lastOkAt: typeof st.last_ok_at === 'number' ? st.last_ok_at : 0,
      });
    }

    if (!matchedAny) {
      const detail = spec.mode === 'exact'
        ? `does not host model "${spec.modelId}" matching requirements`
        : 'no model matches requested capabilities';
      reasons.push({ channel: channel.id, reason: detail });
    }
  }

  scored.sort((a, b) => {
    if (b.preferred !== a.preferred) return b.preferred - a.preferred;
    if (b.score !== a.score) return b.score - a.score;
    // Ties broken by least-recently-used (last_ok_at ascending), then channel id, then model id.
    if (a.lastOkAt !== b.lastOkAt) return a.lastOkAt - b.lastOkAt;
    if (a.channel.id !== b.channel.id) return a.channel.id < b.channel.id ? -1 : 1;
    if (a.model.id !== b.model.id) return a.model.id < b.model.id ? -1 : 1;
    return 0;
  });

  return {
    candidates: scored.map(({ channel, model }) => ({ channel, model })),
    reasons,
  };
}

/**
 * Return the ordered list of `{ channel, model }` candidates for a request.
 *
 * Returns `[]` when every channel is filtered out (in cooldown, unhealthy, unconfigured,
 * or lacking required capabilities).
 *
 * @param {object[]} channels Normalised channel list.
 * @param {Record<string, object>} states Map of channelId -> ChannelState.
 * @param {object} [request={}] Routing request / capability constraints.
 * @param {number} [now=Date.now()] Current timestamp in ms.
 * @param {{policy?:object, buckets?:Map<string, TokenBucket>}} [options={}]
 * @returns {Array<{channel:object, model:object}>}
 */
export function orderCandidates(channels, states, request = {}, now = Date.now(), options = {}) {
  return selectCandidates(channels, states, request, now, options).candidates;
}

/**
 * Per-channel token bucket rate limiter (`policy.rate_limit_per_min`).
 * A rate of `0` disables rate limiting (unlimited).
 */
export class TokenBucket {
  /**
   * @param {number} ratePerMin Allowed requests per minute (0 = unlimited).
   * @param {{now?:number, capacity?:number}} [options]
   */
  constructor(ratePerMin, { now = Date.now(), capacity } = {}) {
    this.ratePerMin = typeof ratePerMin === 'number' && ratePerMin > 0 ? ratePerMin : 0;
    this.capacity = this.ratePerMin > 0
      ? (typeof capacity === 'number' && capacity > 0 ? capacity : Math.max(1, this.ratePerMin))
      : Infinity;
    this.tokens = this.capacity;
    this.lastRefill = now;
  }

  /**
   * Refill tokens up to `now` without consuming any.
   * @param {number} [now=Date.now()]
   */
  refill(now = Date.now()) {
    if (this.ratePerMin <= 0) return;
    if (now <= this.lastRefill) return;
    const elapsedMs = now - this.lastRefill;
    const added = (elapsedMs / 60000) * this.ratePerMin;
    this.tokens = Math.min(this.capacity, this.tokens + added);
    this.lastRefill = now;
  }

  /**
   * Check whether `cost` tokens are available at `now` without consuming them.
   * @param {number} [now=Date.now()]
   * @param {number} [cost=1]
   * @returns {boolean}
   */
  canTake(now = Date.now(), cost = 1) {
    if (this.ratePerMin <= 0) return true;
    this.refill(now);
    return this.tokens >= cost;
  }

  /**
   * Attempt to consume `cost` tokens at `now`.
   * @param {number} [now=Date.now()] Current timestamp in ms.
   * @param {number} [cost=1] Number of tokens to consume.
   * @returns {boolean} `true` if allowed and consumed, `false` if throttled.
   */
  tryTake(now = Date.now(), cost = 1) {
    if (this.ratePerMin <= 0) return true;
    this.refill(now);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

function hasVisionContent(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part && (part.type === 'image_url' || part.type === 'input_image')) {
        return true;
      }
    }
  }
  return false;
}
