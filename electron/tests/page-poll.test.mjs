// Offline production App with deterministic timers. Counts are preload calls,
// not HTTP requests. Fast ticks are exercised separately.
import assert from 'node:assert/strict';
import test from 'node:test';
import { batch, compile, createApp, history } from './telemetry-fixture.mjs';

const mount = createApp();
const live = { sessionId: 'one', sourceKind: 'simulation', hasTelemetry: true, isReplaying: false,
  connection: { mode: 'connected', hostBridge: 'ready' }, canControl: true };
const status = { status: 'idle', canArm: true, isArmed: false, isCapturing: false };
const settings = { meterIndex: 1, waveIndex: 2, presets: [{ index: 0, name: 'old' }] };
const programs = { sequence: { name: 'host' } };
const values = { State: live, Latest: null, Samples: batch(0, 0), Settings: settings, Automation: { programs },
  Devices: [], ReplayFiles: [], TriggerConfig: {}, TriggerStatus: status, TriggerCaptures: [] };
function counter() {
  let counts = {};
  const pss = Object.fromEntries(Object.entries(values).map(([key, value]) => ['get' + key, async () => {
    counts[key] = (counts[key] ?? 0) + 1;
    return value;
  }]));
  return { pss, take() { const result = counts; counts = {}; return result; } };
}
const core = { State: 1, Latest: 1, Samples: 1 };
const boot = { ...core, Settings: 1 };
const pages = {
  dashboard: [{}, {}, { Settings: 1 }],
  scope: [{ ReplayFiles: 1 }, {}],
  trigger: [{ TriggerConfig: 1, TriggerStatus: 1, TriggerCaptures: 1 }, { Samples: 60, TriggerStatus: 60, TriggerCaptures: 60 }],
  automation: [{ Automation: 1 }, { Automation: 60 }],
  device: [{ Devices: 1, ReplayFiles: 1 }, { Devices: 60 }],
  system: [{ Settings: 1 }, { Samples: 60 }],
};
for (const [page, [enter, ticks, confirm = enter]] of Object.entries(pages)) {
  test(page + ': boot, enter, 60 slow ticks and successful action readback', async t => {
    const { pss, take } = counter();
    const app = await mount(pss);
    t.after(app.dispose);
    assert.deepEqual(take(), boot);
    await app.page(page);
    assert.deepEqual(take(), enter);
    for (let i = 0; i < 60; i++) await app.tick(1000);
    assert.deepEqual(take(), { State: 60, Latest: 60, ...ticks });
    await app.confirm({ voltageV: 12, currentLimitA: 1 });
    assert.deepEqual(take(), { ...core, ...confirm });
  });
}

test('slow archives never block status, offscreen acquisition, fast resume or re-entry', async t => {
  const slow = Promise.withResolvers(), next = Promise.withResolvers();
  let archives = 0, states = 0, waves = 0;
  const app = await mount({ getSamples: async () => batch(waves++, 1),
    getTriggerCaptures: async () => ++archives === 1 ? slow.promise : [{ id: 'new' }],
    getTriggerStatus: async () => ++states === 3 ? next.promise : status });
  t.after(app.dispose);
  await app.page('trigger');
  await app.tick(1000);
  assert.deepEqual([archives, states, waves], [1, 2, 2]);
  await app.page('scope');
  await app.tick(33);
  assert.equal(waves, 4);
  await app.page('trigger');
  assert.equal(app.snapshot.triggerStatus, null);
  assert.equal(app.context.loading, true);
  slow.resolve([{ id: 'obsolete' }]);
  await app.flush();
  assert.deepEqual(app.snapshot.captures, [{ id: 'new' }]);
  next.resolve(status);
  await app.flush();
  assert.equal(app.context.loading, false);
  assert.equal(app.snapshot.triggerStatus, status);
});

test('session switch and bridge restart invalidate late status, retry failures and lock stale controls', async t => {
  const late = Promise.withResolvers(), retry = Promise.withResolvers();
  let reads = 0;
  const app = await mount({ getTriggerStatus: async () => {
    if (++reads === 1) return late.promise;
    if (reads === 2) return retry.promise;
    if (reads === 3) throw Error('status unavailable');
    return status;
  } });
  t.after(app.dispose);
  await app.page('trigger');
  app.state.sessionId = 'two';
  await app.tick(1000);
  assert.equal(reads, 2);
  late.resolve({ ...status, isArmed: true });
  await app.flush();
  assert.equal(app.snapshot.triggerStatus, null);
  assert.ok(app.context.loading);
  retry.resolve(status);
  await app.flush();
  await app.tick(1000);
  assert.equal(app.snapshot.triggerStatus, null);
  assert.match(app.context.error, /status unavailable/);
  await app.tick(1000);
  assert.equal(app.context.error, null);
  assert.equal(app.snapshot.triggerStatus, status);
  app.state.canControl = true;
  app.state.connection = { mode: 'connected', hostBridge: 'offline' };
  await app.tick(1000);
  assert.equal(app.snapshot.triggerStatus, null);
  assert.equal(app.context.canControl, false);
  const offlineReads = reads;
  await app.tick(1000);
  assert.equal(reads, offlineReads);
  app.state.connection = live.connection;
  await app.tick(1000);
  assert.equal(reads, offlineReads + 1);
  assert.equal(app.snapshot.triggerStatus, status);
  await app.preview();
  await app.tick(1000);
  assert.equal(reads, offlineReads + 1);
  await app.preview();
  assert.equal(reads, offlineReads + 2);
});

test('automation requests full programs once per session/confirmation and ignores old status', async t => {
  const calls = [], slow = Promise.withResolvers();
  const app = await mount({ getAutomation: async only => {
    calls.push(only);
    if (calls.length === 3) return slow.promise;
    return { programs: only ? null : programs, status: String(calls.length) };
  } });
  t.after(app.dispose);
  await app.page('automation');
  await app.tick(1000);
  assert.equal(app.snapshot.automation.programs, programs);
  await app.tick(1000);
  app.state.sessionId = 'two';
  await app.tick(1000);
  slow.resolve({ status: 'old', programs: null });
  await app.flush();
  assert.equal(app.snapshot.automation.status, '4');
  await app.confirm({ voltageV: 4, currentLimitA: 1 });
  await app.tick(1000);
  assert.deepEqual(calls, [false, true, true, false, false, true]);
});

test('pending settings never stall waves; late settings cannot replace a confirmed preset or setpoint', async t => {
  const pending = Promise.withResolvers(), reload = Promise.withResolvers();
  let waves = 0;
  const app = await mount({ getSettings: () => pending.promise, getSamples: async () => batch(waves++, 1) });
  t.after(app.dispose);
  await app.tick(33);
  assert.equal(waves, 2);
  app.pss.getSettings = async () => settings;
  await app.refresh();
  const preset = { index: 0, name: 'confirmed' };
  const setpoint = { voltageV: 3, currentLimitA: 1 };
  app.pss.getState = () => reload.promise;
  app.context.runAction('save', async () => ({ ok: true, confirmedPreset: preset,
    confirmedSetpoint: { sessionId: 'one', setpoint } }));
  await app.flush();
  pending.resolve({ presets: [] });
  await app.flush();
  assert.equal(app.snapshot.settings.presets[0], preset);
  assert.equal(app.snapshot.state.setpoint, setpoint);
  app.pss.getSettings = async () => ({ presets: [preset] });
  reload.resolve({ ...live, setpoint });
  await app.flush();
  assert.equal(app.snapshot.settings.presets[0], preset);
  assert.equal(waves, 4);
});

test('React StrictMode: one boot, one timer per stream, pending action and unmount invalidate reads', async t => {
  // Run real React effects without creating DOM nodes, Electron or an IPC bridge.
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act, createElement, StrictMode } = React;
  const { pss, take } = counter();
  const timers = new Map(), events = new Set();
  let context, id = 0;
  const timer = (fn, ms) => { timers.set(++id, { fn, ms }); return id; };
  const clear = key => timers.delete(key);
  const document = { nodeType: 9, addEventListener(type, fn) { if (type === 'visibilitychange') events.add(fn); },
    removeEventListener(type, fn) { if (type === 'visibilitychange') events.delete(fn); } };
  const window = { document, pss, HTMLIFrameElement: class {}, matchMedia: () => ({ matches: true }),
    setInterval: timer, clearInterval: clear, setTimeout: timer, clearTimeout: clear };
  globalThis.window = window;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  t.after(() => { delete globalThis.window; delete globalThis.IS_REACT_ACT_ENVIRONMENT; });
  const jsx = (_, props) => { if (props.context) context = props.context; return null; };
  const { App } = compile('App.tsx')({ react: React, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-dom': {}, 'lucide-react': {}, './styles/global.css': {}, './pages/InstrumentPages': {},
    './pages/TriggerPage': {}, './pages/AutomationPage': {}, './pages/Dashboard': {},
    './wavePage': {}, './latestFromWave': compile('latestFromWave.ts')(), './telemetryHistory': history,
    './useDp200Config': { useDp200Config: () => ({}) } }, window, document);
  const root = createRoot({ nodeType: 1, tagName: 'DIV', ownerDocument: document, addEventListener() {} });
  await act(async () => root.render(createElement(StrictMode, null, createElement(App))));
  assert.deepEqual(take(), boot);
  assert.equal(events.size, 1);
  assert.equal(timers.size, 2);
  const before = Promise.withResolvers(), action = Promise.withResolvers(), after = Promise.withResolvers();
  pss.getTriggerStatus = () => before.promise;
  await act(async () => context.openPage('trigger'));
  assert.equal(context.loading, true);
  assert.equal(events.size, 0);
  await act(async () => context.runAction('save', () => action.promise));
  await act(async () => before.resolve(status));
  assert.equal(context.snapshot.triggerStatus, null);
  assert.equal(context.busyAction, 'save');
  pss.getTriggerStatus = () => after.promise;
  take();
  await act(async () => action.resolve({ ok: true }));
  assert.deepEqual(take(), { ...core, TriggerConfig: 1, TriggerCaptures: 1 });
  assert.equal(context.loading, true);
  await act(async () => root.unmount());
  await act(async () => after.resolve(status));
  assert.equal(timers.size, 0);
  assert.deepEqual(take(), {});
});

test('new session revokes trigger status before the new meter arrives', async t => {
  const meter = Promise.withResolvers(), old = Promise.withResolvers();
  let n = 0;
  const app = await mount({ getTriggerStatus: async () => ++n === 2 ? old.promise : status });
  t.after(app.dispose);
  await app.page('trigger');
  assert.equal(app.snapshot.triggerStatus, status);
  app.state.sessionId = 'new';
  app.pss.getLatest = () => meter.promise;
  await app.tick(1000);
  old.resolve({ ...status, isArmed: true });
  await app.flush();
  assert.equal(app.snapshot.triggerStatus, null);
  assert.ok(app.context.loading);
  meter.resolve(null);
  await app.flush();
  assert.equal(app.snapshot.triggerStatus, status);
  assert.equal(n, 3);
});

test('failed static reads retry once per second until success without restarting discovery', async t => {
  let files = 0, devices = 0;
  const app = await mount({ getDevices: async () => [{ address: String(++devices) }], getReplayFiles: async () => {
    if (++files === 1) throw Error('files unavailable');
    return [{ fileName: 'local.csv' }];
  } });
  t.after(app.dispose);
  await app.page('device');
  assert.match(app.context.error, /files unavailable/);
  await app.tick(1000);
  await app.tick(1000);
  assert.equal(app.context.error, null);
  assert.deepEqual([devices, files], [3, 2]);
  assert.equal(app.snapshot.replayFiles[0].fileName, 'local.csv');
});

test('system cannot write placeholder defaults before its settings have loaded', () => {
  const buttons = [];
  const jsx = (type, props) => { if (type === 'button') buttons.push(props); };
  const { SystemPage } = compile('pages/InstrumentPages.tsx')({
    react: { useState: initial => [initial, assert.fail], useEffect() {} },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {},
    '../components/SessionTools': {}, '../components/RuntimeLog': {}, '../components/Dropdown': {},
    '../components/Dp200Panel': {}, '../components/Dp200AdvancedPanel': {}, '../components/ScopeWorkbench': {},
  });
  const context = { snapshot: { state: live, settings: null }, hostAvailable: true, busyAction: null, runAction: assert.fail };
  SystemPage({ context });
  const save = buttons.find(b => b.children.includes('应用设置'));
  assert.equal(save.disabled, true);
  save.onClick();
});

test('dashboard: failed and missing settings cannot grant access to last known presets', async t => {
  const app = await mount({ getSettings: async () => settings });
  t.after(app.dispose);
  assert.ok(app.context.pageReady.settings);
  app.pss.getSettings = async () => { throw Error('offline'); };
  await app.refresh();
  assert.equal(app.snapshot.settings, settings);
  assert.equal(app.context.pageReady.settings, false);
  app.pss.getSettings = async () => null;
  await app.tick(1000);
  assert.equal(app.snapshot.settings, settings);
  assert.equal(app.context.pageReady.settings, false);
  app.pss.getSettings = async () => ({ ...settings, presets: [] });
  await app.tick(1000);
  assert.deepEqual(app.snapshot.settings.presets, []);
  assert.ok(app.context.pageReady.settings);
});

for (const failed of ['state', 'latest']) {
  test('failed ' + failed + ' read revokes controls across navigation, not emergency shutdown', async t => {
    let controls = 0, emergencies = 0;
    const app = await mount({ getState: async () => ({ ...live }), getAutomation: async () => ({ programs }),
      getSettings: async () => settings,
      emergencyStop: async id => { assert.equal(id, live.sessionId); emergencies++; return { ok: true }; } });
    t.after(app.dispose);
    assert.ok(app.context.canManualControl);
    const key = failed === 'state' ? 'getState' : 'getLatest';
    const restore = app.pss[key];
    app.pss[key] = async () => { throw Error('read failed'); };
    await app.tick(1000);
    for (const page of ['dashboard', 'automation', 'dashboard']) {
      await app.page(page);
      assert.match(app.context.error, /read failed/);
      assert.equal(app.context.canControl, false);
      assert.equal(app.context.canManualControl, false);
      assert.equal(app.context.pageReady.settings, false);
      assert.equal(app.snapshot.automation, null);
      app.context.runAction('ordinary', async () => { controls++; return { ok: true }; });
      await app.flush();
      assert.equal(controls, 0);
    }
    assert.ok(app.context.canEmergencyStop);
    await app.context.emergencyStop();
    await app.flush();
    assert.equal(emergencies, 1);
    assert.equal(app.context.canManualControl, false);
    app.pss[key] = restore;
    await app.tick(1000);
    assert.equal(app.context.error, null);
    assert.ok(app.context.canManualControl);
  });
}

test('a successful state-only repair adopts a different session but cannot re-authorize it', async t => {
  const app = await mount({ getState: async () => ({ ...live }), getSamples: async () => batch(0, 4) });
  t.after(app.dispose);
  let attempt = 0;
  app.pss.getState = async () => {
    if (!attempt++) throw Error('unavailable');
    return { ...live, sessionId: 'two' };
  };
  await app.tick(1000);
  assert.equal(app.snapshot.state.sessionId, 'two');
  assert.equal(app.snapshot.latest, null);
  assert.equal(app.snapshot.samples.length, 0);
  assert.equal(app.snapshot.sampleEpoch, null);
  assert.equal(app.context.canManualControl, false);
  app.pss.getSamples = async () => batch(800, 5, 'b');
  await app.tick(1000);
  assert.equal(app.snapshot.samples.at(0).sequence, 800);
  assert.ok(app.context.canManualControl);
});

for (const kind of ['session', 'replay-end', 'replay-swap', 'reload']) {
  test(kind + ': live state can never display another source while the new waveform stalls or fails', async t => {
    const initial = kind.startsWith('replay') ? { ...live, sourceKind: 'replay', isReplaying: true, replayFileName: 'A.csv' } : live;
    const app = await mount({ getState: async () => ({ ...initial }), getSamples: async () => batch(100, 3, 'csv') });
    t.after(app.dispose);
    assert.equal(app.snapshot.samples.length, 3);
    await app.page('scope');
    const slow = Promise.withResolvers();
    const next = kind === 'replay-end' ? live : kind === 'replay-swap'
      ? { ...initial, replayFileName: 'B.csv' } : { ...live, sessionId: 'two' };
    app.pss.getState = async () => ({ ...next });
    app.pss.getLatest = async () => ({ voltageV: 6 });
    app.pss.getSamples = () => slow.promise;
    if (kind === 'reload') await app.refresh(); else await app.tick(1000);
    assert.equal(app.snapshot.state.sessionId, next.sessionId);
    assert.equal(app.snapshot.samples.length, 0);
    assert.equal(app.snapshot.sampleEpoch, null);
    slow.reject(Error('missed wave'));
    await app.flush();
    assert.equal(app.snapshot.samples.length, 0);
    app.pss.getSamples = async () => batch(20, 2, 'b');
    await app.tick(1000);
    await app.tick(33);
    assert.equal(app.snapshot.samples.length, 2);
    assert.equal(app.snapshot.sampleEpoch, 'b');
    assert.equal(app.snapshot.samples.at(0).sequence, 20);
  });
}

test('wave-first epoch switch cannot publish a foreign batch or let it drive the old meter', async t => {
  const app = await mount({ getState: async () => ({ ...live }), getSamples: async () => batch(0, 1) });
  t.after(app.dispose);
  const stateRead = Promise.withResolvers();
  app.pss.getState = () => stateRead.promise;
  app.pss.getSamples = async () => batch(100, 3, 'b');
  await app.tick(33);
  assert.equal(app.context.canControl, false);
  assert.equal(app.snapshot.samples.length, 0);
  assert.equal(app.snapshot.latest, null);
  stateRead.resolve({ ...live, sessionId: 'two' });
  await app.flush();
  assert.equal(app.snapshot.state.sessionId, 'two');
  assert.equal(app.snapshot.samples.length, 3);
  assert.equal(app.snapshot.sampleEpoch, 'b');
  assert.equal(app.snapshot.latest, null, 'state reconciliation owns the meter');
  assert.equal(app.context.canControl, true);
});

test('same session: a stale meter or fault in the state heartbeat takes effect before pending latest', async t => {
  const initial = { ...live, sourceKind: 'hardware', rustTools: true, canControl: false,
    controlSurface: 'dp200-dedicated-edit', outputEnabled: false };
  const app = await mount({ getState: async () => ({ ...initial }), getLatest: async () => ({ voltageV: 5 }),
    getSamples: async () => batch(0, 3), getSettings: async () => settings });
  t.after(app.dispose);
  for (const patch of [{ hasTelemetry: false, controlSurface: 'none', outputEnabled: null },
      { fault: { active: true } }, { isAutomationRunning: true }, { isBusy: true },
      { writeVerificationPending: true }, { writeUnconfirmed: true }]) {
    assert.equal(app.context.canManualControl, true);
    const slow = Promise.withResolvers();
    app.pss.getState = async () => ({ ...initial, ...patch });
    app.pss.getLatest = () => slow.promise;
    await app.tick(1000);
    assert.equal(app.context.canManualControl, false);
    assert.equal(app.context.canEmergencyStop, true);
    assert.equal(app.snapshot.samples.length, 3, 'the same acquisition keeps its history');
    if (patch.hasTelemetry === false) assert.equal(app.snapshot.latest, null);
    slow.resolve(null);
    await app.flush();
    app.pss.getState = async () => ({ ...initial });
    app.pss.getLatest = async () => ({ voltageV: 6 });
    await app.tick(1000);
  }
});

test('across pages the lock follows the host, not telemetry; protection and an emergency warning never hide it', async t => {
  const state = { ...live, sourceKind: 'hardware', rustTools: true, controlSurface: 'dp200-dedicated-edit', outputEnabled: true };
  const app = await mount({ getState: async () => ({ ...state }), getSettings: async () => settings,
    getLatest: async () => ({ voltageV: 23, mode: 'Cv' }), emergencyStop: async () => ({ ok: false }) });
  t.after(app.dispose);
  const warnings = role => app.notices.filter(p => p.role === role).map(p => p.children.join('')).join(' ');
  assert.equal(app.context.canManualControl, true);
  state.writeVerificationPending = true;
  await app.tick(1000);
  assert.equal(app.context.canControl, false);
  assert.match(warnings('status'), /只读复核/);
  assert.equal(warnings('alert'), '');
  await app.page('scope');
  assert.match(warnings('status'), /普通控制暂时锁定/);
  state.writeVerificationPending = false;
  await app.tick(1000);
  assert.equal(app.context.canManualControl, true);
  assert.doesNotMatch(warnings('status'), /复核/);
  state.writeUnconfirmed = true;
  await app.tick(1000);
  assert.equal(app.context.canControl, false);
  assert.match(warnings('alert'), /设备写入未确认，普通控制已锁定/);
  assert.doesNotMatch(warnings('alert'), /保护|FAULT/);
  state.fault = { active: true, code: 'DP200_PROTECTION', message: '设备过流保护' };
  await app.tick(1000);
  assert.match(warnings('alert'), /设备过流保护.*写入未确认/);
  assert.equal(app.context.canEmergencyStop, true);
  await app.context.emergencyStop();
  await app.flush();
  assert.match(warnings('alert'), /紧急关断未确认.*设备过流保护.*写入未确认/);
  assert.equal(app.context.canManualControl, false);
});
