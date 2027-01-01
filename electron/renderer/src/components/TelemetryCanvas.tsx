import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import type { Telemetry } from '@shared/pss';
import type { TelemetrySeries } from '../telemetryHistory';

interface InstrumentGaugeProps {
  telemetry: Telemetry | null;
  voltageDraft: string;
  currentDraft: string;
  disabled: boolean;
  onDraftChange: (index: number, value: string) => void;
  onDragChange: (draft: { index: number; value: string } | null) => void;
  onCommit: (index: number, value: number) => void;
  voltageStep?: number;
}

interface GaugeSpring { response: number; damping: number; }
interface GaugePoint { index: number; value: number; visualValue: number; angle: number; radius: number; x: number; y: number; stemX: number; stemY: number; unit: string; }
interface GaugeDrag { pointerId: number; index: number; angle: number; rawValue: number; initial: number; displayed: number; element: SVGGElement; }

const gaugeScale = [30, 10, 180];
const gaugeColors = ['#a394ff', '#f79ab0', '#72d9ad'];
const gaugeSpring: GaugeSpring = { response: 18, damping: 0.62 };

function springStep(value: number, velocity: number, target: number, elapsed: number) {
  const acceleration = gaugeSpring.response * gaugeSpring.response * (target - value)
    - 2 * gaugeSpring.damping * gaugeSpring.response * velocity;
  const nextVelocity = velocity + acceleration * elapsed;
  return { value: value + nextVelocity * elapsed, velocity: nextVelocity };
}

function readoutPosition({ x, y }: { x: number; y: number }, size: { width: number; height: number }) {
  const width = 104, height = 48, gap = 15;
  const left = x < size.width / 2 ? x - width - gap : x + gap;
  const top = y < size.height / 2 ? y - height - gap : y + gap;
  if (left >= 0 && left + width <= size.width) {
    return { width, height, left, top: clamp(y - height / 2, 0, size.height - height) };
  }
  if (top >= 0 && top + height <= size.height) {
    return { width, height, left: clamp(x - width / 2, 0, size.width - width), top };
  }
  return { width, height, left: x < size.width / 2 ? x + gap : x - width - gap,
    top: y < size.height / 2 ? 0 : size.height - height };
}

export function InstrumentGauge({ telemetry, voltageDraft, currentDraft, disabled, onDraftChange, onDragChange, onCommit, voltageStep = 0.001 }: InstrumentGaugeProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 218, height: 182 });
  const [activeGrip, setActiveGrip] = useState<{ index: number; snapped: boolean } | null>(null);
  const dragRef = useRef<GaugeDrag | null>(null);
  const drafts = [voltageDraft, currentDraft];
  const scale = Math.max(0.7, Math.min(size.width, size.height) / 182);
  const draftValue = (index: number): number => clamp(Number(drafts[index]) || 0, 0, gaugeScale[index]);
  const draftTargets = [draftValue(0), draftValue(1)];
  const endDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setActiveGrip(null);
    onDragChange(null);
    if (drag.element.hasPointerCapture(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
  };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new ResizeObserver(() => setSize({ width: stage.clientWidth, height: stage.clientHeight }));
    setSize({ width: stage.clientWidth, height: stage.clientHeight });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (disabled) endDrag();
  }, [disabled]);

  useEffect(() => {
    window.addEventListener('blur', endDrag);
    return () => {
      window.removeEventListener('blur', endDrag);
      endDrag();
    };
  }, []);

  const showDraft = (snapped: boolean) => {
    const drag = dragRef.current;
    if (!drag || disabled) return;
    if (activeGrip?.snapped !== snapped) setActiveGrip({ index: drag.index, snapped });
    const step = drag.index === 0 ? voltageStep : 0.001;
    const quantum = snapped ? 1 : step;
    const stepped = Math.round(drag.rawValue / quantum) * quantum;
    const decimals = drag.index === 0 && step === 0.01 ? 2 : 3;
    const value = (snapped ? Math.round(drag.rawValue) : stepped).toFixed(decimals);
    drag.displayed = Number(value);
    onDragChange({ index: drag.index, value });
  };
  const handleDragKey = (event: KeyboardEvent<SVGGElement>) => {
    if (!dragRef.current || event.repeat) return;
    if (event.key === 'Escape') endDrag();
    else if (event.key === 'Shift') showDraft(event.shiftKey);
  };
  const pointerAngle = (event: PointerEvent<SVGGElement>) => {
    const bounds = stageRef.current!.getBoundingClientRect();
    const x = event.clientX - bounds.left - bounds.width / 2;
    const y = event.clientY - bounds.top - bounds.height / 2;
    return Math.hypot(x, y) < 12 ? null : Math.atan2(y, x);
  };
  const startDrag = (event: PointerEvent<SVGGElement>, index: number) => {
    if (disabled || dragRef.current || !event.isPrimary || event.button !== 0) return;
    const angle = pointerAngle(event);
    if (angle == null) return;
    event.preventDefault();
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const initial = draftValue(index);
    dragRef.current = { pointerId: event.pointerId, index, angle, rawValue: initial, initial, displayed: initial, element: event.currentTarget };
    showDraft(event.shiftKey);
  };
  const moveDrag = (event: PointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (disabled || !drag || drag.pointerId !== event.pointerId) return;
    const angle = pointerAngle(event);
    if (angle == null) return;
    const delta = Math.atan2(Math.sin(angle - drag.angle), Math.cos(angle - drag.angle));
    drag.angle = angle;
    drag.rawValue = clamp(drag.rawValue + delta / (Math.PI * 2) * gaugeScale[drag.index], 0, gaugeScale[drag.index]);
    showDraft(event.shiftKey);
  };
  const finishPointer = (event: PointerEvent<SVGGElement>, released = false) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const commit = released && !disabled && drag.element.hasPointerCapture(drag.pointerId)
      && drag.displayed !== drag.initial;
    endDrag();
    if (commit) onCommit(drag.index, drag.displayed);
  };
  const adjustDraft = (event: KeyboardEvent<SVGGElement>, index: number) => {
    if (disabled || dragRef.current) return;
    const step = index === 0 ? 0.01 : 0.001;
    const value = draftValue(index);
    const next = {
      ArrowUp: value + step, ArrowRight: value + step,
      ArrowDown: value - step, ArrowLeft: value - step,
      PageUp: value + step * 10, PageDown: value - step * 10,
      Home: 0, End: gaugeScale[index],
    }[event.key];
    if (next == null) return;
    event.preventDefault();
    const kStep = index === 0 ? voltageStep : 0.001;
    onDraftChange(index, (Math.round(clamp(next, 0, gaugeScale[index]) / kStep) * kStep).toFixed(index === 0 && voltageStep === 0.01 ? 2 : 3));
  };

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ringValuesRef = useRef<number[]>([0, 0, 0]);
  const ringVelocitiesRef = useRef<number[]>([0, 0, 0]);
  const ringTargetsRef = useRef<Array<number | null | undefined>>([null, null, null]);
  const wakeRingsRef = useRef<() => void>(() => {});
  ringTargetsRef.current = [telemetry?.voltageV, telemetry?.currentA, telemetry?.powerW];

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const context = canvas?.getContext('2d');
    if (!canvas || !host || !context) return;
    const reducedMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const values = ringValuesRef.current;
    const velocities = ringVelocitiesRef.current;
    let frame = 0;
    let settleTimer = 0;
    let disposed = false;
    let previousTime = 0;

    const snap = () => {
      ringTargetsRef.current.forEach((rawValue, index) => {
        values[index] = rawValue == null ? 0 : clamp(rawValue / gaugeScale[index], 0, 1);
        velocities[index] = 0;
      });
    };
    const draw = (now: number) => {
      frame = 0;
      if (disposed) return;
      const width = host.clientWidth;
      const height = host.clientHeight;
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      if (width < 1 || height < 1) return;
      const elapsed = previousTime ? Math.min(0.032, Math.max(0.001, (now - previousTime) / 1000)) : 1 / 60;
      previousTime = now;
      const backingWidth = Math.round(width * pixelRatio);
      const backingHeight = Math.round(height * pixelRatio);
      if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
        canvas.width = backingWidth;
        canvas.height = backingHeight;
      }
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, width, height);
      const cx = width / 2;
      const cy = height / 2;
      const unit = Math.max(0.7, Math.min(width, height) / 182);
      const maxRadius = Math.min(width, height) * 0.395;
      const ringGap = 17 * unit;
      const ringWidth = 7 * unit;
      const radii = [maxRadius, maxRadius - ringGap, maxRadius - ringGap * 2];
      let animating = false;

      ringTargetsRef.current.forEach((rawValue, index) => {
        const target = rawValue == null ? 0 : clamp(rawValue / gaugeScale[index], 0, 1);
        if (reducedMotion) {
          values[index] = target;
          velocities[index] = 0;
        } else {
          const next = springStep(values[index], velocities[index], target, elapsed);
          values[index] = next.value;
          velocities[index] = next.velocity;
          if (Math.abs(target - values[index]) > 0.00025 || Math.abs(velocities[index]) > 0.001) animating = true;
          else {
            values[index] = target;
            velocities[index] = 0;
          }
        }
        const radius = radii[index];
        context.beginPath();
        context.arc(cx, cy, radius, -Math.PI / 2, Math.PI * 1.5);
        context.strokeStyle = 'rgba(218, 213, 237, 0.09)';
        context.lineWidth = ringWidth;
        context.lineCap = 'round';
        context.stroke();
        if (values[index] <= 0.002) return;
        const gradient = context.createLinearGradient(cx - radius, cy + radius, cx + radius, cy - radius);
        gradient.addColorStop(0, gaugeColors[index]);
        gradient.addColorStop(1, index === 0 ? '#e9a0d1' : gaugeColors[index]);
        context.beginPath();
        context.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, Math.max(0, values[index])));
        context.strokeStyle = gradient;
        context.lineWidth = ringWidth;
        context.lineCap = 'round';
        context.stroke();
      });
      if (animating) frame = window.requestAnimationFrame(draw);
      else previousTime = 0;
    };
    const wake = () => {
      if (disposed) return;
      if (reducedMotion || typeof window.requestAnimationFrame !== 'function') {
        snap();
        draw(typeof performance === 'undefined' ? 0 : performance.now());
        return;
      }
      if (frame) return;
      if (host.closest('.sidebar-animating')) {
        window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(wake, 50);
        return;
      }
      frame = window.requestAnimationFrame(draw);
    };
    wakeRingsRef.current = wake;
    wake();
    const observer = new ResizeObserver(wake);
    observer.observe(host);
    return () => {
      disposed = true;
      wakeRingsRef.current = () => {};
      window.clearTimeout(settleTimer);
      observer.disconnect();
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame);
    };
  }, []);

  const ringVoltage = telemetry?.voltageV;
  const ringCurrent = telemetry?.currentA;
  const ringPower = telemetry?.powerW;
  useEffect(() => {
    wakeRingsRef.current();
  }, [ringVoltage, ringCurrent, ringPower]);

  const gripValuesRef = useRef<number[]>([draftTargets[0], draftTargets[1]]);
  const gripVelocitiesRef = useRef<number[]>([0, 0]);
  const gripTargetsRef = useRef<number[]>([draftTargets[0], draftTargets[1]]);
  const wakeGripsRef = useRef<() => void>(() => {});
  const [gripValues, setGripValues] = useState<number[]>([draftTargets[0], draftTargets[1]]);
  gripTargetsRef.current = [draftTargets[0], draftTargets[1]];

  useEffect(() => {
    const reducedMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let frame = 0;
    let disposed = false;
    let previousTime = 0;
    const values = gripValuesRef.current;
    const velocities = gripVelocitiesRef.current;

    const snap = () => {
      const targets = gripTargetsRef.current;
      const same = targets.every((target, index) => values[index] === target && velocities[index] === 0);
      values[0] = targets[0];
      values[1] = targets[1];
      velocities[0] = 0;
      velocities[1] = 0;
      if (!same) setGripValues([...values]);
    };
    const draw = (now: number) => {
      frame = 0;
      if (disposed) return;
      const elapsed = previousTime ? Math.min(0.032, Math.max(0.001, (now - previousTime) / 1000)) : 1 / 60;
      previousTime = now;
      const targets = gripTargetsRef.current;
      let moving = false;
      for (let index = 0; index < 2; index += 1) {
        const limit = gaugeScale[index];
        const next = springStep(values[index] / limit, velocities[index], targets[index] / limit, elapsed);
        values[index] = next.value * limit;
        velocities[index] = next.velocity;
        if (Math.abs(targets[index] - values[index]) > limit * 0.00012 || Math.abs(velocities[index]) > 0.001) moving = true;
        else {
          values[index] = targets[index];
          velocities[index] = 0;
        }
      }
      setGripValues([...values]);
      if (moving) frame = window.requestAnimationFrame(draw);
      else previousTime = 0;
    };
    const wake = () => {
      if (disposed) return;
      if (reducedMotion || typeof window.requestAnimationFrame !== 'function') {
        snap();
        return;
      }
      if (frame) return;
      frame = window.requestAnimationFrame(draw);
    };
    wakeGripsRef.current = wake;
    wake();
    return () => {
      disposed = true;
      wakeGripsRef.current = () => {};
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    wakeGripsRef.current();
  }, [draftTargets[0], draftTargets[1], disabled]);

  const ringUnit = Math.max(0.7, Math.min(size.width, size.height) / 182);
  const grips: GaugePoint[] = draftTargets.map((value, index) => {
    const visualValue = clamp(gripValues[index], 0, gaugeScale[index]);
    const angle = -Math.PI / 2 + visualValue / gaugeScale[index] * Math.PI * 2;
    const radius = Math.min(size.width, size.height) * 0.395 - index * 17 * ringUnit;
    const x = size.width / 2 + Math.cos(angle) * radius;
    const y = size.height / 2 + Math.sin(angle) * radius;
    const stemInner = Math.max(0, radius - 11 * scale);
    const stemX = size.width / 2 + Math.cos(angle) * stemInner;
    const stemY = size.height / 2 + Math.sin(angle) * stemInner;
    return { index, value, visualValue, angle, radius, x, y, stemX, stemY, unit: index === 0 ? 'V' : 'A' };
  });
  const grip = activeGrip && !disabled ? grips[activeGrip.index] : null;

  return (
    <div ref={stageRef} className="gauge-stage" style={{ '--gauge-scale': scale } as CSSProperties}>
      <canvas ref={canvasRef} className="instrument-gauge" aria-hidden="true" />
      <svg className="gauge-controls" width={size.width} height={size.height} role="group" aria-label="设定值草稿控制">
        {grips.map(({ index, value, x, y, stemX, stemY, unit }) => (
          <g key={index} className="gauge-slider" role="slider" tabIndex={disabled ? -1 : 0}
            aria-label={index === 0 ? '电压设定值草稿，单位伏特 V' : '电流上限草稿，单位安培 A'}
            aria-valuemin={0} aria-valuemax={gaugeScale[index]} aria-valuenow={value}
            aria-valuetext={`${value.toFixed(3)} ${unit}`} aria-disabled={disabled}
            style={{ color: gaugeColors[index] }}
            onPointerDown={(event) => startDrag(event, index)} onPointerMove={moveDrag}
            onPointerUp={(event) => finishPointer(event, true)} onPointerCancel={finishPointer} onLostPointerCapture={finishPointer}
            onKeyDown={(event) => { handleDragKey(event); adjustDraft(event, index); }} onKeyUp={handleDragKey}
            onBlur={endDrag}>
            {!activeGrip && <title>{`${index === 0 ? '电压' : '电流'}草稿 ${value.toFixed(3)} ${unit} · 按住 Shift 吸附整数`}</title>}
            <line className="gauge-stem" x1={stemX} y1={stemY} x2={x} y2={y} />
            <circle className="gauge-grip-focus" cx={x} cy={y} r={10 * scale} />
            <circle className="gauge-grip" cx={x} cy={y} r={5 * scale} />
            <circle className="gauge-grip-hit" cx={x} cy={y} r={10 * scale} />
          </g>
        ))}
      </svg>
      {grip && <div className="gauge-readout" aria-hidden="true" style={{ ...readoutPosition(grip, size), color: gaugeColors[grip.index] }}>
        <span>{grip.index === 0 ? '设定电压' : '电流上限'}{activeGrip?.snapped && ' · 已吸附'}</span>
        <strong>{grip.value.toFixed(3)} {grip.unit}</strong>
      </div>}
      <div className="gauge-center" data-adjusting={!!grip}>
        <span className="eyebrow">{grip ? (grip.index === 0 ? '设定电压' : '电流上限') : '输出电压'}</span>
        <strong style={grip ? { color: gaugeColors[grip.index] } : undefined}>
          {grip ? grip.value.toFixed(3) : telemetry?.voltageV == null ? '--' : telemetry.voltageV.toFixed(2)}
        </strong>
        <span className="gauge-unit">{grip?.unit ?? 'V'}</span>
      </div>
    </div>
  );
}

interface TrendCanvasProps {
  samples: TelemetrySeries;
  first: number;
  hasSamples: boolean;
  loading: boolean;
  activeChannels?: string[];
  windowSeconds?: number;
}

interface TrendTrace {
  key: 'voltageV' | 'currentA' | 'powerW' | 'temperatureC';
  label: string;
  unit: string;
  color: string;
  colorRgb: string;
  decimals: number;
  minSpan: number;
}

const trendTraces: TrendTrace[] = [
  { key: 'voltageV', label: '电压', unit: 'V', color: '#a394ff', colorRgb: '163, 148, 255', decimals: 3, minSpan: 0.5 },
  { key: 'currentA', label: '电流', unit: 'A', color: '#f79ab0', colorRgb: '247, 154, 176', decimals: 3, minSpan: 0.2 },
  { key: 'powerW', label: '功率', unit: 'W', color: '#e8b86e', colorRgb: '232, 184, 110', decimals: 3, minSpan: 5 },
  { key: 'temperatureC', label: '温度', unit: '°C', color: '#72d9ad', colorRgb: '114, 217, 173', decimals: 1, minSpan: 2 },
];

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function roundedRect(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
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

const formatTrendValue = (value: number | null, decimals: number) =>
  value == null || !Number.isFinite(value) ? '--' : value.toFixed(decimals);

export function TrendCanvas({ samples, first, hasSamples, loading, activeChannels, windowSeconds }: TrendCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const context = canvas?.getContext('2d');
    if (!canvas || !host || !context) return;

    const draw = () => {
      const width = host.clientWidth;
      const height = host.clientHeight;
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      if (width < 4 || height < 4) return;
      const backingWidth = Math.round(width * pixelRatio);
      const backingHeight = Math.round(height * pixelRatio);
      if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
        canvas.width = backingWidth;
        canvas.height = backingHeight;
      }
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, width, height);

      const plotX = 10;
      const plotY = 8;
      const plotWidth = Math.max(1, width - 20);
      const plotHeight = Math.max(1, height - 16);

      context.save();
      roundedRect(context, plotX, plotY, plotWidth, plotHeight, 10);
      const backdrop = context.createLinearGradient(plotX, plotY, plotX + plotWidth, plotY + plotHeight);
      backdrop.addColorStop(0, 'rgba(9, 9, 14, 0.5)');
      backdrop.addColorStop(1, 'rgba(18, 16, 27, 0.38)');
      context.fillStyle = backdrop;
      context.fill();
      context.restore();

      context.lineWidth = 1;
      context.strokeStyle = 'rgba(217, 213, 235, 0.055)';
      for (let column = 0; column <= 6; column += 1) {
        const x = plotX + (plotWidth * column) / 6;
        context.beginPath();
        context.moveTo(x, plotY);
        context.lineTo(x, plotY + plotHeight);
        context.stroke();
      }
      for (let row = 0; row <= 4; row += 1) {
        const y = plotY + (plotHeight * row) / 4;
        context.beginPath();
        context.moveTo(plotX, y);
        context.lineTo(plotX + plotWidth, y);
        context.stroke();
      }

      const latestAt = samples.at(-1)?.sampledAt ?? null;
      const windowLength = windowSeconds ?? 60;
      const endAt = latestAt ?? 1;
      const startAt = latestAt != null ? latestAt - windowLength * 1000 : 0;
      const timeSpan = Math.max(1, endAt - startAt);
      const activeTraces = trendTraces.filter((trace) => !activeChannels || activeChannels.includes(trace.key));

      if (activeTraces.length > 0) {
        const laneCount = activeTraces.length;
        const laneHeight = plotHeight / laneCount;
        const columns = Math.max(8, Math.min(1024, Math.floor(plotWidth)));
        activeTraces.forEach((trace, laneIndex) => {
          const laneTop = plotY + laneHeight * laneIndex;
          const laneBottom = laneTop + laneHeight;
          if (laneIndex > 0) {
            context.strokeStyle = 'rgba(221, 215, 240, 0.075)';
            context.lineWidth = 1;
            context.beginPath();
            context.moveTo(plotX, laneTop);
            context.lineTo(plotX + plotWidth, laneTop);
            context.stroke();
          }

          let minimum = Number.POSITIVE_INFINITY;
          let maximum = Number.NEGATIVE_INFINITY;
          let count = 0;
          let lastValue: number | null = null;
          let lastTime: number | null = null;
          for (let i = first; i < samples.length; i++) {
            const sample = samples.at(i)!;
            const value = sample[trace.key];
            const sampledAt = sample.sampledAt;
            if (value == null || !Number.isFinite(value) || sampledAt == null) continue;
            count += 1;
            if (value < minimum) minimum = value;
            if (value > maximum) maximum = value;
            lastValue = value;
            lastTime = sampledAt;
          }

          const drawLabel = (text: string) => {
            context.font = '12px "Segoe UI Variable", "Segoe UI", sans-serif';
            const textWidth = context.measureText(text).width;
            const pillX = plotX + 7;
            const pillY = laneTop + 5;
            roundedRect(context, pillX, pillY, textWidth + 28, 19, 6);
            context.fillStyle = 'rgba(9, 9, 14, 0.68)';
            context.fill();
            context.beginPath();
            context.arc(pillX + 11, pillY + 9.5, 3.5, 0, Math.PI * 2);
            context.fillStyle = trace.color;
            context.fill();
            context.fillStyle = count > 0 ? '#d3cedf' : '#777382';
            context.textAlign = 'left';
            context.textBaseline = 'middle';
            context.fillText(text, pillX + 19, pillY + 10);
          };

          if (count === 0) {
            drawLabel(`${trace.label} -- ${trace.unit}`);
            return;
          }

          const rawSpan = maximum - minimum;
          let low: number;
          let high: number;
          if (rawSpan < trace.minSpan) {
            const center = (minimum + maximum) / 2;
            low = center - trace.minSpan / 2;
            high = center + trace.minSpan / 2;
          } else {
            const pad = rawSpan * 0.08;
            low = minimum - pad;
            high = maximum + pad;
          }
          const laneSpan = Math.max(1e-9, high - low);
          const innerTop = laneTop + 2;
          const innerBottom = laneBottom - 2;
          const innerHeight = Math.max(1, innerBottom - innerTop);
          const yOf = (value: number) => innerBottom - clamp((value - low) / laneSpan, 0, 1) * innerHeight;
          const xOf = (sampledAt: number) => plotX + clamp((sampledAt - startAt) / timeSpan, 0, 1) * plotWidth;

          context.beginPath();
          let started = false;
          if (samples.length - first > columns * 2) {
            const minValues = new Float64Array(columns).fill(Number.POSITIVE_INFINITY);
            const maxValues = new Float64Array(columns).fill(Number.NEGATIVE_INFINITY);
            const minIndices = new Int32Array(columns).fill(-1);
            const maxIndices = new Int32Array(columns).fill(-1);
            const counts = new Int32Array(columns);
            for (let index = first; index < samples.length; index++) {
              const sample = samples.at(index)!;
              const value = sample[trace.key];
              const sampledAt = sample.sampledAt;
              if (value == null || !Number.isFinite(value) || sampledAt == null) continue;
              const column = clamp(Math.floor(((sampledAt - startAt) / timeSpan) * (columns - 1)), 0, columns - 1);
              if (counts[column] === 0) {
                minValues[column] = value;
                maxValues[column] = value;
                minIndices[column] = index;
                maxIndices[column] = index;
              } else {
                if (value < minValues[column]) { minValues[column] = value; minIndices[column] = index; }
                if (value > maxValues[column]) { maxValues[column] = value; maxIndices[column] = index; }
              }
              counts[column] += 1;
            }
            for (let column = 0; column < columns; column += 1) {
              if (counts[column] === 0) continue;
              const x = plotX + (plotWidth * column) / Math.max(1, columns - 1);
              const yMin = yOf(minValues[column]);
              const yMax = yOf(maxValues[column]);
              const firstY = minIndices[column] <= maxIndices[column] ? yMin : yMax;
              const lastY = minIndices[column] <= maxIndices[column] ? yMax : yMin;
              if (!started) {
                context.moveTo(x, firstY);
                started = true;
              } else {
                context.lineTo(x, firstY);
              }
              if (minIndices[column] !== maxIndices[column] && Math.abs(lastY - firstY) > 0.05) context.lineTo(x, lastY);
            }
          } else {
            for (let i = first; i < samples.length; i++) {
              const sample = samples.at(i)!;
              const value = sample[trace.key];
              const sampledAt = sample.sampledAt;
              if (value == null || !Number.isFinite(value) || sampledAt == null) continue;
              const x = xOf(sampledAt);
              const y = yOf(value);
              if (!started) {
                context.moveTo(x, y);
                started = true;
              } else {
                context.lineTo(x, y);
              }
            }
          }
          if (started) {
            context.lineJoin = 'round';
            context.lineCap = 'round';
            context.strokeStyle = `rgba(${trace.colorRgb}, 0.14)`;
            context.lineWidth = 4.4;
            context.stroke();
            context.strokeStyle = trace.color;
            context.lineWidth = 1.7;
            context.stroke();
          }

          if (lastValue != null && lastTime != null) {
            const headX = xOf(lastTime);
            const headY = yOf(lastValue);
            context.beginPath();
            context.arc(headX, headY, 6, 0, Math.PI * 2);
            context.fillStyle = `rgba(${trace.colorRgb}, 0.22)`;
            context.fill();
            context.beginPath();
            context.arc(headX, headY, 2.8, 0, Math.PI * 2);
            context.fillStyle = trace.color;
            context.fill();
            context.beginPath();
            context.arc(headX, headY, 1.2, 0, Math.PI * 2);
            context.fillStyle = '#ffffff';
            context.fill();
          }

          drawLabel(`${trace.label} ${formatTrendValue(lastValue, trace.decimals)} ${trace.unit}`);
        });
      }

      roundedRect(context, plotX, plotY, plotWidth, plotHeight, 10);
      context.strokeStyle = 'rgba(221, 215, 240, 0.10)';
      context.lineWidth = 1;
      context.stroke();
    };

    let resizeFrame = 0;
    let settleTimer = 0;
    const scheduleDraw = () => {
      window.clearTimeout(settleTimer);
      if (host.closest('.sidebar-animating')) {
        settleTimer = window.setTimeout(scheduleDraw, 50);
        return;
      }
      draw();
    };
    scheduleDraw();
    const observer = new ResizeObserver(() => {
      if (resizeFrame !== 0) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = 0;
        scheduleDraw();
      });
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      window.clearTimeout(settleTimer);
      if (resizeFrame !== 0) window.cancelAnimationFrame(resizeFrame);
    };
  }, [samples, first, activeChannels, windowSeconds]);

  return (
    <div className="trend-stage">
      <canvas ref={canvasRef} className="trend-canvas" aria-hidden="true" />
      {!hasSamples && (
        <div className={`chart-empty ${loading ? 'is-loading' : ''}`} role="status">
          {loading ? <span className="skeleton-line" /> : <span>等待宿主采样数据</span>}
        </div>
      )}
    </div>
  );
}
