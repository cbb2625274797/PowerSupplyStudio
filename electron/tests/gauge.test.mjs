// Offline only. Run from electron/: node --test tests/gauge.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the complete, unmodified production module; never copy its drag math.
const filename = fileURLToPath(new URL('../renderer/src/components/TelemetryCanvas.tsx', import.meta.url));
const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
  fileName: filename,
  reportDiagnostics: true,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const errors = (compiled.diagnostics ?? []).filter(({ category }) => category === ts.DiagnosticCategory.Error);
assert.equal(errors.length, 0, errors.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n')).join('\n'));

const LIMITS = [30, 10, 180];
const HANDLERS = {
  pointerdown: 'onPointerDown', pointermove: 'onPointerMove', pointerup: 'onPointerUp',
  pointercancel: 'onPointerCancel', lostpointercapture: 'onLostPointerCapture',
  keydown: 'onKeyDown', keyup: 'onKeyUp', blur: 'onBlur',
};
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node && typeof node === 'object' && node.props ? [node, ...elements(node.props.children)] : [];
}

function mountGauge(t, overrides = {}) {
  const slots = [], listeners = new Map(), observers = new Set(), captures = new Map(), lost = [];
  const drafts = [], dragEvents = [], commits = [];
  const bounds = { left: 37, top: 53, width: 218, height: 182 };
  let cursor = 0, effects = [], dirty = true, disposed = false, tree, phase = null, preview = null;
  let base = [overrides.voltageDraft ?? '4.990', overrides.currentDraft ?? '1.250'];
  const document = { activeElement: null };
  const stage = { clientWidth: bounds.width, clientHeight: bounds.height, getBoundingClientRect: () => bounds };
  // Raster painting is outside these interaction tests. A missing 2D context is
  // a supported browser outcome and leaves all real input/effect logic intact.
  const canvas = { parentElement: stage, getContext: () => null };
  const grips = [0, 1].map(() => ({
    focus() { document.activeElement = this; },
    getBoundingClientRect: () => bounds,
    setPointerCapture(id) { captures.set(id, this); },
    hasPointerCapture(id) { return captures.get(id) === this; },
    releasePointerCapture(id) {
      if (this.hasPointerCapture(id)) { captures.delete(id); lost.push([this, id]); }
    },
  }));
  const window = {
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
    },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
  };
  const changed = (previous, deps) => !previous || !deps || deps.length !== previous.deps?.length
    || deps.some((value, index) => !Object.is(value, previous.deps[index]));
  const react = {
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      slot.set ??= (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (!disposed && !Object.is(slot.value, value)) { slot.value = value; dirty = true; }
      };
      return [slot.value, slot.set];
    },
    useEffect(callback, deps) {
      const index = cursor++;
      if (changed(slots[index], deps)) effects.push({ index, callback, deps });
    },
    useMemo(callback, deps) {
      const index = cursor++;
      if (changed(slots[index], deps)) slots[index] = { deps, value: callback() };
      return slots[index].value;
    },
  };
  react.useLayoutEffect = react.useEffect;
  react.useCallback = (callback, deps) => react.useMemo(() => callback, deps);
  const jsx = (type, props, key) => ({ type, props, key });
  const imports = { react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') } };
  const module = { exports: {} };
  const sandbox = vm.createContext({
    window, document,
    ResizeObserver: class {
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(`(function(require, module, exports) {\n${compiled.outputText}\n})`, sandbox, { filename })((name) => {
    assert.ok(Object.hasOwn(imports, name), `unexpected offline import: ${name}`);
    return imports[name];
  }, module, module.exports);
  const { InstrumentGauge } = module.exports;
  const syncDrafts = () => {
    props.voltageDraft = preview?.index === 0 ? preview.value : base[0];
    props.currentDraft = preview?.index === 1 ? preview.value : base[1];
    dirty = true;
  };
  const checkIndex = (index) => assert.ok(index === 0 || index === 1, 'power must remain read-only');
  const props = {
    telemetry: { voltageV: 12, currentA: 2, powerW: 24 }, disabled: false, ...overrides,
    onDraftChange(index, value) {
      checkIndex(index);
      assert.equal(typeof value, 'string');
      assert.equal(phase, 'keydown', 'only keyboard input writes the durable draft');
      drafts.push([index, value]); base[index] = value; syncDrafts();
    },
    onDragChange(draft) {
      if (draft !== null) {
        assert.equal(typeof draft, 'object', 'drag preview must not be a boolean');
        checkIndex(draft.index);
        assert.equal(typeof draft.value, 'string');
      }
      preview = structuredClone(draft);
      dragEvents.push(preview);
      syncDrafts();
    },
    onCommit(index, value) {
      checkIndex(index);
      assert.equal(phase, 'pointerup', 'only pointerup may commit');
      assert.equal(typeof value, 'number');
      assert.ok(Number.isFinite(value) && value >= 0 && value <= LIMITS[index]);
      commits.push([index, value]); base[index] = value.toFixed(3); syncDrafts();
    },
  };
  function emit(node, type, extra = {}) {
    const previous = phase;
    phase = type;
    const event = {
      pointerId: 7, isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      shiftKey: false, repeat: false, target: node, currentTarget: node,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra,
    };
    if (type === 'lostpointercapture') captures.delete(event.pointerId);
    try {
      node?.element?.props[HANDLERS[type]]?.(event);
      if (node !== stage && node !== window) {
        event.currentTarget = stage;
        tree.props[HANDLERS[type]]?.(event);
      }
      event.currentTarget = window;
      for (const callback of [...(listeners.get(type) ?? [])]) callback(event);
      // Browsers implicitly release capture after pointerup/pointercancel.
      if (type === 'pointerup' || type === 'pointercancel') captures.get(event.pointerId)?.releasePointerCapture(event.pointerId);
    } finally { phase = previous; }
  }
  function flush() {
    for (let pass = 0; dirty || lost.length; pass += 1) {
      assert.ok(pass < 50, 'mock React updates must settle');
      if (!dirty) { const [node, pointerId] = lost.shift(); emit(node, 'lostpointercapture', { pointerId }); continue; }
      dirty = false; cursor = 0; effects = [];
      tree = InstrumentGauge(props);
      const all = elements(tree);
      stage.element = tree;
      canvas.element = all.find(({ type }) => type === 'canvas');
      all.filter(({ props }) => props.role === 'slider').forEach((element, index) => { grips[index].element = element; });
      for (const element of all) {
        const ref = element.props.ref;
        if (ref) {
          const node = element.type === 'canvas' ? canvas : stage;
          if (typeof ref === 'function') ref(node); else ref.current = node;
        }
      }
      for (const { index, callback, deps } of effects) {
        slots[index]?.cleanup?.();
        const slot = slots[index] = { deps };
        slot.cleanup = callback();
      }
    }
  }
  const point = (index, value) => {
    const angle = -Math.PI / 2 + value / LIMITS[index] * Math.PI * 2;
    const radius = Math.min(bounds.width, bounds.height) * 0.395 - index * 17;
    return { clientX: bounds.left + bounds.width / 2 + Math.cos(angle) * radius,
      clientY: bounds.top + bounds.height / 2 + Math.sin(angle) * radius };
  };
  t.after(() => {
    disposed = true;
    for (const slot of slots) slot?.cleanup?.();
    assert.equal(captures.size, 0, 'unmount releases capture');
    assert.equal(observers.size, 0, 'unmount disconnects observers');
    assert.ok([...listeners.values()].every((set) => set.size === 0), 'unmount removes window listeners');
  });
  syncDrafts(); flush();
  return {
    drafts, dragEvents, commits, captures,
    get preview() { return preview; },
    get center() {
      const center = elements(tree).find(({ props }) => props.className === 'gauge-center');
      return elements(center).slice(1).map(({ props }) => props.children);
    },
    get readout() {
      const overlay = elements(tree).find(({ props }) => props.className === 'gauge-readout');
      return elements(overlay).find(({ type }) => type === 'strong')?.props.children.join('');
    },
    get sliders() { return elements(tree).filter(({ props }) => props.role === 'slider'); },
    value(index) { return this.sliders[index].props['aria-valuenow']; },
    pointer(index, type, value, extra = {}) { emit(grips[index], type, { ...point(index, value), ...extra }); flush(); },
    key(index, type, key, extra = {}) { emit(grips[index], type, { key, ...extra }); flush(); },
    surface(type, value) { emit(canvas, type, point(2, value)); flush(); },
    blur() { emit(window, 'blur'); flush(); },
    update(patch) {
      if (Object.hasOwn(patch, 'voltageDraft')) base[0] = patch.voltageDraft;
      if (Object.hasOwn(patch, 'currentDraft')) base[1] = patch.currentDraft;
      Object.assign(props, patch); syncDrafts(); flush();
    },
  };
}

function assertPreview(gauge, index, value) {
  assert.deepEqual(gauge.preview, { index, value: value.toFixed(3) });
  assert.equal(gauge.value(index), value, 'the parent rerenders using the emitted preview');
  assert.deepEqual(gauge.drafts, [], 'dragging must not write keyboard drafts');
  assert.deepEqual(gauge.commits, [], 'previewing must not commit');
}

test('current preview, center and tooltip agree until release, then restore live voltage', (t) => {
  const gauge = mountGauge(t, { currentDraft: '4.990' });
  gauge.pointer(1, 'pointerdown', 4.99);
  assert.deepEqual(gauge.center, ['电流上限', '4.990', 'A']);
  assert.equal(gauge.readout, '4.990 A');
  gauge.key(1, 'keydown', 'Shift', { shiftKey: true });
  assertPreview(gauge, 1, 5);
  assert.deepEqual(gauge.center, ['电流上限', '5.000', 'A']);
  assert.equal(gauge.readout, '5.000 A');
  gauge.pointer(1, 'pointerup', 4.99, { shiftKey: true });
  assert.deepEqual(gauge.commits, [[1, 5]]);
  assert.deepEqual(gauge.center, ['输出电压', '12.00', 'V']);
  assert.equal(gauge.readout, undefined);
});

test('Escape cancels a voltage adjustment without committing on release', (t) => {
  const gauge = mountGauge(t);
  gauge.pointer(0, 'pointerdown', 4.99);
  gauge.pointer(0, 'pointermove', 7);
  assert.deepEqual(gauge.center, ['设定电压', '7.000', 'V']);
  gauge.key(0, 'keydown', 'Escape');
  gauge.pointer(0, 'pointerup', 7);
  assert.deepEqual(gauge.commits, []);
  assert.equal(gauge.value(0), 4.99);
  assert.equal(gauge.readout, undefined);
});

test('Shift changes 4.990 to 5 without movement; only the matching release commits once', (t) => {
  const gauge = mountGauge(t);
  gauge.pointer(0, 'pointerdown', 4.99);
  gauge.key(0, 'keydown', 'Shift', { shiftKey: true });
  assertPreview(gauge, 0, 5);
  gauge.pointer(0, 'pointerup', 4.99, { pointerId: 99, shiftKey: true });
  assertPreview(gauge, 0, 5);
  gauge.pointer(0, 'pointerup', 4.99, { shiftKey: true });
  assert.deepEqual(gauge.commits, [[0, 5]]);
  assert.equal(gauge.preview, null);
  assert.equal(gauge.captures.size, 0);
  gauge.pointer(0, 'lostpointercapture', 4.99);
  gauge.pointer(0, 'pointerup', 4.99);
  assert.deepEqual(gauge.commits, [[0, 5]], 'capture loss and duplicate releases cannot recommit');
});

test('releasing and repressing Shift restores the raw 4.990 draft without movement', (t) => {
  const gauge = mountGauge(t);
  gauge.pointer(0, 'pointerdown', 4.99);
  for (let cycle = 0; cycle < 2; cycle += 1) {
    gauge.key(0, 'keydown', 'Shift', { shiftKey: true });
    assertPreview(gauge, 0, 5);
    gauge.key(0, 'keyup', 'Shift');
    assertPreview(gauge, 0, 4.99);
  }
  gauge.pointer(0, 'pointerup', 4.99);
  assert.deepEqual(gauge.commits, [], 'returning to the initial value is a no-op');
});

test('held Shift follows movement and reversals without feeding snapped props into the raw angle', (t) => {
  const gauge = mountGauge(t);
  gauge.pointer(0, 'pointerdown', 4.99, { shiftKey: true });
  assertPreview(gauge, 0, 5);
  for (const [position, expected] of [[5.49, 5], [5.51, 6], [5.49, 5], [4.49, 4], [4.51, 5]]) {
    gauge.pointer(0, 'pointermove', position, { shiftKey: true });
    assertPreview(gauge, 0, expected);
  }
  gauge.key(0, 'keyup', 'Shift');
  assertPreview(gauge, 0, 4.51);
  gauge.pointer(0, 'pointerup', 4.51);
  assert.deepEqual(gauge.commits, [[0, 4.51]]);
});

test('movement shiftKey enables and releases snapping even without separate key events', (t) => {
  const gauge = mountGauge(t);
  gauge.pointer(0, 'pointerdown', 4.99);
  for (const [position, shiftKey, expected] of [[5.24, true, 5], [5.28, false, 5.28], [5.51, true, 6]]) {
    gauge.pointer(0, 'pointermove', position, { shiftKey });
    assertPreview(gauge, 0, expected);
  }
  gauge.pointer(0, 'pointerup', 5.51, { shiftKey: true });
  assert.deepEqual(gauge.commits, [[0, 6]]);
});

for (const [name, index, value, shiftKey] of [
  ['voltage click', 0, 4.99, false], ['current click', 1, 1.25, false], ['already-snapped click', 0, 5, true],
]) test(`${name} does not commit an unchanged value`, (t) => {
  const gauge = mountGauge(t, index === 0 ? { voltageDraft: value.toFixed(3) } : { currentDraft: value.toFixed(3) });
  gauge.pointer(index, 'pointerdown', value, { shiftKey });
  gauge.pointer(index, 'pointerup', value, { shiftKey });
  assert.deepEqual(gauge.commits, []);
  assert.deepEqual(gauge.drafts, []);
  assert.equal(gauge.preview, null);
});

for (const index of [0, 1]) for (const exit of ['pointercancel', 'lostpointercapture', 'blur', 'disabled']) {
  test(`${exit} discards an edited ${index === 0 ? 'voltage' : 'current'} drag and never commits`, (t) => {
    const gauge = mountGauge(t);
    const start = index === 0 ? 4.99 : 1.25;
    gauge.pointer(index, 'pointerdown', start);
    gauge.pointer(index, 'pointermove', start + 1.2, { shiftKey: true });
    assertPreview(gauge, index, Math.round(start + 1.2));
    if (exit === 'blur') gauge.blur();
    else if (exit === 'disabled') gauge.update({ disabled: true });
    else gauge.pointer(index, exit, start + 1.2);
    assert.equal(gauge.preview, null, 'aborting clears the transient parent preview');
    assert.equal(gauge.value(index), start, 'aborting restores the durable draft');
    assert.equal(gauge.captures.size, 0);
    gauge.update({ disabled: false });
    gauge.pointer(index, 'pointerup', start + 1.2);
    assert.deepEqual(gauge.commits, [], 'a late release cannot revive the canceled gesture');
    assert.deepEqual(gauge.drafts, []);
  });
}

test('initially disabled sliders reject pointer and keyboard edits', (t) => {
  const gauge = mountGauge(t, { disabled: true });
  for (const index of [0, 1]) {
    assert.equal(gauge.sliders[index].props['aria-disabled'], true);
    assert.equal(gauge.sliders[index].props.tabIndex, -1);
    gauge.pointer(index, 'pointerdown', 2);
    gauge.pointer(index, 'pointermove', 3, { shiftKey: true });
    gauge.pointer(index, 'pointerup', 3);
    gauge.key(index, 'keydown', 'ArrowUp');
    gauge.key(index, 'keydown', 'End');
  }
  assert.equal(gauge.preview, null);
  assert.equal(gauge.captures.size, 0);
  assert.deepEqual(gauge.drafts, []);
  assert.deepEqual(gauge.commits, []);
});

test('power is read-only: only voltage/current expose sliders, and the power ring does not edit', (t) => {
  const gauge = mountGauge(t);
  assert.deepEqual(gauge.sliders.map(({ props }) => props['aria-valuemax']), [30, 10]);
  assert.equal(gauge.value(0), 4.99, 'controls use drafts, not measured voltage');
  assert.equal(gauge.value(1), 1.25, 'controls use drafts, not measured current');
  gauge.surface('pointerdown', 40);
  gauge.surface('pointermove', 80);
  gauge.surface('pointerup', 80);
  assert.equal(gauge.preview, null);
  assert.equal(gauge.captures.size, 0);
  assert.deepEqual(gauge.drafts, []);
  assert.deepEqual(gauge.commits, []);
});

for (const index of [0, 1]) for (const upper of [false, true]) {
  test(`${index === 0 ? 'voltage' : 'current'} pointer edits clamp at ${upper ? 'maximum' : 'zero'} without wrapping`, (t) => {
    const limit = LIMITS[index], start = upper ? limit - 0.01 : 0.01;
    const position = upper ? limit + 0.5 : -0.5, expected = upper ? limit : 0;
    const gauge = mountGauge(t, index === 0 ? { voltageDraft: start.toFixed(3) } : { currentDraft: start.toFixed(3) });
    gauge.pointer(index, 'pointerdown', start);
    gauge.pointer(index, 'pointermove', position);
    assertPreview(gauge, index, expected);
    gauge.pointer(index, 'pointerup', position);
    assert.deepEqual(gauge.commits, [[index, expected]]);
    assert.equal(gauge.preview, null);
  });
}

for (const [index, step] of [[0, 0.01], [1, 0.001]]) {
  test(`${index === 0 ? 'voltage' : 'current'} keyboard edits only drafts and clamps both endpoints`, (t) => {
    const gauge = mountGauge(t, { voltageDraft: '1.000', currentDraft: '1.000' });
    for (const [key, expected] of [
      ['ArrowUp', 1 + step], ['ArrowDown', 1], ['ArrowRight', 1 + step], ['ArrowLeft', 1],
      ['PageUp', 1 + step * 10], ['PageDown', 1], ['Home', 0], ['ArrowDown', 0], ['ArrowLeft', 0],
      ['End', LIMITS[index]], ['ArrowUp', LIMITS[index]], ['ArrowRight', LIMITS[index]],
    ]) {
      gauge.key(index, 'keydown', key);
      assert.equal(gauge.value(index), Number(expected.toFixed(3)), key);
      assert.deepEqual(gauge.drafts.at(-1), [index, expected.toFixed(3)], key);
    }
    assert.equal(gauge.value(1 - index), 1, 'editing one control leaves the other draft alone');
    assert.deepEqual(gauge.dragEvents, []);
    assert.deepEqual(gauge.commits, []);
  });
}

test('voltage grip honors 0.01V hardware step so readback matches the requested millivolts', (t) => {
  const gauge = mountGauge(t, { voltageDraft: '12.00', voltageStep: 0.01 });
  gauge.pointer(0, 'pointerdown', 12);
  gauge.pointer(0, 'pointermove', 20.458);
  assert.deepEqual(gauge.preview, { index: 0, value: '20.46' });
  gauge.pointer(0, 'pointerup', 20.458);
  assert.deepEqual(gauge.commits, [[0, 20.46]]);
});
