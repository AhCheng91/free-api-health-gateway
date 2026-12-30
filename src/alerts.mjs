/** Stateless rule evaluation and optional batched, loopback-only delivery. */
import { loopbackWebhook, validId } from './config.mjs';
import { percentile } from './heatmap.mjs';

const MAX_TIME = 8640000000000000;
const timestamp = n => Number.isFinite(n) && n >= 0 && n <= MAX_TIME ? n : null;
const measurement = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;

/** Persist only transition data. Rebuild messages from the current rules. */
export function normalizeAlertState(input) {
  const state = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return state;
  for (const [key, raw] of Object.entries(input)) {
    const parts = key.split(':');
    if (parts.length !== 2 || !parts.every(validId)
      || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const last_fired_at = timestamp(raw.last_fired_at);
    const active = raw.active === true && last_fired_at != null;
    state[key] = {
      last_fired_at, active,
      first_fired_at: active ? timestamp(raw.first_fired_at) ?? last_fired_at : null,
      last_value: measurement(raw.last_value),
    };
  }
  return state;
}

function ruleValue(rule, id, states, history) {
  if (rule.type === 'consecutive_failures') return measurement(states[id]?.consecutive_failures) ?? 0;
  const entries = history.map(cycle => cycle.entries?.[id]);
  if (rule.type === '429_spike') {
    return entries.filter(e => e?.http === 429 || e?.outcome === 'rate_limited').length;
  }
  const field = rule.type === 'ttft_ms' ? 'ttft_ms' : 'latency_ms';
  return percentile(entries.map(e => e?.[field]), 95);
}

function makeEvent(rule, channel, status, now, value, until) {
  const { id, type, severity = 'warning', threshold } = rule;
  return {
    key: `${id}:${channel}`, rule_id: id, type, channel, severity, status,
    at: new Date(now).toISOString(), value, threshold,
    message: `${id} ${status} on ${channel} (value ${value ?? 'unavailable'}, threshold ${threshold}).`,
    cooldown_until: until == null ? null : new Date(Math.min(until, MAX_TIME)).toISOString(),
  };
}

/**
 * Cooldown starts at each firing, including reminders. Resolution is immediate
 * and retains that deadline. A relapse before the deadline stays inactive.
 * A continuing incident stays active and fires again at or after the deadline.
 */
export function evaluateAlerts({ config, states = {}, history = [], alertState = {}, now = Date.now() }) {
  const previous = normalizeAlertState(alertState);
  const result = { triggered: [], resolved: [], suppressed: [], active: [], state: {} };
  const alerts = config.alerts;
  if (!alerts || alerts.enabled === false) return { ...result, state: previous };

  for (const rule of alerts.rules) {
    const window = rule.type === 'consecutive_failures' ? []
      : history.slice(-(rule.window_cycles ?? config.probe?.history_cycles ?? 500));
    const cooldownMs = (rule.cooldown_s ?? alerts.cooldown_s ?? 300) * 1000;
    for (const { id } of config.channels) {
      if (rule.channel !== '*' && rule.channel !== id) continue;
      const key = `${rule.id}:${id}`;
      const value = ruleValue(rule, id, states, window);
      const above = rule.type === 'p95_latency_ms' || rule.type === 'ttft_ms';
      const firing = value != null && (above ? value > rule.threshold : value >= rule.threshold);
      const next = previous[key] ?? { last_fired_at: null, first_fired_at: null, active: false };
      next.last_value = value;
      result.state[key] = next;
      const until = next.last_fired_at == null ? null : next.last_fired_at + cooldownMs;

      if (!firing) {
        if (next.active) {
          result.resolved.push(makeEvent(rule, id, 'resolved', now, value, until));
          next.active = false;
          next.first_fired_at = null;
        }
        continue;
      }
      const suppressed = until != null && now < until;
      if (!suppressed) {
        next.first_fired_at ??= now;
        next.last_fired_at = now;
        next.active = true;
      }
      const event = makeEvent(rule, id, 'firing', now, value, next.last_fired_at + cooldownMs);
      if (suppressed) result.suppressed.push(event);
      else result.triggered.push(event);
      if (next.active) result.active.push(event);
    }
  }
  return result;
}

/** Send generated firing and recovery events together. Never read a webhook body. */
export async function dispatchAlerts(events, alertConfig = {}, options = {}) {
  const dry_run = alertConfig.dry_run !== false;
  const report = { delivered: 0, skipped: 0, failed: 0, dry_run, results: [] };
  if (!events.length) return report;
  if (dry_run || !alertConfig.webhook_url || alertConfig.enabled === false) {
    const reason = dry_run ? 'dry run' : !alertConfig.webhook_url ? 'no webhook' : 'alerts disabled';
    report.skipped = events.length;
    report.results = events.map(() => {
      options.log?.(`Alert skipped (${reason}).`);
      return { delivered: false, dry_run, reason };
    });
    return report;
  }

  // Recheck here for callers that supply options without loading a config.
  const url = loopbackWebhook(alertConfig.webhook_url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let result;
  try {
    if (!url) {
      result = { delivered: false, error: 'Invalid loopback webhook.' };
    } else {
      const fetchImpl = options.fetchImpl ?? globalThis.fetch;
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'free-api-health-gateway', version: '0.3.0', events }),
      });
      response.body?.cancel?.()?.catch(() => {});
      const status = response.status;
      result = status >= 200 && status < 300
        ? { delivered: true, status }
        : { delivered: false, error: `HTTP ${status}` };
    }
  } catch {
    result = { delivered: false, error: controller.signal.aborted ? 'Webhook timed out.' : 'Webhook request failed.' };
  } finally {
    clearTimeout(timer);
  }
  if (result.delivered) report.delivered = events.length;
  else {
    report.failed = events.length;
    options.log?.(result.error);
  }
  report.results = events.map(() => ({ ...result }));
  return report;
}

export async function evaluateAndDispatch(options) {
  const evaluation = evaluateAlerts(options);
  // Publish transitions before any network wait, even on concurrent live updates.
  options.onEvaluated?.(evaluation);
  const delivery = await dispatchAlerts([...evaluation.triggered, ...evaluation.resolved], options.config.alerts, options);
  return { ...evaluation, delivery };
}
