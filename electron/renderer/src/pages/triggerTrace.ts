import type { PssApi, TelemetrySample } from '@shared/pss';

type ReadPage = PssApi['getTriggerSamples'];

function checkCount(count: number) {
  if (!Number.isSafeInteger(count) || count < 0 || count > 500000) throw new Error('捕获样本数超出范围。');
}

export async function readCapture(id: string, count: number, read: ReadPage, signal: AbortSignal, progress: (n: number) => void) {
  checkCount(count);
  const result: TelemetrySample[] = [];
  let cursor = 0;
  while (cursor < count) {
    signal.throwIfAborted();
    const limit = Math.min(2000, count - cursor);
    const page = await read(id, cursor, limit);
    signal.throwIfAborted();
    if (page.captureId !== id || page.total !== count || !Array.isArray(page.samples)
      || !page.samples.length || page.samples.length > limit || page.nextCursor !== cursor + page.samples.length) {
      throw new Error('捕获编号、总数或分页游标不一致，请刷新档案。');
    }
    result.push(...page.samples);
    cursor = page.nextCursor;
    progress(cursor);
  }
  return result;
}

export const channels = [
  { key: 'voltageV', unit: 'V', color: '#ba97ff' },
  { key: 'currentA', unit: 'A', color: '#4ee0aa' },
  { key: 'powerW', unit: 'W', color: '#ffbe5d' },
] as const;

export type CaptureColumns = Record<'sampledAt' | typeof channels[number]['key'], Float64Array>;
export type TraceSamples = TelemetrySample[] | CaptureColumns;
export type ReadCaptureBlock = PssApi['getCaptureBlock'];

// Keep only the four full-resolution plot columns. Never retain IPC buffers or
// materialize per-sample objects. A failed block invalidates the whole read.
export async function readCaptureBlocks(id: string, count: number, read: ReadCaptureBlock,
  signal: AbortSignal, progress: (n: number) => void): Promise<CaptureColumns> {
  checkCount(count);
  signal.throwIfAborted();
  const sampledAt = new Float64Array(count), voltageV = new Float64Array(count);
  const currentA = new Float64Array(count), powerW = new Float64Array(count);
  let cursor = 0, previous = -Infinity, expectedStride: number | undefined;
  while (cursor < count) {
    const limit = Math.min(16384, count - cursor);
    const page = await read(id, cursor, limit);
    signal.throwIfAborted();
    const rows = page?.rows;
    const stride = page?.stride === undefined ? 8 : page.stride;
    expectedStride ??= stride;
    if ((stride !== 4 && stride !== 8) || expectedStride !== stride) throw new Error('捕获投影无效或已变化。');
    if (!(rows instanceof Float64Array) || !rows.length || rows.length % stride || rows.length > limit * stride
      || page.captureId !== id || page.total !== count || page.nextCursor !== cursor + rows.length / stride) {
      throw new Error('捕获编号、总数、数据块或分页游标不一致，请刷新档案。');
    }
    for (let j = 0; j < rows.length; j += stride) {
      const time = rows[j];
      if (!Number.isFinite(time) || time < previous || Math.abs(time) > 8640000000000000
        || !Number.isFinite(rows[j + 1]) || !Number.isFinite(rows[j + 2]) || !Number.isFinite(rows[j + 3])
        || (stride === 8 && (!Number.isFinite(rows[j + 4]) || !Number.isFinite(rows[j + 5]) || !Number.isFinite(rows[j + 6])
          || !Number.isFinite(rows[j + 7])))) throw new Error('捕获时间倒退或样本数据无效，请刷新档案。');
      sampledAt[cursor] = previous = time;
      voltageV[cursor] = rows[j + 1];
      currentA[cursor] = rows[j + 2];
      powerW[cursor++] = rows[j + 3];
    }
    progress(cursor);
    signal.throwIfAborted();
  }
  return { sampledAt, voltageV, currentA, powerW };
}

// As in CaptureTrace, use the archive's requested time window, not the current rules.
// The event can occur between samples (e.g. connection loss); never invent a point at t=0.
export function buildTrace(samples: TraceSamples, triggeredAt: number, pre: number, post: number) {
  const count = Array.isArray(samples) ? samples.length : samples.sampledAt.length;
  const times = new Float64Array(count);
  const columns = Array.isArray(samples) ? {
    voltageV: new Float64Array(count), currentA: new Float64Array(count), powerW: new Float64Array(count),
  } : samples;
  const intervals: number[] = [];
  const stride = Math.max(1, Math.ceil(count / 2048));
  let start = -pre * 1000, end = post * 1000;
  const auto = !(pre >= 0 && pre <= 300 && post >= 0 && post <= 120 && end > start);
  if (auto) start = end = 0;
  let ordered = true;
  for (let i = 0; i < count; i++) {
    let stamp: number | null;
    if (Array.isArray(samples)) {
      const sample = samples[i];
      stamp = sample.sampledAt;
      columns.voltageV[i] = sample.voltageV ?? NaN;
      columns.currentA[i] = sample.currentA ?? NaN;
      columns.powerW[i] = sample.powerW ?? NaN;
    } else {
      stamp = samples.sampledAt[i];
    }
    const t = times[i] = stamp != null && Number.isFinite(stamp) ? stamp - triggeredAt : NaN;
    if (!Number.isFinite(t)) { ordered = false; continue; }
    if (i && t < times[i - 1]) ordered = false;
    if (auto) { start = Math.min(start, t); end = Math.max(end, t); }
    if (i % stride === 0 && t > times[i - stride]) intervals.push((t - times[i - stride]) / stride);
  }
  if (auto) {
    const padding = end === start ? 500 : Math.max(20, (end - start) * 0.015);
    start -= padding;
    end += padding;
  }
  const visible = (i: number) => times[i] >= start && times[i] <= end;
  const x = (time: number) => (time - start) / (end - start) * 100;
  intervals.sort((a, b) => a - b); // At most 2048 values, not the full sample array.
  const gap = Math.max(120, (intervals[Math.floor(intervals.length / 2)] ?? 125) * 6);

  // Binary-search the timestamp column directly. Only irregular legacy archives
  // need a separate sorted index; plotting always stays in acquisition order.
  let from = 0, to = count;
  let order: number[] | undefined;
  if (ordered) {
    while (from < to && times[from] < start) from++;
    while (to > from && times[to - 1] > end) to--;
  } else {
    order = [];
    for (let i = 0; i < count; i++) if (visible(i)) order.push(i);
    order.sort((a, b) => times[a] - times[b]);
  }
  const lanes = channels.map(({ key }) => {
    const values = columns[key];
    let low = Infinity, high = -Infinity;
    for (let i = from; i < to; i++) {
      const value = values[i];
      if ((!ordered && !visible(i)) || !Number.isFinite(value)) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    const y = (i: number) => {
      const value = values[i];
      if (!visible(i) || !Number.isFinite(value)) return null;
      return high === low ? 50 : 90 - 80 * (value - low) / (high - low);
    };
    // Bound SVG detail per continuous run. Preserve first, both extremes in time order,
    // and last in each column; inspection below still indexes the full resolution samples.
    let path = '', column = -1, first = -1, last = -1, min = -1, max = -1;
    let move = true;
    function flush() {
      if (first < 0) return;
      let previous = -1;
      for (const i of [first, Math.min(min, max), Math.max(min, max), last]) {
        if (i === previous) continue;
        path += `${move ? 'M' : 'L'}${x(times[i]).toFixed(3)} ${y(i)!.toFixed(2)}${move ? 'h0' : ''}`;
        previous = i;
        move = false;
      }
      first = -1;
    }
    for (let i = from; i < to; i++) {
      const value = values[i];
      if ((!ordered && !visible(i)) || !Number.isFinite(value)) continue;
      const nextColumn = Math.floor(x(times[i]) * 10);
      const broken = i !== last + 1 || times[i] < times[last] || times[i] - times[last] > gap;
      if (broken || nextColumn !== column) flush();
      if (broken) move = true;
      if (first === -1) first = min = max = i;
      if (value < values[min]) min = i;
      if (value > values[max]) max = i;
      column = nextColumn;
      last = i;
    }
    flush();
    return { path, y, values };
  });

  function nearest(fraction: number) {
    const target = start + fraction * (end - start);
    const limit = order ? order.length : to;
    let left = from, right = limit;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (times[order ? order[mid] : mid] < target) left = mid + 1;
      else right = mid;
    }
    const before = left > from ? (order ? order[left - 1] : left - 1) : -1;
    const after = left < limit ? (order ? order[left] : left) : -1;
    const index = before < 0 ? after : after < 0 || target - times[before] <= times[after] - target ? before : after;
    return index >= 0 && Math.abs(times[index] - target) <= gap / 2 ? index : null;
  }
  return { start, end, times, lanes, visible, nearest, x };
}
