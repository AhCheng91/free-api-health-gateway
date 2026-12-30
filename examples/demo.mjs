// Use ephemeral ports and advance the injected clock instead of sleeping through cooldown.
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { startMockUpstreams } from '../test/mock-upstreams.mjs';
import { runCli } from '../src/cli.mjs';
import { loadConfig } from '../src/config.mjs';
import { createGateway } from '../src/gateway.mjs';
import { loadLedger } from '../src/state.mjs';

const config = loadConfig('examples/demo.config.json');
const dir = mkdtempSync('examples/demo-temp-');
const mock = await startMockUpstreams();
let gateway;
try {
  const env = {};
  config.port = 0;
  for (const ch of config.channels) {
    ch.base_url = mock.baseUrl + new URL(ch.base_url).pathname;
    env[ch.api_key_env] = 'key-demo-' + ch.id;
  }
  const path = dir + '/config.json';
  const state = dir + '/state.json';
  writeFileSync(path, JSON.stringify(config));
  console.log('1. Probe three local upstreams');
  if (await runCli(['probe', '--config', path, '--state', state], { env })) throw new Error('Probe failed');
  const { channels: states, history } = loadLedger(state);
  const now = Math.max(...Object.values(states).map(s => s.cooldown_until)) + 1;
  gateway = createGateway({ config, states, history, env, nowFn: () => now, log: console.log });
  await once(gateway.server, 'listening');
  const base = 'http://127.0.0.1:' + gateway.server.address().port;
  for (const [i, content] of ['Hello from the demo', 'Hello again'].entries()) {
    console.log(i ? '3. Repeat during cooldown' : '2. Send after probe cooldowns expire');
    const response = await fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content }] }),
    });
    if (!response.ok) throw new Error(await response.text());
    console.log((await response.json()).choices[0].message.content);
    for (const name of ['channel', 'model', 'attempts', 'outcome']) {
      console.log('x-fahg-' + name + ': ' + response.headers.get('x-fahg-' + name));
    }
  }
  console.log('4. Pool totals (including probes)');
  console.log(JSON.stringify((await (await fetch(base + '/stats')).json()).totals));
} finally {
  await gateway?.close();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
}
