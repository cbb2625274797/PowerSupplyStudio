// Offline only: transpile the page in memory, with a fake bridge and no Electron or DOM.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';

function load(file, imports = {}, pss = {}) {
  const source = readFileSync(new URL(`../renderer/src/pages/${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { fileName: file, compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } });
  const exports = {};
  new Function('exports', 'require', 'window', outputText)(exports, name => {
    assert.ok(Object.hasOwn(imports, name), `unexpected import: ${name}`);
    return imports[name];
  }, { pss });
  return exports;
}
const rules = load('triggerRules.ts');
const trace = load('triggerTrace.ts');
const condition = { signal: 'Current', comparison: 'GreaterThan', threshold: 2, upperThreshold: 0, durationMilliseconds: 100, enabled: true };
const config = { matchMode: 'All', preTriggerSeconds: 1, postTriggerSeconds: 2, conditions: [condition], singleShot: true, autoSave: false };
const point = (sampledAt, voltageV = 5) => ({ sampledAt, voltageV, currentA: 1.25, powerW: 6.25, temperatureC: null });

test('signal changes clamp both endpoints; range, duration and event options follow the engine', () => {
  const limits = { Voltage: 30, Current: 10, Power: 300, CurrentSlewRate: 10000, Temperature: 200, Protection: 6,
    OperatingMode: 3, Output: 1, ConnectionLoss: 1, SampleGap: 60000 };
  for (const [signal, max] of Object.entries(limits)) {
    const c = rules.editCondition(condition, { signal, threshold: -1e5, upperThreshold: 1e5, durationMilliseconds: 1e6 });
    assert.equal(c.threshold, signal === 'CurrentSlewRate' ? -max : 0);
    assert.equal(c.upperThreshold, max);
    assert.equal(c.durationMilliseconds, signal === 'ConnectionLoss' ? 0 : 600000);
    assert.equal(rules.comparisonOptions(signal).length, ['SampleGap', 'ConnectionLoss'].includes(signal) ? 7 : 11);
  }
  for (const comparison of ['RisingEdge', 'FallingEdge', 'Changed']) {
    assert.equal(rules.editCondition(condition, { comparison }).durationMilliseconds, 0);
  }
  for (const comparison of ['Equal', 'NotEqual', 'InsideRange', 'OutsideRange']) {
    const c = rules.editCondition({ ...condition, comparison }, { signal: 'SampleGap' });
    assert.equal(c.comparison, 'GreaterThan');
  }
  const range = rules.editCondition(condition, { signal: 'Output', comparison: 'InsideRange' });
  assert.deepEqual([range.threshold, range.upperThreshold], [0, 1]);
  assert.equal(rules.ruleError({ ...config, conditions: [range] }), null);
  assert.match(rules.ruleError({ ...config, conditions: [{ ...range, upperThreshold: 0 }] }), /上限/);
});

test('invalid drafts never qualify for saving or arming', () => {
  for (const patch of [{ preTriggerSeconds: 301 }, { postTriggerSeconds: -1 }, { conditions: [] }, { conditions: Array(9).fill(condition) },
    ...[{ threshold: NaN }, { upperThreshold: Infinity }, { durationMilliseconds: 1.5 }, { enabled: false }, { comparison: 'Changed' }]
      .map(fields => ({ conditions: [{ ...condition, ...fields }] }))]) {
    const draft = { ...config, ...patch };
    assert.ok(rules.ruleError(draft));
    assert.equal(rules.sameRules(config, draft), false);
  }
  assert.equal(rules.sameRules(config, structuredClone(config)), true);
});

test('archive pagination uses nextCursor even for short pages and reports actual progress', async () => {
  const calls = [], progress = [];
  const samples = await trace.readCapture('b', 2003, async (id, cursor, limit) => {
    calls.push([id, cursor, limit]);
    const length = Math.min(limit, 1500);
    return { captureId: id, total: 2003, nextCursor: cursor + length, samples: Array.from({ length }, (_, i) => point(cursor + i)) };
  }, new AbortController().signal, n => progress.push(n));
  assert.deepEqual(calls, [['b', 0, 2000], ['b', 1500, 503]]);
  assert.deepEqual(progress, [1500, 2003]);
  assert.equal(samples[2002].sampledAt, 2002);
});

test('rejects stale, inconsistent, empty and stalled pages, cancels superseded requests', async () => {
  const page = { captureId: 'a', total: 2, nextCursor: 1, samples: [point(10)] };
  for (const patch of [{ captureId: 'b' }, { total: 1 }, { nextCursor: 0 }, { nextCursor: 2 }, { samples: [] }]) {
    await assert.rejects(trace.readCapture('a', 2, async () => ({ ...page, ...patch }), new AbortController().signal, assert.fail), /游标/);
  }
  const abort = new AbortController();
  await assert.rejects(trace.readCapture('a', 2, async () => { abort.abort(); return page; }, abort.signal, assert.fail), { name: 'AbortError' });
  assert.deepEqual(await trace.readCapture('a', 0, assert.fail, abort.signal, assert.fail), []);
});

test('time-based lanes preserve missing prehistory, gaps, nulls and a distinct event time', () => {
  const plot = trace.buildTrace([point(910), point(920), point(930, null), point(940), point(1800), point(1810), point(null)], 1000, 1, 3);
  assert.equal(plot.x(0), 25);
  assert.equal(plot.x(plot.times[3]), 23.5);
  assert.equal(plot.lanes[0].path.match(/M/g).length, 3);
  assert.equal(plot.lanes[1].path.match(/M/g).length, 2);
  assert.equal(plot.nearest(0.235), 3);
  assert.equal(plot.nearest(0.34), null);
  assert.equal(plot.visible(6), false);
  const single = trace.buildTrace([point(900)], 900, 0, 0);
  assert.equal(single.nearest(0.5), 0);
  assert.equal(single.lanes[0].y(0), 50);
  const reversed = trace.buildTrace([point(40), point(10), point(20)], 20, 0, 0);
  assert.equal(reversed.nearest(reversed.x(-10) / 100), 1);
});

test('dense traces retain spikes and inspect original samples, not column averages', () => {
  const samples = Array.from({ length: 20000 }, (_, i) => point(i, i === 3753 ? 30 : i === 3754 ? 0 : 5));
  const plot = trace.buildTrace(samples, 10000, 10, 10);
  assert.match(plot.lanes[0].path, / 10\.00L[\d.]+ 90\.00/);
  assert.ok(plot.lanes[0].path.match(/L/g).length < 4000);
  assert.equal(plot.nearest(3755 / 20000), 3755);
});

// Minimal hook slots for the page/Archive/SamplePreview/Waveform components. Track
// keys and effect cleanup so late IPC responses really race with selection changes.
function mount(captures = [], bridge = {}) {
  const actions = [];
  const context = { hostAvailable: true, busyAction: null, isPreview: false, canControl: false,
    snapshot: { captures, triggerConfig: structuredClone(config), state: { sourceKind: 'hardware' },
      triggerStatus: { isArmed: false, isCapturing: false, status: 'idle', progress: 0.43, canArm: true } },
    runAction: (_, action) => action(),
  };
  const slots = new Map();
  let component, counter, used, nodes;
  const slot = () => {
    const key = `${component}:${counter++}`;
    used.add(key);
    if (!slots.has(key)) slots.set(key, {});
    return slots.get(key);
  };
  const react = {
    useState(initial) {
      const s = slot();
      if (!('value' in s)) s.value = initial;
      return [s.value, v => { s.value = typeof v === 'function' ? v(s.value) : v; }];
    },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      const s = slot();
      if (s.deps && s.deps.every((v, i) => Object.is(v, deps[i]))) return;
      s.cleanup?.();
      s.deps = deps;
      s.cleanup = fn();
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const { TriggerPage } = load('TriggerPage.tsx', {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' }, 'lucide-react': {}, '../styles/trigger.css': {},
    '../components/Dropdown': { Dropdown: 'dropdown' }, './triggerTrace': trace, './triggerRules': rules,
  }, {
    armTrigger: enabled => actions.push(['arm', enabled]), saveTriggerConfig: draft => actions.push(['save', draft]),
    saveTriggerCapture: id => actions.push(['csv', id]), ...bridge,
  });
  function visit(node) {
    if (Array.isArray(node)) return node.map(visit).join('');
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node !== 'object') return String(node);
    if (typeof node.type === 'function') {
      component = `${node.type.name}:${node.key}`;
      counter = 0;
      return visit(node.type(node.props));
    }
    const text = visit(node.props.children);
    nodes.push({ ...node.props, type: node.type, text });
    return text;
  }
  function render() {
    nodes = []; used = new Set();
    const text = visit(jsx(TriggerPage, { context }));
    for (const [key, s] of slots) if (!used.has(key)) { s.cleanup?.(); slots.delete(key); }
    return text;
  }
  render();
  const all = type => nodes.filter(n => n.type === type);
  const button = text => all('button').find(n => n.text.includes(text));
  return { context, actions, render, all, button };
}

test('dirty edits survive refreshed objects and failed saves; only agreeing host rules allow arm', () => {
  const { context, render, button, all, actions } = mount();
  assert.equal(button('启用触发').disabled, false);
  assert.equal(all('progress')[0].value, 0.43);
  all('input').find(n => n.max === 300).onChange({ currentTarget: { valueAsNumber: 999 } });
  context.snapshot.triggerConfig = structuredClone(config);
  render();
  assert.equal(button('启用触发').disabled, true);
  button('启用触发').onClick();
  button('保存规则').onClick();
  assert.deepEqual(actions, [['save', { ...config, preTriggerSeconds: 300 }]]);
  render();
  assert.equal(button('启用触发').disabled, true);
  context.snapshot.triggerConfig = structuredClone(actions[0][1]);
  render();
  assert.equal(button('启用触发').disabled, false);
  button('启用触发').onClick();
  assert.deepEqual(actions[1], ['arm', true]);
});

test('all rule controls lock during monitoring, capturing, busy, preview, offline and missing status', () => {
  for (const lock of ['isArmed', 'isCapturing', 'busy', 'preview', 'offline', 'unknown']) {
    const { context, actions, render, button, all } = mount();
    const active = lock.startsWith('is');
    if (active) context.snapshot.triggerStatus[lock] = true;
    if (lock === 'busy') context.busyAction = 'saving';
    if (lock === 'preview') context.isPreview = true;
    if (lock === 'offline') context.hostAvailable = false;
    if (lock === 'unknown') context.snapshot.triggerStatus = null;
    render();
    assert.ok([...all('input'), ...all('dropdown'), button('保存规则'), button('添加条件'), button('还原草稿')].every(n => n.disabled));
    assert.ok(all('button').find(n => n['aria-label'] === '删除条件 1').disabled);
    if (active) {
      button('解除布防').onClick();
      assert.deepEqual(actions, [['arm', false]]);
    } else assert.ok(button('启用触发').disabled);
  }
});

test('changing comparison toggles range fields and duration; invalid or empty drafts are blocked', () => {
  const { render, all, button } = mount();
  all('dropdown')[2].onChange('InsideRange');
  render();
  assert.equal(all('input').filter(n => n.max === 10).length, 2);
  all('dropdown')[2].onChange('FallingEdge');
  render();
  const duration = all('input').find(n => n.max === 600000);
  assert.ok(duration.disabled);
  assert.equal(duration.value, 0);
  all('input').find(n => n.max === 10).onChange({ currentTarget: { valueAsNumber: NaN } });
  render();
  assert.ok(button('保存规则').disabled && button('启用触发').disabled);
  button('还原草稿').onClick();
  render();
  assert.equal(button('启用触发').disabled, false);
});

test('condition count, last enabled condition and replay guard the actual action buttons', () => {
  const { context, button, all, render } = mount();
  all('input').at(-1).onChange({ target: { checked: false } });
  assert.match(render(), /至少启用一项/);
  assert.ok(button('保存规则').disabled);
  for (let i = 1; i < 8; i++) {
    assert.equal(button('添加条件').disabled, false);
    button('添加条件').onClick();
    render();
  }
  assert.ok(button('添加条件').disabled);
  assert.equal(button('保存规则').disabled, false);
  button('还原草稿').onClick();
  context.snapshot.state.sourceKind = 'replay';
  render();
  assert.ok(button('启用触发').disabled);
});

test('pending or failed trigger status cannot dispatch rule, arm or archive writes', () => {
  const { context, actions, render, button } = mount([{ id: 'a', sampleCount: 0, triggeredAt: 1, sourceKind: 'hardware' }]);
  for (const lock of ['loading', 'error', 'missing']) {
    context.loading = lock === 'loading';
    context.error = lock === 'error' ? 'status failed' : null;
    if (lock === 'missing') context.snapshot.triggerStatus = null;
    const text = render();
    if (lock === 'missing') assert.match(text, /状态未知/);
    for (const label of ['启用触发', '保存规则', '保存 CSV']) {
      assert.ok(button(label).disabled, label);
      button(label).onClick();
    }
    assert.deepEqual(actions, []);
  }
});

test('offline and preview never request archived telemetry or issue CSV writes', () => {
  for (const preview of [false, true]) {
    const calls = [];
    const { context, button, actions, render } = mount([], {
      getTriggerSamples: () => calls.push('read'), getCaptureBlock: () => calls.push('block'),
    });
    context.snapshot.state.compactWave = true;
    context.isPreview = preview;
    context.hostAvailable = preview;
    context.snapshot.captures = [{ id: 'a', sampleCount: 1, triggeredAt: 1234, sourceKind: 'hardware' }];
    render();
    assert.ok(button('保存 CSV').disabled);
    button('保存 CSV').onClick();
    assert.deepEqual([calls, actions], [[], []]);
  }
});

test('selection, stale completion, hover, archive eviction and manual CSV use the selected archive ID', async () => {
  const a = { id: 'a', triggeredAt: 100, reason: '电压触发', sourceKind: 'hardware', sampleCount: 2, isComplete: true,
    preTriggerComplete: true, postTriggerComplete: true, configuration: config, triggerIndex: 0 };
  const b = { ...a, id: 'b', reason: '电流触发', isComplete: false, incompleteReason: '采样中断', postTriggerComplete: false };
  const calls = [];
  const delayed = Promise.withResolvers();
  const { context, actions, render, button, all } = mount([a, b], {
    getTriggerSamples: async id => {
      calls.push(id);
      return id === 'a' ? delayed.promise : { captureId: id, total: 2, nextCursor: 2, samples: [point(100), point(130, 7)] };
    },
  });
  button('电流触发').onClick();
  assert.match(render(), /采样中断/);
  delayed.resolve({ captureId: 'a', total: 2, nextCursor: 2, samples: [point(100, 29), point(130)] });
  await setImmediate();
  context.snapshot.captures = structuredClone([a, b]);
  assert.match(render(), /触发样本 #1.*5\.000 V/);
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(all('path').length, 3);
  const plot = all('div').find(n => n.className === 'tr-plot');
  plot.onPointerMove({ clientX: 103, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 300 }) } });
  assert.match(render(), /样本 #2.*7\.000 V/);
  button('保存 CSV').onClick();
  assert.deepEqual(actions, [['csv', 'b']]);
  context.snapshot.captures = [a];
  render();
  assert.equal(button('电压触发')['aria-pressed'], true);
  assert.deepEqual(calls, ['a', 'b', 'a']);
});

const row = (ms, v = 5) => [ms, v, 1.25, 6.25, 27, 8, 9, 123];
const block = (captureId, total, nextCursor, ...records) => ({
  captureId, total, nextCursor, rows: new Float64Array(records.flat()),
});

for (const stride of [4, 8]) test('400k compact preview ' + stride + ' columns: 25 bounded reads, f64 raw hover, interior extrema and a cross-block gap', async () => {
  const count = 400000, origin = 1770000000000, spike = 16383, gapAt = 163840;
  const calls = [], progress = [];
  const columns = await trace.readCaptureBlocks('big', count, async (id, cursor, limit) => {
    calls.push([cursor, limit]);
    const rows = new Float64Array(limit * stride);
    for (let i = 0; i < limit; i++) {
      const n = cursor + i;
      rows[i * stride] = origin + n + (n >= gapAt ? 1000 : 0);
      rows[i * stride + 1] = n === spike ? 30 : n === spike + 1 ? 0 : 5;
      rows[i * stride + 2] = n === spike ? -1 : n === spike + 1 ? 10 : 1.234567890123;
      rows[i * stride + 3] = n === spike ? 300 : n === spike + 1 ? -2 : 7;
    }
    return { captureId: id, total: count, nextCursor: cursor + limit, rows, ...(stride === 4 && { stride }) };
  }, new AbortController().signal, n => progress.push(n));
  assert.equal(calls.length, 25);
  assert.deepEqual(calls[0], [0, 16384]);
  assert.deepEqual(calls.at(-1), [393216, 6784]);
  assert.deepEqual(progress, calls.map(([cursor, limit]) => cursor + limit));
  assert.equal(Object.values(columns).length, 4);
  for (const col of Object.values(columns)) assert.ok(col instanceof Float64Array && col.length === count);
  const plot = trace.buildTrace(columns, origin + 300000, 300, 101);
  for (const lane of plot.lanes) {
    assert.equal(lane.path.match(/M/g).length, 2);
    assert.ok(lane.path.match(/L/g).length < 4000);
  }
  assert.match(plot.lanes[0].path, / 10\.00L[\d.]+ 90\.00/);
  assert.match(plot.lanes[1].path, / 90\.00L[\d.]+ 10\.00/);
  assert.match(plot.lanes[2].path, / 10\.00L[\d.]+ 90\.00/);
  assert.equal(plot.nearest((gapAt + 500) / 401000), null);
  const hovered = plot.nearest((spike + 2) / 401000);
  assert.equal(hovered, spike + 2);
  assert.equal(plot.lanes[1].values[hovered], 1.234567890123);
  assert.equal(plot.lanes[1].values, columns.currentA);
  assert.equal(plot.nearest(300000 / 401000), 299000);
  assert.equal(plot.times[299000], 0);
});

test('compact short blocks, duplicate times and window edges match legacy traces', async () => {
  const stamps = [-1001, -1000, -1000, -990, -980, 10.5, 2000, 2001];
  const legacy = stamps.map((t, i) => point(t, i));
  const reads = [];
  const columns = await trace.readCaptureBlocks('c', stamps.length, async (id, cursor, limit) => {
    reads.push([cursor, limit]);
    return block(id, stamps.length, cursor + 2, row(stamps[cursor], cursor), row(stamps[cursor + 1], cursor + 1));
  }, new AbortController().signal, () => {});
  assert.deepEqual(reads, [[0, 8], [2, 6], [4, 4], [6, 2]]);
  for (const [pre, post] of [[1, 2], [0, 0]]) {
    const a = trace.buildTrace(columns, 0, pre, post), b = trace.buildTrace(legacy, 0, pre, post);
    assert.deepEqual(a.times, b.times);
    assert.deepEqual(a.lanes.map(l => l.path), b.lanes.map(l => l.path));
    for (let i = 0; i <= 100; i++) assert.equal(a.nearest(i / 100), b.nearest(i / 100));
    if (pre) {
      assert.equal(a.nearest(0), 1);
      assert.equal(a.nearest(1), 6);
      assert.equal(a.lanes[0].y(7), null);
      assert.equal(a.lanes[0].y(1), 90);
    }
  }
});

test('compact validation rejects malformed, stale, oversized, nonfinite and regressing blocks', async () => {
  const signal = new AbortController().signal;
  const read = (count, fn, progress = assert.fail) => trace.readCaptureBlocks('a', count, fn, signal, progress);
  for (const count of [-1, 500001, 2.5, NaN]) await assert.rejects(read(count, assert.fail), /范围/);
  assert.equal((await read(0, assert.fail)).sampledAt.length, 0);
  const ok = block('a', 1, 1, row(10));
  for (const page of [null, { ...ok, captureId: 'b' }, { ...ok, total: 2 }, { ...ok, nextCursor: 0 },
    { ...ok, nextCursor: 2 }, ...[[], new Float32Array(8), new Float64Array(0), new Float64Array(9),
      new Float64Array(16)].map(rows => ({ ...ok, rows }))]) {
    await assert.rejects(read(1, async () => page), /数据块/);
  }
  for (let i = 0; i < 8; i++) {
    const bad = row(10);
    bad[i] = i % 2 ? Infinity : NaN;
    await assert.rejects(read(1, async () => block('a', 1, 1, bad)), /样本数据/);
  }
  const progress = [];
  await assert.rejects(read(2, async (id, cursor) => block(id, 2, cursor + 1, row(10 - cursor)), n => progress.push(n)), /时间倒退/);
  assert.deepEqual(progress, [1]);
});

test('4-column projection rejects invalid and switching layouts, incomplete rows and non-finite values', async () => {
  const read = (count, next) => trace.readCaptureBlocks('plot', count, next, new AbortController().signal, () => {});
  const page = { ...block('plot', 1, 1, row(1).slice(0, 4)), stride: 4 };
  for (const stride of [undefined, null, 0, 3, '4', 5, 8])
    await assert.rejects(read(1, async () => ({ ...page, stride })));
  for (const rows of [new Float64Array(3), new Float64Array(5), new Float64Array(8)])
    await assert.rejects(read(1, async () => ({ ...page, rows })), /数据块/);
  for (let i = 0; i < 4; i++) {
    const rows = page.rows.slice();
    rows[i] = i % 2 ? Infinity : NaN;
    await assert.rejects(read(1, async () => ({ ...page, rows })), /样本数据/);
  }
  await assert.rejects(read(2, async (_id, cursor) => cursor ? block('plot', 2, 2, row(2))
    : { ...page, total: 2 }), /投影/);
});

test('compact abort before, during and between blocks prevents progress and follow-up reads', async () => {
  for (const phase of ['before', 'during', 'between']) {
    const controller = new AbortController(), events = [];
    if (phase === 'before') controller.abort();
    await assert.rejects(trace.readCaptureBlocks('a', 2, async id => {
      events.push('read');
      if (phase === 'during') controller.abort();
      return block(id, 2, 1, row(10));
    }, controller.signal, n => { events.push(n); controller.abort(); }), { name: 'AbortError' });
    assert.deepEqual(events, phase === 'before' ? [] : phase === 'during' ? ['read'] : ['read', 1]);
  }
});

const compactCapture = { id: 'a', reason: '模拟触发', triggeredAt: 100, triggerIndex: 1, sampleCount: 2,
  sourceKind: 'simulation', configuration: config, isComplete: true };

test('compact selection cancels late blocks, keeps trigger separate from event and inspects raw simulation values', async () => {
  const delayed = Promise.withResolvers(), calls = [];
  const { context, render, button, all } = mount([], {
    getTriggerSamples: assert.fail,
    getCaptureBlock: async (id, cursor) => {
      calls.push([id, cursor]);
      return id === 'a' ? delayed.promise : block(id, 2, 2, row(70, 6), row(90, 7));
    },
  });
  context.snapshot.state = { compactWave: true, sourceKind: 'simulation' };
  context.snapshot.triggerStatus.status = '未布防 · 历史档案无法恢复，请查看系统日志';
  assert.match(render(), /原文件已保留/);
  context.snapshot.triggerStatus.status = '正在恢复历史档案';
  assert.match(render(), /后台校验中/);
  context.snapshot.captures = [compactCapture, { ...compactCapture, id: 'b', reason: '另一条' }];
  render();
  button('另一条').onClick();
  render();
  delayed.resolve(block('a', 2, 1, row(80, 29)));
  await setImmediate();
  assert.match(render(), /触发样本 #2.*-0\.01 s.*7\.000 V/);
  assert.deepEqual(calls, [['a', 0], ['b', 0]]);
  const markers = all('i').filter(n => n.style?.left);
  assert.deepEqual(markers.map(n => n.style.left), ['33%', '33%', '33%']);
  const plot = all('div').find(n => n.className === 'tr-plot');
  plot.onPointerMove({ clientX: 97, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 300 }) } });
  assert.match(render(), /样本 #1.*6\.000 V/);
  plot.onPointerLeave();
  assert.match(render(), /触发样本 #2/);
});

test('compact capability gates transport; bad block requires explicit retry, not silent JSON fallback', async () => {
  const calls = [];
  const { context, render, button } = mount([compactCapture], {
    getTriggerSamples: async id => {
      calls.push('json');
      return { captureId: id, total: 2, nextCursor: 2, samples: [point(70), point(90)] };
    },
    getCaptureBlock: async id => {
      calls.push('compact');
      return block(calls.length === 2 ? 'wrong' : id, 2, 2, row(70), row(90, 8));
    },
  });
  await setImmediate();
  assert.match(render(), /5\.000 V/);
  context.snapshot.state.compactWave = true;
  assert.doesNotMatch(render(), /5\.000 V/);
  await setImmediate();
  assert.match(render(), /数据块/);
  button('重新读取').onClick();
  render();
  await setImmediate();
  assert.match(render(), /8\.000 V/);
  assert.deepEqual(calls, ['json', 'compact', 'compact']);
});

test('newer snapshot on an older bridge still reads through getTriggerSamples', async () => {
  const calls = [];
  const { context, render } = mount([], {
    getTriggerSamples: async (id, cursor, limit) => {
      calls.push([id, cursor, limit]);
      return { captureId: id, total: 2, nextCursor: 2, samples: [point(70), point(90)] };
    },
  });
  context.snapshot.state.compactWave = true;
  context.snapshot.captures = [compactCapture];
  render();
  await setImmediate();
  assert.match(render(), /触发样本 #2.*5\.000 V/);
  assert.deepEqual(calls, [['a', 0, 2]]);
});
