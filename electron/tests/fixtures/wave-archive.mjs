// Deterministic .NET-compatible input shared by the host and packaged UI harnesses.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const count = 400000;
const triggerIndex = 280000;
const id = '00112233-4455-4677-8899-aabbccddeeff';
const stem = 'capture_20260102_030440_000_' + id.replaceAll('-', '');
const start = Date.UTC(2026, 0, 2, 3, 0, 0);
const stamp = i => new Date(start + i).toISOString().replace('Z', '0000+00:00');
const current = i => i < triggerIndex ? 1 : 2;

function generate(home) {
  const csv = join(home, stem + '.csv');
  writeFileSync(csv, 'timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode\r\n');
  let block = '';
  for (let i = 0; i < count; i++) {
    const amps = current(i);
    block += stamp(i) + ',5,' + amps + ',' + (5 * amps) + ',26,0,0,true,Cv\r\n';
    if ((i + 1) % 4096 === 0 || i + 1 === count) {
      appendFileSync(csv, block);
      block = '';
    }
  }
  writeFileSync(join(home, stem + '.json'), JSON.stringify({
    id, sessionId: 'archive-benchmark', reason: 'Current', sourceKind: 'replay',
    triggeredAt: stamp(triggerIndex), completedAt: stamp(count - 1), triggerIndex,
    preTriggerComplete: true, postTriggerComplete: true, incompleteReason: null,
    csvFileName: stem + '.csv', sampleCount: count,
    configuration: {
      matchMode: 'Any', preTriggerSeconds: 280, postTriggerSeconds: 119.999, singleShot: true, autoSave: true,
      conditions: [{ signal: 'Current', comparison: 'GreaterThan', threshold: 1.5,
        upperThreshold: 0, durationMilliseconds: 0, enabled: true }],
    },
  }));
}

export { count, current, generate, id, start, stem, triggerIndex };
