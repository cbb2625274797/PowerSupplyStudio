import type { TelemetrySeries } from '../telemetryHistory';
import type { TelemetrySample } from '@shared/pss';
import { SCOPE_CHANNEL_BY_KEY, type ScopeChannelDef, type ScopeStatisticKey } from './scopeModel';

// Blocks live on a fixed time grid. The viewport moves over the grid, rather
// than assigning every historical sample to another pixel on every append.
const BLOCK_COLUMNS = 128;
const STAT_SAMPLES = 128;
// Rust wire order is independent of selection and display order.
const STAT_OFFSET: Record<ScopeChannelDef['key'], number> = {
  voltageV: 0, currentA: 10, powerW: 20, temperatureC: 30, energyWh: 40, capacityAh: 50,
};

interface Summary {
  count: number;
  first: number | null;
  last: number | null;
  min: number;
  max: number;
  sum: number;
  sumSq: number;
  mean: number;
  m2: number;
}

interface StatBlock {
  length: number;
  totals: Summary[];
}

interface Peak {
  min: number;
  max: number;
  minTime: number;
  maxTime: number;
  // Extrema above cover the first continuous run. Only broken columns need
  // the rest of their samples to preserve gaps within a single physical pixel.
  afterGap?: (number | null)[];
}

interface Cell {
  column: number;
  sample: TelemetrySample;
  length: number;
  peaks: Peak[];
}

interface Block {
  id: number;
  length: number;
  first: TelemetrySample;
  last: TelemetrySample;
  cells: Cell[];
}

interface Calculations {
  average: boolean;
  rms: boolean;
  moments: boolean;
}

export interface ScopeTraceView {
  samples: TelemetrySeries;
  first: number;
  end: number;
  startMs: number;
  spanMs: number;
  columns: number;
  channels: ScopeChannelDef[];
  statistics: ScopeStatisticKey[];
  rolling: boolean;
}

export interface TraceLane {
  left: number;
  right: number;
  top: number;
  bottom: number;
  low: number;
  high: number;
}

export interface TraceFrame {
  key: ScopeChannelDef['key'];
  lane: TraceLane | null;
  lineWidth: number;
  dim: boolean;
  glow: boolean;
}

interface Strip {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  geometry: string;
  offset: number;
  lastStableColumn: number;
}

function emptySummary(): Summary {
  return { count: 0, first: null, last: null, min: Infinity, max: -Infinity, sum: 0, sumSq: 0, mean: 0, m2: 0 };
}

// Combine raw-sample moments, never averages of averages. Recombining bounded
// blocks also avoids cancellation from repeatedly subtracting expired values.
function merge(total: Summary, part: Summary, calc: Calculations): void {
  if (!part.count) return;
  if (!total.count) total.first = part.first;
  const count = total.count + part.count;
  if (calc.moments) {
    const delta = part.mean - total.mean;
    total.m2 += part.m2 + delta * delta * total.count * part.count / count;
    total.mean += delta * part.count / count;
  }
  total.count = count;
  total.last = part.last;
  total.min = Math.min(total.min, part.min);
  total.max = Math.max(total.max, part.max);
  if (calc.average) total.sum += part.sum;
  if (calc.rms) total.sumSq += part.sumSq;
}

// A bounded run keeps each channel's accumulators local without regrouping
// additions. Carry the running totals across runs, never merge run subtotals.
const RUN_LIMIT = 64;
function mergeRun(totals: Summary[], channels: ScopeChannelDef[], calc: Calculations,
  run: Readonly<Float64Array>[], size: number): void {
  for (let i = 0; i < totals.length; i++) {
    const p = STAT_OFFSET[channels[i].key];
    const total = totals[i];
    if (!total.count) total.first = run[0][p];
    let { count, min, max, sum, sumSq, mean, m2 } = total;
    for (let j = 0; j < size; j++) {
      const data = run[j];
      const next = count + STAT_SAMPLES;
      if (calc.moments) {
        const delta = data[p + 6] - mean;
        m2 += data[p + 7] + delta * delta * count * STAT_SAMPLES / next;
        mean += delta * STAT_SAMPLES / next;
      }
      count = next;
      min = Math.min(min, data[p + 2]);
      max = Math.max(max, data[p + 3]);
      if (calc.average) sum += data[p + 4];
      if (calc.rms) sumSq += data[p + 5];
    }
    total.count = count;
    total.last = run[size - 1][p + 1];
    total.min = min;
    total.max = max;
    total.sum = sum;
    total.sumSq = sumSq;
    total.mean = mean;
    total.m2 = m2;
  }
}

// Statistics follow acquisition sequence boundaries, never display pixels. A
// resize must not change floating-point grouping or cause a new publication.
function summarize(view: ScopeTraceView, previous: Map<TelemetrySample, StatBlock> | undefined) {
  const { samples, first, end, channels, statistics } = view;
  const calc = {
    average: statistics.includes('avg'),
    rms: statistics.includes('rms') || statistics.includes('crestFactor'),
    moments: statistics.includes('stddev') || statistics.includes('coefficientOfVariation'),
  };
  const native = !Array.isArray(samples) && samples.ordered && samples.hasScopeBlocks
    && channels.every(def => def.selector === SCOPE_CHANNEL_BY_KEY[def.key]?.selector) ? samples : undefined;
  const blocks = new Map<TelemetrySample, StatBlock>();
  const totals = channels.map(emptySummary);
  const run: Readonly<Float64Array>[] = [];
  let index = first;
  while (index < end) {
    if (native) {
      let size = 0;
      while (size < RUN_LIMIT && index + STAT_SAMPLES <= end) {
        const packed = native.scopeBlockAt(index);
        if (!packed) break; // Clip or missing summary: resume raw grouping here.
        run[size++] = packed;
        index += STAT_SAMPLES;
      }
      if (size) mergeRun(totals, channels, calc, run, size);
      if (size === RUN_LIMIT) continue;
      if (index === end) break;
    }
    const start = index;
    const sample = samples.at(start)!;
    const id = Math.floor(sample.sequence / STAT_SAMPLES);
    let block = previous?.get(sample);
    // The overlap was checked by retainedSamples. Only the two open ends of
    // the window can have gained or lost samples within an existing block.
    if (block && start + block.length <= end && (start + block.length === end
      || Math.floor(samples.at(start + block.length)!.sequence / STAT_SAMPLES) !== id)) {
      index += block.length;
    } else {
      const sums = channels.map(emptySummary);
      do {
        const current = samples.at(index++)!;
        for (let channel = 0; channel < channels.length; channel += 1) {
          const value = channels[channel].selector(current);
          if (value == null) continue;
          const sum = sums[channel];
          if (!sum.count) sum.first = value;
          sum.last = value;
          sum.min = Math.min(sum.min, value);
          sum.max = Math.max(sum.max, value);
          sum.count += 1;
          if (calc.average) sum.sum += value;
          if (calc.rms) sum.sumSq += value * value;
          if (calc.moments) {
            const delta = value - sum.mean;
            sum.mean += delta / sum.count;
            sum.m2 += delta * (value - sum.mean);
          }
        }
      } while (index < end && Math.floor(samples.at(index)!.sequence / STAT_SAMPLES) === id);
      block = { length: index - start, totals: sums };
    }
    blocks.set(sample, block);
    for (let i = 0; i < totals.length; i += 1) merge(totals[i], block.totals[i], calc);
  }
  return { blocks, totals };
}

function readCell(view: ScopeTraceView, column: number, first: number, end: number): Cell {
  const peaks: Peak[] = view.channels.map(() => ({ min: Infinity, max: -Infinity, minTime: 0, maxTime: 0 }));
  for (let index = first; index < end; index += 1) {
    const sample = view.samples.at(index)!;
    for (let channel = 0; channel < peaks.length; channel += 1) {
      const value = view.channels[channel].selector(sample);
      const peak = peaks[channel];
      if (value == null || peak.afterGap) {
        (peak.afterGap ??= []).push(value);
        continue;
      }
      if (value < peak.min) { peak.min = value; peak.minTime = sample.sampledAt!; }
      if (value > peak.max) { peak.max = value; peak.maxTime = sample.sampledAt!; }
    }
  }
  return { column, sample: view.samples.at(first)!, length: end - first, peaks };
}

// Only full, dense Canvas rebuilds pay for the wire-to-display mapping.
// Keep the ordinary linear walk for short windows and rolling edge repairs.
function denseReader(view: ScopeTraceView, columnAt: (index: number) => number) {
  const { samples, end, channels } = view;
  if (end - view.first < Math.max(4096, view.columns * STAT_SAMPLES / 2)
    || Array.isArray(samples) || !samples.ordered || !samples.hasScopeBlocks) return;
  const slots = { voltageV: -1, currentA: -1, powerW: -1, temperatureC: -1, energyWh: -1, capacityAh: -1 };
  const offsets: number[] = [];
  for (const def of channels) {
    const offset = STAT_OFFSET[def.key];
    if (def.selector !== SCOPE_CHANNEL_BY_KEY[def.key]?.selector || slots[def.key] !== -1) return;
    slots[def.key] = offsets.length;
    offsets.push(offset);
  }
  const { voltageV, currentA, powerW, temperatureC, energyWh, capacityAh } = slots;
  return (column: number, first: number): Cell => {
    // Search by the original projection, not its floating-point inverse.
    let stop = first + 1;
    let step = 1;
    while (first + step < end && columnAt(first + step) === column) {
      stop = first + step + 1;
      step *= 2;
    }
    let high = Math.min(end, first + step);
    while (stop < high) {
      const mid = (stop + high) >>> 1;
      if (columnAt(mid) === column) stop = mid + 1;
      else high = mid;
    }

    const peaks = channels.map(() => ({ min: Infinity, max: -Infinity, minTime: 0, maxTime: 0 }));
    const v = peaks[voltageV], a = peaks[currentA], w = peaks[powerW];
    const t = peaks[temperatureC], wh = peaks[energyWh], ah = peaks[capacityAh];
    for (let i = first; i < stop;) {
      const row = samples.at(i)!;
      const data = i + STAT_SAMPLES <= stop && row.sequence % STAT_SAMPLES === 0 && samples.scopeBlockAt(i);
      if (data) {
        const lastTime = samples.at(i + STAT_SAMPLES - 1)!.sampledAt!;
        for (let j = 0; j < peaks.length; j++) {
          const p = offsets[j], peak = peaks[j];
          const min = data[p + 2], max = data[p + 3];
          const lo = data[p + 8], hi = data[p + 9];
          if (lo < row.sampledAt! || lo > lastTime || hi < row.sampledAt! || hi > lastTime) {
            return readCell(view, column, first, stop);
          }
          // Rust statistics prefer -0 for min and +0 for max. Canvas uses
          // strict comparisons: recover the first zero (both sign and time).
          if ((min < peak.min && Object.is(min, -0)) || (max > peak.max && Object.is(max, 0))) {
            for (let k = i; k < i + STAT_SAMPLES; k++) {
              const sample = samples.at(k)!;
              const value = sample[channels[j].key];
              if (value === 0) { addPeak(peak, value, sample.sampledAt!); break; }
            }
          }
          if (min < peak.min) { peak.min = min; peak.minTime = lo; }
          if (max > peak.max) { peak.max = max; peak.maxTime = hi; }
        }
        i += STAT_SAMPLES;
        continue;
      }
      // Direct field reads for the unaligned fragments. A gap requires the
      // entire original column, including every point after the first break.
      const time = row.sampledAt!;
      if ((v && !addPeak(v, row.voltageV, time)) || (a && !addPeak(a, row.currentA, time))
        || (w && !addPeak(w, row.powerW, time)) || (t && !addPeak(t, row.temperatureC, time))
        || (wh && !addPeak(wh, row.energyWh, time)) || (ah && !addPeak(ah, row.capacityAh, time))) {
        return readCell(view, column, first, stop);
      }
      i++;
    }
    return { column, sample: samples.at(first)!, length: stop - first, peaks };
  };
}

function addPeak(peak: Peak, value: number | null | undefined, time: number): boolean {
  if (value == null || !Number.isFinite(value)) return false;
  if (value < peak.min) { peak.min = value; peak.minTime = time; }
  if (value > peak.max) { peak.max = value; peak.maxTime = time; }
  return true;
}

// The input contract is immutable samples, retained suffix + new batch. Compare
// references only: sequence/time alone cannot identify a corrected reading.
function retainedSamples(previous: ScopeTraceView, next: ScopeTraceView): number {
  if (next.startMs < previous.startMs || next.first >= next.end) return 0;
  const from = previous.samples === next.samples ? next.first
    : previous.samples.indexOf(next.samples.at(next.first)!, previous.first);
  const overlap = previous.end - from;
  if (from < previous.first || overlap <= 0 || overlap > next.end - next.first) return 0;
  if (previous.samples !== next.samples) {
    if (!Array.isArray(previous.samples) && !Array.isArray(next.samples)) {
      return previous.samples.sharesRange(from, next.samples, next.first, overlap) ? overlap : 0;
    }
    for (let i = from, j = next.first; i < previous.end; i += 1, j += 1) {
      if (previous.samples.at(i)! !== next.samples.at(j)!) return 0;
    }
  }
  return overlap;
}

export class ScopeHistory {
  private view?: ScopeTraceView;
  private signature = '';
  private origin = 0;
  private offset = 0;
  private blocks: Block[] = [];
  private stats?: ReturnType<typeof summarize>;
  private strips = new Map<number, Strip>();
  // Number of samples in the new prefix proven identical to the old suffix.
  retained = 0;

  reset(): void {
    this.retained = 0;
    this.view = undefined;
    this.blocks = [];
    this.stats = undefined;
    this.strips.clear();
  }

  update(next: ScopeTraceView, rasterize = true): Summary[] {
    const { samples, first, end, columns, spanMs, channels, statistics } = next;
    const signature = `${channels.map((def) => def.key)}/${statistics}`;
    const previous = this.view;
    const sameFields = signature === this.signature
      && channels.every((def, i) => def.selector === previous?.channels[i]?.selector);
    const sameGrid = previous && previous.columns === columns && previous.spanMs === spanMs
      && previous.rolling === next.rolling;
    const unchanged = sameFields && previous?.samples === samples && previous.first === first && previous.end === end;
    this.retained = unchanged ? end - first : previous && sameFields ? retainedSamples(previous, next) : 0;
    if (!unchanged || !this.stats) this.stats = summarize(next, this.retained ? this.stats?.blocks : undefined);
    this.view = next;
    this.signature = signature;

    // WebGL consumes raw samples. Do not build Canvas-only cells or keep both
    // raster and GPU caches alive when switching renderers.
    if (!rasterize) {
      this.blocks.length = 0;
      this.strips.clear();
      return this.stats.totals;
    }
    if (this.blocks.length && unchanged && sameGrid && previous.startMs === next.startMs) return this.stats.totals;
    const reuse = this.blocks.length && this.retained && sameGrid && next.rolling && previous.startMs <= next.startMs;
    if (!reuse) {
      this.origin = next.startMs;
      this.strips.clear();
    }
    const old = reuse ? this.blocks : [];
    const blocks: Block[] = [];
    const columnAt = (index: number) => Math.floor((samples.at(index)!.sampledAt! - this.origin) / spanMs * (columns - 1));
    const dense = reuse ? undefined : denseReader(next, columnAt);
    let prior = 0;
    let index = first;
    while (index < end) {
      const id = Math.floor(columnAt(index) / BLOCK_COLUMNS);
      while (prior < old.length && old[prior].id < id) prior += 1;
      const cached = old[prior]?.id === id ? old[prior] : undefined;
      const limit = (id + 1) * BLOCK_COLUMNS;
      let block: Block;
      if (cached && cached.first === samples.at(index)! && cached.last === samples.at(index + cached.length - 1)!
        && index + cached.length <= end && (index + cached.length === end || columnAt(index + cached.length) >= limit)) {
        block = cached;
        index += cached.length;
      } else {
        const start = index;
        const cells: Cell[] = [];
        let cursor = 0;
        while (index < end) {
          const column = columnAt(index);
          if (column >= limit) break;
          while (cached && cursor < cached.cells.length && cached.cells[cursor].column < column) cursor += 1;
          const cell = cached?.cells[cursor];
          if (cell && cell.column === column && cell.sample === samples.at(index)!
            && index + cell.length <= end && (index + cell.length === end || columnAt(index + cell.length) !== column)) {
            cells.push(cell);
            index += cell.length;
          } else if (dense) {
            const fresh = dense(column, index);
            cells.push(fresh);
            index += fresh.length;
          } else {
            const lo = index++;
            while (index < end && columnAt(index) === column) index += 1;
            cells.push(readCell(next, column, lo, index));
          }
        }
        block = { id, first: samples.at(start)!, last: samples.at(index - 1)!, length: index - start, cells };
      }
      blocks.push(block);
    }
    this.blocks = blocks;
    this.offset = (next.startMs - this.origin) / spanMs * (columns - 1);
    return this.stats.totals;
  }

  // One immutable native-pixel strip per channel, not a copy of the last
  // displayed frame. Repaint both moving boundaries from the actual cells.
  paint(ctx: CanvasRenderingContext2D, channel: number, lane: TraceLane, scaleX: number, scaleY: number,
    lineWidth: number, glow: boolean, cacheable: boolean): void {
    const view = this.view!;
    const def = view.channels[channel];
    const width = lane.right - lane.left;
    const height = Math.max(1, lane.bottom - lane.top);
    const span = Math.max(1e-9, lane.high - lane.low);
    const step = width / (view.columns - 1);
    const x = (column: number) => lane.left + (column - this.offset) * step;
    // The destination is clipped to the lane; projecting an off-scale value
    // to the boundary instead would change the slope of crossing segments.
    const y = (value: number) => lane.bottom - (value - lane.low) / span * height;
    const lastBlock = this.blocks.at(-1)!;
    const lastCell = lastBlock.cells.at(-1)!;
    const atHead = view.samples.at(view.end - 1)!.sampledAt === view.startMs + view.spanMs;
    const stroke = (target: CanvasRenderingContext2D, from: number, to: number) => {
      target.beginPath();
      let started = false;
      for (let b = from; b < to; b += 1) {
        for (const cell of this.blocks[b].cells) {
          const peak = cell.peaks[channel];
          const px = cell === lastCell && atHead ? lane.right : Math.max(lane.left, x(cell.column));
          if (peak.min <= peak.max) {
            const minFirst = peak.minTime <= peak.maxTime;
            const firstY = y(minFirst ? peak.min : peak.max);
            const lastY = y(minFirst ? peak.max : peak.min);
            if (started) target.lineTo(px, firstY);
            else target.moveTo(px, firstY);
            started = true;
            if (Math.abs(lastY - firstY) > 0.05) target.lineTo(px, lastY);
          }
          if (peak.afterGap) {
            for (const value of peak.afterGap) {
              if (value == null) { started = false; continue; }
              if (started) target.lineTo(px, y(value));
              else target.moveTo(px, y(value));
              started = true;
            }
          }
        }
      }
      target.lineJoin = 'round';
      target.lineCap = 'round';
      if (glow) {
        target.strokeStyle = `rgba(${def.colorRgb}, 0.15)`;
        target.lineWidth = 4.6;
        target.stroke();
      }
      target.strokeStyle = def.color;
      target.lineWidth = lineWidth;
      target.stroke();
    };

    const count = this.blocks.length;
    if (!cacheable || !view.rolling || glow || count < 5 || !document.createElement) {
      this.strips.delete(channel);
      stroke(ctx, 0, count);
      return;
    }
    const guard = Math.ceil(scaleX * lineWidth + 2);
    const padY = Math.ceil(scaleY * lineWidth + 2);
    const top = Math.floor(lane.top * scaleY) - padY;
    const h = Math.ceil(lane.bottom * scaleY) + padY - top;
    const w = Math.ceil(width * scaleX);
    const geometry = `${scaleX}/${scaleY}/${width}/${lane.top}/${lane.bottom}/${lane.low}/${lane.high}/${lineWidth}`;
    let strip = this.strips.get(channel);
    const left = Math.ceil(x(this.blocks[1].cells[0].column) * scaleX) + guard;
    const right = strip ? Math.floor(x(strip.lastStableColumn) * scaleX) - guard : 0;
    const shift = strip ? (this.offset - strip.offset) * step * scaleX : 0;
    if (!strip || strip.geometry !== geometry || shift < 0 || shift > w / 8 || right <= left || strip.context.isContextLost?.()) {
      const canvas = strip?.canvas ?? document.createElement('canvas');
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const target = canvas.getContext('2d');
      if (!target || target.isContextLost?.()) {
        this.strips.delete(channel);
        stroke(ctx, 0, count);
        return;
      }
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.clearRect(0, 0, w, h);
      target.setTransform(scaleX, 0, 0, scaleY, -lane.left * scaleX, -top);
      stroke(target, 0, count);
      strip = { canvas, context: target, geometry, offset: this.offset, lastStableColumn: this.blocks[count - 2].cells.at(-1)!.column };
      this.strips.set(channel, strip);
      ctx.drawImage(canvas, lane.left, top / scaleY, w / scaleX, h / scaleY);
      return;
    }

    // Integral destination boundaries ensure the clipped edges and the history
    // meet exactly. Fractional movement always samples the original strip once.
    const sourceLeft = left - lane.left * scaleX + shift;
    ctx.drawImage(strip.canvas, sourceLeft, 0, right - left, h, left / scaleX, top / scaleY, (right - left) / scaleX, h / scaleY);
    const edge = (a: number, b: number, from: number, to: number) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(a / scaleX, top / scaleY, (b - a) / scaleX, h / scaleY);
      ctx.clip();
      stroke(ctx, from, to);
      ctx.restore();
    };
    let firstRight = count - 1;
    while (firstRight > 0 && x(this.blocks[firstRight].cells[0].column) * scaleX > right - guard) firstRight -= 1;
    edge(Math.floor(lane.left * scaleX), left, 0, 3);
    edge(right, Math.ceil(lane.right * scaleX), Math.max(0, firstRight - 1), count);
  }
}
