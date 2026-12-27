// Offline interaction tests for the actual advanced panel with an in-memory DP200 bridge only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const filename = fileURLToPath(new URL('../renderer/src/components/Dp200AdvancedPanel.tsx', import.meta.url));
const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
  fileName: filename,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

const SESSION = 'offline-session';
const DETAILS = {
  model: 'DP200', deviceType: 257, hardwareVersionRaw: 12, firmwareVersionRaw: 24, firmwareCount: 1,
  runFlag: 160, year: 25, month: 3, day: 9, bootVersion: 1, appVersion: 2, serialNumber: '******ABCD',
  transport: 'USB HID', sdkVersion: '1.1.0', channelState: 0, droppedSamples: 4, fullMetadata: true,
  supportsPresetSelection: true, supportsBluetoothName: true, supportsStatisticsClear: true,
  supportsFullDeviceDetails: true, supportsChannelState: true, supportsDroppedSamples: true,
};

function mount({ session = SESSION, state = {}, latest = { workSeconds: 3661 }, details = DETAILS } = {}) {
  const calls = [];
  const actions = [];
  const slots = [];
  let cursor = 0, dirty = true, effectQueue = [];
  const context = {
    snapshot: {
      state: {
        sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit', isReplaying: false,
        hasTelemetry: true, outputEnabled: false, fault: null, isAutomationRunning: false, ...state,
      },
      latest,
    },
    dp200: { session, initialized: true, canRead: true },
    busyAction: null,
    runAction(label, action) {
      calls.push(['action', label]);
      const promise = action();
      actions.push(promise);
      return promise;
    },
  };
  const detailsData = details;
  const pss = {
    detailsError: null,
    details: null,
    nameError: null,
    name: null,
    saveNameError: null,
    savedName: null,
    clearError: null,
    clearResult: null,
    async readDp200Details(id) {
      calls.push(['details', id]);
      if (this.detailsError) throw this.detailsError;
      return this.details ?? { sessionId: id, details: detailsData };
    },
    async readDp200BluetoothName(id) {
      calls.push(['name', id]);
      if (this.nameError) throw this.nameError;
      return this.name ?? { sessionId: id, revision: 'name-rev-1', name: 'DP200' };
    },
    async saveDp200BluetoothName(id, revision, name) {
      calls.push(['saveName', id, revision, name]);
      if (this.saveNameError) throw this.saveNameError;
      const saved = this.savedName ?? { sessionId: id, revision: 'name-rev-2', name };
      this.name = saved;
      return saved;
    },
    async clearDp200Statistics(id) {
      calls.push(['clear', id]);
      if (this.clearError) throw this.clearError;
      return this.clearResult ?? { ok: true, message: '设备已清除统计。' };
    },
  };
  const react = {
    useRef(initial) {
      const i = cursor++;
      return slots[i] ??= { current: initial };
    },
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], next => {
        const value = typeof next === 'function' ? next(slots[i]) : next;
        if (!Object.is(value, slots[i])) { slots[i] = value; dirty = true; }
      }];
    },
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = slots[i];
      if (!previous || previous.deps.length !== deps.length || deps.some((value, index) => !Object.is(value, previous.deps[index]))) {
        slots[i] = { deps };
        effectQueue.push(fn);
      }
    },
  };
  react.useLayoutEffect = react.useEffect;
  const jsx = (type, props) => ({ type, props });
  const imports = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' }, 'lucide-react': {},
  };
  const exports = {};
  const sandbox = vm.createContext({ window: { pss }, exports, require(name) {
    assert.ok(Object.hasOwn(imports, name), `unexpected offline import: ${name}`);
    return imports[name];
  } });
  vm.runInContext(outputText, sandbox, { filename });

  const text = node => Array.isArray(node) ? node.map(text).join('')
    : node?.props ? text(node.props.children) : typeof node === 'boolean' || node == null ? '' : String(node);

  let tree;
  function render() {
    cursor = 0;
    tree = exports.Dp200AdvancedPanel({ context });
    for (const fn of effectQueue.splice(0)) fn();
    return tree;
  }
  function flush() {
    for (let pass = 0; dirty && pass < 50; pass += 1) {
      dirty = false;
      render();
    }
    render();
  }
  async function settle() {
    for (let turn = 0; turn < 20; turn += 1) {
      flush();
      await Promise.resolve();
      await Promise.resolve();
    }
    flush();
  }
  function nodes() {
    const found = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      if (node.props) found.push(node);
      visit(node.props?.children);
    }
    visit(render());
    return found;
  }
  function hasText(fragment) {
    return nodes().some(node => text(node).includes(fragment));
  }
  function button(label) {
    const match = nodes().find(node => node.type === 'button' && text(node) === label);
    assert.ok(match, `missing button ${label}`);
    return match.props;
  }
  function hasButton(label) {
    return nodes().some(node => node.type === 'button' && text(node) === label);
  }
  function input() {
    const label = nodes().find(node => node.type === 'label' && text(node).startsWith('设备蓝牙名称'));
    assert.ok(label, 'missing Bluetooth name field');
    function find(node) {
      if (Array.isArray(node)) return node.map(find).find(Boolean);
      if (!node || typeof node !== 'object') return null;
      if (node.type === 'input') return node.props;
      return find(node.props?.children);
    }
    return find(label.props.children);
  }
  return {
    calls, actions, pss,
    hasText, hasButton, button, input,
    async settle() { await settle(); },
    flush() { flush(); },
    setConfig(patch) { Object.assign(context.dp200, patch); dirty = true; flush(); },
    setState(patch) {
      context.snapshot.state = { ...context.snapshot.state, ...patch };
      dirty = true; flush();
    },
    setSession(value) { context.dp200.session = value; dirty = true; flush(); },
    setBusy(value) { context.busyAction = value; dirty = true; flush(); },
    edit(value) {
      input().onChange({ target: { value } });
      dirty = true; flush();
    },
    async click(label) {
      const control = button(label);
      assert.ok(!control.disabled, `disabled button ${label}`);
      const result = control.onClick();
      flush();
      await settle();
      return result;
    },
  };
}

test('details, accumulated time and Bluetooth name load together; statistics clear is gated', async () => {
  const ui = mount();
  await ui.settle();
  assert.deepEqual(ui.calls, [['details', SESSION], ['name', SESSION]]);
  assert.ok(ui.hasText('USB HID · 已读取'));
  assert.ok(ui.hasText('1h 01m 01s'));
  assert.ok(ui.hasText('******ABCD'));
  assert.ok(ui.hasText('DP200 · USB HID'));
  assert.ok(ui.hasText('监控丢弃样本'));
  assert.ok(ui.hasText('4'));
  const clear = ui.button('清除统计');
  assert.ok(!clear.disabled);
  await ui.click('清除统计');
  assert.deepEqual(ui.calls.filter(call => call[0] === 'clear'), [['clear', SESSION]]);
  assert.deepEqual(ui.calls.filter(call => call[0] === 'action'), [['action', '清除统计']]);
  assert.equal(ui.actions.length, 1);

  for (const patch of [
    { outputEnabled: true },
    { outputEnabled: false, fault: { active: true } },
    { outputEnabled: false, fault: null, isAutomationRunning: true },
    { outputEnabled: null },
  ]) {
    ui.setState(patch);
    assert.equal(ui.button('清除统计').disabled, true, JSON.stringify(patch));
  }
  ui.setState({ outputEnabled: false, fault: null, isAutomationRunning: false });
  ui.setBusy('other');
  assert.equal(ui.button('清除统计').disabled, true);
  ui.setBusy(null);
  assert.ok(!ui.button('清除统计').disabled);
  assert.equal(ui.calls.filter(call => call[0] === 'details').length, 1, 'status changes never reread the device');
});

test('BLE details show partial metadata and hide Bluetooth rename', async () => {
  const ble = {
    ...DETAILS, transport: 'BLE', sdkVersion: null, bootVersion: null, appVersion: null, channelState: null,
    droppedSamples: null, fullMetadata: false, supportsPresetSelection: false, supportsBluetoothName: false,
    supportsFullDeviceDetails: false, supportsChannelState: false, supportsDroppedSamples: false,
  };
  const ui = mount({ details: ble });
  await ui.settle();
  assert.deepEqual(ui.calls, [['details', SESSION]]);
  assert.ok(ui.hasText('BLE · 已读取基础信息'));
  assert.ok(ui.hasText('当前连接不支持读取或修改蓝牙名称，请使用 USB HID 连接。'));
  assert.ok(ui.hasText('当前蓝牙通道仅提供基础信息'));
  assert.ok(ui.hasText('257 · 0x0101'));
  assert.ok(ui.hasText('160 · 0xA0'));
  assert.ok(ui.hasText('25 / 03 / 09'));
  for (const label of ['本机 SDK 版本', '通道状态原值', '监控丢弃样本', '--']) assert.equal(ui.hasText(label), false);
  assert.equal(ui.hasButton('保存蓝牙名称'), false);
  assert.equal(ui.hasButton('清除统计'), true);
  assert.ok(!ui.button('清除统计').disabled, 'BLE session can clear statistics while output is off');
});

test('Bluetooth name validates printable ASCII, requires a baseline and adopts the confirmed readback', async () => {
  const ui = mount();
  await ui.settle();
  assert.equal(ui.input().value, 'DP200');
  assert.equal(ui.button('保存蓝牙名称').disabled, true, 'unchanged name cannot be saved');

  ui.edit('中文');
  await ui.click('保存蓝牙名称');
  assert.ok(ui.hasText('蓝牙名称须为 1–19 个可打印 ASCII 字符。'));
  assert.equal(ui.calls.filter(call => call[0] === 'saveName').length, 0);
  assert.equal(ui.input().value, '中文');

  ui.edit('');
  assert.equal(ui.input()['aria-invalid'], true);
  assert.equal(ui.button('保存蓝牙名称').disabled, true);
  ui.edit('A'.repeat(20));
  assert.equal(ui.input()['aria-invalid'], true);
  assert.equal(ui.button('保存蓝牙名称').disabled, true);

  ui.edit('  DP200-B  ');
  await ui.click('保存蓝牙名称');
  assert.deepEqual(ui.calls.filter(call => call[0] === 'saveName'),
    [['saveName', SESSION, 'name-rev-1', 'DP200-B']]);
  assert.ok(ui.hasText('蓝牙名称已回读确认。'));
  assert.equal(ui.input().value, 'DP200-B');
  assert.equal(ui.button('保存蓝牙名称').disabled, true, 'confirmed readback matches the input');

  ui.pss.name = { sessionId: SESSION, revision: 'name-rev-3', name: 'DP200-2' };
  await ui.click('重新读取名称');
  assert.equal(ui.input().value, 'DP200-2');
  assert.equal(ui.calls.filter(call => call[0] === 'name').length, 2);

  ui.pss.saveNameError = new Error('offline');
  ui.edit('DP200-C');
  await ui.click('保存蓝牙名称');
  assert.ok(ui.hasText('蓝牙名称保存未确认，请重新读取并核对设备。'));
  assert.equal(ui.input().disabled, true, 'failed save discards the baseline until reread');
  assert.equal(ui.button('保存蓝牙名称').disabled, true);
});

test('details or Bluetooth name read failures are shown and only explicit refresh retries', async () => {
  const ui = mount();
  ui.pss.detailsError = new Error('offline');
  await ui.settle();
  assert.deepEqual(ui.calls, [['details', SESSION]]);
  assert.ok(ui.hasText('设备信息读取失败，请重新连接后再试。'));
  assert.equal(ui.hasButton('清除统计'), false);
  await ui.settle();
  assert.equal(ui.calls.length, 1, 'status renders never retry the read');

  ui.pss.detailsError = null;
  ui.pss.nameError = new Error('offline');
  await ui.click('刷新信息');
  assert.deepEqual(ui.calls, [['details', SESSION], ['details', SESSION], ['name', SESSION]]);
  assert.ok(ui.hasText('蓝牙名称读取失败，请重新连接后再试。'));
  assert.ok(ui.hasText('******ABCD'));
  assert.equal(ui.input().disabled, true, 'no baseline means the Bluetooth name cannot be saved');
});

test('first read waits for telemetry, configuration and an idle host', async () => {
  const ui = mount({ state: { hasTelemetry: false, isBusy: true } });
  ui.setConfig({ initialized: false, canRead: false });
  await ui.settle();
  assert.ok(ui.hasText('等待仪表数据'));
  ui.setState({ hasTelemetry: true, isBusy: false });
  await ui.settle();
  assert.equal(ui.calls.length, 0);
  assert.ok(ui.button('刷新信息').disabled);
  ui.setConfig({ initialized: true, canRead: true });
  await ui.settle();
  ui.setState({ isBusy: true });
  await ui.settle();
  ui.setState({ isBusy: false });
  await ui.settle();
  assert.deepEqual(ui.calls, [['details', SESSION], ['name', SESSION]]);
});

test('failed refresh marks retained data stale and disables writes until a fresh read', async () => {
  const ui = mount({ latest: { workSeconds: 538522 } });
  await ui.settle();
  assert.ok(ui.hasText('149h 35m 22s'));
  assert.ok(ui.hasText('538522 s'));
  ui.edit('test');
  ui.pss.detailsError = new Error('offline');
  await ui.click('刷新信息');
  assert.ok(ui.hasText('上次读数'));
  assert.ok(ui.hasText('******ABCD'));
  assert.ok(ui.button('清除统计').disabled);
  assert.ok(ui.button('保存蓝牙名称').disabled);
  ui.pss.detailsError = null;
  await ui.click('刷新信息');
  assert.equal(ui.hasText('上次读数'), false);
  assert.ok(!ui.button('清除统计').disabled);
});

test('late identity reply cannot replace the next session or trigger a name read', async () => {
  const ui = mount();
  let release;
  ui.pss.details = new Promise(resolve => { release = resolve; });
  await ui.settle();
  ui.pss.details = null;
  ui.setSession('next');
  await ui.settle();
  release({ sessionId: SESSION, details: DETAILS });
  await ui.settle();
  assert.deepEqual(ui.calls, [['details', SESSION], ['details', 'next'], ['name', 'next']]);
  assert.ok(ui.hasText('USB HID · 已读取完整信息'));
});

test('session boundaries and offline states never call the device', async () => {
  const ui = mount({ session: null, state: { outputEnabled: null } });
  await ui.settle();
  assert.equal(ui.calls.length, 0);
  assert.ok(ui.hasText('连接并采集 DP200 后可读取设备信息、蓝牙名称和累计统计清零。'));

  const preview = mount({ state: { sourceKind: 'simulation', controlSurface: 'simulation-generic' } });
  await preview.settle();
  assert.equal(preview.calls.length, 0);
  assert.ok(preview.hasText('连接并采集 DP200 后可读取设备信息、蓝牙名称和累计统计清零。'));
  assert.equal(preview.hasButton('清除统计'), false);
});

const gap = { rustTools: true, hasTelemetry: false, controlSurface: 'none' };
const recovered = { hasTelemetry: true, controlSurface: 'dp200-dedicated-edit' };

test('Rust meter gaps preserve the name draft and disable maintenance without rereading', async () => {
  const ui = mount({ state: { rustTools: true } });
  await ui.settle();
  ui.edit('Unsaved');
  const stale = ['清除统计', '保存蓝牙名称'].map(label => ui.button(label).onClick);
  for (let cycle = 0; cycle < 3; cycle++) {
    ui.setState(gap);
    await ui.settle();
    assert.ok(ui.hasText('等待仪表数据，暂不可操作'));
    assert.equal(ui.hasText('USB HID · 已读取'), false);
    assert.equal(ui.hasText('1h 01m 01s'), false);
    assert.ok(ui.input().disabled);
    for (const click of stale) click();
    for (const label of ['刷新信息', '清除统计', '重新读取名称', '保存蓝牙名称']) {
      assert.ok(ui.button(label).disabled);
      ui.button(label).onClick();
    }
    ui.setState(recovered);
    await ui.settle();
    assert.equal(ui.input().value, 'Unsaved');
    assert.ok(!ui.button('保存蓝牙名称').disabled);
    assert.deepEqual(ui.calls, [['details', SESSION], ['name', SESSION]]);
  }
});

test('Rust gap during details read does not start a name transaction on loss or recovery', async () => {
  const ui = mount({ state: { rustTools: true } });
  let release;
  ui.pss.details = new Promise(resolve => { release = resolve; });
  await ui.settle();
  ui.setState(gap);
  release({ sessionId: SESSION, details: DETAILS });
  await ui.settle();
  ui.setState(recovered);
  await ui.settle();
  assert.deepEqual(ui.calls, [['details', SESSION]]);
  assert.ok(ui.button('保存蓝牙名称').disabled);
});
