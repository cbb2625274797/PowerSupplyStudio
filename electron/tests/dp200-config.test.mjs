// Offline only. Run from electron/: node --test tests/dp200-config.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

// Like gauge.test.mjs, execute the complete, unmodified production module.
// Only React hooks, the clock and window.pss are doubles; never load Electron,
// preload, a backend client, credentials, a network transport or a device.
const filename = fileURLToPath(new URL('../renderer/src/useDp200Config.ts', import.meta.url));
const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
  fileName: filename,
  reportDiagnostics: true,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const errors = (compiled.diagnostics ?? []).filter(({ category }) => category === ts.DiagnosticCategory.Error);
assert.equal(errors.length, 0, errors.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n')).join('\n'));

const SESSION = 'offline-session-a', NEXT_SESSION = 'offline-session-b';
const READ_TIME = '12:34:56';
const METHODS = ['readDp200Settings', 'readDp200Presets', 'saveDp200Settings', 'saveDp200Preset', 'selectDp200Preset'];

function readyState(patch = {}) {
  return {
    fault: null, outputEnabled: false, setpoint: { voltageV: 12, currentLimitA: 2 }, protections: null,
    recording: false, capturedAt: 1, sessionId: SESSION, sourceKind: 'hardware',
    controlSurface: 'dp200-dedicated-edit', isScanning: false, isBusy: false,
    isAutomationRunning: false, canControl: true, hasTelemetry: true, isReplaying: false,
    automationStatus: null, automationProgress: null,
    ...patch,
    connection: { mode: 'connected', hostBridge: 'ready', deviceName: 'Offline fixture', detail: null, ...patch.connection },
  };
}

function systemSnapshot(sessionId = SESSION, revision = 'system-1', patch = {}) {
  return {
    sessionId, revision,
    settings: {
      overpowerDeciwatts: 1800, overheatCelsius: 70, reverseProtectionEnabled: true,
      backlightLevel: 5, screenOffLevel: 2, volumeLevel: 3, autoOutputEnabled: false, panelLocked: false,
      ...patch,
    },
  };
}

function presetsSnapshot(sessionId = SESSION, revision = 'presets-1', activeIndex = 1) {
  return {
    sessionId, revision, activeIndex,
    groups: [0, 1, 2].map(index => ({
      index, setMillivolts: 5000 + index * 1000, setMilliamps: 1000,
      ovpMillivolts: 15000, ocpMilliamps: 3000,
    })),
  };
}

function mountConfig(t, { strictEffects = false, ...overrides } = {}) {
  const slots = [], timers = new Map(), calls = [];
  const props = { state: readyState(), preview: false, busy: false, ...overrides };
  let cursor = 0, effects = [], dirty = true, disposed = false, value;
  let now = 0, nextTimer = 1, updatesAfterUnmount = 0;
  const changed = (previous, deps) => !previous || !deps || deps.length !== previous.deps?.length
    || deps.some((entry, index) => !Object.is(entry, previous.deps[index]));
  const effect = kind => (callback, deps) => {
    const index = cursor++;
    if (changed(slots[index], deps)) effects.push({ index, callback, deps, kind });
  };
  const react = {
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      slot.set ??= next => {
        if (disposed) { updatesAfterUnmount += 1; return; }
        const result = typeof next === 'function' ? next(slot.value) : next;
        if (!Object.is(result, slot.value)) { slot.value = result; dirty = true; }
      };
      return [slot.value, slot.set];
    },
    useLayoutEffect: effect('layout'),
    useEffect: effect('passive'),
  };
  // Each request stays pending until the test explicitly replies or rejects it.
  const pss = Object.fromEntries(METHODS.map(method => [method, (...args) => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    calls.push({ method, args: structuredClone(args), resolve, reject, settled: false });
    return promise;
  }]));
  const window = {
    pss,
    setTimeout(callback, delay = 0) {
      const id = nextTimer++;
      timers.set(id, { callback, at: now + Math.max(0, delay) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [Date.UTC(2026, 11, 23, 12, 34, 56)])); }
    static now() { return Date.UTC(2026, 11, 23, 12, 34, 56); }
    toLocaleTimeString() { return READ_TIME; }
  }
  const module = { exports: {} };
  const sandbox = vm.createContext({ window, Date: FixedDate }, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(`(function(require, module, exports) {\n${compiled.outputText}\n})`, sandbox, { filename })(name => {
    assert.equal(name, 'react', `unexpected offline import: ${name}`);
    return react;
  }, module, module.exports);
  const { useDp200Config } = module.exports;

  function flush() {
    for (let pass = 0; dirty && !disposed; pass += 1) {
      assert.ok(pass < 50, 'mock React updates must settle');
      dirty = false; cursor = 0; effects = [];
      value = useDp200Config(props.state, props.preview, props.busy);
      for (const kind of ['layout', 'passive']) {
        for (const entry of effects.filter(item => item.kind === kind)) {
          slots[entry.index]?.cleanup?.();
          const slot = slots[entry.index] = { ...entry };
          slot.cleanup = slot.callback();
        }
      }
    }
  }
  async function settle() {
    // Drain cross-VM promise continuations without real timers or wall-clock waits.
    for (let turn = 0; turn < 8; turn += 1) { await Promise.resolve(); flush(); }
  }
  async function advance(milliseconds = 0) {
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0);
    const until = now + milliseconds;
    for (let pass = 0; ; pass += 1) {
      assert.ok(pass < 100, 'offline timers must settle without polling');
      const next = [...timers].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next || next[1].at > until) break;
      const [id, job] = next;
      timers.delete(id); now = job.at; job.callback();
      await settle();
    }
    now = until;
    await settle();
  }
  async function finish(call, result, rejected) {
    assert.ok(calls.includes(call) && !call.settled, 'reply to exactly one pending offline request');
    call.settled = true;
    if (rejected) call.reject(new Error('Offline fixture failure'));
    else call.resolve(result);
    await settle();
  }
  function unmount() {
    if (disposed) return;
    disposed = true;
    for (const slot of slots) slot?.cleanup?.();
  }
  t.after(async () => {
    unmount();
    const count = calls.length;
    // Cancel the lifecycle first, then release any deliberately unfinished work.
    for (const call of calls) if (!call.settled) { call.settled = true; call.resolve(undefined); }
    await settle();
    assert.equal(timers.size, 0, 'unmount cancels automatic-read timers');
    assert.equal(calls.length, count, 'unmount cannot start another device transaction');
    assert.equal(updatesAfterUnmount, 0, 'late replies cannot update an unmounted hook');
  });
  flush();
  if (strictEffects) {
    // Replay mount effect cleanup/setup before timers, as in StrictMode's probe.
    const mounted = slots.filter(slot => slot?.kind);
    for (const slot of mounted) slot.cleanup?.();
    for (const slot of mounted) slot.cleanup = slot.callback();
    flush();
  }
  return {
    calls, flush, advance, unmount,
    get value() { return value; },
    get pendingTimers() { return timers.size; },
    get log() { return calls.map(({ method, args }) => [method, ...args]); },
    last(method) {
      const call = calls.filter(entry => entry.method === method).at(-1);
      assert.ok(call, `expected offline request: ${method}`);
      return call;
    },
    update(patch) { Object.assign(props, patch); dirty = true; flush(); },
    reply: (call, result) => finish(call, result, false),
    reject: call => finish(call, undefined, true),
  };
}

async function loadConfig(hook, system = systemSnapshot(), presets = presetsSnapshot()) {
  await hook.advance();
  await hook.reply(hook.last('readDp200Settings'), system);
  await hook.reply(hook.last('readDp200Presets'), presets);
  return { system, presets };
}

for (const strictEffects of [false, true]) {
  test(`automatic reads are deferred, serial and once per session (StrictMode effects: ${strictEffects})`, async t => {
    const hook = mountConfig(t, { strictEffects });
    assert.deepEqual(hook.log, [], 'render and probe effects must not perform a transaction');
    assert.equal(hook.pendingTimers, 1);
    await hook.advance();
    assert.deepEqual(hook.log, [['readDp200Settings', SESSION]]);
    assert.equal(hook.value.reading, true);
    assert.equal(hook.value.canRead, false);
    assert.equal(hook.value.canSave, false);
    await hook.value.read();
    assert.equal(await hook.value.save({ settings: { volumeLevel: 1 } }), false);
    assert.equal(hook.calls.length, 1, 'manual actions cannot overlap an automatic read');

    const system = systemSnapshot(), presets = presetsSnapshot();
    await hook.reply(hook.last('readDp200Settings'), system);
    assert.deepEqual(hook.log, [['readDp200Settings', SESSION], ['readDp200Presets', SESSION]]);
    assert.equal(hook.value.reading, true);
    assert.equal(hook.value.system, null, 'publish the pair only after both serial transactions settle');
    await hook.reply(hook.last('readDp200Presets'), presets);
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.value.active, presets.groups[1]);
    assert.equal(hook.value.readAt, READ_TIME);
    assert.equal(hook.value.reading, false);
    assert.equal(hook.value.failed, false);
    assert.equal(hook.value.message, '');
    for (let tick = 2; tick < 6; tick += 1) hook.update({ state: readyState({ capturedAt: tick }) });
    hook.update({ state: readyState({ hasTelemetry: false }), busy: true });
    hook.update({ state: readyState(), busy: false });
    await hook.advance(60_000);
    assert.equal(hook.calls.length, 2, 'telemetry ticks and readiness changes do not reread the session');
    assert.equal(hook.pendingTimers, 0);
  });
}

test('unmount before the deferred read cancels it without calling pss', async t => {
  const hook = mountConfig(t);
  assert.equal(hook.pendingTimers, 1);
  hook.unmount();
  await hook.advance(60_000);
  assert.deepEqual(hook.log, []);
});

for (const [name, options] of [
  ['no state', { state: null }],
  ['preview', { preview: true }],
  ['bridge offline', { state: readyState({ connection: { hostBridge: 'offline' } }) }],
  ['disconnected', { state: readyState({ connection: { mode: 'disconnected' } }) }],
  ['connecting', { state: readyState({ connection: { mode: 'connecting' } }) }],
  ['simulation', { state: readyState({ sourceKind: 'simulation' }) }],
  ['replay source', { state: readyState({ sourceKind: 'replay' }) }],
  ['generic control surface', { state: readyState({ controlSurface: 'simulation-generic' }) }],
  ['replaying', { state: readyState({ isReplaying: true }) }],
  ['missing session', { state: readyState({ sessionId: null }) }],
  ['sentinel session', { state: readyState({ sessionId: 'none' }) }],
  ['empty session', { state: readyState({ sessionId: '' }) }],
]) {
  test(`${name} cannot read or save DP200 configuration`, async t => {
    const hook = mountConfig(t, options);
    assert.equal(hook.value.session, null);
    assert.equal(hook.value.canRead, false);
    assert.equal(hook.value.canSave, false);
    await hook.value.read();
    assert.equal(await hook.value.save({ settings: { volumeLevel: 1 } }), false);
    await hook.advance(60_000);
    assert.deepEqual(hook.log, []);
    assert.equal(hook.pendingTimers, 0);
  });
}

for (const [name, options] of [
  ['first telemetry', { state: readyState({ hasTelemetry: false }) }],
  ['device operation', { state: readyState({ isBusy: true }) }],
  ['renderer operation', { busy: true }],
]) {
  test(`automatic reading waits for ${name} readiness`, async t => {
    const hook = mountConfig(t, options);
    assert.equal(hook.value.session, SESSION);
    assert.equal(hook.value.canRead, false);
    await hook.value.read();
    await hook.advance(60_000);
    assert.deepEqual(hook.log, []);
    hook.update({ state: readyState(), busy: false });
    assert.equal(hook.pendingTimers, 1);
    await loadConfig(hook);
    assert.deepEqual(hook.log, [['readDp200Settings', SESSION], ['readDp200Presets', SESSION]]);
  });
}

test('losing readiness before the deferred timer fires cancels the read until ready again', async t => {
  const hook = mountConfig(t);
  hook.update({ busy: true });
  assert.equal(hook.pendingTimers, 0);
  await hook.advance();
  assert.deepEqual(hook.log, []);
  hook.update({ busy: false });
  await loadConfig(hook);
  assert.equal(hook.calls.length, 2);
});

for (const stage of ['settings', 'presets']) for (const outcome of ['reply', 'reject']) {
  test(`session switch ignores a late ${stage} ${outcome} without canceling the new read`, async t => {
    const hook = mountConfig(t);
    await hook.advance();
    if (stage === 'presets') await hook.reply(hook.last('readDp200Settings'), systemSnapshot());
    const old = hook.last(stage === 'settings' ? 'readDp200Settings' : 'readDp200Presets');
    hook.update({ state: readyState({ sessionId: NEXT_SESSION }) });
    assert.equal(hook.value.session, NEXT_SESSION);
    assert.equal(hook.value.system, null);
    assert.equal(hook.value.presets, null);
    assert.equal(hook.value.readAt, '');
    await hook.advance();
    const currentSettings = hook.last('readDp200Settings');
    assert.deepEqual(currentSettings.args, [NEXT_SESSION]);
    if (outcome === 'reject') await hook.reject(old);
    else await hook.reply(old, stage === 'settings' ? systemSnapshot() : presetsSnapshot());
    assert.equal(hook.value.reading, true, 'the old ticket cannot release the new operation');
    assert.equal(hook.value.system, null);
    assert.equal(hook.value.failed, false);
    assert.equal(hook.value.message, '');
    assert.equal(hook.calls.filter(call => call.method === 'readDp200Presets' && call.args[0] === SESSION).length,
      stage === 'presets' ? 1 : 0, 'a stale settings reply must not start an old-session presets read');
    const system = systemSnapshot(NEXT_SESSION, 'next-system');
    const presets = presetsSnapshot(NEXT_SESSION, 'next-presets', 2);
    await hook.reply(currentSettings, system);
    await hook.reply(hook.last('readDp200Presets'), presets);
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.value.active, presets.groups[2]);
    assert.equal(hook.value.reading, false);
  });
}

for (const [failure, failSystem, failPresets, message] of [
  ['settings only', true, false, '系统设置读取失败，请检查连接或稍后重新读取。'],
  ['presets only', false, true, '预设组读取失败，请检查连接或稍后重新读取。'],
  ['both resources', true, true, '系统设置、预设组读取失败，请检查连接或稍后重新读取。'],
]) {
  test(`read failure (${failure}) preserves successful resources and only explicit refresh retries`, async t => {
    const hook = mountConfig(t);
    const system = systemSnapshot(), presets = presetsSnapshot();
    await hook.advance();
    if (failSystem) await hook.reject(hook.last('readDp200Settings'));
    else await hook.reply(hook.last('readDp200Settings'), system);
    assert.equal(hook.value.reading, true, 'a settings failure does not skip the serial presets transaction');
    if (failPresets) await hook.reject(hook.last('readDp200Presets'));
    else await hook.reply(hook.last('readDp200Presets'), presets);
    assert.equal(hook.value.system, failSystem ? null : system);
    assert.equal(hook.value.presets, failPresets ? null : presets);
    assert.equal(hook.value.active, failPresets ? undefined : presets.groups[1]);
    assert.equal(hook.value.readAt, failSystem && failPresets ? '' : READ_TIME);
    assert.equal(hook.value.reading, false);
    assert.equal(hook.value.failed, true);
    assert.equal(hook.value.message, message);
    if (failSystem) assert.equal(await hook.value.save({ settings: { volumeLevel: 1 } }), false);
    if (failPresets) assert.equal(await hook.value.save({ index: 1, group: { setMillivolts: 7000 } }), false);
    hook.update({ busy: true });
    hook.update({ state: readyState({ capturedAt: 2 }), busy: false });
    await hook.advance(60_000);
    assert.equal(hook.calls.length, 2, 'neither failure nor readiness changes cause automatic retries');
    assert.equal(hook.pendingTimers, 0);

    const refresh = hook.value.read();
    hook.flush();
    assert.equal(hook.value.reading, true);
    assert.equal(hook.value.system, null);
    assert.equal(hook.value.presets, null);
    const freshSystem = systemSnapshot(SESSION, 'system-refreshed');
    const freshPresets = presetsSnapshot(SESSION, 'presets-refreshed');
    await hook.reply(hook.last('readDp200Settings'), freshSystem);
    await hook.reply(hook.last('readDp200Presets'), freshPresets);
    await refresh;
    assert.equal(hook.value.system, freshSystem);
    assert.equal(hook.value.presets, freshPresets);
    assert.equal(hook.value.failed, false);
    assert.equal(hook.value.message, '');
    assert.equal(hook.value.readAt, READ_TIME);
    assert.equal(hook.calls.length, 4);
  });
}

for (const activeIndex of [null, 99]) {
  test(`unknown current group (${activeIndex}) stays unknown without guessing M0 or writing`, async t => {
    const hook = mountConfig(t);
    const presets = presetsSnapshot(SESSION, 'presets-unknown', activeIndex);
    await loadConfig(hook, systemSnapshot(), presets);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.value.active, undefined);
    hook.update({ state: readyState({ setpoint: { voltageV: 5, currentLimitA: 1 } }) });
    await hook.advance(60_000);
    assert.equal(hook.value.active, undefined, 'matching telemetry/setpoints cannot identify the active group');
    assert.equal(hook.calls.length, 2);
  });
}

test('output on permits only display/sound settings and adopts confirmed revisions', async t => {
  const hook = mountConfig(t, { state: readyState({ outputEnabled: true }) });
  const { presets } = await loadConfig(hook);
  assert.equal(hook.value.canSave, true);
  assert.equal(hook.value.canSaveOffline, false);
  const patches = [
    { backlightLevel: 4 }, { screenOffLevel: 1 }, { volumeLevel: 0 },
    { backlightLevel: 3, screenOffLevel: 2, volumeLevel: 1 },
  ];
  for (const [index, patch] of patches.entries()) {
    const baseline = hook.value.system;
    const saving = hook.value.save({ settings: patch });
    hook.flush();
    assert.equal(hook.value.saving, true);
    assert.equal(hook.value.system, baseline, 'do not publish an optimistic settings snapshot');
    const call = hook.last('saveDp200Settings');
    assert.deepEqual(call.args, [SESSION, baseline.revision, patch]);
    const confirmed = systemSnapshot(SESSION, `confirmed-${index}`, { ...baseline.settings, ...patch });
    await hook.reply(call, confirmed);
    assert.equal(await saving, true);
    assert.equal(hook.value.system, confirmed, 'the read-back snapshot, not the local patch, becomes authoritative');
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.value.saving, false);
    assert.equal(hook.value.message, '设备设置已回读确认。');
  }
  await hook.advance(60_000);
  assert.equal(hook.calls.length, 2 + patches.length, 'successful saves do not start another automatic read');
  assert.equal(hook.calls.filter(call => call.method === 'saveDp200Preset').length, 0);
});

test('output on rejects protection/output/lock/preset edits, including mixed safe and unsafe patches', async t => {
  const hook = mountConfig(t, { state: readyState({ outputEnabled: true }) });
  const { system, presets } = await loadConfig(hook);
  for (const settings of [
    { overpowerDeciwatts: 1500 }, { overheatCelsius: 65 }, { reverseProtectionEnabled: false },
    { autoOutputEnabled: true }, { panelLocked: true }, { unknownSetting: 1 },
    { volumeLevel: 1, autoOutputEnabled: true },
  ]) assert.equal(await hook.value.save({ settings }), false);
  assert.equal(await hook.value.save({ index: 1, group: { setMillivolts: 7000 } }), false);
  assert.equal(hook.value.system, system);
  assert.equal(hook.value.presets, presets);
  assert.equal(hook.value.saving, false);
  assert.equal(hook.value.failed, false);
  assert.equal(hook.calls.length, 2, 'denied changes must never reach pss');
});

test('output off saves settings and presets with their separate revisions and one exclusive transaction', async t => {
  const hook = mountConfig(t);
  const { system, presets } = await loadConfig(hook);
  assert.equal(hook.value.canSaveOffline, true);
  const patch = { overpowerDeciwatts: 1500, overheatCelsius: 65, reverseProtectionEnabled: false,
    autoOutputEnabled: true, panelLocked: true };
  const savingSystem = hook.value.save({ settings: patch });
  hook.flush();
  assert.equal(hook.value.canRead, false);
  await hook.value.read();
  assert.equal(await hook.value.save({ index: 0, group: { setMillivolts: 8000 } }), false);
  assert.deepEqual(hook.last('saveDp200Settings').args, [SESSION, system.revision, patch]);
  assert.equal(hook.calls.length, 3, 'read and save cannot overlap an outstanding write');
  const confirmedSystem = systemSnapshot(SESSION, 'system-2', patch);
  await hook.reply(hook.last('saveDp200Settings'), confirmedSystem);
  assert.equal(await savingSystem, true);
  assert.equal(hook.value.system, confirmedSystem);
  assert.equal(hook.value.presets, presets);

  const group = { setMillivolts: 8000, setMilliamps: 1500, ovpMillivolts: 14000, ocpMilliamps: 2500 };
  const savingPreset = hook.value.save({ index: 0, group });
  hook.flush();
  assert.deepEqual(hook.last('saveDp200Preset').args, [SESSION, presets.revision, 0, group]);
  assert.equal(hook.value.presets, presets, 'a pending write cannot replace confirmed groups');
  const confirmedPresets = presetsSnapshot(SESSION, 'presets-2', 0);
  Object.assign(confirmedPresets.groups[0], group);
  await hook.reply(hook.last('saveDp200Preset'), confirmedPresets);
  assert.equal(await savingPreset, true);
  assert.equal(hook.value.presets, confirmedPresets);
  assert.equal(hook.value.active, confirmedPresets.groups[0], 'M0 is valid when explicitly reported active');
  assert.equal(hook.value.system, confirmedSystem);
  assert.equal(hook.value.saving, false);
  assert.equal(hook.value.message, 'M0已回读确认。');
});

for (const [name, patch, canRead] of [
  ['active fault', { state: readyState({ fault: { active: true, code: 'fixture', message: null, occurredAt: null } }) }, true],
  ['unknown output state', { state: readyState({ outputEnabled: null }) }, true],
  ['device busy', { state: readyState({ isBusy: true }) }, false],
  ['renderer busy', { busy: true }, false],
  ['telemetry unavailable', { state: readyState({ hasTelemetry: false }) }, false],
]) {
  test(`${name} blocks saves even with confirmed baselines`, async t => {
    const hook = mountConfig(t);
    const { system, presets } = await loadConfig(hook);
    hook.update(patch);
    assert.equal(hook.value.canRead, canRead);
    assert.equal(hook.value.canSave, false);
    assert.equal(hook.value.canSaveOffline, false);
    assert.equal(await hook.value.save({ settings: { volumeLevel: 1 } }), false);
    assert.equal(await hook.value.save({ index: 1, group: { setMillivolts: 7000 } }), false);
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.calls.length, 2);
  });
}

for (const resource of ['system', 'presets']) {
  test(`failed ${resource} save is never retried and consumes only that old revision until explicit reread`, async t => {
    const hook = mountConfig(t);
    const original = await loadConfig(hook);
    const other = resource === 'system' ? 'presets' : 'system';
    const method = resource === 'system' ? 'saveDp200Settings' : 'saveDp200Preset';
    const change = resource === 'system' ? { settings: { volumeLevel: 1 } } : { index: 1, group: { setMillivolts: 7000 } };
    const saving = hook.value.save(change);
    hook.flush();
    assert.equal(hook.value.saving, true);
    assert.equal(hook.last(method).args[1], original[resource].revision);
    await hook.reject(hook.last(method));
    assert.equal(await saving, false);
    assert.equal(hook.value[resource], null, 'a possibly consumed revision cannot be reused');
    assert.equal(hook.value[other], original[other], 'failure preserves the independent resource');
    assert.equal(hook.value.saving, false);
    assert.equal(hook.value.failed, true);
    assert.equal(hook.value.message, '保存未确认，未重试。请核对设备面板并重新读取。');
    assert.equal(await hook.value.save(change), false);
    hook.update({ busy: true });
    hook.update({ state: readyState({ capturedAt: 2 }), busy: false });
    await hook.advance(60_000);
    assert.equal(hook.calls.length, 3, 'no write retry or implicit reread after a lost/failed reply');
    assert.equal(hook.pendingTimers, 0);

    const refresh = hook.value.read();
    hook.flush();
    const freshSystem = systemSnapshot(SESSION, 'system-after-failure');
    const freshPresets = presetsSnapshot(SESSION, 'presets-after-failure');
    await hook.reply(hook.last('readDp200Settings'), freshSystem);
    await hook.reply(hook.last('readDp200Presets'), freshPresets);
    await refresh;
    const fresh = resource === 'system' ? freshSystem : freshPresets;
    const retryAfterRead = hook.value.save(change);
    hook.flush();
    assert.equal(hook.last(method).args[1], fresh.revision, 'only a newly read revision may authorize another write');
    await hook.reply(hook.last(method), fresh);
    assert.equal(await retryAfterRead, true);
    assert.equal(hook.value[resource], fresh);
    assert.equal(hook.value.failed, false);
    assert.equal(hook.calls.filter(call => call.method === method && call.args[1] === original[resource].revision).length, 1);
  });
}

for (const resource of ['system', 'presets']) for (const outcome of ['reply', 'reject']) {
  test(`session switch ignores a late ${resource} save ${outcome}`, async t => {
    const hook = mountConfig(t);
    await loadConfig(hook);
    const method = resource === 'system' ? 'saveDp200Settings' : 'saveDp200Preset';
    const change = resource === 'system' ? { settings: { volumeLevel: 1 } } : { index: 1, group: { setMillivolts: 7000 } };
    const saving = hook.value.save(change);
    hook.flush();
    const old = hook.last(method);
    hook.update({ state: readyState({ sessionId: NEXT_SESSION }) });
    assert.equal(hook.value.saving, false);
    assert.equal(hook.value.system, null);
    assert.equal(hook.value.presets, null);
    await hook.advance();
    if (outcome === 'reject') await hook.reject(old);
    else await hook.reply(old, resource === 'system' ? systemSnapshot(SESSION, 'late-system') : presetsSnapshot(SESSION, 'late-presets'));
    assert.equal(await saving, false, 'stale confirmation is not a successful save for the new session');
    assert.equal(hook.value.session, NEXT_SESSION);
    assert.equal(hook.value.reading, true);
    assert.equal(hook.value.failed, false);
    assert.equal(hook.value.message, '');
    const system = systemSnapshot(NEXT_SESSION, 'new-system'), presets = presetsSnapshot(NEXT_SESSION, 'new-presets');
    await hook.reply(hook.last('readDp200Settings'), system);
    await hook.reply(hook.last('readDp200Presets'), presets);
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.calls.filter(call => call.method === method).length, 1);
  });
}

for (const resource of ['system', 'presets']) {
  test(`a ${resource} baseline tagged with another session cannot authorize a write`, async t => {
    const hook = mountConfig(t);
    await loadConfig(hook,
      systemSnapshot(resource === 'system' ? NEXT_SESSION : SESSION),
      presetsSnapshot(resource === 'presets' ? NEXT_SESSION : SESSION));
    const change = resource === 'system' ? { settings: { volumeLevel: 1 } } : { index: 1, group: { setMillivolts: 7000 } };
    assert.equal(await hook.value.save(change), false);
    assert.equal(hook.calls.length, 2);
  });
}

test('selectPreset activates a different group with its revision and adopts the confirmed readback', async t => {
  const hook = mountConfig(t);
  const { system, presets } = await loadConfig(hook);
  const selecting = hook.value.selectPreset(2);
  hook.flush();
  assert.equal(hook.value.saving, true);
  assert.equal(hook.value.canSave, false);
  assert.equal(hook.value.canRead, false);
  assert.equal(hook.value.presets, presets, 'never publish an optimistic selection');
  assert.equal(await hook.value.selectPreset(2), false, 'a second selection cannot overlap');
  assert.equal(await hook.value.save({ index: 0, group: { setMillivolts: 8000 } }), false);
  hook.value.read();
  assert.equal(hook.calls.filter(call => call.method === 'selectDp200Preset').length, 1);
  assert.equal(hook.calls.length, 3);
  assert.deepEqual(hook.last('selectDp200Preset').args, [SESSION, presets.revision, 2]);
  const confirmed = presetsSnapshot(SESSION, 'presets-selected', 2);
  await hook.reply(hook.last('selectDp200Preset'), confirmed);
  assert.equal(await selecting, true);
  assert.equal(hook.value.presets, confirmed);
  assert.equal(hook.value.active, confirmed.groups[2]);
  assert.equal(hook.value.system, system, 'selection never replaces the system snapshot');
  assert.equal(hook.value.saving, false);
  assert.equal(hook.value.failed, false);
  assert.equal(hook.value.message, '已启用 M2。');
  await hook.advance(60_000);
  assert.equal(hook.calls.length, 3, 'selection does not trigger an automatic reread');
  assert.equal(hook.pendingTimers, 0);
});

test('selectPreset requires a known different group in the current session baseline', async t => {
  const noBaseline = mountConfig(t);
  assert.equal(await noBaseline.value.selectPreset(2), false, 'no baseline yet');
  assert.equal(noBaseline.calls.length, 0);

  const active = mountConfig(t);
  await loadConfig(active);
  assert.equal(await active.value.selectPreset(1), false, 'already active');
  assert.equal(active.calls.length, 2);

  const foreign = mountConfig(t);
  await loadConfig(foreign, systemSnapshot(), presetsSnapshot(NEXT_SESSION, 'foreign', 1));
  assert.equal(await foreign.value.selectPreset(2), false, 'baseline belongs to another session');
  assert.equal(foreign.calls.length, 2);
});

for (const [name, options] of [
  ['output on', { state: readyState({ outputEnabled: true }) }],
  ['active fault', { state: readyState({ fault: { active: true, code: 'fixture', message: null, occurredAt: null } }) }],
  ['unknown output state', { state: readyState({ outputEnabled: null }) }],
]) {
  test(`selectPreset is blocked while ${name}`, async t => {
    const hook = mountConfig(t, options);
    await loadConfig(hook);
    assert.equal(hook.value.canSaveOffline, false);
    assert.equal(await hook.value.selectPreset(2), false);
    assert.equal(hook.calls.length, 2);
    assert.equal(hook.value.presets.activeIndex, 1);
  });
}

test('selectPreset is blocked before readiness or without a live session', async t => {
  const busy = mountConfig(t, { state: readyState({ isBusy: true }) });
  assert.equal(await busy.value.selectPreset(2), false);
  await busy.advance(60_000);
  assert.equal(busy.calls.length, 0);

  const disconnected = mountConfig(t, { state: readyState({ connection: { mode: 'disconnected' } }) });
  assert.equal(await disconnected.value.selectPreset(2), false);
  await disconnected.advance(60_000);
  assert.equal(disconnected.calls.length, 0);
});

test('failed preset selection consumes the old revision and never retries automatically', async t => {
  const hook = mountConfig(t);
  const original = await loadConfig(hook);
  const selecting = hook.value.selectPreset(2);
  hook.flush();
  assert.equal(hook.last('selectDp200Preset').args[1], original.presets.revision);
  await hook.reject(hook.last('selectDp200Preset'));
  assert.equal(await selecting, false);
  assert.equal(hook.value.presets, null, 'a possibly consumed revision cannot be reused');
  assert.equal(hook.value.system, original.system, 'failure preserves the independent resource');
  assert.equal(hook.value.saving, false);
  assert.equal(hook.value.failed, true);
  assert.equal(hook.value.message, '启用预设未确认，未重试。请重新读取并核对设备。');
  assert.equal(await hook.value.selectPreset(2), false);
  hook.update({ busy: true });
  hook.update({ state: readyState({ capturedAt: 2 }), busy: false });
  await hook.advance(60_000);
  assert.equal(hook.calls.length, 3, 'no selection retry or implicit reread after a lost/failed reply');
  assert.equal(hook.pendingTimers, 0);

  const refresh = hook.value.read();
  hook.flush();
  const fresh = presetsSnapshot(SESSION, 'presets-refreshed', 1);
  await hook.reply(hook.last('readDp200Settings'), systemSnapshot());
  await hook.reply(hook.last('readDp200Presets'), fresh);
  await refresh;
  const retry = hook.value.selectPreset(2);
  hook.flush();
  assert.equal(hook.last('selectDp200Preset').args[1], fresh.revision, 'only a new revision authorizes another selection');
  await hook.reply(hook.last('selectDp200Preset'), presetsSnapshot(SESSION, 'presets-selected', 2));
  assert.equal(await retry, true);
  assert.equal(hook.value.presets.activeIndex, 2);
  assert.equal(hook.calls.filter(call => call.method === 'selectDp200Preset' && call.args[1] === original.presets.revision).length, 1);
});

for (const outcome of ['reply', 'reject']) {
  test(`session switch ignores a late preset selection ${outcome}`, async t => {
    const hook = mountConfig(t);
    await loadConfig(hook);
    const selecting = hook.value.selectPreset(2);
    hook.flush();
    const old = hook.last('selectDp200Preset');
    hook.update({ state: readyState({ sessionId: NEXT_SESSION }) });
    assert.equal(hook.value.saving, false);
    assert.equal(hook.value.presets, null);
    await hook.advance();
    if (outcome === 'reject') await hook.reject(old);
    else await hook.reply(old, presetsSnapshot(SESSION, 'late-presets', 2));
    assert.equal(await selecting, false, 'stale confirmation is not a successful selection for the new session');
    assert.equal(hook.value.session, NEXT_SESSION);
    assert.equal(hook.value.failed, false);
    assert.equal(hook.value.message, '');
    assert.equal(hook.value.reading, true);
    const system = systemSnapshot(NEXT_SESSION, 'new-system'), presets = presetsSnapshot(NEXT_SESSION, 'new-presets', 2);
    await hook.reply(hook.last('readDp200Settings'), system);
    await hook.reply(hook.last('readDp200Presets'), presets);
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.calls.filter(call => call.method === 'selectDp200Preset').length, 1);
  });
}

const gap = { rustTools: true, hasTelemetry: false, controlSurface: 'none' };

test('Rust meter gaps keep revisions and gate reads and writes without an automatic retry', async t => {
  const state = readyState({ rustTools: true });
  const hook = mountConfig(t, { state, strictEffects: true });
  const { system, presets } = await loadConfig(hook);
  const before = hook.value;
  for (let cycle = 0; cycle < 3; cycle++) {
    hook.update({ state: readyState(gap) });
    assert.equal(hook.value.session, SESSION);
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.match(hook.value.message, /只读/);
    assert.equal(hook.value.canRead, false);
    assert.equal(hook.value.canSave, false);
    assert.equal(hook.value.canSaveOffline, false);
    for (const config of [hook.value, before]) {
      await config.read();
      assert.equal(await config.save({ settings: { volumeLevel: 1 } }), false);
      assert.equal(await config.selectPreset(2), false);
    }
    hook.update({ state });
    await hook.advance(60_000);
    assert.equal(hook.value.canSaveOffline, true);
    assert.equal(hook.value.message, '');
    assert.equal(hook.value.system, system);
    assert.equal(hook.value.presets, presets);
    assert.equal(hook.calls.length, 2);
  }
});

test('a Rust gap between transactions stops the presets read; recovery does not retry', async t => {
  const hook = mountConfig(t, { state: readyState(gap) });
  await hook.advance();
  assert.equal(hook.calls.length, 0);
  const state = readyState({ rustTools: true });
  hook.update({ state });
  await hook.advance();
  hook.update({ state: readyState(gap) });
  const system = systemSnapshot();
  await hook.reply(hook.last('readDp200Settings'), system);
  hook.update({ state });
  await hook.advance(60_000);
  assert.equal(hook.value.system, system);
  assert.equal(hook.value.reading, false);
  assert.equal(hook.value.failed, true);
  assert.equal(hook.calls.length, 1);
});

test('Rust gap retention never crosses a session, replay, disconnect or .NET surface loss', async t => {
  for (const patch of [{ sessionId: NEXT_SESSION }, { isReplaying: true }, { rustTools: false },
    { connection: { mode: 'disconnected' } }, { hasTelemetry: true }]) {
    const hook = mountConfig(t, { state: readyState({ rustTools: true }) });
    await loadConfig(hook);
    hook.update({ state: readyState({ ...gap, ...patch }) });
    assert.equal(hook.value.session, patch.sessionId ?? null);
    assert.equal(hook.value.system, null);
    assert.equal(hook.value.presets, null);
    assert.equal(hook.value.canRead, false);
  }
});

for (const flag of ['writeVerificationPending', 'writeUnconfirmed']) {
  test(flag + ': a live meter does not grant configuration access, even from a retained callback', async t => {
    const state = readyState({ rustTools: true });
    const hook = mountConfig(t, { state, strictEffects: true });
    const original = await loadConfig(hook);
    const previous = hook.value;
    for (const controlSurface of ['none', 'dp200-dedicated-edit']) {
      hook.update({ state: { ...state, [flag]: true, controlSurface } });
      await hook.advance(60_000);
      assert.equal(hook.value.session, SESSION);
      assert.match(hook.value.message, /暂不可读/);
      assert.equal(hook.value.canRead, false);
      assert.equal(hook.value.canSave, false);
      assert.equal(hook.value.canSaveOffline, false);
      for (const view of [hook.value, previous]) {
        await view.read();
        assert.equal(await view.save({ settings: { volumeLevel: 1 } }), false);
        assert.equal(await view.selectPreset(2), false);
      }
    }
    assert.equal(hook.calls.length, 2);
    if (flag === 'writeVerificationPending') {
      hook.update({ state });
      await hook.advance(60_000);
      assert.equal(hook.value.system, original.system);
      assert.equal(hook.value.presets, original.presets);
      assert.equal(hook.value.canSaveOffline, true);
      assert.equal(hook.calls.length, 2, 'successful verification must not trigger another transaction');
    }
  });
}

test('a write lock arriving between configuration reads suppresses the second request and any automatic retry', async t => {
  const hook = mountConfig(t, { state: readyState({ writeVerificationPending: true, controlSurface: 'none' }) });
  await hook.advance();
  assert.equal(hook.calls.length, 0);
  hook.update({ state: readyState() });
  await hook.advance();
  hook.update({ state: readyState({ writeUnconfirmed: true }) });
  await hook.reply(hook.last('readDp200Settings'), systemSnapshot());
  await hook.advance(60_000);
  assert.equal(hook.calls.length, 1);
  assert.equal(hook.value.canSave, false);
  assert.match(hook.value.message, /写入未确认/);
});
