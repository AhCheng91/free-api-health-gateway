/**
 * Health and statistics report generation (JSON, Markdown, and fixed-width CLI table).
 *
 * Reports never include API keys, env var values, or custom headers.
 * @module report
 */

import { describeOutcome, OUTCOMES } from './health.mjs';
import { effectiveBreakerState } from './state.mjs';

/**
 * Build a structured stats and health report from config and current channel states.
 * Used by both `fahg report` and `GET /stats`.
 *
 * @param {object} config Normalised config.
 * @param {Record<string, object>} states Map of channelId -> ChannelState.
 * @param {number} [now=Date.now()] Current timestamp in ms.
 * @returns {object} Machine-readable report object.
 */
export function buildReport(config, states, now = Date.now()) {
  const policy = config?.policy ?? {};
  const channels = [];

  const totals = {
    channels: 0,
    healthy: 0,
    cooldown: 0,
    dead: 0,
    unconfigured: 0,
    no_models: 0,
    unknown: 0,
    total_ok: 0,
    total_failed: 0,
    total_429: 0,
    total_timeouts: 0,
  };

  for (const ch of config?.channels ?? []) {
    const st = states?.[ch.id] ?? {
      id: ch.id,
      status: 'unknown',
      last_probe_at: null,
      last_ok_at: null,
      latency_ms: null,
      cooldown_until: 0,
      consecutive_failures: 0,
      consecutive_429: 0,
      total_ok: 0,
      total_failed: 0,
      total_429: 0,
      total_timeouts: 0,
      last_http_status: null,
      last_error: null,
      breaker: { state: 'closed', opened_at: null, failures: 0 },
    };

    const breakerState = effectiveBreakerState(st, policy, now);
    const cooldownRemainingS = typeof st.cooldown_until === 'number' && st.cooldown_until > now
      ? Math.ceil((st.cooldown_until - now) / 1000)
      : 0;

    totals.channels += 1;
    if (st.status === 'healthy') totals.healthy += 1;
    else if (st.status === 'cooldown') totals.cooldown += 1;
    else if (st.status === 'dead') totals.dead += 1;
    else if (st.status === 'unconfigured') totals.unconfigured += 1;
    else if (st.status === 'no-models') totals.no_models += 1;
    else totals.unknown += 1;

    totals.total_ok += st.total_ok ?? 0;
    totals.total_failed += st.total_failed ?? 0;
    totals.total_429 += st.total_429 ?? 0;
    totals.total_timeouts += st.total_timeouts ?? 0;

    channels.push({
      id: ch.id,
      label: ch.label ?? ch.id,
      status: st.status,
      breaker: breakerState,
      latency_ms: st.latency_ms ?? null,
      last_http_status: st.last_http_status ?? null,
      last_probe_at: st.last_probe_at != null ? new Date(st.last_probe_at).toISOString() : null,
      last_ok_at: st.last_ok_at != null ? new Date(st.last_ok_at).toISOString() : null,
      cooldown_remaining_s: cooldownRemainingS,
      consecutive_failures: st.consecutive_failures ?? 0,
      consecutive_429: st.consecutive_429 ?? 0,
      total_ok: st.total_ok ?? 0,
      total_failed: st.total_failed ?? 0,
      total_429: st.total_429 ?? 0,
      total_timeouts: st.total_timeouts ?? 0,
      models_count: Array.isArray(ch.models) ? ch.models.length : 0,
      last_error: st.last_error ?? null,
      summary: summarizeChannel(ch, st, cooldownRemainingS),
    });
  }

  return {
    generated_at: new Date(now).toISOString(),
    totals,
    channels,
  };
}

/**
 * Format a report object as pretty-printed JSON.
 * @param {object} report Output of {@link buildReport}.
 * @returns {string}
 */
export function formatReportJson(report) {
  return JSON.stringify(report, null, 2);
}

/**
 * Format a report object as a Markdown document.
 * @param {object} report Output of {@link buildReport}.
 * @returns {string}
 */
export function formatReportMarkdown(report) {
  const t = report.totals;
  const lines = [
    '# Free API Health Gateway Report',
    '',
    `Generated: ${report.generated_at}`,
    '',
    `Summary: **${t.healthy}/${t.channels}** healthy | ${t.cooldown} cooldown | ${t.dead} dead | ${t.unconfigured} unconfigured | ${t.no_models} no-models | ${t.unknown} unknown`,
    '',
    `Counters: ${t.total_ok} ok, ${t.total_failed} failed (${t.total_429} rate-limited, ${t.total_timeouts} timeouts)`,
    '',
    '| Channel | Status | Breaker | Latency | HTTP | OK / Fail (429) | Cooldown | Last Error |',
    '| --- | --- | --- | ---: | ---: | --- | ---: | --- |',
  ];

  for (const ch of report.channels) {
    const latency = ch.latency_ms != null ? `${ch.latency_ms}ms` : '-';
    const http = ch.last_http_status != null ? String(ch.last_http_status) : '-';
    const counts = `${ch.total_ok} / ${ch.total_failed} (${ch.total_429})`;
    const cooldown = ch.cooldown_remaining_s > 0 ? `${ch.cooldown_remaining_s}s` : '-';
    const err = escapeMd(ch.last_error ?? '-');
    lines.push(`| ${escapeMd(ch.id)} | ${ch.status} | ${ch.breaker} | ${latency} | ${http} | ${counts} | ${cooldown} | ${err} |`);
  }

  return lines.join('\n') + '\n';
}

/**
 * Format channel probe results as a fixed-width CLI table:
 * `CHANNEL  STATUS  LATENCY  HTTP  LAST ERROR`.
 *
 * @param {object} config Normalised config.
 * @param {Record<string, object>} states Map of channelId -> ChannelState.
 * @returns {string}
 */
export function formatProbeTable(config, states) {
  const headers = ['CHANNEL', 'STATUS', 'LATENCY', 'HTTP', 'LAST ERROR'];
  const rows = (config?.channels ?? []).map((ch) => {
    const st = states?.[ch.id];
    const status = st?.status ?? 'unknown';
    const latency = st?.latency_ms != null ? `${st.latency_ms}ms` : '-';
    const http = st?.last_http_status != null ? String(st.last_http_status) : '-';
    let err = st?.last_error ?? '-';
    if (status === 'unconfigured') err = `env ${ch.api_key_env} not set`;
    else if (status === 'no-models' && err === '-') err = 'no models configured';
    return [ch.id, status, latency, http, err];
  });

  const widths = headers.map((h, i) => {
    let w = h.length;
    for (const r of rows) {
      if (i < headers.length - 1 && r[i].length > w) w = r[i].length;
    }
    return w;
  });

  const formatRow = (cols) => cols
    .map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i])))
    .join('  ');

  return [formatRow(headers), ...rows.map(formatRow)].join('\n') + '\n';
}

function summarizeChannel(ch, st, cooldownRemainingS) {
  if (st.status === 'unconfigured') {
    return `Unconfigured (${ch.api_key_env} is not set).`;
  }
  if (st.status === 'no-models') {
    return 'Probed but no models are configured.';
  }
  if (st.status === 'unknown') {
    return 'Not yet probed.';
  }
  if (st.status === 'healthy') {
    return describeOutcome({ outcome: OUTCOMES.OK, status: st.last_http_status, latency_ms: st.latency_ms });
  }
  const suffix = cooldownRemainingS > 0 ? ` Cooldown ${cooldownRemainingS}s.` : '';
  const detail = st.last_error ? st.last_error : `status ${st.status}`;
  return `${detail}.${suffix}`.replace(/\.\./g, '.');
}

function escapeMd(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
