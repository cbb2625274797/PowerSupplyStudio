// Offline only. From electron/: node --test tests/scope-blocks.test.mjs
// Optional 400k benchmark: $env:PSS_SCOPE_BENCH='1'; node --expose-gc tests/scope-blocks.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { batch, compile, history } from './telemetry-fixture.mjs';

const model = compile('components/scopeModel.ts')();
const { ScopeHistory } = compile('components/scopeTrace.ts')({ './scopeModel': model });
const { TelemetryHistory, MAX_RETAINED_SAMPLES } = history;
const channels = model.SCOPE_CHANNELS;
const statistics = ['min', 'max', 'avg', 'rms', 'peakToPeak', 'stddev', 'absolutePeak',
  'coefficientOfVariation', 'crestFactor', 'windowDelta'];
const fields = ['voltageV', 'currentA', 'powerW', 'temperatureC', 'energyWh', 'capacityAh'];
const view = (samples, extra = {}) => ({ samples, first: 0, end: samples.length, startMs: samples.at(0).sampledAt,
  spanMs: 3600000, columns: 1200, rolling: true, channels, statistics, ...extra });
const stats = (samples, extra, cache = new ScopeHistory()) => cache.update(view(samples, extra), false);
const append = (samples, scopeBlocks, base = TelemetryHistory.empty, epoch = 'a', lostSamples = 0) =>
  base.merge({ samples, scopeBlocks, epoch, lostSamples }, 'a');

// Generate the wire layout independently of renderer grouping/caching.
function pack(rows) {
  const data = new Float64Array(Math.floor(rows.length / 128) * 60);
  let pos = 0;
  for (let start = 0; start + 128 <= rows.length; start += 128) {
    for (const key of fields) {
      let min = Infinity, max = -Infinity, sum = 0, sumSq = 0, mean = 0, m2 = 0, minTime, maxTime;
      for (let i = 0; i < 128; i++) {
        const row = rows[start + i], value = row[key];
        if (value < min) { min = value; minTime = row.sampledAt; }
        if (value > max) { max = value; maxTime = row.sampledAt; }
        sum += value;
        sumSq += value * value;
        const delta = value - mean;
        mean += delta / (i + 1);
        m2 += delta * (value - mean);
      }
      data.set([rows[start][key], rows[start + 127][key], min, max, sum, sumSq, mean, m2, minTime, maxTime], pos);
      pos += 10;
    }
  }
  return data;
}

function monitor(row) {
  let reads = 0;
  const value = row.voltageV;
  Object.defineProperty(row, 'voltageV', { get() { reads++; return value; } });
  return () => reads;
}

test('scope: tiny cross-page appends, clipped ends, channel order, statistics masks and warm cache', () => {
  const rows = batch(0, 1280).samples;
  rows[750].voltageV = 4000;
  const data = pack(rows);
  let live = TelemetryHistory.empty;
  for (let start = 3; start < rows.length; start += 7) {
    const end = Math.min(rows.length, start + 7);
    live = append(rows.slice(start, end), data.subarray(Math.floor(start / 128) * 60, Math.floor(end / 128) * 60), live);
  }
  data.fill(NaN); // the transport can reuse its buffer after merge
  const plain = rows.slice(3);
  const expected = stats(plain);
  const reads = monitor(rows[750]);
  const cache = new ScopeHistory();
  assert.deepEqual(stats(live, {}, cache), expected);
  assert.equal(reads(), 0);
  assert.equal(expected[0].max, 4000);
  assert.equal(live.at(747), rows[750]);
  for (const mask of [[], ['avg'], ['crestFactor'], ['coefficientOfVariation'], statistics]) {
    const options = { statistics: mask, channels: [channels[5], channels[0], channels[3]], first: 222, end: 1100 };
    assert.deepEqual(stats(live, options, cache), stats(plain, options));
  }
  const scaled = { channels: [{ ...channels[0], selector: row => row.voltageV * -3 }] };
  const standard = { channels: [channels[0]] };
  for (const option of [standard, scaled, standard]) assert.deepEqual(stats(live, option, cache), stats(plain, option));
  assert.deepEqual(stats(live, { first: 744, end: 750 }), stats(plain, { first: 744, end: 750 }));
});

test('scope: a cached partial tail becomes a complete native block, then leaves a rolling window', () => {
  const rows = batch(0, 384).samples;
  rows[150].voltageV = 999;
  const data = pack(rows);
  const active = new ScopeHistory();
  const prefix = append(rows.slice(0, 251), data.slice(0, 60));
  stats(prefix, {}, active);
  const expected = stats(rows);
  const reads = monitor(rows[150]);
  const live = append(rows.slice(251), data.slice(60), prefix);
  assert.deepEqual(stats(live, {}, active), expected);
  assert.equal(reads(), 0);
  assert.ok(stats(live, { first: 151 }, active)[0].max < 999);
  assert.equal(stats(prefix, {}, active)[0].max, 999);
  assert.equal(prefix.scopeBlockAt(128), undefined);
});

test('scope: NaN sentinel or one non-finite field rejects only its block; malformed payloads fall back', () => {
  const rows = batch(0, 384).samples;
  const expected = stats(rows);
  const data = pack(rows);
  const broken = data.slice();
  broken.fill(NaN, 0, 60);
  broken[179] = Infinity; // even unused peak times invalidate the entire block
  const watches = [2, 130, 258].map(i => monitor(rows[i]));
  assert.deepEqual(stats(append(rows, broken)), expected);
  assert.deepEqual(watches.map(read => read()), [1, 0, 1]);
  for (const bad of [undefined, Array.from(data), new Float32Array(data), data.slice(1), new Float64Array(180),
    new Float64Array(181), { length: 180, slice() { assert.fail(); } }]) {
    const h = append(rows, bad);
    assert.equal(h.scopeBlockAt(128), undefined);
    assert.deepEqual(stats(h), expected);
  }
  const head = append(rows.slice(40), broken);
  assert.deepEqual(stats(head), stats(rows.slice(40)));
  assert.ok(head.scopeBlockAt(88));
});

test('scope: no summary leakage across duplicates, replacements, reordered samples or paused branches', () => {
  const rows = batch(0, 512).samples;
  const data = pack(rows);
  const paused = append(rows, data);
  const revised = rows.slice();
  revised[5] = { ...rows[5], voltageV: -1234 };
  const other = append(revised, pack(revised), paused, 'b');
  const cache = new ScopeHistory();
  assert.equal(stats(other, {}, cache)[0].min, -1234);
  assert.deepEqual(stats(paused, {}, cache), stats(rows));
  assert.equal(append(revised, pack(revised), paused), paused);
  const prefix = append(revised.slice(0, 55));
  const joined = append(rows, data, prefix);
  assert.equal(joined.scopeBlockAt(0), undefined);
  assert.ok(joined.scopeBlockAt(128));
  assert.deepEqual(stats(joined), stats(revised));
  const lost = append(rows.slice(55), data, prefix, 'a', 1);
  assert.deepEqual(stats(lost), stats(rows.slice(55)));
  const swapped = rows.slice();
  [swapped[4], swapped[5]] = [rows[5], rows[4]];
  const reordered = append(swapped, data);
  assert.equal(reordered.ordered, false);
  assert.equal(reordered.scopeBlockAt(0), undefined);
  const sorted = reordered.toArray().sort((a, b) => a.sampledAt - b.sampledAt);
  sorted[7] = { ...sorted[7], voltageV: 12345 };
  sorted.scopeBlocks = data;
  assert.equal(stats(sorted)[0].max, 12345);
  const wrongSeq = rows.slice();
  wrongSeq[20] = { ...rows[20], sequence: 21 };
  assert.equal(append(wrongSeq, data).scopeBlockAt(0), undefined);
});

test('scope: retention cuts into a native block without changing a frozen snapshot', () => {
  const rows = batch(0, MAX_RETAINED_SAMPLES + 29).samples;
  rows[4].voltageV = 500;
  const full = append(rows.slice(0, MAX_RETAINED_SAMPLES), pack(rows));
  const live = append(rows.slice(MAX_RETAINED_SAMPLES), undefined, full);
  assert.equal(live.at(0), rows[29]);
  assert.equal(live.scopeBlockAt(0), undefined);
  assert.ok(live.scopeBlockAt(99));
  assert.deepEqual(stats(live, { end: 700 }), stats(rows.slice(29, 729)));
  assert.equal(stats(full, { end: 700 })[0].max, 500);
  const oversized = append(rows, pack(rows));
  assert.ok(oversized.scopeBlockAt(99));
  assert.deepEqual(stats(oversized, { end: 700 }), stats(rows.slice(29, 729)));
});

test('scope: long runs preserve exact raw grouping across missing blocks, masks and rolling edges', () => {
  const rows = batch(0, 128 * 201).samples;
  for (let i = 0; i < rows.length; i++) {
    // Reassociation changes the small residuals between large opposite terms.
    rows[i].powerW = [1e15, -1e15, 0.1][Math.floor(i / 128) % 3];
    rows[i].currentA = i % 2 ? 0 : -0;
  }
  const data = pack(rows);
  for (const block of [66, 67, 134]) {
    data.fill(NaN, block * 60, (block + 1) * 60);
    rows[block * 128 + 1].temperatureC = null; // channel counts can diverge
  }
  const cache = new ScopeHistory();
  const live = append(rows.slice(11), data);
  const plain = rows.slice(11);
  assert.ok(live.scopeBlockAt(117));
  assert.equal(live.scopeBlockAt(116), undefined); // same slot, wrong end
  assert.equal(live.scopeBlockAt(118), undefined);
  for (const mask of [statistics, ['avg'], ['rms'], ['stddev'], []]) {
    for (const shift of [0, 1, 3, 4, 117, 118, 128, 256]) {
      const options = { first: shift, end: plain.length - 256 + shift, statistics: mask,
        channels: [channels[3], channels[2], channels[1], channels[0], channels[5], channels[4]] };
      assert.deepEqual(stats(live, options, cache), stats(plain, options));
    }
  }
});

test('scope: diverging tails share only sealed summaries, including after a full run', () => {
  const rows = batch(0, 128 * 67).samples;
  const split = rows.length - 35;
  const data = pack(rows);
  const paused = append(rows.slice(0, split), data.slice(0, -60));
  const left = append(rows.slice(split), data.slice(-60), paused);
  const revised = rows.slice();
  revised[split] = { ...rows[split], voltageV: -1000 };
  const right = append(revised.slice(split), pack(revised.slice(-128)), paused);
  const cache = new ScopeHistory();
  for (const [snapshot, plain] of [[left, rows], [paused, rows.slice(0, split)], [right, revised], [left, rows]]) {
    assert.deepEqual(stats(snapshot, {}, cache), stats(plain));
  }
  assert.equal(paused.scopeBlockAt(rows.length - 128), undefined);
  assert.notEqual(left.scopeBlockAt(rows.length - 128), right.scopeBlockAt(rows.length - 128));
});

if (process.env.PSS_SCOPE_BENCH === '1') test('scope: offline A/B, six channels, full statistics, no raster', () => {
  const rows = batch(0, 400000).samples;
  const data = pack(rows);
  // Same sample references in both arms, but independent immutable history pages.
  // Prepare transport payloads outside timings. Recompute on every cold pass.
  const pages = [];
  for (let start = 0; start < rows.length; start += 2000) {
    const end = start + 2000;
    pages.push({ rows: rows.slice(start, end), data: data.subarray(Math.floor(start / 128) * 60, Math.floor(end / 128) * 60) });
  }
  const cases = [false, true].map(native => ({ native, cold: [], warm: [], merge: [], combined: [] }));
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);
  for (let round = -2; round < 9; round++) {
    const results = [];
    for (const c of round % 2 ? cases.slice().reverse() : cases) {
      global.gc?.();
      let t = performance.now();
      let merged = TelemetryHistory.empty;
      for (const page of pages) merged = append(page.rows, c.native ? page.data : undefined, merged);
      const mergeMs = performance.now() - t;
      assert.equal(merged.length, rows.length);
      const cache = new ScopeHistory();
      t = performance.now();
      const cold = stats(merged, { end: 399900 }, cache);
      const coldMs = performance.now() - t;
      t = performance.now();
      let warm;
      for (let j = 1; j <= 25; j++) warm = stats(merged, { first: 4 * j, end: 399900 + 4 * j }, cache);
      const warmMs = (performance.now() - t) / 25;
      results.push([cold, warm]);
      if (round >= 0) {
        c.cold.push(coldMs); c.warm.push(warmMs); c.merge.push(mergeMs); c.combined.push(mergeMs + coldMs);
      }
    }
    assert.deepEqual(results[0], results[1]);
  }
  for (const c of cases) console.log(c.native ? 'native' : 'raw', 'median ms',
    { merge: median(c.merge), cold: median(c.cold), combined: median(c.combined), warmRolling: median(c.warm) });
});
