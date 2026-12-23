import type { PssApi, TelemetrySample } from '@shared/pss';

type ReadPage = PssApi['getTriggerSamples'];

export async function readCapture(id: string, count: number, read: ReadPage, signal: AbortSignal, progress: (n: number) => void) {
  if (!Number.isSafeInteger(count) || count < 0 || count > 500000) throw new Error('捕获样本数超出范围。');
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

function finite(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

// As in CaptureTrace, use the archive's requested time window, not the current rules.
// The event can occur between samples (e.g. connection loss); never invent a point at t=0.
export function buildTrace(samples: TelemetrySample[], triggeredAt: number, pre: number, post: number) {
  let start = -pre * 1000;
  let end = post * 1000;
  if (!(pre >= 0 && pre <= 300 && post >= 0 && post <= 120 && end > start)) {
    start = end = 0;
    for (const { sampledAt } of samples) {
      if (!finite(sampledAt)) continue;
      start = Math.min(start, sampledAt - triggeredAt);
      end = Math.max(end, sampledAt - triggeredAt);
    }
    const padding = end === start ? 500 : Math.max(20, (end - start) * 0.015);
    start -= padding;
    end += padding;
  }
  const times = samples.map(s => finite(s.sampledAt) ? s.sampledAt - triggeredAt : NaN);
  const visible = (i: number) => times[i] >= start && times[i] <= end;
  const x = (time: number) => (time - start) / (end - start) * 100;
  const order: number[] = [];
  const intervals: number[] = [];
  const stride = Math.max(1, Math.ceil(times.length / 2048));
  for (let i = 0; i < times.length; i++) {
    if (visible(i)) order.push(i);
    if (i % stride === 0 && times[i] > times[i - stride]) intervals.push((times[i] - times[i - stride]) / stride);
  }
  intervals.sort((a, b) => a - b);
  const gap = Math.max(120, (intervals[Math.floor(intervals.length / 2)] ?? 125) * 6);

  const lanes = channels.map(({ key }) => {
    let low = Infinity, high = -Infinity;
    for (const i of order) {
      const value = samples[i][key];
      if (!finite(value)) continue;
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    const y = (i: number) => {
      const value = samples[i]?.[key];
      if (!visible(i) || !finite(value)) return null;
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
    for (const i of order) {
      const value = samples[i][key];
      if (!finite(value)) continue;
      const nextColumn = Math.floor(x(times[i]) * 10);
      const broken = i !== last + 1 || times[i] < times[last] || times[i] - times[last] > gap;
      if (broken || nextColumn !== column) flush();
      if (broken) move = true;
      if (first === -1) first = min = max = i;
      if (value < samples[min][key]!) min = i;
      if (value > samples[max][key]!) max = i;
      column = nextColumn;
      last = i;
    }
    flush();
    return { path, y };
  });

  // Keep acquisition order for plotting, sort only the hover lookup for out-of-order archives.
  order.sort((a, b) => times[a] - times[b]);
  function nearest(fraction: number) {
    const target = start + fraction * (end - start);
    let left = 0, right = order.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (times[order[mid]] < target) left = mid + 1;
      else right = mid;
    }
    const before = order[left - 1], after = order[left];
    const index = after === undefined || target - times[before] <= times[after] - target ? before : after;
    return index !== undefined && Math.abs(times[index] - target) <= gap / 2 ? index : null;
  }
  return { start, end, times, lanes, visible, nearest, x };
}
