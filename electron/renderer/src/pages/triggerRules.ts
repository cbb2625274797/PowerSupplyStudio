import type { TriggerComparison, TriggerCondition, TriggerConfig, TriggerSignal } from '@shared/pss';

export const signals = {
  Voltage:         { label: '电压', unit: 'V', min: 0, max: 30, step: 0.001 },
  Current:         { label: '电流', unit: 'A', min: 0, max: 10, step: 0.001 },
  Power:           { label: '功率', unit: 'W', min: 0, max: 300, step: 0.1 },
  CurrentSlewRate: { label: '电流变化率', unit: 'A/s', min: -10000, max: 10000, step: 0.1 },
  Temperature:     { label: '温度', unit: '°C', min: 0, max: 200, step: 0.1 },
  Protection:      { label: '保护状态', unit: '代码', min: 0, max: 6, step: 1 },
  OperatingMode:   { label: '工作模式', unit: '模式', min: 0, max: 3, step: 1 },
  Output:          { label: '输出状态', unit: '开关', min: 0, max: 1, step: 1 },
  ConnectionLoss:  { label: '连接丢失', unit: '事件', min: 0, max: 1, step: 1 },
  SampleGap:       { label: '采样间断', unit: 'ms', min: 0, max: 60000, step: 1 },
} satisfies Record<TriggerSignal, { label: string; unit: string; min: number; max: number; step: number }>;

const comparisons: Record<TriggerComparison, string> = {
  GreaterThan: '大于', GreaterThanOrEqual: '大于或等于', LessThan: '小于', LessThanOrEqual: '小于或等于',
  Equal: '等于', NotEqual: '不等于', InsideRange: '范围内', OutsideRange: '范围外',
  RisingEdge: '上升沿', FallingEdge: '下降沿', Changed: '发生变化',
};

export const signalOptions = Object.entries(signals).map(([value, { label }]) => ({ value, label }));
export const isRange = (comparison: TriggerComparison) => comparison === 'InsideRange' || comparison === 'OutsideRange';
export const allowsDuration = ({ signal, comparison }: TriggerCondition) => signal !== 'ConnectionLoss'
  && comparison !== 'RisingEdge' && comparison !== 'FallingEdge' && comparison !== 'Changed';

export function comparisonOptions(signal: TriggerSignal) {
  const event = signal === 'ConnectionLoss' || signal === 'SampleGap';
  return (Object.keys(comparisons) as TriggerComparison[])
    .filter(key => !event || (!isRange(key) && key !== 'Equal' && key !== 'NotEqual'))
    .map(value => ({ value, label: comparisons[value] }));
}

// An empty numeric input stays invalid until filled in; never submit it as zero.
export function clamp(value: number, min: number, max: number) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : NaN;
}

export function editCondition(current: TriggerCondition, patch: Partial<TriggerCondition>): TriggerCondition {
  const next = { ...current, ...patch };
  const { min, max, step } = signals[next.signal];
  if (!comparisonOptions(next.signal).some(option => option.value === next.comparison)) next.comparison = 'GreaterThan';
  next.threshold = clamp(next.threshold, min, max);
  next.upperThreshold = clamp(next.upperThreshold, min, max);
  next.durationMilliseconds = allowsDuration(next) ? Math.trunc(clamp(next.durationMilliseconds, 0, 600000)) : 0;
  if (!isRange(next.comparison)) {
    if (!Number.isFinite(next.upperThreshold)) next.upperThreshold = 0;
  } else if ((patch.signal || patch.comparison) && next.upperThreshold <= next.threshold) {
    // Seed a usable interval on mode changes, but don't move the other endpoint while typing.
    if (next.threshold === max) next.threshold = Number((max - step).toFixed(3));
    next.upperThreshold = max;
  }
  return next;
}

export function ruleError(config: TriggerConfig): string | null {
  const between = (value: number, min: number, max: number) => Number.isFinite(value) && value >= min && value <= max;
  if (!between(config.preTriggerSeconds, 0, 300) || !between(config.postTriggerSeconds, 0, 120)) return '请填写触发前后窗口。';
  if (!between(config.conditions.length, 1, 8) || !config.conditions.some(c => c.enabled)) return '请保留 1–8 项条件，至少启用一项。';
  for (const [index, c] of config.conditions.entries()) {
    const prefix = `条件 ${index + 1}：`;
    const { min, max } = signals[c.signal];
    if (!comparisonOptions(c.signal).some(item => item.value === c.comparison)) return prefix + '不支持此比较方式。';
    if (!between(c.threshold, min, max) || !between(c.upperThreshold, min, max)) return prefix + `阈值应在 ${min} 至 ${max} 之间。`;
    if (isRange(c.comparison) && c.upperThreshold <= c.threshold) return prefix + '范围上限必须大于阈值。';
    if (!Number.isInteger(c.durationMilliseconds) || !between(c.durationMilliseconds, 0, allowsDuration(c) ? 600000 : 0)) {
      return prefix + '请检查持续时间。';
    }
  }
  return null;
}

export function sameRules(a: TriggerConfig, b: TriggerConfig) {
  return a.matchMode === b.matchMode && a.singleShot === b.singleShot && a.autoSave === b.autoSave
    && a.preTriggerSeconds === b.preTriggerSeconds && a.postTriggerSeconds === b.postTriggerSeconds
    && a.conditions.length === b.conditions.length && a.conditions.every((c, i) => {
      const other = b.conditions[i];
      return c.signal === other.signal && c.comparison === other.comparison && c.enabled === other.enabled
        && c.threshold === other.threshold && c.upperThreshold === other.upperThreshold && c.durationMilliseconds === other.durationMilliseconds;
    });
}
