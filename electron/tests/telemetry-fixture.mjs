// Offline only: exercise the production App effects with explicit timer ticks.
// No Electron, DOM, device, server, wall-clock waits or network requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const current = file => readFileSync(new URL(`../renderer/src/${file}`, import.meta.url), 'utf8');

export function compile(file, read = current, suffix = '') {
  const { outputText } = ts.transpileModule(read(file) + suffix, { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } });
  const run = new Function('exports', 'require', 'window', 'document', 'ResizeObserver', outputText);
  return (imports = {}, window, document, observer) => {
    const exports = {};
    run(exports, name => {
      assert.ok(Object.hasOwn(imports, name), `unexpected offline import: ${name}`);
      return imports[name];
    }, window, document, observer);
    return exports;
  };
}

export const history = compile('telemetryHistory.ts')();
export const sample = sequence => ({ sequence, sampledAt: 1_700_000_000_000 + sequence * 10,
  voltageV: 12 + Math.sin(sequence / 7), currentA: sequence % 31 / 13, powerW: sequence % 13,
  temperatureC: 25 + sequence % 5, energyWh: sequence / 1234567, capacityAh: sequence / 8765432,
  mode: 'Cv', outputOn: true, workSeconds: Math.floor(sequence / 100) });
export const batch = (start, length, epoch = 'a', lostSamples = 0) => ({ epoch, lostSamples,
  samples: Array.from({ length }, (_, i) => sample(start + i)) });

export function createApp(read = current, historyModule = history) {
  const load = compile('App.tsx', read);
  const wave = compile('latestFromWave.ts', read)();
  return async function mount(overrides = {}) {
    const state = { sessionId: 'one', sourceKind: 'simulation', hasTelemetry: true, isReplaying: false,
      connection: { mode: 'connected', hostBridge: 'ready' }, sampleRateHz: 100 };
    const pss = { getState: async () => ({ ...state }), getLatest: async () => null,
      getSamples: async () => batch(0, 0), getAutomation: () => ({}), getSettings: () => null,
      getDevices: () => [], getReplayFiles: () => [], getLogs: () => [], getTriggerConfig: () => null,
      getTriggerStatus: () => null, getTriggerCaptures: () => [], ...overrides };
    const slots = [], effects = [], intervals = new Map(), listeners = new Set();
    let index, id = 0, dirty = true, context;
    const window = { pss, matchMedia: () => ({ matches: true }), localStorage: { getItem: () => null },
      setInterval(fn, ms) { intervals.set(++id, { fn, ms }); return id; },
      clearInterval: key => intervals.delete(key),
      setTimeout(fn, ms) { intervals.set(++id, { fn, ms, once: true }); return id; },
      clearTimeout: key => intervals.delete(key) };
    const document = { hidden: false,
      addEventListener(type, fn) { assert.equal(type, 'visibilitychange'); listeners.add(fn); },
      removeEventListener(type, fn) { assert.equal(type, 'visibilitychange'); listeners.delete(fn); } };
    const changed = (slot, deps) => !slot || !deps || deps.some((value, i) => !Object.is(value, slot.deps[i]));
    const react = {
      useRef(value) { return slots[index++] ??= { current: value }; },
      useState(initial) {
        const slot = slots[index++] ??= { value: typeof initial === 'function' ? initial() : initial };
        slot.set ??= next => {
          const value = typeof next === 'function' ? next(slot.value) : next;
          if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
        };
        return [slot.value, slot.set];
      },
      useMemo(fn, deps) {
        const i = index++;
        if (changed(slots[i], deps)) slots[i] = { deps, value: fn() };
        return slots[i].value;
      },
      useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
      useEffect(fn, deps) {
        const i = index++;
        if (changed(slots[i], deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
      },
    };
    const notices = [];
    const jsx = (type, props) => {
      if (props.context) context = props.context;
      if (type === 'div' && (props.role === 'alert' || props.role === 'status')) notices.push(props);
    };
    const { App } = load({ react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-dom': {}, 'lucide-react': {},
      './useDp200Config': { useDp200Config: () => ({}) }, './pages/Dashboard': {}, './pages/InstrumentPages': {},
      './pages/AutomationPage': {}, './pages/TriggerPage': {}, './styles/global.css': {},
      './wavePage': { readWavePage: query => pss.readWavePage(query) },
      './latestFromWave': wave, './telemetryHistory': historyModule }, window, document);
    async function flush() {
      for (let turn = 0; ; turn++) {
        assert.ok(turn < 20, 'effects should settle');
        if (dirty) {
          dirty = false; index = 0;
          notices.length = 0;
          App();
          for (const run of effects.splice(0)) run();
        }
        await new Promise(setImmediate);
        if (!dirty) return;
      }
    }
    await flush();
    return {
      state, pss, flush, notices, get context() { return context; }, get snapshot() { return context.snapshot; },
      refresh() { context.refresh(); return flush(); },
      confirm(setpoint) {
        context.runAction('setpoint', async () => ({ ok: true,
          confirmedSetpoint: { sessionId: context.snapshot.state.sessionId, setpoint } }));
        return flush();
      },
      page(name) { context.openPage(name); return flush(); },
      preview() { context.togglePreview(); return flush(); },
      hide(hidden) { document.hidden = hidden; for (const fn of listeners) fn(); return flush(); },
      tick(ms) {
        for (const [key, timer] of [...intervals]) {
          if (timer.ms !== ms || !intervals.has(key)) continue;
          if (timer.once) intervals.delete(key);
          timer.fn();
        }
        return flush();
      },
      dispose() {
        for (const slot of slots) slot.cleanup?.();
        assert.equal(intervals.size, 0);
        assert.equal(listeners.size, 0);
      },
    };
  };
}
