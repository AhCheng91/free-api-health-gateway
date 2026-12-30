/**
 * Per-channel health state, circuit breaker transitions, and atomic JSON persistence.
 *
 * State files NEVER store API keys or headers.
 * @module state
 */

import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isConfigured, validId } from './config.mjs';
import { normalizeAlertState } from './alerts.mjs';
import { OUTCOMES, computeCooldownMs, describeOutcome, probeAll } from './health.mjs';

/**
 * Create a fresh initial state object for a channel.
 * @param {string} id Channel id.
 * @param {object} [options]
 * @param {boolean} [options.configured=true] Whether the channel's API key env var is set.
 * @param {boolean} [options.hasModels=true] Whether the channel defines at least one model.
 * @returns {object} Initial `ChannelState`.
 */
export function createChannelState(id, { configured = true, hasModels = true } = {}) {
  let status = 'unknown';
  if (!configured) status = 'unconfigured';
  else if (!hasModels) status = 'no-models';

  return {
    id,
    status,
    last_probe_at: null,
    last_ok_at: null,
    latency_ms: null,
    ttft_ms: null,
    chunks_per_second: null,
    last_stream_ok: null,
    last_malformed_chunks: 0,
    cooldown_until: 0,
    consecutive_failures: 0,
    consecutive_429: 0,
    consecutive_server_errors: 0,
    total_ok: 0,
    total_failed: 0,
    total_429: 0,
    total_timeouts: 0,
    last_http_status: null,
    last_error: null,
    breaker: {
      state: 'closed',
      opened_at: null,
      failures: 0,
    },
  };
}

/**
 * Reconcile loaded states with the current config and environment variables.
 * Adds entries for new channels, removes stale entries not in config, and marks
 * `unconfigured` / `no-models` channels accurately.
 *
 * @param {object[]} channels Normalised channel definitions.
 * @param {Record<string, object>} [existing={}] Previously loaded state map.
 * @param {Record<string, string|undefined>} [env=process.env] Environment for key checks.
 * @returns {Record<string, object>} New map of `channelId -> ChannelState`.
 */
export function syncStates(channels, existing = {}, env = process.env) {
  const out = {};
  for (const ch of channels) {
    const configured = isConfigured(ch, env);
    const hasModels = Array.isArray(ch.models) && ch.models.length > 0;
    const prev = existing && typeof existing === 'object' ? existing[ch.id] : null;

    if (!configured) {
      out[ch.id] = {
        ...createChannelState(ch.id, { configured: false, hasModels }),
        ...(prev ? pickCounters(prev) : {}),
        ...(prev ? streamFields(prev) : {}),
        status: 'unconfigured',
      };
      continue;
    }

    if (!prev || typeof prev !== 'object') {
      out[ch.id] = createChannelState(ch.id, { configured: true, hasModels });
      continue;
    }

    const base = normalizeChannelState(ch.id, prev);
    if (!hasModels) {
      base.status = 'no-models';
    } else if (base.status === 'unconfigured' || base.status === 'no-models') {
      // Previously unconfigured or empty-models channel now has a key and models.
      base.status = base.last_ok_at ? 'healthy' : 'unknown';
    }
    out[ch.id] = base;
  }
  return out;
}

/**
 * Compute the effective breaker state at time `now`, transitioning an `open` breaker to
 * `half_open` once `policy.breaker_reset_s` has elapsed since `opened_at`.
 *
 * Pure function: does not mutate `state`.
 *
 * @param {object} state ChannelState.
 * @param {{breaker_reset_s?:number}} policy
 * @param {number} [now=Date.now()] Current timestamp in ms.
 * @returns {'closed'|'open'|'half_open'}
 */
export function effectiveBreakerState(state, policy = {}, now = Date.now()) {
  const breaker = state?.breaker;
  if (!breaker || !breaker.state) return 'closed';
  if (breaker.state === 'open') {
    const resetMs = (policy.breaker_reset_s ?? 120) * 1000;
    if (typeof breaker.opened_at === 'number' && now - breaker.opened_at >= resetMs) {
      return 'half_open';
    }
  }
  return breaker.state;
}

/**
 * Merge a single probe or request outcome into a channel state, returning a new state object.
 *
 * Breaker transitions:
 * - On `ok`: breaker resets to `closed` with 0 failures, consecutive counters clear, cooldown clears.
 * - On `bad_request`: does not trip breaker or apply cooldown (client-side malformed request),
 *   unless explicitly flagged as a probe (`result.is_probe === true`).
 * - On failure: increments failure counters, computes cooldown, and opens the breaker if
 *   `breaker.failures >= policy.breaker_threshold` or if a `half_open` trial fails.
 *
 * @param {object} state Current ChannelState.
 * @param {{outcome:string, status?:number|null, latency_ms?:number|null, error?:string|null, is_probe?:boolean, has_models?:boolean}} result
 * @param {{cooldown_base_s?:number, cooldown_max_s?:number, breaker_threshold?:number, breaker_reset_s?:number}} policy
 * @param {number} [now=Date.now()] Current time in ms.
 * @param {() => number} [rand=Math.random] Injectable PRNG in [0, 1).
 * @returns {object} Updated ChannelState.
 */
export function mergeProbe(state, result, policy = {}, now = Date.now(), rand = Math.random) {
  const prev = normalizeChannelState(state?.id ?? 'unknown', state ?? {});
  // A live response or a catalog check has no new streaming measurements.
  if (result?.clean_end !== undefined || result?.ttft_ms !== undefined) {
    Object.assign(prev, streamFields({
      ttft_ms: result.ttft_ms,
      chunks_per_second: result.tokens_per_second,
      last_stream_ok: result.clean_end,
      last_malformed_chunks: result.malformed_chunks,
    }));
  }
  const outcome = result?.outcome ?? OUTCOMES.NETWORK_ERROR;
  const httpStatus = typeof result?.status === 'number' ? result.status : null;
  const latencyMs = typeof result?.latency_ms === 'number' ? Math.round(result.latency_ms) : prev.latency_ms;
  const hasModels = result?.has_models !== undefined ? result.has_models : prev.status !== 'no-models';

  if (outcome === OUTCOMES.OK) {
    return {
      ...prev,
      status: hasModels ? 'healthy' : 'no-models',
      last_probe_at: now,
      last_ok_at: now,
      latency_ms: latencyMs,
      cooldown_until: 0,
      consecutive_failures: 0,
      consecutive_429: 0,
      consecutive_server_errors: 0,
      total_ok: prev.total_ok + 1,
      last_http_status: httpStatus,
      last_error: null,
      breaker: {
        state: 'closed',
        opened_at: null,
        failures: 0,
      },
    };
  }

  // A 4xx bad_request from a proxied user call is typically a client issue rather than channel
  // failure; record metadata without poisoning the channel's cooldown or breaker.
  if (outcome === OUTCOMES.BAD_REQUEST && !result?.is_probe) {
    return {
      ...prev,
      last_probe_at: now,
      latency_ms: latencyMs,
      last_http_status: httpStatus,
      last_error: describeOutcome({ outcome, status: httpStatus, latency_ms: latencyMs }),
    };
  }

  const consecutive_failures = prev.consecutive_failures + 1;
  const consecutive_429 = outcome === OUTCOMES.RATE_LIMITED ? prev.consecutive_429 + 1 : 0;
  const consecutive_server_errors = outcome === OUTCOMES.SERVER_ERROR ? prev.consecutive_server_errors + 1 : 0;

  const total_failed = prev.total_failed + 1;
  const total_429 = prev.total_429 + (outcome === OUTCOMES.RATE_LIMITED ? 1 : 0);
  const total_timeouts = prev.total_timeouts + (outcome === OUTCOMES.TIMEOUT ? 1 : 0);

  const cooldownMs = computeCooldownMs(
    outcome,
    { consecutive_429, consecutive_server_errors, consecutive_failures },
    policy,
    rand,
  );
  const cooldown_until = cooldownMs > 0 ? now + cooldownMs : prev.cooldown_until;

  const threshold = policy.breaker_threshold ?? 3;
  const currentBreakerState = effectiveBreakerState(prev, policy, now);
  const breakerFailures = prev.breaker.failures + 1;

  let nextBreaker;
  if (currentBreakerState !== 'closed' || breakerFailures >= threshold) {
    // Either threshold reached or a half-open probe failed: open (or re-open) the breaker.
    nextBreaker = {
      state: 'open',
      opened_at: now,
      failures: breakerFailures,
    };
  } else {
    nextBreaker = {
      state: 'closed',
      opened_at: prev.breaker.opened_at,
      failures: breakerFailures,
    };
  }

  let status;
  if (!hasModels) {
    status = 'no-models';
  } else if (nextBreaker.state === 'open' || outcome === OUTCOMES.AUTH_FAILED) {
    status = 'dead';
  } else if (cooldown_until > now) {
    status = 'cooldown';
  } else {
    status = 'dead';
  }

  return {
    ...prev,
    status,
    last_probe_at: now,
    latency_ms: latencyMs,
    cooldown_until,
    consecutive_failures,
    consecutive_429,
    consecutive_server_errors,
    total_failed,
    total_429,
    total_timeouts,
    last_http_status: httpStatus,
    last_error: describeOutcome({ outcome, status: httpStatus, latency_ms: latencyMs }),
    breaker: nextBreaker,
  };
}

const outcomes = new Set(Object.values(OUTCOMES));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const duration = value => Number.isFinite(value) && value >= 0 && value <= 2147483647 ? value : null;

function streamFields(raw) {
  const rate = raw.chunks_per_second;
  const count = raw.last_malformed_chunks;
  return {
    ttft_ms: duration(raw.ttft_ms),
    chunks_per_second: Number.isFinite(rate) && rate >= 0 && rate <= Number.MAX_SAFE_INTEGER ? rate : null,
    last_stream_ok: typeof raw.last_stream_ok === 'boolean' ? raw.last_stream_ok : null,
    last_malformed_chunks: Number.isSafeInteger(count) && count >= 0 ? count : 0,
  };
}

function normalizeSnapshot(snapshot) {
  if (!record(snapshot) || timestamp(snapshot.at) == null || !record(snapshot.entries)) return null;
  const entries = {};
  for (const [id, item] of Object.entries(snapshot.entries)) {
    if (!validId(id) || !record(item) || !outcomes.has(item.outcome)) continue;
    const { outcome, http } = item;
    entries[id] = {
      outcome, ok: outcome === OUTCOMES.OK,
      http: Number.isInteger(http) && http >= 100 && http <= 599 ? http : null,
      latency_ms: duration(item.latency_ms), ttft_ms: duration(item.ttft_ms),
    };
  }
  return { at: snapshot.at, entries };
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history.map(normalizeSnapshot).filter(Boolean).sort((a, b) => a.at - b.at).slice(-500);
}

export function snapshotFromResults(results, at) {
  const entries = {};
  for (const [id, result] of results) {
    if (!result || !validId(id)) continue;
    const { outcome, status, latency_ms, ttft_ms } = result;
    entries[id] = { outcome, ok: outcome === OUTCOMES.OK, http: status, latency_ms, ttft_ms: ttft_ms ?? null };
  }
  return { at, entries };
}

/** Mutate the shared history array so readers always see the latest cycle. */
export function appendHistory(history, snapshot, limit = 24) {
  const safe = normalizeSnapshot(snapshot);
  if (safe) {
    const outOfOrder = history.at(-1)?.at > safe.at;
    history.push(safe);
    // A clock correction must not make the in-memory window disagree with disk.
    if (outOfOrder) history.sort((a, b) => a.at - b.at);
  }
  const size = Number.isInteger(limit) ? Math.min(500, Math.max(limit, 1)) : 24;
  if (history.length > size) history.splice(0, history.length - size);
  return history;
}

/** Load both the old bare map and version 1 files with optional history and alerts. */
export function loadLedger(path, log) {
  const empty = { channels: {}, history: [], alerts: {} };
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') log?.(`Warning: cannot read state file ${path}: ${err.message}; starting fresh.`);
    return empty;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.(`Warning: corrupt state file ${path}; starting fresh.`);
    return empty;
  }
  if (!record(parsed)) {
    log?.(`Warning: state file ${path} has unexpected shape; starting fresh.`);
    return empty;
  }
  const wrapped = Object.hasOwn(parsed, 'channels') || typeof parsed.version === 'number' || Array.isArray(parsed.history);
  const source = wrapped ? parsed.channels : parsed;
  const channels = {};
  if (record(source)) {
    for (const [id, value] of Object.entries(source)) {
      if (validId(id) && record(value)) channels[id] = normalizeChannelState(id, value);
    }
  }
  return {
    channels,
    history: normalizeHistory(parsed.history),
    alerts: wrapped ? normalizeAlertState(parsed.alerts) : {},
  };
}

export function loadState(path, log) {
  return loadLedger(path, log).channels;
}

export function loadHistory(path, log) {
  return loadLedger(path, log).history;
}

/**
 * Atomically persist channel states to a JSON file using a sibling temporary file + rename.
 * Only known safe telemetry fields are serialised; secrets are never written.
 *
 * @param {string} path Destination file path.
 * @param {Record<string, object>} states Map of channel id -> ChannelState.
 * @param {object[]} [history] Chronological probe snapshots.
 * @param {object|null} [alerts] Alert transition state by rule and channel.
 */
export function saveState(path, states, history = [], alerts = null) {
  const safe = {};
  for (const [id, st] of Object.entries(states ?? {})) {
    if (validId(id) && st && typeof st === 'object') {
      safe[id] = normalizeChannelState(id, st);
    }
  }

  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `fahg-state.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const ledger = { version: 1, channels: safe };
  const cycles = normalizeHistory(history);
  if (cycles.length) ledger.history = cycles;
  if (alerts != null) ledger.alerts = normalizeAlertState(alerts);
  const payload = JSON.stringify(ledger, null, 2) + '\n';

  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file
    }
    throw new Error(`Failed to save state to ${path}: ${err.message}`);
  }
}

function timestamp(value) {
  return Number.isFinite(value) && value >= 0 && value <= 8640000000000000 ? value : null;
}

// Only persist gateway-generated descriptions, never legacy provider text.
function safeDescription(raw) {
  if (typeof raw.last_error !== 'string') return null;
  for (const outcome of Object.values(OUTCOMES)) {
    const text = describeOutcome({ outcome, status: numberOrNull(raw.last_http_status), latency_ms: numberOrNull(raw.latency_ms) });
    if (raw.last_error === text) return text;
  }
  return null;
}

function normalizeChannelState(id, raw) {
  const breakerIn = raw?.breaker && typeof raw.breaker === 'object' ? raw.breaker : {};
  const breakerState = ['closed', 'open', 'half_open'].includes(breakerIn.state) ? breakerIn.state : 'closed';

  return {
    id,
    status: ['healthy', 'unconfigured', 'cooldown', 'no-models', 'dead'].includes(raw.status) ? raw.status : 'unknown',
    last_probe_at: timestamp(raw.last_probe_at),
    last_ok_at: timestamp(raw.last_ok_at),
    latency_ms: numberOrNull(raw.latency_ms),
    ...streamFields(raw),
    cooldown_until: timestamp(raw.cooldown_until) ?? 0,
    consecutive_failures: nonNegInt(raw.consecutive_failures),
    consecutive_429: nonNegInt(raw.consecutive_429),
    consecutive_server_errors: nonNegInt(raw.consecutive_server_errors),
    total_ok: nonNegInt(raw.total_ok),
    total_failed: nonNegInt(raw.total_failed),
    total_429: nonNegInt(raw.total_429),
    total_timeouts: nonNegInt(raw.total_timeouts),
    last_http_status: numberOrNull(raw.last_http_status),
    last_error: safeDescription(raw),
    breaker: {
      state: breakerState,
      opened_at: breakerState === 'open' ? timestamp(breakerIn.opened_at) ?? 0 : timestamp(breakerIn.opened_at),
      failures: nonNegInt(breakerIn.failures),
    },
  };
}

function pickCounters(raw) {
  return {
    total_ok: nonNegInt(raw.total_ok),
    total_failed: nonNegInt(raw.total_failed),
    total_429: nonNegInt(raw.total_429),
    total_timeouts: nonNegInt(raw.total_timeouts),
  };
}

function numberOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function nonNegInt(v) {
  return Number.isInteger(v) && v >= 0 ? v : 0;
}

// Reserve recovery trials across scheduled checks and live traffic. State objects
// are replaced on each update, so an older check cannot undo a newer result.
export function createProbeCycle(config, states, {
  trials = new Set(), persist = () => {}, nowFn = Date.now, rand,
  history, historyLimit = config.probe?.history_cycles, ...options
} = {}) {
  let running = false;
  return async function runProbeCycle() {
    if (running) return;
    running = true;
    const before = { ...states };
    const reserved = [];
    try {
      const now = nowFn();
      const channels = config.channels.filter(({ id }) => {
        const state = before[id];
        const breaker = effectiveBreakerState(state, config.policy, now);
        if (trials.has(id) || state.cooldown_until > now || breaker === 'open') return false;
        if (breaker === 'half_open') {
          trials.add(id);
          reserved.push(id);
        }
        return true;
      });
      const results = await probeAll(channels, config.probe, { ...options, nowFn });
      for (const ch of channels) {
        const result = results.get(ch.id);
        if (!result || states[ch.id] !== before[ch.id]) continue;
        states[ch.id] = mergeProbe(before[ch.id], { ...result, is_probe: true, has_models: ch.models.length > 0 },
          config.policy, result.probed_at, rand);
      }
      if (history) appendHistory(history, snapshotFromResults(results, nowFn()), historyLimit);
      persist();
    } finally {
      running = false;
      for (const id of reserved) trials.delete(id);
    }
  };
}
