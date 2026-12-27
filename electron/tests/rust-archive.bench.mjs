// node electron/tests/rust-archive.bench.mjs <previous-host.exe> <next-host.exe> [rounds=3]
// Windows x64 + MSVC. Absolute Rust host paths only. All fixtures are retained.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { Agent, get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';

import { count, current, generate, id, start, stem, triggerIndex } from './fixtures/wave-archive.mjs';

const pollMs = 10;
const now = () => performance.now();
const ms = n => Number(n.toFixed(2));
let phase = 'Windows x64; disable NODE_DEBUG; expected two absolute Rust host paths and 1-10 rounds';

function check(ok, reason) {
  if (!ok) throw new CheckFailure(reason);
}
class CheckFailure extends Error {}

// A private two-connection pool per host keeps both polls concurrent. Avoid
// measuring a new TCP handshake on every GET: on Windows we observed the
// Node test runner itself exit during TCP connect.
// No global agent, proxy, redirects, retries or request logging.
function reader(port, token, agent, sockets) {
  return path => new Promise((resolve, reject) => {
    const req = httpGet({ host: '127.0.0.1', port, path: '/api/v1/' + path, agent,
      signal: AbortSignal.timeout(15000), headers: { Authorization: 'Bearer ' + token } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          check(res.statusCode === 200 && res.complete, 'GET failed');
          resolve(JSON.parse(body));
        } catch (error) { reject(error); }
      });
    });
    req.on('socket', socket => sockets.add(socket));
    req.on('error', reject);
  });
}

async function measure(get, started) {
  const latencies = [];
  let firstStateMs, archiveMs, capture;
  async function probe() {
    const before = now();
    const state = await get('state');
    const end = now();
    check(['none', 'hardware'].includes(state.sourceKind), 'invalid state');
    firstStateMs ??= end - started;
    latencies.push(end - before);
  }
  // Start the two GETs together, including on synchronous hosts. A slow state
  // must not postpone the next list poll or inflate the time of first visibility.
  let done = false;
  async function poll(list) {
    try {
      while (!done) {
        check(now() - started < 60000, 'archive timeout');
        if (list) {
          const items = await get('trigger/captures');
          check(Array.isArray(items) && items.length <= 1, 'unexpected profile contents');
          if (items.length) {
            archiveMs = now() - started;
            capture = items[0];
            return;
          }
        } else await probe();
        if (!done) await delay(pollMs);
      }
    } finally { done = true; }
  }
  const results = await Promise.allSettled([poll(false), poll(true)]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  check(capture?.id === id && capture.sampleCount === count && capture.triggerIndex === triggerIndex &&
    capture.csvFileName === stem + '.csv' && capture.isComplete === true &&
    Date.parse(capture.triggeredAt) === start + triggerIndex, 'wrong capture metadata');
  const first = latencies[0];
  latencies.sort((a, b) => a - b);
  return { firstStateMs, archiveMs, firstGetMs: first, stateRequests: latencies.length,
    stateP95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1], stateMaxMs: latencies.at(-1) };
}

async function verifyPages(get) {
  const limit = 16;
  for (const cursor of [0, triggerIndex - 1, count - limit, count]) {
    const page = await get('trigger/samples?captureId=' + id + '&cursor=' + cursor + '&limit=' + limit);
    const end = Math.min(cursor + limit, count);
    check(page.captureId === id && page.total === count && page.nextCursor === end &&
      Array.isArray(page.samples) && page.samples.length === end - cursor, 'page bounds or ID mismatch');
    for (const [offset, sample] of page.samples.entries()) {
      const index = cursor + offset;
      check(Date.parse(sample.timestamp) === start + index && sample.current === current(index) &&
        sample.voltage === 5 && sample.power === 5 * current(index), 'sample index or value mismatch');
    }
  }
}

async function run(home, exe) {
  phase = 'fresh profile';
  const cwd = mkdtempSync(join(home, 'profile-'));
  const captures = join(cwd, 'PowerSupplyStudio-Rust', 'captures');
  const runtime = join(cwd, 'PowerSupplyStudio', 'runtime');
  mkdirSync(captures, { recursive: true });
  mkdirSync(runtime, { recursive: true });
  // Same immutable files, not a warm profile or a separate CSV copy per launch.
  for (const name of [stem + '.csv', stem + '.json']) linkSync(join(home, name), join(captures, name));
  const { SystemRoot } = process.env;
  const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), LOCALAPPDATA: cwd, APPDATA: cwd,
    USERPROFILE: cwd, HOME: cwd, TEMP: cwd, TMP: cwd };
  // --no-hardware chooses an unpredictable empty root instead of this seeded profile.
  const agent = new Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 2 });
  const sockets = new Set();
  phase = 'bootstrap';
  const started = now();
  const host = spawn(exe, ['--electron-host'], { cwd, windowsHide: true, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(host, 'close').catch(() => [null, null]);
  host.stdin.on('error', () => {});
  const lines = createInterface({ input: host.stdout });
  let metrics;
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(30000) }),
      closed.then(() => { throw new CheckFailure('early exit'); }),
    ]);
    const bootstrapMs = now() - started;
    const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
    check(line.startsWith(prefix), 'invalid bootstrap');
    const { endpoint, instanceId, token, rustTools, managedSequence } = JSON.parse(line.slice(prefix.length));
    const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint)?.[1]);
    check(port <= 65535 && rustTools === true && managedSequence === true &&
      /^[0-9a-f]{32}$/.test(instanceId) && /^[0-9a-f]{64}$/.test(token), 'invalid host identity');
    phase = 'isolated runtime registration';
    const raw = readFileSync(join(runtime, instanceId + '.json'), 'utf8');
    const reg = JSON.parse(raw);
    check(reg.pid === host.pid && reg.instanceId === instanceId && reg.port === port &&
      !raw.includes(token) && !('token' in reg), 'runtime registration mismatch');
    const get = reader(port, token, agent, sockets);
    phase = 'state and capture visibility';
    metrics = { bootstrapMs, ...await measure(get, started) };
    phase = 'capture pagination';
    await verifyPages(get);
    check(sockets.size === 2, 'expected two reusable connections for concurrent polls');
    metrics.sockets = sockets.size;
  } finally {
    agent.destroy();
    const stopping = now();
    host.stdin.end();
    const force = setTimeout(() => {
      if (host.pid && host.exitCode === null && host.signalCode === null) host.kill();
    }, 10000);
    const [code, signal] = await closed;
    clearTimeout(force);
    check(code === 0 && signal === null, 'host did not exit normally');
    check(readdirSync(runtime).length === 0, 'runtime registration not removed');
    if (metrics) metrics.exitMs = now() - stopping;
  }
  phase = 'fake SDK evidence';
  const events = readFileSync(join(cwd, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  check(events[0] === 'fake-abi-1' && !events.some(e => e.startsWith('unexpected:')), 'unexpected SDK activity');
  return metrics;
}

function report(label, metrics) {
  console.log(label, JSON.stringify(Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, ms(v)]))));
}

async function main() {
  const args = process.argv.slice(2);
  const rounds = args[2] ?? '3';
  check(process.platform === 'win32' && process.arch === 'x64' && !process.env.NODE_DEBUG &&
    [2, 3].includes(args.length) && /^(?:[1-9]|10)$/.test(rounds), 'invalid environment or arguments');
  const sources = args.slice(0, 2);
  for (const path of sources) {
    check(/^[a-z]:[\\/]/i.test(path) && /^(PowerSupplyStudio|pss-host)\.exe$/i.test(basename(path)),
      'expected absolute PowerSupplyStudio.exe or pss-host.exe');
  }
  phase = 'host verification';
  const home = mkdtempSync(join(tmpdir(), 'pss-archive-'));
  console.log('Retained TEMP directory:', basename(home));
  const hosts = sources.map((source, i) => {
    const label = i ? 'new' : 'old';
    const dir = join(home, label);
    mkdirSync(dir);
    const exe = join(dir, 'pss-host.exe');
    copyFileSync(source, exe);
    verifyHost(exe);
    return { label, dir, exe, runs: [] };
  });
  phase = 'fake SDK build';
  const dll = fakeSdk();
  for (const host of hosts) copyFileSync(dll, join(host.dir, 'AtkDpNative.dll'));
  phase = 'generate archive';
  generate(home);
  console.log('Rows:', count, 'poll delay (ms):', pollMs, 'bootstrap/firstState/archive measured from spawn');
  for (let round = 1; round <= Number(rounds); round++) {
    for (const host of round % 2 ? hosts : [...hosts].reverse()) {
      const label = 'round ' + round + ' ' + host.label;
      console.log('Starting', label);
      const metrics = await run(home, host.exe);
      host.runs.push(metrics);
      report(label, metrics);
    }
  }
  for (const { label, runs } of hosts) {
    const medians = {};
    for (const key of Object.keys(runs[0])) {
      const values = runs.map(run => run[key]).sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      medians[key] = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    }
    report(label + ' median', medians);
  }
}

try {
  await main();
} catch (error) {
  // Never print raw exceptions, stdio, paths, HTTP data or bootstrap contents.
  console.error('FAIL:', phase, error instanceof CheckFailure ? error.message : 'operation failed');
  process.exitCode = 1;
}
