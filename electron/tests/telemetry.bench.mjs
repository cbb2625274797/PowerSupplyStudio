// node --expose-gc tests/telemetry.bench.mjs  (Node 24, local git history required)
// Uses the actual before/after renderer modules; no UI, network or host. Timings
// include App updates and one dashboard trend draw per batch, not GPU/pixel work.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PerformanceObserver } from 'node:perf_hooks';
import { readFileSync } from 'node:fs';
import { batch, compile, createApp, history, sample } from './telemetry-fixture.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const baseline = '64909650e1e6af24a046b581da80518ecb7bc1d2';
const before = file => execFileSync('git', ['-C', root, 'show', `${baseline}:electron/renderer/src/${file}`], { encoding: 'utf8' });
assert.ok(global.gc, 'pass --expose-gc');
const frames = 150;
const rounds = 5;
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

function chart(read) {
  let checksum = 0;
  const point = (x, y) => { checksum += x + y; };
  const ctx = new Proxy({ moveTo: point, lineTo: point, measureText: () => ({ width: 110 }),
    createLinearGradient: () => ({ addColorStop() {} }) }, { get: (target, key) => target[key] ?? noop });
  function noop() {}
  const canvas = { parentElement: { clientWidth: 800, clientHeight: 340, closest: () => null }, getContext: () => ctx };
  const { TrendCanvas } = compile('components/TelemetryCanvas.tsx', read)({
    react: { useRef: () => ({ current: canvas }), useEffect: fn => fn()() }, 'react/jsx-runtime': { jsx: noop, jsxs: noop },
  }, { clearTimeout: noop }, {}, class { observe() {} disconnect() {} });
  const jsx = (type, props) => { if (type === TrendCanvas) TrendCanvas(props); };
  const { Dashboard } = compile('pages/Dashboard.tsx', read)({
    react: { useMemo: fn => fn(), useState: value => [value, noop], useRef: current => ({ current }), useEffect: noop },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, '../components/TelemetryCanvas': { TrendCanvas },
    './DashboardPresets': { validSetpoint: () => true }, './DashboardProtection': {}, '../styles/dashboard.css': {},
  });
  return snapshot => {
    checksum = 0;
    Dashboard({ context: { snapshot, dp200: {}, busyAction: null }, telemetry: snapshot.latest, samples: snapshot.samples });
    return checksum;
  };
}

async function polling(mount, mode, hz) {
  let end = 0, cursor = 0, calls = 0, empty = 0;
  const app = await mount({ getSamples: async () => {
    calls++;
    if (end === cursor) empty++;
    const page = batch(cursor, end - cursor);
    cursor = end;
    return page;
  }, getLatest: async () => end ? sample(end - 1) : null });
  if (!hz) {
    Object.assign(app.state, { sourceKind: 'none', sessionId: null, hasTelemetry: false });
    await app.tick(1000);
  }
  if (mode === 'hidden') await app.hide(true);
  else await app.page(mode);
  calls = empty = 0;
  for (let ms = 1; ms <= 30_000; ms++) {
    end = Math.floor(ms * hz / 1000);
    if (ms % 33 === 0) await app.tick(33);
    if (ms % 1000 === 0) await app.tick(1000);
  }
  const counts = { mode, hz, calls, empty };
  await app.hide(false);
  await app.page('dashboard');
  await app.tick(33);
  assert.equal(app.snapshot.samples.length, end);
  assert.equal(app.snapshot.samples.at(-1)?.sequence, end ? end - 1 : undefined);
  app.dispose();
  return counts;
}

// Only override the retention constant for the same-size comparison. The
// production 400k capacity is tested unmodified in a separate rolling run.
const common = 100_000;
const capped = compile('telemetryHistory.ts', file => readFileSync(new URL(`../renderer/src/${file}`, import.meta.url), 'utf8')
  .replace(/const MAX_RETAINED_SAMPLES = [0-9_]+;/, `const MAX_RETAINED_SAMPLES = ${common};`))();
assert.equal(capped.MAX_RETAINED_SAMPLES, common);

async function prepare(read, module = capped) {
  const capacity = module.MAX_RETAINED_SAMPLES;
  const mount = createApp(read, module);
  const draw = chart(read);
  const counts = [];
  for (const args of [['dashboard', 100], ['automation', 10], ['trigger', 100], ['hidden', 100], ['system', 0]]) {
    counts.push(await polling(mount, ...args));
  }
  let end = capacity, cursor = 0, tick = 0;
  const app = await mount({ getSamples: async ({ limit }) => {
    const page = batch(cursor, Math.min(end - cursor, limit));
    cursor += page.samples.length;
    return page;
  }, getLatest: async () => sample(end - 1) });
  async function run(n) {
    global.gc();
    await new Promise(setImmediate);
    let collections = 0, checksum = 0, peak = 0;
    const gc = new PerformanceObserver(list => { collections += list.getEntries().length; });
    gc.observe({ entryTypes: ['gc'] });
    const startHeap = process.memoryUsage().heapUsed;
    const startCpu = process.cpuUsage();
    const start = performance.now();
    for (let i = 0; i < n; i++) {
      end = capacity + Math.floor(++tick * 33 / 10);
      await app.tick(33);
      const { samples, latest } = app.snapshot;
      assert.equal(samples.length, capacity);
      assert.equal(samples.at(0).sequence, end - samples.length);
      assert.equal(samples.at(-1).sequence, end - 1);
      assert.equal(latest.voltageV, samples.at(-1).voltageV);
      checksum += draw(app.snapshot);
      peak = Math.max(peak, process.memoryUsage().heapUsed - startHeap);
    }
    const elapsed = performance.now() - start;
    const cpu = process.cpuUsage(startCpu);
    gc.disconnect();
    assert.ok(checksum > 0);
    return { checksum, elapsed, cpu: (cpu.user + cpu.system) / 1000, peakMiB: peak / 2 ** 20, collections };
  }
  return { counts, run, dispose: app.dispose };
}

const old = await prepare(before);
const next = await prepare();
console.log(`Node ${process.version}; ${baseline.slice(0, 7)} vs working tree; 30 virtual seconds, excluding initial load and resume`);
console.table(old.counts.map(({ mode, hz, calls, empty }, i) => ({ mode, hz, calls, after: next.counts[i].calls,
  empty, emptyAfter: next.counts[i].empty })));
assert.equal((await old.run(30)).checksum, (await next.run(30)).checksum);
const rows = [[], []];
for (let i = 0; i < rounds; i++) {
  for (const j of [i % 2, 1 - i % 2]) rows[j].push(await [old, next][j].run(frames));
  assert.equal(rows[0][i].checksum, rows[1][i].checksum, 'identical trend coordinates');
}
console.log(`100k rolling, 100 Hz, ${frames} x 33 ms ticks; medians of ${rounds} alternating runs; peak = sampled heapUsed above post-GC start`);
console.table(rows.map((group, i) => ({ version: i ? 'after' : 'before', ...Object.fromEntries(
  ['elapsed', 'cpu', 'peakMiB', 'collections'].map(key => [key, Number(median(group.map(row => row[key])).toFixed(2))])) })));
old.dispose(); next.dispose();
const full = await prepare(undefined, history);
await full.run(30);
const loaded = [];
for (let i = 0; i < rounds; i++) loaded.push(await full.run(frames));
console.log(`${history.MAX_RETAINED_SAMPLES} rolling, current production capacity; median ms: ${median(loaded.map(r => r.elapsed)).toFixed(2)}`);
full.dispose();
