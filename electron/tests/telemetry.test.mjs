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

const pageAt = (start, length, epoch = 'a', lost = 0) => ({
  ...batch(start, length, epoch, lost), nextCursor: start + length,
});
const query = (epoch = null, cursor = 0, limit = 2000) => ({ epoch, cursor, limit });
function delayed() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

for (const compactWave of [false, true]) {
  const size = compactWave ? 8192 : 2000;
  const route = compactWave ? 'readWavePage' : 'getSamples';
  const state = { compactWave, connection: { hostBridge: 'ready', mode: 'connected' },
    sessionId: 'one', sourceKind: 'simulation', hasTelemetry: true };

  test(route + ': full retention catch-up starts at the host oldest cursor, then resumes without overlap', async t => {
    const calls = [];
    const end = 51_000 + limit;
    const h = await mount({ getState: async () => state, [route]: async q => {
      calls.push(q);
      const start = q.epoch === null ? 51_000 : q.cursor;
      return pageAt(start, Math.min(size, end - start));
    } });
    t.after(h.dispose);
    const expected = [query(null, 0, size)];
    for (let i = size; i < limit; i += size) expected.push(query('a', 51_000 + i, size));
    assert.deepEqual(calls, expected);
    assert.equal(h.snapshot.samples.length, limit);
    assert.equal(h.snapshot.samples.at(0).sequence, 51_000);
    assert.equal(h.snapshot.samples.at(-1).sequence, end - 1);
    const frozen = h.snapshot.samples;
    await h.tick(33);
    assert.deepEqual(calls.at(-1), query('a', end, size));
    assert.equal(h.snapshot.samples, frozen);
  });

  for (const action of ['refresh', 'confirm']) {
    test(route + ': ' + action + ' invalidates an in-flight long read, replays only from the accepted pair', async t => {
      const calls = [], blocked = delayed();
      const current = { ...state };
      const replies = [pageAt(80, 3), pageAt(83, size), blocked.promise, pageAt(83, size), pageAt(83 + size, 2)];
      const h = await mount({ getState: async () => ({ ...current }), [route]: async q => {
        calls.push(q); return replies.shift();
      } });
      t.after(h.dispose);
      const accepted = h.snapshot.samples;
      await h.tick(33);
      await h.page('trigger'); await h.hide(true);
      if (action === 'confirm') {
        current.setpoint = { voltageV: 5, currentLimitA: 1 };
        await h.confirm(current.setpoint);
        assert.deepEqual(h.snapshot.state.setpoint, current.setpoint);
      } else {
        await h.refresh(); await h.refresh();
      }
      await h.page('scope'); await h.hide(false); await h.tick(33);
      const prefix = [query(null, 0, size), query('a', 83, size), query('a', 83 + size, size)];
      assert.deepEqual(calls, prefix, 'new effect must wait for the old read');
      assert.equal(h.snapshot.samples, accepted);
      blocked.release(pageAt(0, size, 'stale'));
      await h.flush();
      assert.deepEqual(calls, [...prefix, ...prefix.slice(1)]);
      assert.equal(h.snapshot.sampleEpoch, 'a');
      assert.equal(h.snapshot.samples.length, size + 5);
      assert.equal(h.snapshot.samples.at(0), accepted.at(0));
      assert.equal(h.snapshot.samples.at(-1).sequence, 84 + size);
    });
  }

  test(route + ': initial partial failure, subsequent failure and page changes preserve the successful prefix', async t => {
    const calls = [];
    const replies = [pageAt(5, size), null, null, pageAt(5 + size, 2), pageAt(7 + size, 1)];
    const h = await mount({ getState: async () => state, [route]: async q => {
      calls.push(q);
      const page = replies.shift();
      if (!page) throw Error('temporary page failure');
      return page;
    } });
    t.after(h.dispose);
    assert.equal(h.snapshot.samples.length, size);
    await h.page('system'); await h.tick(1000);
    assert.equal(h.snapshot.samples.length, size);
    await h.page('device'); await h.page('automation'); await h.tick(33);
    assert.deepEqual(calls, [query(null, 0, size), ...Array(3).fill(query('a', 5 + size, size)), query('a', 7 + size, size)]);
    assert.equal(h.snapshot.samples.length, size + 3);
    assert.equal(h.snapshot.latest.sequence, 7 + size);
  });
}

test('refresh during initial load with failed metadata drains the pending wave and does not acknowledge discarded results', async t => {
  const blocked = delayed(), calls = [];
  const h = await mount({ getSettings: async () => { throw Error('settings unavailable'); },
    getSamples: async q => { calls.push(q); return calls.length === 1 ? blocked.promise : pageAt(700, 3); } });
  t.after(h.dispose);
  h.pss.getSettings = async () => null;
  await h.tick(33); await h.tick(1000); await h.refresh(); await h.refresh();
  assert.deepEqual(calls, [query()]);
  blocked.release(pageAt(0, 2000, 'discarded'));
  await h.flush();
  assert.deepEqual(calls, [query(), query()]);
  assert.equal(h.snapshot.samples.length, 3);
  assert.equal(h.snapshot.samples.at(0).sequence, 700);
});

test('pending state preempts a long compact load; hide and resume coalesce without advancing the cursor twice', async t => {
  const blocked = delayed(), calls = [];
  const replies = [blocked.promise, pageAt(8192, 8192), pageAt(16384, 3)];
  const h = await mount({ getState: async () => {
    calls.push('state');
    return { compactWave: true, hasTelemetry: true, connection: { hostBridge: 'ready' } };
  }, readWavePage: async q => { calls.push(q); return replies.shift(); } });
  t.after(h.dispose);
  await h.tick(1000); await h.tick(1000);
  await h.page('system'); await h.hide(true); await h.page('scope'); await h.hide(false);
  await h.tick(33);
  assert.deepEqual(calls, ['state', query(null, 0, 8192)]);
  blocked.release(pageAt(0, 8192));
  await h.flush();
  assert.deepEqual(calls, ['state', query(null, 0, 8192), 'state', query('a', 8192, 8192), query('a', 16384, 8192)]);
  assert.equal(h.snapshot.samples.length, 16387);
  assert.equal(h.snapshot.latest.sequence, 16386);
});

test('epoch swap inside a long read, empty/lost responses, legacy batches and bridge restart use paired positions', async t => {
  const calls = [];
  const replies = [batch(80, 3), pageAt(83, 2000), pageAt(420, 2000, 'b'), pageAt(2420, 1, 'b'),
    pageAt(3000, 0, 'b', 579), batch(3000, 0, 'b'), batch(3000, 1, 'b'), pageAt(97, 0, 'c'), pageAt(97, 1, 'c')];
  const h = await mount({ getSamples: async q => { calls.push(q); return replies.shift(); } });
  t.after(h.dispose);
  await h.tick(33);
  assert.equal(h.snapshot.sampleEpoch, 'b');
  assert.equal(h.snapshot.samples.length, 2001);
  assert.equal(h.snapshot.samples.at(0).sequence, 420);
  await h.tick(33);
  assert.equal(h.snapshot.samples.length, 0);
  await h.tick(33); await h.tick(33);
  assert.equal(h.snapshot.samples.at(-1).sequence, 3000);
  await h.tick(33); await h.tick(33);
  assert.deepEqual(calls, [query(), query('a', 83), query('a', 2083), query('b', 2420), query('b', 2421),
    query('b', 3000), query('b', 3000), query('b', 3001), query('c', 97)]);
  h.state.connection = { hostBridge: 'offline', mode: 'disconnected' };
  await h.tick(1000); await h.tick(33);
  assert.equal(h.snapshot.samples.length, 0);
  h.state.compactWave = true;
  h.state.connection = { hostBridge: 'ready', mode: 'connected' };
  h.pss.readWavePage = async q => { calls.push(q); return pageAt(1, 2, 'c'); };
  await h.tick(1000);
  assert.equal(calls.length, 10);
  assert.deepEqual(calls.at(-1), query(null, 0, 8192));
  assert.equal(h.snapshot.samples.at(0).sequence, 1);
});

test('offscreen disconnect retries the failed final page once per state tick, then goes idle until reconnect', async t => {
  const calls = [];
  const replies = [pageAt(0, 4), pageAt(4, 2000), null, null, pageAt(0, 0, 'none'), pageAt(720, 1, 'next')];
  const h = await mount({ getSamples: async q => {
    calls.push(q);
    const page = replies.shift();
    if (!page) throw Error('transient error');
    return page;
  } });
  t.after(h.dispose);
  await h.hide(true);
  Object.assign(h.state, { sessionId: null, sourceKind: 'none', hasTelemetry: false });
  await h.tick(1000);
  assert.equal(h.snapshot.samples.length, 2004);
  assert.equal(calls.length, 3);
  await h.tick(1000);
  assert.equal(calls.length, 4);
  await h.tick(1000); await h.tick(1000);
  assert.equal(h.snapshot.samples.length, 0);
  assert.deepEqual(calls, [query(), query('a', 4), ...Array(3).fill(query('a', 2004))]);
  Object.assign(h.state, { sessionId: 'two', sourceKind: 'hardware', hasTelemetry: true });
  await h.tick(1000);
  assert.deepEqual(calls.at(-1), query('none', 0));
  assert.equal(h.snapshot.samples.at(0).sequence, 720);
});

test('a stale slow state cannot undo confirmed settings or reset the accepted position while changing pages', async t => {
  const calls = [], blocked = delayed();
  const h = await mount({ getSamples: async q => { calls.push(q); return pageAt(q.cursor, 2); } });
  t.after(h.dispose);
  h.pss.getState = () => blocked.promise;
  await h.tick(1000);
  await h.page('trigger');
  h.state.setpoint = { voltageV: 3.3, currentLimitA: 0.1 };
  h.pss.getState = async () => ({ ...h.state });
  await h.confirm(h.state.setpoint);
  await h.page('dashboard');
  assert.deepEqual(calls, [query()]);
  assert.equal(h.snapshot.state.setpoint, h.state.setpoint);
  blocked.release({ connection: { hostBridge: 'offline' } });
  await h.flush();
  assert.deepEqual(calls, [query(), query('a', 2)]);
  assert.equal(h.snapshot.state.setpoint, h.state.setpoint);
  assert.equal(h.snapshot.samples.length, 4);
});

test('compact hardware history cannot reanimate a missing meter or overwrite counters after a clear', async t => {
  const state = { compactWave: true, rustTools: true, sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit',
    hasTelemetry: false, connection: { hostBridge: 'ready', mode: 'connected' } };
  const meter = { ...sample(0), energyWh: 0, capacityAh: 0, workSeconds: 0 };
  const h = await mount({ getState: async () => ({ ...state }), getLatest: async () => state.hasTelemetry ? meter : null,
    readWavePage: async q => pageAt(q.cursor, 300) });
  t.after(h.dispose);
  await h.tick(33);
  assert.equal(h.snapshot.samples.length, 600);
  assert.equal(h.snapshot.latest, null);
  state.hasTelemetry = true;
  await h.tick(1000); await h.tick(33);
  assert.equal(h.snapshot.latest.sequence, 1199);
  assert.equal(h.snapshot.latest.workSeconds, 0);
  assert.equal(h.snapshot.latest.capacityAh, 0);
  assert.equal(h.snapshot.latest.energyWh, 0);
});

test('a new epoch during the first long read reconciles the meter even before the first timer tick', async t => {
  const replies = [pageAt(0, 2000), pageAt(20, 2, 'new')];
  let meters = 0;
  const h = await mount({ getLatest: async () => sample(++meters === 1 ? 1999 : 21), getSamples: async () => replies.shift() });
  t.after(h.dispose);
  assert.equal(meters, 2);
  assert.equal(h.snapshot.latest.sequence, 21);
  assert.equal(h.snapshot.sampleEpoch, 'new');
  assert.equal(h.snapshot.samples.length, 2);
});
