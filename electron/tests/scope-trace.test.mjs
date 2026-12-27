// Offline only: node --test tests/scope-trace.test.mjs
// Set PSS_TRACE_BASELINE to a saved scopeTrace.ts for a paired CPU benchmark.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { batch, compile, history } from './telemetry-fixture.mjs';

const model = compile('components/scopeModel.ts')();
const trace = read => compile('components/scopeTrace.ts', read)({ './scopeModel': model }).ScopeHistory;
const ScopeHistory = trace();
const channels = model.SCOPE_CHANNELS;
const fields = ['voltageV', 'currentA', 'powerW', 'temperatureC', 'energyWh', 'capacityAh'];
const statistics = ['min', 'max', 'avg', 'rms', 'peakToPeak', 'stddev', 'absolutePeak',
  'coefficientOfVariation', 'crestFactor', 'windowDelta'];

// Match rust/host/src/wave.rs, including its signed-zero tie breaking.
function pack(rows) {
  const data = new Float64Array(Math.floor(rows.length / 128) * 60);
  let pos = 0;
  for (let i = 0; i + 128 <= rows.length; i += 128) {
    for (const key of fields) {
      let min = Infinity, max = -Infinity, sum = 0, sumSq = 0, mean = 0, m2 = 0, lo, hi;
      for (let j = i; j < i + 128; j++) {
        const value = rows[j][key] ?? NaN;
        if (!Object.is(min, Math.min(min, value))) { min = value; lo = rows[j].sampledAt; }
        if (!Object.is(max, Math.max(max, value))) { max = value; hi = rows[j].sampledAt; }
        sum += value;
        sumSq += value * value;
        const delta = value - mean;
        mean += delta / (j - i + 1);
        m2 += delta * (value - mean);
      }
      data.set([rows[i][key], rows[i + 127][key], min, max, sum, sumSq, mean, m2, lo, hi], pos);
      pos += 10;
    }
  }
  return data;
}

const snapshot = (samples, scopeBlocks = pack(samples)) =>
  history.TelemetryHistory.empty.merge({ samples, epoch: 'a', lostSamples: 0, scopeBlocks }, null);
const view = (samples, options = {}) => ({ samples, channels, statistics, first: 0, end: samples.length,
  startMs: samples.at(0).sampledAt, spanMs: (samples.length - 1) * 10, columns: 17, rolling: true, ...options });

// Plain arrays exercise the original linear projection and selector loop.
function compare() {
  const actual = new ScopeHistory(), raw = new ScopeHistory();
  return (live, rows, options, raster = true) => {
    assert.deepEqual(actual.update(view(live, options), raster), raw.update(view(rows, options), raster));
    assert.deepEqual(actual.blocks, raw.blocks);
    assert.equal(actual.retained, raw.retained);
    assert.equal(actual.offset, raw.offset);
    return actual;
  };
}

test('trace: only whole in-column blocks skip raw values; exact pixel edges, duplicate times and signed zeros', () => {
  const rows = batch(0, 8193).samples;
  for (let i = 0; i < 512; i++) {
    rows[i].currentA = i === 40 ? -0 : 0;
    rows[i].powerW = i === 20 ? 0 : -0;
    rows[i].temperatureC = i === 9 || i === 130 ? 300 : 20;
  }
  rows[511].sampledAt = rows[512].sampledAt;
  rows[510].voltageV = -500;
  rows[511].voltageV = 500;
  const live = snapshot(rows);
  const counts = [200, 490].map(i => {
    const value = rows[i].voltageV;
    let n = 0;
    Object.defineProperty(rows[i], 'voltageV', { get() { n++; return value; } });
    return () => n;
  });
  const cache = new ScopeHistory();
  cache.update(view(live));
  assert.deepEqual(counts.map(read => read()), [0, 1]);
  const check = compare();
  for (const columns of [17, 18, 11, 90, 17]) {
    check(live, rows, { columns });
    check(live, rows, { columns, first: 23, end: 8013, startMs: rows[23].sampledAt - 0.25, spanMs: 79900.5 });
  }
});

test('trace: gaps preserve every subsequent point, missing summaries resume, channel order and custom selectors', () => {
  const rows = batch(0, 8193).samples;
  rows[1].voltageV = null;
  rows[15].voltageV = NaN;
  rows[555].energyWh = undefined;
  rows[570].powerW = Infinity;
  rows[1100].temperatureC = null;
  const data = pack(rows);
  data.fill(NaN, 12 * 60, 13 * 60);
  data[16 * 60 + 8] = rows[1].sampledAt; // finite but outside this block
  const live = snapshot(rows, data);
  const check = compare();
  const custom = { ...channels[0], selector: row => row.sequence % 3 ? -row.currentA : null };
  for (const selected of [channels, channels.slice().reverse(), [channels[5], channels[0]], [channels[0]],
    [custom], [channels[0]], [channels[2], channels[2]], [], channels]) {
    check(live, rows, { channels: selected });
  }
});

test('trace: paused branches, rolling, backwards pan, resize, WebGL switch and unordered fallback', () => {
  const rows = batch(0, 16384).samples;
  const paused = snapshot(rows);
  const revised = rows.slice();
  revised[7234] = { ...rows[7234], voltageV: -1234 };
  const live = snapshot(revised);
  const check = compare();
  const windowAt = first => ({ first, end: first + 12288, startMs: rows[first].sampledAt, spanMs: 122870 });
  check(paused, rows, windowAt(1000));
  check(paused, rows, windowAt(1010));
  check(paused, rows, windowAt(2));
  check(live, revised, windowAt(2));
  check(paused, rows, { ...windowAt(2), rolling: false });
  check(paused, rows, { ...windowAt(2), rolling: false, columns: 32 });
  assert.deepEqual(check(paused, rows, windowAt(2), false).blocks, []);
  check(paused, rows, windowAt(2));
  const unordered = rows.slice();
  unordered[137] = { ...rows[137], sampledAt: rows[4].sampledAt };
  const bad = snapshot(unordered);
  assert.equal(bad.ordered, false);
  check(bad, unordered, {});
  const sorted = bad.toArray().sort((a, b) => a.sampledAt - b.sampledAt);
  check(sorted, sorted, {});
});

test('trace: clipped pages and irregular sampling across multiple display blocks', () => {
  const rows = batch(0, 66048).samples;
  let time = rows[0].sampledAt;
  for (const row of rows) {
    time += row.sequence % 97 === 0 ? 500 : row.sequence % 11;
    row.sampledAt = time;
  }
  const plain = rows.slice(37);
  const live = snapshot(plain, pack(rows));
  assert.ok(live.scopeBlockAt(91));
  const check = compare();
  for (const first of [0, 91, 92, 512, 7]) {
    const end = first + 65001;
    const startMs = plain[first].sampledAt;
    const frame = { first, end, startMs, spanMs: plain[end - 1].sampledAt - startMs, columns: 259 };
    assert.ok(check(live, plain, frame).blocks.length >= 3);
    check(live, plain, { ...frame, first: first + 1, end: end + 1, startMs: plain[first + 1].sampledAt });
  }
});

// Exercise the production decoder and history with unaligned IPC boundaries.
function decodedHistory(rows) {
  const { decodeWavePage } = compile('wavePage.ts')();
  const data = pack(rows);
  let live = history.TelemetryHistory.empty;
  for (let start = 0; start < rows.length; start += 2000) {
    const nextCursor = Math.min(start + 2000, rows.length);
    const count = nextCursor - start;
    const summaries = data.subarray(Math.floor(start / 128) * 60, Math.floor(nextCursor / 128) * 60);
    const wire = new Float64Array(count * 8 + summaries.length);
    for (let i = 0; i < count; i++) {
      const row = rows[start + i];
      wire[i * 8] = row.sampledAt;
      for (let j = 0; j < fields.length; j++) wire[i * 8 + j + 1] = row[fields[j]];
      wire[i * 8 + 7] = row.workSeconds * 8 + 3;
    }
    wire.set(summaries, count * 8);
    live = live.merge(decodeWavePage({ epoch: 'a', lostSamples: 0, nextCursor, count, rows: wire }), 'a');
  }
  return live;
}

test('trace: decoded IPC pages match raw peaks through cross-page groups and clipped windows', () => {
  const rows = batch(0, 65536).samples;
  rows[1999].voltageV = -1234;
  rows[2000].voltageV = 1234;
  const live = decodedHistory(rows);
  assert.ok(live.scopeBlockAt(1920));
  const check = compare();
  const plain = live.toArray();
  for (const first of [11, 21, 2001, 1999]) {
    check(live, plain, { first, end: first + 60000, columns: 150, startMs: rows[first].sampledAt, spanMs: 599990 });
  }
});

if (process.env.PSS_TRACE_BASELINE) test('trace: paired CPU prep, same history and statistics', () => {
  const Base = trace(() => readFileSync(process.env.PSS_TRACE_BASELINE, 'utf8'));
  // Compile both arms fresh: fallback fixtures above exercise polymorphic data.
  const Candidate = trace();
  const rows = batch(0, 368000).samples;
  const live = decodedHistory(rows);
  assert.ok(live.hasScopeBlocks);
  const median = a => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  console.log(process.version, 'decoded pages, 1200 columns, six channels, full statistics; ms/update');
  for (const size of [3000, 360000]) {
    const frame = first => view(live, { first, end: first + size, columns: 1200,
      startMs: rows[first].sampledAt, spanMs: size * 10 });
    const samples = { cold: [], roll100ms: [], back60s: [] };
    for (let round = -5; round < (size === 3000 ? 61 : 17); round++) {
      const start = 6000 + (round + 5) * 3;
      const caches = [new Base(), new Candidate()];
      const order = round % 2 ? [1, 0] : [0, 1];
      for (const [label, frames] of Object.entries({ cold: [frame(start)],
        roll100ms: Array.from({ length: 40 }, (_, i) => frame(start + 10 * (i + 1))),
        back60s: [frame(start + 400 - 6000)] })) {
        const times = [], totals = [];
        for (const i of order) {
          const cache = caches[i];
          const t = performance.now();
          for (const next of frames) totals[i] = cache.update(next);
          times[i] = (performance.now() - t) / frames.length;
        }
        assert.deepEqual(totals[0], totals[1]);
        assert.deepEqual(caches[0].blocks, caches[1].blocks);
        if (round >= 0) samples[label].push(times);
      }
    }
    for (const [label, pairs] of Object.entries(samples)) {
      const [before, after] = [0, 1].map(i => median(pairs.map(pair => pair[i])));
      console.log(size, label, before.toFixed(4), after.toFixed(4), (before / after).toFixed(2) + 'x');
    }
  }
});
