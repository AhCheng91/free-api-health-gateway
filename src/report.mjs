/**
 * Health and statistics report generation (JSON, Markdown, HTML and text).
 *
 * Reports never include API keys, env var values, or custom headers.
 * @module report
 */

import { describeOutcome, OUTCOMES } from './health.mjs';
import { buildHeatmap, formatHeatmapGrid, heatmapStats } from './heatmap.mjs';
import { effectiveBreakerState } from './state.mjs';

/**
 * Build a structured stats and health report from config and current channel states.
 * Used by both `fahg report` and `GET /stats`.
 *
 * @param {object} config Normalised config.
 * @param {Record<string, object>} states Map of channelId -> ChannelState.
 * @param {number} [now=Date.now()] Current timestamp in ms.
 * @param {object[]} [history] Chronological probe snapshots.
 * @returns {object} Machine-readable report object.
 */
export function buildReport(config, states, now = Date.now(), history = []) {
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
      ttft_ms: st.ttft_ms ?? null,
      chunks_per_second: st.chunks_per_second ?? null,
      last_stream_ok: st.last_stream_ok ?? null,
      last_malformed_chunks: st.last_malformed_chunks ?? 0,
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
    heatmap: buildHeatmap(config, history),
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

  if (report.heatmap?.cycles > 0) {
    const [headers, ...rows] = heatmapStats(report.heatmap);
    const row = cells => `| ${cells.map(escapeMd).join(' | ')} |`;
    lines.push('', '## Latency heatmap', '', '```text', formatHeatmapGrid(report.heatmap), '```', '',
      row(headers), row(headers.map(() => '---')), ...rows.map(row));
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

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value).replace(/[&<>"']/g, ch => entities[ch]);
}

function htmlTable([headings, ...rows]) {
  const head = headings.map(title => `<th scope="col">${escapeHtml(title)}</th>`).join('');
  const body = rows.map(([id, ...cells]) => `<tr><th scope="row">${escapeHtml(id)}</th>${
    cells.map(cell => `<td>${escapeHtml(cell)}</td>`).join('')
  }</tr>`).join('\n');
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function htmlGrid(heatmap) {
  const legend = heatmap.buckets.map(({ index, label }) =>
    `<span><b class="b${escapeHtml(index)}">${escapeHtml(index)}</b> ${escapeHtml(label)}</span>`).join('');
  const rows = heatmap.channels.map(({ id, cells }) => {
    const bars = cells.map(cell => {
      if (cell?.bucket == null) return '<b title="No latency sample">.</b>';
      const title = [new Date(cell.at).toISOString(), `${cell.latency_ms}ms`,
        cell.ok ? 'OK' : 'Failed', cell.http == null ? '' : `HTTP ${cell.http}`,
        cell.ttft_ms == null ? '' : `TTFT ${cell.ttft_ms}ms`].filter(Boolean).join(' · ');
      return `<b class="b${escapeHtml(cell.bucket)}" title="${escapeHtml(title)}">${escapeHtml(cell.bucket)}</b>`;
    }).join('');
    return `<tr><th scope="row">${escapeHtml(id)}</th><td>${bars}</td></tr>`;
  });
  const grid = heatmap.cycles
    ? `<div class="scroll"><table class="grid"><tbody>${rows.join('\n')}</tbody></table></div>`
    : '<p>No probe cycles recorded yet.</p>';
  return `<div class="legend">${legend}<span><b>.</b> Missing</span></div>${grid}`;
}

/** A static export by default. Only the gateway opts into automatic refresh. */
export function formatReportHtml(report, { refresh = false, alerts = null } = {}) {
  const { totals, channels, heatmap } = report;
  const ms = value => value == null ? '—' : `${value}ms`;
  const cards = [
    ['Healthy', `${totals.healthy} / ${totals.channels}`], ['Cooldown', totals.cooldown], ['Dead', totals.dead],
    ['Successful', totals.total_ok], ['Failed', totals.total_failed], ['HTTP 429', totals.total_429],
  ];
  if (alerts) cards.push(['Active alerts', Object.values(alerts).filter(item => item.active).length]);
  const summary = cards.map(([label, value]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('');
  const statuses = [
    ['Channel', 'Label', 'Status', 'Breaker', 'Latency', 'TTFT', 'HTTP', 'OK / Fail', 'Last error'],
    ...channels.map(ch => [
      ch.id, ch.label, ch.status, ch.breaker, ms(ch.latency_ms), ms(ch.ttft_ms), ch.last_http_status ?? '—',
      `${ch.total_ok} / ${ch.total_failed}`, ch.last_error ?? '—',
    ]),
  ];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? '<meta http-equiv="refresh" content="15">' : ''}
<title>Free API Health Gateway</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f3f6f9;color:#192b3c;font:15px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1240px;margin:auto;padding:clamp(16px,4vw,48px)}
h1,h2{letter-spacing:-.03em;line-height:1.2;margin:0}
h1{font-size:clamp(24px,4vw,36px)}
h2{font-size:21px;margin:32px 0 12px}
p,dt{color:#465f73;margin:6px 0 16px}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:10px}
dl div,.scroll{border:1px solid #d7e1ea;border-radius:10px;background:white}
dl div{padding:14px}dt{margin:0;font-size:13px}dd{margin:2px 0 0;font-size:24px;font-weight:650}
.scroll{overflow:auto}
table{border-collapse:collapse;width:100%;text-align:left;font-size:14px}
th,td{padding:11px 14px;white-space:nowrap}
thead{background:#e6edf3;color:#30485e}
tbody tr+tr{border-top:1px solid #e5ebf0}
tbody th{position:sticky;left:0;background:white}
.grid td{width:100%;padding-left:0}
.legend{display:flex;gap:10px 16px;flex-wrap:wrap;margin:16px 0;font-size:13px}
b{display:inline-block;text-align:center;background:#e3e9ee;min-width:21px;margin:1px;border-radius:4px;font:600 13px/25px monospace}
.b0{background:#8ce4ce}.b1{background:#b8e6ab}.b2{background:#e1eb97}.b3{background:#ffda82}
.b4{background:#ffb273}.b5{background:#b73c37;color:white}.b6{background:#79294d;color:white}
</style>
</head>
<body><main>
<h1>Free API Health Gateway</h1>
<p>Generated <time>${escapeHtml(report.generated_at)}</time></p>
<dl>${summary}</dl>
<h2>Channels</h2>
${htmlTable(statuses)}
<h2>Latency heatmap</h2>
<p>${escapeHtml(heatmap.cycles)} probe cycles · oldest to newest</p>
${htmlGrid(heatmap)}
<h2>Window statistics</h2>
${htmlTable(heatmapStats(heatmap))}
</main></body>
</html>\n`;
}
