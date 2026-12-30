import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { dispatchAlerts, evaluateAlerts, evaluateAndDispatch } from '../src/alerts.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { loadLedger, saveState } from '../src/state.mjs';
import { cliWorkspace, FAKE_ENV, mockChannel, withMock } from './helpers.mjs';

const url = 'http://127.0.0.1:9109/alerts';
const channels = [mockChannel('ok'), mockChannel('ok2')];
const streak = { id: 'down', type: 'consecutive_failures', threshold: 3, channel: 'ok', severity: 'critical' };
const settings = (rules = [streak], options = {}) => normalizeConfig({
  channels, alerts: { enabled: true, cooldown_s: 30, rules, ...options },
});
const config = settings();
const state = n => ({ ok: { consecutive_failures: n, last_error: FAKE_ENV.OK_KEY } });
const cycle = (at, properties = {}) => ({
  at, entries: { ok: { http: 200, outcome: 'ok', ok: true, latency_ms: 20, ttft_ms: null, ...properties } },
});
const evaluate = (n, now, alertState = {}) => evaluateAlerts({ config, states: state(n), now, alertState });
const events = evaluate(3, 0).triggered;

test('alert defaults are disabled and dry, while rule windows, cooldowns and severities inherit defaults', () => {
  assert.deepEqual(normalizeConfig({ channels }).alerts,
    { enabled: false, dry_run: true, cooldown_s: 300, webhook_url: null, rules: [] });
  const rule = { id: 'slow', channel: '*', type: 'ttft_ms', threshold: 120 };
  const cfg = normalizeConfig({ channels, probe: { history_cycles: 6 }, alerts: { cooldown_s: 10, rules: [rule] } });
  assert.deepEqual(cfg.alerts.rules[0], { ...rule, window_cycles: 6, severity: 'warning', cooldown_s: 10 });
});

test('alert config rejects invalid types, unknown fields, duplicate ids and unknown channels', () => {
  for (const alerts of [null, [], { enabled: 1 }, { dry_run: 'true' }, { cooldown_s: 0 },
    { rules: {} }, { bad: true }, { rules: [streak, streak] }, { rules: [null] }]) {
    assert.throws(() => normalizeConfig({ channels, alerts }), /alerts/);
  }
  for (const patch of [
    { invalid: true }, { id: 'Bad' }, { id: 'x:y' }, { id: 'constructor' }, { channel: 'missing' },
    { type: 'unknown' }, { severity: 'alert' }, { cooldown_s: -1 }, { window_cycles: 0 },
    { window_cycles: 25 }, { window_cycles: 1.1 }, { threshold: 0 }, { threshold: Infinity },
    { threshold: '3' }, { threshold: NaN },
  ]) assert.throws(() => settings([{ ...streak, ...patch }]), /alerts\.rules/);
});

test('webhook URLs accept only literal loopback HTTP hosts and reject userinfo without echoing input', () => {
  const withUser = new URL(url);
  withUser.username = 'user';
  withUser.password = FAKE_ENV.OK_KEY;
  const host = name => url.replace('127.0.0.1', name);
  for (const webhook_url of [host('example.com'), url.replace('http:', 'https:'), withUser.href,
    host('localhost.'), host('127.1'), host('@localhost'), host('localhost.invalid'), host('2130706433'),
    '', 123, 'invalid']) {
    assert.throws(() => settings([], { webhook_url }), err =>
      /webhook_url/.test(err.message) && !/key-test-|example\.com|:\/\//.test(err.message));
  }
  for (const webhook_url of [null, url, host('localhost'), host('[::1]')]) {
    assert.equal(settings([], { webhook_url }).alerts.webhook_url, webhook_url);
  }
});

test('consecutive failures fire inclusively with a complete generated event, without mutating inputs', () => {
  const input = { config, states: state(3), now: 0, alertState: {} };
  const copy = structuredClone(input);
  const result = evaluateAlerts(input);
  assert.deepEqual(input, copy);
  assert.equal(evaluate(2, 0).triggered.length, 0);
  assert.deepEqual(result.triggered, [{
    key: 'down:ok', rule_id: 'down', type: 'consecutive_failures', channel: 'ok', severity: 'critical',
    status: 'firing', at: new Date(0).toISOString(), value: 3, threshold: 3,
    message: 'down firing on ok (value 3, threshold 3).', cooldown_until: new Date(30000).toISOString(),
  }]);
  assert.deepEqual(result.active, result.triggered);
  assert.doesNotMatch(JSON.stringify(result), /key-test-/);
});

for (const [type, field] of [['p95_latency_ms', 'latency_ms'], ['ttft_ms', 'ttft_ms']]) {
  test(`${type} uses strict P95, excludes older cycles and ignores missing samples`, () => {
    const cfg = settings([{ ...streak, type, threshold: 100, window_cycles: 20 }]);
    const check = history => evaluateAlerts({ config: cfg, states: {}, history, now: 10 });
    assert.equal(check([]).triggered.length, 0);
    assert.equal(check([cycle(1, { [field]: null }), cycle(2, { [field]: NaN })]).triggered.length, 0);
    assert.equal(check([cycle(1, { [field]: 99 })]).triggered.length, 0);
    const history = [cycle(0, { [field]: 500 }), ...Array.from({ length: 19 }, (_, i) =>
      cycle(i + 1, { [field]: 100 })), cycle(20, { [field]: 600 })];
    assert.equal(check(history).triggered.length, 0);
    history.push(cycle(21, { [field]: 101 }));
    assert.equal(check(history).triggered[0].value, 101);
    const recovery = evaluateAlerts({ config: cfg, states: {}, history: [], now: 20, alertState: check(history).state });
    assert.equal(recovery.resolved[0].value, null);
  });
}

test('429 spikes count a matching outcome or HTTP status only once within the configured window', () => {
  const cfg = settings([{ ...streak, type: '429_spike', threshold: 2, window_cycles: 3 }]);
  const history = [
    cycle(1, { http: 429 }), cycle(2, { http: 429, outcome: 'rate_limited' }), cycle(3), cycle(4),
  ];
  const check = () => evaluateAlerts({ config: cfg, history, states: {}, now: 0 });
  assert.equal(check().triggered.length, 0);
  history[3] = cycle(4, { http: null, outcome: 'rate_limited' });
  assert.equal(check().triggered[0].value, 2);
});

test('wildcards expand per channel, each with independent firing and resolution', () => {
  const cfg = settings([{ ...streak, channel: '*' }]);
  const states = { ...state(3), ok2: { consecutive_failures: 4 }, removed: { consecutive_failures: 7 } };
  const result = evaluateAlerts({ config: cfg, states, now: 1 });
  assert.deepEqual(result.triggered.map(e => e.key), ['down:ok', 'down:ok2']);
  const next = evaluateAlerts({ config: cfg, states: state(4), now: 2, alertState: result.state });
  assert.equal(next.suppressed[0].channel, 'ok');
  assert.equal(next.resolved[0].channel, 'ok2');
  assert.equal(next.active.length, 1);
  assert.equal(result.state['down:ok2'].active, true);
});

test('cooldown suppresses until the exact boundary then reminds without changing the first firing', () => {
  const first = evaluate(3, 0);
  const waiting = evaluate(4, 29999, first.state);
  assert.equal(waiting.suppressed.length, 1);
  assert.equal(waiting.triggered.length, 0);
  assert.equal(waiting.active.length, 1);
  assert.equal(waiting.state['down:ok'].last_value, 4);
  const reminder = evaluate(5, 30000, waiting.state);
  assert.equal(reminder.triggered.length, 1);
  assert.deepEqual(reminder.state['down:ok'], {
    active: true, first_fired_at: 0, last_fired_at: 30000, last_value: 5,
  });
  assert.equal(evaluate(5, 31000, reminder.state).suppressed.length, 1);
});

test('recovery resolves immediately, a flapping condition waits inactive until cooldown expires', () => {
  const first = evaluate(3, 10);
  const recovery = evaluate(2, 20, first.state);
  assert.equal(recovery.active.length, 0);
  assert.equal(recovery.resolved[0].status, 'resolved');
  assert.equal(recovery.state['down:ok'].last_fired_at, 10);
  const relapse = evaluate(3, 30, recovery.state);
  assert.equal(relapse.suppressed.length, 1);
  assert.equal(relapse.active.length, 0);
  assert.equal(evaluate(0, 40, relapse.state).resolved.length, 0);
  const fresh = evaluate(3, 30010, relapse.state);
  assert.equal(fresh.triggered.length, 1);
  assert.equal(fresh.state['down:ok'].first_fired_at, 30010);
});

test('rule-specific cooldown overrides the global cooldown', () => {
  const cfg = settings([{ ...streak, cooldown_s: 1 }]);
  const result = evaluateAlerts({ config: cfg, states: state(5), now: 1000, alertState: evaluate(3, 0).state });
  assert.equal(result.triggered.length, 1);
  assert.equal(result.triggered[0].cooldown_until, new Date(2000).toISOString());
});

test('dry run and missing webhook log a skip per event and perform no I/O', async () => {
  const logs = [];
  let calls = 0;
  for (const options of [{ dry_run: true, webhook_url: url }, { dry_run: false, webhook_url: null }]) {
    const result = await dispatchAlerts(events, options, { fetchImpl() { calls++; }, log: s => logs.push(s) });
    assert.equal(result.skipped, 1);
    assert.equal(result.results[0].delivered, false);
    assert.equal(result.results[0].dry_run, options.dry_run);
    assert.ok(result.results[0].reason);
  }
  assert.equal(calls, 0);
  assert.equal(logs.length, 2);
});

test('a loopback webhook receives one JSON batch with the release version and no channel secrets', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ method: req.method, type: req.headers['content-type'], path: req.url, text });
    res.writeHead(202).end('accepted');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const webhook_url = `http://127.0.0.1:${server.address().port}/alerts`;
  const cfg = settings([{ ...streak, channel: '*' }], { dry_run: false, webhook_url });
  const states = { ...state(3), ok2: state(4).ok };
  const result = await evaluateAndDispatch({ config: cfg, states, now: 1 });
  assert.equal(requests.length, 1);
  const [{ method, type, path, text }] = requests;
  assert.deepEqual([method, type, path], ['POST', 'application/json', '/alerts']);
  assert.doesNotMatch(text, /key-test-|api_key_env|webhook_url/);
  assert.deepEqual(JSON.parse(text), { source: 'free-api-health-gateway', version: '0.3.0', events: result.triggered });
  assert.equal(result.delivery.delivered, 2);
  assert.equal(result.delivery.results[0].status, 202);
});

test('direct dispatch enforces the same loopback check, pins localhost and refuses redirects', async () => {
  const calls = [];
  const send = webhook_url => dispatchAlerts(events, { webhook_url, dry_run: false }, {
    fetchImpl(target, init) {
      calls.push({ target, init });
      return new Response(FAKE_ENV.OK_KEY, { status: 302, headers: { location: url } });
    },
  });
  assert.equal((await send(url.replace('127.0.0.1', 'example.com'))).failed, 1);
  assert.equal(calls.length, 0);
  const redirect = await send(url.replace('127.0.0.1', 'localhost'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, url);
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(redirect.failed, 1);
  assert.doesNotMatch(JSON.stringify(redirect), /key-test-/);
});

test('network exceptions and non-2xx responses generate safe failures without throwing', async () => {
  for (const fetchImpl of [() => { throw new Error(FAKE_ENV.OK_KEY); },
    () => new Response(FAKE_ENV.OK_KEY, { status: 503 })]) {
    const logs = [];
    const result = await dispatchAlerts(events, { dry_run: false, webhook_url: url },
      { fetchImpl, log: s => logs.push(s) });
    assert.equal(result.failed, 1);
    assert.equal(result.delivered, 0);
    assert.ok(result.results[0].error);
    assert.doesNotMatch(JSON.stringify({ result, logs }), /key-test-/);
  }
});

test('evaluateAndDispatch only delivers firing and resolution events, never suppressed events', async () => {
  const batches = [];
  const check = (n, now, alertState) => evaluateAndDispatch({
    states: state(n), now, alertState, config: settings([streak], { dry_run: false, webhook_url: url }),
    fetchImpl(_, init) { batches.push(JSON.parse(init.body).events); return new Response(null, { status: 204 }); },
  });
  const first = await check(3, 0);
  const repeat = await check(4, 1, first.state);
  await check(0, 2, repeat.state);
  assert.deepEqual(batches.map(batch => batch.map(e => e.status)), [['firing'], ['resolved']]);
});

test('alert state survives atomic persistence while unknown fields and unsafe identities are removed', t => {
  const { statePath } = cliWorkspace(t);
  const result = evaluate(3, 10);
  const unsafe = {
    'down:ok': { ...result.state['down:ok'], last_event: FAKE_ENV.OK_KEY },
    'rule:constructor': { active: true }, invalid: { message: FAKE_ENV.OK_KEY },
  };
  saveState(statePath, state(3), [cycle(1)], unsafe);
  assert.doesNotMatch(readFileSync(statePath, 'utf8'), /key-test-|constructor|last_event/);
  const ledger = loadLedger(statePath);
  assert.deepEqual(ledger.alerts, result.state);
  assert.equal(evaluate(3, 20, ledger.alerts).suppressed.length, 1);
  writeFileSync(statePath, JSON.stringify({ channels: {}, alerts: { 'down:ok': {
    active: true, last_fired_at: -1, first_fired_at: 'bad', last_value: FAKE_ENV.OK_KEY,
  } } }));
  assert.deepEqual(loadLedger(statePath).alerts['down:ok'],
    { active: false, last_fired_at: null, first_fired_at: null, last_value: null });
});

test('CLI alerts --json persists dry-run transitions, keeps history and suppresses repeat calls', async t => {
  const ws = cliWorkspace(t, settings([streak], { dry_run: false, webhook_url: url }));
  saveState(ws.statePath, state(3), [cycle(1)]);
  let calls = 0;
  const options = { env: {}, fetchImpl() { calls++; } };
  const first = await ws.run(['alerts', '--dry-run', '--json'], options);
  assert.equal(first.code, 0);
  assert.equal(first.stderr, '');
  const result = JSON.parse(first.stdout);
  assert.equal(result.triggered.length, 1);
  assert.equal(result.delivery.dry_run, true);
  const ledger = loadLedger(ws.statePath);
  assert.deepEqual(ledger.alerts, result.state);
  assert.deepEqual(ledger.history, [cycle(1)]);
  assert.equal(ledger.channels.ok.consecutive_failures, 3);
  const next = await ws.run(['alerts'], options);
  assert.equal(next.code, 0);
  assert.match(next.stdout, /suppressed \[critical\].*on ok/);
  assert.equal(calls, 0);
});

test('CLI reports disabled alerts and returns a failure code on delivery error without leaking details', async t => {
  const off = cliWorkspace(t, { channels });
  const disabled = await off.run(['alerts']);
  assert.equal(disabled.code, 0);
  assert.match(disabled.stdout, /alerts disabled/i);
  assert.equal(JSON.parse((await off.run(['alerts', '--json'])).stdout).enabled, false);
  const ws = cliWorkspace(t, settings([streak], { dry_run: false, webhook_url: url }));
  saveState(ws.statePath, state(3));
  const bad = await ws.run(['alerts', '--json'], { fetchImpl() { throw new Error(FAKE_ENV.OK_KEY); } });
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.stdout).delivery.failed, 1);
  assert.doesNotMatch(bad.stdout + bad.stderr, /key-test-/);
});

test('serve evaluates startup and live failures, persists the shared ledger and updates dashboard counts', async t => {
  const { mock } = await withMock();
  t.after(() => mock.close());
  const ws = cliWorkspace(t, {
    port: 0, probe: { interval_s: 0, stream: true },
    channels: ['ok', 'sse-ratelimited'].map(prefix => mockChannel(prefix, { baseUrl: mock.baseUrl })),
    alerts: { enabled: true, rules: [
      { ...streak, threshold: 1, channel: '*' },
      { id: 'quota', type: '429_spike', channel: '*', threshold: 1 },
    ] },
  });
  let listening;
  const ready = new Promise(resolve => { listening = resolve; });
  let live = false;
  const running = ws.run(['serve'], {
    stdout: { write(line) { listening(line.trim().split(' ').at(-1)); } },
    fetchImpl: (target, init) => live ? new Response(null, { status: 500 }) : fetch(target, init),
  });
  const base = await Promise.race([ready, running.then(() => { throw new Error('serve exited early'); })]);
  try {
    const start = loadLedger(ws.statePath);
    assert.equal(start.history.length, 1);
    assert.equal(start.history[0].entries.ok.ttft_ms, 0);
    assert.equal(start.alerts['down:sse-ratelimited'].active, true);
    assert.equal(start.alerts['quota:sse-ratelimited'].active, true);
    assert.match(await (await fetch(base + '/dashboard')).text(), /Active alerts<\/dt><dd>2/);
    live = true;
    const response = await fetch(base + '/v1/chat/completions', { method: 'POST', body: '{"model":"auto"}' });
    assert.equal(response.status, 502);
    assert.match(await (await fetch(base + '/dashboard')).text(), /Active alerts<\/dt><dd>3/);
    const current = loadLedger(ws.statePath);
    assert.equal(current.alerts['down:ok'].active, true);
    assert.deepEqual(current.alerts['quota:sse-ratelimited'], start.alerts['quota:sse-ratelimited']);
  } finally {
    process.emit('SIGTERM');
    const result = await running;
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.stderr, /key-test-/);
  }
  assert.equal(loadLedger(ws.statePath).history.length, 1);
});

test('manual probes keep alert cooldowns so the next alerts command can resolve a recovered channel', async t => {
  const ws = cliWorkspace(t, config);
  saveState(ws.statePath, state(3), [cycle(1)], evaluate(3, 90000).state);
  const probe = await ws.run(['probe'], { fetchImpl: () => new Response(null, { status: 200 }) });
  assert.equal(probe.code, 0);
  const result = JSON.parse((await ws.run(['alerts', '--json'])).stdout);
  assert.equal(result.resolved[0].key, 'down:ok');
  assert.equal(result.active.length, 0);
  const ledger = loadLedger(ws.statePath);
  assert.equal(ledger.alerts['down:ok'].last_fired_at, 90000);
  assert.equal(ledger.history.length, 2);
});
