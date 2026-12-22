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
      frame = window.requestAnimationFrame(draw);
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

      const validSamples = samples.filter((sample) => sample.sampledAt != null && Number.isFinite(sample.sampledAt));
      const latestAt = validSamples.length ? validSamples[validSamples.length - 1].sampledAt! : null;
      const windowLength = windowSeconds ?? 60;
      const endAt = latestAt ?? 1;
      const startAt = latestAt != null ? latestAt - windowLength * 1000 : 0;
      const timeSpan = Math.max(1, endAt - startAt);
      const visible = latestAt != null
        ? validSamples.filter((sample) => sample.sampledAt! >= startAt && sample.sampledAt! <= endAt)
        : [];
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
          for (const sample of visible) {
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
          if (visible.length > columns * 2) {
            const minValues = new Float64Array(columns).fill(Number.POSITIVE_INFINITY);
            const maxValues = new Float64Array(columns).fill(Number.NEGATIVE_INFINITY);
            const minIndices = new Int32Array(columns).fill(-1);
            const maxIndices = new Int32Array(columns).fill(-1);
            const counts = new Int32Array(columns);
            visible.forEach((sample, index) => {
              const value = sample[trace.key];
              const sampledAt = sample.sampledAt;
              if (value == null || !Number.isFinite(value) || sampledAt == null) return;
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
            });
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
            for (const sample of visible) {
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

    draw();
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      if (resizeFrame !== 0) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = 0;
        draw();
      });
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      if (resizeFrame !== 0) window.cancelAnimationFrame(resizeFrame);
    };
  }, [samples, activeChannels, windowSeconds]);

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
