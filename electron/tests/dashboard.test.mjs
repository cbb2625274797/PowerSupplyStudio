// Offline Dashboard interactions: execute the TSX with an in-memory bridge and hook state.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function compile(name) {
  const url = new URL(`../renderer/src/pages/${name}.tsx`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
    fileName: url.pathname,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  return new vm.Script(`(function(require, exports) {${outputText}\n})`, { filename: url.pathname });
}
const dashboard = compile('Dashboard');
const presets = compile('DashboardPresets');
const protection = compile('DashboardProtection');
const text = node => Array.isArray(node) ? node.map(text).join('') : node?.props ? text(node.props.children) : String(node ?? '');

function mount() {
  const slots = [], calls = [], actions = [], effects = [];
  let cursor, nodes, dirty, pending;
  const react = {
    useRef(value) { return slots[cursor++] ??= { current: value }; },
    useState(value) {
      const slot = react.useRef(value);
      return [slot.current, next => {
        const value = typeof next === 'function' ? next(slot.current) : next;
        if (!Object.is(slot.current, value)) { slot.current = value; dirty = true; }
      }];
    },
    useMemo(fn) { return fn(); },
    useEffect(fn, deps) {
      const slot = react.useRef(null);
      if (!slot.current || deps.some((v, i) => v !== slot.current[i])) effects.push(fn);
      slot.current = deps;
    },
  };
  const jsx = (type, props) => typeof type === 'function' ? type(props) : { type, props };
  const imports = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, '../styles/dashboard.css': {},
    '../components/TelemetryCanvas': { InstrumentGauge: 'gauge', TrendCanvas: 'trend' },
  };
  const pss = {
    async setRecording(enabled) { calls.push(['recording', enabled]); return { ok: true }; },
    async setSetpoint(...args) { calls.push(['setpoint', ...structuredClone(args)]); return { ok: true }; },
    async saveLocalPreset(preset) { calls.push(['save', structuredClone(preset)]); return { ok: true, confirmedPreset: preset }; },
  };
  const sandbox = vm.createContext({ window: { pss } });
  function load(script) {
    const exports = {};
    script.runInContext(sandbox)(name => { assert.ok(Object.hasOwn(imports, name), name); return imports[name]; }, exports);
    return exports;
  }
  imports['./DashboardPresets'] = load(presets);
  imports['./DashboardProtection'] = load(protection);
  const { Dashboard } = load(dashboard);
  const state = {
    connection: { mode: 'connected', hostBridge: 'ready' }, sessionId: 'session-a', hasTelemetry: true, sourceKind: 'hardware',
    controlSurface: 'dp200-dedicated-edit', canControl: false, fault: { active: false }, isBusy: false,
    outputEnabled: true, setpoint: { voltageV: 5, currentLimitA: 1 },
  };
  const settings = { presets: Array.from({ length: 10 }, (_, index) => ({
    index, name: `组${index + 1}`, enabled: index !== 9, voltage: index + 6, current: 1.25,
  })).reverse() };
  const context = {
    snapshot: { state, settings }, pageReady: { settings: true }, dp200: {}, canControl: true, canManualControl: true, hostAvailable: true,
    isPreview: false, busyAction: null, canEmergencyStop: true,
    emergencyStop() { calls.push(['emergency']); },
    setPreviewSetpoint(pair) { calls.push(['preview', structuredClone(pair)]); },
    runAction(label, action, preview) {
      actions.push(label);
      if (context.isPreview) { preview(); return; }
      pending = action().then(result => {
        if (result.ok && result.confirmedPreset) settings.presets = settings.presets.map(p =>
          p.index === result.confirmedPreset.index ? result.confirmedPreset : p);
      });
    },
  };
  const props = { context, telemetry: { mode: 'Cv', energyWh: 0, capacityAh: 1.2346 }, samples: [] };
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node?.props) return;
    nodes.push(node);
    visit(node.props.children);
  }
  function render() {
    dirty = true;
    for (let i = 0; dirty; i++) {
      assert.ok(i < 10, 'render must settle');
      dirty = false; cursor = 0; nodes = [];
      visit(Dashboard(props));
      for (const effect of effects.splice(0)) effect();
    }
  }
  render();
  const find = predicate => {
    const node = nodes.find(predicate);
    assert.ok(node, `missing ${predicate}`);
    return node.props;
  };
  const field = name => find(n => n.props['aria-label']?.startsWith(name));
  const button = name => find(n => n.type === 'button' && text(n) === name);
  const click = item => { assert.ok(!item.disabled); item.onClick(); render(); };
  const edit = (name, value) => { field(name).onChange({ target: { value, checked: value } }); render(); };
  return { context, state, settings, props, pss, calls, actions, render, field, button, click, edit,
    get text() { return text(nodes[0]); }, get gauge() { return find(n => n.type === 'gauge'); },
    get outputSwitch() { return nodes.find(n => n.props.role === 'switch')?.props; },
    get badges() { return nodes.filter(n => n.props.className?.startsWith('status-chip ')).map(n => [text(n), n.props.className]); },
    get labels() { return nodes.map(n => n.props['aria-label']).filter(Boolean); },
    get apply() { return nodes.filter(n => n.props.className === 'local-apply').map(n => n.props); },
    async finish() { await pending; render(); },
  };
}

test('C# OperatingMode, missing readings, zero, three decimals and simulation OPP', () => {
  const h = mount();
  for (const [mode, label] of [['Cv', 'CV · 恒压'], ['Cc', 'CC · 恒流'], ['Off', '关闭'], ['Fault', '故障'], [null, '未知'], ['other', '未知']]) {
    h.props.telemetry.mode = mode;
    h.render();
    assert.ok(h.text.includes(`实测模式 · ${label}`));
  }
  assert.match(h.text, /累计能量0\.000Wh累计容量1\.235Ah/);
  h.props.telemetry = null;
  Object.assign(h.state, { sourceKind: 'simulation', protections: { oppW: 185.5 } });
  h.render();
  assert.match(h.text, /累计能量--Wh累计容量--Ah/);
  assert.match(h.text, /实测模式 · 暂无测量/);
  assert.ok(h.text.includes('过功率185.5 W') || h.field('OPP').value === '185.5');
});

test('ten local slots by index; rename, enable and save without an output or preset-group write', async () => {
  const h = mount();
  assert.equal(h.apply.length, 10);
  assert.match(h.text, /独立于硬件 M0–M9/);
  assert.equal(h.apply[9].disabled, true);
  h.click(h.field('编辑本地预设 10'));
  h.edit('预设名称', '  桌面  ');
  h.edit('预设电压', '9.999'); h.edit('预设电流', '0.125');
  h.edit('启用', true);
  assert.ok(h.apply.every(p => p.disabled));
  assert.deepEqual(h.calls, []);
  const save = h.button('保存本地预设');
  h.click(save); save.onClick();
  await h.finish();
  assert.deepEqual(h.actions, ['保存本地预设 10']);
  assert.deepEqual(h.calls, [['save', { index: 9, name: '桌面', enabled: true, voltage: 9.999, current: 0.125 }]]);
  assert.equal(h.apply[9].disabled, false);
  assert.match(h.apply[9]['aria-label'], /桌面/);
});

test('invalid edits, changed snapshot, cancel and unconfirmed save cannot apply drafts', async () => {
  const h = mount();
  h.click(h.field('编辑本地预设 01'));
  for (const [field, bad, good] of [['预设名称', '  ', '新名称'], ['预设名称', 'x'.repeat(65), '新名称'],
    ['预设电压', '', '0'], ['预设电压', '30.001', '30'], ['预设电流', '0.0001', '1'], ['预设电流', '-1', '10']]) {
    h.edit(field, bad); assert.ok(h.button('保存本地预设').disabled);
    h.edit(field, good); assert.ok(!h.button('保存本地预设').disabled);
  }
  h.pss.saveLocalPreset = async () => ({ ok: false });
  h.click(h.button('保存本地预设'));
  await h.finish();
  assert.equal(h.field('预设名称').value, '新名称');
  h.settings.presets = h.settings.presets.map(p => p.index === 0 ? { ...p, name: '另一名称' } : p);
  h.render();
  assert.ok(h.button('保存本地预设').disabled);
  h.click(h.button('取消'));
  assert.match(h.text, /另一名称/);
  assert.equal(h.actions.length, 1);
  assert.deepEqual(h.calls, []);
});

test('application sends one pair with session and confirmed baseline, never the output flag', async () => {
  for (const outputEnabled of [true, false]) {
    const h = mount();
    h.state.outputEnabled = outputEnabled;
    h.edit('电压设定值', '19');
    const apply = h.apply[0];
    h.click(apply); apply.onClick();
    assert.ok(h.gauge.disabled);
    await h.finish();
    assert.deepEqual(h.calls, [['setpoint', { voltageV: 6, currentLimitA: 1.25 }, 'session-a', h.state.setpoint]]);
    assert.deepEqual(h.actions, ['应用设定值']);
    assert.equal(h.state.outputEnabled, outputEnabled);
  }
});

test('manual safety locks and emergency delegation are independent', () => {
  const h = mount();
  for (const patch of [{ fault: { active: true } }, { isBusy: true }, { isAutomationRunning: true }, { isReplaying: true },
    { hasTelemetry: false }, { sessionId: 'none' }, { outputEnabled: null }, { setpoint: null }, { connection: { mode: 'disconnected' } }]) {
    h.context.snapshot.state = { ...h.state, ...patch };
    h.render();
    assert.ok(h.apply[0].disabled && h.gauge.disabled && h.button('应用').disabled, JSON.stringify(patch));
    h.apply[0].onClick();
  }
  h.context.snapshot.state = h.state;
  h.props.telemetry.mode = 'Fault'; h.render();
  assert.ok(h.apply[0].disabled && h.field('切换输出').disabled);
  h.props.telemetry.mode = 'Cv'; h.context.busyAction = '其他动作'; h.render();
  assert.ok(h.apply[0].disabled && h.field('编辑本地预设 01').disabled);
  h.click(h.button('紧急停止'));
  h.context.canEmergencyStop = false; h.render();
  assert.ok(h.button('紧急停止').disabled);
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.calls, [['emergency']]);
});

test('disabled, excessive precision and hardware live power limits; preview stays local', () => {
  const h = mount();
  h.settings.presets[9].voltage = 30;
  h.settings.presets[9].current = 7;
  h.settings.presets[8].voltage = 1.0001;
  h.render();
  assert.ok(h.apply[0].disabled && h.apply[1].disabled && h.apply[9].disabled);
  h.state.outputEnabled = false; h.render();
  assert.equal(h.apply[0].disabled, false);
  h.context.isPreview = true;
  h.context.previewState = { outputEnabled: true, setpoint: h.state.setpoint };
  h.render();
  assert.ok(h.field('编辑本地预设 01').disabled);
  h.click(h.apply[0]);
  assert.deepEqual(h.calls, [['preview', { voltageV: 30, currentLimitA: 7 }]]);
});

test('restore uses newest confirmed pair only; grip commits its axis and ignores other draft', async () => {
  const h = mount();
  h.edit('电压设定值', '18'); h.edit('电流上限', '2');
  h.state.setpoint = { voltageV: 4, currentLimitA: 0.5 }; h.render();
  assert.equal(h.gauge.voltageDraft, '18');
  h.click(h.button('还原设定'));
  assert.equal(h.gauge.voltageDraft, '4'); assert.equal(h.gauge.currentDraft, '0.5');
  h.edit('电流上限', '3');
  h.gauge.onDragChange({ index: 0, value: '5.250' }); h.render();
  assert.ok(h.apply[0].disabled && h.button('还原设定').disabled);
  assert.deepEqual(h.actions, []);
  h.gauge.onDragChange(null); h.gauge.onCommit(0, 5.25);
  await h.finish();
  assert.deepEqual(h.calls, [['setpoint', { voltageV: 5.25, currentLimitA: 0.5 }, 'session-a', h.state.setpoint]]);
  assert.equal(h.gauge.currentDraft, '3');
});

test('a late result cannot replace new session drafts; failed setpoint is not retried', async () => {
  const h = mount();
  h.click(h.apply[0]);
  h.state.sessionId = 'session-b'; h.state.setpoint = { voltageV: 8, currentLimitA: 2 }; h.render();
  await h.finish();
  assert.equal(h.gauge.voltageDraft, '8');
  h.pss.setSetpoint = async () => ({ ok: false });
  h.click(h.apply[0]); await h.finish();
  assert.match(h.text, /未确认/);
  assert.equal(h.actions.length, 2);
  assert.equal(h.gauge.voltageDraft, '8');
});

function protectionCard() {
  const h = mount();
  h.state.outputEnabled = false;
  const dp = h.context.dp200;
  Object.assign(dp, {
    session: h.state.sessionId, canSaveOffline: true, canRead: true, reading: false, saving: false,
    active: { index: 4, ovpMillivolts: 30500, ocpMilliamps: 7050 },
    presets: { activeIndex: 4, revision: 'presets-a' },
    system: { revision: 'system-a', settings: { overpowerDeciwatts: 2150, overheatCelsius: 80 } },
    async save(change) { h.calls.push(structuredClone(change)); return true; },
  });
  h.render();
  h.key = (code, key, repeat = false) => h.field(code).onKeyDown({ key, repeat, nativeEvent: {}, preventDefault() {} });
  return h;
}

for (const [code, initial, text, patch] of [
  ['OVP', '30.500', '29.015', { index: 4, group: { ovpMillivolts: 29015 } }],
  ['OCP', '7.050', '6.005', { index: 4, group: { ocpMilliamps: 6005 } }],
  ['OPP', '215.0', '154.3', { settings: { overpowerDeciwatts: 1543 } }],
  ['OTP', '80', '68', { settings: { overheatCelsius: 68 } }],
]) {
  test(`${code} edits a draft and submits only its own device field in native units`, async () => {
    const h = protectionCard();
    assert.equal(h.field(code).value, initial);
    h.edit(code, text);
    assert.equal(h.field(code).value, text);
    assert.equal(h.calls.length, 0);
    const save = h.button(`保存 ${code}`);
    assert.equal(save.disabled, false);
    await save.onClick();
    h.render();
    assert.deepEqual(h.calls, [patch]);
    assert.equal(h.field(code).value, initial, 'a draft cannot stand in for a new device snapshot');
    if (code === 'OCP') assert.equal(h.field('OVP').value, '30.500');
  });
}

test('invalid precision, ranges, empty edits and identical values cannot submit by click or Enter', () => {
  const h = protectionCard();
  for (const [code, values] of Object.entries({
    OVP: ['', '30.500', '30.001', '-1', '3e1', '29.9999'], OCP: ['10.001', '0.0001', '7.05'],
    OPP: ['9.9', '215.1', '100.01', '215'], OTP: ['49', '81', '50.5', '80'],
  })) {
    for (const value of values) {
      h.edit(code, value);
      assert.equal(h.button(`保存 ${code}`).disabled, true, `${code} ${value}`);
      h.key(code, 'Enter');
    }
    h.key(code, 'Escape'); h.render();
  }
  assert.equal(h.calls.length, 0);
});

test('live output allows a draft, never trips output or auto-saves on output off; Escape restores the reading', () => {
  const h = protectionCard();
  h.state.outputEnabled = true; h.render();
  assert.equal(h.field('OCP').disabled, false);
  h.edit('OCP', '0');
  assert.match(h.text, /0 不代表关闭保护/);
  assert.match(h.text, /关闭输出后才能保存/);
  assert.equal(h.button('保存 OCP').disabled, true);
  h.key('OCP', 'Enter');
  h.state.outputEnabled = false; h.render();
  assert.equal(h.button('保存 OCP').disabled, false);
  h.key('OCP', 'Escape'); h.render();
  assert.equal(h.field('OCP').value, '7.050');
  assert.equal(h.calls.length, 0);
  assert.equal(h.actions.length, 0);
});

test('Enter and a second click cannot overlap; failed readback shows no invented limit or retry', async () => {
  const h = protectionCard();
  const dp = h.context.dp200;
  let finish;
  dp.save = change => { h.calls.push(structuredClone(change)); return new Promise(resolve => { finish = resolve; }); };
  h.edit('OVP', '30');
  h.key('OVP', 'Enter', true);
  assert.equal(h.calls.length, 0);
  h.key('OVP', 'Enter');
  await h.button('保存 OVP').onClick();
  Object.assign(dp, { active: undefined, presets: null, failed: true, message: '保存未确认，未重试。请核对设备面板并重新读取。' });
  finish(false); await Promise.resolve(); await Promise.resolve(); h.render();
  assert.deepEqual(h.calls, [{ index: 4, group: { ovpMillivolts: 30000 } }]);
  assert.match(h.text, /保存未确认，未重试/);
  assert.match(h.text, /过压-- V/);
  assert.equal(h.field('OTP').value, '80');
});

test('unknown group never defaults to M0; fault, busy, and missing write permission stop submission', () => {
  const h = protectionCard();
  const dp = h.context.dp200;
  dp.presets.activeIndex = null; dp.active = undefined; h.render();
  assert.match(h.text, /过压-- V.*过流-- A/);
  h.edit('OTP', '50');
  h.state.fault.active = true; h.render();
  assert.equal(h.field('OTP').readOnly, true);
  assert.equal(h.button('保存 OTP').disabled, true);
  h.key('OTP', 'Enter');
  h.state.fault.active = false; h.context.busyAction = '紧急关断'; h.render();
  assert.equal(h.button('保存 OTP').disabled, true);
  h.context.busyAction = null; dp.canSaveOffline = false; h.render();
  assert.equal(h.button('保存 OTP').disabled, true);
  h.click(h.button('取消'));
  assert.equal(h.field('OTP').value, '80');
  assert.equal(h.calls.length, 0);
});

test('simulation protection limits render editable OVP/OCP/OPP and submit via setSimulationLimits', async () => {
  const h = mount();
  const simCalls = [];
  h.props.context.hostAvailable = true;
  h.pss.setSimulationLimits = async (sessionId, ovp, ocp, opp) => {
    simCalls.push({ sessionId, ovp, ocp, opp });
    h.state.protections = { ovpV: ovp, ocpA: ocp, oppW: opp, otpC: 60 };
    return { ok: true };
  };
  Object.assign(h.state, {
    sourceKind: 'simulation', controlSurface: 'simulation-generic', canControl: true, hasTelemetry: true,
    sessionId: '0123456789abcdef0123456789abcdef', isReplaying: false, isAutomationRunning: false,
    outputEnabled: true, protections: { ovpV: 31, ocpA: 10.5, oppW: 205, otpC: 60 },
  });
  h.render();
  assert.equal(h.field('OVP').value, '31.000');
  assert.equal(h.field('OCP').value, '10.500');
  assert.equal(h.field('OPP').value, '205.0');
  h.edit('OVP', '22.500');
  await h.button('保存 OVP').onClick();
  h.render();
  assert.deepEqual(simCalls, [{ sessionId: h.state.sessionId, ovp: 22.5, ocp: 10.5, opp: 205 }]);
  assert.equal(h.field('OVP').value, '22.500');
});

function loseRustMeter(h, recording = false) {
  Object.assign(h.state, { rustTools: true, hasTelemetry: false, controlSurface: 'none',
    outputEnabled: null, setpoint: null, recording });
  Object.assign(h.context, { canControl: false, canManualControl: false });
  h.render();
}

test('Rust meter loss replaces the switch and live indicators without discarding a typed draft', () => {
  const h = mount();
  h.state.rustTools = true;
  h.edit('电压设定值', '7.25');
  assert.equal(h.outputSwitch['aria-checked'], true);
  loseRustMeter(h);
  assert.equal(h.outputSwitch, undefined);
  assert.match(h.text, /输出状态未知/);
  assert.match(h.text, /故障状态未知/);
  assert.match(h.text, /等待仪表/);
  assert.doesNotMatch(h.text, /无故障|实时|拖动后松手|准备录制/);
  assert.equal(h.gauge.telemetry, null, 'a stale latest sample cannot drive the gauge');
  assert.ok(h.gauge.disabled && h.button('待机').disabled && h.button('应用').disabled);
  assert.ok(h.button('开始录制').disabled);
  h.state.fault = { active: true, code: 'FAULT' };
  h.render();
  assert.match(h.text, /故障 · FAULT/);
  assert.doesNotMatch(h.text, /故障状态未知/);
  Object.assign(h.state, { fault: null, hasTelemetry: true, controlSurface: 'dp200-dedicated-edit',
    outputEnabled: false, setpoint: { voltageV: 5, currentLimitA: 1 } });
  Object.assign(h.context, { canControl: true, canManualControl: true });
  h.render();
  assert.equal(h.outputSwitch['aria-checked'], false);
  assert.equal(h.field('电压设定值').value, '7.25');
  assert.match(h.text, /无故障/);
  assert.doesNotMatch(h.text, /等待仪表|输出状态未知/);
  assert.deepEqual(h.calls, []);
});

test('Rust meter loss allows stopping an existing recording only on an available, idle UI', async () => {
  const h = mount();
  loseRustMeter(h, true);
  h.context.busyAction = 'busy'; h.render();
  assert.ok(h.button('停止录制').disabled);
  h.context.busyAction = null; h.context.hostAvailable = false; h.render();
  assert.ok(h.button('停止录制').disabled);
  h.context.hostAvailable = true; h.render();
  h.click(h.button('停止录制'));
  await h.finish();
  assert.deepEqual(h.calls, [['recording', false]]);
  assert.deepEqual(h.actions, ['停止录制']);
});

test('recording exception does not extend to invalid sessions, disconnection, .NET, replay or simulation', () => {
  for (const patch of [{ sessionId: 'none' }, { sessionId: null }, { rustTools: false },
    { connection: { mode: 'disconnected' } }, { isReplaying: true }, { sourceKind: 'simulation' }]) {
    const h = mount();
    loseRustMeter(h, true);
    Object.assign(h.state, patch);
    h.render();
    assert.ok(h.button('停止录制').disabled);
    if (!('sessionId' in patch)) assert.ok(h.outputSwitch.disabled);
    assert.deepEqual(h.calls, []);
  }
});

test('last known local presets remain visible but cannot apply or save until refreshed', async () => {
  const h = mount();
  h.context.pageReady.settings = false;
  h.render();
  assert.equal(h.apply.length, 10);
  assert.ok(h.apply.every(p => p.disabled));
  assert.ok(h.field('编辑本地预设 01').disabled);
  h.apply[0].onClick();
  h.field('编辑本地预设 01').onClick();
  h.context.pageReady.settings = true;
  h.render();
  h.click(h.field('编辑本地预设 01'));
  h.edit('预设名称', '本地草稿');
  h.context.pageReady.settings = false;
  h.render();
  assert.ok(h.button('保存本地预设').disabled);
  h.button('保存本地预设').onClick();
  assert.deepEqual(h.calls, []);
  h.context.pageReady.settings = true;
  h.render();
  assert.equal(h.field('预设名称').value, '本地草稿');
  h.click(h.button('保存本地预设'));
  await h.finish();
  assert.deepEqual(h.calls.map(([action, p]) => [action, p.name]), [['save', '本地草稿']]);
});

for (const [flag, label] of [['writeUnconfirmed', '写入未确认'], ['writeVerificationPending', '写入复核中']]) {
  test(flag + ': preserve measurements, no fictitious FAULT, no stale protection values or normal writes', () => {
    const h = protectionCard();
    h.edit('OTP', '65');
    Object.assign(h.state, { [flag]: true, rustTools: true, outputEnabled: true, controlSurface: 'none' });
    h.props.telemetry.voltageV = 23;
    h.render();
    assert.match(h.text, /设备已连接/);
    assert.match(h.text, /实测模式 · CV · 恒压/);
    assert.equal(h.outputSwitch['aria-checked'], true);
    assert.equal(h.gauge.telemetry.voltageV, 23);
    assert.ok(h.badges.some(([name, css]) => name === label + ' · 普通控制锁定' && css.includes('chip-amber')));
    assert.doesNotMatch(h.text, /故障|FAULT|不支持|点击数值编辑|拖动后松手|保存 OTP|M4 · 已读取/);
    assert.match(h.text, /状态待核对/);
    assert.match(h.text, /保护限值暂不可读/);
    assert.match(h.text, /过压-- V.*过温-- °C/);
    assert.ok(!h.labels.some(name => /^(重新读取保护限值|OVP|OCP|OPP|OTP)/.test(name)));
    assert.ok(h.gauge.disabled && h.outputSwitch.disabled && h.button('待机').disabled && h.button('应用').disabled);
    assert.ok(h.apply.every(p => p.disabled));
    h.gauge.onCommit(0, 17); h.apply[0].onClick();
    assert.deepEqual(h.actions, []);
    h.click(h.button('紧急停止'));
    assert.deepEqual(h.calls, [['emergency']]);
  });
}

test('hardware protection and software write lock both remain visible without a configuration snapshot', () => {
  const h = mount();
  Object.assign(h.state, { writeUnconfirmed: true, controlSurface: 'none',
    fault: { active: true, code: 'DP200_PROTECTION', message: '设备过流保护' } });
  h.render();
  assert.ok(h.badges.some(([label, css]) => label === '故障 · 设备保护' && css.includes('chip-red')));
  assert.ok(h.badges.some(([label, css]) => label.includes('写入未确认') && css.includes('chip-amber')));
  assert.match(h.text, /实测模式 · 故障/);
  assert.doesNotMatch(h.text, /不支持|无故障|故障 · FAULT/);
  h.state.fault = null;
  h.render();
  assert.match(h.text, /状态待核对/);
  assert.doesNotMatch(h.text, /不支持|故障/);
  h.props.telemetry.mode = 'Fault'; h.render();
  assert.match(h.text, /故障 · 已触发/);
  assert.match(h.text, /写入未确认/);
});
