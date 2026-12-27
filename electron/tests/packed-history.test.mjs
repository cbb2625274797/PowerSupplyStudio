// node --test electron/tests/packed-history.test.mjs (no host or renderer process)
import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, history, batch } from './telemetry-fixture.mjs';
import { frame } from './fixtures/packed-history.mjs';

const { decodeWavePage } = compile('wavePage.ts')();
const { TelemetryHistory: { empty }, MAX_RETAINED_SAMPLES: cap } = history;
const decode = (first, count) => decodeWavePage(frame(first, count));
const { latestFromWave } = compile('latestFromWave.ts')();
const model = compile('components/scopeModel.ts')();
const { ScopeHistory } = compile('components/scopeTrace.ts')({ './scopeModel': model });
const view = samples => ({ samples, first: 0, end: samples.length, startMs: samples.at(0).sampledAt,
  spanMs: 4000000, columns: 1000, rolling: true, channels: model.SCOPE_CHANNELS,
  statistics: ['min', 'max', 'avg', 'rms', 'peakToPeak', 'stddev', 'windowDelta'] });

test('packed: batch, history, pause and cursor share identities even across clipped slabs', () => {
  const raw = frame(47, 8192);
  raw.rows[513 * 8 + 1] = -0;
  raw.rows[513 * 8 + 2] = Number.MIN_VALUE;
  const page = decodeWavePage(raw);
  const paused = empty.merge(page, null);
  raw.rows.fill(NaN);
  const overlap = decode(47 + 8192 - 1027, 2048);
  const live = paused.merge(overlap, 'a');
  assert.equal(live.length, 8192 + 1021);
  assert.equal(paused.merge(page, 'a'), paused);
  assert.ok(paused.sharesRange(0, live, 0, paused.length));
  assert.equal(live.at(8192), overlap.samples[1027]);
  assert.equal(live.at(8191), paused.at(-1));
  assert.notEqual(live.at(8191), overlap.samples[1026]);
  assert.equal(live.indexOf(overlap.samples[1026]), -1);
  const cursor = page.samples.at(513);
  assert.equal(cursor.voltageV, -0);
  assert.equal(cursor.currentA, Number.MIN_VALUE);
  assert.equal(live.indexOf(cursor), 513);
  assert.equal(live.indexOf(cursor, 514), -1);
  assert.equal(paused.toArray()[513], cursor);
  assert.equal(page.samples.slice(513)[0], cursor);
  assert.equal(JSON.parse(JSON.stringify(cursor)).workSeconds, 4294967295);
  assert.equal(empty.merge(page, null).at(513), cursor);
  assert.ok(!paused.sharesRange(0, empty.merge(decode(47, 8192), null), 0, paused.length));
});

test('packed: small polls, JSON joins and meter spreads preserve values and identity', () => {
  let live = empty;
  for (const count of [1, 3, 32, 33, 511, 512, 513, 8192]) {
    const page = decode(live.length, count);
    const first = live.length;
    live = live.merge(page, 'a');
    const point = live.at(-1);
    assert.equal(point, page.samples.at(-1));
    assert.equal(live.at(first), page.samples[0]);
    const current = { state: { sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit' },
      sampleEpoch: 'a', latest: { workSeconds: 1, energyWh: 2, capacityAh: 3 } };
    const latest = latestFromWave(current, point, 'a');
    assert.equal(latest.workSeconds, 1);
    assert.equal(latest.voltageV, point.voltageV);
    assert.equal(latest.sampledAt, point.sampledAt);
    const json = batch(live.length, 2);
    live = live.merge(json, 'a');
    assert.equal(live.at(-1), json.samples[1]);
  }
  const edited = decode(0, 1024);
  const original = empty.merge(edited, null);
  edited.samples[177] = { ...batch(177, 1).samples[0], voltageV: null };
  const revised = empty.merge(edited, null);
  assert.notEqual(original.at(177).voltageV, null);
  assert.equal(revised.at(177), edited.samples[177]);
  assert.ok(!original.sharesRange(0, revised, 0, 1024));
  assert.ok(original.sharesRange(178, revised, 178, 846));
});

test('packed: cross-batch blocks, sentinel, invalid time ordering, loss, gaps and epoch replacement', () => {
  const start = empty.merge(decode(0, 125), null);
  const raw = frame(125, 1200);
  raw.rows[1200 * 8 + 60] = NaN;
  const live = start.merge(decodeWavePage(raw), 'a');
  raw.rows.fill(NaN);
  assert.equal(start.hasScopeBlocks, false);
  assert.equal(live.scopeBlockAt(0)[0], 1);
  assert.equal(live.scopeBlockAt(128), undefined);
  assert.equal(live.scopeBlockAt(512)[0], 1 + 4 / 1024);
  const stats = samples => new ScopeHistory().update(view(samples), false);
  assert.deepEqual(stats(live), stats(live.toArray()));
  const bad = frame(live.length, 513);
  bad.rows[0] = 0;
  const unordered = live.merge(decodeWavePage(bad), 'a');
  assert.equal(unordered.ordered, false);
  assert.equal(unordered.scopeBlockAt(0), undefined);
  assert.equal(unordered.toArray()[live.length].sampledAt, 0);
  for (const page of [decode(live.length + 1, 100), { ...decode(0, 57), epoch: 'b' },
    { ...decode(0, 57), lostSamples: 1 }, { ...decode(0, 0), lostSamples: 1 }]) {
    const reset = live.merge(page, 'a');
    assert.equal(reset.length, page.samples.length);
    assert.equal(reset.at(0), page.samples[0]);
  }
});

test('packed: 400k eviction, paused snapshot, rolling retention and unvisited shared slots', () => {
  let live = empty;
  while (live.length < cap) live = live.merge(decode(live.length, Math.min(8192, cap - live.length)), 'a');
  const paused = live, scope = new ScopeHistory();
  scope.update(view(live), false);
  let next = cap;
  for (const count of [3, 4, 513, 3, 8192, 511, 3]) {
    const prior = live;
    live = live.merge(decode(next, count), 'a');
    next += count;
    assert.equal(live.length, cap);
    assert.equal(prior.indexOf(live.at(0)), count);
    assert.ok(prior.sharesRange(count, live, 0, cap - count));
    scope.update(view(live), false);
    assert.equal(scope.retained, cap - count);
    // Slot end residues survive partial and multiple full page evictions.
    const head = next - cap;
    for (let seq = Math.ceil(head / 128) * 128; seq + 128 <= next; seq += 128) {
      assert.equal(live.scopeBlockAt(seq - head)[0], 1 + (seq / 128 % 101) / 1024);
      assert.equal(live.scopeBlockAt(seq - head + 1), undefined);
    }
  }
  assert.equal(paused.at(-1).sequence, cap - 1);
  assert.equal(live.at(0), paused.at(next - cap));
  assert.equal(live.at(-cap - 1), undefined);
  assert.equal(live.at(cap), undefined);
  assert.equal(paused.scopeBlockAt(0)[0], 1);
});

test('packed: a cold page and a tail copy never walk all row handles', () => {
  // Count actual lookups, not a renderer timing threshold. Even including
  // validation, each summary should need at most its two endpoint readings.
  const instrumented = compile('wavePage.ts', undefined, '\nexport { WaveSlab };')();
  const proto = instrumented.WaveSlab.prototype, original = proto.point;
  let reads = 0;
  proto.point = function (sequence) { reads++; return original.call(this, sequence); };
  const page = instrumented.decodeWavePage(frame(0, 8191));
  const paused = empty.merge(page, null);
  assert.ok(reads < 140, 'bulk load visited ' + reads + ' rows');
  const live = paused.merge(decode(8191, 3), 'a');
  reads = 0;
  assert.ok(paused.sharesRange(0, live, 0, paused.length));
  assert.equal(reads, 0);
  assert.equal(paused.at(7986), live.at(7986));
  assert.equal(Object.getOwnPropertyDescriptor(page.samples, '7986').value, live.at(7986));
});

test('packed: edited interior spikes and gaps invalidate only their own summaries, never a paused snapshot', () => {
  const page = decode(0, 8192);
  const oldPoint = page.samples[177];
  const paused = empty.merge(page, null);
  const snapshot = paused.scopeBlockAt(128).slice();
  const render = samples => {
    const trace = new ScopeHistory();
    const sums = trace.update({ ...view(samples), spanMs: 81920, columns: 32 });
    return { sums, peaks: trace.blocks.flatMap(block => block.cells.map(cell => cell.peaks)) };
  };
  const before = render(paused);
  for (const voltageV of [999, null]) {
    page.samples[177] = { ...oldPoint.toJSON(), voltageV };
    const live = empty.merge(page, null);
    assert.equal(live.scopeBlockAt(128), undefined);
    assert.ok(live.scopeBlockAt(0) && live.scopeBlockAt(256));
    const actual = render(live);
    assert.deepEqual(actual, render(live.toArray()));
    assert.equal(actual.sums[0].count, voltageV == null ? 8191 : 8192);
    if (voltageV == null) assert.ok(actual.peaks[0][0].afterGap);
    else assert.equal(actual.peaks[0][0].max, 999);
    assert.equal(paused.at(177), oldPoint);
    assert.deepEqual(paused.scopeBlockAt(128), snapshot);
    assert.deepEqual(render(paused), before);
  }
  page.samples[177] = oldPoint;
  assert.ok(empty.merge(page, null).scopeBlockAt(128));
});

test('packed: edits in tiny polls and open slab tails survive later clean polls until the group closes', () => {
  for (const [start, count, index] of [[125, 3, 1], [35, 1, 0], [40, 32, 7], [0, 101, 77], [0, 255, 177]]) {
    const prefix = empty.merge(decode(0, start), null);
    const page = decode(start, count);
    const original = page.samples[index];
    const clean = prefix.merge(page, 'a');
    page.samples[index] = { ...original.toJSON(), voltageV: -55 };
    const changed = prefix.merge(page, 'a');
    const offset = Math.floor((start + index) / 128) * 128;
    const complete = history => {
      const next = history.merge(decode(history.length, 3), 'a');
      return next.merge(decode(next.length, 512 - next.length), 'a');
    };
    const revised = complete(changed), untouched = complete(clean);
    assert.equal(untouched.at(start + index), original);
    assert.equal(revised.at(start + index), page.samples[index]);
    assert.ok(untouched.scopeBlockAt(offset));
    assert.equal(revised.scopeBlockAt(offset), undefined);
    assert.ok(revised.scopeBlockAt(offset + 128));
    const stats = samples => new ScopeHistory().update(view(samples), false);
    assert.deepEqual(stats(revised), stats(revised.toArray()));
    assert.equal(stats(revised)[0].min, -55);
    assert.equal(stats(untouched)[0].min, 1);
    assert.equal(complete(changed).scopeBlockAt(offset), undefined);
  }
});

test('packed: whole block replacements, copied arrays and immutable handles preserve prior reads', () => {
  const page = decode(0, 512), prior = empty.merge(page, null);
  const replacement = page.samples.slice(128, 256).map(p => ({ ...p.toJSON(), currentA: 19 }));
  const copied = { ...page, samples: page.samples.slice() };
  copied.samples.splice(128, 128, ...replacement);
  page.samples.splice(128, 128, ...replacement);
  for (const edited of [page, copied]) {
    const live = empty.merge(edited, null);
    assert.equal(live.scopeBlockAt(128), undefined);
    assert.ok(live.scopeBlockAt(0) && live.scopeBlockAt(256));
    assert.equal(new ScopeHistory().update(view(live), false)[1].max, 19);
    assert.equal(live.at(172), replacement[44]);
  }
  assert.ok(prior.scopeBlockAt(128));
  assert.notEqual(prior.at(172).currentA, 19);
  assert.throws(() => { prior.at(172).sequence = 0; }, TypeError);
});

test('packed: all tails and interior getters publish complete meter data without enumerable readings', () => {
  const current = { state: { sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit' },
    sampleEpoch: 'a', latest: { workSeconds: 0, energyWh: 0, capacityAh: 0 } };
  for (const count of [1, 3, 32, 33, 513]) {
    const page = decode(0, count);
    for (const point of [page.samples[0], page.samples.at(-1)]) {
      assert.equal(Object.hasOwn(point, 'voltageV'), false);
      const before = point.toJSON();
      assert.deepEqual(latestFromWave(current, point, 'a'), { ...before, ...current.latest });
      assert.equal(latestFromWave(current, point, 'b'), point);
      assert.deepEqual(point.toJSON(), before);
    }
  }
});
