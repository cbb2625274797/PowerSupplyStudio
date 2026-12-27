// Offline production App + page hooks. Render only the selected components with
// real React keys/effects; capture controls instead of creating DOM or starting Electron.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { batch, compile, history } from './telemetry-fixture.mjs';

const { act, createElement } = React;
const model = compile('automation/model.ts')();
const programs = { ...model.defaults, sweep: { ...model.defaults.sweep, stop: 2 } };
const loadApp = compile('App.tsx');
const loadPages = compile('pages/InstrumentPages.tsx');
const loadAutomation = compile('pages/AutomationPage.tsx');
const loadTrigger = compile('pages/TriggerPage.tsx');
const loadScope = compile('components/ScopeWorkbench.tsx');

async function mount(t, page, overrides, standalone = false) {
  const state = { sessionId: 'one', sourceKind: 'simulation', hasTelemetry: true, canControl: true,
    connection: { mode: page === 'device' ? 'disconnected' : 'connected', hostBridge: 'ready' } };
  const pss = { getState: async () => ({ ...state }), getLatest: async () => null,
    getSamples: async () => batch(0, 0), getSettings: async () => null, getDevices: async () => [],
    getReplayFiles: async () => [], getTriggerStatus: async () => ({ status: 'idle' }),
    getTriggerConfig: async () => null, ...overrides };
  const timers = new Map();
  let id = 0, rendering;
  const committed = new Map();
  const timer = once => (fn, ms) => { timers.set(++id, { fn, ms, once }); return id; };
  const clear = key => timers.delete(key);
  const document = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
  const window = { document, pss, HTMLIFrameElement: class {}, matchMedia: () => ({ matches: true }),
    addEventListener() {}, removeEventListener() {}, localStorage: { getItem: () => null },
    setInterval: timer(false), setTimeout: timer(true), clearInterval: clear, clearTimeout: clear };
  globalThis.window = window;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot({ nodeType: 1, tagName: 'DIV', ownerDocument: document, addEventListener() {} });
  t.after(async () => {
    await act(async () => root.unmount());
    assert.equal(committed.size, 0);
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    assert.equal(timers.size, 0);
  });

  // App -> page -> Archive/SamplePreview or ScopeWorkbench. React owns hook
  // lifetime: navigation unmounts the page, a session change must not.
  // A same-state update can render App without committing it or rendering its children.
  // Publish only committed instances; a child-only render must not erase its parent either.
  const hosts = new Map();
  function host(component) {
    if (!hosts.has(component)) hosts.set(component, props => {
      const frame = { nodes: [], next: null, context: props.context };
      rendering = frame;
      try { component(props); } finally { rendering = undefined; }
      React.useLayoutEffect(() => {
        committed.set(component, frame);
        return () => { committed.delete(component); };
      });
      return frame.next;
    });
    return hosts.get(component);
  }
  const jsx = (type, props, key) => {
    if (props.context) rendering.context = props.context;
    if (typeof type === 'function' && /^(DevicePage|SystemPage|AutomationPage|TriggerPage|ScopePage|ScopeWorkbench|Archive|SamplePreview)$/.test(type.name)) {
      rendering.next = createElement(host(type), { ...props, key });
    }
    rendering.nodes.push({ type, key, ...props });
    return null;
  };
  const common = { react: React, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {} };
  const scope = loadScope({ ...common, './Dropdown': {}, './ScopeChart': {},
    './scopeModel': compile('components/scopeModel.ts')() }, window);
  const pages = loadPages({ ...common, '../components/SessionTools': {}, '../components/RuntimeLog': {},
    '../components/Dropdown': {}, '../components/Dp200Panel': {}, '../components/Dp200AdvancedPanel': {},
    '../components/ScopeWorkbench': scope }, window);
  const automation = loadAutomation({ ...common, '../automation/model': model, '../automation/SequenceEditor': {},
    '../automation/library': { loadLibrary: () => ({ last: 'sweep', saved: {}, files: [] }) }, '../styles/automation.css': {} }, window);
  const trigger = loadTrigger({ ...common, '../components/Dropdown': {}, './triggerRules': compile('pages/triggerRules.ts')(),
    './triggerTrace': compile('pages/triggerTrace.ts')(), '../styles/trigger.css': {} }, window);
  const { App } = loadApp({ ...common, 'react-dom': {}, './styles/global.css': {}, './pages/Dashboard': {},
    './pages/InstrumentPages': pages, './pages/AutomationPage': automation, './pages/TriggerPage': trigger,
    './useDp200Config': { useDp200Config: () => ({}) }, './wavePage': {}, './telemetryHistory': history,
    './latestFromWave': compile('latestFromWave.ts')() }, window, document);
  const open = name => act(async () => committed.get(App).context.openPage(name));
  const find = predicate => {
    for (const [component, frame] of committed) {
      if (component === App) continue;
      const node = frame.nodes.find(predicate);
      if (node) return node;
    }
  };
  if (!standalone) {
    await act(async () => root.render(createElement(host(App))));
    await open(page);
  }
  // Isolated page tests supply explicit, partially refreshed snapshots without App timers.
  const render = props => act(async () => {
    const component = { automation: automation.AutomationPage, trigger: trigger.TriggerPage,
      device: pages.DevicePage, system: pages.SystemPage }[page];
    root.render(createElement(host(component), { context: props }));
  });
  return { state, pss, open, render, get context() { return committed.get(App).context; },
    tick: () => act(async () => {
      for (const [key, item] of [...timers]) if (item.ms === 1000 && timers.has(key)) {
        if (item.once) timers.delete(key);
        item.fn();
      }
    }),
    find,
    input: label => find(n => n.ariaLabel === label || n.label === label),
    button: label => find(n => n.type === 'button' && [n.children].flat().join('') === label),
  };
}

const rejected = async () => { throw Error('temporary failure'); };
const change = (app, label, value) => act(async () => app.input(label).onChange(value));
const click = (app, label) => act(async () => { app.button(label).onClick(); });

test('automation: first load locked; status failure retains 2 V, never submits placeholder 5 V', async t => {
  const calls = [], pending = Promise.withResolvers();
  const app = await mount(t, 'automation', { getAutomation: () => pending.promise,
    runAutomation: async (...args) => { calls.push(args); return { ok: false }; } });
  const locked = () => app.find(n => n.type === 'fieldset').disabled;
  assert.ok(locked());
  await click(app, '运行扫描');
  await act(async () => pending.reject(Error('initial failure')));
  assert.ok(locked());
  app.pss.getAutomation = async only => ({ available: true, programs: only ? null : programs });
  await app.tick();
  assert.equal(app.input('终止 V').value, '2');
  const recover = app.pss.getAutomation;
  app.pss.getAutomation = async () => ({ available: true, programs: null });
  await act(async () => app.context.refresh());
  assert.ok(app.button('运行扫描').disabled);
  assert.equal(app.input('终止 V').value, '2');
  app.pss.getAutomation = recover;
  await app.tick();
  app.pss.getAutomation = rejected;
  await app.tick();
  assert.equal(app.input('终止 V').value, '2');
  assert.equal(locked(), false);
  assert.ok(app.button('运行扫描').disabled);
  await click(app, '运行扫描');
  assert.deepEqual(calls, []);
  await act(async () => app.input('每点停留 s').change('3'));
  app.pss.getAutomation = recover;
  await app.tick();
  assert.equal(app.button('运行扫描').disabled, false);
  await click(app, '运行扫描');
  assert.deepEqual(calls, [['sweep', 'one', { ...programs.sweep, dwellSeconds: 3 }]]);
  const next = Promise.withResolvers();
  const oldRun = app.button('运行扫描').onClick;
  app.state.connection = { ...app.state.connection, deviceName: '目标 B' };
  app.pss.getAutomation = () => next.promise;
  app.state.sessionId = 'two';
  await app.tick();
  assert.equal(app.input('每点停留 s').value, '3');
  assert.ok(app.button('运行扫描').disabled);
  await click(app, '运行扫描');
  await act(async () => next.resolve({ available: true, programs }));
  assert.equal(app.input('每点停留 s').value, '3');
  assert.equal(app.button('沿用此草稿'), undefined);
  assert.ok(app.find(n => n.role === 'status' && [n.children].flat().join('').includes('应用到目标 B')));
  await act(async () => oldRun());
  assert.equal(calls.length, 1);
  assert.equal(app.button('运行扫描').disabled, false);
  await click(app, '运行扫描');
  assert.deepEqual(calls[1], ['sweep', 'two', { ...programs.sweep, dwellSeconds: 3 }]);
});

test('device: failed discovery and busy scan preserve B; removed B never redirects to A', async t => {
  const devices = [{ address: 'A' }, { address: 'B' }];
  const calls = [], pending = Promise.withResolvers();
  const app = await mount(t, 'device', { getDevices: rejected, scanDevices: () => pending.promise,
    connectDevice: async address => { calls.push(address); return { ok: false }; } });
  const address = () => app.input('已发现的设备').value;
  await click(app, '连接');
  app.pss.getDevices = async () => devices;
  await app.tick();
  await change(app, '已发现的设备', 'B');
  app.pss.getDevices = rejected;
  await app.tick();
  assert.equal(address(), 'B');
  assert.ok(app.button('连接').disabled);
  await click(app, '连接');
  assert.deepEqual(calls, []);
  app.pss.getDevices = async () => devices;
  await app.tick();
  await click(app, '扫描设备');
  assert.equal(address(), 'B');
  assert.ok(app.button('连接').disabled);
  await act(async () => pending.resolve({ ok: false }));
  assert.equal(address(), 'B');
  await click(app, '连接');
  assert.deepEqual(calls, ['B']);
  app.state.connection = { ...app.state.connection, mode: 'connected' };
  app.state.sessionId = 'connected-B';
  await app.tick();
  assert.equal(address(), 'B');
  assert.ok(app.button('连接').disabled);
  const discovery = Promise.withResolvers();
  app.pss.getDevices = () => discovery.promise;
  app.state.connection = { ...app.state.connection, mode: 'disconnected' };
  app.state.sessionId = 'none';
  await app.tick();
  assert.ok(app.button('连接').disabled);
  await click(app, '连接');
  assert.deepEqual(calls, ['B']);
  await act(async () => discovery.resolve(devices));
  assert.equal(address(), 'B');
  assert.equal(app.button('连接').disabled, false);
  app.pss.getDevices = async () => devices.slice(0, 1);
  await app.tick();
  assert.equal(address(), '');
  assert.ok(app.button('连接').disabled);
});

for (const page of ['device', 'scope']) test(page + ': replay must match a current list; retry preserves B.csv', async t => {
  const files = [{ fileName: 'A.csv' }, { fileName: 'B.csv' }];
  const calls = [];
  const app = await mount(t, page, { getReplayFiles: rejected,
    startReplay: async name => { calls.push(name); return { ok: false }; } });
  const action = page === 'device' ? '开始回放' : '回放';
  const file = () => app.input('录制文件').value;
  assert.ok(app.button(action).disabled);
  await click(app, action);
  app.pss.getReplayFiles = async () => files;
  await app.tick();
  await change(app, '录制文件', 'B.csv');
  app.pss.getReplayFiles = rejected;
  await act(async () => app.context.refresh());
  assert.equal(file(), 'B.csv');
  assert.ok(app.button(action).disabled);
  await click(app, action);
  assert.deepEqual(calls, []);
  app.pss.getReplayFiles = async () => files;
  await app.tick();
  assert.equal(file(), 'B.csv');
  await click(app, action);
  assert.deepEqual(calls, ['B.csv']);
  app.state.isReplaying = true;
  await app.tick();
  assert.equal(file(), 'B.csv');
  const pending = Promise.withResolvers();
  app.pss.getReplayFiles = () => pending.promise;
  app.state.isReplaying = false;
  await app.tick();
  assert.ok(app.button(action).disabled);
  await click(app, action);
  assert.deepEqual(calls, ['B.csv']);
  await act(async () => pending.resolve(files));
  assert.equal(file(), 'B.csv');
  assert.equal(app.button(action).disabled, false);
  app.pss.getReplayFiles = async () => files.slice(0, 1);
  await act(async () => app.context.refresh());
  assert.equal(file(), '');
  assert.ok(app.button(action).disabled);
  app.state.sessionId = 'new';
  await app.tick();
  assert.equal(file(), '');
  assert.ok(app.button(action).disabled);
});

test('system: no placeholder save; retain draft through rejection, then follow confirmed readback', async t => {
  const settings = { meterIndex: 1, waveIndex: 1 };
  const pending = Promise.withResolvers(), calls = [];
  const app = await mount(t, 'system', { getSettings: rejected,
    updateRefresh: async (...args) => { calls.push(args); return pending.promise; } });
  const wave = () => app.input('波形采样率');
  assert.ok(wave().disabled);
  await click(app, '应用设置');
  app.pss.getSettings = async () => ({ ...settings });
  await app.tick();
  assert.equal(wave().disabled, false);
  assert.equal(wave().value, '1');
  await change(app, '波形采样率', '2');
  await click(app, '应用设置');
  assert.equal(wave().value, '2');
  await act(async () => pending.resolve({ ok: false }));
  assert.equal(wave().value, '2');
  app.pss.getSettings = async () => null;
  await act(async () => app.context.refresh());
  assert.equal(app.input('仪表刷新').value, '1');
  assert.ok(app.button('应用设置').disabled);
  app.pss.getSettings = rejected;
  await app.tick();
  assert.equal(wave().value, '2');
  assert.ok(app.button('应用设置').disabled);
  await click(app, '应用设置');
  assert.deepEqual(calls, [[1, 2]]);
  app.pss.getSettings = async () => ({ ...settings });
  await app.tick();
  app.pss.updateRefresh = async (...args) => { calls.push(args); settings.waveIndex = args[1]; return { ok: true }; };
  await click(app, '应用设置');
  assert.deepEqual(calls, [[1, 2], [1, 2]]);
  settings.waveIndex = 1;
  await act(async () => app.context.refresh());
  assert.equal(wave().value, '1');
  await change(app, '波形采样率', '2');
  const next = Promise.withResolvers();
  app.pss.getSettings = () => next.promise;
  app.state.sessionId = 'two';
  await app.tick();
  assert.equal(wave().value, '2');
  assert.ok(app.button('应用设置').disabled);
  await click(app, '应用设置');
  assert.equal(calls.length, 2);
  await act(async () => next.resolve({ meterIndex: 0, waveIndex: 1 }));
  assert.equal(wave().value, '2');
  assert.equal(app.input('仪表刷新').value, '0');
  await click(app, '应用设置');
  assert.deepEqual(calls[2], [0, 2]);
});

for (const page of ['device', 'scope']) test(page + ': replay respects host conflicts without blocking stop', async t => {
  const calls = [];
  const app = await mount(t, page, { getReplayFiles: async () => [{ fileName: 'A.csv' }],
    startReplay: async name => { calls.push(name); return { ok: false }; },
    stopReplay: async () => { calls.push('stop'); return { ok: false }; } });
  const action = page === 'device' ? '开始回放' : '回放';
  const initial = app.state.connection;
  for (const patch of [{ recording: true }, { isAutomationRunning: true }, { isScanning: true },
    { isBusy: true }, { connection: { ...initial, mode: 'connecting' } }]) {
    Object.assign(app.state, patch);
    await app.tick();
    assert.ok(app.button(action).disabled, JSON.stringify(patch));
    await click(app, action);
    Object.assign(app.state, { recording: false, isAutomationRunning: false, isScanning: false,
      isBusy: false, connection: initial });
    await app.tick();
    assert.equal(app.button(action).disabled, false);
  }
  assert.deepEqual(calls, []);
  app.state.isReplaying = true;
  app.pss.getReplayFiles = rejected;
  await app.tick();
  const stop = page === 'device' ? '停止回放' : '停止';
  assert.equal(app.button(stop).disabled, false);
  await click(app, stop);
  assert.deepEqual(calls, ['stop']);
});

for (const first of ['config', 'status']) test('trigger: keep draft, require both fresh reads (' + first + ' first)', async t => {
  const config = { matchMode: 'All', preTriggerSeconds: 1, postTriggerSeconds: 2, singleShot: true, autoSave: false,
    conditions: [{ signal: 'Current', comparison: 'GreaterThan', threshold: 2, upperThreshold: 0, durationMilliseconds: 100, enabled: true }] };
  const status = { status: 'idle', canArm: true };
  const calls = [];
  const app = await mount(t, 'trigger', { getTriggerConfig: async () => config, getTriggerStatus: async () => status,
    getTriggerCaptures: async () => [], armTrigger: async enabled => { calls.push(enabled); return { ok: false }; },
    saveTriggerConfig: async value => { calls.push(value); return { ok: false }; } });
  const editor = () => app.find(n => n.type?.name === 'RuleEditor');
  const draft = { ...config, preTriggerSeconds: 5 };
  await act(async () => editor().update(draft));
  assert.equal(app.button('保存规则').disabled, false);
  const later = Promise.withResolvers();
  if (first === 'config') app.pss.getTriggerStatus = () => later.promise;
  else app.pss.getTriggerConfig = () => later.promise;
  app.state.sessionId = 'two';
  await app.tick();
  assert.deepEqual(editor().draft, draft);
  assert.ok(app.button('保存规则').disabled);
  assert.ok(app.button('启用触发').disabled);
  assert.equal(app.button('沿用此草稿'), undefined);
  await click(app, '保存规则');
  await click(app, '启用触发');
  await act(async () => later.resolve(first === 'config' ? status : config));
  assert.ok(app.find(n => n.role === 'status' && String(n.children).includes('已沿用上一会话的草稿')));
  assert.deepEqual(calls, []);
  assert.equal(app.button('保存规则').disabled, false);
  assert.ok(app.button('启用触发').disabled);
  await click(app, '保存规则');
  assert.deepEqual(calls, [draft]);
  app.pss.getTriggerConfig = async () => draft;
  await act(async () => app.context.refresh());
  assert.equal(app.button('启用触发').disabled, false);
  await click(app, '启用触发');
  assert.deepEqual(calls, [draft, true]);
});

test('trigger: transient failure keeps selection and preview key; only fresh archive can save CSV', async t => {
  const captures = ['A', 'B'].map(id => ({ id, sampleCount: 2, triggeredAt: 0 }));
  const calls = [], reads = [];
  const app = await mount(t, 'trigger', { getTriggerCaptures: rejected,
    getTriggerSamples: async id => {
      reads.push(id);
      return { captureId: id, total: 2, samples: batch(0, 2).samples, nextCursor: 2 };
    },
    saveTriggerCapture: async id => { calls.push(id); return { ok: true }; } });
  // Waveform also receives capture, but the identity under test belongs to SamplePreview.
  const selected = () => app.find(n => n.type?.name === 'SamplePreview');
  assert.equal(selected(), undefined);
  app.pss.getTriggerCaptures = async () => captures;
  await app.tick();
  assert.equal(selected().capture.id, 'A');
  await act(async () => app.find(n => n.key === 'B').onClick());
  const key = selected().key;
  assert.equal(key, 'B:2:false');
  assert.equal(selected().capture.id, 'B');
  app.pss.getTriggerCaptures = rejected;
  await app.tick();
  assert.equal(selected().key, key);
  assert.ok(app.button('保存 CSV').disabled);
  await click(app, '保存 CSV');
  assert.deepEqual(calls, []);
  app.pss.getTriggerCaptures = async () => captures;
  await app.tick();
  assert.equal(selected().key, key);
  await click(app, '保存 CSV');
  assert.deepEqual(calls, ['B']);
  assert.equal(selected().key, key);
  assert.deepEqual(reads, ['A', 'B'], 'failure, recovery and confirmation must not restart the preview');
  app.pss.getTriggerCaptures = async () => [];
  await app.tick();
  assert.equal(selected(), undefined);
  assert.equal(app.find(n => n.capture), undefined);
});

test('device component: discovery and replay lists independently renew the selected targets', async t => {
  const app = await mount(t, 'device', {}, true);
  const devices = ['A', 'B'].map(address => ({ address }));
  const replayFiles = ['A.csv', 'B.csv'].map(fileName => ({ fileName }));
  const context = { visit: {}, hostAvailable: true, busyAction: null, dp200: {}, runAction: assert.fail,
    snapshot: { state: app.state, devices, replayFiles }, pageReady: { devices: true, replayFiles: true } };
  await app.render(context);
  await change(app, '已发现的设备', 'B');
  await change(app, '录制文件', 'B.csv');
  context.visit = {};
  context.pageReady = { devices: false, replayFiles: false };
  await app.render({ ...context, snapshot: { state: app.state, devices: [], replayFiles: [] } });
  await click(app, '连接');
  await click(app, '开始回放');
  context.pageReady.devices = true;
  await app.render({ ...context });
  assert.equal(app.input('已发现的设备').value, 'B');
  assert.equal(app.button('连接').disabled, false);
  assert.ok(app.button('开始回放').disabled);
  context.pageReady.replayFiles = true;
  await app.render({ ...context, snapshot: { ...context.snapshot, devices: devices.slice(0, 1) } });
  assert.equal(app.input('已发现的设备').value, '');
  assert.ok(app.button('连接').disabled);
  assert.equal(app.input('录制文件').value, 'B.csv');
  assert.equal(app.button('开始回放').disabled, false);
});

test('system component: an edited meter keeps its value but cannot submit an old wave index', async t => {
  const calls = [];
  const app = await mount(t, 'system', { updateRefresh: (...args) => calls.push(args) }, true);
  const context = { visit: {}, hostAvailable: true, busyAction: null, runAction: (_, action) => action(),
    snapshot: { state: app.state, settings: { meterIndex: 1, waveIndex: 0 } }, pageReady: { settings: true } };
  await app.render(context);
  await change(app, '仪表刷新', '2');
  context.visit = {};
  await app.render({ ...context, pageReady: { settings: false } });
  await click(app, '应用设置');
  assert.deepEqual(calls, []);
  await app.render({ ...context, snapshot: { state: app.state, settings: { meterIndex: 0, waveIndex: 1 } } });
  await click(app, '应用设置');
  assert.deepEqual(calls, [[2, 1]]);
});

test('automation component: late managed import cannot replace a draft; carry-over notice is per program', async t => {
  const pending = Promise.withResolvers();
  const app = await mount(t, 'automation', { readManagedSequence: () => pending.promise }, true);
  const context = { visit: {}, hostAvailable: true, canControl: true, busyAction: null, loading: false,
    runAction: assert.fail, snapshot: { state: { ...app.state, managedSequence: true }, automation: { available: true, programs } } };
  await app.render(context);
  await act(async () => app.input('每点停留 s').change('4'));
  await click(app, '定时');
  await act(async () => app.input('总时长 s').change('27'));
  await click(app, '序列');
  await click(app, '载入示例');
  await click(app, '读取 .NET 序列');
  context.visit = {};
  context.snapshot.state.sessionId = 'two';
  await app.render(context);
  await act(async () => pending.resolve(programs.sequence));
  assert.equal(app.find(n => n.value?.groups)?.value.groups.length, model.example.groups.length);
  const notice = () => app.find(n => n.role === 'status' && String(n.children).includes('已沿用上一会话的草稿'));
  assert.ok(notice());
  assert.equal(app.button('运行序列').disabled, false);
  await click(app, '扫描');
  assert.equal(app.input('每点停留 s').value, '4');
  assert.equal(app.button('运行扫描').disabled, false);
  assert.ok(notice());
  await act(async () => app.input('每点停留 s').change('5'));
  assert.equal(notice(), undefined);
  await click(app, '定时');
  assert.equal(app.input('总时长 s').value, '27');
  assert.equal(app.button('运行定时').disabled, false);
  assert.ok(notice());
});

test('trigger component: carried rules remain editable but cannot arm until confirmed across visits', async t => {
  const app = await mount(t, 'trigger', {}, true);
  const saved = { matchMode: 'All', preTriggerSeconds: 1, postTriggerSeconds: 2, singleShot: true, autoSave: false,
    conditions: [{ signal: 'Current', comparison: 'GreaterThan', threshold: 2, upperThreshold: 0, durationMilliseconds: 100, enabled: true }] };
  const context = { visit: {}, hostAvailable: true, busyAction: null, pageReady: {}, runAction: assert.fail,
    snapshot: { state: app.state, triggerConfig: saved, triggerStatus: { status: 'idle', canArm: true }, captures: [] } };
  const draft = { ...saved, preTriggerSeconds: 7 };
  await app.render(context);
  await act(async () => app.find(n => n.draft).update(draft));
  for (let i = 0; i < 2; i++) {
    await app.render({ ...context, visit: {} });
    assert.equal(app.find(n => n.draft).draft, draft);
    assert.equal(app.button('沿用此草稿'), undefined);
    assert.equal(app.button('保存规则').disabled, false);
    assert.ok(app.button('启用触发').disabled);
    await click(app, '启用触发');
  }
});

test('automation: emergency bypasses pending action; old program cannot authorize the next visit', async t => {
  const calls = [], action = Promise.withResolvers(), reload = Promise.withResolvers();
  const app = await mount(t, 'automation', { getAutomation: async () => ({ available: true, programs }),
    emergencyStop: async session => { calls.push(session); return { ok: true }; } });
  await act(async () => app.input('每点停留 s').change('4'));
  await act(async () => app.context.runAction('pending', () => action.promise));
  assert.equal(app.input('终止 V').value, '2');
  assert.ok(app.button('运行扫描').disabled);
  assert.equal(app.button('紧急关断').disabled, false);
  await click(app, '紧急关断');
  assert.deepEqual(calls, ['one']);
  app.pss.getAutomation = () => reload.promise;
  await act(async () => action.resolve({ ok: false }));
  assert.equal(app.input('每点停留 s').value, '4');
  assert.ok(app.button('运行扫描').disabled);
  await app.open('dashboard');
  assert.equal(app.input('每点停留 s'), undefined);
  assert.equal(app.button('运行扫描'), undefined);
  app.pss.getAutomation = rejected;
  await app.open('automation');
  await act(async () => reload.resolve({ available: true, programs }));
  assert.ok(app.find(n => n.type === 'fieldset').disabled);
  assert.equal(app.context.cachedPrograms, null);
  app.pss.getAutomation = async () => ({ available: true, programs });
  await app.tick();
  assert.equal(app.input('每点停留 s').value, '1');
});
