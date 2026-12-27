import type { Telemetry, TelemetrySample } from '@shared/pss';
import type { HostSnapshot } from './pageTypes';

const readings = ['sequence', 'sampledAt', 'voltageV', 'currentA', 'powerW', 'temperatureC', 'outputOn', 'mode'] as const;

// Wave batches can predate a statistics clear. The meter poll owns the counters
// within one DP200 acquisition; wave points still drive the fast V/I display.
export function latestFromWave(current: HostSnapshot, point: TelemetrySample | undefined, epoch: string): Telemetry | null {
  // Queued waves are chart history, not a replacement for an unavailable meter.
  const state = current.state;
  if (state?.rustTools === true && state.sourceKind === 'hardware' && !state.isReplaying
    && state.hasTelemetry === false) return null;
  if (current.sampleEpoch !== epoch || current.state?.sourceKind !== 'hardware'
    || current.state.controlSurface !== 'dp200-dedicated-edit') return point ?? null;
  const meter = current.latest;
  if (!point) return meter;
  if (meter?.workSeconds == null) return point;
  // Compact points expose readings through prototype getters, not own keys.
  const merged = { workSeconds: meter.workSeconds, capacityAh: meter.capacityAh, energyWh: meter.energyWh };
  for (const key of readings) if (key in point) Reflect.set(merged, key, point[key]);
  return merged as Telemetry;
}
