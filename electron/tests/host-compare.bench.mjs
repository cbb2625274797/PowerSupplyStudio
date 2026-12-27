// Windows offline comparison. Only the two explicit, isolated child processes are used.
// node tests/host-compare.bench.mjs <baseline PowerSupplyStudio.exe> <Rust PowerSupplyStudio.exe> [rounds] [--replay] [--rust-baseline]
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const rounds = Number(process.argv[4] ?? 5);
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 20);
const paths = process.argv.slice(2, 4).map(p => resolve(p));
assert.ok(paths.length === 2 && paths.every(existsSync));
const results = [[], []];
const percentile = (list, fraction) => [...list].sort((a, b) => a - b)[Math.ceil(list.length * fraction) - 1];
const median = list => percentile(list, 0.5);
const round = value => Number(value.toFixed(3));
const temp = mkdtempSync(join(tmpdir(), 'pss-host-comparison-'));
const flags = process.argv.slice(5);
assert.ok(flags.every(flag => ['--replay', '--rust-baseline'].includes(flag)));
const replayBench = flags.includes('--replay');
const rustBaseline = flags.includes('--rust-baseline');
const fileName = 'bench_400k.csv';
if (replayBench) {
  // One canonical synthetic file for both children. Repeated leading timestamps
  // fill a complete page immediately; the remaining rows continue at 100 Hz.
  const output = join(temp, fileName);
  writeFileSync(output, 'timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode\r\n');
  for (let i = 0; i < 400000; i += 10000) {
    const chunk = [];
    for (let j = i; j < i + 10000; j++) {
      const dt = new Date(1767225600000 + Math.max(0, j - 2099) * 10).toISOString().replace('Z', '0000+00:00');
      chunk.push(dt + ',12.345,' + ((j % 1000) / 1000) + ',4.321,26.5,1.23456E-06,7.89E-08,true,Cv\r\n');
    }
    writeFileSync(output, chunk.join(''), { flag: 'a' });
  }
}

function memory(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const info = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-Process -Id ' + pid + ' | Select-Object WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress'],
  { windowsHide: true, encoding: 'utf8', timeout: 8000 });
  const m = JSON.parse(info);
  return { rssMiB: m.WorkingSet64 / 1048576, privateMiB: m.PrivateMemorySize64 / 1048576 };
}
async function measure(exe, expectRust) {
  const home = mkdtempSync(join(temp, 'child-'));
  const env = { ...process.env, TEMP: home, TMP: home, LOCALAPPDATA: home, PSS_OFFLINE_RUNTIME_DIR: join(home, 'runtime') };
  delete env.DP200_API_TOKEN;
  const start = performance.now();
  const child = spawn(exe, ['--electron-host', '--no-hardware'], { windowsHide: true, env, stdio: 'pipe' });
  const exit = once(child, 'exit');
  const stream = createInterface({ input: child.stdout });
  child.stderr.resume();
  try {
    const [line] = await Promise.race([once(stream, 'line', { signal: AbortSignal.timeout(20000) }),
      exit.then(() => { throw Error('Isolated host exited before handshake'); })]);
    const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
    assert.ok(line.startsWith(prefix));
    const { endpoint, token, rustTools } = JSON.parse(line.slice(prefix.length));
    assert.equal(rustTools === true, expectRust, 'Unexpected host type; check --rust-baseline');
    const bootMs = performance.now() - start;
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(endpoint) && /^[0-9a-f]{64}$/i.test(token));
    const get = async (path, body = undefined) => {
      const extra = body ? { 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' } : {};
      const response = await fetch(new URL('/api/v1/' + path, endpoint), {
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: 'Bearer ' + token, ...extra }, redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      assert.equal(response.status, 200, path);
      return response.json();
    };
    assert.equal((await get('state')).sourceKind, 'none');
    const firstStateMs = performance.now() - start;
    if (replayBench) {
      await get('settings/save', {}); // materialize only this child's offline data directory
      const roots = readdirSync(home, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.startsWith('pss-offline-'));
      assert.equal(roots.length, 1);
      const dir = join(home, roots[0].name, 'recordings');
      mkdirSync(dir, { recursive: true });
      copyFileSync(join(temp, fileName), join(dir, fileName));
      assert.equal((await get('replay/files'))[0].fileName, fileName);
      const before = performance.now();
      let done = false;
      const replay = get('replay/start', { fileName }).finally(() => { done = true; });
      const probes = [];
      const observe = (async () => {
        while (!done) {
          await delay(10);
          if (done) break;
          const t = performance.now();
          await get('state');
          probes.push(performance.now() - t);
        }
      })();
      const result = await replay;
      const replayStartMs = performance.now() - before;
      await observe;
      assert.equal(result.state.isReplaying, true);
      assert.equal(result.state.hasTelemetry, true);
      const route = 'telemetry/samples?limit=2000';
      await delay(125);
      const first = await get(route);
      assert.equal(first.samples.length, 2000);
      assert.equal(first.samples[1999].current, 0.999);
      assert.equal(first.samples[0].voltage, 12.345);
      const page = [], state = [];
      for (let i = 0; i < 40; i++) {
        const t = performance.now();
        const full = get(route).then(value => { page.push(performance.now() - t); return value; });
        await get('state');
        state.push(performance.now() - t);
        assert.equal((await full).samples.length, 2000);
      }
      const stats = { replayStartMs, decodeProbes: probes.length, decodeStateMaxMs: Math.max(0, ...probes),
        page2000MedianMs: median(page), page2000P95Ms: percentile(page, 0.95),
        parallelStateP95Ms: percentile(state, 0.95), ...memory(child.pid) };
      await get('replay/stop', {});
      return Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, round(v)]));
    }
    const sim = await get('simulation/start', {});
    assert.equal(sim.outcome, 'confirmed');
    assert.equal(sim.state.sourceKind, 'simulation');
    const routes = ['state', 'telemetry/latest', 'telemetry/samples?limit=20'];
    for (let n = 0; n < 6; n++) for (const path of routes) await get(path);
    await delay(950);
    const rates = await get('telemetry/samples?limit=200');
    const rows = rates.samples;
    assert.ok(rows.length >= 20);
    const elapsed = Date.parse(rows.at(-1).timestamp) - Date.parse(rows[0].timestamp);
    const hz = (rows.length - 1) * 1000 / elapsed;
    const timings = routes.map(() => []);
    for (let n = 0; n < 80; n++) {
      for (const [i, path] of routes.entries()) {
        const before = performance.now();
        const value = await get(path);
        timings[i].push(performance.now() - before);
        if (i === 2) assert.equal(value.samples.length, 20);
      }
    }
    const totals = { bootMs, firstStateMs, ...memory(child.pid), hz };
    for (const [i, name] of ['state', 'latest', 'page20'].entries()) {
      totals[name + 'MedianMs'] = median(timings[i]);
      totals[name + 'P95Ms'] = percentile(timings[i], 0.95);
    }
    return Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round(v)]));
  } finally {
    child.stdin.end('\n');
    const kill = setTimeout(() => child.kill(), 15000);
    const [code] = await exit;
    clearTimeout(kill);
    assert.equal(code, 0);
  }
}
for (let n = 0; n < rounds; n++) {
  for (const i of n % 2 === 0 ? [0, 1] : [1, 0]) {
    const sample = await measure(paths[i], i === 1 || rustBaseline);
    results[i].push(sample);
    console.log(JSON.stringify({ host: i ? 'Rust' : rustBaseline ? 'Rust baseline' : '.NET', round: n + 1, ...sample }));
  }
}
const summary = results.map(group => Object.fromEntries(Object.keys(group[0]).map(key => [key, median(group.map(row => row[key]))])));
console.log(JSON.stringify({ rounds, medians: { [rustBaseline ? 'rustBaseline' : 'managed']: summary[0], rust: summary[1] } }));
