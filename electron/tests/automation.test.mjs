// node --test tests/automation.test.mjs · 仅编译本页源码，内存存储、React 与 IPC 均使用替身。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileFunction } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const source = new URL('../renderer/src/', import.meta.url);
function compile(file) {
  const code = ts.transpileModule(readFileSync(new URL(file, source), 'utf8'), { fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const fn = compileFunction(code, ['exports', 'require', 'window']);
  return (imports = {}, window = {}) => {
    const exports = {};
    fn(exports, key => { assert.ok(Object.hasOwn(imports, key), key); return imports[key]; }, window);
    return exports;
  };
}
const model = compile('automation/model.ts')();
const lib = compile('automation/library.ts')({ './model': model });
const editor = compile('automation/SequenceEditor.tsx');
const page = compile('pages/AutomationPage.tsx');
const { program, defaults, example, drafts, duplicate, move, expanded } = model;
const { importSequence, exportSequence, saveLibrary, loadLibrary, remember, emptyLibrary } = lib;
const programs = { ...defaults, sequence: example };
const file = exportSequence(example);
const wpf = JSON.parse(file);
const storage = () => {
  const items = new Map();
  return { getItem: k => items.get(k) ?? null, setItem: (k, v) => items.set(k, v) };
};

test('空白设定保持、显式零、三态输出；不吞掉非法编辑文本或提交编辑标识', () => {
  const draft = drafts(programs).sequence;
  assert.deepEqual(program('sequence', draft, true), example);
  const first = draft.groups[0].steps[0];
  Object.assign(first, { voltage: '  ', current: '0', output: false });
  assert.deepEqual(program('sequence', draft, true).groups[0].steps[0], { name: first.name, voltage: null, current: 0, output: false, dwellSeconds: 2 });
  for (const v of ['-', '1e', '0x10', 'NaN', 'Infinity', '-1', '30.01']) {
    first.voltage = v;
    assert.throws(() => program('sequence', draft, true), /第 1 组第 1 步电压/);
  }
  first.voltage = '5';
  for (const v of ['', ' ', '1e309', '86400.01']) {
    first.dwellSeconds = v;
    assert.throws(() => program('sequence', draft, true), /停留/);
  }
});

test('组与步骤复制拥有独立标识，组内和跨组拖排不改原数组', () => {
  const groups = drafts(programs).sequence.groups;
  const copy = duplicate(groups, 0);
  assert.notEqual(copy[0].id, copy[1].id);
  assert.notEqual(copy[0].steps[0].id, copy[1].steps[0].id);
  const steps = duplicate(copy[1].steps, 0);
  assert.notEqual(steps[0].id, steps[1].id);
  const reversed = move(groups, { group: 0 }, { group: 1 });
  assert.equal(reversed[0], groups[1]);
  const inside = move(groups, { group: 1, step: 0 }, { group: 1, step: 1 });
  assert.equal(inside[1].steps[0].output, false);
  const crossed = move(inside, { group: 0, step: 0 }, { group: 1 });
  assert.deepEqual(crossed.map(g => g.steps.length), [0, 3]);
  assert.deepEqual(groups.map(g => g.steps.length), [1, 2]);
  assert.equal(move(crossed, { group: 1, step: 0 }, { group: 0 }).at(0).steps[0].output, false);
});

test('WPF 循环次数、原始步数和展开上限独立校验', () => {
  const group = { ...example.groups[0], repeatCount: 10000 };
  const sequence = { ...example, groups: [group], loop: true, loopCount: 100 };
  assert.equal(expanded(program('sequence', sequence)), 1000000);
  assert.equal(expanded(program('sequence', { ...sequence, loop: false })), 10000);
  assert.throws(() => program('sequence', { ...sequence, loopCount: 101 }), /展开/);
  for (const count of [0, 1.5, '1', 10001]) {
    assert.throws(() => program('sequence', { ...sequence, loopCount: count }));
    assert.throws(() => program('sequence', { ...sequence, groups: [{ ...group, repeatCount: count }] }));
  }
  assert.throws(() => program('sequence', { ...sequence, groups: Array(1001).fill(group) }), /1000 组/);
  assert.throws(() => program('sequence', { ...sequence, groups: [{ ...group, steps: Array(10001).fill(group.steps[0]) }] }), /原始/);
});

test('扫描方向、同值单点、点数、目标范围和定时边界', () => {
  const sweep = patch => model.sweepPoints(program('sweep', { ...defaults.sweep, ...patch }));
  assert.equal(sweep({ start: 1, stop: 0.7, step: -0.1 }), 4);
  assert.equal(sweep({ stop: 0, step: 0 }), 1);
  assert.equal(sweep({ stop: 19.999, step: 0.001 }), 20000);
  for (const patch of [{ step: 0 }, { step: -1 }, { step: 0.001, stop: 20 }, { target: 'Current', stop: 11 },
    { start: -1 }, { target: 'voltage' }, { dwellSeconds: 86401 }, { step: Infinity }]) assert.throws(() => sweep(patch));
  for (const totalSeconds of [0, -0.1, '5', null, 604800.1, NaN]) assert.throws(() => program('timer', { ...defaults.timer, totalSeconds }));
  assert.equal(program('timer', { totalSeconds: 604800, outputOffAtEnd: false }).totalSeconds, 604800);
});

test('WPF V2 PascalCase 和无版本扁平 Steps 兼容，保留旧策略字段、BOM 与空值', async () => {
  assert.equal(wpf.Version, 2);
  assert.deepEqual(wpf.Groups[1].Steps[1], { Name: '关闭输出', Voltage: null, Current: null, Output: false, DwellSeconds: 1 });
  assert.deepEqual(importSequence('\uFEFF' + file), example);
  const legacy = { Loop: true, LoopCount: 2, OutputOffAtEnd: false, Steps: wpf.Groups[1].Steps };
  const parsed = await lib.readSequence(new Blob([JSON.stringify(legacy)]));
  assert.deepEqual(parsed, { loop: true, loopCount: 2, outputOffAtEnd: false, groups: [{ name: '分组', repeatCount: 1, steps: example.groups[1].steps }] });
  assert.deepEqual(importSequence(exportSequence(parsed)), parsed);
  await assert.rejects(lib.readSequence({ size: 8 * 1024 * 1024 + 1 }), /8 MiB/);
  await assert.rejects(lib.readSequence(new Blob([new Uint8Array([255])])));
});

test('仅 WPF 文件补齐可空字段，扁平和 V2 导入一致，保留零及关断', () => {
  const policy = { Loop: false, LoopCount: 1, OutputOffAtEnd: true };
  const Steps = [{ DwellSeconds: 1 }, { Name: null, Voltage: null, Current: null, Output: null, DwellSeconds: 1 },
    { Voltage: 0, Current: 0, Output: false, DwellSeconds: 2 }];
  const hold = { name: '步骤', voltage: null, current: null, output: null, dwellSeconds: 1 };
  const expected = { loop: false, loopCount: 1, outputOffAtEnd: true, groups: [{ name: '分组', repeatCount: 1,
    steps: [hold, hold, { name: '步骤', voltage: 0, current: 0, output: false, dwellSeconds: 2 }] }] };
  const grouped = Name => ({ ...policy, Version: 2, Groups: [{ Name, RepeatCount: 1, Steps }] });
  for (const input of [{ ...policy, Steps }, grouped(undefined), grouped(null)]) {
    assert.deepEqual(importSequence(JSON.stringify(input)), expected);
  }
  for (const key of ['name', 'voltage', 'current', 'output']) {
    for (const editing of [false, true]) {
      const draft = editing ? drafts(programs).sequence : structuredClone(example);
      delete draft.groups[0].steps[0][key];
      assert.throws(() => program('sequence', draft, editing));
    }
  }
  for (const step of ['null', '[]', '{"DwellSeconds":1,"Output":null,"Out\\u0070ut":false}',
    '{"DwellSeconds":1,"Extra":null}', '{"DwellSeconds":1,"Name":false}']) {
    assert.throws(() => importSequence(JSON.stringify({ ...policy, Steps: [] }).replace('[]', '[' + step + ']')));
  }
});

test('拒绝额外/重复/缺失/混用字段、未知版本、错误类型与越界值', () => {
  for (const bad of ['{', '[]', 'null', JSON.stringify(example), file.replace('"Loop":', '"L\\u006fop":true,"Loop":'),
    file.replace('"Output": true', '"Output": true,"Output":false'), file.replace('3.3', '1e999'),
    ...[{ ...wpf, Version: 3 }, { ...wpf, Steps: [] }, { ...wpf, Version: undefined }, { ...wpf, Groups: null },
      { ...wpf, Loop: 'false' }, { ...wpf, LoopCount: undefined }, { ...wpf, cmd: 'run' }].map(v => JSON.stringify(v))]) {
    assert.throws(() => importSequence(bad));
  }
  for (const patch of [{ Voltage: '3.3' }, { Current: 10.1 }, { Name: ' ' }, { Name: 'A'.repeat(65) }, { Output: 1 },
    { DwellSeconds: undefined }, { Foo: false }, { DwellSeconds: null }]) {
    const invalid = structuredClone(wpf);
    Object.assign(invalid.Groups[0].Steps[0], patch);
    assert.throws(() => importSequence(JSON.stringify(invalid)));
  }
});

test('本地多文件独立、同名覆盖、三种上次保存恢复；损坏与配额失败不默默覆盖', () => {
  const store = storage();
  let data = remember(emptyLibrary, 'sequence', programs, 'A');
  data = remember(data, 'sequence', defaults, 'B');
  data = remember(data, 'sequence', programs, 'A');
  data = remember(remember(data, 'sweep', programs), 'timer', programs);
  saveLibrary(store, data);
  assert.deepEqual(loadLibrary(store), { version: 1, last: 'timer', saved: programs, files: [
    { name: 'A', sequence: example }, { name: 'B', sequence: defaults.sequence },
  ] });
  assert.throws(() => saveLibrary(store, { ...data, files: Array(33).fill(data.files[0]) }));
  assert.throws(() => saveLibrary({ setItem() { throw Error(); } }, data), /无法写入/);
  for (const value of ['{', '{"version":2}', JSON.stringify({ ...data, saved: { timer: { totalSeconds: 0 } } }),
    JSON.stringify({ ...data, last: 'run' }), JSON.stringify({ ...data, files: [data.files[0], data.files[0]] })]) {
    assert.throws(() => loadLibrary({ getItem: () => value }));
  }
  assert.deepEqual(loadLibrary(store), data);
});

// 无 DOM 的组件交互：只执行本页函数与事件处理程序，不加载 App、preload、主进程或任何真实桥接。
function mount(store = storage()) {
  const calls = [], hooks = [];
  let cursor = 0;
  const react = {
    memo: fn => fn, useCallback: fn => fn, useMemo: fn => fn(), useRef: current => ({ current }),
    useState(init) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init;
      return [hooks[i], v => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }];
    },
  };
  const jsx = (type, props) => ({ type, props });
  const deps = { react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, './model': model };
  const pss = Object.fromEntries(['runAutomation', 'saveAutomation', 'stopAutomation'].map(method => [method,
    (...args) => { calls.push([method, ...args]); return Promise.resolve({ ok: true }); }]));
  const { AutomationPage } = page({ ...deps, '../automation/model': model, '../automation/library': lib,
    '../automation/SequenceEditor': editor(deps), '../styles/automation.css': {} }, { localStorage: store, pss });
  const state = { sessionId: 'offline-session', connection: { mode: 'connected' }, hasTelemetry: true };
  const automation = { available: true, programs, events: [] };
  const context = { snapshot: { state, automation, latest: { mode: 'Cv', voltageV: 3.3, currentA: 1 } },
    busyAction: null, canControl: true, hostAvailable: true, canEmergencyStop: true,
    runAction: (_, fn) => fn(), emergencyStop: () => calls.push('emergency') };
  function tree(node) {
    if (Array.isArray(node)) return node.flatMap(tree);
    if (!node?.props) return [node];
    return [node, ...tree(typeof node.type === 'function' ? node.type(node.props) : node.props.children)];
  }
  function render() {
    cursor = 0;
    const nodes = tree(AutomationPage({ context }));
    const text = n => tree(n).filter(v => typeof v === 'string').join('');
    const button = label => nodes.find(n => n?.type === 'button' && text(n) === label)?.props;
    return { button, nodes, text: nodes.filter(v => typeof v === 'string').join(''),
      locked: nodes.find(n => n?.type === 'fieldset').props.disabled };
  }
  return { render, state, context, automation, calls };
}

test('草稿无需先保存即可直接运行；导入只进编辑器，点运行提交当前草稿', () => {
  const store = storage();
  saveLibrary(store, remember(emptyLibrary, 'sequence', defaults, '空序列'));
  const { render, calls, automation } = mount(store);
  assert.equal(render().nodes.some(n => n?.type === 'button' && n.props.children.includes?.('保存到宿主')), false);
  assert.equal(render().button('运行序列').disabled, true);
  render().button('载入示例').onClick();
  assert.equal(render().button('运行序列').disabled, false);
  // 示例与宿主默认示例相同也算可直接运行；修改一步后应明确提示将自动应用。
  render().nodes.find(n => n?.type === 'input' && n.props['aria-label'] === '电压 V' && n.props.value === 5)?.props.onChange?.({ target: { value: '6' } });
  render().button('新建序列').onClick();
  render().button('载入示例').onClick();
  assert.match(render().text, /直接点击左侧「运行」即可启动当前编辑的程序/);
  render().button('运行序列').onClick();
  assert.deepEqual(calls, [['runAutomation', 'sequence', 'offline-session', example]]);
  assert.equal(render().button('保存到宿主'), undefined);
  assert.deepEqual(loadLibrary(store).saved.sequence, example);
  automation.programs = structuredClone(programs);
  render().button('新建序列').onClick();
  render().button('运行序列').onClick();
  assert.equal(calls.length, 1);
  assert.match(render().text, /展开 0 步/);
});

test('扫描和定时草稿互不覆盖；点运行即提交当前类型，未运行的草稿不被轮询冲掉', async () => {
  const store = storage();
  const { render, calls, context } = mount(store);
  render().button('扫描').onClick();
  render().nodes.find(n => n?.type === 'input' && n.props.value === '0.5').props.onChange({ target: { value: '-' } });
  assert.equal(render().button('运行扫描').disabled, true);
  render().button('定时').onClick();
  render().nodes.find(n => n?.type === 'input' && n.props.value === '60').props.onChange({ target: { value: '45' } });
  assert.equal(render().button('运行定时').disabled, false);
  render().button('运行定时').onClick();
  assert.deepEqual(calls[0], ['runAutomation', 'timer', 'offline-session', { totalSeconds: 45, outputOffAtEnd: true }]);
  render().button('扫描').onClick();
  // '-' 输入仍在本地草稿中，不被定时运行回读覆盖，且因格式无效不能运行。
  assert.equal(render().button('运行扫描').disabled, true);
  context.hostAvailable = false;
  assert.equal(render().button('运行扫描').disabled, true);
});

test('预览、故障、回放、无遥测和运行中禁启；停止绑定会话，急停独立', () => {
  const { render, state, context, calls, automation } = mount();
  assert.match(render().text, /CV 恒压3.300 V1.000 A/);
  for (const patch of [{ hasTelemetry: false }, { fault: { active: true } }, { isReplaying: true }, { isBusy: true }]) {
    context.snapshot.state = { ...state, ...patch };
    assert.equal(render().button('运行序列').disabled, true);
  }
  context.snapshot.state = state;
  context.isPreview = true;
  assert.equal(render().button('运行序列').disabled, true);
  context.isPreview = false;
  state.isAutomationRunning = true;
  assert.equal(render().locked, true);
  state.writeVerificationPending = true;
  assert.match(render().text, /正在只读复核/);
  assert.ok(render().button('停止并关输出'));
  state.writeVerificationPending = false;
  state.isAutomationRunning = false;
  automation.isRunning = true;
  assert.equal(render().locked, true);
  render().button('停止并关输出').onClick();
  context.busyAction = '停止';
  assert.equal(render().button('紧急关断').disabled, false);
  render().button('紧急关断').onClick();
  assert.deepEqual(calls, [['stopAutomation', 'offline-session'], 'emergency']);
  context.canEmergencyStop = false;
  assert.equal(render().button('紧急关断').disabled, true);
});

test('异常中止不承诺关输出；写入复核及未确认时禁止重启但保留急停', () => {
  const { render, state, context, calls } = mount();
  assert.match(render().text, /异常中止不保证关闭输出，务必核对设备面板/);
  assert.doesNotMatch(render().text, /异常时仅安全关闭/);
  for (const [flag, warning] of [['writeVerificationPending', /正在只读复核/], ['writeUnconfirmed', /写入未确认/]]) {
    state[flag] = true;
    for (const canControl of [true, false]) {
      context.canControl = canControl;
      const ui = render();
      assert.match(ui.text, warning);
      assert.ok(ui.button('运行序列').disabled);
      ui.button('运行序列').onClick();
      assert.equal(ui.button('紧急关断').disabled, false);
    }
    state[flag] = false;
  }
  context.canControl = true;
  assert.equal(render().button('运行序列').disabled, false);
  assert.deepEqual(calls, []);
});
