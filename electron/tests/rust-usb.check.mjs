// Windows x64 + MSVC: node electron/tests/rust-usb.check.mjs <host.exe> <dp200.exe>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';

const args = process.argv.slice(2).map(p => resolve(p));
assert.equal(process.platform, 'win32');
assert.ok(args.length === 2 && args.every(p => /^[a-z]:[\\/].+\.exe$/i.test(p)));
const cwd = mkdtempSync(join(tmpdir(), 'pss-usb-'));
console.log('Offline USB evidence:', cwd);
const report = row => appendFileSync(join(cwd, 'checks.jsonl'), JSON.stringify(row) + '\n');
const host = join(cwd, 'PowerSupplyStudio.exe');
const cli = join(cwd, 'skills/dp200-studio/bin/dp200.exe');
const marker = 'pss-fake-usb-abi1-m5';
const dll = join(cwd, 'AtkDpNative.dll');
const { SystemRoot } = process.env;
const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), LOCALAPPDATA: cwd, APPDATA: cwd,
  USERPROFILE: cwd, HOME: cwd, TEMP: cwd, TMP: cwd };
const build = { ...env };
for (const k of ['ProgramFiles(x86)', 'ProgramFiles', 'ProgramW6432', 'ProgramData', 'ComSpec',
  'SystemDrive', 'windir', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'OS']) build[k] = process.env[k];
process.env = build;
mkdirSync(dirname(cli), { recursive: true });
copyFileSync(args[0], host);
verifyHost(host);
copyFileSync(args[1], cli);
const pe = readFileSync(cli);
const offset = pe.readUInt32LE(0x3c);
assert.ok(pe.readUInt16LE(0) === 0x5a4d && pe.readUInt32LE(offset) === 0x4550 &&
  pe.readUInt16LE(offset + 4) === 0x8664 && !(pe.readUInt16LE(offset + 22) & 0x2000) &&
  ['rustc', '--instance', 'DP200_API_TOKEN', 'dp200-preset-update'].every(s => pe.includes(s)));
const built = fakeSdk('usb');
copyFileSync(built, dll);
assert.deepEqual(readdirSync(cwd).filter(n => /\.dll$/i.test(n)), ['AtkDpNative.dll']);
const bytes = readFileSync(dll);
assert.ok(bytes.includes(marker) && bytes.equals(readFileSync(built)));

const usb = 'DP200 · USB HID';
const actions = new Set();
let phase = 'bootstrap', count = 0;
const child = spawn(host, ['--electron-host'], { cwd, env, windowsHide: true });
const exit = once(child, 'close');
child.stdin.on('error', () => {});
child.stderr.resume();
const lines = createInterface({ input: child.stdout });
async function suite() {
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
  const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
  assert.ok(line.startsWith(prefix));
  const { endpoint, instanceId, token } = JSON.parse(line.slice(prefix.length));
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(endpoint) && /^[a-f0-9]{64}$/i.test(token));
  assert.match(instanceId, /^[a-f0-9]{32}$/);
  const record = JSON.parse(readFileSync(join(cwd, 'PowerSupplyStudio/runtime', instanceId + '.json'), 'utf8'));
  assert.equal(record.pid, child.pid);
  assert.equal(record.port, Number(new URL(endpoint).port));

  function run(args, expected = 0) {
    const action = args[0] === '--write' ? args[1] : args[0];
    phase = ++count + ' ' + action;
    const result = spawnSync(cli, ['--instance', instanceId, ...args], { cwd, windowsHide: true,
      timeout: 25000, input: '', env: { ...env, DP200_API_TOKEN: token } });
    report({ phase, expected, exit: result.status });
    assert.ifError(result.error);
    assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token));
    assert.equal(result.status, expected, phase);
    if (!expected) actions.add(action);
    else {
      assert.ok(result.stderr.includes('HTTP 409: operation_unconfirmed') && result.stderr.includes('do not retry'));
      report({ phase, code: 'operation_unconfirmed', status: 409 });
    }
    // Each pretty-printed top-level object starts at column zero.
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
    return raw.trim().split(/\n(?=\{)/).map(s => JSON.parse(s));
  }
  function read(...args) {
    const docs = run(args);
    assert.equal(docs.length, 1);
    return docs[0];
  }
  function write(args, route, body, expected = 0) {
    const docs = run(['--write', ...args], expected);
    assert.equal(docs.length, expected ? 1 : 2);
    const [method, path] = route.split(' ');
    const selection = args[0] === 'ble-connect' ? { selectionMode: 'device-name', selectedDeviceName: usb } : {};
    assert.deepEqual(docs[0], { action: 'write request preview', method, path: '/api/v1/' + path, body, ...selection });
    const result = docs[1];
    if (!expected) {
      assert.equal(result.outcome, 'confirmed');
      assert.ok(result.operationId && result.state);
      if (body.expectedSessionId) assert.equal(result.sessionId, body.expectedSessionId);
    }
    return result;
  }
  const end = performance.now() + 8000;
  while (read('state').isScanning) {
    assert.ok(performance.now() < end);
    await delay(50);
  }
  assert.ok(readFileSync(join(cwd, 'usb-events.txt'), 'utf8').startsWith(marker));
  const sessions = new Set();
  for (const name of ['BenchUSB', 'Reject', 'Mismatch']) {
    assert.equal(write(['scan-start'], 'POST ble/scan/start', {}).state.isScanning, true);
    assert.equal(write(['scan-stop'], 'POST ble/scan/stop', {}).state.isScanning, false);
    const devices = read('devices');
    assert.deepEqual(devices.map(d => d.name), [usb]);
    const { state, sessionId } = write(['ble-connect', '--device-name', usb], 'POST ble/connect',
      { address: '[masked BLE address]' });
    assert.equal(state.transport, 'USB HID');
    assert.equal(state.sourceKind, 'hardware');
    // The connection receipt may precede the first valid monitor frame.
    const deadline = performance.now() + 8000;
    let live = state;
    while (!live.hasTelemetry) {
      assert.ok(performance.now() < deadline);
      await delay(50);
      live = read('state');
    }
    assert.equal(live.sessionId, sessionId);
    assert.equal(live.outputOn, false);
    assert.match(sessionId, /^[a-f0-9]{32}$/);
    assert.ok(!sessions.has(sessionId));
    sessions.add(sessionId);
    const sid = ['--session', sessionId];
    const body = { expectedSessionId: sessionId };
    function edit(command, route, snapshot, flags, fields, expected = 0) {
      assert.equal(snapshot.sessionId, sessionId);
      assert.match(snapshot.revision, /^[a-f0-9]{32}$/);
      return write([command, ...sid, '--revision', snapshot.revision, ...flags], route,
        { ...body, expectedRevision: snapshot.revision, ...fields }, expected);
    }
    const before = read('dp200-bluetooth-name', ...sid);
    // An uncertain write locks this session; only inspect and disconnect afterward.
    const success = name === 'BenchUSB';
    assert.equal(before.name, success ? 'Bench' : 'BenchUSB');
    const rename = edit('dp200-bluetooth-name-update', 'PUT dp200/bluetooth-name', before,
      ['--name', name], { name }, success ? 0 : 3);
    if (success) {
      assert.equal(rename.name, name);
      const settings = read('dp200-settings', ...sid);
      assert.equal(settings.settings.volumeLevel, 0);
      const changed = edit('dp200-settings-update', 'PUT dp200/settings', settings,
        ['--volume-level', '2'], { patch: { volumeLevel: 2 } });
      assert.deepEqual(changed.settings, { ...settings.settings, volumeLevel: 2 });
      const presets = read('dp200-presets', ...sid);
      assert.equal(presets.activeIndex, 0);
      assert.equal(presets.groups[2].setMillivolts, 5000);
      const edited = edit('dp200-preset-update', 'PUT dp200/presets', presets,
        ['--index', '2', '--set-millivolts', '6250'], { index: 2, patch: { setMillivolts: 6250 } });
      presets.groups[2].setMillivolts = 6250;
      assert.deepEqual(edited.groups, presets.groups);
      assert.equal(edited.activeIndex, 0);
      const fresh = read('dp200-presets', ...sid);
      assert.notEqual(fresh.revision, presets.revision);
      assert.deepEqual(fresh.groups, edited.groups);
      const selected = edit('dp200-preset-select', 'POST dp200/presets/2/select', fresh, ['--index', '2'], {});
      assert.equal(selected.activeIndex, 2);
      assert.deepEqual(selected.groups, edited.groups);
      assert.equal(selected.state.voltageSetpoint, 6.25);
      assert.equal(selected.state.outputOn, false);
      function counters() {
        const { workSeconds, capacityAh, energyWh } = read('latest').sample;
        return [workSeconds, capacityAh, energyWh];
      }
      assert.deepEqual(counters(), [60, 0.01, 0.05]);
      const cleared = write(['dp200-statistics-clear', ...sid], 'POST dp200/statistics/clear', body);
      assert.equal(cleared.state.outputOn, false);
      assert.deepEqual(counters(), [0, 0, 0]);
      report({ statistics: 'confirmed', before: [60, 0.01, 0.05], after: [0, 0, 0] });
    } else {
      const uncertain = read('state');
      assert.equal(uncertain.controlSurface, 'none');
      assert.equal(uncertain.writeUnconfirmed, true);
      assert.equal(uncertain.writeVerificationPending, false);
      assert.equal(uncertain.fault, null);
      assert.equal(read('dp200-bluetooth-name', ...sid).name, before.name);
    }
    const closed = write(['ble-disconnect', ...sid], 'POST ble/disconnect', body);
    assert.equal(closed.state.isConnected, false);
    assert.equal(read('state').sourceKind, 'none');
  }
}

function verifyCalls() {
  const events = readFileSync(join(cwd, 'usb-events.txt'), 'utf8').trim().split(/\r?\n/);
  const scan = ['discover', 'scan', 'scan-close'];
  const open = [...scan, 'open', 'info'];
  const groups = Array.from({ length: 10 }, (_, i) => 'preset:' + i);
  const close = ['stop', 'close'];
  const expected = [marker, ...scan,
    ...open, 'meter', 'start',
    'Bench', 'meter', 'Bench', 'rename', 'BenchUSB', 'meter', 'BenchUSB',
    'settings', 'meter', 'settings', 'set-settings', 'settings', 'meter', 'settings',
    ...groups, 'meter', ...groups, 'meter', 'set-preset', ...groups, 'meter', ...groups,
    ...groups, 'meter', ...groups, 'meter', 'select', ...groups, 'meter', ...groups,
    'meter', 'clear', 'meter-zero', ...close,
    ...open, 'meter-zero', 'start', 'BenchUSB', 'meter-zero', 'BenchUSB', 'reject', 'BenchUSB', ...close,
    ...open, 'meter-zero', 'start', 'BenchUSB', 'meter-zero', 'BenchUSB', 'ack-only', 'BenchUSB', 'BenchUSB', ...close];
  // Only periodic monitor reads depend on wall time. Check every other call, including teardown.
  const calls = events.filter(s => s !== 'poll');
  assert.deepEqual(calls, expected);
  assert.ok(events.length > calls.length);
  const added = ['scan-start', 'scan-stop', 'ble-connect', 'ble-disconnect', 'dp200-bluetooth-name',
    'dp200-bluetooth-name-update', 'dp200-preset-update', 'dp200-preset-select', 'dp200-settings-update',
    'dp200-statistics-clear'];
  for (const action of added) assert.ok(actions.has(action), action);
  report({ added, sdkCalls: calls.length, polls: events.length - calls.length, passed: count, successfulActions: [...actions] });
  console.log('Passed:', count, 'CLI invocations;', calls.length, 'ordered SDK calls plus', events.length - calls.length, 'polls.');
}
try {
  try { await suite(); }
  finally {
    child.stdin.end('\n');
    const timer = setTimeout(() => child.kill(), 8000);
    const [code] = await exit;
    clearTimeout(timer);
    assert.equal(code, 0);
  }
  phase = 'final SDK trace';
  verifyCalls();
} catch (error) {
  const location = error.stack?.match(/rust-usb\.check\.mjs:\d+:\d+/)?.[0];
  report({ failed: phase, location });
  console.error('Failed:', phase, location);
  process.exitCode = 1;
}
