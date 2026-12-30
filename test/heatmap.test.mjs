import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeConfig } from '../src/config.mjs';
import { createGateway } from '../src/gateway.mjs';
import { bucketOf, buildHeatmap, formatHeatmapText, LATENCY_BUCKETS, percentile } from '../src/heatmap.mjs';
import { buildReport, formatReportHtml, formatReportMarkdown } from '../src/report.mjs';
import {
  appendHistory, createProbeCycle, loadHistory, loadLedger, loadState, saveState, syncStates,
} from '../src/state.mjs';
import { cliWorkspace, FAKE_ENV, mockChannel } from './helpers.mjs';

const config = normalizeConfig({ port: 0, channels: [mockChannel('ok'), mockChannel('ok2')] });
const entry = (latency_ms, ttft_ms = null, http = 200, outcome = 'ok') =>
  ({ outcome, ok: outcome === 'ok', http, latency_ms, ttft_ms });
const history = [
  { at: 10, entries: { ok: entry(99, 4), removed: entry(12) } },
  { at: 20, entries: { ok2: entry(150, 11) } },
  { at: 30, entries: { ok: entry(5000, null, null, 'timeout') } },
  { at: 40, entries: { ok: entry(250, null, 429, 'rate_limited'), ok2: entry(750) } },
  { at: 50, entries: { ok: entry(1000, 8), ok2: entry(2000, 300, 500, 'server_error') } },
];
const heatmap = buildHeatmap(config, history);

test('latency thresholds are exclusive upper bounds with an unbounded final bucket', () => {
  assert.deepEqual(LATENCY_BUCKETS.bounds, [100, 250, 500, 1000, 2000, 5000]);
  assert.deepEqual([0, 99, 100, 101, 249, 250, 499, 500, 999, 1000, 1999, 2000, 4999, 5000, 9000]
    .map(n => bucketOf(n)), [0, 0, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]);
  assert.equal(bucketOf(12, [10, 12]), 2);
  assert.equal(bucketOf(null), null);
  assert.deepEqual(heatmap.buckets[6], { index: 6, label: '>=5s', max_ms: null });
});

test('nearest rank ignores nonfinite values without sorting input in place', () => {
  assert.equal(percentile([], 99), null);
  assert.equal(percentile([null, NaN, Infinity], 50), null);
  assert.equal(percentile([11], 95), 11);
  assert.equal(percentile([3, 1, 2], 50), 2);
  const values = [4, NaN, 1, 2, Infinity, 3];
  assert.equal(percentile(values, 50), 2);
  assert.equal(values[0], 4);
  assert.equal(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
});

test('the matrix aligns missing samples, excludes removed channels and counts each measured bucket', () => {
  assert.equal(heatmap.cycles, 5);
  assert.deepEqual(heatmap.window, { from: 10, to: 50 });
  assert.deepEqual(heatmap.channels.map(c => c.id), ['ok', 'ok2']);
  const [a, b] = heatmap.channels;
  assert.deepEqual(a.cells[0], { at: 10, bucket: 0, latency_ms: 99, ttft_ms: 4, ok: true, http: 200 });
  assert.equal(a.cells[1], null);
  assert.deepEqual(b.cells.map(c => c?.at), [undefined, 20, undefined, 40, 50]);
  assert.deepEqual(a.counts, [1, 0, 1, 0, 1, 0, 1]);
  assert.deepEqual(b.counts, [0, 1, 0, 1, 0, 1, 0]);
});

test('rates exclude gaps while latency and TTFT percentiles use independent sample sets', () => {
  const [a, b] = heatmap.channels;
  assert.deepEqual(a.percentiles, { p50: 250, p95: 5000, p99: 5000 });
  assert.deepEqual(a.ttft, { p50: 4, p95: 8, p99: 8, samples: 2 });
  assert.deepEqual([a.ok, a.failed, a.success_rate], [2, 2, 0.5]);
  assert.deepEqual(a.error_codes, { 200: 2, timeout: 1, 429: 1 });
  assert.equal(b.success_rate, 2 / 3);
  assert.deepEqual(b.error_codes, { 200: 2, 500: 1 });
});

test('missing latency still records a failed sample and no history produces null statistics', () => {
  const [a, b] = buildHeatmap(config, [
    { at: 1, entries: { ok: entry(null, null, null, 'network_error') } },
  ]).channels;
  assert.equal(a.cells[0].bucket, null);
  assert.equal(a.failed, 1);
  assert.deepEqual(a.error_codes, { network_error: 1 });
  assert.equal(b.success_rate, null);
  const report = buildReport(config, {}, 0);
  assert.equal(report.heatmap.cycles, 0);
  assert.deepEqual(report.heatmap.window, { from: null, to: null });
  assert.deepEqual(report.heatmap.channels[0].ttft, { samples: 0, p50: null, p95: null, p99: null });
  assert.doesNotMatch(formatReportMarkdown(report), /Latency heatmap/);
});

test('plain text aligns one digit per cycle and includes latency, TTFT, success and codes', () => {
  const text = formatHeatmapText(heatmap);
  assert.match(text, /^Legend: 0=<100ms .*6=>=5s/);
  assert.match(text, /^ok   0\.624$/m);
  assert.match(text, /^ok2  \.1\.35$/m);
  assert.match(text, /P50\s+P95\s+P99\s+TTFT P95/);
  assert.match(text, /250ms\s+5000ms\s+5000ms\s+8ms\s+50\.0%\s+200:2 429:1 timeout:1/);
  assert.doesNotMatch(text, /\x1b/);
});

test('appendHistory evicts in place and the current config can shrink an older report window', () => {
  const items = [];
  const shared = items;
  for (const cycle of history) appendHistory(items, cycle, 3);
  assert.deepEqual(shared, history.slice(-3));
  const short = buildHeatmap({ ...config, probe: { history_cycles: 2 } }, items);
  assert.deepEqual(short.window, { from: 40, to: 50 });
  assert.equal(items.length, 3);
});

test('scheduled probes record one snapshot per executed cycle, including gaps for skipped channels', async () => {
  const states = syncStates(config.channels, {}, FAKE_ENV);
  states.ok2.cooldown_until = 500;
  const snapshots = [];
  const saved = [];
  let clock = 10;
  let calls = 0;
  const cycle = createProbeCycle(config, states, {
    env: FAKE_ENV, history: snapshots, historyLimit: 2, nowFn: () => clock,
    fetchImpl() { calls++; return new Response(null, { status: 200 }); },
    persist() { saved.push(snapshots.at(-1).at); },
  });
  await Promise.all([cycle(), cycle()]);
  clock = 20;
  await cycle();
  clock = 600;
  await cycle();
  assert.deepEqual(saved, [10, 20, 600]);
  assert.equal(calls, 4);
  assert.deepEqual(snapshots, [
    { at: 20, entries: { ok: entry(0) } },
    { at: 600, entries: { ok: entry(0), ok2: entry(0) } },
  ]);
});

test('untrusted snapshots drop arbitrary text, invalid ids, timestamps, outcomes and out-of-range numbers', t => {
  const { statePath } = cliWorkspace(t);
  const bad = {
    version: 1, channels: {},
    history: [null, { at: -2, entries: {} }, { at: 0, entries: [] }, { at: 1e90, entries: {} },
      { at: 5, entries: {
        ok: { ...entry(-1, 1e90, 999), ok: false, raw: FAKE_ENV.OK_KEY },
        'bad id': entry(90), constructor: entry(90), b: { outcome: FAKE_ENV.OK_KEY },
        c: { outcome: 'timeout', latency_ms: '40', http: 429.5 },
      } }, { at: 1, entries: {}, error: FAKE_ENV.OK_KEY }],
  };
  writeFileSync(statePath, JSON.stringify(bad));
  assert.deepEqual(loadHistory(statePath), [
    { at: 1, entries: {} },
    { at: 5, entries: { ok: entry(null, null, null), c: entry(null, null, null, 'timeout') } },
  ]);
  saveState(statePath, {}, bad.history);
  assert.doesNotMatch(readFileSync(statePath, 'utf8'), /key-test-|constructor|bad id/);
});

test('loadLedger and channel-only readers interoperate with bare maps, v1 files and optional history', t => {
  const { statePath } = cliWorkspace(t);
  const channels = { ok: { status: 'healthy', total_ok: 4 } };
  for (const raw of [channels, { version: 1, channels }]) {
    writeFileSync(statePath, JSON.stringify(raw));
    const ledger = loadLedger(statePath);
    assert.equal(ledger.channels.ok.total_ok, 4);
    assert.equal(ledger.channels.ok.ttft_ms, null);
    assert.deepEqual(ledger, { channels: loadState(statePath), history: [], alerts: {} });
  }
  saveState(statePath, channels, history);
  assert.deepEqual(loadHistory(statePath), history);
  assert.deepEqual(Object.keys(loadState(statePath)), ['ok']);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).version, 1);
});

test('missing and corrupt ledger files yield safe empty state and omit file contents from warnings', t => {
  const { statePath } = cliWorkspace(t);
  const empty = { channels: {}, history: [], alerts: {} };
  assert.deepEqual(loadLedger(statePath), empty);
  writeFileSync(statePath, FAKE_ENV.OK_KEY);
  const logs = [];
  assert.deepEqual(loadLedger(statePath, s => logs.push(s)), empty);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /key-test-/);
});

test('Markdown appends the grid and statistics after the existing channel table', () => {
  const report = buildReport(config, { ok: { status: 'healthy', ttft_ms: 3 } }, 123, history);
  const md = formatReportMarkdown(report);
  assert.equal(report.channels[0].ttft_ms, 3);
  assert.match(md, /^# Free API Health Gateway Report/);
  assert.ok(md.indexOf('## Latency heatmap') > md.indexOf('| ok | healthy |'));
  assert.match(md, /```text\nLegend:[\s\S]+0\.624[\s\S]+```/);
  assert.match(md, /\| ok \| 250ms \| 5000ms \| 5000ms \| 8ms \| 50\.0% \| 200:2 429:1 timeout:1 \|/);
});

test('HTML escapes every field and renders a static, self-contained grid with latency tooltips', () => {
  const report = buildReport(config, {}, 0, history);
  report.channels[0].label = '<script>"bad" & bad</script>';
  report.channels[0].id = "id'<>";
  report.channels[0].last_error = '<img src=x>';
  const html = formatReportHtml(report);
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /&lt;script&gt;&quot;bad&quot; &amp; bad&lt;\/script&gt;/);
  assert.match(html, /id&#39;&lt;&gt;/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.match(html, /class="b6" title="[^"]*5000ms/);
  assert.match(html, /TTFT P95/);
  assert.doesNotMatch(html, /<script|<img|<link|href=|http-equiv|url\(/i);
});

test('CLI heatmap JSON and text match the saved window and report --format text', async t => {
  const ws = cliWorkspace(t, config);
  saveState(ws.statePath, {}, history);
  const json = await ws.run(['heatmap', '--json']);
  assert.equal(json.code, 0);
  assert.deepEqual(JSON.parse(json.stdout), heatmap);
  const text = await ws.run(['heatmap']);
  assert.equal(text.stdout, formatHeatmapText(heatmap));
  assert.equal((await ws.run(['report', '--format', 'text'])).stdout, text.stdout);
  assert.deepEqual(JSON.parse((await ws.run(['report', '--format=json'])).stdout).heatmap, heatmap);
});

test('CLI HTML exports the same document to stdout and disk and rejects unsupported formats', async t => {
  const ws = cliWorkspace(t, config);
  saveState(ws.statePath, {}, history);
  const path = join(ws.dir, 'report.html');
  const html = await ws.run(['report', '--format', 'html', '--out', path]);
  assert.equal(html.code, 0);
  assert.match(html.stdout, /Latency heatmap/);
  assert.equal(html.stdout, readFileSync(path, 'utf8'));
  const bad = await ws.run(['report', '--format', 'csv']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--format/);
});

test('CLI keeps new flags scoped and rejects values supplied to switches', async t => {
  const ws = cliWorkspace(t, config);
  for (const args of [['heatmap', '--out=x'], ['report', '--stream'], ['serve', '--stream'],
    ['probe', '--stream=true'], ['alerts', '--dry-run=false'], ['probe', '--dry-run'], ['models', '--dry-run']]) {
    const result = await ws.run(args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /flag|Invalid value/i);
  }
});

test('dashboard and stats share live history, enforce methods and leave the root alone', async t => {
  const channels = [mockChannel('ok', { extra: { label: '<script>alert(1)</script>' } })];
  const snapshots = [];
  const gateway = createGateway({
    config: { ...config, channels }, states: syncStates(channels, {}, FAKE_ENV),
    history: snapshots, nowFn: () => 50, env: FAKE_ENV,
  });
  t.after(() => gateway.close());
  await once(gateway.server, 'listening');
  const base = 'http://127.0.0.1:' + gateway.server.address().port;
  snapshots.push(...history);
  const res = await fetch(base + '/dashboard');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  const html = await res.text();
  assert.match(html, /<meta http-equiv="refresh" content="15">/);
  assert.match(html, /Latency heatmap/);
  assert.match(html, /class="b6"/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|key-test-/);
  const stats = await (await fetch(base + '/stats')).json();
  assert.equal(stats.heatmap.cycles, 5);
  assert.deepEqual(stats.heatmap.channels[0].cells, heatmap.channels[0].cells);
  const bad = await fetch(base + '/dashboard', { method: 'POST' });
  assert.equal(bad.status, 405);
  assert.equal(bad.headers.get('allow'), 'GET');
  assert.equal((await fetch(base + '/')).status, 404);
});

test('the 500-cycle maximum and chronological order hold on disk and after a clock correction', t => {
  const { statePath } = cliWorkspace(t);
  const snapshots = Array.from({ length: 502 }, (_, at) => ({ at, entries: { ok: entry(at) } }));
  saveState(statePath, {}, snapshots);
  const loaded = loadHistory(statePath);
  assert.equal(loaded.length, 500);
  assert.equal(loaded[0].at, 2);
  appendHistory(loaded, { at: 499.5, entries: {} }, 500);
  assert.equal(loaded.length, 500);
  assert.equal(loaded[0].at, 3);
  assert.deepEqual(loaded.slice(-4).map(s => s.at), [499, 499.5, 500, 501]);
  saveState(statePath, {}, loaded);
  assert.deepEqual(loadHistory(statePath), loaded);
});
