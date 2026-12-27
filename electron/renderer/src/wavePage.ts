import type { SampleQuery, TelemetryBatch, TelemetrySample, WaveBlock } from '@shared/pss';

const modes = ['Off', 'Cv', 'Cc', 'Fault'];

// Decode only after the last IPC boundary. Keep the original sample shape for
// the immutable history, both chart renderers, paused views and precise cursors.
export function decodeWavePage({ epoch, lostSamples, nextCursor, count, rows }: WaveBlock): TelemetryBatch {
  const first = nextCursor - count;
  const groups = Math.floor(nextCursor / 128) - Math.floor(first / 128);
  if (!(rows instanceof Float64Array) || !Number.isSafeInteger(first) || first < 0
    || !Number.isInteger(count) || count < 0 || count > 8192 || rows.length !== count * 8 + groups * 60)
    throw new Error('波形数据块不完整。');
  const samples = new Array<TelemetrySample>(count);
  for (let i = 0, j = 0; i < count; i++, j += 8) {
    const status = rows[j + 7];
    if (!Number.isSafeInteger(status) || status < 0 || status >= 2 ** 35
      || !Number.isSafeInteger(rows[j]) || Math.abs(rows[j]) > 8640000000000000
      || !Number.isFinite(rows[j + 1]) || !Number.isFinite(rows[j + 2]) || !Number.isFinite(rows[j + 3])
      || !Number.isFinite(rows[j + 4]) || !Number.isFinite(rows[j + 5]) || !Number.isFinite(rows[j + 6]))
      throw new Error('波形样本无效。');
    samples[i] = {
      sequence: first + i, sampledAt: rows[j], voltageV: rows[j + 1], currentA: rows[j + 2], powerW: rows[j + 3],
      temperatureC: rows[j + 4], energyWh: rows[j + 5], capacityAh: rows[j + 6],
      workSeconds: Math.floor(status / 8), mode: modes[(status >>> 1) & 3], outputOn: (status & 1) !== 0,
    };
  }
  return { epoch, lostSamples, nextCursor, samples, scopeBlocks: groups ? rows.subarray(count * 8) : undefined };
}

export async function readWavePage(query: SampleQuery): Promise<TelemetryBatch> {
  return decodeWavePage(await window.pss.getWaveBlock(query));
}
