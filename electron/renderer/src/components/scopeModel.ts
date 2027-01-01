import type { TelemetrySample } from '@shared/pss';

export type ScopeChannelKey = 'voltageV' | 'currentA' | 'powerW' | 'temperatureC' | 'energyWh' | 'capacityAh';

export interface ScopeLimitLine {
  channel: ScopeChannelKey;
  value: number;
  label: string;
}

export interface ScopeChannelDef {
  key: ScopeChannelKey;
  label: string;
  unit: string;
  tone: string;
  color: string;
  colorRgb: string;
  decimals: number;
  minSpan: number;
  defaultVisible: boolean;
  selector: (sample: TelemetrySample) => number | null;
}

const numeric = (value: number | null | undefined): number | null =>
  value == null || !Number.isFinite(value) ? null : value;

export const SCOPE_CHANNELS: ScopeChannelDef[] = [
  {
    key: 'voltageV', label: '电压', unit: 'V', tone: 'violet', color: '#a394ff', colorRgb: '163, 148, 255',
    decimals: 3, minSpan: 0.2, defaultVisible: true, selector: (sample) => numeric(sample.voltageV),
  },
  {
    key: 'currentA', label: '电流', unit: 'A', tone: 'rose', color: '#f79ab0', colorRgb: '247, 154, 176',
    decimals: 3, minSpan: 0.1, defaultVisible: true, selector: (sample) => numeric(sample.currentA),
  },
  {
    key: 'powerW', label: '功率', unit: 'W', tone: 'amber', color: '#e8b86e', colorRgb: '232, 184, 110',
    decimals: 3, minSpan: 2, defaultVisible: true, selector: (sample) => numeric(sample.powerW),
  },
  {
    key: 'temperatureC', label: '温度', unit: '°C', tone: 'green', color: '#72d9ad', colorRgb: '114, 217, 173',
    decimals: 2, minSpan: 1, defaultVisible: true, selector: (sample) => numeric(sample.temperatureC),
  },
  {
    key: 'energyWh', label: '能量', unit: 'Wh', tone: 'cyan', color: '#5ac8fa', colorRgb: '90, 200, 250',
    decimals: 3, minSpan: 0.05, defaultVisible: false, selector: (sample) => numeric(sample.energyWh),
  },
  {
    key: 'capacityAh', label: '容量', unit: 'Ah', tone: 'slate', color: '#b3afc7', colorRgb: '179, 175, 199',
    decimals: 4, minSpan: 0.005, defaultVisible: false, selector: (sample) => numeric(sample.capacityAh),
  },
];

export const SCOPE_CHANNEL_BY_KEY: Record<ScopeChannelKey, ScopeChannelDef> = SCOPE_CHANNELS.reduce(
  (result, channel) => ({ ...result, [channel.key]: channel }),
  {} as Record<ScopeChannelKey, ScopeChannelDef>,
);

export const DEFAULT_VISIBLE_CHANNELS: ScopeChannelKey[] = SCOPE_CHANNELS.filter((channel) => channel.defaultVisible).map((channel) => channel.key);

export const TIME_BASES = [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600] as const;
export type TimeBase = (typeof TIME_BASES)[number];

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '--';
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 60) return `${Number(seconds.toFixed(2))} s`;
  if (seconds < 3600) return `${Number((seconds / 60).toFixed(2))} min`;
  return '1 h';
}

export function formatTimeBaseButton(seconds: number): string {
  return formatDuration(seconds).replace(' min', 'm').replace(/\s+/g, '');
}

export function formatAxisAge(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0.0005) return '0 s';
  if (seconds < 1) return `-${Math.round(seconds * 1000)}ms`;
  if (seconds < 60) return `-${Number(seconds.toFixed(seconds < 10 ? 2 : 1))}s`;
  if (seconds < 3600) return `-${Number((seconds / 60).toFixed(1))}m`;
  return `-${Number((seconds / 3600).toFixed(1))}h`;
}

export function formatChannelValue(channel: ScopeChannelDef, value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '--';
  return value.toFixed(channel.decimals);
}

export function formatAxisNumber(value: number): string {
  if (!Number.isFinite(value)) return '--';
  const magnitude = Math.abs(value);
  const decimals = magnitude >= 100 ? 1 : magnitude >= 10 ? 2 : 3;
  return value.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

/** Formats a lane bound with enough precision for the visible span (e.g. 8 mV noise). */
export function formatRangeValue(value: number, span: number): string {
  if (!Number.isFinite(value)) return '--';
  const safeSpan = Number.isFinite(span) && span > 0 ? span : Math.max(Math.abs(value), 1);
  const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(safeSpan)) + 1));
  return value.toFixed(decimals);
}

export function formatSigned(value: number, decimals = 3): string {
  if (!Number.isFinite(value)) return '--';
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(decimals)}`;
}

export function formatClock(ms: number): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '--';
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const millis = String(date.getMilliseconds()).padStart(3, '0');
  return `${hours}:${minutes}:${seconds}.${millis}`;
}

export type ScopeStatisticKey = 'min' | 'max' | 'avg' | 'rms' | 'peakToPeak' | 'stddev' | 'absolutePeak' | 'coefficientOfVariation' | 'crestFactor' | 'windowDelta';

export const SCOPE_STATISTICS: ReadonlyArray<{ key: ScopeStatisticKey; label: string }> = [
  { key: 'min', label: '最小值' },
  { key: 'max', label: '最大值' },
  { key: 'avg', label: '平均值' },
  { key: 'rms', label: '有效值' },
  { key: 'peakToPeak', label: '峰峰值' },
  { key: 'stddev', label: '标准差 / AC RMS' },
  { key: 'absolutePeak', label: '绝对峰值' },
  { key: 'coefficientOfVariation', label: '变异系数' },
  { key: 'crestFactor', label: '峰值因数' },
  { key: 'windowDelta', label: '窗内变化' },
];

export const DEFAULT_SCOPE_STATISTICS: ScopeStatisticKey[] = ['min', 'max', 'avg', 'rms', 'peakToPeak'];

export const SCOPE_DEFAULT_WINDOW_SECONDS = 30;
export const SCOPE_SETTINGS_KEY = 'tgc.ygmru.avbwnhcd.t4';
export const LEGACY_SMOOTH_SCROLL_KEY = 'pss.scope.smoothScroll';

export interface ScopeSettings {
  version: 1;
  windowSeconds: number;
  visibleChannels: ScopeChannelKey[];
  enabledStatistics: ScopeStatisticKey[];
  stacked: boolean;
  showGrid: boolean;
  smoothScroll: boolean;
  cursorChannel: ScopeChannelKey;
}

function validChannelList(value: unknown): ScopeChannelKey[] | null {
  if (!Array.isArray(value) || value.some((key) => !SCOPE_CHANNELS.some((channel) => channel.key === key))) return null;
  return value.length ? value as ScopeChannelKey[] : null;
}

function validStatisticList(value: unknown): ScopeStatisticKey[] | null {
  if (!Array.isArray(value) || value.some((key) => !SCOPE_STATISTICS.some((statistic) => statistic.key === key))) return null;
  return [...new Set(value)] as ScopeStatisticKey[];
}

/** Read the persisted scope presentation. Anything invalid falls back to the defaults. */
export function loadScopeSettings(storage: Partial<Pick<Storage, 'getItem' | 'setItem'>> | undefined | null): ScopeSettings {
  const defaults: ScopeSettings = {
    version: 1,
    windowSeconds: SCOPE_DEFAULT_WINDOW_SECONDS,
    visibleChannels: [...DEFAULT_VISIBLE_CHANNELS],
    enabledStatistics: [...DEFAULT_SCOPE_STATISTICS],
    stacked: true,
    showGrid: true,
    smoothScroll: true,
    cursorChannel: 'voltageV',
  };
  if (!storage || typeof storage.getItem !== 'function') return defaults;
  let parsed: unknown;
  try {
    const text = storage.getItem(SCOPE_SETTINGS_KEY);
    if (!text) {
      const legacy = storage.getItem(LEGACY_SMOOTH_SCROLL_KEY);
      return legacy === 'false' ? { ...defaults, smoothScroll: false } : defaults;
    }
    parsed = JSON.parse(text);
  } catch {
    return defaults;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
  const value = parsed as Partial<ScopeSettings>;
  return {
    version: 1,
    windowSeconds: typeof value.windowSeconds === 'number' && Number.isFinite(value.windowSeconds)
      && (TIME_BASES as readonly number[]).includes(value.windowSeconds) ? value.windowSeconds : defaults.windowSeconds,
    visibleChannels: validChannelList(value.visibleChannels) ?? defaults.visibleChannels,
    enabledStatistics: validStatisticList(value.enabledStatistics) ?? defaults.enabledStatistics,
    stacked: typeof value.stacked === 'boolean' ? value.stacked : defaults.stacked,
    showGrid: typeof value.showGrid === 'boolean' ? value.showGrid : defaults.showGrid,
    smoothScroll: typeof value.smoothScroll === 'boolean' ? value.smoothScroll : defaults.smoothScroll,
    cursorChannel: SCOPE_CHANNELS.some((channel) => channel.key === value.cursorChannel)
      ? value.cursorChannel as ScopeChannelKey : defaults.cursorChannel,
  };
}

export interface ScopeChannelStats {
  last: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  rms: number | null;
  peakToPeak: number | null;
  stddev: number | null;
  absolutePeak: number | null;
  coefficientOfVariation: number | null;
  crestFactor: number | null;
  windowDelta: number | null;
  count: number;
}

export type ScopeStatsMap = Record<ScopeChannelKey, ScopeChannelStats>;

export const EMPTY_CHANNEL_STATS: ScopeChannelStats = {
  last: null,
  min: null,
  max: null,
  avg: null,
  rms: null,
  peakToPeak: null,
  stddev: null,
  absolutePeak: null,
  coefficientOfVariation: null,
  crestFactor: null,
  windowDelta: null,
  count: 0,
};

export function formatStatisticValue(channel: ScopeChannelDef, key: ScopeStatisticKey, value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '--';
  if (key === 'coefficientOfVariation') return `${value.toFixed(2)}%`;
  if (key === 'crestFactor') return value.toFixed(3);
  return `${value.toFixed(channel.decimals)} ${channel.unit}`;
}

export function createEmptyStatsMap(): ScopeStatsMap {
  return SCOPE_CHANNELS.reduce((result, channel) => {
    result[channel.key] = { ...EMPTY_CHANNEL_STATS };
    return result;
  }, {} as ScopeStatsMap);
}

export function statsMapsEqual(a: ScopeStatsMap, b: ScopeStatsMap): boolean {
  return SCOPE_CHANNELS.every((channel) => {
    const left = a[channel.key];
    const right = b[channel.key];
    return left.count === right.count
      && Object.is(left.last, right.last)
      && Object.is(left.min, right.min)
      && Object.is(left.max, right.max)
      && Object.is(left.avg, right.avg)
      && Object.is(left.rms, right.rms)
      && Object.is(left.peakToPeak, right.peakToPeak)
      && Object.is(left.stddev, right.stddev)
      && Object.is(left.absolutePeak, right.absolutePeak)
      && Object.is(left.coefficientOfVariation, right.coefficientOfVariation)
      && Object.is(left.crestFactor, right.crestFactor)
      && Object.is(left.windowDelta, right.windowDelta);
  });
}
