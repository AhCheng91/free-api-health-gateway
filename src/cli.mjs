/**
 * Command-line interface for free-api-health-gateway (`fahg`).
 *
 * Subcommands:
 * - `fahg probe  [--config f] [--state f] [--json] [--out file]`
 * - `fahg serve  [--config f] [--state f] [--port n]`
 * - `fahg report [--config f] [--state f] [--format md|json] [--out file]`
 * - `fahg models [--config f] [--state f] [--json]`
 *
 * @module cli
 */

import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { loadConfig } from './config.mjs';
import { createGateway } from './gateway.mjs';
import { probeAll, tierOf } from './health.mjs';
import {
  buildReport,
  formatProbeTable,
  formatReportJson,
  formatReportMarkdown,
} from './report.mjs';
import { createProbeCycle, loadState, mergeProbe, saveState, syncStates } from './state.mjs';

const DEFAULT_CONFIG = 'config.json';
const DEFAULT_STATE = '.fahg-state.json';

const USAGE = `Usage:
  fahg probe  [--config <file>] [--state <file>] [--json] [--out <file>]
  fahg serve  [--config <file>] [--state <file>] [--port <n>] [--no-initial-probe]
  fahg report [--config <file>] [--state <file>] [--format md|json] [--out <file>]
  fahg models [--config <file>] [--state <file>] [--json]
`;

/**
 * Parse CLI arguments into command name and flags.
 * @param {string[]} argv Arguments after script name.
 * @returns {{command:string|null, flags:Record<string, string|boolean>}}
 */
export function parseArgs(argv) {
  const flags = {};
  let command = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const name = arg.slice(2).split('=')[0];
      if (!['config', 'state', 'json', 'format', 'out', 'port', 'no-initial-probe'].includes(name)) {
        throw new Error(`Unknown flag --${name}`);
      }
      if (Object.hasOwn(flags, name)) throw new Error(`Duplicate flag --${name}`);
      if (arg.endsWith('=') || (arg.includes('=') && ['json', 'no-initial-probe'].includes(name))) {
        throw new Error(`Invalid value for --${name}`);
      }
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (key === 'json' || key === 'no-initial-probe') {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (!next || next.startsWith('-')) {
            throw new Error(`Flag --${key} requires a value`);
          }
          flags[key] = next;
          i += 1;
        }
      }
      continue;
    }
    if (!command) {
      command = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  const commands = { json: ['probe', 'models'], format: ['report'], out: ['probe', 'report'],
    port: ['serve'], 'no-initial-probe': ['serve'] };
  for (const flag of Object.keys(flags)) {
    if (commands[flag] && !commands[flag].includes(command)) throw new Error(`Unexpected flag --${flag}`);
  }
  return { command, flags };
}

/**
 * Execute a CLI command and return the numeric process exit code.
 *
 * @param {string[]} argv CLI arguments (excluding node and script path).
 * @param {object} [io]
 * @param {NodeJS.WritableStream} [io.stdout=process.stdout]
 * @param {NodeJS.WritableStream} [io.stderr=process.stderr]
 * @param {Record<string,string|undefined>} [io.env=process.env]
 * @param {typeof fetch} [io.fetchImpl=fetch]
 * @param {() => number} [io.nowFn=Date.now]
 * @param {() => number} [io.rand=Math.random]
 * @returns {Promise<number>} Exit code (`0` success, `1` failure/no healthy channels).
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const nowFn = io.nowFn ?? Date.now;
  const rand = io.rand ?? Math.random;

  const logErr = (msg) => stderr.write(`${msg}\n`);

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    logErr(`Error: ${err.message}`);
    stderr.write(USAGE);
    return 1;
  }

  const { command, flags } = parsed;
  if (flags.help || !command) {
    stdout.write(USAGE);
    return 0;
  }

  if (!['probe', 'serve', 'models', 'report'].includes(command)) {
    logErr(`Unknown command: ${command}`);
    stderr.write(USAGE);
    return 1;
  }
  const configPath = typeof flags.config === 'string' ? flags.config : DEFAULT_CONFIG;
  const statePath = typeof flags.state === 'string' ? flags.state : DEFAULT_STATE;

  try {
    const config = loadConfig(configPath);
    if (command === 'probe') {
      return await runProbe({ config, statePath, flags, stdout, logErr, env, fetchImpl, nowFn, rand });
    }
    if (command === 'report') {
      return await runReport({ config, statePath, flags, stdout, logErr, env, nowFn });
    }
    if (command === 'models') {
      return await runModels({ config, statePath, flags, stdout, logErr, env });
    }
    if (command === 'serve') {
      return await runServe({ config, statePath, flags, stdout, logErr, env, fetchImpl, nowFn, rand });
    }
  } catch (err) {
    logErr(`Error: ${err.message}`);
    return 1;
  }
}

async function runProbe({ config, statePath, flags, stdout, logErr, env, fetchImpl, nowFn, rand }) {
  const loaded = loadState(statePath, logErr);
  const states = syncStates(config.channels, loaded, env);

  const results = await probeAll(config.channels, config.probe, { env, fetchImpl, nowFn });
  for (const ch of config.channels) {
    const res = results.get(ch.id);
    if (!res) continue;
    states[ch.id] = mergeProbe(
      states[ch.id],
      { ...res, is_probe: true, has_models: ch.models.length > 0 },
      config.policy,
      res.probed_at ?? nowFn(),
      rand,
    );
  }

  saveState(statePath, states);

  const now = nowFn();
  const output = flags.json
    ? `${formatReportJson(buildReport(config, states, now))}\n`
    : formatProbeTable(config, states);

  if (typeof flags.out === 'string') {
    writeFileSync(flags.out, output, 'utf8');
  }
  stdout.write(output);

  const anyHealthy = Object.values(states).some((s) => s.status === 'healthy');
  return anyHealthy ? 0 : 1;
}

function runReport({ config, statePath, flags, stdout, logErr, env, nowFn }) {
  const loaded = loadState(statePath, logErr);
  const states = syncStates(config.channels, loaded, env);
  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'md';
  if (format !== 'md' && format !== 'json') {
    logErr(`Error: --format must be "md" or "json", got ${JSON.stringify(format)}`);
    return 1;
  }

  const report = buildReport(config, states, nowFn());
  const output = format === 'json'
    ? `${formatReportJson(report)}\n`
    : formatReportMarkdown(report);

  if (typeof flags.out === 'string') {
    writeFileSync(flags.out, output, 'utf8');
  }
  stdout.write(output);
  return 0;
}

function runModels({ config, statePath, flags, stdout, logErr, env }) {
  const loaded = loadState(statePath, logErr);
  const states = syncStates(config.channels, loaded, env);

  const rows = [];
  for (const ch of config.channels) {
    const st = states[ch.id];
    if (st.status === 'unconfigured' || ch.models.length === 0) continue;
    for (const model of ch.models) {
      rows.push({
        channel: ch.id,
        model: model.id,
        tier: tierOf(model),
        context: model.context ?? null,
        tags: model.tags ?? [],
        status: st.status,
        latency_ms: st.latency_ms ?? null,
      });
    }
  }

  if (flags.json) {
    stdout.write(`${JSON.stringify({ models: rows }, null, 2)}\n`);
    return 0;
  }

  const headers = ['CHANNEL', 'MODEL', 'TIER', 'CONTEXT', 'STATUS', 'LATENCY', 'TAGS'];
  const tableRows = rows.map((r) => [
    r.channel,
    r.model,
    r.tier,
    r.context != null ? String(r.context) : '-',
    r.status,
    r.latency_ms != null ? `${r.latency_ms}ms` : '-',
    r.tags.length > 0 ? r.tags.join(',') : '-',
  ]);
  const widths = headers.map((h, i) => {
    let w = h.length;
    for (const row of tableRows) {
      if (i < headers.length - 1 && row[i].length > w) w = row[i].length;
    }
    return w;
  });
  const fmt = (cols) => cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  stdout.write(`${[fmt(headers), ...tableRows.map(fmt)].join('\n')}\n`);
  return 0;
}

async function runServe({ config, statePath, flags, stdout, logErr, env, fetchImpl, nowFn, rand }) {
  const effectiveConfig = { ...config };
  if (flags.port !== undefined) {
    const parsedPort = Number(flags.port);
    if (!/^\d+$/.test(flags.port) || !Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      logErr(`Error: --port must be an integer 0-65535, got ${JSON.stringify(flags.port)}`);
      return 1;
    }
    effectiveConfig.port = parsedPort;
  }

  const loaded = loadState(statePath, logErr);
  const states = syncStates(effectiveConfig.channels, loaded, env);

  const persist = () => {
    try {
      saveState(statePath, states);
    } catch (err) {
      logErr(`Warning: ${err.message}`);
    }
  };

  const trials = new Set();
  const runProbeCycle = createProbeCycle(effectiveConfig, states, { trials, persist, env, fetchImpl, nowFn, rand });

  if (!flags['no-initial-probe']) {
    await runProbeCycle();
  }

  const gw = createGateway({
    config: effectiveConfig,
    states,
    log: logErr,
    env,
    fetchImpl,
    nowFn,
    rand,
    trials,
    onStateChange: persist,
  });

  await once(gw.server, 'listening');
  const addr = gw.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : effectiveConfig.port;
  stdout.write(`fahg listening on http://${effectiveConfig.host}:${port}\n`);

  let intervalTimer = null;
  if (effectiveConfig.probe.interval_s > 0) {
    intervalTimer = setInterval(() => {
      runProbeCycle().catch((err) => logErr(`Background probe error: ${err.message}`));
    }, effectiveConfig.probe.interval_s * 1000);
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
  }

  await new Promise((resolve) => {
    const shutdown = () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      if (intervalTimer) clearInterval(intervalTimer);
      persist();
      gw.close().finally(resolve);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

  return 0;
}
