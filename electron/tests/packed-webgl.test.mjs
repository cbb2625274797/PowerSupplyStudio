// WebGL driver double only. Exercise the real uploader, canonical selectors,
// clipping, retained suffix and byte layout, without requiring a GPU.
import assert from 'node:assert/strict';
import test from 'node:test';
import { batch, compile, history } from './telemetry-fixture.mjs';
import { frame } from './fixtures/packed-history.mjs';
const { decodeWavePage } = compile('wavePage.ts')();
const model = compile('components/scopeModel.ts')();
const { ScopeHistory } = compile('components/scopeTrace.ts')({ './scopeModel': model });
const { ScopeWebGL } = compile('components/scopeWebGL.ts')({ './scopeModel': model });
const { empty } = history.TelemetryHistory;
const lane = { low: -0.149818133, high: 2.781030112 };
const channels = [...model.SCOPE_CHANNELS].reverse();
function scene(samples, first, end = samples.length) {
  return { samples, first, end, startMs: samples.at(first).sampledAt + 0.125, spanMs: 3600000,
    columns: 1200, rolling: true, channels, statistics: ['avg', 'rms'] };
}
function fixture() {
  const gpu = Object.assign(Object.create(ScopeWebGL.prototype), { staging: new Float32Array(0) });
  const uploads = [];
  const resources = { streams: [], gl: { NO_ERROR: 0, getError: () => 0, createBuffer: () => ({}),
    bindBuffer() {}, bufferData() {}, bufferSubData(_, offset, src, start, length) {
      uploads.push({ offset, data: src.slice(start, start + length) });
    } } };
  return (view, retained = 0) => {
    uploads.length = 0;
    for (let channel = 0; channel < view.channels.length; channel++) gpu.upload(resources, channel, view, lane, retained);
    return uploads;
  };
}

test('WebGL raw staging: clipped slabs, mixed pages, gaps and custom selectors agree byte for byte', () => {
  const first = decodeWavePage(frame(31, 6097));
  let data = empty.merge(first, null);
  const ordinary = batch(6128, 11);
  ordinary.samples[1].voltageV = null;
  ordinary.samples[2].currentA = NaN;
  ordinary.samples[3].powerW = Infinity;
  ordinary.samples[4].energyWh = -0;
  data = data.merge(ordinary, 'a').merge(decodeWavePage(frame(6139, 3)), 'a');
  const next = frame(6134, 4089);
  next.rows[200 * 8 + 3] = 1.234567890123456;
  data = data.merge(decodeWavePage(next), 'a');
  const array = data.toArray();
  for (const [first, end] of [[0, data.length], [415, data.length - 101], [6030, 6223], [511, 638], [511, 639]]) {
    const v = scene(data, first, end);
    v.channels = [...channels, { ...channels[0], selector: row => row.voltageV == null ? null : row.voltageV * 2 }];
    assert.deepEqual(fixture()(v), fixture()({ ...v, samples: array }));
  }
});

test('WebGL raw staging: 400k, pause, six channels, no point allocation on upload and 216-byte incremental tail', () => {
  let history = empty;
  while (history.length < 400000) history = history.merge(decodeWavePage(frame(history.length, Math.min(8192, 400000 - history.length))), 'a');
  const paused = history, scope = new ScopeHistory(), upload = fixture();
  const view = scene(history, 39999);
  scope.update(view, false);
  const at = history.at;
  let reads = 0;
  history.at = function (i) { reads++; return at.call(this, i); };
  const full = upload(view);
  assert.equal(reads, 0);
  assert.equal(full.length, 6);
  for (const [channel, { offset, data }] of full.entries()) {
    assert.equal(offset, 0);
    assert.equal(data.length, 360001 * 3);
    for (const i of [0, 1, 196, 511, 512, 8191, 8192, 100000, 359999, 360000]) {
      const point = history.at(view.first + i);
      assert.equal(data[3 * i], Math.fround(point.sampledAt - view.startMs));
      assert.equal(data[3 * i + 1], Math.fround(channels[channel].selector(point) - (lane.low + (lane.high - lane.low) / 2)));
      assert.equal(data[3 * i + 2], 1);
    }
  }
  history = history.merge(decodeWavePage(frame(400000, 3)), 'a');
  const live = scene(history, 39999);
  scope.update(live, false);
  assert.equal(scope.retained, 359998);
  const tail = upload(live, scope.retained);
  assert.equal(tail.reduce((n, { data }) => n + data.byteLength, 0), 216);
  assert.ok(tail.every(({ offset }) => offset === 360001 * 12));
  assert.equal(paused.at(-1).sequence, 399999);
  assert.equal(history.at(-1).sequence, 400002);
  // A new renderer after context restore has no retained GPU buffers.
  assert.deepEqual(fixture()(live, scope.retained), fixture()({ ...live, samples: history.toArray() }));
});
