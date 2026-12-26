// Offline interaction tests for the actual panel, with an in-memory save callback only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const filename = fileURLToPath(new URL('../renderer/src/components/Dp200Panel.tsx', import.meta.url));
const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
  fileName: filename,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

function panel({ output = false, activeIndex = 0, system = true, presets = true, selectable = false } = {}) {
  const writes = [];
  const selections = [];
  const settings = { volumeLevel: 2, backlightLevel: 12, screenOffLevel: 3, overpowerDeciwatts: 2150,
    overheatCelsius: 80, reverseProtectionEnabled: true, autoOutputEnabled: false, panelLocked: false };
  const groups = Array.from({ length: 10 }, (_, index) => ({ index, setMillivolts: 1000, setMilliamps: 500,
    ovpMillivolts: 30500, ocpMilliamps: 7050 }));
  const config = { session: 'offline', canSave: true, canSaveOffline: !output, canRead: true,
    system: system ? { settings, revision: 'initial' } : null,
    presets: presets ? { activeIndex, groups } : null,
    async save(change) { writes.push(structuredClone(change)); return true; },
  };
  if (selectable) config.selectPreset = async index => { selections.push(index); return true; };
  const slots = [];
  let cursor = 0;
  const react = { useState(initial) {
    const i = cursor++;
    if (!(i in slots)) slots[i] = initial;
    return [slots[i], value => { slots[i] = value; }];
  } };
  const jsx = (type, props) => ({ type, props });
  const imports = { react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    'lucide-react': {}, '../styles/dp200.css': {} };
  const exports = {};
  vm.runInNewContext(outputText, { exports, require(name) {
    assert.ok(Object.hasOwn(imports, name)); return imports[name];
  } }, { filename });
  const text = node => Array.isArray(node) ? node.map(text).join('')
    : node?.props ? text(node.props.children) : typeof node === 'boolean' ? '' : String(node ?? '');
  function render() {
    cursor = 0;
    const visible = [];
    function visit(node, hidden = false) {
      if (Array.isArray(node)) return node.forEach(child => visit(child, hidden));
      if (!node?.props) return;
      if (typeof node.type === 'function') return visit(node.type(node.props), hidden);
      hidden ||= !!node.props.hidden;
      if (!hidden) visible.push(node);
      visit(node.props.children, hidden);
    }
    visit(exports.Dp200Panel({ config, state: { outputEnabled: output } }));
    return visible;
  }
  function button(label) {
    const match = render().find(node => node.type === 'button' && text(node) === label);
    assert.ok(match, `missing button ${label}`);
    return match.props;
  }
  function hasButton(label) {
    return render().some(node => node.type === 'button' && text(node) === label);
  }
  function input(label) {
    const field = render().find(node => node.type === 'label' && text(node).startsWith(label));
    assert.ok(field, `missing label ${label}`);
    return field.props.children.flat().find(node => node.type === 'input').props;
  }
  return { writes, selections, hasButton, input, button, click(label) {
    const control = button(label);
    assert.ok(!control.disabled, `disabled button ${label}`);
    return control.onClick();
  }, edit(label, value) {
    const control = input(label);
    assert.ok(!control.disabled);
    control.onChange({ target: { value, checked: value } });
  } };
}

test('volume changes are drafts; reverting or restoring sends nothing; save excludes unrelated fields', () => {
  const ui = panel({ output: true });
  assert.equal(ui.button('中')['aria-pressed'], true);
  ui.click('低'); ui.click('中');
  assert.equal(ui.button('保存显示与声音').disabled, true);
  ui.edit('背光亮度', '17'); ui.click('还原');
  assert.equal(ui.input('背光亮度').value, 12);
  ui.click('关闭');
  assert.deepEqual(ui.writes, []);
  ui.click('保存显示与声音');
  assert.deepEqual(ui.writes, [{ settings: { volumeLevel: 0 } }]);
});

test('power and temperature are range checked; only edited system values are saved', () => {
  const ui = panel(); ui.click('保护与预设');
  ui.edit('过功率', '105.35');
  assert.equal(ui.button('保存系统保护').disabled, true);
  ui.edit('过功率', '105.3'); ui.edit('过温', '81');
  assert.equal(ui.button('保存系统保护').disabled, true);
  ui.edit('过温', '75'); ui.click('保存系统保护');
  assert.deepEqual(ui.writes, [{ settings: { overpowerDeciwatts: 1053, overheatCelsius: 75 } }]);
});

test('browsing presets never applies them; saves isolate groups and preserve untouched 30.500 V OVP', async () => {
  const ui = panel(); ui.click('保护与预设');
  assert.equal(ui.input('预设电压').disabled, true);
  ui.edit('过流', '6.123'); ui.click('M9');
  assert.equal(ui.input('过流').value, '7.050');
  ui.edit('预设电压', '2.001'); ui.click('M0');
  assert.equal(ui.input('过压').value, '30.500');
  assert.deepEqual(ui.writes, []);
  await ui.click('保存 M0'); ui.click('M9'); await ui.click('保存 M9');
  assert.deepEqual(ui.writes, [{ index: 0, group: { ocpMilliamps: 6123 } }, { index: 9, group: { setMillivolts: 2001 } }]);
});

test('unknown active index locks voltage/current and editing OVP above 30 V blocks save', () => {
  const ui = panel({ activeIndex: null }); ui.click('保护与预设'); ui.click('M3');
  assert.equal(ui.input('预设电压').disabled, true);
  assert.equal(ui.input('预设电流').disabled, true);
  ui.edit('过流', '6'); ui.edit('过压', '30.001');
  assert.equal(ui.button('保存 M3').disabled, true);
  assert.deepEqual(ui.writes, []);
});

test('startup and panel lock always use separate one-field saves', () => {
  const ui = panel(); ui.click('开机与面板');
  ui.edit('开机自动输出', true); ui.edit('面板锁定', true);
  assert.deepEqual(ui.writes, []);
  ui.click('保存面板锁定'); ui.click('保存开机自动输出');
  assert.deepEqual(ui.writes, [{ settings: { panelLocked: true } }, { settings: { autoOutputEnabled: true } }]);
});

test('output on keeps protected inputs locked across all tabs and preset selections', () => {
  const ui = panel({ output: true }); ui.click('保护与预设'); ui.click('M1');
  for (const name of ['过功率', '过温', '反接保护', '过压', '过流', '预设电压', '预设电流']) assert.equal(ui.input(name).disabled, true);
  ui.click('开机与面板');
  for (const name of ['开机自动输出', '面板锁定']) assert.equal(ui.input(name).disabled, true);
  assert.deepEqual(ui.writes, []);
});

test('either successful resource remains usable when the other read fails', () => {
  const ui = panel({ system: false }); ui.click('保护与预设');
  assert.equal(ui.input('过流').value, '7.050');
  const other = panel({ presets: false }); other.click('保护与预设');
  assert.equal(other.input('过温').value, '80');
  assert.deepEqual([...ui.writes, ...other.writes], []);
});

test('preset activation is offered only by capable sessions and targets the browsed group', async () => {
  const plain = panel(); plain.click('保护与预设'); plain.click('M2');
  assert.equal(plain.hasButton('启用 M2'), false);
  assert.deepEqual(plain.writes, []);

  const ui = panel({ selectable: true, activeIndex: 0 }); ui.click('保护与预设');
  assert.equal(ui.button('启用 M0').disabled, true, 'the current group cannot be re-enabled');
  ui.click('M2');
  assert.ok(!ui.button('启用 M2').disabled);
  await ui.click('启用 M2');
  assert.deepEqual(ui.selections, [2]);
  assert.deepEqual(ui.writes, [], 'activation never rewrites preset values');
});

test('preset activation stays disabled while output is on', () => {
  const ui = panel({ selectable: true, activeIndex: 0, output: true }); ui.click('保护与预设'); ui.click('M2');
  assert.equal(ui.button('启用 M2').disabled, true);
  assert.deepEqual(ui.selections, []);
});
