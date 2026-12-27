// node --expose-gc electron/tests/packed-history.bench.mjs [rounds=3] [bulk|live|webgl]
// Fresh V8 process per trial. bulk/live use the same scope code to isolate
// storage; webgl compares each revision's full production CPU upload path.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compile } from './telemetry-fixture.mjs';
import { frame } from './fixtures/packed-history.mjs';

const baseline = '644c5f1c157f4a7058a28c96426ea22e88df99d2';
const root = fileURLToPath(new URL('../../', import.meta.url));
const before = file => execFileSync('git', ['-C', root, 'show', baseline + ':electron/renderer/src/' + file], { encoding: 'utf8' });
const [arg = '3', kind = 'bulk'] = process.argv.slice(2);
assert.ok(['bulk', 'live', 'webgl'].includes(kind), 'expected bulk, live or webgl');
const median = values => values.sort((a, b) => a - b)[values.length >> 1];
if (arg !== 'before' && arg !== 'after') {
  assert.match(arg, /^[13579]$/);
  const results = { before: [], after: [] };
  for (let i = 0; i < Number(arg); i++) {
    for (const label of i % 2 ? ['after', 'before'] : ['before', 'after']) {
      const result = JSON.parse(execFileSync(process.execPath, ['--expose-gc', process.argv[1], label, kind], { encoding: 'utf8' }));
      console.log(label, JSON.stringify(result));
      results[label].push(result);
    }
  }
  for (const [label, runs] of Object.entries(results)) {
    console.log(label, 'median', JSON.stringify(Object.fromEntries(Object.keys(runs[0]).map(k => [k, median(runs.map(r => r[k]))]))));
  }
  for (const run of [...results.before, ...results.after]) assert.equal(run.checksum, results.before[0].checksum);
} else {
  const read = arg === 'before' ? before : undefined;
  const { decodeWavePage } = compile('wavePage.ts', read)();
  const { TelemetryHistory: { empty } } = compile('telemetryHistory.ts', read)();
  const scopeSource = kind === 'webgl' ? read : undefined;
  const model = compile('components/scopeModel.ts', scopeSource)();
  const { ScopeHistory } = compile('components/scopeTrace.ts', scopeSource)({ './scopeModel': model });
  const gpu = kind === 'webgl' && compile('components/scopeWebGL.ts', scopeSource)({ './scopeModel': model });
  const n = 400000, result = {};
  let samples = empty, cursor = 0, checksum = 0;
  const round = n => +n.toFixed(3);
  function memory() {
    global.gc(); global.gc();
    const { heapUsed, arrayBuffers, rss } = process.memoryUsage();
    return { heapUsed, arrayBuffers, rss };
  }
  // Let the TS compiler release transient source/AST caches before the baseline.
  await new Promise(setImmediate);
  const start = memory();
  function measure(name) {
    const m = memory();
    const heap = (m.heapUsed - start.heapUsed) / 1048576, buffers = (m.arrayBuffers - start.arrayBuffers) / 1048576;
    result[name + 'HeapMiB'] = round(heap);
    result[name + 'BuffersMiB'] = round(buffers);
    result[name + 'TotalMiB'] = round(heap + buffers);
    result[name + 'RssDeltaMiB'] = round((m.rss - start.rss) / 1048576);
  }
  function append(raw) {
    const batch = decodeWavePage(raw);
    cursor = batch.samples.at(-1).sequence + 1;
    samples = samples.merge(batch, 'a');
  }
  // Fixture creation is outside the decode/merge timer.
  let load = 0;
  while (cursor < n) {
    const raw = frame(cursor, Math.min(n - cursor, kind === 'live' ? 3 : 8192));
    const t = performance.now();
    append(raw);
    load += performance.now() - t;
  }
  result.loadMs = round(load);
  await new Promise(setImmediate);
  measure('loaded');
  if (gpu) {
    const uploader = Object.assign(Object.create(gpu.ScopeWebGL.prototype), { staging: new Float32Array(0) });
    const scope = new ScopeHistory(), paused = samples;
    const hash = createHash('sha256');
    let bytes = 0, checking = false;
    const resources = { streams: [], gl: { NO_ERROR: 0, getError: () => 0, createBuffer: () => ({}),
      bindBuffer() {}, bufferData() {}, bufferSubData(_, offset, src, start, length) {
        bytes += length * 4;
        if (checking) hash.update(String(offset)).update(src.subarray(start, start + length));
      } } };
    // Driver and GPU time are excluded. Check every uploaded byte outside the timer.
    function upload(data, reset = false) {
      if (reset) scope.reset();
      const first = n - 360001;
      const view = { samples: data, first, end: n, startMs: data.at(first).sampledAt,
        spanMs: 3600000, columns: 1200, rolling: true, channels: model.SCOPE_CHANNELS, statistics: ['avg', 'rms', 'stddev'] };
      const totals = scope.update(view, false);
      if (checking) hash.update(JSON.stringify(totals));
      bytes = 0;
      const t = performance.now();
      for (let i = 0; i < 6; i++) uploader.upload(resources, i, view, { low: -1, high: 1 }, scope.retained);
      const duration = performance.now() - t;
      assert.equal(bytes, (360001 - scope.retained) * 6 * 12);
      return duration;
    }
    result.firstUploadMs = round(upload(paused));
    measure('drawn');
    result.hotUploadMs = round(median(Array.from({ length: 9 }, () => upload(paused, true))));
    checking = true;
    upload(paused, true);
    append(frame(n, 3));
    upload(samples);
    assert.equal(scope.retained, 359998);
    result.tailBytes = bytes;
    // Retain one frozen view while all samples are replaced with the next acquisition.
    while (cursor < n * 2) append(frame(cursor, Math.min(8192, n * 2 - cursor)));
    assert.equal(paused.at(-1).sequence, n - 1);
    assert.equal(samples.at(0).sequence, n);
    upload(paused, true);
    upload(samples);
    assert.equal(scope.retained, 0);
    measure('twoWindows');
    console.log(JSON.stringify({ ...result, checksum: hash.digest('hex') }));
  } else {
    function scan() {
      const t = performance.now();
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const r = samples.at(i);
        sum += r.voltageV + r.currentA + r.powerW + r.temperatureC + r.capacityAh + r.energyWh + r.sampledAt % 100;
      }
      checksum += sum;
      return performance.now() - t;
    }
    result.firstScanMs = round(scan());
    measure('scanned');
    result.hotScanMs = round(median(Array.from({ length: 11 }, scan)));
    const paused = samples;
    const scope = new ScopeHistory();
    function update(raster = false) {
      const sums = scope.update({ samples, first: 0, end: samples.length, startMs: samples.at(0).sampledAt,
        spanMs: n * 10, columns: 1200, rolling: true, channels: model.SCOPE_CHANNELS, statistics: ['min', 'max', 'avg', 'rms', 'stddev'] }, raster);
      checksum += sums[0].sum;
    }
    update();
    const times = [], merges = [];
    let cpu;
    for (let i = 0; i < 2200; i++) {
      if (i === 200) cpu = process.cpuUsage();
      const raw = frame(cursor, 3);
      const t = performance.now();
      append(raw);
      const merged = performance.now();
      update();
      const end = performance.now();
      assert.equal(scope.retained, n - 3);
      if (i >= 200) { times.push(end - t); merges.push(merged - t); }
    }
    const used = process.cpuUsage(cpu);
    result.rollCpuUsPerFrame = round((used.user + used.system) / times.length);
    result.mergeMedianUs = round(median(merges) * 1000);
    result.rollMedianUs = round(median(times) * 1000);
    result.rollP95Us = round(times[Math.ceil(times.length * 0.95) - 1] * 1000);
    // Canvas cell preparation, no DOM or painting. Include the new boundary,
    // require the precise retained suffix on every increment, and hold pause.
    const canvas = [];
    update(true);
    for (let i = 0; i < 550; i++) {
      const raw = frame(cursor, 3);
      const t = performance.now();
      append(raw);
      update(true);
      const elapsed = performance.now() - t;
      assert.equal(scope.retained, n - 3);
      if (i >= 50) canvas.push(elapsed);
    }
    result.canvasMedianUs = round(median(canvas) * 1000);
    result.canvasP95Us = round(canvas[Math.ceil(canvas.length * 0.95) - 1] * 1000);
    assert.equal(paused.at(-1).sequence, n - 1);
    assert.equal(samples.at(0).sequence, cursor - n);
    assert.ok(Number.isFinite(checksum));
    console.log(JSON.stringify({ ...result, checksum }));
  }
}
