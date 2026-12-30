/**
 * Config loading and validation.
 *
 * The config file never contains secrets: each channel names the environment variable that
 * holds its key (`api_key_env`), and the key is resolved at call time via {@link resolveKey}.
 * @module config
 */

import { validateHeaderName, validateHeaderValue } from 'node:http';
import { readFileSync } from 'node:fs';

const SLUG = /^[a-z0-9][a-z0-9_-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROBE_METHODS = new Set(['chat', 'models']);
// Header names that would carry a credential. Keys must come from the environment only, so a
// config that tries to set one is rejected instead of silently leaking a secret into a file.
const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie', 'set-cookie', 'x-auth-token', 'x-goog-api-key', 'x-access-token']);

/**
 * Return a fresh copy of the built-in defaults.
 * @returns {{port:number, host:string, probe:object, policy:object, alerts:object}}
 */
export function defaults() {
  return {
    port: 8787,
    host: '127.0.0.1',
    probe: { method: 'chat', timeout_ms: 8000, concurrency: 4, interval_s: 300, prompt: 'ping',
      stream: false, stream_max_tokens: 8, history_cycles: 24 },
    alerts: { enabled: false, dry_run: true, cooldown_s: 300, webhook_url: null, rules: [] },
    policy: {
      cooldown_base_s: 20,
      cooldown_max_s: 600,
      breaker_threshold: 3,
      breaker_reset_s: 120,
      rate_limit_per_min: 0,
      max_attempts: 4,
      request_timeout_s: 30,
    },
  };
}

/**
 * Read and validate a JSON config file.
 * @param {string} path Path to the config file.
 * @returns {object} The normalised config (see {@link normalizeConfig}).
 * @throws {Error} When the file is missing, not JSON, or invalid.
 */
export function loadConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`Config file not found: ${path}. Copy config.example.json to ${path} (or pass --config <file>).`);
    }
    throw new Error(`Cannot read config file ${path}: ${err.message}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`Config file ${path} is not valid JSON`);
  }
  return normalizeConfig(raw, path);
}

/**
 * Validate a raw config object, apply defaults and normalise values
 * (e.g. strip trailing slashes from `base_url`).
 * @param {object} raw Parsed JSON config.
 * @param {string} [source='config'] Name used in error messages.
 * @returns {object} A new, normalised config object.
 * @throws {Error} With an actionable message pointing at the offending field.
 */
export function normalizeConfig(raw, source = 'config') {
  if (!isPlainObject(raw)) throw new Error(`${source}: top level must be a JSON object`);
  const d = defaults();
  const where = (p) => `${source}: ${p}`;

  checkFields(raw, [...Object.keys(d), 'channels'], source);
  const port = raw.port ?? d.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(where(`port must be an integer 0-65535`));
  const host = raw.host ?? d.host;
  if (typeof host !== 'string' || !host) throw new Error(where('host must be a non-empty string'));

  const probeIn = raw.probe ?? {};
  if (!isPlainObject(probeIn)) throw new Error(where('probe must be an object'));
  checkFields(probeIn, Object.keys(d.probe), where('probe'));
  const probe = { ...d.probe, ...probeIn };
  if (!PROBE_METHODS.has(probe.method)) throw new Error(where(`probe.method must be "chat" or "models"`));
  positive(probe.timeout_ms, where('probe.timeout_ms'));
  if (!Number.isInteger(probe.concurrency) || probe.concurrency < 1) throw new Error(where('probe.concurrency must be an integer >= 1'));
  nonNegative(probe.interval_s, where('probe.interval_s'));
  if (typeof probe.prompt !== 'string' || !probe.prompt) throw new Error(where('probe.prompt must be a non-empty string'));

  if (typeof probe.stream !== 'boolean') throw new Error(where('probe.stream must be a boolean'));
  integerWithin(probe.stream_max_tokens, 4096, where('probe.stream_max_tokens'));
  integerWithin(probe.history_cycles, 500, where('probe.history_cycles'));

  const policyIn = raw.policy ?? {};
  if (!isPlainObject(policyIn)) throw new Error(where('policy must be an object'));
  checkFields(policyIn, Object.keys(d.policy), where('policy'));
  const policy = { ...d.policy, ...policyIn };
  positive(policy.cooldown_base_s, where('policy.cooldown_base_s'));
  positive(policy.cooldown_max_s, where('policy.cooldown_max_s'));
  if (policy.cooldown_max_s < policy.cooldown_base_s) throw new Error(where('policy.cooldown_max_s must be >= policy.cooldown_base_s'));
  if (!Number.isInteger(policy.breaker_threshold) || policy.breaker_threshold < 1) throw new Error(where('policy.breaker_threshold must be an integer >= 1'));
  positive(policy.breaker_reset_s, where('policy.breaker_reset_s'));
  nonNegative(policy.rate_limit_per_min, where('policy.rate_limit_per_min'));
  if (!Number.isInteger(policy.max_attempts) || policy.max_attempts < 1) throw new Error(where('policy.max_attempts must be an integer >= 1'));
  positive(policy.request_timeout_s, where('policy.request_timeout_s'));

  for (const [field, ms] of [['probe.timeout_ms', probe.timeout_ms], ['probe.interval_s', probe.interval_s * 1000],
    ['policy.request_timeout_s', policy.request_timeout_s * 1000]]) {
    if (ms > 2147483647 || (ms > 0 && ms < 1)) throw new Error(where(`${field} outside Node timer range`));
  }
  if (!Array.isArray(raw.channels)) throw new Error(where('channels must be an array'));
  const seen = new Set();
  const channels = raw.channels.map((ch, i) => {
    const channel = normalizeChannel(ch, where(`channels[${i}]`));
    if (seen.has(channel.id)) throw new Error(where(`channels[${i}].id "${channel.id}" is duplicated; ids must be unique`));
    seen.add(channel.id);
    return channel;
  });

  const alerts = normalizeAlerts(raw.alerts === undefined ? {} : raw.alerts, d.alerts, seen,
    probe.history_cycles, where('alerts'));
  return { port, host, probe, policy, channels, alerts };
}

/**
 * Validate and normalise a single channel definition.
 * @param {object} ch Raw channel object.
 * @param {string} where Prefix for error messages.
 * @returns {{id:string,label:string,base_url:string,api_key_env:string,models:object[],headers:Record<string,string>}}
 */
export function normalizeChannel(ch, where = 'channel') {
  if (!isPlainObject(ch)) throw new Error(`${where} must be an object`);
  checkFields(ch, ['id', 'label', 'base_url', 'api_key_env', 'headers', 'models'], where);
  const { id } = ch;
  if (!validId(id)) {
    throw new Error(`${where}.id must be a lowercase slug (a-z, 0-9, "-", "_")`);
  }
  if (typeof ch.base_url !== 'string' || !ch.base_url) throw new Error(`${where}.base_url must be a non-empty string`);
  const base_url = ch.base_url.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(base_url);
  } catch {
    throw new Error(`${where}.base_url is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`${where}.base_url must use http or https`);
  if (!/^https?:\/\/[^/]/i.test(base_url) || /[\\\s?#]/.test(base_url)) {
    throw new Error(`${where}.base_url must be an HTTP(S) base without query or fragment`);
  }
  if (parsed.username || parsed.password) throw new Error(`${where}.base_url must not embed credentials; use api_key_env`);

  if (typeof ch.api_key_env !== 'string' || !ENV_NAME.test(ch.api_key_env)) {
    throw new Error(`${where}.api_key_env must name an environment variable (e.g. "GROQ_API_KEY")`);
  }

  const modelsIn = ch.models ?? [];
  if (!Array.isArray(modelsIn)) throw new Error(`${where}.models must be an array`);
  const models = modelsIn.map((m, j) => normalizeModel(m, `${where}.models[${j}]`));

  const headersIn = ch.headers ?? {};
  if (!isPlainObject(headersIn)) throw new Error(`${where}.headers must be an object`);
  const headers = {};
  for (const [name, value] of Object.entries(headersIn)) {
    if (reserved(name) || CREDENTIAL_HEADERS.has(name.toLowerCase()) || /(?:^|[-_])(?:token|secret|api[-_]?key|authorization)$/i.test(name)) {
      throw new Error(`${where}.headers.${name} is not allowed: API keys must come from the env var named by api_key_env`);
    }
    if (typeof value !== 'string') throw new Error(`${where}.headers.${name} must be a string`);
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      throw new Error(`${where}.headers contains an invalid HTTP header`);
    }
    headers[name] = value;
  }

  const label = typeof ch.label === 'string' && ch.label ? ch.label : id;
  return { id, label, base_url, api_key_env: ch.api_key_env, models, headers };
}

/**
 * Validate and normalise a model entry. A bare string is accepted as shorthand for `{ id }`.
 * @param {object|string} m Raw model entry.
 * @param {string} where Prefix for error messages.
 * @returns {{id:string,tier:string,context:(number|undefined),tags:string[],rating:(number|undefined)}}
 */
export function normalizeModel(m, where = 'model') {
  const model = typeof m === 'string' ? { id: m } : m;
  if (!isPlainObject(model)) throw new Error(`${where} must be an object or a model id string`);
  checkFields(model, ['id', 'tier', 'context', 'tags', 'rating'], where);
  if (typeof model.id !== 'string' || !model.id.trim()) throw new Error(`${where}.id must be a non-empty string`);
  if (/[^\x20-\x7e]/.test(model.id)) throw new Error(`${where}.id must be printable ASCII for response headers`);
  const tier = model.tier ?? 'general';
  if (typeof tier !== 'string' || !tier.trim()) throw new Error(`${where}.tier must be a non-empty string`);
  if (model.context !== undefined && (!Number.isInteger(model.context) || model.context <= 0)) {
    throw new Error(`${where}.context must be a positive integer (tokens)`);
  }
  const tags = model.tags ?? [];
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) throw new Error(`${where}.tags must be an array of strings`);
  if (model.rating !== undefined && (typeof model.rating !== 'number' || !Number.isFinite(model.rating))) {
    throw new Error(`${where}.rating must be a finite number`);
  }
  const out = { id: model.id.trim(), tier: tier.trim(), tags: tags.map((t) => t.trim().toLowerCase()) };
  if (model.context !== undefined) out.context = model.context;
  if (model.rating !== undefined) out.rating = model.rating;
  return out;
}

/**
 * Resolve a channel's API key from the environment. The key is never stored on the channel.
 * @param {{api_key_env:string}} channel
 * @param {Record<string,string|undefined>} [env=process.env]
 * @returns {string|null} The trimmed key, or null if unset/empty.
 */
export function resolveKey(channel, env = process.env) {
  if (!env || !Object.hasOwn(env, channel.api_key_env)) return null;
  const value = env?.[channel.api_key_env];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Whether the channel's key env var is set and non-empty.
 * @param {{api_key_env:string}} channel
 * @param {Record<string,string|undefined>} [env=process.env]
 * @returns {boolean}
 */
export function isConfigured(channel, env = process.env) {
  return resolveKey(channel, env) !== null;
}

function reserved(name) {
  return ['__proto__', 'constructor', 'prototype'].includes(name.toLowerCase());
}

function checkFields(obj, allowed, where) {
  for (const name of Object.keys(obj)) {
    if (!allowed.includes(name)) throw new Error(`${where}: unknown field "${name}"`);
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && [null, Object.prototype].includes(Object.getPrototypeOf(v));
}

function positive(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`${name} must be a positive number`);
}

function nonNegative(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`${name} must be a number >= 0`);
}

export function validId(id) {
  return typeof id === 'string' && SLUG.test(id) && !reserved(id);
}

function integerWithin(value, max, name) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer 1-${max}`);
  }
}

// Validate the literal authority too. URL alone canonicalizes alternate numeric
// addresses and silently strips some control characters. Never echo the input.
export function loopbackWebhook(value) {
  if (typeof value !== 'string' || /[\\\s\x00-\x1f\x7f]/.test(value)
    || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.username || url.password
      || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    // Pin localhost so delivery never depends on DNS or the hosts file.
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    return url.href;
  } catch {
    return null;
  }
}

const RULE_TYPES = ['consecutive_failures', 'p95_latency_ms', 'ttft_ms', '429_spike'];

function normalizeAlerts(raw, base, channelIds, cycles, where) {
  if (!isPlainObject(raw)) throw new Error(`${where} must be an object`);
  checkFields(raw, Object.keys(base), where);
  const alerts = { ...base, ...raw };
  for (const field of ['enabled', 'dry_run']) {
    if (typeof alerts[field] !== 'boolean') throw new Error(`${where}.${field} must be a boolean`);
  }
  positive(alerts.cooldown_s, `${where}.cooldown_s`);
  if (alerts.webhook_url !== null && !loopbackWebhook(alerts.webhook_url)) {
    throw new Error(`${where}.webhook_url must be a loopback HTTP URL without credentials`);
  }
  if (!Array.isArray(alerts.rules)) throw new Error(`${where}.rules must be an array`);
  const ids = new Set();
  alerts.rules = alerts.rules.map((item, index) => {
    const name = `${where}.rules[${index}]`;
    if (!isPlainObject(item)) throw new Error(`${name} must be an object`);
    checkFields(item, ['id', 'type', 'channel', 'threshold', 'severity', 'cooldown_s', 'window_cycles'], name);
    const rule = { severity: 'warning', cooldown_s: alerts.cooldown_s, window_cycles: cycles, ...item };
    if (!validId(rule.id)) throw new Error(`${name}.id must be a lowercase slug`);
    if (ids.has(rule.id)) throw new Error(`${name}.id is duplicated, rule ids must be unique`);
    ids.add(rule.id);
    if (!RULE_TYPES.includes(rule.type)) throw new Error(`${name}.type must be one of ${RULE_TYPES.join(', ')}`);
    if (rule.channel !== '*' && !channelIds.has(rule.channel)) {
      throw new Error(`${name}.channel must be "*" or an existing channel id`);
    }
    if (!['info', 'warning', 'critical'].includes(rule.severity)) {
      throw new Error(`${name}.severity must be info, warning or critical`);
    }
    positive(rule.threshold, `${name}.threshold`);
    positive(rule.cooldown_s, `${name}.cooldown_s`);
    integerWithin(rule.window_cycles, cycles, `${name}.window_cycles`);
    return rule;
  });
  return alerts;
}
