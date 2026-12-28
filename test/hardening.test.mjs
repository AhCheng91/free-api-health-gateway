import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, normalizeConfig } from '../src/config.mjs';
import { runCli } from '../src/cli.mjs';
import { createGateway } from '../src/gateway.mjs';
import { computeCooldownSeconds, probeChannel, readErrorBody } from '../src/health.mjs';
import { buildReport } from '../src/report.mjs';
import { TokenBucket, orderCandidates } from '../src/selector.mjs';
import { createProbeCycle, loadState, mergeProbe, saveState, syncStates } from '../src/state.mjs';
import { mockChannel, withMock } from './helpers.mjs';

const key = 'key-demo-private';
const env = { OK_KEY: key, OK2_KEY: 'key-demo-backup' };
const configFor = (patch = {}) => normalizeConfig({ port: 0, channels: [mockChannel('ok')], ...patch });
const channel = patch => ({ ...mockChannel('ok'), ...patch });
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hardening-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.json');
}

for (const [name, bad] of [
  ['unknown root', { typo: 1 }],
  ['unknown probe field', { probe: { interval: 12 } }],
  ['unknown policy field', { policy: { limit: 1 } }],
  ['timer overflow', { probe: { timeout_ms: 2 ** 31 } }],
  ['embedded key', { channels: [channel({ api_key: key })] }],
  ['model typo', { channels: [channel({ models: [{ id: 'x', tag: 'json' }] })] }],
  ['model newline', { channels: [channel({ models: ['invalid\nid'] })] }],
  ['reserved id', { channels: [channel({ id: 'constructor' })] }],
  ['duplicates', { channels: [channel(), channel()] }],
  ['prototype field', JSON.parse('{"__proto__":{}}')],
  ['prototype header', { channels: [channel({ headers: JSON.parse('{"__proto__":"x"}') })] }],
  ['cookie', { channels: [channel({ headers: { Cookie: key } })] }],
  ['authorization', { channels: [channel({ headers: { AUTHORIZATION: key } })] }],
  ['provider key', { channels: [channel({ headers: { 'X-Goog-Api-Key': key } })] }],
  ['header split', { channels: [channel({ headers: { X: 'foo\r\nbar' } })] }],
  ...['file:///a', 'https:host', 'https://x/?key=' + key, 'https://x/#v', 'http://u:' + key + '@x',
    'http://x/invalid path'].map((url, i) => ['bad URL ' + i, { channels: [channel({ base_url: url })] }]),
]) test('rejects ' + name, () => {
  assert.throws(() => configFor(bad), err => !err.message.includes(key));
});

test('malformed config diagnostic omits the source text', t => {
  const file = workspace(t);
  writeFileSync(file, key);
  assert.throws(() => loadConfig(file), e => !e.message.includes(key) && /JSON/.test(e.message));
});

for (const outcome of ['rate_limited', 'server_error']) {
  test(outcome + ' jitter respects hard cap', () => {
    assert.equal(computeCooldownSeconds(outcome, { consecutive_429: 20, consecutive_server_errors: 20 },
      { cooldown_max_s: 90 }, () => 0.99), 90);
  });
}
test('small base still reaches cap after 31 doublings', () => {
  assert.equal(computeCooldownSeconds('timeout', { consecutive_failures: 42 },
    { cooldown_base_s: 0.001, cooldown_max_s: 1e7 }), 1e7);
});
test('fractional rate refills a whole token', () => {
  const bucket = new TokenBucket(0.5, { now: 0 });
  assert.equal(bucket.tryTake(0), true);
  assert.equal(bucket.tryTake(119999), false);
  assert.equal(bucket.tryTake(120000), true);
});
test('ties use least recent success then channel and model id', () => {
  const { channels } = configFor({ channels: [mockChannel('ok2'), channel({ models: ['z', 'a'] })] });
  const states = syncStates(channels, {}, env);
  for (const st of Object.values(states)) Object.assign(st, { status: 'healthy', last_ok_at: 100 });
  const ids = () => orderCandidates(channels, states).map(c => c.model.id);
  assert.deepEqual(ids(), ['a', 'z', 'ok2-model']);
  states.ok2.last_ok_at = 50;
  assert.deepEqual(ids(), ['ok2-model', 'a', 'z']);
});
test('exact ids still require context, tags and tier', () => {
  const { channels } = configFor();
  const states = { ok: { status: 'healthy' } };
  for (const need of [{ min_context: 32769 }, { tier: 'other' }, { vision: true }]) {
    assert.deepEqual(orderCandidates(channels, states, { model: 'ok-model', need }), []);
  }
});
test('state rejects invalid timestamps, arbitrary messages and prototype keys', t => {
  const file = workspace(t);
  writeFileSync(file, '{"channels":{"__proto__":{"status":"healthy"},"ok":{"status":"oops","last_ok_at":1e99,"last_probe_at":0,"last_error":"key-demo-private","breaker":{"state":"open"}}}}');
  const states = loadState(file);
  assert.deepEqual(Object.keys(states), ['ok']);
  assert.equal(Object.getPrototypeOf(states), Object.prototype);
  const [row] = buildReport(configFor(), states).channels;
  assert.equal(row.status, 'unknown');
  assert.equal(row.last_error, null);
  assert.equal(row.last_ok_at, null);
  assert.equal(row.last_probe_at, '1970-01-01T00:00:00.000Z');
  assert.equal(row.breaker, 'half_open');
});
test('partial state does not print file contents', t => {
  const file = workspace(t);
  writeFileSync(file, key);
  const logs = [];
  assert.deepEqual(loadState(file, x => logs.push(x)), {});
  assert.doesNotMatch(logs.join(), /key-demo/);
});
test('atomic save replaces a file privately and cleans up after failed rename', t => {
  const file = workspace(t);
  saveState(file, { ok: { total_ok: 6, last_error: key } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /key-demo/);
  const dir = join(file, '..');
  assert.throws(() => saveState(dir, {}), /Failed to save/);
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.equal(loadState(file).ok.total_ok, 6);
});
test('failure on an already open breaker cannot close it after threshold change', () => {
  const state = { breaker: { state: 'open', opened_at: 5, failures: 1 } };
  assert.equal(mergeProbe(state, { outcome: 'timeout' }, { breaker_threshold: 10 }, 10).breaker.state, 'open');
});
test('probe drops reflected credentials and disables redirects', async () => {
  let init;
  const result = await probeChannel(channel(), {}, { env, fetchImpl: async (_, options) => {
    init = options;
    return new Response(key, { status: 401 });
  } });
  assert.equal(init.redirect, 'error');
  assert.equal(result.status, 401);
  assert.doesNotMatch(JSON.stringify(result), /key-demo/);
});
test('overlapping checks skip busy cycles and preserve newer failures', async () => {
  const config = configFor();
  const states = syncStates(config.channels, {}, env);
  const gate = Promise.withResolvers();
  let calls = 0;
  const cycle = createProbeCycle(config, states, { env, trials: new Set(), persist() {}, fetchImpl: () => {
    calls++;
    return gate.promise;
  } });
  const pending = cycle();
  await cycle();
  states.ok = mergeProbe(states.ok, { outcome: 'rate_limited' });
  gate.resolve(new Response('ok'));
  await pending;
  await cycle();
  assert.equal(calls, 1);
  assert.equal(states.ok.status, 'cooldown');
});
test('large errors give a bounded fallback', async () => {
  assert.deepEqual(JSON.parse(await readErrorBody(new Response('x'.repeat(65537), { status: 400 }), key)),
    { error: { message: 'HTTP 400' } });
});
for (const args of [['probe', '--bogus=1'], ['serve', '--port='], ['serve', '--port', '--config'],
  ['report', '--json'], ['models', '--json=false'], ['probe', '--json', '--json'], ['wat']]) {
  test('CLI rejects ' + args.join(' '), async () => {
    let error = '';
    assert.equal(await runCli(args, { stderr: { write: s => { error += s; } } }), 1);
    assert.match(error, /flag|command|Invalid value/i);
    assert.doesNotMatch(error, /Config file/);
  });
}
test('invalid decimal port and unwritable report return exit 1', async t => {
  const file = workspace(t);
  writeFileSync(file, '{"channels":[]}');
  for (const args of [['serve', '--port=1e3'], ['report', '--out', join(file, 'x')]]) {
    assert.equal(await runCli([...args, '--config', file], { stderr: { write() {} } }), 1);
  }
});

async function start(t, fetchImpl, patch = {}) {
  const config = configFor(patch);
  const states = syncStates(config.channels, {}, env);
  for (const st of Object.values(states)) st.status = 'healthy';
  const logs = [];
  const gw = createGateway({ config, states, env, fetchImpl, log: m => logs.push(m) });
  await once(gw.server, 'listening');
  t.after(() => { gw.server.closeAllConnections(); return gw.close(); });
  const base = 'http://127.0.0.1:' + gw.server.address().port;
  const chat = (body = '{}', signal) => fetch(base + '/v1/chat/completions', { method: 'POST', body, signal });
  return { chat, states, base, logs };
}
test('wrong method gives 405 and Allow, query is ignored', async t => {
  const { base } = await start(t);
  const res = await fetch(base + '/v1/chat/completions?x');
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.equal((await fetch(base + '/stats?x')).status, 200);
});
test('10 MiB plus one byte gives 413', async t => {
  const { chat } = await start(t);
  const response = await chat(' '.repeat(10 * 1024 * 1024 + 1));
  assert.equal(response.status, 413);
  assert.match((await response.json()).error.message, /exceeds/);
});
test('malformed body hides input and object-valued model gives 400', async t => {
  const { chat } = await start(t);
  assert.doesNotMatch(await (await chat(key)).text(), /key-demo/);
  assert.equal((await chat('{"model":{}}')).status, 400);
});
test('only channel auth and provider payload fields go upstream', async t => {
  const { mock } = await withMock();
  t.after(() => mock.close());
  let captured;
  const { chat } = await start(t, (url, init) => { captured = init; return fetch(url, init); },
    { channels: [mockChannel('ok', { baseUrl: mock.baseUrl })] });
  assert.equal((await chat('{"context":10,"json":true,"tools":true,"vision":false,"need":{},"tier":"general"}')).status, 200);
  assert.equal(captured.headers.authorization, 'Bearer ' + key);
  assert.equal(captured.redirect, 'error');
  assert.deepEqual(JSON.parse(captured.body), { model: 'ok-model' });
});
test('reflected errors and content type stay out of headers, client, stats and logs', async t => {
  const { chat, base, logs } = await start(t, async () => new Response(JSON.stringify({ message: key }),
    { status: 400, headers: { 'content-type': 'application/json; x=' + key } }));
  const res = await chat();
  assert.equal(res.status, 400);
  assert.doesNotMatch([await res.text(), res.headers.get('content-type'), await (await fetch(base + '/stats')).text(), ...logs].join(), /key-demo/);
});
test('no second concurrent half-open trial', async t => {
  const gate = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const { chat, states } = await start(t, () => { ready.resolve(); return gate.promise; });
  states.ok.breaker.state = 'half_open';
  const first = chat();
  await ready.promise;
  const second = await chat();
  gate.resolve(new Response('ok'));
  assert.equal(second.status, 503);
  assert.equal(await (await first).text(), 'ok');
  assert.equal(states.ok.breaker.state, 'closed');
});
test('late success does not erase concurrent 429', async t => {
  const gate = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let calls = 0;
  const { chat, states } = await start(t, async () => {
    if (calls++) return new Response('', { status: 429 });
    ready.resolve();
    return gate.promise;
  });
  const first = chat();
  await ready.promise;
  assert.equal((await chat()).status, 502);
  gate.resolve(new Response('ok'));
  assert.equal(await (await first).text(), 'ok');
  assert.equal(states.ok.status, 'cooldown');
  assert.equal(states.ok.total_ok, 1);
});
const stream = source => new Response(new ReadableStream(source), { headers: { 'content-type': 'text/event-stream' } });
test('SSE split UTF-8 and CRLF marker stop at DONE even with trailing bytes', async t => {
  const prefix = 'data: "雪"\r\n\r\ndata: [DONE]\r\n\r\n';
  const { chat } = await start(t, async () => stream({ start(c) {
    for (const byte of Buffer.from(prefix.slice(0, -1))) c.enqueue(Uint8Array.of(byte));
    c.enqueue(Buffer.from('\nextra'));
    c.close();
  } }));
  assert.equal(await (await chat()).text(), prefix);
});
test('disconnect aborts upstream and leaves counters alone', { timeout: 3000 }, async t => {
  const aborted = Promise.withResolvers();
  const { chat, states } = await start(t, async (_, { signal }) => stream({ start(c) {
    c.enqueue(Buffer.from('data: hello\n\n'));
    signal.addEventListener('abort', () => { c.error(signal.reason); aborted.resolve(); });
  } }));
  const controller = new AbortController();
  const res = await chat('{}', controller.signal);
  await res.body.getReader().read();
  controller.abort();
  await aborted.promise;
  assert.equal(states.ok.total_ok + states.ok.total_failed, 0);
});
test('broken upstream stream counts as failure and is never replayed', async t => {
  let calls = 0;
  const { chat, states } = await start(t, async () => {
    calls++;
    return stream({ start(c) { c.error(new Error(key)); } });
  });
  await assert.rejects(async () => (await chat()).text());
  assert.equal(calls, 1);
  assert.equal(states.ok.total_failed, 1);
  assert.equal(states.ok.total_ok, 0);
});
