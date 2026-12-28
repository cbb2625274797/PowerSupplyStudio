// Windows x64 + MSVC: node tests/rust-connect.check.mjs <current Rust host> [M4 host] [rounds=1]
// All measurements exercise a fresh test host with the same compiled fake DLL.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';

const [next, prior, roundsText = '1'] = process.argv.slice(2);
assert.ok(next && /^(?:[1-9]|10)$/.test(roundsText));
const root = mkdtempSync(join(tmpdir(), 'pss-handshake-'));
console.log('Retained:', root);
const sdk = fakeSdk();
const hosts = new Map();
for (const [name, source] of [['current', next], ['M4', prior]]) {
  if (!source) continue;
  const bin = join(root, name), exe = join(bin, 'pss-host.exe');
  mkdirSync(bin);
  copyFileSync(resolve(source), exe);
  verifyHost(exe);
  copyFileSync(sdk, join(bin, 'AtkDpNative.dll'));
  hosts.set(name, exe);
}
const clock = () => performance.now();
const roundMs = v => Number(v.toFixed(3));
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return roundMs((sorted[values.length >> 1] + sorted[(values.length - 1) >> 1]) / 2);
};
async function until(check, ms = 5000) {
  const end = clock() + ms;
  do {
    const matched = await check();
    if (matched) return matched;
    await delay(10);
  } while (clock() < end);
  throw Error('Fixture did not reach expected state');
}
async function run(name, scenario) {
  const cwd = mkdtempSync(join(root, name + '-' + scenario + '-'));
  const mark = input => writeFileSync(join(cwd, input), '', { flag: 'wx' });
  const scanning = scenario.endsWith('-scan');
  if (scanning) mark(scenario); else mark('manual');
  if (scenario === 'failure') mark('down');
  if (scenario === 'partial') mark('info-failed');
  if (scenario !== 'stale') mark(scenario === 'timeout' ? 'timeout-open' : scenario === 'long' ? 'long-open' : 'short-open');
  const { SystemRoot } = process.env;
  const proc = spawn(hosts.get(name), ['--electron-host'], { cwd, env: { SystemRoot, PATH: join(SystemRoot, 'System32'),
    TEMP: cwd, TMP: cwd, LOCALAPPDATA: cwd, APPDATA: cwd, USERPROFILE: cwd, HOME: cwd }, windowsHide: true });
  const exited = once(proc, 'close');
  // One private keep-alive pool per child. Retire its sockets before moving
  // on to another ephemeral listener. A held open + 12 parallel requests
  // must never queue behind each other or reuse an earlier host's pool.
  const agent = new Agent({ keepAlive: true, maxSockets: 13, maxFreeSockets: 13 });
  proc.stdin.on('error', () => {});
  let marker = false, tail = '';
  proc.stderr.on('data', chunk => {
    const text = tail + chunk.toString('ascii');
    marker ||= text.includes('PSS_ELECTRON_FLUSH connect');
    tail = text.slice(-40);
  });
  const log = join(cwd, 'events.txt');
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/) : [];
  const success = ['short', 'long', 'duplicate'].includes(scenario);
  let phase = 'bootstrap';
  try {
    const reader = createInterface({ input: proc.stdout });
    const [line] = await once(reader, 'line', { signal: AbortSignal.timeout(5000) });
    const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
    assert.ok(line.startsWith(prefix));
    const { endpoint, token, rustTools } = JSON.parse(line.slice(prefix.length));
    assert.ok(rustTools && /^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) && /^[a-f0-9]{64}$/.test(token));
    async function request(path, body, signal = AbortSignal.timeout(24000)) {
      assert.ok(!body || ['ble/connect', 'ble/scan/stop', 'simulation/start', 'ble/scan/start', 'settings/refresh'].includes(path));
      const start = clock();
      const bytes = body && Buffer.from(JSON.stringify(body));
      return new Promise((resolve, reject) => {
        const req = httpRequest(endpoint + '/api/v1/' + path, {
          agent, signal, method: !body ? 'GET' : path === 'settings/refresh' ? 'PUT' : 'POST',
          headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json',
            'Content-Length': bytes.length, 'Idempotency-Key': randomUUID() }) },
        }, res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { text += chunk; });
          res.on('error', reject);
          res.on('end', () => {
            try {
              assert.ok(res.complete);
              resolve({ data: JSON.parse(text), status: res.statusCode, ms: clock() - start });
            } catch (error) { reject(error); }
          });
        });
        req.on('error', reject);
        req.end(bytes);
      });
    }
    phase = 'discovery';
    if (scanning) {
      // No manual marker: an abandoned stop must still inhibit automatic open.
      await until(() => events().includes('scan'));
      const stop = request('ble/scan/stop', {});
      await delay(80);
      const probes = await Promise.all(Array.from({ length: 12 }, () => request('state')));
      assert.ok(probes.every(r => r.status === 200 && r.data.isScanning && !r.data.isConnected && r.ms < 1500));
      const duplicate = await request('ble/scan/stop', {});
      assert.ok(duplicate.status === 409 && duplicate.data.code === 'busy');
      const r = await stop;
      if (scenario === 'late-scan') {
        assert.ok(r.status === 409 && r.data.code === 'operation_unconfirmed');
        assert.ok((await request('state')).data.isScanning);
      } else {
        assert.ok(r.status === 200 && r.data.outcome === 'confirmed' && r.data.state.isScanning === false);
      }
      await until(async () => !(await request('state')).data.isScanning);
      assert.equal((await request('state')).data.isConnected, false);
      return;
    }
    const devices = await until(async () => {
      const { data, status } = await request('ble/devices');
      assert.ok(status === 200 && Array.isArray(data));
      return data.length === 1 && data;
    });
    assert.equal(devices[0].name, 'DP200 Offline');
    phase = 'connect';
    const body = { address: devices[0].address };
    const connect = signal => request('ble/connect', body, signal);
    if (['failure', 'partial', 'stale'].includes(scenario)) {
      if (scenario === 'stale') await delay(15200);
      const r = await connect();
      assert.equal(r.status, 409);
      assert.equal(r.data.code, scenario === 'stale' ? 'stale_device' : 'operation_unconfirmed');
    } else {
      const controller = new AbortController();
      const first = connect(controller.signal).catch(e => ({ failed: e.name }));
      await until(() => events().includes('open'));
      phase = 'open';
      if (['short', 'long'].includes(scenario)) {
        const calls = await Promise.all(Array.from({ length: 12 }, () => request('state')));
        const ok = calls.filter(r => r.status === 200);
        const busy = calls.filter(r => r.status === 409 && r.data.code === 'busy');
        if (name === 'current') {
          assert.equal(ok.length, 12);
          assert.ok(ok.every(r => r.data.isBusy && !r.data.isConnected && !r.data.hasTelemetry && r.data.outputOn === null));
        }
        const r = await first;
        assert.ok(r.status === 200 && r.data.outcome === 'confirmed' && r.data.state.isConnected && !r.data.state.isBusy);
        assert.equal(r.data.sessionId, r.data.state.sessionId);
        return { name, scenario, ok: ok.length, busy: busy.length, medianMs: median(calls.map(r => r.ms)),
          maxMs: roundMs(Math.max(...calls.map(r => r.ms))), openMs: roundMs(r.ms) };
      }
      const current = (await request('state')).data;
      assert.ok(current.isBusy && !current.isConnected && !current.hasTelemetry && current.outputOn === null);
      switch (scenario) {
        case 'duplicate': {
          const conflicts = await Promise.all([connect(), request('ble/scan/start', {}), request('simulation/start', {}),
            request('settings/refresh', { meterIndex: 1, waveIndex: 2 })]);
          assert.ok(conflicts.every(r => r.status === 409 && r.data.code === 'busy'));
          const r = await first;
          assert.ok(r.status === 200 && r.data.outcome === 'confirmed' && r.data.state.isConnected && r.ms >= 600);
          await until(async () => {
            const state = (await request('state')).data;
            return state.sessionId === r.data.sessionId && state.hasTelemetry;
          });
          break;
        }
        case 'abandon':
          controller.abort();
          assert.equal((await first).failed, 'AbortError');
          await until(() => events().includes('close'));
          break;
        case 'shutdown':
          proc.stdin.end();
          await first;
          return;
        case 'timeout': {
          const r = await first;
          assert.ok(r.status === 504 && r.data.code === 'operation_unknown');
          await until(() => events().includes('close'));
          break;
        }
      }
    }
    const result = (await request('state')).data;
    assert.equal(result.isConnected, success);
    assert.equal(result.isBusy, false);
    if (!success) assert.equal(result.sessionId, 'none');
  } catch (error) {
    // A strict teardown assertion may also fail. Preserve the original phase
    // and line without printing shared bootstrap contents, URLs or headers.
    const line = error.stack?.match(/rust-connect[.]check[.]mjs:(\d+):/)?.[1];
    console.error('FAIL', name, scenario, phase, line, error.name, error.cause?.code ?? error.code);
    throw new Error('Connection fixture failed during ' + phase);
  } finally {
    agent.destroy();
    if (!proc.stdin.writableEnded) proc.stdin.end();
    const force = setTimeout(() => proc.kill(), 25000);
    const result = await exited;
    clearTimeout(force);
    assert.deepEqual(result, [0, null]);
    if (scenario === 'shutdown') assert.equal(marker, true);
    const expected = ['fake-abi-1', 'scan', 'scan-close'];
    const opened = !scanning && !['failure', 'stale'].includes(scenario);
    if (opened) expected.push('open');
    if (success || ['abandon', 'timeout'].includes(scenario)) expected.push('start', 'stop');
    if (opened) expected.push('close');
    assert.deepEqual(events(), expected);
  }
}
const samples = [];
for (let n = 0; n < Number(roundsText); n++) {
  const order = [...hosts.keys()];
  for (const name of n % 2 ? order.reverse() : order) {
    for (const scenario of ['short', 'long']) {
      const row = await run(name, scenario);
      samples.push(row);
      console.log(n + 1, JSON.stringify(row));
    }
  }
}
writeFileSync(join(root, 'timings.json'), JSON.stringify(samples, null, 2));
for (const name of hosts.keys()) for (const scenario of ['short', 'long']) {
  const rows = samples.filter(s => s.name === name && s.scenario === scenario);
  console.log(name, scenario, 'median ms', median(rows.map(r => r.medianMs)), 'OK', rows.reduce((n, r) => n + r.ok, 0),
    '409 busy', rows.reduce((n, r) => n + r.busy, 0));
}
for (const group of [['duplicate', 'failure', 'partial', 'abandon', 'shutdown'], ['stale', 'timeout', 'slow-scan', 'late-scan']]) {
  await Promise.all(group.map(async scenario => {
    const at = clock();
    await run('current', scenario);
    console.log('PASS', scenario, roundMs(clock() - at), 'ms');
  }));
}
