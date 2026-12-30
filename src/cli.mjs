/**
 * Command-line interface for free-api-health-gateway (`fahg`).
 *
 * @module cli
 */

import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { evaluateAndDispatch } from './alerts.mjs';
import { buildHeatmap, formatHeatmapText } from './heatmap.mjs';
import { loadConfig } from './config.mjs';
import { createGateway } from './gateway.mjs';
import { probeAll, tierOf } from './health.mjs';
import {
  buildReport,
  formatProbeTable,
  formatReportHtml,
  formatReportJson,
  formatReportMarkdown,
} from './report.mjs';
import {
  appendHistory, createProbeCycle, loadHistory, loadLedger, loadState, mergeProbe, saveState,
  snapshotFromResults, syncStates,
} from './state.mjs';

const DEFAULT_CONFIG = 'config.json';
const DEFAULT_STATE = '.fahg-state.json';

const USAGE = `Usage:
  fahg probe   [--config <file>] [--state <file>] [--stream] [--json] [--out <file>]
  fahg serve   [--config <file>] [--state <file>] [--port <n>] [--no-initial-probe]
  fahg report  [--config <file>] [--state <file>] [--format md|json|html|text] [--out <file>]
  fahg heatmap [--config <file>] [--state <file>] [--json]
  fahg alerts  [--config <file>] [--state <file>] [--json] [--dry-run]
  fahg models  [--config <file>] [--state <file>] [--json]
`;

const BOOLEAN_FLAGS = ['json', 'no-initial-probe', 'stream', 'dry-run'];
const COMMAND_FLAGS = {
  json: ['probe', 'models', 'heatmap', 'alerts'],
  format: ['report'],
  out: ['probe', 'report'],
  port: ['serve'],
  'no-initial-probe': ['serve'],
  stream: ['probe'],
  'dry-run': ['alerts'],
};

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
      if (!['config', 'state'].includes(name) && !Object.hasOwn(COMMAND_FLAGS, name)) {
        throw new Error(`Unknown flag --${name}`);
      }
      if (Object.hasOwn(flags, name)) throw new Error(`Duplicate flag --${name}`);
      if (arg.endsWith('=') || (arg.includes('=') && BOOLEAN_FLAGS.includes(name))) {
        throw new Error(`Invalid value for --${name}`);
      }
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.includes(key)) {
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

  for (const flag of Object.keys(flags)) {
    if (COMMAND_FLAGS[flag] && !COMMAND_FLAGS[flag].includes(command)) throw new Error(`Unexpected flag --${flag}`);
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

  if (!['probe', 'serve', 'models', 'report', 'heatmap', 'alerts'].includes(command)) {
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
    if (command === 'heatmap') {
      const heatmap = buildHeatmap(config, loadHistory(statePath, logErr));
      stdout.write(flags.json ? `${JSON.stringify(heatmap, null, 2)}\n` : formatHeatmapText(heatmap));
      return 0;
    }
    if (command === 'alerts') {
      return await runAlerts({ config, statePath, flags, stdout, logErr, fetchImpl, nowFn });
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
  const { channels, history, alerts } = loadLedger(statePath, logErr);
  const states = syncStates(config.channels, channels, env);
  const probe = flags.stream ? { ...config.probe, stream: true } : config.probe;
  const results = await probeAll(config.channels, probe, { env, fetchImpl, nowFn });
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

  const now = nowFn();
  appendHistory(history, snapshotFromResults(results, now), config.probe.history_cycles);
  saveState(statePath, states, history, alerts);

  let output;
  if (flags.json) {
    const report = buildReport(config, states, now, history);
    // First-token and framing details are useful for this run only.
    for (const row of report.channels) {
      const result = results.get(row.id);
      if (result?.clean_end != null) row.stream = result;
    }
    output = `${formatReportJson(report)}\n`;
  } else {
    output = formatProbeTable(config, states);
  }

  if (typeof flags.out === 'string') {
    writeFileSync(flags.out, output, 'utf8');
  }
  stdout.write(output);

  const anyHealthy = Object.values(states).some((s) => s.status === 'healthy');
  return anyHealthy ? 0 : 1;
}

function runReport({ config, statePath, flags, stdout, logErr, env, nowFn }) {
  const { channels, history } = loadLedger(statePath, logErr);
  const states = syncStates(config.channels, channels, env);
  const format = typeof flags.format === 'string' ? flags.format.toLowerCase() : 'md';
  const formats = {
    md: formatReportMarkdown,
    json: report => `${formatReportJson(report)}\n`,
    html: formatReportHtml,
    text: report => formatHeatmapText(report.heatmap),
  };
  if (!Object.hasOwn(formats, format)) {
    logErr('Error: --format must be "md", "json", "html" or "text"');
    return 1;
  }
  const output = formats[format](buildReport(config, states, nowFn(), history));

  if (typeof flags.out === 'string') {
    writeFileSync(flags.out, output, 'utf8');
  }
  stdout.write(output);
  return 0;
}

async function runAlerts({ config, statePath, flags, stdout, logErr, fetchImpl, nowFn }) {
  if (!config.alerts.enabled) {
    stdout.write(flags.json ? '{"enabled":false,"message":"Alerts disabled."}\n' : 'Alerts disabled.\n');
    return 0;
  }

  if (flags['dry-run']) config.alerts.dry_run = true;
  const { channels, history, alerts } = loadLedger(statePath, logErr);
  const result = await evaluateAndDispatch({
    config, states: channels, history, alertState: alerts, now: nowFn(), fetchImpl,
  });
  saveState(statePath, channels, history, result.state);
  const { delivery } = result;
  if (flags.json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const group of ['triggered', 'resolved', 'suppressed']) {
      for (const event of result[group]) {
        stdout.write(`${group} [${event.severity}] ${event.message}\n`);
      }
    }
    stdout.write(`${result.active.length} active, ${delivery.delivered} delivered, ${delivery.skipped} skipped, ${delivery.failed} failed${delivery.dry_run ? ' (dry run)' : ''}\n`);
  }
  return delivery.failed ? 1 : 0;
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

  const { channels, history, alerts } = loadLedger(statePath, logErr);
  const states = syncStates(effectiveConfig.channels, channels, env);
  const historyLimit = effectiveConfig.probe.history_cycles;
  if (history.length > historyLimit) history.splice(0, history.length - historyLimit);

  const persist = () => {
    try {
      saveState(statePath, states, history, alerts);
    } catch (err) {
      logErr(`Warning: ${err.message}`);
    }
  };

  const deliveries = new Set();
  const checkAlerts = (rulesConfig = effectiveConfig) => {
    if (!rulesConfig.alerts.enabled) return persist();
    const pending = evaluateAndDispatch({
      config: rulesConfig, states, history, alertState: alerts, now: nowFn(), fetchImpl, log: logErr,
      onEvaluated({ state }) {
        // Live updates only touch streak rules. Full cycles also prune removed rules.
        if (rulesConfig === effectiveConfig) {
          for (const key of Object.keys(alerts)) delete alerts[key];
        }
        Object.assign(alerts, state);
        persist();
      },
    }).catch(() => logErr('Warning: alert processing failed.'));
    deliveries.add(pending);
    pending.finally(() => deliveries.delete(pending));
  };
  // Avoid recomputing window percentiles on the live request path.
  const streaks = effectiveConfig.alerts.rules.filter(rule => rule.type === 'consecutive_failures');
  const liveConfig = { ...effectiveConfig, alerts: { ...effectiveConfig.alerts, rules: streaks } };
  const trials = new Set();
  const runProbeCycle = createProbeCycle(effectiveConfig, states, {
    trials, persist: checkAlerts, history, historyLimit, env, fetchImpl, nowFn, rand,
  });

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
    history,
    alerts: effectiveConfig.alerts.enabled ? alerts : null,
    onStateChange: streaks.length ? () => checkAlerts(liveConfig) : persist,
  });

  await once(gw.server, 'listening');
  const addr = gw.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : effectiveConfig.port;
  stdout.write(`fahg listening on http://${effectiveConfig.host}:${port}\n`);

  let intervalTimer = null;
  let backgroundProbe = null;
  if (effectiveConfig.probe.interval_s > 0) {
    intervalTimer = setInterval(() => {
      if (backgroundProbe) return;
      backgroundProbe = runProbeCycle()
        .catch(err => logErr(`Background probe error: ${err.message}`))
        .finally(() => { backgroundProbe = null; });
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
  await backgroundProbe;
  await Promise.all(deliveries);

  return 0;
}
