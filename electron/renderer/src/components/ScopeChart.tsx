import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { TelemetrySample } from '@shared/pss';
import {
  SCOPE_CHANNELS,
  SCOPE_CHANNEL_BY_KEY,
  TIME_BASES,
  createEmptyStatsMap,
  formatAxisAge,
  formatChannelValue,
  formatClock,
  formatDuration,
  formatRangeValue,
  formatSigned,
  statsMapsEqual,
  type ScopeChannelKey,
  type ScopeStatisticKey,
  type ScopeStatsMap,
} from './scopeModel';

export interface ScopeChartHandle {
  zoomTo(seconds: number, fraction?: number): void;
  zoomStep(direction: 1 | -1): void;
  zoomY(factor: number, anchorFraction?: number, channels?: ScopeChannelKey[]): void;
  resetY(channels?: ScopeChannelKey[]): void;
  resetCursors(): void;
  clearCursors(): void;
}

interface ScopeEngine extends ScopeChartHandle {
  sync(previous: ScopeChartProps, next: ScopeChartProps): void;
}

interface ScopeChartProps {
  samples: TelemetrySample[];
  sampleEpoch: string | null;
  visibleChannels: ScopeChannelKey[];
  enabledStatistics: ScopeStatisticKey[];
  windowSeconds: number;
  paused: boolean;
  onPausedChange: (paused: boolean) => void;
  showCursors: boolean;
  cursorChannel: ScopeChannelKey;
  stacked: boolean;
  showGrid: boolean;
  highlightChannel: ScopeChannelKey | null;
  onWindowChange: (seconds: number) => void;
  onStats: (stats: ScopeStatsMap) => void;
  onViewInfo: (info: string) => void;
  onYStateChange?: (channels: ScopeChannelKey[]) => void;
}

interface LaneInfo {
  low: number;
  high: number;
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface ColumnBuffers {
  columns: number;
  min: Float64Array;
  max: Float64Array;
  minTime: Float64Array;
  maxTime: Float64Array;
  seen: Int32Array;
  finite: Int32Array;
}

interface ColumnAggregator {
  key: ScopeChannelKey;
  channelIndex: number;
  buffer: ColumnBuffers;
  count: number;
  sum: number;
  sumSq: number;
  min: number;
  max: number;
  last: number | null;
  lastTime: number;
}

interface SampleBucket {
  totalSeen: number;
  data: Float64Array;
}

interface BucketCache {
  buckets: Map<number, SampleBucket>;
  oldestBucket: number;
  firstTime: number;
  lastTime: number;
  firstSequence: number;
  lastSequence: number;
}

interface DragYRange {
  key: ScopeChannelKey;
  low: number;
  high: number;
}

type CursorId = 'X1' | 'X2' | 'Y1' | 'Y2';

interface CursorGeometry {
  X1?: number;
  X2?: number;
  Y1?: number;
  Y2?: number;
}

const PLOT_LEFT = 16;
const PLOT_RIGHT = 16;
const PLOT_TOP = 14;
const PLOT_BOTTOM = 34;
const MAX_COLUMNS = 1024;
const MAX_CANVAS_BACKING_PIXELS = 2_500_000;
const GLOW_MAX_COLUMNS = 720;
const ZOOM_DURATION = 260;
const LAYOUT_DURATION = 240;
const LIVE_EDGE_DURATION = 480;
const META_UPDATE_INTERVAL = 180;
// Once a view contains substantially more samples than visible columns, use the
// incremental 50 ms cache when each bucket fits within one visible time column.
const BUCKET_MS = 50;
const BUCKET_STRIDE = 9;
const BUCKET_COUNT = 0;
const BUCKET_MIN = 1;
const BUCKET_MAX = 2;
const BUCKET_MIN_TIME = 3;
const BUCKET_MAX_TIME = 4;
const BUCKET_SUM = 5;
const BUCKET_SUM_SQ = 6;
const BUCKET_LAST = 7;
const BUCKET_LAST_TIME = 8;
const CHANNEL_COUNT = SCOPE_CHANNELS.length;
const CHANNEL_INDEX = SCOPE_CHANNELS.reduce((result, channel, index) => {
  result[channel.key] = index;
  return result;
}, {} as Record<ScopeChannelKey, number>);

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);

function clampWindow(seconds: number): number {
  if (!Number.isFinite(seconds)) return TIME_BASES[5];
  return clamp(seconds, TIME_BASES[0], TIME_BASES[TIME_BASES.length - 1]);
}

function lowerBound(samples: TelemetrySample[], time: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle].sampledAt! < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBound(samples: TelemetrySample[], time: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle].sampledAt! <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

function floorIndex(samples: TelemetrySample[], first: number, end: number, time: number): number {
  if (end <= first) return -1;
  let low = first;
  let high = end;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples[middle].sampledAt! <= time) low = middle + 1;
    else high = middle;
  }
  return clamp(low - 1, first, end - 1);
}

function normalizeSamples(input: TelemetrySample[]): TelemetrySample[] {
  const filtered = input.filter((sample) => sample.sampledAt != null && Number.isFinite(sample.sampledAt));
  let ordered = true;
  for (let index = 1; index < filtered.length; index += 1) {
    if (filtered[index].sampledAt! < filtered[index - 1].sampledAt!) {
      ordered = false;
      break;
    }
  }
  return ordered ? filtered : filtered.slice().sort((left, right) => left.sampledAt! - right.sampledAt!);
}

/** Appends are already ordered by the renderer; only validate/sort on reset-like inputs. */
function prepareSamples(input: TelemetrySample[], previous: TelemetrySample[]): TelemetrySample[] {
  if (input.length === 0) return input;
  const first = input[0];
  const last = input[input.length - 1];
  const firstTime = first.sampledAt;
  const lastTime = last.sampledAt;
  if (firstTime != null && Number.isFinite(firstTime)
    && lastTime != null && Number.isFinite(lastTime)
    && lastTime >= firstTime
    && previous.length > 0) {
    const previousFirstTime = previous[0].sampledAt;
    const previousLastTime = previous[previous.length - 1].sampledAt;
    if (previousLastTime != null && Number.isFinite(previousLastTime)
      && lastTime >= previousLastTime
      && (previousFirstTime == null || !Number.isFinite(previousFirstTime) || firstTime >= previousFirstTime)) {
      return input;
    }
  }
  return normalizeSamples(input);
}

function channelValueAt(channelIndex: number, sample: TelemetrySample): number | null {
  let value: number | null | undefined;
  switch (channelIndex) {
    case 0: value = sample.voltageV; break;
    case 1: value = sample.currentA; break;
    case 2: value = sample.powerW; break;
    case 3: value = sample.temperatureC; break;
    case 4: value = sample.energyWh; break;
    case 5: value = sample.capacityAh; break;
    default: return null;
  }
  return value == null || !Number.isFinite(value) ? null : value;
}

function addSampleToBuckets(
  sample: TelemetrySample,
  buckets: Map<number, SampleBucket>,
  calculateAverage: boolean,
  calculateRms: boolean,
): void {
  const time = sample.sampledAt;
  if (time == null || !Number.isFinite(time)) return;
  const bucketId = Math.floor(time / BUCKET_MS);
  let bucket = buckets.get(bucketId);
  if (!bucket) {
    bucket = { totalSeen: 0, data: new Float64Array(CHANNEL_COUNT * BUCKET_STRIDE) };
    buckets.set(bucketId, bucket);
  }
  bucket.totalSeen += 1;
  const data = bucket.data;
  for (let channelIndex = 0; channelIndex < CHANNEL_COUNT; channelIndex += 1) {
    const value = channelValueAt(channelIndex, sample);
    if (value == null) continue;
    const base = channelIndex * BUCKET_STRIDE;
    const count = data[base + BUCKET_COUNT];
    if (count === 0) {
      data[base + BUCKET_MIN] = value;
      data[base + BUCKET_MIN_TIME] = time;
      data[base + BUCKET_MAX] = value;
      data[base + BUCKET_MAX_TIME] = time;
    } else {
      if (value < data[base + BUCKET_MIN]) {
        data[base + BUCKET_MIN] = value;
        data[base + BUCKET_MIN_TIME] = time;
      }
      if (value > data[base + BUCKET_MAX]) {
        data[base + BUCKET_MAX] = value;
        data[base + BUCKET_MAX_TIME] = time;
      }
    }
    data[base + BUCKET_COUNT] = count + 1;
    if (calculateAverage) data[base + BUCKET_SUM] += value;
    if (calculateRms) data[base + BUCKET_SUM_SQ] += value * value;
    data[base + BUCKET_LAST] = value;
    data[base + BUCKET_LAST_TIME] = time;
  }
}

function buildBucketCache(
  input: TelemetrySample[],
  calculateAverage: boolean,
  calculateRms: boolean,
): BucketCache {
  const buckets = new Map<number, SampleBucket>();
  for (let index = 0; index < input.length; index += 1) {
    addSampleToBuckets(input[index], buckets, calculateAverage, calculateRms);
  }
  const first = input[0];
  const last = input[input.length - 1];
  return {
    buckets,
    oldestBucket: first?.sampledAt != null ? Math.floor(first.sampledAt / BUCKET_MS) : 0,
    firstTime: first?.sampledAt ?? 0,
    lastTime: last?.sampledAt ?? 0,
    firstSequence: first?.sequence ?? 0,
    lastSequence: last?.sequence ?? 0,
  };
}

function cacheMatchesSamples(cache: BucketCache, input: TelemetrySample[]): boolean {
  if (input.length === 0) return cache.buckets.size === 0;
  const first = input[0];
  const last = input[input.length - 1];
  if (first.sampledAt == null || last.sampledAt == null) return false;
  return last.sequence >= cache.lastSequence
    && first.sequence <= cache.lastSequence
    && first.sequence >= cache.firstSequence
    && last.sampledAt >= cache.lastTime
    && first.sampledAt >= cache.firstTime;
}

function updateBucketCache(
  cache: BucketCache,
  input: TelemetrySample[],
  calculateAverage: boolean,
  calculateRms: boolean,
): void {
  if (input.length === 0) return;
  const last = input[input.length - 1];
  const lastSampledAt = last.sampledAt;
  if (lastSampledAt == null) return;
  let low = 0;
  let high = input.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (input[middle].sequence <= cache.lastSequence) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < input.length; index += 1) {
    addSampleToBuckets(input[index], cache.buckets, calculateAverage, calculateRms);
  }
  cache.lastSequence = last.sequence;
  cache.lastTime = lastSampledAt;
  const first = input[0];
  const firstTime = first.sampledAt;
  if (firstTime != null) {
    const oldestBucket = Math.floor(firstTime / BUCKET_MS);
    if (oldestBucket > cache.oldestBucket) {
      for (let id = cache.oldestBucket; id < oldestBucket; id += 1) cache.buckets.delete(id);
      cache.oldestBucket = oldestBucket;
    }
    if (first.sequence > cache.firstSequence || firstTime > cache.firstTime) {
      cache.firstSequence = first.sequence;
      cache.firstTime = firstTime;
    }
  }
}

function pointInTriangle(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): boolean {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

function roundRectPath(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

export const ScopeChart = forwardRef<ScopeChartHandle, ScopeChartProps>(function ScopeChart(props, ref) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(props);
  const callbacksRef = useRef({
    onPausedChange: props.onPausedChange,
    onWindowChange: props.onWindowChange,
    onStats: props.onStats,
    onViewInfo: props.onViewInfo,
    onYStateChange: props.onYStateChange,
  });
  const engineRef = useRef<ScopeEngine | null>(null);
  const previousPropsRef = useRef<ScopeChartProps | null>(null);

  propsRef.current = props;
  callbacksRef.current = {
    onPausedChange: props.onPausedChange,
    onWindowChange: props.onWindowChange,
    onStats: props.onStats,
    onViewInfo: props.onViewInfo,
    onYStateChange: props.onYStateChange,
  };

  useImperativeHandle(ref, () => ({
    zoomTo: (seconds, fraction) => engineRef.current?.zoomTo(seconds, fraction),
    zoomStep: (direction) => engineRef.current?.zoomStep(direction),
    zoomY: (factor, anchorFraction, channels) => engineRef.current?.zoomY(factor, anchorFraction, channels),
    resetY: (channels) => engineRef.current?.resetY(channels),
    resetCursors: () => engineRef.current?.resetCursors(),
    clearCursors: () => engineRef.current?.clearCursors(),
  }), []);

  useEffect(() => {
    const host = hostRef.current!;
    const canvas = canvasRef.current!;
    const summaryElement = summaryRef.current;
    const context = canvas.getContext('2d');
    if (!host || !canvas || !context) return undefined;

    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = reducedMotionQuery.matches;
    const onReducedMotionChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
    };
    reducedMotionQuery.addEventListener?.('change', onReducedMotionChange);

    const initial = propsRef.current;
    let samples: TelemetrySample[] = normalizeSamples(initial.samples);
    let paused = initial.paused;
    let showCursors = initial.showCursors;
    let cursorChannel = initial.cursorChannel;
    let stacked = initial.stacked;
    let showGrid = initial.showGrid;
    let visibleKeys: ScopeChannelKey[] = [...initial.visibleChannels];
    let enabledStatistics: ScopeStatisticKey[] = [...initial.enabledStatistics];
    let calculateAverage = enabledStatistics.includes('avg');
    let calculateRms = enabledStatistics.includes('rms');
    let highlight: ScopeChannelKey | null = initial.highlightChannel;

    let targetWindow = clampWindow(initial.windowSeconds);
    let currentWindow = targetWindow;
    let offset = 0;
    let pausedEnd: number | null = null;
    let displayEnd = samples.length ? samples[samples.length - 1].sampledAt! : Date.now();
    let pausedSamples: TelemetrySample[] | null = paused ? samples.slice() : null;
    if (paused) pausedEnd = samples.length ? samples[samples.length - 1].sampledAt! : null;

    let overlay = stacked ? 0 : 1;
    let cursorAgeA = Number.NaN;
    let cursorAgeB = Number.NaN;
    let cursorY1 = Number.NaN;
    let cursorY2 = Number.NaN;
    let seedY = false;

    let zoomAnim: { from: number; to: number; anchorAge: number; anchorAgeFraction: number; startedAt: number; duration: number } | null = null;
    let layoutAnim: { from: number; to: number; startedAt: number; duration: number } | null = null;
    let endAnim: { from: number; to: number; startedAt: number; duration: number } | null = null;

    let cssWidth = 0;
    let cssHeight = 0;
    let lastLanes = new Map<ScopeChannelKey, LaneInfo>();
    let cursorGeometry: CursorGeometry = {};
    let hover = { inside: false, x: 0, y: 0 };
    let wheelAccumulator = 0;

    let dragMode: 'none' | 'pan-pending' | 'pan' | 'cursor' | 'ypan' = 'none';
    let dragPointerId: number | null = null;
    let dragCursorId: CursorId | null = null;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartOffset = 0;
    let dragYTargets: DragYRange[] = [];
    let dragYHeight = 1;

    const yOverrides = new Map<ScopeChannelKey, { low: number; high: number }>();
    let lastManualYSignature = '';
    let bucketCache: BucketCache | null = null;
    let wheelYAccumulator = 0;

    const buffers = new Map<ScopeChannelKey, ColumnBuffers>();
    let lastStats = createEmptyStatsMap();
    let lastViewInfo = '';
    let lastSummary = '';
    let lastMetaAt = -Infinity;
    let lastDrawAt = 0;
    let metaTimer: number | null = null;
    let rafId: number | null = null;
    let lastIdlePaint = 0;
    let disposed = false;

    const latestTime = () => (samples.length ? samples[samples.length - 1].sampledAt! : null);
    const viewSamples = () => paused ? pausedSamples ?? samples : samples;

    function plotGeometry() {
      return {
        x: PLOT_LEFT,
        y: PLOT_TOP,
        w: Math.max(1, cssWidth - PLOT_LEFT - PLOT_RIGHT),
        h: Math.max(1, cssHeight - PLOT_TOP - PLOT_BOTTOM),
      };
    }

    function clampOffset(value: number, windowWidth: number): number {
      const view = viewSamples();
      if (!paused) return 0;
      if (pausedEnd == null || view.length === 0) return 0;
      const oldest = view[0].sampledAt!;
      const maxOffset = Math.max(0, (pausedEnd - oldest) / 1000 - windowWidth);
      return clamp(value, 0, maxOffset);
    }

    function publishYState(): void {
      const keys = SCOPE_CHANNELS.filter((channel) => yOverrides.has(channel.key)).map((channel) => channel.key);
      const signature = keys.join(',');
      if (signature === lastManualYSignature) return;
      lastManualYSignature = signature;
      callbacksRef.current.onYStateChange?.(keys);
    }

    function currentRangeFor(key: ScopeChannelKey): { low: number; high: number } | null {
      const override = yOverrides.get(key);
      if (override) return override;
      const lane = lastLanes.get(key);
      return lane ? { low: lane.low, high: lane.high } : null;
    }

    function zoomYChannels(keys: ScopeChannelKey[], factor: number, anchorFraction: number): void {
      if (!Number.isFinite(factor) || factor <= 0) return;
      const fraction = clamp(Number.isFinite(anchorFraction) ? anchorFraction : 0.5, 0, 1);
      let changed = false;
      for (const key of keys) {
        const range = currentRangeFor(key);
        const def = SCOPE_CHANNEL_BY_KEY[key];
        if (!range || !def) continue;
        const span = range.high - range.low;
        if (!(span > 0)) continue;
        const minSpan = def.minSpan * 0.005;
        const maxSpan = def.minSpan * 1e5;
        const newSpan = clamp(span * factor, minSpan, maxSpan);
        if (Math.abs(newSpan - span) <= span * 1e-9) continue;
        const anchorValue = range.low + fraction * span;
        const low = anchorValue - fraction * newSpan;
        yOverrides.set(key, { low, high: low + newSpan });
        changed = true;
      }
      if (changed) {
        publishYState();
        scheduleDraw();
      }
    }

    function zoomY(factor: number, anchorFraction = 0.5, channels?: ScopeChannelKey[]): void {
      zoomYChannels(channels ?? visibleKeys, factor, anchorFraction);
    }

    function resetY(channels?: ScopeChannelKey[]): void {
      const keys = channels ?? SCOPE_CHANNELS.map((channel) => channel.key);
      let changed = false;
      for (const key of keys) {
        if (yOverrides.delete(key)) changed = true;
      }
      if (changed) {
        publishYState();
        scheduleDraw();
      }
    }

    function yTargetsAtPoint(x: number, y: number): { keys: ScopeChannelKey[]; fraction: number } {
      const plot = plotGeometry();
      if (visibleKeys.length === 0) return { keys: [], fraction: 0.5 };
      if (stacked) {
        const laneCount = visibleKeys.length;
        const laneSpan = Math.max(1, plot.h / laneCount);
        const laneIndex = clamp(Math.floor((y - plot.y) / laneSpan), 0, laneCount - 1);
        const laneTop = plot.y + laneIndex * laneSpan;
        return {
          keys: [visibleKeys[laneIndex]],
          fraction: 1 - clamp((y - laneTop) / laneSpan, 0, 1),
        };
      }
      const fraction = 1 - clamp((y - plot.y) / Math.max(1, plot.h), 0, 1);
      if (highlight && visibleKeys.includes(highlight)) return { keys: [highlight], fraction };
      void x;
      return { keys: [...visibleKeys], fraction };
    }

    function getBuffers(key: ScopeChannelKey, columns: number): ColumnBuffers {
      let existing = buffers.get(key);
      if (!existing || existing.columns !== columns) {
        existing = {
          columns,
          min: new Float64Array(columns),
          max: new Float64Array(columns),
          minTime: new Float64Array(columns),
          maxTime: new Float64Array(columns),
          seen: new Int32Array(columns),
          finite: new Int32Array(columns),
        };
        buffers.set(key, existing);
      }
      existing.seen.fill(0);
      existing.finite.fill(0);
      return existing;
    }

    function resetCursorsInternal(): void {
      cursorAgeA = offset + currentWindow * 0.7;
      cursorAgeB = offset + currentWindow * 0.3;
      cursorY1 = Number.NaN;
      cursorY2 = Number.NaN;
      seedY = true;
      scheduleDraw();
    }

    function clearCursorsInternal(): void {
      cursorAgeA = Number.NaN;
      cursorAgeB = Number.NaN;
      cursorY1 = Number.NaN;
      cursorY2 = Number.NaN;
      seedY = false;
      if (dragMode === 'cursor') endDrag();
      scheduleDraw();
    }

    function zoomTo(seconds: number, fraction = 0.5): void {
      const next = clampWindow(seconds);
      if (!Number.isFinite(next)) return;
      const pointerFraction = clamp(Number.isFinite(fraction) ? fraction : 0.5, 0, 1);
      const ageFraction = 1 - pointerFraction;
      const anchorAge = paused ? offset + currentWindow * ageFraction : 0;
      zoomAnim = {
        from: currentWindow,
        to: next,
        anchorAge,
        anchorAgeFraction: paused ? ageFraction : 0,
        startedAt: performance.now(),
        duration: reducedMotion ? 0 : ZOOM_DURATION,
      };
      targetWindow = next;
      callbacksRef.current.onWindowChange(next);
      scheduleDraw();
    }

    function zoomStep(direction: 1 | -1): void {
      let index = 0;
      let best = Number.POSITIVE_INFINITY;
      for (let at = 0; at < TIME_BASES.length; at += 1) {
        const distance = Math.abs(TIME_BASES[at] - targetWindow);
        if (distance < best) {
          best = distance;
          index = at;
        }
      }
      const nextIndex = clamp(index - direction, 0, TIME_BASES.length - 1);
      if (nextIndex === index) return;
      zoomTo(TIME_BASES[nextIndex], 0.5);
    }

    function setSamples(nextInput: TelemetrySample[]): void {
      const previousSamples = samples;
      const hadSamples = previousSamples.length > 0;
      const previousLatest = previousSamples.length ? previousSamples[previousSamples.length - 1].sampledAt! : null;
      const next = prepareSamples(nextInput, previousSamples);
      if (paused) {
        samples = next;
        if (pausedEnd == null && next.length > 0) {
          pausedSamples = next.slice();
          pausedEnd = latestTime();
          bucketCache = null;
          scheduleDraw();
        }
        return;
      }
      if (bucketCache !== null) {
        if (next.length === 0) bucketCache = null;
        else if (cacheMatchesSamples(bucketCache, next)) updateBucketCache(bucketCache, next, calculateAverage, calculateRms);
        else bucketCache = null;
      }
      samples = next;
      const latest = latestTime();
      if (latest == null) {
        displayEnd = Date.now();
        endAnim = null;
        scheduleDraw();
        return;
      }
      if (!hadSamples || previousLatest == null || latest < displayEnd || latest - displayEnd > 8000) {
        displayEnd = latest;
        endAnim = null;
      } else if (latest > displayEnd + 1) {
        endAnim = {
          from: displayEnd,
          to: latest,
          startedAt: performance.now(),
          duration: reducedMotion ? 0 : LIVE_EDGE_DURATION,
        };
      }
      scheduleDraw();
    }

    function applyPaused(nextPaused: boolean): void {
      if (paused === nextPaused) return;
      endDrag();
      if (nextPaused) {
        paused = true;
        pausedSamples = samples.slice();
        pausedEnd = latestTime();
        offset = 0;
        endAnim = null;
      } else {
        paused = false;
        pausedSamples = null;
        pausedEnd = null;
        bucketCache = null;
        offset = 0;
        endAnim = null;
        const latest = latestTime();
        if (latest != null) displayEnd = latest;
        if (Number.isFinite(cursorAgeA)) cursorAgeA = clamp(cursorAgeA, 0, currentWindow);
        if (Number.isFinite(cursorAgeB)) cursorAgeB = clamp(cursorAgeB, 0, currentWindow);
      }
      scheduleDraw();
    }

    function applyLayout(nextStacked: boolean): void {
      if (stacked === nextStacked) return;
      stacked = nextStacked;
      layoutAnim = {
        from: overlay,
        to: nextStacked ? 0 : 1,
        startedAt: performance.now(),
        duration: reducedMotion ? 0 : LAYOUT_DURATION,
      };
      scheduleDraw();
    }

    function applyCursors(nextShow: boolean): void {
      if (showCursors === nextShow) return;
      showCursors = nextShow;
      if (nextShow) resetCursorsInternal();
      else clearCursorsInternal();
      scheduleDraw();
    }

    function applyCursorChannel(nextChannel: ScopeChannelKey): void {
      if (cursorChannel === nextChannel) return;
      cursorChannel = nextChannel;
      if (dragMode === 'cursor') endDrag();
      seedY = showCursors;
      scheduleDraw();
    }

    function sync(previous: ScopeChartProps, next: ScopeChartProps): void {
      if (previous.enabledStatistics !== next.enabledStatistics) {
        enabledStatistics = [...next.enabledStatistics];
        const nextCalculateAverage = enabledStatistics.includes('avg');
        const nextCalculateRms = enabledStatistics.includes('rms');
        if (calculateAverage !== nextCalculateAverage || calculateRms !== nextCalculateRms) bucketCache = null;
        calculateAverage = nextCalculateAverage;
        calculateRms = nextCalculateRms;
        lastStats = createEmptyStatsMap();
        scheduleDraw();
      }
      if (previous.sampleEpoch !== next.sampleEpoch) bucketCache = null;
      if (previous.samples !== next.samples) setSamples(next.samples);
      if (previous.paused !== next.paused) applyPaused(next.paused);
      if (previous.showCursors !== next.showCursors) applyCursors(next.showCursors);
      if (previous.cursorChannel !== next.cursorChannel) applyCursorChannel(next.cursorChannel);
      if (previous.stacked !== next.stacked) applyLayout(next.stacked);
      if (previous.showGrid !== next.showGrid) {
        showGrid = next.showGrid;
        scheduleDraw();
      }
      if (previous.visibleChannels !== next.visibleChannels) {
        visibleKeys = [...next.visibleChannels];
        scheduleDraw();
      }
      if (previous.highlightChannel !== next.highlightChannel) {
        highlight = next.highlightChannel;
        scheduleDraw();
      }
      if (previous.windowSeconds !== next.windowSeconds && next.windowSeconds !== targetWindow) {
        zoomTo(next.windowSeconds, 0.5);
      }
    }

    function scheduleDraw(): void {
      if (disposed) return;
      if (rafId === null) rafId = window.requestAnimationFrame(tick);
    }

    function tick(now: number): void {
      rafId = null;
      // Cap redraws at ~30 fps even while the live-edge animation keeps the chart moving;
      // this matches the 33 ms sample cadence and avoids burning a full GPU core at monitor refresh.
      if (lastDrawAt > 0 && now - lastDrawAt < 30) {
        scheduleDraw();
        return;
      }
      lastDrawAt = now;
      const keepGoing = draw(now);
      if (keepGoing) scheduleDraw();
    }

    function hitCursor(x: number, y: number): CursorId | null {
      if (!showCursors) return null;
      const plot = plotGeometry();
      const checkX = (lineX?: number) => {
        if (lineX == null || lineX < plot.x || lineX > plot.x + plot.w) return false;
        if (pointInTriangle(x, y, lineX - 9, plot.y, lineX + 9, plot.y, lineX, plot.y + 11)) return true;
        if (y >= plot.y && y <= plot.y + plot.h && Math.abs(x - lineX) <= 4) return true;
        return false;
      };
      if (checkX(cursorGeometry.X1)) return 'X1';
      if (checkX(cursorGeometry.X2)) return 'X2';
      const lane = lastLanes.get(cursorChannel);
      const checkY = (lineY?: number) => {
        if (!lane || lineY == null) return false;
        if (pointInTriangle(x, y, lane.left, lineY - 9, lane.left, lineY + 9, lane.left + 11, lineY)) return true;
        if (x >= lane.left && x <= lane.right && Math.abs(y - lineY) <= 4) return true;
        return false;
      };
      if (checkY(cursorGeometry.Y1)) return 'Y1';
      if (checkY(cursorGeometry.Y2)) return 'Y2';
      return null;
    }

    function localPoint(event: PointerEvent | MouseEvent | WheelEvent) {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    function pointInPlot(x: number, y: number): boolean {
      const plot = plotGeometry();
      return x >= plot.x && x <= plot.x + plot.w && y >= plot.y && y <= plot.y + plot.h;
    }

    function updateCursorStyle(x: number, y: number): void {
      if (dragMode === 'ypan') {
        canvas.style.cursor = 'ns-resize';
        return;
      }
      if (dragMode === 'pan' || dragMode === 'pan-pending') {
        canvas.style.cursor = 'grabbing';
        return;
      }
      if (dragMode === 'cursor') {
        canvas.style.cursor = dragCursorId === 'X1' || dragCursorId === 'X2' ? 'ew-resize' : 'ns-resize';
        return;
      }
      const hit = hitCursor(x, y);
      if (hit) {
        canvas.style.cursor = hit === 'X1' || hit === 'X2' ? 'ew-resize' : 'ns-resize';
        return;
      }
      canvas.style.cursor = pointInPlot(x, y) && viewSamples().length >= 2 ? 'grab' : 'default';
    }

    function endDrag(): void {
      if (dragPointerId != null && canvas.hasPointerCapture?.(dragPointerId)) {
        try {
          canvas.releasePointerCapture(dragPointerId);
        } catch {
          // The pointer may already have been released by the browser.
        }
      }
      dragMode = 'none';
      dragPointerId = null;
      dragCursorId = null;
      dragYTargets = [];
    }

    function onPointerDown(event: PointerEvent): void {
      if (event.button !== 0) return;
      const point = localPoint(event);
      if (!pointInPlot(point.x, point.y)) return;
      const activeElement = document.activeElement as HTMLElement | null;
      if (activeElement && activeElement !== document.body) activeElement.blur?.();
      event.preventDefault();
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort; drag still works inside the canvas.
      }
      dragPointerId = event.pointerId;
      dragStartX = point.x;
      dragStartY = point.y;
      if (event.shiftKey && viewSamples().length >= 2) {
        const target = yTargetsAtPoint(point.x, point.y);
        const ranges: DragYRange[] = [];
        for (const key of target.keys) {
          const range = currentRangeFor(key);
          if (range) ranges.push({ key, low: range.low, high: range.high });
        }
        if (ranges.length > 0) {
          dragMode = 'ypan';
          dragYTargets = ranges;
          const plot = plotGeometry();
          dragYHeight = stacked ? plot.h / Math.max(1, visibleKeys.length) : plot.h;
          updateCursorStyle(point.x, point.y);
          hover.inside = false;
          scheduleDraw();
          return;
        }
        endDrag();
        return;
      }
      if (showCursors) {
        const hit = hitCursor(point.x, point.y);
        if (hit) {
          dragMode = 'cursor';
          dragCursorId = hit;
          updateCursorStyle(point.x, point.y);
          hover.inside = false;
          scheduleDraw();
          return;
        }
      }
      const canPan = viewSamples().length >= 2 && (!paused || pausedEnd != null);
      if (!canPan) {
        endDrag();
        return;
      }
      dragMode = 'pan-pending';
      dragStartOffset = offset;
      updateCursorStyle(point.x, point.y);
    }

    function onPointerMove(event: PointerEvent): void {
      const point = localPoint(event);
      if (dragMode !== 'none' && event.pointerId === dragPointerId && event.buttons === 0) {
        endDrag();
        updateCursorStyle(point.x, point.y);
        scheduleDraw();
        return;
      }
      if (dragMode === 'cursor' && dragCursorId) {
        event.preventDefault();
        const plot = plotGeometry();
        if (dragCursorId === 'X1' || dragCursorId === 'X2') {
          const fraction = clamp((point.x - plot.x) / Math.max(1, plot.w), 0, 1);
          const age = offset + (1 - fraction) * currentWindow;
          if (dragCursorId === 'X1') cursorAgeA = age;
          else cursorAgeB = age;
        } else {
          const lane = lastLanes.get(cursorChannel);
          if (lane && lane.high > lane.low) {
            const fraction = 1 - clamp((point.y - lane.top) / Math.max(1, lane.bottom - lane.top), 0, 1);
            const value = lane.low + fraction * (lane.high - lane.low);
            if (dragCursorId === 'Y1') cursorY1 = value;
            else cursorY2 = value;
          }
        }
        hover.inside = false;
        scheduleDraw();
        return;
      }
      if (dragMode === 'ypan') {
        event.preventDefault();
        const deltaFraction = (point.y - dragStartY) / Math.max(1, dragYHeight);
        for (const item of dragYTargets) {
          const span = item.high - item.low;
          const delta = deltaFraction * span;
          yOverrides.set(item.key, { low: item.low + delta, high: item.high + delta });
        }
        hover.inside = false;
        canvas.style.cursor = 'ns-resize';
        publishYState();
        scheduleDraw();
        return;
      }
      if (dragMode === 'pan-pending' || dragMode === 'pan') {
        const dx = point.x - dragStartX;
        const dy = point.y - dragStartY;
        if (dragMode === 'pan-pending') {
          if (Math.abs(dx) < 3 || Math.abs(dx) < Math.abs(dy)) return;
          if (!paused) {
            paused = true;
            pausedSamples = samples.slice();
            pausedEnd = latestTime() ?? displayEnd;
            offset = 0;
            endAnim = null;
            dragStartOffset = 0;
            callbacksRef.current.onPausedChange(true);
          }
          dragMode = 'pan';
        }
        event.preventDefault();
        const plot = plotGeometry();
        const raw = dragStartOffset + (dx * currentWindow) / Math.max(1, plot.w);
        offset = clampOffset(raw, currentWindow);
        hover.inside = false;
        canvas.style.cursor = 'grabbing';
        scheduleDraw();
        return;
      }
      const inside = pointInPlot(point.x, point.y);
      const changed = inside !== hover.inside || Math.abs(point.x - hover.x) > 0.1 || Math.abs(point.y - hover.y) > 0.1;
      hover = { inside, x: point.x, y: point.y };
      updateCursorStyle(point.x, point.y);
      if (changed) scheduleDraw();
    }

    function onPointerUp(event: PointerEvent): void {
      if (dragPointerId !== event.pointerId) return;
      const wasDragging = dragMode !== 'none';
      endDrag();
      const point = localPoint(event);
      updateCursorStyle(point.x, point.y);
      if (wasDragging) scheduleDraw();
    }

    function onPointerLeave(): void {
      hover.inside = false;
      if (dragMode === 'none') canvas.style.cursor = 'default';
      scheduleDraw();
    }

    function onDoubleClick(event: MouseEvent): void {
      const point = localPoint(event);
      if (!pointInPlot(point.x, point.y)) return;
      if (event.shiftKey) {
        event.preventDefault();
        const target = yTargetsAtPoint(point.x, point.y);
        if (target.keys.length > 0) resetY(target.keys);
        return;
      }
      if (showCursors && hitCursor(point.x, point.y)) return;
      event.preventDefault();
      if (paused) {
        paused = false;
        pausedSamples = null;
        pausedEnd = null;
        bucketCache = null;
        offset = 0;
        endAnim = null;
        const latest = latestTime();
        if (latest != null) displayEnd = latest;
        if (Number.isFinite(cursorAgeA)) cursorAgeA = clamp(cursorAgeA, 0, currentWindow);
        if (Number.isFinite(cursorAgeB)) cursorAgeB = clamp(cursorAgeB, 0, currentWindow);
        callbacksRef.current.onPausedChange(false);
        scheduleDraw();
      } else if (offset !== 0) {
        offset = 0;
        scheduleDraw();
      }
    }

    function onContextMenu(event: MouseEvent): void {
      event.preventDefault();
      if (showCursors && (Number.isFinite(cursorAgeA) || Number.isFinite(cursorAgeB) || Number.isFinite(cursorY1) || Number.isFinite(cursorY2))) {
        clearCursorsInternal();
      }
    }

    function onWheel(event: WheelEvent): void {
      event.preventDefault();
      if (dragMode !== 'none') return;
      let delta = event.deltaY;
      if (event.deltaMode === 1) delta *= 16;
      else if (event.deltaMode === 2) delta *= 400;
      if (!Number.isFinite(delta) || delta === 0) return;
      if (event.shiftKey) {
        const point = localPoint(event);
        if (!pointInPlot(point.x, point.y)) return;
        wheelYAccumulator += delta;
        const threshold = 100;
        const steps = Math.trunc(wheelYAccumulator / threshold);
        if (steps === 0) return;
        wheelYAccumulator -= steps * threshold;
        const boundedSteps = clamp(steps, -4, 4);
        const target = yTargetsAtPoint(point.x, point.y);
        if (target.keys.length === 0) return;
        zoomYChannels(target.keys, Math.pow(1.25, boundedSteps), target.fraction);
        return;
      }
      wheelAccumulator += delta;
      const threshold = event.ctrlKey ? 28 : 100;
      const steps = Math.trunc(wheelAccumulator / threshold);
      if (steps === 0) return;
      wheelAccumulator -= steps * threshold;
      const boundedSteps = clamp(steps, -4, 4);
      let index = 0;
      let best = Number.POSITIVE_INFINITY;
      for (let at = 0; at < TIME_BASES.length; at += 1) {
        const distance = Math.abs(TIME_BASES[at] - targetWindow);
        if (distance < best) {
          best = distance;
          index = at;
        }
      }
      const nextIndex = clamp(index + boundedSteps, 0, TIME_BASES.length - 1);
      if (nextIndex === index) return;
      const point = localPoint(event);
      const plot = plotGeometry();
      const fraction = clamp((point.x - plot.x) / Math.max(1, plot.w), 0, 1);
      zoomTo(TIME_BASES[nextIndex], fraction);
    }

    function drawCursorX(
      ctx: CanvasRenderingContext2D,
      plot: { x: number; y: number; w: number; h: number },
      age: number,
      id: 'X1' | 'X2',
      accent: string,
    ): void {
      if (!Number.isFinite(age)) return;
      const secondsAgo = age - offset;
      if (secondsAgo < 0 || secondsAgo > currentWindow) return;
      const x = plot.x + (1 - clamp(secondsAgo / currentWindow, 0, 1)) * plot.w;
      ctx.save();
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(x, plot.y);
      ctx.lineTo(x, plot.y + plot.h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.moveTo(x - 7, plot.y);
      ctx.lineTo(x + 7, plot.y);
      ctx.lineTo(x, plot.y + 10);
      ctx.closePath();
      ctx.fillStyle = accent;
      ctx.fill();
      ctx.font = '600 12px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = '#f4f1ff';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      const labelX = clamp(x + 8, plot.x + 4, plot.x + plot.w - 24);
      ctx.fillText(id, labelX, plot.y + 14);
      ctx.restore();
      if (id === 'X1') cursorGeometry.X1 = x;
      else cursorGeometry.X2 = x;
    }

    function drawCursorY(
      ctx: CanvasRenderingContext2D,
      lane: LaneInfo,
      value: number,
      id: 'Y1' | 'Y2',
      accent: string,
    ): void {
      if (!Number.isFinite(value) || lane.high <= lane.low) return;
      const fraction = clamp((value - lane.low) / (lane.high - lane.low), 0, 1);
      const y = lane.bottom - fraction * (lane.bottom - lane.top);
      ctx.save();
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(lane.left, y);
      ctx.lineTo(lane.right, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.moveTo(lane.left, y - 7);
      ctx.lineTo(lane.left, y + 7);
      ctx.lineTo(lane.left + 10, y);
      ctx.closePath();
      ctx.fillStyle = accent;
      ctx.fill();
      ctx.font = '600 12px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = '#f4f1ff';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const labelY = clamp(y, lane.top + 8, lane.bottom - 8);
      ctx.fillText(id, lane.left + 15, labelY);
      ctx.restore();
      if (id === 'Y1') cursorGeometry.Y1 = y;
      else cursorGeometry.Y2 = y;
    }

    function buildCursorSummary(
      first: number,
      end: number,
      viewEnd: number,
      newestRef: number | null,
      range: number,
    ): string {
      if (!showCursors) return '';
      const arr = viewSamples();
      const hasA = Number.isFinite(cursorAgeA);
      const hasB = Number.isFinite(cursorAgeB);
      if (!hasA && !hasB) return '';
      if (range < 1 || arr.length === 0) return '';
      const history = newestRef != null ? Math.max(0, (newestRef - arr[0].sampledAt!) / 1000) : 0;
      const indexA = hasA && newestRef != null && cursorAgeA <= history + 1e-9
        ? floorIndex(arr, first, end, newestRef - cursorAgeA * 1000)
        : -1;
      const indexB = hasB && newestRef != null && cursorAgeB <= history + 1e-9
        ? floorIndex(arr, first, end, newestRef - cursorAgeB * 1000)
        : -1;
      const parts: string[] = [];
      if ((hasA && indexA < 0) || (hasB && indexB < 0)) {
        parts.push('游标位置没有采样数据');
      } else if (hasA && hasB && indexA >= 0 && indexB >= 0) {
        parts.push(`Δt ${Math.abs(cursorAgeA - cursorAgeB).toFixed(3)} s`);
      }
      if (indexA >= 0) {
        const sampleA = arr[indexA];
        const sampleB = indexB >= 0 ? arr[indexB] : null;
        for (const channel of SCOPE_CHANNELS) {
          if (!visibleKeys.includes(channel.key)) continue;
          const valueA = channel.selector(sampleA);
          if (valueA == null) continue;
          if (sampleB) {
            const valueB = channel.selector(sampleB);
            if (valueB != null) {
              parts.push(`${channel.label} Δ ${formatSigned(valueA - valueB, channel.decimals)} ${channel.unit}`);
            }
          } else {
            parts.push(`${channel.label} ${formatChannelValue(channel, valueA)} ${channel.unit}`);
          }
        }
      }
      const lane = lastLanes.get(cursorChannel);
      const activeDef = SCOPE_CHANNEL_BY_KEY[cursorChannel];
      if (lane && activeDef && Number.isFinite(cursorY1)) {
        parts.push(`Y ${activeDef.label} Y1 ${formatChannelValue(activeDef, cursorY1)} ${activeDef.unit}`);
        if (Number.isFinite(cursorY2)) {
          parts.push(`Y2 ${formatChannelValue(activeDef, cursorY2)} ${activeDef.unit}`);
          parts.push(`ΔY ${formatSigned(cursorY1 - cursorY2, activeDef.decimals)} ${activeDef.unit}`);
        }
      }
      // Keep viewEnd referenced so the summary stays tied to the rendered window.
      void viewEnd;
      return parts.join('   ');
    }

    function drawHoverTooltip(
      ctx: CanvasRenderingContext2D,
      plot: { x: number; y: number; w: number; h: number },
      first: number,
      end: number,
      viewStart: number,
      viewEnd: number,
      frames: Array<{ key: ScopeChannelKey; label: string; unit: string; color: string; colorRgb: string; decimals: number; lane: LaneInfo | null; count: number }>,
    ): void {
      if (!hover.inside || showCursors || dragMode !== 'none' || end <= first) return;
      if (hover.x < plot.x || hover.x > plot.x + plot.w || hover.y < plot.y || hover.y > plot.y + plot.h) return;
      const arr = viewSamples();
      const timeSpan = Math.max(1, viewEnd - viewStart);
      const hoverTime = viewStart + ((hover.x - plot.x) / Math.max(1, plot.w)) * timeSpan;
      let nearest = lowerBound(arr, hoverTime);
      if (nearest >= end) nearest = end - 1;
      else if (nearest > first && Math.abs(arr[nearest - 1].sampledAt! - hoverTime) < Math.abs(arr[nearest].sampledAt! - hoverTime)) nearest -= 1;
      if (nearest < first || nearest >= end) return;
      const sample = arr[nearest];
      const sampleTime = sample.sampledAt!;

      ctx.save();
      ctx.strokeStyle = 'rgba(213, 204, 255, 0.34)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(hover.x, plot.y);
      ctx.lineTo(hover.x, plot.y + plot.h);
      ctx.stroke();
      ctx.setLineDash([]);

      const rows: Array<{ label: string; value: string; color: string }> = [];
      for (const frame of frames) {
        if (frame.count === 0 || !frame.lane) continue;
        const def = SCOPE_CHANNEL_BY_KEY[frame.key];
        if (!def) continue;
        const value = def.selector(sample);
        if (value == null) continue;
        const x = plot.x + clamp((sampleTime - viewStart) / timeSpan, 0, 1) * plot.w;
        const fraction = clamp((value - frame.lane.low) / Math.max(1e-9, frame.lane.high - frame.lane.low), 0, 1);
        const y = frame.lane.bottom - fraction * (frame.lane.bottom - frame.lane.top);
        ctx.beginPath();
        ctx.arc(x, y, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = def.color;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 1.2, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        rows.push({ label: def.label, value: `${formatChannelValue(def, value)} ${def.unit}`, color: def.color });
      }
      if (rows.length === 0) {
        ctx.restore();
        return;
      }

      const ageSeconds = Math.max(0, (viewEnd - sampleTime) / 1000);
      const header = `${formatAxisAge(ageSeconds)} · ${formatClock(sampleTime)}`;
      ctx.font = '11.5px "Cascadia Mono", Consolas, monospace';
      const headerWidth = ctx.measureText(header).width;
      ctx.font = '12px "Segoe UI Variable", "Segoe UI", sans-serif';
      let rowWidth = 0;
      for (const row of rows) {
        const labelWidth = ctx.measureText(row.label).width;
        ctx.font = '12px "Cascadia Mono", Consolas, monospace';
        const valueWidth = ctx.measureText(row.value).width;
        ctx.font = '14px "Segoe UI Variable", "Segoe UI", sans-serif';
        rowWidth = Math.max(rowWidth, 14 + labelWidth + 12 + valueWidth);
      }
      const boxWidth = Math.min(plot.w - 12, Math.max(headerWidth, rowWidth) + 28);
      const rowHeight = 20;
      const boxHeight = 12 + 18 + 6 + rows.length * rowHeight + 6;
      let boxX = hover.x + 16;
      if (boxX + boxWidth > plot.x + plot.w - 6) boxX = hover.x - boxWidth - 16;
      boxX = clamp(boxX, plot.x + 6, plot.x + plot.w - boxWidth - 6);
      let boxY = hover.y + 16;
      if (boxY + boxHeight > plot.y + plot.h - 6) boxY = hover.y - boxHeight - 16;
      boxY = clamp(boxY, plot.y + 6, plot.y + plot.h - boxHeight - 6);

      roundRectPath(ctx, boxX, boxY, boxWidth, boxHeight, 9);
      ctx.fillStyle = 'rgba(15, 14, 21, 0.94)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(221, 215, 240, 0.16)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.font = '11.5px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = '#9d97ac';
      ctx.fillText(header, boxX + 14, boxY + 11);

      let rowY = boxY + 12 + 18 + 6;
      for (const row of rows) {
        ctx.beginPath();
        ctx.arc(boxX + 18, rowY + 8, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = row.color;
        ctx.fill();
        ctx.font = '14px "Segoe UI Variable", "Segoe UI", sans-serif';
        ctx.fillStyle = '#c9c5d5';
        ctx.textAlign = 'left';
        ctx.fillText(row.label, boxX + 27, rowY);
        ctx.font = '12px "Cascadia Mono", Consolas, monospace';
        ctx.fillStyle = '#f1eef8';
        ctx.textAlign = 'right';
        ctx.fillText(row.value, boxX + boxWidth - 14, rowY);
        rowY += rowHeight;
      }
      ctx.restore();
    }

    function draw(now: number): boolean {
      if (disposed) return false;
      const nextWidth = host.clientWidth;
      const nextHeight = host.clientHeight;
      if (nextWidth < 2 || nextHeight < 2) return false;
      // Cap high-DPI backing-store work without undersampling below CSS resolution.
      const deviceRatio = Math.min(window.devicePixelRatio || 1, 2);
      const pixelBudgetRatio = Math.sqrt(MAX_CANVAS_BACKING_PIXELS / (nextWidth * nextHeight));
      const ratio = Math.min(deviceRatio, Math.max(1, pixelBudgetRatio));
      const backingWidth = Math.max(1, Math.round(nextWidth * ratio));
      const backingHeight = Math.max(1, Math.round(nextHeight * ratio));
      if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
        canvas.width = backingWidth;
        canvas.height = backingHeight;
      }
      cssWidth = nextWidth;
      cssHeight = nextHeight;
      const ctx = context!;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);

      let animating = false;
      if (zoomAnim) {
        const t = zoomAnim.duration <= 0 ? 1 : clamp((now - zoomAnim.startedAt) / zoomAnim.duration, 0, 1);
        const eased = easeOutCubic(t);
        const width = t >= 1 ? zoomAnim.to : zoomAnim.from * Math.pow(zoomAnim.to / zoomAnim.from, eased);
        currentWindow = width;
        offset = paused ? clampOffset(zoomAnim.anchorAge - width * zoomAnim.anchorAgeFraction, width) : 0;
        if (t >= 1) {
          targetWindow = zoomAnim.to;
          currentWindow = zoomAnim.to;
          zoomAnim = null;
        } else {
          animating = true;
        }
      }
      if (layoutAnim) {
        const t = layoutAnim.duration <= 0 ? 1 : clamp((now - layoutAnim.startedAt) / layoutAnim.duration, 0, 1);
        overlay = layoutAnim.from + (layoutAnim.to - layoutAnim.from) * easeOutCubic(t);
        if (t >= 1) {
          overlay = layoutAnim.to;
          layoutAnim = null;
        } else {
          animating = true;
        }
      }
      if (!paused && endAnim) {
        const t = endAnim.duration <= 0 ? 1 : clamp((now - endAnim.startedAt) / endAnim.duration, 0, 1);
        displayEnd = t >= 1 ? endAnim.to : endAnim.from + (endAnim.to - endAnim.from) * easeOutCubic(t);
        if (t >= 1) {
          displayEnd = endAnim.to;
          endAnim = null;
        } else {
          animating = true;
        }
      } else if (paused) {
        endAnim = null;
      }

      const plot = plotGeometry();
      const accent = '#c5b9ff';

      // Plot backdrop
      ctx.save();
      roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, 10);
      const background = ctx.createLinearGradient(plot.x, plot.y, plot.x + plot.w, plot.y + plot.h);
      background.addColorStop(0, 'rgba(9, 9, 14, 0.58)');
      background.addColorStop(1, 'rgba(18, 16, 27, 0.46)');
      ctx.fillStyle = background;
      ctx.fill();
      ctx.restore();

      const visibleDefs = SCOPE_CHANNELS.filter((channel) => visibleKeys.includes(channel.key));
      const visibleCount = visibleDefs.length;
      const showMinimum = enabledStatistics.includes('min');
      const showMaximum = enabledStatistics.includes('max');
      const showAverage = enabledStatistics.includes('avg');
      const showRms = enabledStatistics.includes('rms');
      const showPeakToPeak = enabledStatistics.includes('peakToPeak');
      const hasView = !paused || pausedEnd != null;
      const viewEnd = paused
        ? (pausedEnd != null ? pausedEnd - offset * 1000 : displayEnd || Date.now())
        : displayEnd;
      const viewStart = viewEnd - currentWindow * 1000;
      const newestRef = paused ? pausedEnd : viewEnd;
      const arr = viewSamples();
      let first = 0;
      let end = 0;
      if (hasView && arr.length >= 2) {
        first = lowerBound(arr, viewStart);
        end = upperBound(arr, viewEnd);
      }
      const range = Math.max(0, end - first);

      let frames: Array<{
        key: ScopeChannelKey;
        label: string;
        unit: string;
        color: string;
        colorRgb: string;
        decimals: number;
        lane: LaneInfo | null;
        count: number;
      }> = [];
      let nextStats = createEmptyStatsMap();
      let summaryText = '';

      // Grid and plot content are clipped to the rounded plot area.
      ctx.save();
      roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, 10);
      ctx.clip();

      if (showGrid) {
        ctx.strokeStyle = 'rgba(221, 215, 240, 0.055)';
        ctx.lineWidth = 1;
        for (let index = 0; index <= 10; index += 1) {
          const x = plot.x + (plot.w * index) / 10;
          ctx.beginPath();
          ctx.moveTo(x, plot.y);
          ctx.lineTo(x, plot.y + plot.h);
          ctx.stroke();
        }
        for (let index = 0; index <= 6; index += 1) {
          const y = plot.y + (plot.h * index) / 6;
          ctx.beginPath();
          ctx.moveTo(plot.x, y);
          ctx.lineTo(plot.x + plot.w, y);
          ctx.stroke();
        }
      }

      const canDraw = visibleCount > 0 && range >= 1 && arr.length >= 2;
      if (!canDraw) lastLanes = new Map();

      if (visibleCount === 0) {
        ctx.font = '14px "Segoe UI Variable", "Segoe UI", sans-serif';
        ctx.fillStyle = '#8a8695';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('没有可见通道', plot.x + plot.w / 2, plot.y + plot.h / 2);
      } else if (!canDraw) {
        const idle = !paused && !reducedMotion;
        if (idle) {
          if (now - lastIdlePaint < 32 && animating === false) {
            // Keep the idle sweep around 30 fps instead of spinning at full refresh rate.
            ctx.restore();
            updateMeta(now, nextStats, `${formatDuration(targetWindow)} / 屏`, '');
            return true;
          }
          lastIdlePaint = now;
          const phase = ((now / 1000) % 3.2) / 3.2;
          const beamX = plot.x + phase * plot.w;
          const beamWidth = plot.w * 0.18;
          const beam = ctx.createLinearGradient(Math.max(plot.x, beamX - beamWidth), 0, beamX, 0);
          beam.addColorStop(0, 'rgba(163, 148, 255, 0)');
          beam.addColorStop(1, 'rgba(163, 148, 255, 0.12)');
          ctx.fillStyle = beam;
          ctx.fillRect(Math.max(plot.x, beamX - beamWidth), plot.y, beamWidth, plot.h);
          ctx.strokeStyle = 'rgba(163, 148, 255, 0.32)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(beamX, plot.y);
          ctx.lineTo(beamX, plot.y + plot.h);
          ctx.stroke();
          animating = true;
        }
        ctx.font = '14px "Segoe UI Variable", "Segoe UI", sans-serif';
        ctx.fillStyle = paused ? '#a79fe0' : '#9f99b4';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(paused ? '当前视窗无数据' : '等待遥测数据…', plot.x + plot.w / 2, plot.y + plot.h / 2 + (idle ? 24 : 0));
      } else {
        const timeSpan = Math.max(1, viewEnd - viewStart);
        const columns = Math.max(8, Math.min(MAX_COLUMNS, Math.floor(plot.w)));
        lastLanes = new Map();
        const spacing = (plot.h / visibleCount) * (1 - overlay);
        const laneHeight = spacing + plot.h * overlay;
        const focus = !stacked && highlight && visibleKeys.includes(highlight) ? highlight : null;
        const drawStackedLabels = overlay <= 0.01;

        frames = [];
        const aggregators: ColumnAggregator[] = visibleDefs.map((def) => ({
          key: def.key,
          channelIndex: CHANNEL_INDEX[def.key],
          buffer: getBuffers(def.key, columns),
          count: 0,
          sum: 0,
          sumSq: 0,
          min: Number.POSITIVE_INFINITY,
          max: Number.NEGATIVE_INFINITY,
          last: null,
          lastTime: Number.NEGATIVE_INFINITY,
        }));

        const ingestSample = (index: number): void => {
          const sample = arr[index];
          const sampleTime = sample.sampledAt!;
          const column = clamp(Math.floor(((sampleTime - viewStart) / timeSpan) * (columns - 1)), 0, columns - 1);
          for (let ai = 0; ai < aggregators.length; ai += 1) {
            const agg = aggregators[ai];
            const buffer = agg.buffer;
            buffer.seen[column] += 1;
            const value = channelValueAt(agg.channelIndex, sample);
            if (value == null) continue;
            if (buffer.finite[column] === 0) {
              buffer.min[column] = value;
              buffer.max[column] = value;
              buffer.minTime[column] = sampleTime;
              buffer.maxTime[column] = sampleTime;
            } else {
              if (value < buffer.min[column]) {
                buffer.min[column] = value;
                buffer.minTime[column] = sampleTime;
              }
              if (value > buffer.max[column]) {
                buffer.max[column] = value;
                buffer.maxTime[column] = sampleTime;
              }
            }
            buffer.finite[column] += 1;
            agg.count += 1;
            if (calculateAverage) agg.sum += value;
            if (calculateRms) agg.sumSq += value * value;
            if (value < agg.min) agg.min = value;
            if (value > agg.max) agg.max = value;
            if (sampleTime >= agg.lastTime) {
              agg.lastTime = sampleTime;
              agg.last = value;
            }
          }
        };

        const bucketFitsColumn = BUCKET_MS <= timeSpan / Math.max(1, columns - 1);
        if (range > Math.max(1500, columns * 2) && bucketFitsColumn) {
          if (bucketCache === null || !cacheMatchesSamples(bucketCache, arr)) {
            bucketCache = buildBucketCache(arr, calculateAverage, calculateRms);
          }
          const cache = bucketCache;
          const viewFirstBucket = Math.floor(viewStart / BUCKET_MS);
          const viewLastBucket = Math.floor(viewEnd / BUCKET_MS);
          const oldestBucket = Math.floor(arr[0].sampledAt! / BUCKET_MS);
          const startBucket = Math.max(viewFirstBucket, oldestBucket);
          const endBucket = viewLastBucket;
          for (let bucketId = startBucket; bucketId <= endBucket; bucketId += 1) {
            if (bucketId === startBucket || bucketId === endBucket) {
              const bucketStart = bucketId * BUCKET_MS;
              const bucketEnd = bucketStart + BUCKET_MS;
              const lo = Math.max(first, lowerBound(arr, Math.max(viewStart, bucketStart)));
              const hi = bucketEnd <= viewEnd
                ? Math.min(end, lowerBound(arr, bucketEnd))
                : Math.min(end, upperBound(arr, viewEnd));
              for (let index = lo; index < hi; index += 1) ingestSample(index);
              continue;
            }
            const bucket = cache.buckets.get(bucketId);
            if (!bucket || bucket.totalSeen === 0) continue;
            const midpoint = (bucketId + 0.5) * BUCKET_MS;
            const column = clamp(Math.floor(((midpoint - viewStart) / timeSpan) * (columns - 1)), 0, columns - 1);
            const data = bucket.data;
            for (let ai = 0; ai < aggregators.length; ai += 1) {
              const agg = aggregators[ai];
              const buffer = agg.buffer;
              buffer.seen[column] += bucket.totalSeen;
              const base = agg.channelIndex * BUCKET_STRIDE;
              const count = data[base + BUCKET_COUNT];
              if (count <= 0) continue;
              const bucketMin = data[base + BUCKET_MIN];
              const bucketMax = data[base + BUCKET_MAX];
              const bucketMinTime = data[base + BUCKET_MIN_TIME];
              const bucketMaxTime = data[base + BUCKET_MAX_TIME];
              if (buffer.finite[column] === 0) {
                buffer.min[column] = bucketMin;
                buffer.max[column] = bucketMax;
                buffer.minTime[column] = bucketMinTime;
                buffer.maxTime[column] = bucketMaxTime;
              } else {
                if (bucketMin < buffer.min[column]) {
                  buffer.min[column] = bucketMin;
                  buffer.minTime[column] = bucketMinTime;
                }
                if (bucketMax > buffer.max[column]) {
                  buffer.max[column] = bucketMax;
                  buffer.maxTime[column] = bucketMaxTime;
                }
              }
              buffer.finite[column] += count;
              agg.count += count;
              if (calculateAverage) agg.sum += data[base + BUCKET_SUM];
              if (calculateRms) agg.sumSq += data[base + BUCKET_SUM_SQ];
              if (bucketMin < agg.min) agg.min = bucketMin;
              if (bucketMax > agg.max) agg.max = bucketMax;
              const lastTime = data[base + BUCKET_LAST_TIME];
              if (lastTime >= agg.lastTime) {
                agg.lastTime = lastTime;
                agg.last = data[base + BUCKET_LAST];
              }
            }
          }
        } else {
          for (let index = first; index < end; index += 1) ingestSample(index);
        }

        let laneIndex = 0;
        for (const agg of aggregators) {
          const def = SCOPE_CHANNELS[agg.channelIndex];
          const count = agg.count;
          const laneTop = plot.y + laneIndex * spacing;
          const laneBottom = laneTop + laneHeight;
          let lane: LaneInfo | null = null;
          if (count > 0) {
            const minimum = agg.min;
            const maximum = agg.max;
            const span = maximum - minimum;
            let low = minimum;
            let high = maximum;
            if (span < def.minSpan) {
              const center = (minimum + maximum) / 2;
              low = center - def.minSpan / 2;
              high = center + def.minSpan / 2;
            } else {
              const pad = span * 0.08;
              low -= pad;
              high += pad;
            }
            const override = yOverrides.get(def.key);
            if (override) {
              low = override.low;
              high = override.high;
            }
            lane = { low, high, top: laneTop, bottom: laneBottom, left: plot.x, right: plot.x + plot.w };
            lastLanes.set(def.key, lane);
            nextStats[def.key] = {
              last: agg.last,
              min: showMinimum ? minimum : null,
              max: showMaximum ? maximum : null,
              avg: showAverage ? agg.sum / count : null,
              rms: showRms ? Math.sqrt(agg.sumSq / count) : null,
              peakToPeak: showPeakToPeak ? maximum - minimum : null,
              count,
            };
          }
          laneIndex += 1;
          frames.push({
            key: def.key, label: def.label, unit: def.unit, color: def.color, colorRgb: def.colorRgb,
            decimals: def.decimals, lane, count,
          });
        }

        // Seed Y cursors once a lane exists.
        if (showCursors && seedY) {
          const lane = lastLanes.get(cursorChannel);
          if (lane && lane.high > lane.low) {
            const span = lane.high - lane.low;
            cursorY1 = lane.low + (span * 2) / 3;
            cursorY2 = lane.low + span / 3;
            seedY = false;
          }
        }

        // Traces, lane separators and labels.
        for (const frame of frames) {
          if (frame.count === 0 || !frame.lane) continue;
          const def = SCOPE_CHANNEL_BY_KEY[frame.key];
          const buffer = buffers.get(frame.key)!;
          const lane = frame.lane;
          const laneSpan = Math.max(1e-9, lane.high - lane.low);
          const laneHeightPixels = Math.max(1, lane.bottom - lane.top);
          const dim = focus !== null && frame.key !== focus && overlay > 0.5;
          ctx.save();
          if (dim) ctx.globalAlpha = 0.17;
          ctx.beginPath();
          let started = false;
          for (let column = 0; column < columns; column += 1) {
            if (buffer.finite[column] === 0) {
              if (buffer.seen[column] > 0) started = false;
              continue;
            }
            const x = plot.x + (column * plot.w) / Math.max(1, columns - 1);
            const yMin = clamp(lane.bottom - ((buffer.min[column] - lane.low) / laneSpan) * laneHeightPixels, lane.top, lane.bottom);
            const yMax = clamp(lane.bottom - ((buffer.max[column] - lane.low) / laneSpan) * laneHeightPixels, lane.top, lane.bottom);
            const minFirst = buffer.minTime[column] <= buffer.maxTime[column];
            const firstY = minFirst ? yMin : yMax;
            const lastY = minFirst ? yMax : yMin;
            if (!started) {
              ctx.moveTo(x, firstY);
              started = true;
            } else {
              ctx.lineTo(x, firstY);
            }
            if (Math.abs(lastY - firstY) > 0.05) {
              ctx.lineTo(x, lastY);
            }
          }
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          if (!dim && columns < GLOW_MAX_COLUMNS) {
            ctx.strokeStyle = `rgba(${frame.colorRgb}, 0.15)`;
            ctx.lineWidth = 4.6;
            ctx.stroke();
          }
          ctx.strokeStyle = def.color;
          ctx.lineWidth = dim ? 1.4 : focus === frame.key ? 2.3 : 1.7;
          ctx.stroke();

          // Live head dot.
          const headSample = arr[end - 1];
          const headValue = def.selector(headSample);
          if (headValue != null && Number.isFinite(headValue)) {
            const headX = plot.x + clamp((headSample.sampledAt! - viewStart) / timeSpan, 0, 1) * plot.w;
            const headY = clamp(lane.bottom - ((headValue - lane.low) / laneSpan) * laneHeightPixels, lane.top, lane.bottom);
            ctx.beginPath();
            ctx.arc(headX, headY, 7, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(${frame.colorRgb}, 0.26)`;
            ctx.fill();
            ctx.beginPath();
            ctx.arc(headX, headY, 3.2, 0, Math.PI * 2);
            ctx.fillStyle = def.color;
            ctx.fill();
            ctx.beginPath();
            ctx.arc(headX, headY, 1.35, 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
          }
          ctx.restore();

          if (drawStackedLabels) {
            if (showGrid) {
              ctx.strokeStyle = 'rgba(221, 215, 240, 0.07)';
              ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(plot.x, lane.top);
              ctx.lineTo(plot.x + plot.w, lane.top);
              ctx.stroke();
            }
            const laneRange = lane.high - lane.low;
            const manualY = yOverrides.has(frame.key) ? ' · Y手动' : '';
            const stat = nextStats[frame.key];
            const readout = `${def.label}${manualY}  ${formatChannelValue(def, stat.last)} ${def.unit} · 最小 ${formatChannelValue(def, stat.min)} · 最大 ${formatChannelValue(def, stat.max)} · 平均 ${formatChannelValue(def, stat.avg)} · 有效值 ${formatChannelValue(def, stat.rms)}`;
            const compactLane = laneHeightPixels < 40;
            const rowHeight = compactLane ? 10 : 16;
            const rowTop = lane.top + (compactLane ? 1 : 4);
            const rowY = rowTop + rowHeight / 2;
            ctx.font = `${compactLane ? 8 : 10}px "Cascadia Mono", Consolas, monospace`;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';

            const axisText = `Y上限 ${formatRangeValue(lane.high, laneRange)} ${def.unit}`;
            const axisWidth = Math.min(ctx.measureText(axisText).width + 12, Math.max(1, plot.w - 10));
            const readoutMaxWidth = Math.max(1, plot.w - axisWidth - 34);
            const readoutWidth = Math.min(ctx.measureText(readout).width, readoutMaxWidth);
            roundRectPath(ctx, plot.x + 5, rowTop, readoutWidth + 18, rowHeight, compactLane ? 3 : 5);
            ctx.fillStyle = 'rgba(9, 9, 14, 0.76)';
            ctx.fill();
            ctx.beginPath();
            ctx.arc(plot.x + 11, rowY, compactLane ? 2 : 2.5, 0, Math.PI * 2);
            ctx.fillStyle = def.color;
            ctx.fill();
            ctx.fillStyle = '#ddd9ea';
            ctx.fillText(readout, plot.x + 17, rowY, readoutMaxWidth);

            roundRectPath(ctx, plot.x + plot.w - axisWidth - 5, rowTop, axisWidth, rowHeight, compactLane ? 3 : 5);
            ctx.fillStyle = 'rgba(9, 9, 14, 0.68)';
            ctx.fill();
            ctx.textAlign = 'right';
            ctx.fillStyle = '#b7b2c6';
            ctx.fillText(axisText, plot.x + plot.w - 11, rowY, Math.max(1, axisWidth - 12));

            const bottomText = formatRangeValue(lane.low, laneRange);
            const bottomWidth = Math.min(ctx.measureText(bottomText).width + 12, Math.max(1, plot.w - 10));
            const bottomHeight = compactLane ? 10 : 16;
            const bottomTop = lane.bottom - bottomHeight - (compactLane ? 1 : 4);
            roundRectPath(ctx, plot.x + 5, bottomTop, bottomWidth, bottomHeight, compactLane ? 3 : 5);
            ctx.fillStyle = 'rgba(9, 9, 14, 0.58)';
            ctx.fill();
            ctx.textAlign = 'left';
            ctx.fillStyle = 'rgba(160, 155, 178, 0.9)';
            ctx.fillText(bottomText, plot.x + 11, bottomTop + bottomHeight / 2, Math.max(1, bottomWidth - 12));
          }
        }

        // Hover readout dots and tooltip.
        drawHoverTooltip(ctx, plot, first, end, viewStart, viewEnd, frames);
      }

      // Cursor handles and summary.
      cursorGeometry = {};
      if (showCursors && canDraw) {
        drawCursorX(ctx, plot, cursorAgeA, 'X1', accent);
        drawCursorX(ctx, plot, cursorAgeB, 'X2', accent);
        const activeLane = lastLanes.get(cursorChannel);
        if (activeLane) {
          drawCursorY(ctx, activeLane, cursorY1, 'Y1', accent);
          drawCursorY(ctx, activeLane, cursorY2, 'Y2', accent);
        }
        summaryText = buildCursorSummary(first, end, viewEnd, newestRef, range);
      }

      // Zoom marker.
      if (zoomAnim) {
        const t = zoomAnim.duration <= 0 ? 0 : clamp((now - zoomAnim.startedAt) / zoomAnim.duration, 0, 1);
        const x = plot.x + (1 - zoomAnim.anchorAgeFraction) * plot.w;
        ctx.save();
        ctx.globalAlpha = Math.min(1, (1 - t) * 3 + 0.1);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, plot.y);
        ctx.lineTo(x, plot.y + plot.h);
        ctx.stroke();
        const label = `${formatDuration(zoomAnim.to)} / 屏`;
        ctx.font = '600 13px "Segoe UI Variable", "Segoe UI", sans-serif';
        const labelWidth = ctx.measureText(label).width;
        const pillWidth = labelWidth + 28;
        const pillX = clamp(x - pillWidth / 2, plot.x + 6, Math.max(plot.x + 6, plot.x + plot.w - pillWidth - 6));
        const pillY = plot.y + 14 + 7 * t;
        roundRectPath(ctx, pillX, pillY, pillWidth, 30, 10);
        ctx.fillStyle = 'rgba(33, 28, 58, 0.92)';
        ctx.fill();
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = '#f4f1ff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, pillX + 14, pillY + 15.5);
        ctx.restore();
      }


      ctx.restore(); // end plot clip

      // Plot border.
      roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, 10);
      ctx.strokeStyle = 'rgba(221, 215, 240, 0.11)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // Time axis labels.
      ctx.font = '12px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = '#8d889b';
      ctx.textBaseline = 'top';
      const axisOffset = paused ? offset : 0;
      for (let index = 0; index <= 5; index += 1) {
        const fraction = index / 5;
        const x = plot.x + plot.w * fraction;
        const age = axisOffset + currentWindow * (1 - fraction);
        const label = index === 5 && age < 0.0005
          ? (paused || offset > 0 ? '0 s' : '现在')
          : formatAxisAge(age);
        if (index === 0) ctx.textAlign = 'left';
        else if (index === 5) ctx.textAlign = 'right';
        else ctx.textAlign = 'center';
        ctx.fillText(label, x, plot.y + plot.h + 9);
      }

      if (visibleCount > 0 && canDraw) {
        const rate = range > 1
          ? (range - 1) / Math.max(0.001, (arr[end - 1].sampledAt! - arr[first].sampledAt!) / 1000)
          : 0;
        const info = `${formatDuration(targetWindow)} / 屏${rate > 0 ? ` · ${Number(rate.toFixed(1))} Hz · ${range} 点` : ''}`;
        updateMeta(now, nextStats, info, summaryText);
      } else {
        updateMeta(now, nextStats, `${formatDuration(targetWindow)} / 屏`, '');
      }

      return animating;
    }

    function updateMeta(now: number, nextStats: ScopeStatsMap, info: string, summary: string): void {
      if (summary !== lastSummary) {
        lastSummary = summary;
        if (summaryElement) summaryElement.textContent = summary;
      }
      const statsChanged = !statsMapsEqual(nextStats, lastStats);
      const infoChanged = info !== lastViewInfo;
      if (!statsChanged && !infoChanged) return;
      if (now - lastMetaAt >= META_UPDATE_INTERVAL) {
        lastMetaAt = now;
        if (statsChanged) {
          lastStats = nextStats;
          callbacksRef.current.onStats(nextStats);
        }
        if (infoChanged) {
          lastViewInfo = info;
          callbacksRef.current.onViewInfo(info);
        }
        return;
      }
      if (metaTimer === null) {
        const delay = Math.max(0, META_UPDATE_INTERVAL - (now - lastMetaAt));
        metaTimer = window.setTimeout(() => {
          metaTimer = null;
          scheduleDraw();
        }, delay);
      }
    }

    // Initial paint.
    if (showCursors) {
      cursorAgeA = offset + currentWindow * 0.7;
      cursorAgeB = offset + currentWindow * 0.3;
      seedY = true;
    }
    scheduleDraw();

    const observer = new ResizeObserver(() => scheduleDraw());
    observer.observe(host);

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('dblclick', onDoubleClick);
    canvas.addEventListener('contextmenu', onContextMenu);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    engineRef.current = {
      zoomTo,
      zoomStep,
      zoomY,
      resetY,
      resetCursors: resetCursorsInternal,
      clearCursors: clearCursorsInternal,
      sync,
    };

    return () => {
      disposed = true;
      observer.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (metaTimer !== null) window.clearTimeout(metaTimer);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('dblclick', onDoubleClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('wheel', onWheel);
      reducedMotionQuery.removeEventListener?.('change', onReducedMotionChange);
      engineRef.current = null;
    };
    // Engine lifecycle is intentionally mounted once; prop changes are applied through sync().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply prop changes after each render without rebuilding the canvas engine.
  useEffect(() => {
    const previous = previousPropsRef.current;
    previousPropsRef.current = props;
    if (!previous) return;
    engineRef.current?.sync(previous, props);
  });

  return (
    <div className="scope-chart-frame">
      <div className="scope-chart-stage" ref={hostRef}>
        <canvas
          ref={canvasRef}
          className="scope-canvas"
          role="img"
          aria-label="多通道示波器：滚轮缩放，按住拖动平移，双击回到实时，支持 X/Y 游标测量"
        />
      </div>
      <div className="scope-cursor-summary" ref={summaryRef} />
    </div>
  );
});
