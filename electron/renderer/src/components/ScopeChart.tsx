import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { TelemetrySeries } from '../telemetryHistory';
import {
  SCOPE_CHANNELS,
  SCOPE_CHANNEL_BY_KEY,
  SCOPE_STATISTICS,
  TIME_BASES,
  createEmptyStatsMap,
  formatAxisAge,
  formatChannelValue,
  formatClock,
  formatDuration,
  formatRangeValue,
  formatSigned,
  formatStatisticValue,
  statsMapsEqual,
  type ScopeChannelDef,
  type ScopeChannelKey,
  type ScopeLimitLine,
  type ScopeStatisticKey,
  type ScopeStatsMap,
} from './scopeModel';
import { ScopeHistory, type ScopeTraceView, type TraceFrame, type TraceLane as LaneInfo } from './scopeTrace';
import { ScopeWebGL } from './scopeWebGL';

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
  samples: TelemetrySeries;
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
  smoothScroll: boolean;
  highlightChannel: ScopeChannelKey | null;
  limits?: ScopeLimitLine[];
  onWindowChange: (seconds: number) => void;
  onStats: (stats: ScopeStatsMap) => void;
  onViewInfo: (info: string) => void;
  onYStateChange?: (channels: ScopeChannelKey[]) => void;
}

// Pointer events can arrive between a telemetry batch and its next waveform paint.
// Read against the exact samples and time bounds already visible on screen.
interface PaintedView {
  samples: TelemetrySeries;
  first: number;
  end: number;
  viewStart: number;
  viewEnd: number;
  newestRef: number | null;
  frames: TraceFrame[];
  paused: boolean;
  offset: number;
  windowSeconds: number;
  stackedLabels: boolean;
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
const ROLLING_CACHE_SECONDS = 60;
const GLOW_MAX_COLUMNS = 720;
const ZOOM_DURATION = 260;
const LAYOUT_DURATION = 240;
const LIVE_EDGE_MIN_MS = 96;
const LIVE_EDGE_MAX_MS = 300;
const META_UPDATE_INTERVAL = 180;
const LIMIT_LINE_COLOR = 'rgba(255, 113, 124, 0.9)';

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);

function fitCanvasText(context: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (context.measureText(text).width <= maxWidth) return text;
  const suffix = '…';
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (context.measureText(text.slice(0, middle) + suffix).width <= maxWidth) low = middle;
    else high = middle - 1;
  }
  return low > 0 ? text.slice(0, low) + suffix : suffix;
}

function clampWindow(seconds: number): number {
  if (!Number.isFinite(seconds)) return TIME_BASES[5];
  return clamp(seconds, TIME_BASES[0], TIME_BASES[TIME_BASES.length - 1]);
}

function lowerBound(samples: TelemetrySeries, time: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples.at(middle)!.sampledAt! < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBound(samples: TelemetrySeries, time: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples.at(middle)!.sampledAt! <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

function floorIndex(samples: TelemetrySeries, first: number, end: number, time: number): number {
  if (end <= first) return -1;
  let low = first;
  let high = end;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (samples.at(middle)!.sampledAt! <= time) low = middle + 1;
    else high = middle;
  }
  return clamp(low - 1, first, end - 1);
}

// Immutable samples shared with the previous, already ordered window need no
// timestamp reads. Validate new entries (including the splice boundary) before
// using binary search; a valid first/last timestamp alone is not sufficient.
function prepareSamples(input: TelemetrySeries, previous: TelemetrySeries = []): TelemetrySeries {
  if (!input.length || input === previous) return input;
  if (!Array.isArray(input)) {
    if (input.ordered) return input;
    return input.toArray().filter(sample => Number.isFinite(sample.sampledAt))
      .sort((left, right) => left.sampledAt! - right.sampledAt!);
  }
  const from = previous.indexOf(input[0]);
  let index = 0;
  if (from >= 0) {
    const overlap = Math.min(previous.length - from, input.length);
    while (index < overlap && input[index] === previous.at(from + index)) index += 1;
  }
  let priorTime = index ? input[index - 1].sampledAt! : -Infinity;
  for (; index < input.length; index += 1) {
    const time = input[index].sampledAt;
    if (time == null || !Number.isFinite(time) || time < priorTime) {
      return input.filter((sample) => Number.isFinite(sample.sampledAt))
        .sort((left, right) => left.sampledAt! - right.sampledAt!);
    }
    priorTime = time;
  }
  return input;
}

function freezeView(samples: TelemetrySeries): TelemetrySeries {
  return Array.isArray(samples) ? samples.slice() : samples;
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
  const gridRef = useRef<HTMLCanvasElement>(null);
  const gpuRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readoutRef = useRef<HTMLCanvasElement>(null);
  const interactionRef = useRef<HTMLCanvasElement>(null);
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
    const grid = gridRef.current!;
    const readout = readoutRef.current!;
    const interaction = interactionRef.current!;
    const summaryElement = summaryRef.current;
    const context = canvas.getContext('2d');
    const gridContext = grid.getContext('2d');
    const readoutContext = readout.getContext('2d');
    const interactionContext = interaction.getContext('2d');
    if (!host || !context || !gridContext || !readoutContext || !interactionContext) return undefined;
    const layers = [canvas, grid, readout, interaction];
    const contexts = [context, gridContext, readoutContext, interactionContext];

    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = reducedMotionQuery.matches;
    const onReducedMotionChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
      if (reducedMotion && endAnim) {
        displayEnd = endAnim.to;
        endAnim = null;
        scheduleDraw();
      }
    };
    reducedMotionQuery.addEventListener?.('change', onReducedMotionChange);

    const initial = propsRef.current;
    let samples: TelemetrySeries = prepareSamples(initial.samples);
    let paused = initial.paused;
    let showCursors = initial.showCursors;
    let cursorChannel = initial.cursorChannel;
    let stacked = initial.stacked;
    let showGrid = initial.showGrid;
    let visibleKeys: ScopeChannelKey[] = [...initial.visibleChannels];
    let enabledStatistics: ScopeStatisticKey[] = [...initial.enabledStatistics];
    let limits: ScopeLimitLine[] = initial.limits ?? [];
    let highlight: ScopeChannelKey | null = initial.highlightChannel;

    let targetWindow = clampWindow(initial.windowSeconds);
    let currentWindow = targetWindow;
    let offset = 0;
    let pausedEnd: number | null = null;
    let displayEnd = samples.length ? samples.at(-1)!.sampledAt! : Date.now();
    let pausedSamples: TelemetrySeries | null = paused ? freezeView(samples) : null;
    if (paused) pausedEnd = samples.length ? samples.at(-1)!.sampledAt! : null;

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
    const history = new ScopeHistory();
    let wheelYAccumulator = 0;

    let lastStats = createEmptyStatsMap();
    let lastViewInfo = '';
    let lastSummary = '';
    let lastMetaAt = -Infinity;
    let lastDrawAt = 0;
    let metaTimer: number | null = null;
    let pendingMeta: { stats: ScopeStatsMap; info: string } | null = null;
    let rafId: number | null = null;
    let painted: PaintedView | undefined;
    let wavePending = false;
    let interactionPending = false;
    let gridKey = '';
    let readoutKey = '';
    let hoverBounds: [number, number] | undefined;
    let cursorsPainted = false;
    let disposed = false;

    const gpu = new ScopeWebGL(gpuRef.current!, scheduleDraw);
    const latestTime = () => (samples.length ? samples.at(-1)!.sampledAt! : null);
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
      const oldest = view.at(0)!.sampledAt!;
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

    function resetCursorsInternal(): void {
      cursorAgeA = offset + currentWindow * 0.7;
      cursorAgeB = offset + currentWindow * 0.3;
      cursorY1 = Number.NaN;
      cursorY2 = Number.NaN;
      seedY = true;
      scheduleInteraction();
    }

    function clearCursorsInternal(): void {
      cursorAgeA = Number.NaN;
      cursorAgeB = Number.NaN;
      cursorY1 = Number.NaN;
      cursorY2 = Number.NaN;
      seedY = false;
      if (dragMode === 'cursor') endDrag();
      scheduleInteraction();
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

    // Rebase on the presentation clock, not the last painted frame. Several
    // deliveries can arrive before RAF; they must not restart a stalled tween.
    function advanceLiveEdge(now: number): void {
      if (!endAnim) return;
      const t = clamp((now - endAnim.startedAt) / endAnim.duration, 0, 1);
      displayEnd = t === 1 ? endAnim.to : endAnim.from + (endAnim.to - endAnim.from) * t;
      if (t === 1) endAnim = null;
    }

    function setSamples(nextInput: TelemetrySeries, reset: boolean): void {
      const previousSamples = samples;
      const previousLatest = previousSamples.length ? previousSamples.at(-1)!.sampledAt! : null;
      const next = prepareSamples(nextInput, previousSamples);
      if (paused) {
        samples = next;
        if (pausedEnd == null && next.length > 0) {
          pausedSamples = freezeView(next);
          pausedEnd = latestTime();
          history.reset();
          scheduleDraw();
        }
        return;
      }
      samples = next;
      const latest = latestTime();
      if (latest == null) {
        displayEnd = Date.now();
        endAnim = null;
        scheduleDraw();
        return;
      }
      const now = performance.now();
      advanceLiveEdge(now);
      const gap = latest - displayEnd;
      // Skip imperceptible shifts of dense Canvas strips (e.g. three samples
      // on a 5-minute 4K chart). GL shifts raw buffers via the time uniform.
      const subpixelStrip = !gpu.available && targetWindow >= ROLLING_CACHE_SECONDS
        && gap / (targetWindow * 1000) * plotGeometry().w * (window.devicePixelRatio || 1) < 0.35;
      if (!propsRef.current.smoothScroll || reducedMotion || reset || previousLatest == null
        || latest < previousLatest || gap > 8000 || gap <= 0 || subpixelStrip) {
        displayEnd = latest;
        endAnim = null;
      } else if (latest !== previousLatest) {
        // Follow the batch cadence with a bounded lag, never extrapolating
        // past a measured sample. Linear motion avoids pulsing on every batch.
        endAnim = {
          from: displayEnd, to: latest, startedAt: now,
          duration: clamp(latest - previousLatest, LIVE_EDGE_MIN_MS, LIVE_EDGE_MAX_MS),
        };
      }
      scheduleDraw();
    }

    function applyPaused(nextPaused: boolean): void {
      if (paused === nextPaused) return;
      endDrag();
      if (nextPaused) {
        paused = true;
        pausedSamples = freezeView(samples);
        pausedEnd = samples.length ? displayEnd : null;
        offset = 0;
        endAnim = null;
      } else {
        paused = false;
        pausedSamples = null;
        pausedEnd = null;
        history.reset();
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
    }

    function applyCursorChannel(nextChannel: ScopeChannelKey): void {
      if (cursorChannel === nextChannel) return;
      cursorChannel = nextChannel;
      if (dragMode === 'cursor') endDrag();
      seedY = showCursors;
      scheduleInteraction();
    }

    function sync(previous: ScopeChartProps, next: ScopeChartProps): void {
      if (previous.enabledStatistics !== next.enabledStatistics) {
        enabledStatistics = [...next.enabledStatistics];
        lastStats = createEmptyStatsMap();
        scheduleDraw();
      }
      if (previous.sampleEpoch !== next.sampleEpoch) {
        history.reset();
        scheduleDraw();
      }
      if (previous.samples !== next.samples || previous.sampleEpoch !== next.sampleEpoch) {
        setSamples(next.samples, previous.sampleEpoch !== next.sampleEpoch);
      }
      if (previous.smoothScroll && !next.smoothScroll && endAnim) {
        displayEnd = latestTime() ?? endAnim.to;
        endAnim = null;
        scheduleDraw();
      }
      if (previous.paused !== next.paused) applyPaused(next.paused);
      if (previous.showCursors !== next.showCursors) applyCursors(next.showCursors);
      if (previous.cursorChannel !== next.cursorChannel) applyCursorChannel(next.cursorChannel);
      if (previous.stacked !== next.stacked) applyLayout(next.stacked);
      if (previous.showGrid !== next.showGrid) {
        showGrid = next.showGrid;
        gridKey = '';
        requestFrame();
      }
      if (previous.visibleChannels !== next.visibleChannels) {
        visibleKeys = [...next.visibleChannels];
        scheduleDraw();
      }
      if (previous.highlightChannel !== next.highlightChannel) {
        highlight = next.highlightChannel;
        if (!stacked || layoutAnim) scheduleDraw();
      }
      if (previous.limits !== next.limits) {
        limits = next.limits ?? [];
        scheduleDraw();
      }
      if (previous.windowSeconds !== next.windowSeconds && next.windowSeconds !== targetWindow) {
        zoomTo(next.windowSeconds, 0.5);
      }
    }

    function requestFrame(): void {
      if (!disposed && rafId === null) rafId = window.requestAnimationFrame(tick);
    }

    function scheduleDraw(): void {
      wavePending = true;
      requestFrame();
    }

    function scheduleInteraction(): void {
      interactionPending = true;
      requestFrame();
    }

    function tick(now: number): void {
      rafId = null;
      if (disposed) return;
      // GL follows refresh during a live-edge transition or gesture and stops
      // once settled. Keep the Canvas fallback and idle sweep capped.
      if (wavePending && (!painted || now - lastDrawAt >= 30 || (painted.frames.length > 0 && gpu.available))) {
        wavePending = false;
        lastDrawAt = now;
        if (draw(now)) scheduleDraw();
      } else {
        if (painted && !gridKey) drawGrid(painted);
        if (painted && interactionPending) drawInteraction(painted);
        if (wavePending) requestFrame();
      }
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
          scheduleInteraction();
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
          scheduleInteraction();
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
        scheduleInteraction();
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
        scheduleInteraction();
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
            pausedSamples = freezeView(samples);
            pausedEnd = displayEnd;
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
      if (changed && !showCursors) scheduleInteraction();
    }

    function onPointerUp(event: PointerEvent): void {
      if (dragPointerId !== event.pointerId) return;
      const wasDragging = dragMode !== 'none';
      endDrag();
      const point = localPoint(event);
      updateCursorStyle(point.x, point.y);
      if (wasDragging) scheduleInteraction();
    }

    function onPointerLeave(): void {
      hover.inside = false;
      if (dragMode === 'none') canvas.style.cursor = 'default';
      if (!showCursors) scheduleInteraction();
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
        history.reset();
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
      view: PaintedView,
      age: number,
      id: 'X1' | 'X2',
      accent: string,
    ): void {
      if (!Number.isFinite(age)) return;
      const secondsAgo = age - view.offset;
      if (secondsAgo < 0 || secondsAgo > view.windowSeconds) return;
      const x = plot.x + (1 - clamp(secondsAgo / view.windowSeconds, 0, 1)) * plot.w;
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

    function buildCursorSummary(view: PaintedView): string {
      const { samples: arr, first, end, newestRef } = view;
      const hasA = Number.isFinite(cursorAgeA);
      const hasB = Number.isFinite(cursorAgeB);
      if (!hasA && !hasB) return '';
      if (end <= first) return '';
      const historySeconds = newestRef != null ? Math.max(0, (newestRef - arr.at(0)!.sampledAt!) / 1000) : 0;
      const indexA = hasA && newestRef != null && cursorAgeA <= historySeconds + 1e-9
        ? floorIndex(arr, first, end, newestRef - cursorAgeA * 1000)
        : -1;
      const indexB = hasB && newestRef != null && cursorAgeB <= historySeconds + 1e-9
        ? floorIndex(arr, first, end, newestRef - cursorAgeB * 1000)
        : -1;
      const parts: string[] = [];
      if ((hasA && indexA < 0) || (hasB && indexB < 0)) {
        parts.push('游标位置没有采样数据');
      } else if (hasA && hasB && indexA >= 0 && indexB >= 0) {
        parts.push(`Δt ${Math.abs(cursorAgeA - cursorAgeB).toFixed(3)} s`);
      }
      if (indexA >= 0) {
        const sampleA = arr.at(indexA)!;
        const sampleB = indexB >= 0 ? arr.at(indexB)! : null;
        for (const frame of view.frames) {
          const channel = SCOPE_CHANNEL_BY_KEY[frame.key];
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
      return parts.join('   ');
    }

    function drawHoverTooltip(ctx: CanvasRenderingContext2D, view: PaintedView): void {
      const { samples: arr, first, end, viewStart, viewEnd, frames } = view;
      const plot = plotGeometry();
      if (!pointInPlot(hover.x, hover.y) || end <= first) return;
      const timeSpan = Math.max(1, viewEnd - viewStart);
      const hoverTime = viewStart + ((hover.x - plot.x) / Math.max(1, plot.w)) * timeSpan;
      let nearest = lowerBound(arr, hoverTime);
      if (nearest >= end) nearest = end - 1;
      else if (nearest > first && Math.abs(arr.at(nearest - 1)!.sampledAt! - hoverTime) < Math.abs(arr.at(nearest)!.sampledAt! - hoverTime)) nearest -= 1;
      if (nearest < first || nearest >= end) return;
      const sample = arr.at(nearest)!;
      const sampleTime = sample.sampledAt!;
      const markerX = plot.x + clamp((sampleTime - viewStart) / timeSpan, 0, 1) * plot.w;
      hoverBounds = [Math.min(hover.x, markerX) - 6, Math.max(hover.x, markerX) + 6];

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
        if (!frame.lane) continue;
        const def = SCOPE_CHANNEL_BY_KEY[frame.key];
        if (!def) continue;
        const value = def.selector(sample);
        if (value == null) continue;
        // Keep the raw tooltip value even when the marker is outside a manual Y range.
        rows.push({ label: def.label, value: `${formatChannelValue(def, value)} ${def.unit}`, color: def.color });
        if (value < frame.lane.low || value > frame.lane.high) continue;
        const x = markerX;
        const fraction = (value - frame.lane.low) / Math.max(1e-9, frame.lane.high - frame.lane.low);
        const y = frame.lane.bottom - fraction * (frame.lane.bottom - frame.lane.top);
        ctx.beginPath();
        ctx.arc(x, y, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = def.color;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, 1.2, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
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

      hoverBounds[0] = Math.min(hoverBounds[0], boxX - 3);
      hoverBounds[1] = Math.max(hoverBounds[1], boxX + boxWidth + 3);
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

    function clipPlot(ctx: CanvasRenderingContext2D): void {
      const plot = plotGeometry();
      ctx.save();
      roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, 10);
      ctx.clip();
    }

    function drawLimitLines(
      ctx: CanvasRenderingContext2D,
      key: ScopeChannelKey,
      def: ScopeChannelDef,
      lane: LaneInfo,
      laneSpan: number,
      laneHeightPixels: number,
      dim: boolean,
    ): void {
      for (const limit of limits) {
        if (limit.channel !== key || !Number.isFinite(limit.value)) continue;
        if (limit.value < lane.low || limit.value > lane.high) continue;
        const lineY = lane.bottom - ((limit.value - lane.low) / laneSpan) * laneHeightPixels;
        ctx.save();
        if (dim) ctx.globalAlpha = 0.55;
        ctx.strokeStyle = LIMIT_LINE_COLOR;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(lane.left, lineY);
        ctx.lineTo(lane.right, lineY);
        ctx.stroke();
        ctx.setLineDash([]);

        if (laneHeightPixels >= 42) {
          const text = `${limit.label} ${formatChannelValue(def, limit.value)} ${def.unit}`;
          ctx.font = '600 10px "Cascadia Mono", Consolas, monospace';
          const pillWidth = Math.min(ctx.measureText(text).width + 14, Math.max(24, lane.right - lane.left - 20));
          const pillHeight = 16;
          const pillX = lane.left + 10;
          const minY = lane.top + (laneHeightPixels < 72 ? 17 : 22);
          const maxY = Math.max(minY, lane.bottom - pillHeight - (laneHeightPixels < 72 ? 16 : 20));
          let pillY = lineY - pillHeight - 4;
          if (pillY < minY) pillY = lineY + 4;
          pillY = clamp(pillY, minY, maxY);
          roundRectPath(ctx, pillX, pillY, pillWidth, pillHeight, 4);
          ctx.fillStyle = 'rgba(42, 13, 21, 0.9)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(255, 113, 124, 0.38)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = '#ffc1c8';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(text, pillX + 7, pillY + pillHeight / 2);
        }
        ctx.restore();
      }
    }

    function drawGrid(view: PaintedView): void {
      const { paused, offset, windowSeconds: currentWindow, frames, stackedLabels } = view;
      const separators = showGrid && stackedLabels ? frames.map(({ lane }) => lane?.top) : [];
      const key = [showGrid, paused, offset, currentWindow, ...separators].join('/');
      if (gridKey === key) return;
      gridKey = key;
      const ctx = gridContext!;
      const plot = plotGeometry();
      ctx.clearRect(0, 0, cssWidth, cssHeight);
      // Plot backdrop
      ctx.save();
      roundRectPath(ctx, plot.x, plot.y, plot.w, plot.h, 10);
      const background = ctx.createLinearGradient(plot.x, plot.y, plot.x + plot.w, plot.y + plot.h);
      background.addColorStop(0, 'rgba(9, 9, 14, 0.58)');
      background.addColorStop(1, 'rgba(18, 16, 27, 0.46)');
      ctx.fillStyle = background;
      ctx.fill();
      ctx.restore();

      clipPlot(ctx);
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
      for (const y of separators) {
        if (y == null) continue;
        ctx.strokeStyle = 'rgba(221, 215, 240, 0.07)';
        ctx.beginPath();
        ctx.moveTo(plot.x, y);
        ctx.lineTo(plot.x + plot.w, y);
        ctx.stroke();
      }
      ctx.restore();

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
    }

    function drawReadouts(view: PaintedView, nextStats: ScopeStatsMap): void {
      const ctx = readoutContext!;
      const plot = plotGeometry();
      const rows = [];
      if (view.stackedLabels) {
        for (const frame of view.frames) {
          const lane = frame.lane;
          if (!lane) continue;
          const def = SCOPE_CHANNEL_BY_KEY[frame.key];
          const laneRange = lane.high - lane.low;
          const manualY = yOverrides.has(frame.key) ? ' · Y手动' : '';
          const stat = nextStats[frame.key];
          const readoutParts = enabledStatistics.map((key) => {
            const definition = SCOPE_STATISTICS.find((item) => item.key === key);
            const value = stat[key];
            return definition && value != null ? `${definition.label} ${formatStatisticValue(def, key, value)}` : '';
          }).filter(Boolean);
          const readout = `${def.label}${manualY}  ${formatChannelValue(def, stat.last)} ${def.unit}${readoutParts.length ? ` · ${readoutParts.join(' · ')}` : ''}`;
          const axisText = `Y上限 ${formatRangeValue(lane.high, laneRange)} ${def.unit}`;
          const bottomText = formatRangeValue(lane.low, laneRange);
          rows.push({ def, lane, readout, axisText, bottomText });
        }
      }
      // Cache formatted strings: an invisible decimal change needs no repaint.
      const key = 'rows:' + rows.map(({ lane, readout, axisText, bottomText }) =>
        [lane.top, lane.bottom, readout, axisText, bottomText].join('/')).join('|');
      if (key === readoutKey) return;
      readoutKey = key;
      ctx.clearRect(0, 0, cssWidth, cssHeight);
      if (rows.length === 0) return;
      clipPlot(ctx);
      for (const { def, lane, readout, axisText, bottomText } of rows) {
        const laneHeightPixels = Math.max(1, lane.bottom - lane.top);
        const compactLane = laneHeightPixels < 40;
        const rowHeight = compactLane ? 10 : 16;
        const rowTop = lane.top + (compactLane ? 1 : 4);
        const rowY = rowTop + rowHeight / 2;
        ctx.font = `${compactLane ? 8 : 10}px "Cascadia Mono", Consolas, monospace`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';

        const axisWidth = Math.min(ctx.measureText(axisText).width + 12, Math.max(1, plot.w - 10));
        const readoutMaxWidth = Math.max(1, plot.w - axisWidth - 34);
        const fittedReadout = fitCanvasText(ctx, readout, readoutMaxWidth);
        const readoutWidth = Math.min(ctx.measureText(fittedReadout).width, readoutMaxWidth);
        roundRectPath(ctx, plot.x + 5, rowTop, readoutWidth + 18, rowHeight, compactLane ? 3 : 5);
        ctx.fillStyle = 'rgba(9, 9, 14, 0.76)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(plot.x + 11, rowY, compactLane ? 2 : 2.5, 0, Math.PI * 2);
        ctx.fillStyle = def.color;
        ctx.fill();
        ctx.fillStyle = '#ddd9ea';
        ctx.fillText(fittedReadout, plot.x + 17, rowY);

        roundRectPath(ctx, plot.x + plot.w - axisWidth - 5, rowTop, axisWidth, rowHeight, compactLane ? 3 : 5);
        ctx.fillStyle = 'rgba(9, 9, 14, 0.68)';
        ctx.fill();
        ctx.textAlign = 'right';
        ctx.fillStyle = '#b7b2c6';
        ctx.fillText(axisText, plot.x + plot.w - 11, rowY, Math.max(1, axisWidth - 12));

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
      ctx.restore();
    }

    function drawInteraction(view: PaintedView): void {
      interactionPending = false;
      const ctx = interactionContext!;
      const plot = plotGeometry();
      const accent = '#c5b9ff';
      // Clear just the previous hover band, including sample dots across gaps.
      if (cursorsPainted) ctx.clearRect(0, 0, cssWidth, cssHeight);
      else if (hoverBounds) ctx.clearRect(hoverBounds[0], 0, hoverBounds[1] - hoverBounds[0], cssHeight);
      hoverBounds = undefined;
      cursorsPainted = false;
      cursorGeometry = {};
      let summary = '';
      if (showCursors && view.frames.length) {
        // Seed Y cursors once a lane exists.
        if (seedY) {
          const lane = lastLanes.get(cursorChannel);
          if (lane && lane.high > lane.low) {
            const span = lane.high - lane.low;
            cursorY1 = lane.low + (span * 2) / 3;
            cursorY2 = lane.low + span / 3;
            seedY = false;
          }
        }
        clipPlot(ctx);
        drawCursorX(ctx, plot, view, cursorAgeA, 'X1', accent);
        drawCursorX(ctx, plot, view, cursorAgeB, 'X2', accent);
        const activeLane = lastLanes.get(cursorChannel);
        if (activeLane) {
          drawCursorY(ctx, activeLane, cursorY1, 'Y1', accent);
          drawCursorY(ctx, activeLane, cursorY2, 'Y2', accent);
        }
        ctx.restore();
        cursorsPainted = true;
        summary = buildCursorSummary(view);
      } else if (!showCursors && hover.inside && dragMode === 'none' && view.frames.length) {
        clipPlot(ctx);
        drawHoverTooltip(ctx, view);
        ctx.restore();
      }
      if (summary !== lastSummary) {
        lastSummary = summary;
        if (summaryElement) summaryElement.textContent = summary;
      }
    }

    function draw(now: number): boolean {
      if (disposed) return false;
      const nextWidth = host.clientWidth;
      const nextHeight = host.clientHeight;
      if (nextWidth < 2 || nextHeight < 2) return false;
      // Match the display's physical pixels, including fractional Windows scaling.
      const ratio = window.devicePixelRatio || 1;
      const backingWidth = Math.max(1, Math.round(nextWidth * ratio));
      const backingHeight = Math.max(1, Math.round(nextHeight * ratio));
      const scaleX = backingWidth / nextWidth;
      if (cssWidth !== nextWidth || cssHeight !== nextHeight || canvas.width !== backingWidth || canvas.height !== backingHeight) {
        for (const layer of layers) {
          if (layer.width !== backingWidth) layer.width = backingWidth;
          if (layer.height !== backingHeight) layer.height = backingHeight;
        }
        cssWidth = nextWidth;
        cssHeight = nextHeight;
        for (const layer of contexts) layer.setTransform(scaleX, 0, 0, backingHeight / cssHeight, 0, 0);
        gridKey = '';
        readoutKey = '';
        // A change of CSS size and DPI can leave the backing dimensions unchanged.
        if (hoverBounds || cursorsPainted) interactionContext!.clearRect(0, 0, cssWidth, cssHeight);
        hoverBounds = undefined;
        cursorsPainted = false;
      }
      const ctx = context!;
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
        advanceLiveEdge(now);
        if (endAnim) animating = true;
      }

      const plot = plotGeometry();
      const accent = '#c5b9ff';

      const visibleDefs = SCOPE_CHANNELS.filter((channel) => visibleKeys.includes(channel.key));
      const visibleCount = visibleDefs.length;
      const showMinimum = enabledStatistics.includes('min');
      const showMaximum = enabledStatistics.includes('max');
      const showAverage = enabledStatistics.includes('avg');
      const showRms = enabledStatistics.includes('rms');
      const showPeakToPeak = enabledStatistics.includes('peakToPeak');
      const showStddev = enabledStatistics.includes('stddev');
      const showAbsolutePeak = enabledStatistics.includes('absolutePeak');
      const showCoefficientOfVariation = enabledStatistics.includes('coefficientOfVariation');
      const showCrestFactor = enabledStatistics.includes('crestFactor');
      const showWindowDelta = enabledStatistics.includes('windowDelta');
      const hasView = !paused || pausedEnd != null;
      const viewEnd = paused
        ? (pausedEnd != null ? pausedEnd - offset * 1000 : displayEnd || Date.now())
        : displayEnd;
      const viewStart = viewEnd - currentWindow * 1000;
      const newestRef = paused ? pausedEnd : viewEnd;
      const arr = viewSamples();
      let first = 0;
      let end = 0;
      if (hasView && arr.length >= 1) {
        first = lowerBound(arr, viewStart);
        end = upperBound(arr, viewEnd);
      }
      const range = Math.max(0, end - first);

      const frames: TraceFrame[] = [];
      const nextStats = createEmptyStatsMap();
      const drawStackedLabels = overlay <= 0.01;
      clipPlot(ctx);

      const timeSpan = Math.max(1, viewEnd - viewStart);
      const columns = Math.max(8, Math.round(plot.w * scaleX));
      const rolling = currentWindow >= ROLLING_CACHE_SECONDS && !zoomAnim && range > 1500;
      const traceView: ScopeTraceView = {
        samples: arr, first, end, startMs: viewStart, spanMs: timeSpan, columns,
        channels: visibleDefs, statistics: enabledStatistics, rolling,
      };
      const useGPU = gpu.available;
      const aggregators = history.update(traceView, !useGPU);
      const canDraw = aggregators.some((agg) => agg.count > 0);
      if (!canDraw) gpu.clear();
      lastLanes = new Map();

      let gpuPainted = false;
      if (visibleCount === 0) {
        ctx.font = '14px "Segoe UI Variable", "Segoe UI", sans-serif';
        ctx.fillStyle = '#8a8695';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('没有可见通道', plot.x + plot.w / 2, plot.y + plot.h / 2);
      } else if (!canDraw) {
        const idle = !paused && !reducedMotion;
        if (idle) {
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
        const spacing = (plot.h / visibleCount) * (1 - overlay);
        const laneHeight = spacing + plot.h * overlay;
        const focus = !stacked && highlight && visibleKeys.includes(highlight) ? highlight : null;

        for (let laneIndex = 0; laneIndex < aggregators.length; laneIndex += 1) {
          const agg = aggregators[laneIndex];
          const def = visibleDefs[laneIndex];
          const count = agg.count;
          const laneTop = plot.y + laneIndex * spacing;
          const laneBottom = laneTop + laneHeight;
          let lane: LaneInfo | null = null;
          if (count > 0) {
            const minimum = agg.min;
            const maximum = agg.max;
            const absolutePeak = Math.max(Math.abs(minimum), Math.abs(maximum));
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
              stddev: showStddev ? Math.sqrt(Math.max(0, agg.m2 / count)) : null,
              absolutePeak: showAbsolutePeak ? absolutePeak : null,
              coefficientOfVariation: showCoefficientOfVariation && Math.abs(agg.mean) > absolutePeak * 1e-12
                ? Math.sqrt(Math.max(0, agg.m2 / count)) / Math.abs(agg.mean) * 100 : null,
              crestFactor: showCrestFactor && Math.sqrt(agg.sumSq / count) > absolutePeak * 1e-12
                ? absolutePeak / Math.sqrt(agg.sumSq / count) : null,
              windowDelta: showWindowDelta && agg.first != null && agg.last != null ? agg.last - agg.first : null,
              count,
            };
          }
          const dim = focus !== null && def.key !== focus && overlay > 0.5;
          const lineWidth = dim ? 1.4 : focus === def.key ? 2.3 : 1.7;
          frames.push({ key: def.key, lane, dim, lineWidth, glow: !dim && columns < GLOW_MAX_COLUMNS });
        }

        // Render waveforms and head markers. Labels and grid have their own layers.
        if (useGPU) {
          gpuPainted = gpu.paint(traceView, frames, history.retained, cssWidth, cssHeight, backingWidth, backingHeight);
          // Allocation or context loss can occur mid-frame. Build the fallback
          // cells now, without waiting for a new sample (the view may be paused).
          if (!gpuPainted) history.update(traceView);
        }
        for (let channel = 0; channel < frames.length; channel += 1) {
          const frame = frames[channel];
          if (!frame.lane) continue;
          const def = SCOPE_CHANNEL_BY_KEY[frame.key];
          const lane = frame.lane;
          const laneSpan = Math.max(1e-9, lane.high - lane.low);
          const laneHeightPixels = Math.max(1, lane.bottom - lane.top);
          ctx.save();
          if (frame.dim) ctx.globalAlpha = 0.17;
          if (yOverrides.has(frame.key)) {
            ctx.beginPath();
            ctx.rect(lane.left, lane.top, lane.right - lane.left, lane.bottom - lane.top);
            ctx.clip();
          }
          if (!gpuPainted) {
            history.paint(ctx, channel, lane, scaleX, backingHeight / cssHeight, frame.lineWidth,
              frame.glow, !layoutAnim);
          }

          // Live head dot.
          const headSample = arr.at(end - 1)!;
          const headValue = def.selector(headSample);
          if (headValue != null && headValue >= lane.low && headValue <= lane.high) {
            const headX = plot.x + clamp((headSample.sampledAt! - viewStart) / timeSpan, 0, 1) * plot.w;
            const headY = lane.bottom - ((headValue - lane.low) / laneSpan) * laneHeightPixels;
            ctx.beginPath();
            ctx.arc(headX, headY, 7, 0, Math.PI * 2);
            ctx.fillStyle = `rgba(${def.colorRgb}, 0.26)`;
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
          drawLimitLines(ctx, frame.key, def, lane, laneSpan, laneHeightPixels, frame.dim);
          ctx.restore();
        }
      }

      const renderer = gpuPainted ? 'webgl2' : 'canvas2d';
      if (canvas.dataset.renderer !== renderer) canvas.dataset.renderer = renderer;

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

      painted = {
        samples: arr, first, end, viewStart, viewEnd, newestRef, frames,
        paused, offset, windowSeconds: currentWindow, stackedLabels: drawStackedLabels,
      };
      drawGrid(painted);
      drawReadouts(painted, nextStats);
      // Hover readout dots and tooltip.
      drawInteraction(painted);
      if (visibleCount > 0 && canDraw) {
        const rate = range > 1
          ? (range - 1) / Math.max(0.001, (arr.at(end - 1)!.sampledAt! - arr.at(first)!.sampledAt!) / 1000)
          : 0;
        const info = `${formatDuration(targetWindow)} / 屏${rate > 0 ? ` · ${Number(rate.toFixed(1))} Hz · ${range} 点` : ''}`;
        updateMeta(now, nextStats, info);
      } else {
        updateMeta(now, nextStats, `${formatDuration(targetWindow)} / 屏`);
      }

      return animating;
    }

    function updateMeta(now: number, nextStats: ScopeStatsMap, info: string): void {
      // Publish the most recently painted frame, not another full canvas redraw.
      pendingMeta = { stats: nextStats, info };
      if (metaTimer !== null) return;
      const delay = META_UPDATE_INTERVAL - (now - lastMetaAt);
      if (delay <= 0) publishMeta();
      else metaTimer = window.setTimeout(publishMeta, delay);
    }

    function publishMeta(): void {
      metaTimer = null;
      if (disposed || !pendingMeta) return;
      const { stats: nextStats, info } = pendingMeta;
      pendingMeta = null;
      const statsChanged = !statsMapsEqual(nextStats, lastStats);
      const infoChanged = info !== lastViewInfo;
      if (!statsChanged && !infoChanged) return;
      lastMetaAt = performance.now();
      if (statsChanged) {
        lastStats = nextStats;
        callbacksRef.current.onStats(nextStats);
      }
      if (infoChanged) {
        lastViewInfo = info;
        callbacksRef.current.onViewInfo(info);
      }
    }

    // Initial paint.
    if (showCursors) {
      cursorAgeA = offset + currentWindow * 0.7;
      cursorAgeB = offset + currentWindow * 0.3;
      seedY = true;
    }
    const observer = new ResizeObserver(() => scheduleDraw());
    observer.observe(host);
    // Switching monitors can change DPR without resizing a paused chart's CSS box.
    let resolution: MediaQueryList | undefined;
    function watchResolution(): void {
      resolution?.removeEventListener('change', watchResolution);
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      resolution.addEventListener('change', watchResolution);
      scheduleDraw();
    }
    watchResolution();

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
      gpu.dispose();
      history.reset();
      resolution?.removeEventListener('change', watchResolution);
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
        <canvas ref={gridRef} data-layer="grid" aria-hidden="true" />
        <canvas ref={gpuRef} data-layer="gpu" aria-hidden="true"
          style={{ clipPath: `inset(${PLOT_TOP}px ${PLOT_RIGHT}px ${PLOT_BOTTOM}px ${PLOT_LEFT}px round 10px)` }} />
        <canvas
          ref={canvasRef}
          className="scope-canvas"
          role="img"
          aria-label="多通道示波器：滚轮缩放，按住拖动平移，双击回到实时，支持 X/Y 游标测量"
        />
        <canvas ref={readoutRef} data-layer="readout" aria-hidden="true" />
        <canvas ref={interactionRef} data-layer="interaction" aria-hidden="true" />
      </div>
      <div className="scope-cursor-summary" ref={summaryRef} />
    </div>
  );
});
