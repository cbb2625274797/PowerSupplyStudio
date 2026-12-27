// node tests/rust-cli.bench.mjs <M5 host.exe> <M4 dp200.exe> <M5 dp200.exe> [rounds=9]
// Two identical, disposable --no-hardware hosts. The client and its private
// workspace differ; do not skip Windows identity or socket checks to time HTTP.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { verifyHost } from './fixtures/fake-atk-dp.mjs';

const [host, baseline, native, count = '9'] = process.argv.slice(2);
assert.ok(process.platform === 'win32' && !process.env.NODE_DEBUG && baseline && native && /^(?:[13579]|1[135])$/.test(count));
const root = mkdtempSync(join(tmpdir(), 'pss-cli-bench-'));
console.log('Retained:', root);
verifyHost(host);
const active = [];
async function prepare(label, source) {
  const cwd = join(root, label), backend = join(cwd, 'PowerSupplyStudio.exe'), client = join(cwd, 'skills/dp200-studio/bin/dp200.exe');
  mkdirSync(dirname(client), { recursive: true });
  copyFileSync(host, backend);
  copyFileSync(source, client);
  const { SystemRoot } = process.env;
  const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), TEMP: cwd, TMP: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
    USERPROFILE: cwd, HOME: cwd, PSS_OFFLINE_RUNTIME_DIR: join(cwd, 'registry') };
  const child = spawn(backend, ['--electron-host', '--no-hardware'], { cwd, env, windowsHide: true });
  const closed = once(child, 'close');
  active.push(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 8000);
    const status = await closed;
    clearTimeout(timer);
    assert.deepEqual(status, [0, null]);
    assert.ok(!existsSync(env.PSS_OFFLINE_RUNTIME_DIR) || !readdirSync(env.PSS_OFFLINE_RUNTIME_DIR).some(f => f.endsWith('.json')));
  });
  child.stderr.resume();
  const reader = createInterface({ input: child.stdout });
  const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(8000) });
  const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
  assert.ok(line.startsWith(prefix));
  const { token, instanceId } = JSON.parse(line.slice(prefix.length));
  assert.ok(/^[a-f0-9]{64}$/.test(token) && /^[a-f0-9]{32}$/.test(instanceId));
  const record = JSON.parse(readFileSync(join(env.PSS_OFFLINE_RUNTIME_DIR, instanceId + '.json'), 'utf8'));
  assert.equal(record.pid, child.pid);
  return { label, bytes: statSync(client).size, samples: {}, time(action) {
    const offline = action === '--help';
    const args = offline ? [action] : ['--instance', instanceId, action];
    const opts = { cwd, windowsHide: true, input: '', env: offline ? env : { ...env, DP200_API_TOKEN: token }, timeout: 25000 };
    const mark = performance.now();
    const result = spawnSync(client, args, opts);
    const ms = performance.now() - mark;
    assert.ok(result.status === 0 && !result.error && !result.stdout.includes(token) && !result.stderr.includes(token));
    if (offline) assert.ok(result.stdout.includes('inspect') && result.stdout.includes('--write'));
    else {
      const data = JSON.parse(result.stdout.toString('utf8'));
      assert.ok(data.sourceKind === 'none' && !data.isConnected && !data.hasTelemetry && data.outputOn === null);
      if (action === 'inspect') assert.ok(data.apiVersion === '1.4.0' && Object.keys(data).length === 5);
    }
    return +ms.toFixed(3);
  } };
}
try {
  const clients = [await prepare('M4', baseline), await prepare('M5', native)];
  for (let n = 0; n <= Number(count); n++) {
    for (const action of ['--help', 'inspect', 'state']) {
      for (const client of n % 2 ? clients : [...clients].reverse()) {
        const ms = client.time(action);
        if (n) (client.samples[action] ??= []).push(ms);
      }
    }
  }
  const summary = clients.map(({ label, bytes, samples }) => ({ label, bytes, samples,
    medians: Object.fromEntries(Object.entries(samples).map(([k, values]) => [k, [...values].sort((a, b) => a - b)[values.length >> 1]])) }));
  writeFileSync(join(root, 'timings.json'), JSON.stringify(summary, null, 2));
  console.log('Verified, ms:', JSON.stringify(summary));
} finally {
  await Promise.all(active.map(stop => stop()));
}
