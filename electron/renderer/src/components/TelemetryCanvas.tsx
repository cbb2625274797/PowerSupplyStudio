import { useEffect, useRef } from 'react';
import type { Telemetry, TelemetrySample } from '@shared/pss';

interface InstrumentGaugeProps {
  telemetry: Telemetry | null;
}

const gaugeScale = [36, 5, 180];
const gaugeColors = ['#a394ff', '#f79ab0', '#72d9ad'];

export function InstrumentGauge({ telemetry }: InstrumentGaugeProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const valuesRef = useRef([0, 0, 0]);
  const targets = [telemetry?.voltageV, telemetry?.currentA, telemetry?.powerW];

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const context = canvas?.getContext('2d');
    if (!canvas || !host || !context) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const values = valuesRef.current;
    let frame = 0;
    let disposed = false;

    const draw = () => {
      if (disposed) return;
      const width = host.clientWidth;
      const height = host.clientHeight;
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      if (width < 1 || height < 1) return;
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, width, height);

      const cx = width / 2;
      const cy = height / 2;
      const maxRadius = Math.min(width, height) * 0.395;
      const radii = [maxRadius, maxRadius - 17, maxRadius - 34];
      let animating = false;

      targets.forEach((rawValue, index) => {
        const target = rawValue == null ? 0 : Math.max(0, Math.min(1, rawValue / gaugeScale[index]));
        if (reducedMotion) {
          values[index] = target;
        } else {
          values[index] += (target - values[index]) * 0.16;
          if (Math.abs(target - values[index]) > 0.001) animating = true;
        }

        const radius = radii[index];
        context.beginPath();
        context.arc(cx, cy, radius, -Math.PI / 2, Math.PI * 1.5);
        context.strokeStyle = 'rgba(218, 213, 237, 0.09)';
        context.lineWidth = 7;
        context.lineCap = 'round';
        context.stroke();

        if (rawValue == null || values[index] <= 0.002) return;
        const gradient = context.createLinearGradient(cx - radius, cy + radius, cx + radius, cy - radius);
        gradient.addColorStop(0, gaugeColors[index]);
        gradient.addColorStop(1, index === 0 ? '#e9a0d1' : gaugeColors[index]);
        context.beginPath();
        context.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * values[index]);
        context.strokeStyle = gradient;
        context.lineWidth = 7;
        context.lineCap = 'round';
        context.stroke();
      });

      if (animating) frame = window.requestAnimationFrame(draw);
    };

    draw();
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      draw();
    });
    observer.observe(host);
    return () => {
      disposed = true;
      observer.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [telemetry?.voltageV, telemetry?.currentA, telemetry?.powerW]);

  return (
    <div className="gauge-stage">
      <canvas ref={canvasRef} className="instrument-gauge" aria-hidden="true" />
      <div className="gauge-center">
        <span className="eyebrow">输出电压</span>
        <strong>{telemetry?.voltageV == null ? '--' : telemetry.voltageV.toFixed(2)}</strong>
        <span className="gauge-unit">V</span>
      </div>
    </div>
  );
}

interface TrendCanvasProps {
  samples: TelemetrySample[];
  loading: boolean;
  activeChannels?: string[];
  windowSeconds?: number;
}

const traces = [
  { key: 'voltageV', label: '电压', color: '#a394ff' },
  { key: 'currentA', label: '电流', color: '#f79ab0' },
  { key: 'powerW', label: '功率', color: '#e8b86e' },
  { key: 'temperatureC', label: '温度', color: '#72d9ad' },
] as const;

export function TrendCanvas({ samples, loading, activeChannels, windowSeconds }: TrendCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hasSamples = samples.length > 1;

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const context = canvas?.getContext('2d');
    if (!canvas || !host || !context) return;

    const draw = () => {
      const width = host.clientWidth;
      const height = host.clientHeight;
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      if (width < 1 || height < 1) return;
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, width, height);

      const left = 12;
      const top = 12;
      const plotWidth = width - 24;
      const plotHeight = height - 24;
      context.lineWidth = 1;
      context.strokeStyle = 'rgba(217, 213, 235, 0.075)';
      for (let row = 0; row < 5; row += 1) {
        const y = top + (plotHeight * row) / 4;
        context.beginPath();
        context.moveTo(left, y);
        context.lineTo(left + plotWidth, y);
        context.stroke();
      }
      for (let column = 0; column < 7; column += 1) {
        const x = left + (plotWidth * column) / 6;
        context.beginPath();
        context.moveTo(x, top);
        context.lineTo(x, top + plotHeight);
        context.stroke();
      }

      if (!hasSamples) return;
      const startAt = windowSeconds && samples.length
        ? (samples[samples.length - 1].sampledAt ?? Date.now()) - windowSeconds * 1000
        : samples[0].sampledAt ?? 0;
      const endAt = windowSeconds ? startAt + windowSeconds * 1000 : samples[samples.length - 1].sampledAt ?? startAt;
      const timeSpan = Math.max(endAt - startAt, 1);
      traces.forEach((trace) => {
        if (activeChannels && !activeChannels.includes(trace.key)) return;
        const values = samples
          .map((sample) => sample[trace.key])
          .filter((value): value is number => value !== null && Number.isFinite(value));
        if (values.length < 2) return;
        const low = Math.min(...values);
        const high = Math.max(...values);
        const span = high - low || Math.max(Math.abs(high) * 0.05, 1);
        const points = samples.flatMap((sample) => {
          const value = sample[trace.key];
          const sampledAt = sample.sampledAt;
          if (value == null || !Number.isFinite(value) || sampledAt == null) return [];
          const x = left + (plotWidth * Math.max(0, Math.min(1, (sampledAt - startAt) / timeSpan)));
          const y = top + plotHeight - ((value - low) / span) * plotHeight;
          return [{ x, y }];
        });
        if (points.length < 2) return;

        context.beginPath();
        points.forEach((point, index) => {
          if (index === 0) context.moveTo(point.x, point.y);
          else context.lineTo(point.x, point.y);
        });
        context.strokeStyle = trace.color;
        context.globalAlpha = 0.85;
        context.lineWidth = 1.8;
        context.lineJoin = 'round';
        context.lineCap = 'round';
        context.stroke();
        context.globalAlpha = 1;

        const latest = points[points.length - 1];
        context.beginPath();
        context.arc(latest.x, latest.y, 3, 0, Math.PI * 2);
        context.fillStyle = trace.color;
        context.fill();
      });
    };

    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(host);
    return () => observer.disconnect();
  }, [samples, hasSamples, activeChannels, windowSeconds]);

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
