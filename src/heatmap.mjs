/** Rolling latency summaries shared by reports and alert evaluation. */
import { OUTCOMES } from './health.mjs';

export const LATENCY_BUCKETS = Object.freeze({
  bounds: Object.freeze([100, 250, 500, 1000, 2000, 5000]),
  labels: Object.freeze(['<100ms', '100-250ms', '250-500ms', '500ms-1s', '1-2s', '2-5s', '>=5s']),
});

export function bucketOf(latencyMs, bounds = LATENCY_BUCKETS.bounds) {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) return null;
  const index = bounds.findIndex(bound => latencyMs < bound);
  return index < 0 ? bounds.length : index;
}

// Nearest rank: sort finite samples, select rank ceil(p * n / 100) (one-based,
// clamped to [1,n]). For even n this gives the lower middle value at P50.
function rank(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.max(1, Math.min(sorted.length, Math.ceil(p * sorted.length / 100))) - 1];
}

function samples(values) {
  return values.filter(Number.isFinite).sort((a, b) => a - b);
}

export function percentile(values, p) {
  return rank(samples(values), p);
}

function summarize(values) {
  const sorted = samples(values);
  return { p50: rank(sorted, 50), p95: rank(sorted, 95), p99: rank(sorted, 99) };
}

const outcomes = new Set(Object.values(OUTCOMES));
const duration = value => Number.isFinite(value) && value >= 0 ? value : null;

export function buildHeatmap(config, history = [], options = {}) {
  const limit = options.limit ?? config?.probe?.history_cycles ?? 500;
  const cycles = history.slice(-limit);
  const buckets = LATENCY_BUCKETS.labels.map((label, index) => ({
    index, label, max_ms: LATENCY_BUCKETS.bounds[index] ?? null,
  }));
  const channels = (config?.channels ?? []).map(({ id, label }) => {
    const counts = buckets.map(() => 0);
    const error_codes = {};
    const latencies = [];
    const ttfts = [];
    let ok = 0;
    let failed = 0;
    const cells = cycles.map(({ at, entries }) => {
      const entry = entries?.[id];
      if (!entry) return null;
      const latency_ms = duration(entry.latency_ms);
      const ttft_ms = duration(entry.ttft_ms);
      const bucket = bucketOf(latency_ms);
      if (bucket != null) {
        counts[bucket]++;
        latencies.push(latency_ms);
      }
      if (ttft_ms != null) ttfts.push(ttft_ms);
      const success = typeof entry.ok === 'boolean' ? entry.ok : entry.outcome === OUTCOMES.OK;
      if (success) ok++;
      else failed++;
      const http = Number.isInteger(entry.http) && entry.http >= 100 && entry.http <= 599 ? entry.http : null;
      const code = http ?? (outcomes.has(entry.outcome) ? entry.outcome : 'unknown');
      error_codes[code] = (error_codes[code] ?? 0) + 1;
      return { at, bucket, latency_ms, ttft_ms, ok: success, http };
    });
    return {
      id, label: label ?? id, cells, counts, percentiles: summarize(latencies),
      ttft: { ...summarize(ttfts), samples: ttfts.length },
      success_rate: ok + failed ? ok / (ok + failed) : null, ok, failed, error_codes,
    };
  });
  return {
    cycles: cycles.length,
    window: { from: cycles[0]?.at ?? null, to: cycles.at(-1)?.at ?? null },
    buckets, channels,
  };
}

export function formatHeatmapGrid({ channels, buckets }) {
  const legend = buckets.map(b => `${b.index}=${b.label}`).join('  ');
  const width = channels.reduce((n, ch) => Math.max(n, ch.id.length), 0);
  const rows = channels.map(ch =>
    `${ch.id.padEnd(width)}  ${ch.cells.map(cell => cell?.bucket ?? '.').join('')}`.trimEnd());
  return [`Legend: ${legend}  .=missing`, ...rows].join('\n');
}

// Keep statistics and units consistent in the text, Markdown and HTML tables.
export function heatmapStats({ channels }) {
  const ms = n => n == null ? '-' : `${n}ms`;
  return [
    ['Channel', 'P50', 'P95', 'P99', 'TTFT P95', 'Success', 'HTTP / outcome'],
    ...channels.map(ch => [
      ch.id, ms(ch.percentiles.p50), ms(ch.percentiles.p95), ms(ch.percentiles.p99), ms(ch.ttft.p95),
      ch.success_rate == null ? '-' : `${(ch.success_rate * 100).toFixed(1)}%`,
      Object.entries(ch.error_codes).map(([code, n]) => `${code}:${n}`).join(' ') || '-',
    ]),
  ];
}

export function formatHeatmapText(heatmap) {
  const rows = heatmapStats(heatmap);
  const widths = rows[0].map((_, i) => rows.reduce((n, row) => Math.max(n, row[i].length), 0));
  const table = rows.map(row => row.map((col, i) => col.padEnd(widths[i])).join('  ').trimEnd());
  return [formatHeatmapGrid(heatmap), '', ...table].join('\n') + '\n';
}
