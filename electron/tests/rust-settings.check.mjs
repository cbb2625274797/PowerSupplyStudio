// Windows: node tests/rust-settings.check.mjs <current Rust host.exe> [older Rust host.exe]
// Normal settings lookup matters here. Each process gets a private profile and
// just a fresh fixture DLL with auto-connect disabled, never an installed SDK.
// Only the explicit monitor case opens the fake device; no output commands.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';

assert.equal(process.platform, 'win32');
assert.ok([3, 4].includes(process.argv.length));
const root = mkdtempSync(join(tmpdir(), 'pss-upgrade-'));
const sources = process.argv.slice(2).map(path => resolve(path));
const dll = fakeSdk();
const running = new Set();
const newFile = (file, data) => writeFileSync(file, data, { flag: 'wx' });
let phase = 'setup', requests = 0, processes = 0;
console.log('Settings upgrade evidence:', root);

function profile() {
  const home = mkdtempSync(join(root, 'profile-'));
  const legacy = join(home, 'PowerSupplyStudio');
  const local = join(home, 'PowerSupplyStudio-Rust');
  mkdirSync(legacy);
  mkdirSync(local);
  return { home, source: join(legacy, 'settings.json'), target: join(local, 'settings.rust.json'),
    registry: join(legacy, 'runtime') };
}

async function start(profile, previous = false) {
  const { home } = profile;
  const cwd = mkdtempSync(join(root, 'host-'));
  const exe = join(cwd, 'PowerSupplyStudio.exe');
  copyFileSync(sources[previous ? 1 : 0], exe);
  verifyHost(exe);
  copyFileSync(dll, join(cwd, 'AtkDpNative.dll'));
  newFile(join(cwd, 'manual'), '');
  const { SystemRoot } = process.env;
  const child = spawn(exe, ['--electron-host'], { cwd, windowsHide: true,
    env: { SystemRoot, PATH: join(SystemRoot, 'System32'), TEMP: home, TMP: home,
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home } });
  const closed = new Promise(resolve => child.once('close', resolve));
  const host = { child, closed, cwd };
  running.add(host);
  processes++;
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    closed.then(() => { throw Error('unexpected exit'); })]);
  const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
  assert.ok(line.startsWith(prefix));
  const { endpoint, token, settingsGuard, rustTools } = JSON.parse(line.slice(prefix.length));
  assert.ok(rustTools && (previous || settingsGuard === 1));
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(endpoint) && /^[0-9a-f]{64}$/.test(token));
  async function request(method, path, body, status = 200) {
    const headers = { Authorization: 'Bearer ' + token };
    if (method !== 'GET') {
      headers['Idempotency-Key'] = randomUUID();
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(new URL('/api/v1/' + path, endpoint), { method, headers,
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000), redirect: 'error' });
    requests++;
    const value = await res.json();
    assert.ok([status].flat().includes(res.status));
    if (res.status === 200 && method === 'POST') assert.equal(value.outcome, 'confirmed');
    return value;
  }
  const get = name => request('GET', name);
  for (let i = 0; ; i++) {
    const state = await get('state');
    assert.ok(!state.isConnected && state.sourceKind === 'none');
    if (!state.isScanning) break;
    assert.ok(i < 100);
    await delay(30);
  }
  return Object.assign(host, { request, get });
}

async function stop(host) {
  host.child.stdin.end('\n');
  const timer = setTimeout(() => host.child.kill(), 10000);
  const code = await host.closed;
  clearTimeout(timer);
  running.delete(host);
  assert.equal(code, 0);
  const events = readFileSync(join(host.cwd, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(events, ['fake-abi-1', 'scan', 'scan-close', ...(host.expectedTrace ?? [])]);
}

const preset = { name: '通道 A', voltage: 7.625, current: 0.825, enabled: true };
const refresh = { meterIndex: 0, waveIndex: 2 };
const timer = { totalSeconds: 7.5, outputOffAtEnd: true };
async function denied(host, code) {
  const before = await host.get('settings');
  const programs = await host.get('automation/programs');
  const rules = await host.get('trigger/config');
  for (const [method, route, body] of [['PUT', 'settings/presets/2', preset], ['PUT', 'settings/refresh', refresh],
    ['PUT', 'trigger/config', { ...rules, singleShot: !rules.singleShot }], ['PUT', 'automation/programs/timer', timer],
    ['POST', 'settings/save', {}]]) {
    const rejected = await host.request(method, route, body, 409);
    assert.equal(rejected.code, code);
  }
  assert.deepEqual(await host.get('settings'), before);
  assert.deepEqual(await host.get('trigger/config'), rules);
  assert.deepEqual(await host.get('automation/programs'), programs);
}

async function monitorConflict() {
  phase = 'guard before and after SDK refresh';
  const p = profile();
  const h = await start(p);
  const devices = await h.get('ble/devices');
  assert.ok(devices.length === 1 && devices[0].name === 'DP200 Offline');
  const session = await h.request('POST', 'ble/connect', { address: devices[0].address });
  assert.ok(session.state.isConnected && session.state.transport === 'BLE');
  const events = () => readFileSync(join(h.cwd, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  newFile(join(h.cwd, 'hold-refresh'), '');
  const paused = h.request('PUT', 'settings/refresh', refresh, 409);
  try {
    for (let n = 0; n < 300 && !events().includes('refreshing'); n++) await delay(10);
    assert.ok(events().includes('refreshing'));
    newFile(p.source, '{"WaveIndex":0}');
  } finally {
    newFile(join(h.cwd, 'continue-refresh'), '');
  }
  assert.equal((await paused).code, 'refresh_not_saved');
  assert.equal((await h.get('settings')).waveIndex, 2);
  const blocked = await h.request('PUT', 'settings/refresh', { ...refresh, waveIndex: 1 }, 409);
  assert.equal(blocked.code, 'settings_changed');
  assert.equal((await h.get('settings')).waveIndex, 2);
  const state = await h.get('state');
  assert.ok(state.isConnected && state.sessionId === session.sessionId);
  h.expectedTrace = ['open', 'start', 'stop', 'refreshing', 'start', 'stop', 'close'];
  await stop(h);
  assert.equal(readFileSync(p.source, 'utf8'), '{"WaveIndex":0}');
  assert.ok(!existsSync(p.target) && !readdirSync(join(p.home, 'PowerSupplyStudio-Rust')).some(n => n.endsWith('.tmp')));
  assert.deepEqual(readdirSync(p.registry), []);
}

async function monitorSaveFailure(retry) {
  phase = 'refresh rename failure with unchanged settings';
  const p = profile();
  const h = await start(p);
  const initial = await h.request('PUT', 'settings/refresh', { meterIndex: 2, waveIndex: 0 });
  const original = readFileSync(p.target);
  const [device] = await h.get('ble/devices');
  assert.equal(device.name, 'DP200 Offline');
  await h.request('POST', 'ble/connect', { address: device.address });
  // Windows permits reads but denies replacement of a read-only destination.
  chmodSync(p.target, 0o444);
  try {
    const result = await h.request('PUT', 'settings/refresh', refresh, 409);
    assert.equal(result.code, 'refresh_not_saved');
    assert.ok(readFileSync(p.target).equals(original));
  } finally {
    chmodSync(p.target, 0o666);
  }
  const indices = ({ meterIndex, waveIndex }) => ({ meterIndex, waveIndex });
  const rules = await h.get('trigger/config');
  rules.singleShot = !rules.singleShot;
  for (const [method, route, body] of [['POST', 'settings/save', {}], ['PUT', 'settings/presets/2', preset],
    ['PUT', 'trigger/config', rules], ['PUT', 'automation/programs/timer', timer]]) {
    await h.request(method, route, body);
    assert.deepEqual(indices(await h.get('settings')), refresh);
    assert.deepEqual(indices(JSON.parse(readFileSync(p.target, 'utf8'))), indices(initial));
  }
  if (retry) await h.request('PUT', 'settings/refresh', refresh);
  h.expectedTrace = ['open', 'start', 'stop', 'start', 'stop', 'close'];
  await stop(h);
  const reopened = await start(p);
  const settings = await reopened.get('settings');
  assert.deepEqual(indices(settings), retry ? refresh : indices(initial));
  assert.deepEqual(settings.presets[2], { index: 2, ...preset });
  assert.deepEqual(await reopened.get('trigger/config'), rules);
  assert.deepEqual((await reopened.get('automation/programs')).timer, timer);
  await stop(reopened);
}

async function check() {
  await monitorSaveFailure(false);
  await monitorSaveFailure(true);
  await monitorConflict();
  phase = 'managed import and restart';
  const p = profile();
  const old = Buffer.from('\uFEFF' + JSON.stringify({ VoltageSetpoint: 7.25, CurrentSetpoint: 0.5,
    MeterIndex: 1, WaveIndex: 0, CaptureRules: { MatchMode: 'Any', SingleShot: true, AutoSave: false,
      PreTriggerSeconds: 8.25, PostTriggerSeconds: 3.75, Conditions: [
        { Signal: 'Voltage', Comparison: 'GreaterThan', Threshold: 6.625 }] } }));
  newFile(p.source, old);
  const a = await start(p);
  assert.equal((await a.get('settings')).voltageSetpoint, 7.25);
  const condition = (await a.get('trigger/config')).conditions[0];
  assert.deepEqual(condition, { signal: 'Voltage', comparison: 'GreaterThan', threshold: 6.625,
    upperThreshold: 0, durationMilliseconds: 0, enabled: true });
  assert.ok(!existsSync(p.target));
  await a.request('PUT', 'settings/presets/2', preset);
  await a.request('PUT', 'automation/programs/timer', timer);
  await stop(a);
  const saved = readFileSync(p.target);
  const b = await start(p);
  const c = await start(p);
  const settings = await b.get('settings');
  assert.deepEqual(settings.presets[2], { index: 2, ...preset });
  assert.deepEqual((await c.get('automation/programs')).timer, timer);
  assert.deepEqual((await c.get('trigger/config')).conditions[0], condition);
  assert.ok(readFileSync(p.target).equals(saved));
  phase = 'two writers';
  const winner = await b.request('PUT', 'settings/refresh', refresh);
  const changed = readFileSync(p.target);
  assert.ok(!changed.equals(saved));
  await denied(c, 'settings_changed');
  assert.ok((await c.get('logs')).some(entry => entry.message.includes('未覆盖')));
  await stop(c);
  await stop(b);
  assert.ok(readFileSync(p.target).equals(changed) && readFileSync(p.source).equals(old));
  const d = await start(p);
  assert.deepEqual(await d.get('settings'), winner);
  await stop(d);
  assert.deepEqual(readdirSync(p.registry), []);
  phase = 'simultaneous saves';
  const pair = await Promise.all([start(p), start(p)]);
  const race = await Promise.all(pair.map((h, i) =>
    h.request('PUT', 'settings/presets/1', { ...preset, voltage: 8 + i }, [200, 409])));
  const wins = race.filter(r => r.presets);
  assert.equal(wins.length, 1);
  assert.ok(race.some(r => ['busy', 'settings_changed'].includes(r.code)));
  await Promise.all(pair.map(stop));
  const after = await start(p);
  assert.deepEqual(await after.get('settings'), wins[0]);
  await stop(after);
  assert.deepEqual(readdirSync(p.registry), []);
  phase = 'corrupt and ambiguous settings';
  for (const [location, bad] of [['target', '{broken'], ['source', '{"MeterIndex":2,"meterIndex":0}']]) {
    const broken = profile();
    newFile(broken[location], bad);
    const h = await start(broken);
    assert.ok((await h.get('logs')).some(row => row.message.includes('已阻止覆盖')));
    await denied(h, 'settings_unreadable');
    await stop(h);
    assert.equal(readFileSync(broken[location], 'utf8'), bad);
    if (location === 'source') assert.ok(!existsSync(broken.target));
    assert.deepEqual(readdirSync(broken.registry), []);
  }
  if (sources.length > 1) {
    phase = 'older Rust settings';
    const legacy = profile();
    const prior = await start(legacy, true);
    await prior.request('PUT', 'settings/presets/2', preset);
    await prior.request('PUT', 'automation/programs/timer', timer);
    const original = await prior.request('PUT', 'settings/refresh', refresh);
    await stop(prior);
    const bytes = readFileSync(legacy.target);
    const current = await start(legacy);
    assert.deepEqual(await current.get('settings'), original);
    assert.deepEqual((await current.get('automation/programs')).timer, timer);
    await stop(current);
    assert.ok(readFileSync(legacy.target).equals(bytes));
    assert.deepEqual(readdirSync(legacy.registry), []);
  }
}

try {
  await check();
  console.log('PASS: isolated settings,', processes, 'hosts,', requests, 'HTTP checks, previous host:', sources.length === 2);
} catch (error) {
  // Only report the location, not a response, bootstrap or fixture identifier.
  const line = error.stack?.match(/rust-settings[.]check[.]mjs:(\d+):/)?.[1];
  console.error('FAIL:', phase, line, error.name, requests);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([...running].map(stop));
}
