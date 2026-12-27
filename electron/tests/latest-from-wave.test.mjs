import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../renderer/src/latestFromWave.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { latestFromWave } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);
const point = Object.freeze({ voltageV: 2, currentA: 1, workSeconds: 1450901, capacityAh: 4, energyWh: 8 });
const meter = { voltageV: 0, currentA: 0, workSeconds: 0, capacityAh: 0, energyWh: 0 };
const current = { sampleEpoch: 'a', state: { sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit' }, latest: meter };

test('backlogged wave points cannot restore cleared meter counters', () => {
  assert.deepEqual(latestFromWave(current, point, 'a'), { ...meter, voltageV: 2, currentA: 1 });
  assert.equal(latestFromWave(current, undefined, 'a'), meter);
  assert.equal(latestFromWave({ ...current, latest: null }, point, 'a'), point);
});

test('meter counters do not leak across acquisitions or into replay or simulation', () => {
  assert.equal(latestFromWave(current, point, 'b'), point);
  assert.equal(latestFromWave(current, undefined, 'b'), null);
  for (const sourceKind of ['replay', 'simulation']) {
    assert.equal(latestFromWave({ ...current, state: { sourceKind } }, point, 'a'), point);
  }
});

test('Rust hardware without a meter cannot promote wave history, even on epoch change', () => {
  const state = { sourceKind: 'hardware', rustTools: true, hasTelemetry: false, controlSurface: 'none' };
  for (const epoch of ['a', 'b']) {
    for (const sample of [point, undefined]) {
      assert.equal(latestFromWave({ ...current, state }, sample, epoch), null);
    }
  }
  for (const patch of [{ rustTools: false }, { sourceKind: 'simulation' }, { sourceKind: 'replay' }, { isReplaying: true }]) {
    assert.equal(latestFromWave({ ...current, state: { ...state, ...patch } }, point, 'a'), point);
  }
  const restored = { ...state, hasTelemetry: true, controlSurface: 'dp200-dedicated-edit' };
  assert.deepEqual(latestFromWave({ ...current, state: restored }, point, 'a'), { ...meter, voltageV: 2, currentA: 1 });
});
