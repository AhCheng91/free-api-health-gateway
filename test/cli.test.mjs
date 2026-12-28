/**
 * CLI smoke tests: `fahg probe`, `report` and `models` against the mock upstreams.
 * A tiny in-memory writable stream stands in for stdout/stderr.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.mjs';
import { FAKE_ENV, mockChannel, withMock } from './helpers.mjs';

/** Collect writes into a string; enough of a WritableStream for the CLI. */
function sink() {
  const chunks = [];
  return {
    write: (s) => {
      chunks.push(String(s));
      return true;
    },
    text: () => chunks.join(''),
  };
}

async function workspace(config, name = 'config.json') {
  const dir = mkdtempSync(join(tmpdir(), 'fahg-cli-'));
  const configPath = join(dir, name);
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { dir, configPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('probe prints a table, persists state and exits 0 when something is healthy', async (t) => {
  const { mock } = await withMock();
  const ws = await workspace({
    probe: { timeout_ms: 2000, concurrency: 4, interval_s: 300 },
    channels: [
      mockChannel('ok', { baseUrl: mock.baseUrl }),
      mockChannel('ratelimited', { baseUrl: mock.baseUrl }),
      mockChannel('broken', { baseUrl: mock.baseUrl }),
    ],
  });
  t.after(async () => {
    await mock.close();
    ws.cleanup();
  });

  const stdout = sink();
  const stderr = sink();
  const code = await runCli(['probe', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout, stderr, env: FAKE_ENV });

  assert.equal(code, 0);
  const out = stdout.text();
  assert.match(out, /^CHANNEL\s+STATUS\s+LATENCY\s+HTTP\s+LAST ERROR/m);
  assert.match(out, /ok\s+healthy\s+\d+ms\s+200/);
  assert.match(out, /ratelimited\s+cooldown/);
  assert.match(out, /broken\s+/);
  assert.doesNotMatch(out, /key-test/);
  assert.equal(stderr.text(), '');

  const state = JSON.parse(readFileSync(join(ws.dir, 'state.json'), 'utf8'));
  assert.equal(state.channels.ok.status, 'healthy');
  assert.equal(state.channels.ratelimited.status, 'cooldown');
});

test('probe --json emits machine-readable output and still hid es secrets', async (t) => {
  const { mock } = await withMock();
  const ws = await workspace({
    probe: { timeout_ms: 2000 },
    channels: [mockChannel('ok', { baseUrl: mock.baseUrl })],
  });
  t.after(async () => {
    await mock.close();
    ws.cleanup();
  });

  const stdout = sink();
  const code = await runCli(['probe', '--config', ws.configPath, '--state', join(ws.dir, 'state.json'), '--json'], { stdout, stderr: sink(), env: FAKE_ENV });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout.text());
  assert.equal(parsed.totals.healthy, 1);
  assert.doesNotMatch(stdout.text(), /key-test/);
});

test('probe exits 1 when no channel is healthy', async (t) => {
  const { mock } = await withMock();
  const ws = await workspace({
    probe: { timeout_ms: 2000 },
    channels: [mockChannel('ratelimited', { baseUrl: mock.baseUrl })],
  });
  t.after(async () => {
    await mock.close();
    ws.cleanup();
  });

  const code = await runCli(['probe', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout: sink(), stderr: sink(), env: FAKE_ENV });
  assert.equal(code, 1);
});

test('report renders markdown from saved state and models lists the catalog', async (t) => {
  const { mock } = await withMock();
  const ws = await workspace({
    probe: { timeout_ms: 2000 },
    channels: [
      mockChannel('ok', { baseUrl: mock.baseUrl, tier: 'coding' }),
      mockChannel('ratelimited', { baseUrl: mock.baseUrl }),
    ],
  });
  t.after(async () => {
    await mock.close();
    ws.cleanup();
  });

  await runCli(['probe', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout: sink(), stderr: sink(), env: FAKE_ENV });

  const md = sink();
  assert.equal(await runCli(['report', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout: md, stderr: sink(), env: FAKE_ENV }), 0);
  assert.match(md.text(), /# Free API Health Gateway Report/);
  assert.match(md.text(), /\| ok \| healthy \|/);
  assert.match(md.text(), /rate-limited/);

  const models = sink();
  assert.equal(await runCli(['models', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout: models, stderr: sink(), env: FAKE_ENV }), 0);
  assert.match(models.text(), /CHANNEL\s+MODEL\s+TIER/);
  assert.match(models.text(), /coding/);
});

test('a missing or invalid config fails with an actionable message', async () => {
  const stderr = sink();
  const code = await runCli(['probe', '--config', join(tmpdir(), 'fahg-absent', 'missing.json')], { stdout: sink(), stderr, env: {} });
  assert.equal(code, 1);
  assert.match(stderr.text(), /Config file not found/);

  const ws = await workspace({ channels: 'not-an-array' });
  try {
    const stderr2 = sink();
    const code2 = await runCli(['probe', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout: sink(), stderr: stderr2, env: {} });
    assert.equal(code2, 1);
    assert.match(stderr2.text(), /channels must be an array/);
  } finally {
    ws.cleanup();
  }
});

test('usage is printed for no arguments and unknown commands', async () => {
  const out = sink();
  assert.equal(await runCli([], { stdout: out, stderr: sink() }), 0);
  assert.match(out.text(), /fahg probe/);

  const err = sink();
  const ws = await workspace({ channels: [] });
  try {
    const code = await runCli(['frobnicate', '--config', ws.configPath, '--state', join(ws.dir, 'state.json')], { stdout: sink(), stderr: err, env: {} });
    assert.equal(code, 1);
    assert.match(err.text(), /Unknown command/);
  } finally {
    ws.cleanup();
  }
});
