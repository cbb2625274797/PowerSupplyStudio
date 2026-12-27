import assert from 'node:assert/strict';
import test from 'node:test';
import { batch, compile, createApp, history, sample } from './telemetry-fixture.mjs';

const { TelemetryHistory: { empty }, MAX_RETAINED_SAMPLES: limit } = history;
const mount = createApp();
const { selectTrendWindow } = compile('pages/Dashboard.tsx', undefined, '\nexport { selectTrendWindow };')({
  react: {}, 'react/jsx-runtime': {}, 'lucide-react': {}, '../components/TelemetryCanvas': {},
  './DashboardPresets': {}, './DashboardProtection': {}, '../styles/dashboard.css': {},
});

test('history shares immutable pages, preserves doubles, bounds retention and detects true overlap', () => {
  const initial = batch(0, limit);
  const frozen = empty.merge(initial, null);
  assert.equal(limit, 400_000);
  assert.equal(frozen.merge(batch(0, 0), 'a'), frozen);
  assert.equal(frozen.merge(batch(limit - 5, 5), 'a'), frozen);
  let live = frozen;
  let next = limit;
  for (let i = 0; i < 300; i++) {
    const count = [3, 4, 511, 512, 513, 2000][i % 6];
    const page = batch(next - 2, count + 2);
    const prior = live;
    live = live.merge(page, 'a');
    next += count;
    assert.equal(live.length, limit);
    assert.equal(live.at(0).sequence, next - limit);
    assert.equal(live.at(-1), page.samples.at(-1));
    assert.equal(live.at(-1).energyWh, (next - 1) / 1234567);
    assert.equal(prior.indexOf(live.at(0)), count);
    assert.ok(prior.sharesRange(count, live, 0, limit - count));
    assert.equal(prior.at(-1).sequence, next - count - 1);
  }
  assert.equal(live.at(limit), undefined);
  assert.equal(live.at(-limit - 1), undefined);
  assert.equal(frozen.at(0), initial.samples[0]);
  assert.equal(frozen.at(-1), initial.samples.at(-1));
  assert.deepEqual(live.toArray().map(s => s.sequence), Array.from({ length: limit }, (_, i) => next - limit + i));
  const corrected = initial.samples.slice();
  corrected[777] = { ...corrected[777], voltageV: 0.000000123456789 };
  const other = empty.merge({ ...initial, samples: corrected }, null);
  assert.equal(frozen.sharesRange(0, other, 0, limit), false, 'same endpoints are not proof of identical history');
});

test('epoch, lostSamples and gaps discard stale points even on empty responses', () => {
  const old = empty.merge(batch(10, 50), null);
  for (const page of [batch(80, 2), batch(12, 2, 'b'), batch(60, 2, 'a', 5), batch(0, 0, 'b'), batch(0, 0, 'a', 10)]) {
    assert.deepEqual(old.merge(page, 'a').toArray(), page.samples);
  }
});

test('dashboard selects exactly the old rate and visible samples, including ties, reversed and invalid times', () => {
  for (const times of [[], [1], [0, 0, 100, 100], [null, NaN, Infinity], [0, 60001, 30, 60000, null],
    [1, 2, 2, 3, 60_002], Array.from({ length: limit }, (_, i) => i * 10)]) {
    const samples = times.map((sampledAt, i) => ({ ...sample(i), sampledAt }));
    const split = Math.floor(samples.length / 2);
    const series = empty.merge({ ...batch(0, 0), samples: samples.slice(0, split) }, null)
      .merge({ ...batch(0, 0), samples: samples.slice(split) }, 'a');
    const valid = samples.filter(s => Number.isFinite(s.sampledAt));
    const end = valid.at(-1)?.sampledAt;
    const seconds = valid.length ? Math.min(60, Math.max(1, (end - valid[0].sampledAt) / 1000)) : 60;
    const recent = valid.filter(s => s.sampledAt >= end - seconds * 1000);
    const span = recent.length > 1 ? (end - recent[0].sampledAt) / 1000 : 0;
    for (const input of [samples, series]) {
      const window = selectTrendWindow(input);
      assert.equal(window.count, recent.length);
      assert.equal(window.rate, span > 0 ? (recent.length - 1) / span : 0);
      assert.equal(window.windowSeconds, seconds);
      assert.deepEqual(Array.from({ length: window.visible.length - window.first }, (_, i) => window.visible.at(i + window.first)),
        recent.filter(s => s.sampledAt <= end));
    }
  }
  let history = empty.merge(batch(0, 512), null);
  const late = sample(512);
  late.sampledAt = 1;
  history = history.merge({ ...batch(0, 0), samples: [late] }, 'a');
  assert.equal(history.ordered, false);
  assert.equal(history.merge(batch(513, limit), 'a').ordered, true);
});

test('live pages keep 33 ms updates regardless of rate, equal values, empty replies and replay', async t => {
  let calls = 0;
  const h = await mount({ getSamples: async ({ limit }) => {
    assert.equal(limit, 2000);
    return ++calls < 5 ? batch(0, 0) : batch(calls - 5, 1);
  } });
  t.after(h.dispose);
  Object.assign(h.state, { sampleRateHz: 0, sessionId: null, sourceKind: 'replay', isReplaying: true });
  await h.tick(1000);
  for (const page of ['dashboard', 'scope', 'automation', 'device']) {
    await h.page(page);
    for (let i = 0; i < 12; i++) {
      const before = calls;
      await h.tick(33);
      assert.equal(calls, before + 1);
      if (calls >= 5) assert.equal(h.snapshot.latest.sequence, calls - 5);
    }
  }
});

test('hidden, trigger, system and local preview release the fast timer; resume fetches immediately', async t => {
  let calls = 0, latestCalls = 0;
  const h = await mount({ getSamples: async () => batch(calls++, 1), getLatest: async () => { latestCalls++; return null; } });
  t.after(h.dispose);
  for (const [stop, resume] of [[() => h.hide(true), () => h.hide(false)],
    [() => h.page('trigger'), () => h.page('automation')], [() => h.page('system'), () => h.page('scope')],
    [h.preview, h.preview]]) {
    await stop();
    const before = calls;
    for (let i = 0; i < 30; i++) await h.tick(33);
    assert.equal(calls, before);
    await h.tick(1000);
    assert.equal(calls, before + 1, 'offscreen live cursor remains warm');
    await resume();
    assert.equal(calls, before + 2, 'no wait for another timer');
    assert.equal(h.snapshot.samples.length, calls);
    assert.equal(h.snapshot.latest.sequence, calls - 1);
  }
  assert.equal(latestCalls, 5, 'meter is independent of the waveform');
});

test('resuming during a request queues a single catch-up behind pending state and retains every page', async t => {
  const h = await mount({ getSamples: async () => batch(0, 1) });
  t.after(h.dispose);
  const order = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const replies = [blocked, batch(1, 2000), batch(2001, 2000), batch(4001, 5)];
  h.pss.getSamples = async () => { order.push('page'); return replies.shift(); };
  h.pss.getState = async () => { order.push('state'); return h.state; };
  await h.tick(33);
  await h.tick(1000);
  await h.hide(true); await h.hide(false); await h.hide(false);
  await h.tick(33);
  assert.deepEqual(order, ['page']);
  release(batch(1, 0));
  await h.flush();
  assert.deepEqual(order, ['page', 'state', 'page', 'page', 'page']);
  assert.equal(h.snapshot.samples.length, 4006);
  assert.equal(h.snapshot.latest.sequence, 4005);
});

test('an empty new epoch on resume refreshes the independent DP200 meter immediately, not on the next second', async t => {
  const h = await mount({ getSamples: async () => batch(0, 4), getLatest: async () => sample(3) });
  t.after(h.dispose);
  await h.hide(true);
  Object.assign(h.state, { sessionId: 'second', sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit' });
  const meter = { ...sample(0), voltageV: 3.3333333333 };
  let reads = 0;
  h.pss.getSamples = async () => { reads++; return batch(0, 0, 'b'); };
  h.pss.getLatest = async () => meter;
  await h.hide(false);
  assert.equal(reads, 1);
  assert.equal(h.snapshot.state.sessionId, 'second');
  assert.equal(h.snapshot.samples.length, 0);
  assert.equal(h.snapshot.latest, meter);
  await h.tick(33);
  assert.equal(reads, 2);
  assert.equal(h.snapshot.latest, meter);
});

test('partial catch-up failure keeps advanced pages; session reset and host recovery cannot restore stale counters', async t => {
  const h = await mount({ getSamples: async () => batch(0, 1) });
  t.after(h.dispose);
  Object.assign(h.state, { sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit' });
  const cleared = { ...sample(0), workSeconds: 0, energyWh: 0, capacityAh: 0 };
  h.pss.getLatest = async () => cleared;
  h.pss.getSamples = async () => batch(1, 0);
  await h.tick(1000);
  const pages = [batch(1, 2000), null, batch(2001, 1)];
  h.pss.getSamples = async () => { const page = pages.shift(); if (!page) throw Error('offline failure'); return page; };
  await h.tick(33); await h.tick(33);
  assert.equal(h.snapshot.samples.length, 2002);
  assert.equal(h.snapshot.latest.energyWh, 0);
  assert.equal(h.snapshot.latest.voltageV, sample(2001).voltageV);
  await h.hide(true);
  Object.assign(h.state, { sessionId: null, hasTelemetry: false, sourceKind: 'none' });
  h.pss.getLatest = async () => null;
  let calls = 0;
  h.pss.getSamples = async () => { calls++; return batch(0, 0, 'empty'); };
  await h.tick(1000); await h.tick(1000);
  assert.equal(calls, 1, 'read the empty reset once while offscreen');
  assert.equal(h.snapshot.sampleEpoch, 'empty');
  assert.equal(h.snapshot.samples.length, 0);
  assert.equal(h.snapshot.latest, null);
  Object.assign(h.state, { sessionId: 'two', hasTelemetry: true, sourceKind: 'hardware' });
  h.pss.getSamples = async () => batch(61, 1, 'next');
  h.pss.getLatest = async () => sample(61);
  await h.tick(1000);
  assert.equal(h.snapshot.latest.energyWh, sample(61).energyWh);
  h.state.connection = { hostBridge: 'offline', mode: 'disconnected' };
  await h.tick(1000);
  assert.equal(h.snapshot.sampleEpoch, null);
  h.state.connection = { hostBridge: 'ready', mode: 'connected' };
  h.pss.getSamples = async () => batch(0, 2, 'restart');
  h.pss.getLatest = async () => sample(1);
  await h.tick(1000);
  assert.equal(h.snapshot.sampleEpoch, 'restart');
  assert.equal(h.snapshot.samples.length, 2);
  assert.equal(h.snapshot.latest.sequence, 1);
});
