// node electron/tests/rust-cli-compat.check.mjs <win-unpacked> <dp200.exe> [--simulation-stress]
import { verifyHost } from './fixtures/fake-atk-dp.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const stress = process.argv[4] === '--simulation-stress';
assert.ok(process.platform === 'win32' && process.arch === 'x64' && process.argv.length === (stress ? 5 : 4));
const source = resolve(process.argv[2], 'resources/backend');
const managed = existsSync(join(source, 'PowerSupplyStudio.runtimeconfig.json'));
const kind = managed ? '.NET' : 'Rust';
const cwd = mkdtempSync(join(tmpdir(), managed ? 'pss-cli-net10-' : 'pss-cli-rust-'));
console.log('Offline', kind, 'compatibility:', cwd);
if (managed) {
  for (const file of readdirSync(source)) {
    if (/^(AtkDpNative\.dll|skills|licenses)$/i.test(file) || !/^(PowerSupplyStudio\.exe|.+\.(dll|json)|zh-Hans|zh-Hant)$/i.test(file)) continue;
    cpSync(join(source, file), join(cwd, file), { recursive: true, force: false });
  }
} else {
  const exe = join(cwd, 'PowerSupplyStudio.exe');
  copyFileSync(join(source, 'PowerSupplyStudio.exe'), exe);
  verifyHost(exe);
}
assert.ok(!existsSync(join(cwd, 'AtkDpNative.dll')));
const cli = join(cwd, 'skills/dp200-studio/bin/dp200.exe');
mkdirSync(dirname(cli), { recursive: true });
copyFileSync(resolve(process.argv[3]), cli);

const { SystemRoot } = process.env;
const registry = join(cwd, 'runtime');
mkdirSync(registry);
const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), TEMP: cwd, TMP: cwd, HOME: cwd,
  USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, PSS_OFFLINE_RUNTIME_DIR: registry };
const live = new Set();
let phase, count = 0;

async function start() {
  phase = 'bootstrap';
  const child = spawn(join(cwd, 'PowerSupplyStudio.exe'), ['--electron-host', '--no-hardware'],
    { cwd, env, windowsHide: true });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const host = { child, closed };
  live.add(host);
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(20000) });
  const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
  assert.ok(line.startsWith(prefix));
  const { instanceId, endpoint, token } = JSON.parse(line.slice(prefix.length));
  assert.ok(/^[a-f0-9]{32}$/.test(instanceId) && /^[a-f0-9]{64}$/i.test(token));
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(endpoint) && existsSync(join(registry, instanceId + '.json')));
  return Object.assign(host, { token, id: ['--instance', instanceId], url: ['--base-url', endpoint] });
}

async function stop(host) {
  host.child.stdin.end('\n');
  const timer = setTimeout(() => host.child.kill(), 8000);
  const code = await host.closed;
  clearTimeout(timer);
  live.delete(host);
  assert.equal(code, 0);
}

function run(host, args, select = host.id, rejection) {
  const write = args[0] === '--write';
  phase = [++count, select[0] ?? 'auto', args[write ? 1 : 0]].join(' ');
  const result = spawnSync(cli, [...select, ...args], { cwd, windowsHide: true, timeout: 20000,
    input: '', maxBuffer: 5 * 1024 * 1024, encoding: 'utf8', env: { ...env, DP200_API_TOKEN: host.token } });
  if (args[1] === 'output') phase += args.includes('--on') ? ' simulation-on' : ' simulation-off';
  phase += ' exit=' + result.status;
  if (result.status === 5 && result.stderr?.includes('independent readback')) phase += ' unconfirmed-readback';
  assert.ok(!result.error && result.status === (rejection ? 2 : 0));
  assert.ok(!result.stdout.includes(host.token) && !result.stderr.includes(host.token));
  if (rejection) {
    assert.ok(!result.stdout.trim() && result.stderr.includes(rejection));
    return;
  }
  // Each pretty-printed top-level document begins in column zero.
  const docs = result.stdout.trim().split(/\r?\n(?=[{\[])/).map(s => JSON.parse(s));
  assert.equal(docs.length, write ? 2 : 1);
  if (write) assert.equal(docs[0].action, 'write request preview');
  return docs.at(-1);
}

async function until(check) {
  const deadline = performance.now() + 12000;
  do {
    const result = check();
    if (result) return result;
    await delay(100);
  } while (performance.now() < deadline);
  assert.fail();
}

// Exercise read-after-write on either host, including stale display ticks on .NET.
// Stop on the first discrepancy. Never retry a write or load an SDK.
async function checkSimulatedOutput() {
  const host = await start();
  assert.equal(run(host, ['inspect']).sourceKind, 'none');
  const { sessionId } = run(host, ['--write', 'simulate-start']);
  const initial = await until(() => {
    const state = run(host, ['state']);
    return state.hasTelemetry && state;
  });
  assert.ok(initial.sourceKind === 'simulation' && initial.isSimulated && initial.sessionId === sessionId
    && !initial.isReplaying && initial.outputOn === false);
  for (let i = 0; i < 400; i++) {
    const enabled = i % 2 === 0;
    const receipt = run(host, ['--write', 'output', '--session', sessionId, enabled ? '--on' : '--off']);
    assert.ok(receipt.outcome === 'confirmed' && receipt.sessionId === sessionId && receipt.state.isSimulated
      && receipt.state.sourceKind === 'simulation' && receipt.state.outputOn === enabled);
  }
  assert.equal(run(host, ['state']).outputOn, false);
  console.log('Confirmed 400 alternating simulation output changes with CLI readback, no retry.');
}

async function check() {
  const a = await start(), b = await start();
  assert.notDeepEqual(a.id, b.id);
  run(a, ['inspect'], [], 'multiple instances');
  const read = (...args) => run(a, args);
  const write = (...args) => run(a, ['--write', ...args]);
  const inspect = read('inspect');
  assert.equal(inspect.sourceKind, 'none');
  assert.equal(read('openapi').info.version, inspect.apiVersion);
  run(a, ['unknown-command'], a.id, 'unknown action');
  run(a, ['simulate-start'], a.id, 'requires --write');

  const { sessionId } = write('simulate-start');
  const sid = ['--session', sessionId];
  await until(() => run(a, ['state'], a.url).hasTelemetry);
  assert.equal(run(b, ['state'], b.url).sourceKind, 'none');
  const timer = { totalSeconds: 73, outputOffAtEnd: true };
  write('automation-timer-update', '--program-json', JSON.stringify(timer));
  assert.deepEqual(read('automation-programs').timer, timer);
  const name = '离线 A 组';
  write('preset-update', '--index', '2', '--name', name, '--voltage', '5.125', '--current', '1', '--enabled', 'true');
  assert.equal(read('settings').presets[2].name, name);
  write('preset-apply', ...sid, '--index', '2');
  assert.equal(read('state').voltageSetpoint, 5.125);
  write('setpoints', ...sid, '--voltage', '5.25', '--current', '1');
  const state = read('state');
  assert.deepEqual([state.sourceKind, state.voltageSetpoint, state.currentSetpoint], ['simulation', 5.25, 1]);

  const rules = { ...read('trigger-config'), preTriggerSeconds: 0.05, postTriggerSeconds: 0.075,
    autoSave: false, singleShot: true, conditions: [{ signal: 'Current', comparison: 'GreaterThan',
      threshold: 0.15, upperThreshold: 0, durationMilliseconds: 10, enabled: true }] };
  write('trigger-config-update', '--rules-json', JSON.stringify(rules));
  write('record-start', ...sid);
  const started = performance.now();
  write('trigger-arm', ...sid);
  await delay(100);
  write('output', ...sid, '--on');
  const capture = await until(() => read('trigger-captures').find(c => c.isComplete));
  assert.equal(capture.sessionId, sessionId);
  const page = read('trigger-samples', '--capture-id', capture.id, '--cursor', String(capture.triggerIndex), '--limit', '1');
  assert.ok(page.total === capture.sampleCount && page.samples.length === 1 && page.samples[0].current > 0.15);
  await delay(Math.max(0, 3000 - (performance.now() - started)));
  write('output', ...sid, '--off');
  write('record-stop', ...sid);
  const files = read('replay-files');
  assert.ok(files.length === 1 && files[0].sizeBytes > 200);
  write('replay-start', '--file-name', files[0].fileName);
  assert.equal(read('state').sourceKind, 'replay');
  await until(() => read('samples', '--limit', '1').samples.length === 1);
  write('replay-stop');

  phase = 'stop first host';
  await stop(a);
  // Supply the surviving host's valid credential so an unintended fallback would succeed.
  for (const selector of [a.id, a.url]) run(b, ['state'], selector, 'no verified instance');
  assert.equal(run(b, ['inspect'], []).sourceKind, 'none');
  const restarted = await start();
  run(restarted, ['state'], a.id, 'no verified instance');
  assert.equal(run(restarted, ['state']).sourceKind, 'none');
}

try {
  if (stress) await checkSimulatedOutput(); else await check();
} catch {
  // Never emit bootstrap lines, arguments, child streams, or assertion/JSON diagnostics.
  console.error('FAIL:', phase);
  process.exitCode = 1;
} finally {
  const results = await Promise.allSettled([...live].map(stop));
  if (results.some(r => r.status === 'rejected') || readdirSync(registry).some(f => f.endsWith('.json'))) {
    console.error('FAIL: host shutdown or registration cleanup');
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log('PASS:', kind, 'offline host(s) + supplied CLI, commands:', count);
