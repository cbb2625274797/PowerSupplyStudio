// node electron/tests/rust-ble.check.mjs [debug|release|absolute Rust host .exe] [holdMs >= 6000] [scenario] (Windows x64, MSVC)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
const build = process.argv[2] ?? 'release';
const local = ['debug', 'release'].includes(build);
assert.ok(local || (isAbsolute(build) && /^[a-z]:[\\/]/i.test(build) &&
  /^(PowerSupplyStudio|pss-host)\.exe$/i.test(basename(build))), 'Expected debug, release or absolute Rust host EXE');
const source = local ? new URL('../../rust/host/target/' + build + '/pss-host.exe', import.meta.url) : build;
const holdMs = Number(process.argv[3] ?? 6000);
assert.ok(Number.isSafeInteger(holdMs) && holdMs >= 6000);
const scenarios = ['baseline', 'error', 'invalid', 'wave-only', 'timeout', 'silent', 'wave-stale', 'bad-wave', 'stall',
  'intermittent', 'restart-busy'];
const selected = process.argv[4] ?? 'all';
assert.ok(selected === 'all' || scenarios.includes(selected));
const home = mkdtempSync(join(tmpdir(), 'pss-fake-ble-'));
console.log('Offline BLE fixture:', home);
const file = name => join(home, name);
const { SystemRoot } = process.env;
const env = { SystemRoot, PATH: join(SystemRoot, 'System32') };
const exe = file('pss-host.exe');
copyFileSync(source, exe);
verifyHost(exe);
copyFileSync(fakeSdk(), file('AtkDpNative.dll'));

async function run(scenario) {
  const cwd = file(scenario);
  mkdirSync(cwd);
  if (scenario === 'intermittent') {
    const original = join(cwd, 'PowerSupplyStudio');
    mkdirSync(original);
    writeFileSync(join(original, 'settings.json'), JSON.stringify({ MeterIndex: 0, WaveIndex: 2 }));
  }
  const inject = name => writeFileSync(join(cwd, name), '');
  const host = spawn(exe, ['--electron-host'], { cwd, windowsHide: true,
    env: { ...env, LOCALAPPDATA: cwd, APPDATA: cwd, USERPROFILE: cwd, HOME: cwd, TEMP: cwd, TMP: cwd } });
  const exited = once(host, 'close');
  host.stdin.on('error', () => {}); // Early host exit is reported by close / snapshot timeout.
  host.stderr.resume();
  const lines = createInterface({ input: host.stdout });
  const next = () => once(lines, 'line', { signal: AbortSignal.timeout(5000) });
  async function snapshot() {
    const id = randomUUID().replaceAll('-', '');
    const reply = next();
    host.stdin.write('PSS_ELECTRON_TOOL ' + JSON.stringify({ id, command: 'snapshot', body: {} }) + '\n');
    const [line] = await reply;
    const prefix = 'PSS_ELECTRON_TOOL_REPLY ';
    assert.ok(line.startsWith(prefix));
    const result = JSON.parse(line.slice(prefix.length));
    assert.equal(result.id, id);
    assert.equal(result.ok, true, result.code);
    return result.result;
  }
  async function until(test, phase, limit = 15000) {
    const start = performance.now();
    do {
      const state = await snapshot();
      if (test(state)) return state;
      await delay(50);
    } while (performance.now() - start < limit);
    throw Error('Timed out: ' + phase);
  }
  try {
    await next(); // Discard bootstrap, no HTTP credentials needed for the desktop pipe.
    const first = await until(s => s.connected && s.hasTelemetry, 'startup discovery');
    assert.equal(first.device.transport, 'BLE');
    assert.equal(first.device.serial, '****FAKE');
    assert.notEqual(first.sessionId, 'none');
    function sameSession(s) {
      assert.equal(s.sessionId, first.sessionId, scenario + ': unexpected detach or reconnect');
      assert.ok(s.connected && s.measuring && !s.isSimulated && !s.isReplaying);
    }
    const started = performance.now();
    if (scenario !== 'baseline') inject(scenario);
    if (scenario === 'intermittent') {
      // The long run injects three separate read errors at 3, 14 and 48 s.
      const times = holdMs >= 50000 ? [3000, 14000, 48000] : [700, 2100, 4000];
      const codes = [-3, -7, -8];
      let step = 0, previous = 0;
      do {
        const s = await snapshot();
        sameSession(s);
        assert.ok(s.hasTelemetry && s.sdk.sample.workSeconds >= previous);
        previous = s.sdk.sample.workSeconds;
        assert.equal(s.sdk.monitorRestarts, 0);
        assert.equal(s.sdk.probeCount, 0);
        if (step < times.length && performance.now() - started >= times[step]) {
          const code = codes[step++];
          inject('flap' + code);
          await until(r => {
            sameSession(r);
            return r.sdk.lastSdkCode === code && r.hasTelemetry && r.sdk.sample.workSeconds > previous;
          }, 'meter recovery after SDK ' + code, 2000);
        }
        await delay(100);
      } while (performance.now() - started < holdMs);
      assert.equal(step, 3);
      console.log(scenario, 'three faults recovered on one 100 Hz stream (ms):', Math.round(performance.now() - started));
    } else if (scenario === 'restart-busy') {
      await until(s => {
        sameSession(s);
        return !s.hasTelemetry && s.sdk.sample === null && s.sdk.lastSdkCode === -7;
      }, 'first restart failed');
      const after = await until(s => {
        sameSession(s);
        return s.hasTelemetry && s.sdk.sample?.workSeconds >= 2000000 && s;
      }, 'monitor resumed with new data', 20000);
      assert.equal(after.sdk.monitorRestarts, 1);
      assert.ok(performance.now() - started >= 12000, 'producer restart was not rate limited');
    } else if (scenario === 'silent' || scenario === 'wave-stale') {
      const duration = scenario === 'silent' ? 6200 : Math.max(12500, holdMs);
      let staleSince, staleMs = 0;
      // Restore independently of snapshot latency; never remove or rewrite a marker.
      const restore = setTimeout(() => inject('recover'), duration);
      try {
        do {
          const s = await snapshot();
          sameSession(s);
          if (s.hasTelemetry === false && s.sdk?.sample === null) {
            staleSince ??= performance.now();
            staleMs = Math.max(staleMs, performance.now() - staleSince);
          } else {
            staleSince = undefined;
          }
          await delay(100);
        } while (performance.now() - started < duration);
        await until(s => {
          sameSession(s);
          return s.hasTelemetry && s.sdk.sample?.workSeconds >= 2000000;
        }, 'new monitor meter after recovery');
      } finally {
        clearTimeout(restore);
      }
      assert.ok(staleMs >= 500, 'missing stale telemetry window');
      console.log(scenario, 'recovered in same session; observed stale ms:', Math.round(staleMs));
    } else if (scenario !== 'timeout') {
      let seq = first.sdk.sample.workSeconds;
      const probing = scenario === 'wave-only' || scenario === 'stall';
      if (probing) {
        await until(s => {
          sameSession(s);
          return s.hasTelemetry && s.sdk.sample?.workSeconds >= 1000000;
        }, 'fresh probe or restarted monitor');
      }
      do {
        await delay(250);
        const s = await snapshot();
        sameSession(s);
        if (!probing) {
          assert.ok(s.hasTelemetry && s.sdk.sample.workSeconds > seq, 'stalled status stream');
          seq = s.sdk.sample.workSeconds;
        }
      } while (performance.now() - started < holdMs);
      console.log(scenario, 'connected (ms):', Math.round(performance.now() - started));
    }
    if (scenario !== 'timeout') inject('down');
    const cut = performance.now();
    const lost = await until(s => !s.connected, 'persistent link loss', scenario === 'timeout' ? 30000 : 15000);
    assert.equal(lost.sessionId, 'none');
    assert.ok(!lost.measuring && !lost.hasTelemetry && !lost.canManage);
    assert.equal(lost.sdk, null);
    const lossMs = Math.round(performance.now() - cut);
    if (scenario === 'timeout') assert.ok(lossMs >= 11500, 'premature teardown');
    console.log(scenario, 'detected loss (ms):', lossMs);
  } finally {
    host.stdin.end();
    const force = setTimeout(() => {
      if (host.pid && host.exitCode === null && host.signalCode === null) host.kill();
    }, 5000);
    try {
      assert.deepEqual(await exited, [0, null], 'fixture host failed to exit normally');
    } finally {
      clearTimeout(force);
    }
  }
  const events = readFileSync(join(cwd, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(events.slice(0, 5), ['fake-abi-1', 'scan', 'scan-close', 'open', 'start']);
  assert.equal(events.filter(e => e === 'open').length, 1);
  assert.equal(events.at(-1), 'close');
  assert.ok(events.includes('stop') && !events.some(e => e.startsWith('unexpected:')));
  assert.ok(events.includes(scenario === 'timeout' ? 'probe-timeout' : 'down'));
  if (['silent', 'wave-stale'].includes(scenario)) assert.ok(events.includes('probe-timeout'));
  if (['wave-only', 'stall'].includes(scenario)) assert.ok(events.includes('probe-ok'));
  if (scenario === 'timeout') assert.ok(events.filter(e => e === 'probe-timeout').length >= 3);
  if (scenario === 'intermittent') assert.deepEqual(events.filter(e => e.startsWith('flap')), ['flap-3', 'flap-7', 'flap-8']);
  if (['stall', 'restart-busy'].includes(scenario)) assert.equal(events.filter(e => e === 'start').length, 2);
  if (!['baseline', 'timeout'].includes(scenario)) assert.equal(events.filter(e => e === scenario).length, 1);
}

const queue = selected === 'all' ? [...scenarios] : [selected];
async function worker() {
  while (queue.length) {
    const scenario = queue.shift();
    try {
      await run(scenario);
      console.log('PASS:', scenario);
    } catch (error) {
      process.exitCode = 1;
      console.error('FAIL:', scenario, error.message);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
