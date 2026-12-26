import type { Telemetry, TelemetrySample } from '@shared/pss';
import type { HostSnapshot } from './pageTypes';

// Wave batches can predate a statistics clear. The meter poll owns the counters
// within one DP200 acquisition; wave points still drive the fast V/I display.
export function latestFromWave(current: HostSnapshot, point: TelemetrySample | undefined, epoch: string): Telemetry | null {
  if (current.sampleEpoch !== epoch || current.state?.sourceKind !== 'hardware'
    || current.state.controlSurface !== 'dp200-dedicated-edit') return point ?? null;
  const meter = current.latest;
  if (!point) return meter;
  if (meter?.workSeconds == null) return point;
  return { ...point, workSeconds: meter.workSeconds, capacityAh: meter.capacityAh, energyWh: meter.energyWh };
}
