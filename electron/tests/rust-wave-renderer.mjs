// Test-only bundle. The real renderer-facing API traverses contextBridge,
// preload, main and the same offline Rust child for both transports.
import { readWavePage } from '../renderer/src/wavePage';
import { TelemetryHistory } from '../renderer/src/telemetryHistory';
import { ScopeHistory } from '../renderer/src/components/scopeTrace';
import { SCOPE_CHANNELS, SCOPE_STATISTICS } from '../renderer/src/components/scopeModel';

const count = 400000;
const fields = ['sequence', 'sampledAt', 'voltageV', 'currentA', 'powerW', 'temperatureC', 'energyWh',
  'capacityAh', 'mode', 'outputOn', 'workSeconds'];
const now = () => performance.now();
const median = values => +[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3);
function check(ok, reason) { if (!ok) throw new Error(reason); }
function view(samples, first = 0, end = samples.length) {
  return { samples, first, end, startMs: samples.at(first).sampledAt, spanMs: 3600000,
    columns: 1500, rolling: true, channels: SCOPE_CHANNELS, statistics: SCOPE_STATISTICS.map(s => s.key) };
}
async function history(read, limit, epoch) {
  const t = now();
  let cursor = 0, pages = 0, samples = TelemetryHistory.empty;
  do {
    const page = await read({ epoch, cursor, limit });
    check(page.epoch === epoch && !page.lostSamples && page.samples.length === Math.min(limit, count - cursor)
      && page.nextCursor === cursor + page.samples.length, 'bad page at ' + cursor);
    samples = samples.merge(page, epoch);
    cursor = page.nextCursor;
    pages++;
  } while (cursor < count);
  const ms = now() - t;
  check(samples.length === count && pages === Math.ceil(count / limit), 'history length');
  return { samples, ms, pages };
}
function summarise(samples) {
  const full = view(samples);
  const start = now();
  const sums = new ScopeHistory().update(full, false);
  const cold = now() - start;
  const sliding = new ScopeHistory();
  const warm = [];
  for (let i = 0; i < 25; i++) {
    const window = view(samples, 173 + i * 3, count - 72 + i * 3);
    const time = now();
    const stats = sliding.update(window, false);
    if (i > 0) warm.push(now() - time);
    if (i === 24) sums.push(...stats);
  }
  return { sums, cold, warm: median(warm) };
}
export async function run(rounds) {
  const api = window.pss;
  const initial = await api.getWaveBlock({ epoch: null, cursor: 0, limit: 1 });
  const epoch = initial.epoch;
  const modes = { json: { read: query => api.getSamples(query), limit: 2000 }, compact: { read: readWavePage, limit: 8192 } };
  const results = { json: {}, compact: {} };
  const keys = Object.keys(modes);
  const order = i => i % 2 ? keys : [...keys].reverse();
  for (const [label, limit] of [['empty', 1], ['page3', 3], ['page20', 20], ['page2000', 2000]]) {
    const query = { epoch, cursor: label === 'empty' ? count : 15001, limit };
    for (let i = 0; i < 51; i++) for (const key of order(i)) {
      const before = now();
      const page = await modes[key].read(query);
      const ms = now() - before;
      check(page.samples.length === (label === 'empty' ? 0 : limit), 'bad ' + label);
      if (i >= 10) (results[key][label] ??= []).push(ms);
    }
  }
  const times = [];
  for (let round = 1; round <= rounds; round++) {
    const current = {};
    for (const key of order(round)) {
      const { read, limit } = modes[key];
      const { samples, ms, pages } = await history(read, limit, epoch);
      const { sums, cold, warm } = summarise(samples);
      current[key] = { samples, sums, pages };
      for (const [label, value] of Object.entries({ load400k: ms, coldStats: cold, warmStats: warm }))
        (results[key][label] ??= []).push(value);
    }
    const { json, compact } = current;
    check(json.pages === 200 && compact.pages === 49, 'pagination');
    for (let i = 0; i < count; i++) {
      const row = json.samples.at(i), other = compact.samples.at(i);
      if (i % 128 === 0) check(compact.samples.scopeBlockAt(i)?.length === 60 && !json.samples.scopeBlockAt(i), 'summary missing ' + i);
      for (const field of fields) check(Object.is(row[field], other[field]), 'row field ' + field);
    }
    for (let n = 0; n < json.sums.length; n++) {
      const a = json.sums[n], b = compact.sums[n];
      for (const k of Object.keys(a)) check(Object.is(a[k], b[k]), 'summary mismatch ' + n + ':' + k);
    }
    check(compact.sums[0].max === 29.999 && compact.sums[0].count === count, 'lost peak');
    times.push(keys.map(key => +results[key].load400k.at(-1).toFixed(1)));
  }
  const medians = {};
  for (const key of keys) medians[key] = Object.fromEntries(Object.entries(results[key]).map(([name, data]) => [name, median(data)]));
  return { count, fields: fields.length, rounds, groups: count / 128, times, medians };
}
