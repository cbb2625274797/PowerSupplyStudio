// Run from electron/: node --test tests/scope-chart.test.mjs
// Purely offline: execute the unmodified production component with deterministic
// React lifecycle, canvas, event and clock doubles. No DOM, Electron or API host.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const COMPONENTS = new URL('../renderer/src/components/', import.meta.url);
const CHANNELS = ['voltageV', 'currentA', 'powerW', 'temperatureC', 'energyWh', 'capacityAh'];
const COLORS = {
  voltageV: '#a394ff', currentA: '#f79ab0', powerW: '#e8b86e',
  temperatureC: '#72d9ad', energyWh: '#5ac8fa', capacityAh: '#b3afc7',
};
const STATISTICS = [
  'min', 'max', 'avg', 'rms', 'peakToPeak', 'stddev', 'absolutePeak',
  'coefficientOfVariation', 'crestFactor', 'windowDelta',
];
const BASE_TIME = 1_700_000_000_000;

function compile(name) {
  const filename = fileURLToPath(new URL(name, COMPONENTS));
  const result = ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName: filename,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const errors = (result.diagnostics ?? []).filter((entry) => entry.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0, errors.map((entry) => ts.flattenDiagnosticMessageText(entry.messageText, '\n')).join('\n'));
  return { filename, code: result.outputText };
}

// Transpile once, but give every mounted chart its own VM and engine lifecycle.
// Neither compilation nor the module loader rewrites/instruments production code.
const modelModule = compile('scopeModel.ts');
const traceModule = compile('scopeTrace.ts');
const webglModule = compile('scopeWebGL.ts');
const chartModule = compile('ScopeChart.tsx');
const workbenchModule = compile('ScopeWorkbench.tsx');

function offlineLoader(sandbox) {
  return ({ code, filename }, imports) => {
    const module = { exports: {} };
    const execute = vm.runInContext(`(function (require, module, exports) {\n${code}\n})`, sandbox, { filename });
    execute((name) => {
      assert.ok(Object.hasOwn(imports, name), `offline module import is not allowed: ${name}`);
      return imports[name];
    }, module, module.exports);
    return module.exports;
  };
}

function createClock(frameInterval = 40) {
  let now = 0;
  let nextId = 1;
  const jobs = new Map();
  const schedule = (callback, delay, frame) => {
    const id = nextId++;
    jobs.set(id, { at: now + delay, callback, frame });
    return id;
  };
  function drain(until = Infinity) {
    for (let iteration = 0; jobs.size > 0; iteration += 1) {
      assert.ok(iteration < 1000, 'the offline chart must settle without a real-time wait');
      const [id, job] = [...jobs].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (job.at > until) break;
      jobs.delete(id);
      now = job.at;
      if (job.frame) job.callback(now);
      else job.callback();
    }
    if (Number.isFinite(until)) now = until;
  }
  return {
    get now() { return now; },
    get pending() { return jobs.size; },
    requestAnimationFrame: (callback) => schedule(callback, frameInterval, true),
    setTimeout: (callback, delay) => schedule(callback, Math.max(0, delay), false),
    cancel: (id) => jobs.delete(id),
    advance(milliseconds) {
      assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0, 'advance the offline clock forwards');
      drain(now + milliseconds);
    },
    flush() { drain(); },
  };
}

function createCanvasContext() {
  const stateKeys = ['strokeStyle', 'fillStyle', 'lineWidth', 'globalAlpha', 'font', 'textAlign', 'textBaseline', 'lineJoin', 'lineCap'];
  const stack = [];
  let path = [];
  const context = {
    strokeStyle: '#000000', fillStyle: '#000000', lineWidth: 1, globalAlpha: 1,
    font: '', textAlign: 'start', textBaseline: 'alphabetic', lineJoin: 'miter', lineCap: 'butt',
    paints: 0, strokeColors: [], bitmapPaints: 0,
    transform: [1, 0, 0, 1, 0, 0],
    // A freshly allocated transparent canvas can be drawn before its first clear.
    frame: { rect: null, strokes: [], texts: [], images: [], clips: [] },
    save() { stack.push(Object.fromEntries(stateKeys.map((key) => [key, this[key]]))); },
    restore() {
      assert.ok(stack.length > 0, 'canvas save/restore must be balanced');
      Object.assign(this, stack.pop());
    },
    setTransform(...values) { this.transform = values; },
    clearRect(...rect) {
      assert.equal(stack.length, 0, 'each paint must restore canvas state');
      this.paints += 1;
      this.frame = { rect, strokes: [], texts: [], images: [], clips: [] };
    },
    drawImage(source, ...coordinates) {
      assert.ok(source.context?.frame, 'a strip must be painted before it is reused');
      assert.ok(coordinates.every(Number.isFinite), 'valid bitmap coordinates');
      this.bitmapPaints += 1;
      this.frame.images.push({ source, coordinates });
    },
    beginPath() { path = []; },
    closePath() { path.push(['closePath']); },
    stroke() {
      this.strokeColors.push(this.strokeStyle);
      this.frame.strokes.push({ color: this.strokeStyle, width: this.lineWidth, path: structuredClone(path) });
    },
    fill() {},
    clip() { if (path[0]?.[0] === 'rect') this.frame.clips.push(path[0].slice(1)); },
    fillRect() {},
    setLineDash() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    fillText(text, x, y) { this.frame.texts.push({ text: String(text), x, y }); },
    createLinearGradient() { return { addColorStop() {} }; },
  };
  for (const method of ['moveTo', 'lineTo', 'quadraticCurveTo', 'arc', 'rect']) {
    context[method] = (...values) => {
      assert.ok(values.every(Number.isFinite), `${method} must not receive NaN/Infinity`);
      path.push([method, ...values]);
    };
  }
  return context;
}

// This is an interface double, not a replacement renderer or GLSL rasterizer.
// Production shaders/programs, buffer writes, attributes and draws all run through
// the real scopeWebGL module; retain just enough state to inspect submitted data.
function createWebGLContext(canvas, { failure } = {}) {
  let nextId = 1;
  let generation = 0;
  let lost = false;
  let vertexArray = null;
  let viewport = [];
  let scissor = [];
  const bindings = new Map();
  const storage = new Map();
  const arrays = new Map([[null, new Map()]]);
  const uniforms = new Map();
  const locations = new Map();
  const shaderStatus = new Map();
  const attachedShaders = new Map();
  const programStatus = new Map();
  const resources = Object.fromEntries(['Buffer', 'VertexArray', 'Shader', 'Program'].map((kind) => [kind, new Set()]));
  const calls = [];
  const allocations = [];
  const uploads = [];
  const draws = [];
  const shaderSources = [];
  const constants = {
    NO_ERROR: 0, ARRAY_BUFFER: 0x8892, FLOAT: 0x1406,
    STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8, STREAM_DRAW: 0x88e0,
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
    TRIANGLE_STRIP: 5, COLOR_BUFFER_BIT: 0x4000, FRAMEBUFFER_COMPLETE: 0x8cd5,
    BLEND: 0x0be2, SCISSOR_TEST: 0x0c11, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303,
  };
  const record = (name, args) => calls.push({ name, args });
  const attributes = () => arrays.get(vertexArray);
  const attribute = (index) => {
    if (!attributes().has(index)) attributes().set(index, { index, divisor: 0 });
    return attributes().get(index);
  };
  const bound = (target) => {
    assert.ok(!lost, 'do not upload to a lost context');
    const buffer = bindings.get(target);
    assert.ok(resources.Buffer.has(buffer), 'bind a live buffer before uploading');
    return buffer;
  };
  const values = (data, sourceOffset = 0, length = 0) => {
    assert.ok(ArrayBuffer.isView(data), 'upload typed vertex data');
    const count = length || data.length - sourceOffset;
    assert.ok(Number.isInteger(sourceOffset) && sourceOffset >= 0 && Number.isInteger(count) && count >= 0
      && sourceOffset + count <= data.length, 'upload a valid typed-array element range');
    return new Uint8Array(data.buffer, data.byteOffset + sourceOffset * data.BYTES_PER_ELEMENT, count * data.BYTES_PER_ELEMENT);
  };
  const api = {
    ...constants, canvas, calls, allocations, uploads, draws, resources, shaderSources,
    get drawingBufferWidth() { return canvas.width; },
    get drawingBufferHeight() { return canvas.height; },
    get lastViewport() { return viewport; },
    getError: () => constants.NO_ERROR,
    isContextLost: () => lost,
    getContextAttributes: () => ({ alpha: true, antialias: true }),
    getExtension: () => null,
    getParameter: () => 16,
    getShaderParameter: (shader) => shaderStatus.get(shader) ?? false,
    getProgramParameter: (program) => programStatus.get(program) ?? false,
    getShaderInfoLog: () => 'offline shader compile failure',
    getProgramInfoLog: () => 'offline program link failure',
    checkFramebufferStatus: () => constants.FRAMEBUFFER_COMPLETE,
    getUniformLocation: (_program, name) => ({ name }),
    getAttribLocation(_program, name) {
      if (!locations.has(name)) locations.set(name, locations.size);
      return locations.get(name);
    },
    shaderSource(shader, source) { shaderSources.push({ shader, source }); },
    compileShader(shader) { shaderStatus.set(shader, failure !== 'shader'); },
    attachShader(program, shader) {
      if (!attachedShaders.has(program)) attachedShaders.set(program, []);
      attachedShaders.get(program).push(shader);
    },
    linkProgram(program) {
      record('linkProgram', [program]);
      const attached = attachedShaders.get(program) ?? [];
      programStatus.set(program, failure !== 'link' && attached.length >= 2 && attached.every((shader) => shaderStatus.get(shader)));
    },
    bindBuffer(target, buffer) { bindings.set(target, buffer); },
    bindVertexArray(array) {
      vertexArray = array;
      if (!arrays.has(array)) arrays.set(array, new Map());
    },
    vertexAttribPointer(index, size, type, normalized, stride, offset) {
      Object.assign(attribute(index), { buffer: bindings.get(constants.ARRAY_BUFFER), size, type, normalized, stride, offset });
    },
    vertexAttribDivisor(index, divisor) { attribute(index).divisor = divisor; },
    bufferData(target, data, usage) {
      const buffer = bound(target);
      const bytes = typeof data === 'number' ? new Uint8Array(data) : values(data).slice();
      storage.set(buffer, bytes);
      allocations.push({ buffer, byteLength: bytes.length, usage, data: typeof data === 'number' ? null : Array.from(data) });
    },
    bufferSubData(target, offset, data, sourceOffset, length) {
      const buffer = bound(target);
      const bytes = values(data, sourceOffset, length);
      assert.ok(storage.has(buffer) && offset >= 0 && offset + bytes.length <= storage.get(buffer).length,
        'incremental upload stays within its allocated buffer');
      storage.get(buffer).set(bytes, offset);
      uploads.push({ buffer, offset, sourceOffset: sourceOffset ?? 0, length: bytes.length / data.BYTES_PER_ELEMENT,
        sourceLength: data.length, data: Array.from(new Float32Array(bytes.slice().buffer)) });
    },
    viewport(...rect) { viewport = rect; },
    scissor(...rect) { scissor = rect; },
    drawArraysInstanced(mode, first, count, instances) {
      assert.ok(!lost, 'do not draw using a lost context');
      const inputs = [...attributes().values()].filter((entry) => entry.buffer);
      for (const { buffer } of inputs) {
        assert.ok(resources.Buffer.has(buffer) && buffer.generation === generation, 'draw only with current, live buffers');
      }
      draws.push({ mode, first, count, instances, attributes: inputs.map((entry) => ({ ...entry })),
        uniforms: structuredClone(Object.fromEntries(uniforms)), viewport: [...viewport], scissor: [...scissor] });
    },
    readBuffer(buffer) {
      assert.ok(storage.has(buffer), 'the submitted buffer still contains vertex data');
      const bytes = storage.get(buffer);
      return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    },
    setContextLost(value) {
      lost = value;
      if (value) {
        for (const set of Object.values(resources)) set.clear();
        storage.clear();
        bindings.clear();
        arrays.clear();
        arrays.set(null, new Map());
        vertexArray = null;
        uniforms.clear();
        generation += 1;
      }
    },
  };
  for (const [kind, live] of Object.entries(resources)) {
    api[`create${kind}`] = () => {
      assert.ok(!lost, `do not create ${kind} on a lost context`);
      const resource = { kind, id: nextId++, generation };
      live.add(resource);
      record(`create${kind}`, [resource]);
      return resource;
    };
    api[`delete${kind}`] = (resource) => {
      live.delete(resource);
      if (kind === 'Buffer') storage.delete(resource);
      record(`delete${kind}`, [resource]);
    };
  }
  return new Proxy(api, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key !== 'string') return undefined;
      if (/^[A-Z][A-Z0-9_]+$/.test(key)) return target[key] = 0x10000 + nextId++;
      return target[key] = (...args) => {
        record(key, args);
        if (key.startsWith('uniform')) uniforms.set(args[0]?.name, args.slice(1).map((value) =>
          ArrayBuffer.isView(value) ? Array.from(value) : value));
      };
    },
  });
}

function mountChart(t, overrides = {}, environment = {}) {
  const clock = createClock(environment.frameInterval ?? 40);
  const context = createCanvasContext();
  const layers = {};
  const listeners = new Map();
  const gpuListeners = new Map();
  const observers = new Set();
  const captures = new Set();
  const host = { clientWidth: environment.width ?? 640, clientHeight: environment.height ?? 480 };
  const summary = { textContent: '' };
  const canvas = {
    width: 0, height: 0, style: {}, dataset: {},
    getContext(kind) { assert.equal(kind, '2d'); return context; },
    getBoundingClientRect() { return { left: 0, top: 0, width: host.clientWidth, height: host.clientHeight }; },
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
    },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
    setPointerCapture(id) { captures.add(id); },
    hasPointerCapture(id) { return captures.has(id); },
    releasePointerCapture(id) { captures.delete(id); },
  };
  const gpu = {
    width: 0, height: 0, style: {}, dataset: {},
    getContext(kind) { assert.equal(kind, 'webgl2'); return gl; },
    addEventListener(type, callback) {
      if (!gpuListeners.has(type)) gpuListeners.set(type, new Set());
      gpuListeners.get(type).add(callback);
    },
    removeEventListener(type, callback) { gpuListeners.get(type)?.delete(callback); },
  };
  const gl = environment.webgl ? createWebGLContext(gpu, environment.webgl === true ? {} : environment.webgl) : null;
  const mediaListeners = new Map();
  const window = {
    devicePixelRatio: environment.devicePixelRatio ?? 1,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancel,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.cancel,
    matchMedia: (query) => ({
      matches: environment.reducedMotion ?? true,
      addEventListener(type, callback) { assert.equal(type, 'change'); mediaListeners.set(callback, query); },
      removeEventListener(type, callback) { assert.equal(type, 'change'); mediaListeners.delete(callback); },
    }),
  };

  // Only the hooks used by this component are needed. Refs persist across prop
  // updates; DOM refs are committed before effects; [] effects mount only once.
  const slots = [];
  let hookIndex = 0;
  let pendingEffects = [];
  const react = {
    forwardRef: (render) => render,
    useRef(initial) {
      const index = hookIndex++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(callback, deps) {
      const index = hookIndex++;
      const previous = slots[index];
      if (!previous || deps === undefined || deps.length !== previous.deps?.length
        || deps.some((value, at) => !Object.is(value, previous.deps[at]))) {
        pendingEffects.push({ index, callback, deps });
      }
    },
    useImperativeHandle(ref, create, deps) {
      react.useEffect(() => {
        ref.current = create();
        return () => { ref.current = null; };
      }, deps);
    },
  };
  const jsx = (type, props) => ({ type, props });
  const body = {};
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [BASE_TIME + clock.now])); }
    static now() { return BASE_TIME + clock.now; }
  }
  const strips = [];
  const createElement = environment.strips ? (name) => {
    assert.equal(name, 'canvas');
    const strip = {
      width: 0, height: 0, context: createCanvasContext(),
      getContext(kind) { assert.equal(kind, '2d'); return this.context; },
    };
    strips.push(strip);
    return strip;
  } : undefined;
  const sandbox = vm.createContext({
    window,
    document: { body, activeElement: body, createElement },
    performance: { now: () => clock.now },
    Date: ClockDate,
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(element) { assert.equal(element, host); observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  const load = offlineLoader(sandbox);
  const model = load(modelModule, {});
  const { ScopeChart } = load(chartModule, {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    './scopeModel': model,
    './scopeTrace': load(traceModule, { './scopeModel': model }),
    './scopeWebGL': load(webglModule, { './scopeModel': model }),
  });
  const statsEvents = [];
  const yEvents = [];
  const viewEvents = [];
  const pausedEvents = [];
  const windowEvents = [];
  const ref = { current: null };
  let props = {
    samples: [], sampleEpoch: 'offline-epoch-a', visibleChannels: CHANNELS,
    enabledStatistics: STATISTICS, windowSeconds: 10, paused: false,
    showCursors: false, cursorChannel: 'voltageV', stacked: true,
    showGrid: true, smoothScroll: true, highlightChannel: null,
    onStats: (stats) => statsEvents.push(structuredClone(stats)),
    onYStateChange: (keys) => yEvents.push([...keys]),
    onViewInfo: (info) => viewEvents.push(info),
    onPausedChange: (paused) => pausedEvents.push(paused),
    onWindowChange: (seconds) => windowEvents.push(seconds),
    ...overrides,
  };
  function commitRefs(element) {
    if (!element || typeof element !== 'object') return;
    if (Array.isArray(element)) { element.forEach(commitRefs); return; }
    if (element.props.ref) {
      const role = element.props['data-layer'];
      if (element.type === 'canvas' && role && role !== 'gpu' && !layers[role]) {
        const ctx = createCanvasContext();
        layers[role] = {
          width: 0, height: 0, context: ctx,
          getContext(kind) { assert.equal(kind, '2d'); return ctx; },
        };
      }
      const node = element.type === 'canvas' ? (role === 'gpu' ? gpu : role ? layers[role] : canvas)
        : element.props.className === 'scope-chart-stage' ? host : summary;
      element.props.ref.current = node;
    }
    commitRefs(element.props.children);
  }
  function render() {
    hookIndex = 0;
    pendingEffects = [];
    commitRefs(ScopeChart(props, ref));
    for (const { index, callback, deps } of pendingEffects) {
      slots[index]?.cleanup?.();
      slots[index] = { deps, cleanup: callback() };
    }
  }
  let mounted = true;
  function unmount() {
    if (!mounted) return;
    mounted = false;
    for (const slot of slots) slot?.cleanup?.();
    assert.equal(clock.pending, 0, 'unmount cancels pending chart work');
    assert.equal(observers.size, 0, 'unmount disconnects the resize observer');
    assert.equal(mediaListeners.size, 0, 'unmount removes the media listener');
    assert.ok([...listeners.values()].every((callbacks) => callbacks.size === 0), 'unmount removes canvas listeners');
    assert.ok([...gpuListeners.values()].every((callbacks) => callbacks.size === 0), 'unmount removes GPU context listeners');
    if (gl) {
      for (const [kind, live] of Object.entries(gl.resources)) assert.equal(live.size, 0, `unmount releases live GL ${kind} objects`);
    }
  }
  t.after(unmount);
  render();
  clock.flush();
  assert.ok(context.paints > 0, 'the real component must paint');
  if (!gl) assert.equal(canvas.dataset.renderer, 'canvas2d', 'missing WebGL2 keeps the default Canvas2D renderer');
  return {
    canvas, gpu, gl, context, layers, host, summary, statsEvents, yEvents, viewEvents, pausedEvents, windowEvents, strips, clock,
    unmount,
    gpuEvent(type, settle = true) {
      const callbacks = gpuListeners.get(type);
      assert.ok(callbacks?.size > 0, `production registered ${type} on the GPU canvas`);
      gl?.setContextLost(type === 'webglcontextlost');
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const callback of callbacks) callback(event);
      if (settle) clock.flush();
      return event;
    },
    get props() { return props; },
    get handle() { return ref.current; },
    get stats() {
      assert.ok(statsEvents.length > 0, 'statistics must come from the production onStats callback');
      return statsEvents.at(-1);
    },
    update(patch, settle = true) { props = { ...props, ...patch }; render(); if (settle) clock.flush(); },
    flush() { clock.flush(); },
    resize(width, height, devicePixelRatio = window.devicePixelRatio) {
      host.clientWidth = width;
      host.clientHeight = height;
      window.devicePixelRatio = devicePixelRatio;
      for (const observer of observers) observer.callback([]);
      clock.flush();
    },
    changeDisplayScale(dpr) {
      const previous = window.devicePixelRatio;
      window.devicePixelRatio = dpr;
      for (const [callback, query] of [...mediaListeners]) {
        if (query === `(resolution: ${previous}dppx)`) callback({ matches: false });
      }
      clock.flush();
    },
    pointer(type, x, y, extra = {}, settle = true) {
      const callbacks = listeners.get(type);
      assert.ok(callbacks?.size > 0, `production registered ${type}`);
      const event = {
        clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 1, shiftKey: false, preventDefault() {}, ...extra,
      };
      for (const callback of callbacks) callback(event);
      if (settle) clock.flush();
    },
    trace(key) {
      const traces = context.frame.strokes.filter((entry) => entry.color === COLORS[key]);
      assert.equal(traces.length, 1, `${key} has one primary trace per paint`);
      return structuredClone(traces[0].path);
    },
  };
}

function layerPaints(chart) {
  return Object.fromEntries(Object.entries({ waveform: chart.canvas, ...chart.layers })
    .map(([name, canvas]) => [name, canvas.getContext('2d').paints]));
}

function sampleAt(index, interval = 50, extra = {}) {
  return {
    sequence: index + 1, sampledAt: BASE_TIME + index * interval,
    voltageV: 12 + (index % 17 - 8) / 100,
    currentA: (index % 13 - 6) / 10,
    powerW: index % 11 - 4,
    temperatureC: 24 + (index % 7) / 8,
    energyWh: index / 100,
    capacityAh: index / 1000,
    ...extra,
  };
}

function series(count = 241, interval = 50, extra = () => ({})) {
  return Array.from({ length: count }, (_, index) => sampleAt(index, interval, extra(index)));
}

function observeValue(sample, key = 'voltageV') {
  let reads = 0;
  const value = sample[key];
  Object.defineProperty(sample, key, { enumerable: true, get() { reads += 1; return value; } });
  return { get reads() { return reads; }, reset() { reads = 0; } };
}

// Independent two-pass oracle, deliberately unrelated to column/bucket caches.
function expectedStats(samples, { windowSeconds = 10, viewEnd, visibleChannels = CHANNELS, enabledStatistics = STATISTICS } = {}) {
  const ordered = samples.filter((sample) => sample.sampledAt != null && Number.isFinite(sample.sampledAt))
    .slice().sort((a, b) => a.sampledAt - b.sampledAt);
  const end = viewEnd ?? ordered.at(-1)?.sampledAt ?? BASE_TIME;
  const visible = ordered.filter((sample) => sample.sampledAt >= end - windowSeconds * 1000 && sample.sampledAt <= end);
  return Object.fromEntries(CHANNELS.map((key) => {
    const values = visibleChannels.includes(key)
      ? visible.map((sample) => sample[key]).filter((value) => value != null && Number.isFinite(value)) : [];
    const stats = { last: null, ...Object.fromEntries(STATISTICS.map((name) => [name, null])), count: values.length };
    if (values.length) {
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      const rms = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
      const deviation = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
      const min = Math.min(...values);
      const max = Math.max(...values);
      const peak = Math.max(...values.map(Math.abs));
      const calculated = {
        min, max, avg: mean, rms, peakToPeak: max - min, stddev: deviation, absolutePeak: peak,
        coefficientOfVariation: Math.abs(mean) > peak * 1e-12 ? deviation / Math.abs(mean) * 100 : null,
        crestFactor: rms > peak * 1e-12 ? peak / rms : null,
        windowDelta: values.at(-1) - values[0],
      };
      stats.last = values.at(-1);
      for (const name of enabledStatistics) stats[name] = calculated[name];
    }
    return [key, stats];
  }));
}

function assertStats(actual, expected, label = '') {
  assert.deepEqual(Object.keys(actual).sort(), CHANNELS.slice().sort(), `${label}: all channel entries`);
  for (const key of CHANNELS) {
    assert.deepEqual(Object.keys(actual[key]).sort(), Object.keys(expected[key]).sort(), `${label}: ${key} fields`);
    for (const [name, value] of Object.entries(expected[key])) {
      const received = actual[key][name];
      const message = `${label}: ${key}.${name}, expected ${value}, received ${received}`;
      if (value === null || name === 'count') assert.equal(received, value, message);
      else {
        assert.ok(Number.isFinite(received), message);
        assert.ok(Math.abs(received - value) <= 1e-9 * Math.max(1, Math.abs(value)), message);
      }
    }
  }
}

function assertNoCanvasHistory(chart) {
  assert.equal(chart.context.bitmapPaints, 0, 'WebGL never composites Canvas2D history bitmaps');
  assert.equal(chart.strips.length, 0, 'WebGL never allocates Canvas2D history strips');
  assert.ok(chart.context.strokeColors.every((color) => !Object.values(COLORS).includes(color)),
    'WebGL never falls through to Canvas2D channel history paths, even during animation');
}

function instanceInputs(draw) {
  const inputs = draw.attributes.filter(({ divisor }) => divisor === 1);
  assert.ok(inputs.length > 0, 'raw adjacent points are instanced attributes');
  assert.equal(new Set(inputs.map(({ buffer }) => buffer)).size, 1, 'one sample buffer per channel');
  return inputs;
}

function assertGLFrame(chart, channels, rawCount) {
  const { gl } = chart;
  assert.equal(chart.canvas.dataset.renderer, 'webgl2', 'the production engine selected WebGL2');
  assert.ok(gl.shaderSources.length >= 2, 'the real module compiled its shaders');
  const frame = gl.draws.slice(-channels.length);
  assert.equal(frame.length, channels.length, 'each valid visible channel submits a draw');
  const buffers = frame.map((draw) => {
    assert.deepEqual([draw.mode, draw.first, draw.count, draw.instances], [gl.TRIANGLE_STRIP, 0, 4, rawCount - 1],
      'draw all raw segments, not pixel columns or only finite endpoints');
    return instanceInputs(draw)[0].buffer;
  });
  assert.equal(new Set(buffers).size, channels.length, 'channels do not share sample storage');
  return frame;
}

function assertRawPoints(chart, draw, samples, key) {
  const inputs = instanceInputs(draw);
  assert.ok(inputs.every(({ stride }) => stride === 12), 'each raw point occupies three floats');
  const start = Math.min(...inputs.map(({ offset }) => offset)) / 4;
  const storage = chart.gl.readBuffer(inputs[0].buffer);
  const points = Array.from({ length: draw.instances + 1 }, (_, index) => Array.from(storage.slice(start + index * 3, start + index * 3 + 3)));
  const valid = samples.findIndex((sample) => sample[key] != null && Number.isFinite(sample[key]));
  assert.ok(valid >= 0, 'this channel has finite raw data');
  const error = samples.findIndex((sample, index) => {
    const point = points[index];
    const finite = sample[key] != null && Number.isFinite(sample[key]);
    return point.length !== 3 || !point.every(Number.isFinite) || point[2] !== Number(finite)
      || Math.abs(point[0] - points[0][0] - (sample.sampledAt - samples[0].sampledAt)) > 0.001
      || (finite && Math.abs(point[1] - points[valid][1] - (sample[key] - samples[valid][key])) > 0.0001);
  });
  assert.equal(error, -1, `${key}: GPU storage preserves relative raw times/values and invalid-value breaks`);
}

const DENSITIES = [
  { name: 'direct columns', count: 241, interval: 50, windowSeconds: 10 },
  // 50 ms buckets fit in 60 s / 608 columns, and > 2 columns of samples exist.
  // The 13 ms offset makes both view and rolling-retention boundaries partial buckets.
  { name: 'dense 50 ms buckets', count: 8001, interval: 10, windowSeconds: 60 },
];

function fixture({ count, interval }) {
  return series(count, interval, (index) => ({
    sampledAt: BASE_TIME + 13 + index * interval,
    voltageV: index % 101 === 7 ? null : index % 887 === 11 ? 80 : 12 + (index % 17 - 8) / 100,
    currentA: index % 79 === 9 ? null : (index % 13 - 6) / 10,
  }));
}

test('smooth scrolling: workbench persists the toggle and tolerates unavailable storage', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
  function mount(localStorage) {
    const load = offlineLoader(vm.createContext({ window: { localStorage } }));
    const state = [];
    let index, toggle, chart;
    const jsx = (type, props) => {
      if (type === 'button' && props.children === '平滑滚动') toggle = props;
      if (type === 'ScopeChart') chart = props;
      return { type, props };
    };
    const { ScopeWorkbench } = load(workbenchModule, {
      react: {
        useEffect() {}, useRef: () => ({ current: null }), useMemo: (create) => create(),
        useState(initial) {
          const at = index++;
          if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial;
          return [state[at], (value) => { state[at] = value; }];
        },
      },
      'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, './Dropdown': {},
      './scopeModel': load(modelModule, {}), './ScopeChart': { ScopeChart: 'ScopeChart' },
    });
    return (expected) => {
      index = 0;
      ScopeWorkbench({ context: { snapshot: { samples: [], replayFiles: [] } } });
      assert.equal(toggle['aria-pressed'], expected);
      assert.equal(chart.smoothScroll, expected);
      return toggle.onClick;
    };
  }
  const render = mount(storage);
  render(true)();
  render(false);
  mount(storage)(false)();
  mount(storage)(true);
  const blocked = mount(undefined);
  blocked(true)();
  blocked(false);
});

test('scope settings: presentation choices persist across remounts and corrupt storage falls back', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
  const textOf = (node) => {
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    return node && typeof node === 'object' && node.props ? textOf(node.props.children) : '';
  };
  function makeRuntime(localStorage) {
    const load = offlineLoader(vm.createContext({ window: { localStorage, addEventListener() {}, removeEventListener() {} } }));
    const model = load(modelModule, {});
    const slots = [];
    let index = 0, pending = [], chart = null, controls = {};
    const changed = (slot, deps) => !slot || !deps || deps.some((value, i) => !Object.is(value, slot.deps[i]));
    const react = {
      useRef(initial) { const at = index++; slots[at] ??= { current: initial }; return slots[at]; },
      useState(initial) {
        const at = index++;
        slots[at] ??= { value: typeof initial === 'function' ? initial() : initial };
        return [slots[at].value, (value) => {
          slots[at].value = typeof value === 'function' ? value(slots[at].value) : value;
        }];
      },
      useMemo(create, deps) {
        const at = index++;
        if (changed(slots[at], deps)) slots[at] = { deps, value: create() };
        return slots[at].value;
      },
      useEffect(effect, deps) {
        const at = index++;
        if (changed(slots[at], deps)) pending.push(() => {
          slots[at]?.cleanup?.();
          slots[at] = { deps, cleanup: effect() };
        });
      },
    };
    const jsx = (type, props) => {
      if (type === 'ScopeChart') chart = props;
      if (type === 'button') {
        const text = textOf(props.children);
        if (text === '叠加') controls.stacked = props;
        if (text === '网格') controls.grid = props;
        if (props.title === '10 s / 屏') controls.timebase = props;
      }
      return { type, props };
    };
    const { ScopeWorkbench } = load(workbenchModule, {
      react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, './Dropdown': {},
      './scopeModel': model, './ScopeChart': { ScopeChart: 'ScopeChart' },
    });
    const render = () => {
      index = 0; pending = []; chart = null; controls = {};
      ScopeWorkbench({ context: { snapshot: { samples: [], replayFiles: [] } } });
      for (const run of pending) run();
    };
    return { model, render, get chart() { return chart; }, get controls() { return controls; } };
  }
  const defaults = { windowSeconds: 30, stacked: true, showGrid: true,
    visibleChannels: ['voltageV', 'currentA', 'powerW', 'temperatureC'],
    enabledStatistics: ['min', 'max', 'avg', 'rms', 'peakToPeak'] };
  const assertChart = (view, expected) => {
    assert.equal(view.chart.windowSeconds, expected.windowSeconds);
    assert.equal(view.chart.stacked, expected.stacked);
    assert.equal(view.chart.showGrid, expected.showGrid);
    assert.deepEqual([...view.chart.visibleChannels], expected.visibleChannels);
    assert.deepEqual([...view.chart.enabledStatistics], expected.enabledStatistics);
  };
  // First visit renders defaults and writes them.
  let view = makeRuntime(storage);
  view.render();
  assertChart(view, defaults);
  // Change timebase, layout and grid through the real controls.
  view.controls.timebase.onClick();
  view.render();
  view.controls.stacked.onClick();
  view.render();
  view.controls.grid.onClick();
  view.render();
  assert.equal(view.chart.windowSeconds, 10);
  assert.equal(view.chart.stacked, false);
  assert.equal(view.chart.showGrid, false);
  // A fresh mount (page switch or app restart) restores them.
  view = makeRuntime(storage);
  view.render();
  assertChart(view, { ...defaults, windowSeconds: 10, stacked: false, showGrid: false });
  // Hidden channels and statistic choices also survive.
  const model = view.model;
  storage.setItem(model.SCOPE_SETTINGS_KEY, JSON.stringify({ ...model.loadScopeSettings(storage),
    visibleChannels: ['voltageV', 'energyWh'], enabledStatistics: ['max', 'stddev'] }));
  view = makeRuntime(storage);
  view.render();
  assertChart(view, { ...defaults, windowSeconds: 10, stacked: false, showGrid: false,
    visibleChannels: ['voltageV', 'energyWh'], enabledStatistics: ['max', 'stddev'] });
  // Corrupt or invalid storage falls back to defaults without throwing.
  storage.setItem(model.SCOPE_SETTINGS_KEY, '{not json');
  view = makeRuntime(storage);
  view.render();
  assertChart(view, defaults);
  storage.setItem(model.SCOPE_SETTINGS_KEY, JSON.stringify({ windowSeconds: 999, stacked: 'yes',
    visibleChannels: ['bogus'], enabledStatistics: 'all', showGrid: 0, cursorChannel: 'nope' }));
  view = makeRuntime(storage);
  view.render();
  assertChart(view, defaults);
});
test('smooth scrolling: disabling catches up mid-animation and does not move a paused view', (t) => {
  const samples = series(80);
  const chart = mountChart(t, { samples, visibleChannels: ['voltageV'] }, { reducedMotion: false });
  const next = samples.concat(sampleAt(80, 50, { voltageV: 25 }));
  chart.update({ samples: next }, false);
  chart.clock.advance(80);
  assert.notEqual(chart.stats.voltageV.last, 25);
  const before = chart.context.paints;
  chart.update({ smoothScroll: false });
  assert.equal(chart.context.paints - before, 1);
  assert.equal(chart.stats.voltageV.last, 25);
  const later = next.concat(sampleAt(81, 50, { voltageV: 26 }));
  chart.update({ samples: later });
  assert.equal(chart.context.paints - before, 2);
  assert.equal(chart.stats.voltageV.last, 26);
  chart.update({ paused: true });
  chart.update({ smoothScroll: true, samples: later.concat(sampleAt(82)) });
  assert.equal(chart.stats.voltageV.last, 26);
  chart.update({ paused: false });
  const resumed = chart.context.paints;
  chart.update({ samples: later.concat(sampleAt(82), sampleAt(83)) });
  assert.ok(chart.context.paints - resumed > 1, 're-enabling restores live-edge easing');
});

test('five-minute live batches draw the newest point once, without a trailing animation or metadata repaint', (t) => {
  const samples = series(30_000, 10);
  const visibleChannels = CHANNELS.slice(0, 4);
  const chart = mountChart(t, { samples, visibleChannels, windowSeconds: 300 }, {
    width: 2113, height: 1232, devicePixelRatio: 1.5, reducedMotion: false,
  });
  const before = chart.context.paints;
  const next = samples.slice(3).concat(sampleAt(30_000, 10), sampleAt(30_001, 10), sampleAt(30_002, 10, { voltageV: 27 }));
  chart.update({ samples: next });
  assert.equal(chart.context.paints - before, 1, 'only the data arrival should repaint the 4K chart');
  assert.equal(chart.stats.voltageV.last, 27);
  assert.equal(chart.stats.voltageV.count, 30_000);
  assertStats(chart.stats, expectedStats(next, chart.props));
});

test('4K rolling traces reuse native strips and repaint both edges without skipping fractional advances', (t) => {
  let samples = series(30_000, 10);
  const watch = observeValue(samples[15_000]);
  const visibleChannels = CHANNELS.slice(0, 4);
  const chart = mountChart(t, { samples, windowSeconds: 300, visibleChannels }, {
    width: 2113, height: 1232, devicePixelRatio: 1.5, strips: true,
  });
  const scale = chart.canvas.width / 2113;
  const plotWidth = 2081 * scale;
  assert.equal(chart.strips.length, 4);
  for (const strip of chart.strips) {
    assert.equal(strip.width, Math.ceil(plotWidth));
    assert.equal(new Set(strip.context.frame.strokes[0].path.map(([, x]) => x)).size, 3122);
  }
  watch.reset();
  let appended = 0;
  for (const count of [3, 3, 4, 3, 1290]) {
    samples = samples.slice(count).concat(Array.from({ length: count }, (_, i) => sampleAt(30_000 + appended + i, 10)));
    appended += count;
    chart.update({ samples });
    const { images, clips, strokes } = chart.context.frame;
    assert.equal(images.length, 4);
    assert.equal(clips.length, 8);
    for (const [i, { source, coordinates }] of images.entries()) {
      assert.equal(source, chart.strips[i]);
      assert.equal(source.context.paints, 1, 'never copy the composited frame back into the original strip');
      const [sx, , sw, sh, dx, , dw, dh] = coordinates;
      const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`);
      near(sw, dw * scale);
      near(sh, dh * chart.canvas.height / 1232);
      near(sx - (dx - 16) * scale, appended / 30_000 * plotWidth);
      assert.ok(sx >= 0 && sx + sw <= source.width && sw > plotWidth * 0.85);
      const [left, right] = clips.slice(2 * i, 2 * i + 2);
      near(left[0] + left[2], dx);
      near(right[0], dx + dw);
      const edges = strokes.filter((s) => s.color === COLORS[visibleChannels[i]]);
      assert.equal(edges.length, 2);
      assert.ok(edges.flatMap((s) => s.path).length < 2000, 'only the two boundary paths are rebuilt');
      near(edges[1].path.at(-1)[1], 2097);
    }
    assert.equal(watch.reads, 0, 'no interior value scan for the strips or statistics');
  }
  assertStats(chart.stats, expectedStats(samples, chart.props));
});

test('a changed range redraws only its lane; replacement, scale and epoch changes invalidate stale strips', (t) => {
  const samples = series(30_000, 10);
  const chart = mountChart(t, { samples, windowSeconds: 300, visibleChannels: ['voltageV', 'currentA'] }, {
    width: 2113, height: 1232, devicePixelRatio: 1.5, strips: true,
  });
  const [voltage, current] = chart.strips;
  const next = samples.slice(1).concat(sampleAt(30_000, 10, { voltageV: 27 }));
  chart.update({ samples: next });
  assert.equal(voltage.context.paints, 2);
  assert.equal(current.context.paints, 1);
  const fixed = next.slice();
  fixed[16_000] = { ...fixed[16_000], voltageV: 25 };
  chart.update({ samples: fixed });
  const trace = () => chart.context.frame.images[0].source;
  const corrected = trace();
  assert.notEqual(corrected, voltage);
  assert.notDeepEqual(corrected.context.frame.strokes[0].path, voltage.context.frame.strokes[0].path);
  const stats = structuredClone(chart.stats);
  chart.changeDisplayScale(2);
  assert.notEqual(trace(), corrected);
  assert.equal(trace().width, 4162);
  assert.deepEqual(chart.stats, stats);
  const scaled = trace();
  chart.update({ sampleEpoch: 'offline-restart' });
  assert.notEqual(trace(), scaled);
  const stackedStrips = chart.context.frame.images.map(({ source }) => ({ source, height: source.height, paints: source.context.paints }));
  chart.update({ stacked: false });
  const overlayStrips = chart.context.frame.images.map(({ source }) => source);
  assert.equal(overlayStrips.length, 2, 'long overlay views also use native strip caches');
  const scaleY = chart.canvas.height / chart.host.clientHeight;
  const plotHeight = chart.host.clientHeight - 48;
  for (const [index, strip] of overlayStrips.entries()) {
    assert.ok(strip.height >= Math.ceil(plotHeight * scaleY), 'overlay cache spans the full plot height');
    assert.ok(strip.height > stackedStrips[index].height, 'layout change rebuilds stacked-height geometry');
    if (strip === stackedStrips[index].source) assert.ok(strip.context.paints > stackedStrips[index].paints, 'a reused canvas is repainted for overlay');
  }
  const paints = overlayStrips.map((strip) => strip.context.paints);
  const moved = fixed.slice(1).concat(sampleAt(30_001, 10));
  chart.update({ samples: moved });
  assert.deepEqual(chart.context.frame.images.map(({ source }) => source), overlayStrips, 'the next overlay advance reuses its strips');
  assert.deepEqual(overlayStrips.map((strip) => strip.context.paints), paints, 'moving overlay edges do not repaint cached interiors');
  assert.equal(chart.context.frame.clips.length, 4, 'both boundaries of each overlay channel are repainted');
  chart.update({ stacked: true, windowSeconds: 5 });
  assert.equal(chart.context.frame.images.length, 0, 'short time bases use the direct path');
  assertStats(chart.stats, expectedStats(moved, chart.props));
});

test('hover, cursor, Y-range, height and animated-layout redraws reuse aggregation without changing stats', (t) => {
  const samples = series();
  const watch = observeValue(samples[123]);
  const chart = mountChart(t, { samples, visibleChannels: ['voltageV', 'currentA'] }, { reducedMotion: false });
  const baseline = structuredClone(chart.stats);
  assertStats(baseline, expectedStats(samples, chart.props));
  assert.ok(watch.reads > 0, 'the initial aggregation actually reads the interior sample');
  watch.reset();
  const publications = chart.statsEvents.length;
  const stable = (label) => {
    assert.deepEqual(chart.stats, baseline, `${label}: stats remain unchanged`);
    assert.equal(chart.statsEvents.length, publications, `${label}: no duplicate stats publication`);
    // This interior sample is neither a hover/cursor selection nor the live head.
    // Reading it would demonstrate an unwanted full rescan, not a timing failure.
    assert.equal(watch.reads, 0, `${label}: cached time columns are reused`);
  };
  const initialTrace = chart.trace('voltageV');
  chart.pointer('pointermove', 338, 220, { buttons: 0 });
  assert.ok(chart.layers.interaction.context.frame.texts.some(({ text }) => text.endsWith(' V')), 'hover tooltip renders a real sample');
  assert.deepEqual(chart.trace('voltageV'), initialTrace);
  stable('hover');
  chart.pointer('pointerleave', 338, 220, { buttons: 0 });
  stable('hover leave');

  chart.update({ showCursors: true });
  assert.ok(chart.summary.textContent.includes('Δt'), 'cursor summary is produced by the engine');
  const cursorX = 16 + (640 - 32) * 0.3;
  chart.pointer('pointerdown', cursorX, 120);
  chart.pointer('pointermove', cursorX + 40, 120);
  chart.pointer('pointerup', cursorX + 40, 120);
  chart.handle.resetCursors();
  chart.flush();
  chart.handle.clearCursors();
  chart.flush();
  stable('cursor drag/reset/clear');

  chart.handle.zoomY(0.5, 0.5, ['voltageV']);
  chart.flush();
  assert.notDeepEqual(chart.trace('voltageV'), initialTrace, 'manual Y zoom actually changes geometry');
  assert.deepEqual(chart.yEvents.at(-1), ['voltageV']);
  stable('manual Y range');
  chart.handle.resetY();
  chart.flush();
  assert.deepEqual(chart.trace('voltageV'), initialTrace, 'auto-range restores the original trace');
  stable('reset Y');

  const currentTrace = chart.trace('currentA');
  const beforeAnimation = chart.context.paints;
  chart.update({ stacked: false, highlightChannel: 'currentA' });
  assert.ok(chart.context.paints - beforeAnimation > 1, 'the real layout animation paints intermediate frames');
  assert.notDeepEqual(chart.trace('currentA'), currentTrace, 'layout really changes lane geometry');
  stable('animated layout and highlight');
  chart.resize(640, 600);
  stable('height-only resize');
  chart.update({ showGrid: false });
  stable('grid toggle');
});

test('layer isolation: repeated hover, leave and X/Y cursor controls paint only interaction', (t) => {
  const chart = mountChart(t, { samples: series(), visibleChannels: ['voltageV'] });
  const interaction = chart.layers.interaction.context;
  const baseline = layerPaints(chart);
  const publications = chart.statsEvents.length;
  const stable = (label) => {
    const paints = layerPaints(chart);
    for (const key of ['waveform', 'grid', 'readout']) assert.equal(paints[key], baseline[key], `${label}: ${key} stays cached`);
    assert.equal(chart.statsEvents.length, publications, `${label}: no duplicate statistics`);
  };
  let previous = structuredClone(interaction.frame);
  for (const x of [200, 338, 450, 280]) {
    chart.pointer('pointermove', x, 220, { buttons: 0 });
    // The first transparent interaction frame need not call clearRect.
    assert.notDeepEqual(interaction.frame, previous, 'each hover actually updates the interaction drawing');
    assert.ok(interaction.frame.texts.some(({ text }) => text.endsWith(' V')));
    stable('hover');
    previous = structuredClone(interaction.frame);
  }
  chart.pointer('pointerleave', 280, 220, { buttons: 0 });
  assert.equal(interaction.frame.texts.length + interaction.frame.strokes.length, 0, 'leave removes the old tooltip');
  stable('leave');

  chart.update({ showCursors: true });
  assert.deepEqual(interaction.frame.texts.map(({ text }) => text), ['X1', 'X2', 'Y1', 'Y2']);
  stable('enable cursors');
  for (const [index, id] of ['X1', 'X2', 'Y1', 'Y2'].entries()) {
    const [[, x1, y1], [, x2, y2]] = interaction.frame.strokes[index].path;
    const vertical = id.startsWith('X');
    const x = vertical ? x1 : (x1 + x2) / 2;
    const y = vertical ? (y1 + y2) / 2 : y1;
    const nextX = x + (vertical ? 24 : 0);
    const nextY = y + (vertical ? 0 : 24);
    const summary = chart.summary.textContent;
    chart.pointer('pointerdown', x, y);
    chart.pointer('pointermove', nextX, nextY);
    chart.pointer('pointerup', nextX, nextY);
    const received = interaction.frame.strokes[index].path[0][vertical ? 1 : 2];
    assert.ok(Math.abs(received - (vertical ? nextX : nextY)) < 1e-9, `${id} line follows the drag`);
    assert.notEqual(chart.summary.textContent, summary, `${id} measurement changes`);
    stable(`drag ${id}`);
  }
  chart.update({ showCursors: false });
  assert.equal(chart.summary.textContent, '');
  assert.equal(interaction.frame.texts.length + interaction.frame.strokes.length, 0, 'disable removes visible cursor lines');
  stable('disable cursors');
  chart.update({ showCursors: true });
  assert.deepEqual(interaction.frame.texts.map(({ text }) => text), ['X1', 'X2', 'Y1', 'Y2']);
  stable('re-enable cursors');
  for (const action of ['resetCursors', 'clearCursors']) {
    chart.handle[action]();
    chart.flush();
    stable(action);
  }
  assert.equal(chart.summary.textContent, '');
  assert.equal(interaction.frame.texts.length + interaction.frame.strokes.length, 0);
  assert.deepEqual(chart.pausedEvents, [], 'cursor drags never fall through to waveform panning');
});

test('layer isolation: toggling the grid refreshes no other layer', (t) => {
  const chart = mountChart(t, { samples: series(), showCursors: true });
  const grid = chart.layers.grid.context;
  const enabled = structuredClone(grid.frame);
  for (const showGrid of [false, true, false, true]) {
    const before = layerPaints(chart);
    chart.update({ showGrid });
    assert.deepEqual(layerPaints(chart), { ...before, grid: before.grid + 1 });
    assert.deepEqual(grid.frame.texts, enabled.texts, 'time labels are unaffected');
    if (showGrid) assert.deepEqual(grid.frame, enabled, 'the original grid is restored');
    else assert.ok(grid.frame.strokes.length < enabled.strokes.length, 'grid lines are actually removed');
  }
});

test('layer isolation: live appends redraw readouts only when formatted text changes', (t) => {
  let samples = series(21, 50, (index) => ({ voltageV: index === 0 ? 10 : index === 1 ? 14 : 12.0001 }));
  const chart = mountChart(t, { samples, visibleChannels: ['voltageV'], enabledStatistics: ['avg'] });
  const readout = chart.layers.readout.context;
  for (const voltageV of [12.0002, 12.0003, 12.125]) {
    const before = layerPaints(chart);
    const frame = structuredClone(readout.frame);
    samples = samples.concat(sampleAt(samples.length, 50, { voltageV }));
    chart.update({ samples });
    const changed = voltageV === 12.125;
    assert.deepEqual(layerPaints(chart), {
      ...before, waveform: before.waveform + 1, readout: before.readout + Number(changed),
    });
    assert.equal(chart.stats.voltageV.last, voltageV, 'raw telemetry updates even below display precision');
    if (changed) assert.ok(readout.frame.texts.some(({ text }) => text.includes('12.125 V')));
    else assert.deepEqual(readout.frame, frame, 'neither values nor fixed axis bounds need repainting');
  }
  assertStats(chart.stats, expectedStats(samples, chart.props));
});

test('layer isolation: pointers read the painted snapshot while a committed batch is throttled for 30 ms', (t) => {
  for (const showCursors of [false, true]) {
    const samples = series(11, 1000, (index) => ({ voltageV: index }));
    const chart = mountChart(t, { samples, visibleChannels: ['voltageV'], enabledStatistics: [], showCursors }, { frameInterval: 5 });
    const interaction = chart.layers.interaction.context;
    const lastDrawAt = chart.clock.now;
    if (showCursors) {
      const x = interaction.frame.strokes[0].path[0][1];
      chart.pointer('pointerdown', x, 230);
      chart.pointer('pointermove', 624, 230);
      chart.pointer('pointerup', 624, 230);
    } else chart.pointer('pointermove', 624, 230, { buttons: 0 });
    const reading = () => showCursors ? chart.summary.textContent : interaction.frame.texts.map(({ text }) => text);
    const oldReading = reading();
    if (showCursors) assert.ok(oldReading.includes('电压 Δ +3.000 V'));
    else assert.ok(oldReading.includes('10.000 V'));
    const trace = chart.trace('voltageV');
    const before = layerPaints(chart);
    const addition = sampleAt(11, 1000, { voltageV: 99 });
    const time = observeValue(addition, 'sampledAt');
    const value = observeValue(addition);
    const next = samples.concat(addition);
    chart.update({ samples: next }, false);
    assert.equal(chart.props.samples, next);
    assert.ok(time.reads > 0, 'the production prop effect already consumed the new batch');
    chart.pointer(showCursors ? 'pointerdown' : 'pointermove', 624, 231, { buttons: showCursors ? 1 : 0 }, false);
    chart.clock.advance(5);
    assert.ok(chart.clock.now - lastDrawAt < 30 && chart.clock.pending > 0, 'a waveform frame is still throttled');
    assert.deepEqual(layerPaints(chart), { ...before, interaction: before.interaction + 1 });
    assert.deepEqual(reading(), oldReading, 'hover and cursor samples/time bounds match the visible frame');
    assert.equal(value.reads, 0, 'the pointer must not inspect an unpainted live value');
    assert.deepEqual(chart.trace('voltageV'), trace);
    chart.clock.advance(lastDrawAt + 29 - chart.clock.now);
    assert.equal(chart.context.paints, before.waveform, '29 ms is still inside the throttle');
    chart.clock.advance(1);
    assert.equal(chart.context.paints, before.waveform + 1, 'the first eligible frame paints the batch');
    assert.ok(value.reads > 0);
    assert.notDeepEqual(chart.trace('voltageV'), trace);
    if (showCursors) assert.ok(reading().includes('电压 Δ +91.000 V'));
    else assert.ok(reading().includes('99.000 V'));
    if (showCursors) chart.pointer('pointerup', 624, 231);
    else chart.flush();
    assertStats(chart.stats, expectedStats(next, chart.props));
  }
});

test('layer isolation: all four layers share native DPI, zoom and resize geometry, clearing unchanged backing sizes', (t) => {
  for (const showCursors of [false, true]) {
    const samples = series();
    const chart = mountChart(t, { samples, visibleChannels: ['voltageV'], showCursors }, { devicePixelRatio: 1.25 });
    if (!showCursors) chart.pointer('pointermove', 200, 230, { buttons: 0 });
    const baseline = structuredClone(chart.stats);
    const layers = { waveform: chart.canvas, ...chart.layers };
    assert.deepEqual(Object.keys(layers).sort(), ['grid', 'interaction', 'readout', 'waveform']);
    const native = (dpr, cleared = false) => {
      const { clientWidth: width, clientHeight: height } = chart.host;
      const backingWidth = Math.round(width * dpr);
      const backingHeight = Math.round(height * dpr);
      for (const [name, canvas] of Object.entries(layers)) {
        const context = canvas.getContext('2d');
        assert.deepEqual([canvas.width, canvas.height], [backingWidth, backingHeight], `${name}: native backing`);
        assert.deepEqual(context.transform, [backingWidth / width, 0, 0, backingHeight / height, 0, 0], `${name}: CSS transform`);
        if (cleared) assert.deepEqual(context.frame.rect, [0, 0, width, height], `${name}: clear the entire CSS area, even without reallocating backing`);
      }
      assert.ok(chart.layers.interaction.context.frame.texts.length > 0, 'hover/cursors are actually redrawn');
    };
    native(1.25);
    for (const [width, height, dpr, displayOnly] of [
      [640, 480, 1.5, true], [640, 480, 3, true], [1039, 697, 1.5], [640, 480, 2],
      [1280, 960, 1], [640, 480, 2], // Same 1280x960 backing, different CSS/DPI, in both directions.
    ]) {
      const before = layerPaints(chart);
      if (displayOnly) chart.changeDisplayScale(dpr);
      else chart.resize(width, height, dpr);
      native(dpr, true);
      assert.deepEqual(layerPaints(chart), Object.fromEntries(Object.entries(before).map(([name, count]) => [name, count + 1])));
      assert.deepEqual(chart.stats, baseline, 'display geometry does not change statistics');
    }
    const trace = chart.trace('voltageV');
    const labels = structuredClone(chart.layers.grid.context.frame.texts);
    chart.handle.zoomTo(5);
    chart.flush();
    native(2);
    assert.notDeepEqual(chart.trace('voltageV'), trace, 'time zoom changes waveform geometry');
    assert.notDeepEqual(chart.layers.grid.context.frame.texts, labels, 'the time grid follows the same zoom');
    assertStats(chart.stats, expectedStats(samples, { ...chart.props, windowSeconds: 5 }));
  }
});

test('changing width/columns rebuilds valid buffers while preserving statistics', (t) => {
  const samples = series();
  const watch = observeValue(samples[123]);
  const chart = mountChart(t, { samples }, { width: 320 });
  const baseline = structuredClone(chart.stats);
  for (const width of [192, 640, 320]) {
    watch.reset();
    chart.resize(width, 480);
    assert.ok(watch.reads > 0, `width ${width} invalidates time-column aggregation`);
    assert.deepEqual(chart.stats, baseline);
    const fresh = mountChart(t, { samples }, { width });
    for (const key of CHANNELS) assert.deepEqual(chart.trace(key), fresh.trace(key), `${key} matches a fresh ${width}px render`);
  }
});

test('a new samples reference with unchanged timestamps cannot reuse stale columns', (t) => {
  const samples = series();
  const chart = mountChart(t, { samples });
  const previousTrace = chart.trace('voltageV');
  const replaced = samples.map((sample, index) => ({ ...sample, ...(index === 123 ? { voltageV: 900, currentA: -50 } : {}) }));
  chart.update({ samples: replaced });
  assertStats(chart.stats, expectedStats(replaced, chart.props));
  assert.equal(chart.stats.voltageV.max, 900);
  assert.notDeepEqual(chart.trace('voltageV'), previousTrace);
});

test('view-start and view-end changes, paused panning and inclusive window boundaries stay correct', (t) => {
  const samples = series();
  const chart = mountChart(t, { samples, paused: true });
  chart.handle.zoomTo(5, 1);
  chart.flush();
  assertStats(chart.stats, expectedStats(samples, { ...chart.props, windowSeconds: 5 }));
  assert.equal(chart.stats.voltageV.count, 101, 'both 7 s and 12 s boundary samples are included');

  chart.pointer('pointerdown', 100, 200);
  chart.pointer('pointermove', 404, 200);
  chart.pointer('pointerup', 404, 200);
  assertStats(chart.stats, expectedStats(samples, { ...chart.props, windowSeconds: 5, viewEnd: BASE_TIME + 9500 }));

  // Anchor the left edge: only the view's end changes from 9.5 s to 6.5 s.
  chart.handle.zoomTo(2, 0);
  chart.flush();
  assertStats(chart.stats, expectedStats(samples, { ...chart.props, windowSeconds: 2, viewEnd: BASE_TIME + 6500 }));
  assert.equal(chart.stats.voltageV.count, 41);
});

for (const density of DENSITIES) {
  test(`${density.name}: appended samples, rolling retention and same-time new sequences update stats`, (t) => {
    const samples = fixture(density);
    const chart = mountChart(t, { samples, windowSeconds: density.windowSeconds });
    assertStats(chart.stats, expectedStats(samples, chart.props), 'initial');
    const additions = Array.from({ length: 57 }, (_, at) => sampleAt(density.count + at, density.interval, {
      sampledAt: BASE_TIME + 13 + (density.count + at) * density.interval,
      voltageV: at === 23 ? -35 : 20 + at / 10,
    }));
    const appended = [...samples, ...additions];
    chart.update({ samples: appended });
    assertStats(chart.stats, expectedStats(appended, chart.props), 'append');
    const retained = appended.slice(Math.floor(density.count * 0.503));
    chart.update({ samples: retained });
    assertStats(chart.stats, expectedStats(retained, chart.props), 'partial-bucket retention');
    const sameTime = [...retained, { ...retained.at(-1), sequence: retained.at(-1).sequence + 1, voltageV: 123 }];
    chart.update({ samples: sameTime });
    assertStats(chart.stats, expectedStats(sameTime, chart.props), 'new sequence at the same timestamp');
    assert.equal(chart.stats.voltageV.max, 123);
  });

  test(`${density.name}: statistic toggles rebuild required sums, RMS and moments`, (t) => {
    const samples = fixture(density);
    const chart = mountChart(t, { samples, windowSeconds: density.windowSeconds, enabledStatistics: [] });
    const selections = [
      [], ['avg'], ['rms'], ['stddev'], ['crestFactor'], ['avg', 'stddev'],
      STATISTICS, ['min', 'max'], ['max'], ['coefficientOfVariation'], ['rms', 'crestFactor'], [], STATISTICS,
    ];
    for (const enabledStatistics of selections) {
      chart.update({ enabledStatistics });
      assertStats(chart.stats, expectedStats(samples, chart.props), `enabled ${enabledStatistics.join(',') || 'none'}`);
    }
  });

  test(`${density.name}: visible-channel changes clear hidden stats and restore each channel`, (t) => {
    const samples = fixture(density);
    const chart = mountChart(t, { samples, windowSeconds: density.windowSeconds, visibleChannels: ['voltageV'] });
    const selections = [
      ['powerW', 'currentA'], ['currentA', 'powerW'], CHANNELS, [], ['temperatureC'], ['voltageV', 'currentA'],
    ];
    for (const visibleChannels of selections) {
      chart.update({ visibleChannels });
      assertStats(chart.stats, expectedStats(samples, chart.props), `visible ${visibleChannels.join(',') || 'none'}`);
      if (!visibleChannels.length) {
        assert.ok(chart.context.frame.texts.some(({ text }) => text === '没有可见通道'));
      } else {
        for (const key of visibleChannels) assert.ok(chart.trace(key).length > 0);
      }
    }
  });

  test(`${density.name}: pause freezes old samples despite live retention and epoch changes`, (t) => {
    const samples = fixture(density);
    const chart = mountChart(t, { samples, windowSeconds: density.windowSeconds });
    chart.update({ paused: true });
    const frozen = structuredClone(chart.stats);
    const frozenTrace = chart.trace('voltageV');
    const additions = Array.from({ length: 81 }, (_, at) => sampleAt(density.count + at, density.interval, {
      sampledAt: BASE_TIME + 13 + (density.count + at) * density.interval,
      voltageV: 200 + at,
    }));
    const live = [...samples.slice(Math.floor(density.count / 2)), ...additions];
    chart.update({ samples: live, sampleEpoch: 'offline-live-while-paused', showGrid: false });
    assert.deepEqual(chart.stats, frozen, 'paused onStats still describes the frozen acquisition');
    assert.deepEqual(chart.trace('voltageV'), frozenTrace, 'paused trace is not replaced by the live retained array');
    chart.update({ enabledStatistics: ['avg', 'rms', 'stddev', 'crestFactor'] });
    assertStats(chart.stats, expectedStats(samples, chart.props), 'paused statistic recalculation');
    chart.update({ paused: false });
    assertStats(chart.stats, expectedStats(live, chart.props), 'resume latest live data');
    assert.equal(chart.stats.voltageV.last, 280);
  });
}

test('epoch reset discards bucket/column caches even when sequence and time ranges repeat', (t) => {
  const density = DENSITIES[1];
  const samples = fixture(density);
  const chart = mountChart(t, { samples, windowSeconds: density.windowSeconds });
  const reset = samples.map((sample) => ({ ...sample, voltageV: 40, currentA: -2 }));
  const watch = observeValue(reset[4001]);
  chart.update({ samples: reset, sampleEpoch: 'offline-epoch-b' });
  assertStats(chart.stats, expectedStats(reset, chart.props), 'new epoch, identical sequence/timestamp range');
  assert.equal(chart.stats.voltageV.avg, 40);
  watch.reset();
  chart.update({ sampleEpoch: 'offline-epoch-c' });
  // An epoch-only update can wait for the next requested paint. A real resize
  // notification forces that paint without changing samples or aggregation keys.
  chart.resize(640, 480);
  assert.ok(watch.reads > 0, 'epoch invalidates cached raw buckets even with the same samples reference');
  assertStats(chart.stats, expectedStats(reset, chart.props));
  chart.update({ samples: [], sampleEpoch: 'offline-epoch-empty' });
  assertStats(chart.stats, expectedStats([], chart.props), 'empty acquisition clears previous stats');
  const restarted = series(31, 10, (index) => ({ sampledAt: BASE_TIME - 100_000 + index * 10, voltageV: 3 }));
  chart.update({ samples: restarted, sampleEpoch: 'offline-epoch-restarted' });
  assertStats(chart.stats, expectedStats(restarted, chart.props), 'restarted sequence and older timestamps');
});

test('column extrema preserve narrow spikes in time order and null/nonfinite values break traces', (t) => {
  const points = [
    [0, 1], [500, 2], [1000, 1000], [1001, -900], [1002, 1],
    [2000, null], [2500, Number.NaN], [3000, Infinity], [3500, -Infinity],
    [4000, 3], [4500, 4], [5000, null],
  ];
  const samples = points.map(([time, voltageV], index) => sampleAt(index, 1, { sampledAt: BASE_TIME + time, voltageV }));
  const chart = mountChart(t, { samples, visibleChannels: ['voltageV'], windowSeconds: 5 }, { width: 192 });
  assertStats(chart.stats, expectedStats(samples, chart.props));
  assert.equal(chart.stats.voltageV.count, 7);
  assert.equal(chart.stats.voltageV.last, 4, 'last finite value survives a null live head');
  const path = chart.trace('voltageV');
  assert.equal(path.filter(([operation]) => operation === 'moveTo').length, 2, 'invalid-only columns break, rather than bridge, a trace');
  const spikeX = 16 + (31 * 160) / 159;
  const spike = path.filter(([, x]) => Math.abs(x - spikeX) < 1e-9);
  assert.equal(spike.length, 2, 'both extrema in a single time column are drawn');
  const low = -900 - 1900 * 0.08;
  const high = 1000 + 1900 * 0.08;
  const yFor = (value) => 446 - ((value - low) / (high - low)) * 432;
  assert.ok(Math.abs(spike[0][2] - yFor(1000)) < 1e-9, 'earlier positive spike is drawn first');
  assert.ok(Math.abs(spike[1][2] - yFor(-900)) < 1e-9, 'later negative spike is retained');
  chart.update({ samples: samples.map((sample) => ({ ...sample, voltageV: null })) });
  assertStats(chart.stats, expectedStats(chart.props.samples, chart.props));
  assert.ok(chart.context.frame.texts.some(({ text }) => text === '等待遥测数据…'));
});

test('zero, single-point, near-zero-mean and tiny-ripple channels have finite or null derived statistics', (t) => {
  const samples = series(21, 50, (index) => ({
    voltageV: 0,
    currentA: index === 10 ? -5 : null,
    powerW: index === 10 ? null : index < 10 ? -1 : 1,
    temperatureC: null,
    energyWh: 24 + (index % 3 - 1) * 1e-6,
  }));
  const chart = mountChart(t, { samples });
  assertStats(chart.stats, expectedStats(samples, chart.props));
  assert.equal(chart.stats.voltageV.crestFactor, null);
  assert.equal(chart.stats.voltageV.coefficientOfVariation, null);
  assert.equal(chart.stats.currentA.count, 1);
  assert.equal(chart.stats.currentA.stddev, 0);
  assert.equal(chart.stats.currentA.crestFactor, 1);
  assert.equal(chart.stats.powerW.coefficientOfVariation, null);
  assert.equal(chart.stats.powerW.crestFactor, 1);
  assert.equal(chart.stats.temperatureC.count, 0);
  assert.ok(chart.stats.energyWh.stddev > 0, 'a small ripple on a DC baseline is not lost');
});

test('normalization filters invalid timestamps, sorts reset-like input and keeps channels independent', (t) => {
  const samples = [
    sampleAt(3), sampleAt(0), sampleAt(1, 50, { sampledAt: null, voltageV: 9999 }),
    sampleAt(2, 50, { sampledAt: Number.NaN, voltageV: -9999 }),
    sampleAt(4, 50, { voltageV: null }), sampleAt(2), sampleAt(1),
  ];
  const chart = mountChart(t, { samples });
  assertStats(chart.stats, expectedStats(samples, chart.props));
  assert.equal(chart.stats.voltageV.count, 4);
  assert.equal(chart.stats.currentA.count, 5);
  const reset = [sampleAt(2, 50, { voltageV: 30 }), sampleAt(0), sampleAt(1)];
  chart.update({ samples: reset });
  assertStats(chart.stats, expectedStats(reset, chart.props), 'older, out-of-order replacement');
});

test('live appends validate interior timestamps and the retained splice before taking the view', (t) => {
  const base = series(11, 1000);
  const next = base.slice(1).concat(
    sampleAt(12, 1000), sampleAt(11, 1000), sampleAt(0, 1000, { voltageV: 999 }),
    sampleAt(13, 1000, { sampledAt: null }), sampleAt(13, 1000, { sampledAt: NaN }), sampleAt(13, 1000));
  const order = next.slice();
  for (const webgl of [true, false]) {
    const chart = mountChart(t, { samples: base, visibleChannels: ['voltageV'] }, { webgl });
    chart.update({ samples: next });
    assertStats(chart.stats, expectedStats(next, chart.props));
    assert.equal(chart.stats.voltageV.count, 11);
    assert.deepEqual(next, order, 'normalizing the view never sorts or edits the input array');
    if (webgl) assertRawPoints(chart, chart.gl.draws.at(-1), series(14, 1000).slice(3), 'voltageV');
    else assert.ok(chart.trace('voltageV').every(([, x], i, path) => !i || x >= path[i - 1][1]));
  }
});

test('Canvas fallback keeps multiple breaks inside a single column local to the affected channel', (t) => {
  const times = [0, 1000, 1001, 1002, 1003, 1004, 1005, 1500, 5000];
  const values = [1, 1, null, 8, 9, NaN, 2, 2, 2];
  const samples = times.map((time, i) => sampleAt(i, 1, { sampledAt: BASE_TIME + time, voltageV: values[i] }));
  const chart = mountChart(t, { samples, stacked: false, windowSeconds: 5, visibleChannels: ['voltageV', 'currentA'] },
    { width: 192, webgl: true });
  chart.gpuEvent('webglcontextlost');
  const path = chart.trace('voltageV');
  const column = path.filter(([, x]) => x === path[1][1]);
  assert.deepEqual(column.map(([op]) => op), ['lineTo', 'moveTo', 'lineTo', 'moveTo']);
  assert.equal(chart.trace('currentA').filter(([op]) => op === 'moveTo').length, 1);
  assertStats(chart.stats, expectedStats(samples, chart.props));
});

test('manual Y zoom clips without clamping endpoints, and still reports off-scale measurements', (t) => {
  const samples = series(11, 1000, (i) => ({ voltageV: i < 5 ? 0 : 3 }));
  for (const webgl of [false, true]) {
    const chart = mountChart(t, { samples, paused: true, visibleChannels: ['voltageV', 'currentA'] }, { webgl });
    chart.handle.zoomY(1 / 3.48, 0.5, ['voltageV']);
    chart.flush();
    assert.deepEqual(chart.context.frame.clips, [[16, 14, 608, 216]], 'clip only the manually zoomed lane');
    if (webgl) {
      assert.deepEqual(chart.gl.draws.at(-2).scissor, [16, 250, 608, 216]);
      assert.deepEqual(chart.gl.draws.at(-1).scissor, [16, 34, 608, 216]);
    } else {
      const path = chart.trace('voltageV');
      assert.ok(path[0][2] > 230 && path.at(-1)[2] < 14, 'the unclamped path crosses the true lane bounds');
    }
    chart.pointer('pointermove', 624, 120, { buttons: 0 });
    assert.ok(chart.layers.interaction.context.frame.texts.some(({ text }) => text === '3.000 V'));
    assertStats(chart.stats, expectedStats(samples, chart.props));
  }
});

test('red dashed limits draw only inside the matching visible lane and refresh while paused', (t) => {
  const samples = series(21, 50, () => ({ voltageV: 12, currentA: 0.1 }));
  const red = (chart) => chart.context.frame.strokes.filter((entry) => entry.color === 'rgba(255, 113, 124, 0.9)');
  const limits = [
    { channel: 'voltageV', value: 12, label: '电压设定' },
    { channel: 'voltageV', value: 30, label: 'OVP' },
    { channel: 'currentA', value: 0.1, label: 'OCP' },
    { channel: 'powerW', value: 10, label: 'OPP' },
  ];
  const chart = mountChart(t, { samples, paused: true, visibleChannels: ['voltageV', 'currentA'], limits });
  assert.equal(red(chart).length, 2, 'only the two in-range visible limits are stroked');
  assert.deepEqual(red(chart).map((entry) => entry.path), [
    [['moveTo', 16, 122], ['lineTo', 624, 122]],
    [['moveTo', 16, 338], ['lineTo', 624, 338]],
  ]);
  const texts = () => chart.context.frame.texts.map(({ text }) => text);
  assert.ok(texts().includes('电压设定 12.000 V'));
  assert.ok(texts().includes('OCP 0.100 A'));
  assert.ok(!texts().some((text) => text.startsWith('OVP') || text.startsWith('OPP')));

  const paints = chart.context.paints;
  chart.update({ limits: [{ channel: 'voltageV', value: 12, label: '电压设定' }] });
  assert.equal(chart.context.paints - paints, 1, 'a limit change repaints the paused chart');
  assert.equal(red(chart).length, 1);
  assert.ok(texts().includes('电压设定 12.000 V'));
  assert.ok(!texts().some((text) => text.startsWith('OCP')));

  chart.update({ limits: [{ channel: 'voltageV', value: 99, label: 'OVP' }] });
  assert.equal(red(chart).length, 0, 'out-of-range limits are not drawn');
  assert.ok(!texts().some((text) => text.startsWith('OVP')));
  chart.update({ limits: [] });
  assert.equal(red(chart).length, 0);
});

test('workbench derives setpoint and protection limits from live hardware, simulation and preview', () => {
  function limitsFor(context) {
    const load = offlineLoader(vm.createContext({ window: { localStorage: { getItem: () => null, setItem() {} } } }));
    const state = [];
    let index, chart;
    const jsx = (type, props) => {
      if (type === 'ScopeChart') chart = props;
      return { type, props };
    };
    const { ScopeWorkbench } = load(workbenchModule, {
      react: {
        useEffect() {}, useRef: () => ({ current: null }), useMemo: (create) => create(),
        useState(initial) {
          const at = index++;
          if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial;
          return [state[at], (value) => { state[at] = value; }];
        },
      },
      'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, './Dropdown': {},
      './scopeModel': load(modelModule, {}), './ScopeChart': { ScopeChart: 'ScopeChart' },
    });
    index = 0;
    ScopeWorkbench({ context });
    return Array.from(chart.limits, (line) => ({ channel: line.channel, value: line.value, label: line.label }));
  }
  const base = { snapshot: { samples: [], replayFiles: [], state: null }, isPreview: false };
  const hardware = limitsFor({
    ...base,
    snapshot: {
      ...base.snapshot,
      state: {
        sourceKind: 'hardware', setpoint: { voltageV: 24, currentLimitA: 2.4 },
        protections: { ovpV: 36, ocpA: 9, oppW: 300, otpC: 90 },
      },
    },
    dp200: {
      active: { index: 0, setMillivolts: 24000, setMilliamps: 2400, ovpMillivolts: 30000, ocpMilliamps: 5000 },
      system: { settings: { overpowerDeciwatts: 1500, overheatCelsius: 75 } },
    },
  });
  assert.deepEqual(hardware, [
    { channel: 'currentA', value: 2.4, label: '电流限制' },
    { channel: 'voltageV', value: 30, label: 'OVP' },
    { channel: 'currentA', value: 5, label: 'OCP' },
    { channel: 'powerW', value: 150, label: 'OPP' },
    { channel: 'temperatureC', value: 75, label: 'OTP' },
  ]);
  const simulation = limitsFor({
    ...base,
    snapshot: {
      ...base.snapshot,
      state: {
        sourceKind: 'simulation', setpoint: { voltageV: 12, currentLimitA: 1.5 },
        protections: { ovpV: 28, ocpA: 3, oppW: 100, otpC: 60 },
      },
    },
  });
  assert.deepEqual(simulation, [
    { channel: 'currentA', value: 1.5, label: '电流限制' },
    { channel: 'voltageV', value: 28, label: 'OVP' },
    { channel: 'currentA', value: 3, label: 'OCP' },
    { channel: 'powerW', value: 100, label: 'OPP' },
    { channel: 'temperatureC', value: 60, label: 'OTP' },
  ]);
  assert.deepEqual(limitsFor({
    ...base,
    snapshot: { ...base.snapshot, state: { sourceKind: 'replay', setpoint: { voltageV: 24, currentLimitA: 2 }, protections: { ovpV: 30, ocpA: 5, otpC: 80 } } },
  }), [], 'replay must not overlay current device limits on recorded data');
  const preview = limitsFor({ ...base, isPreview: true, previewState: { setpoint: { voltageV: 12, currentLimitA: 1.5 } } });
  assert.deepEqual(preview, [
    { channel: 'currentA', value: 1.5, label: '电流限制' },
    { channel: 'voltageV', value: 36, label: 'OVP' },
    { channel: 'currentA', value: 5, label: 'OCP' },
    { channel: 'temperatureC', value: 65, label: 'OTP' },
  ]);
});

test('smooth scrolling: 30 s four-channel WebGL follows a 100 Hz batch across frames without altering samples', (t) => {
  const samples = series(1600, 10);
  const channels = CHANNELS.slice(0, 4);
  const chart = mountChart(t, { samples, visibleChannels: channels, windowSeconds: 30 },
    { webgl: true, reducedMotion: false, frameInterval: 16 });
  const next = samples.concat(Array.from({ length: 20 }, (_, i) => sampleAt(1600 + i, 10)));
  const start = chart.gl.draws.length, uploads = chart.gl.uploads.length;
  chart.update({ samples: next }, false);
  chart.clock.advance(96);
  const progress = chart.gl.draws.slice(start).filter((_, i) => i % channels.length === 0)
    .map(draw => draw.uniforms.timeRange[0]);
  assert.equal(progress.length, 6);
  assert.ok(progress.every((x, i) => x > (progress[i - 1] ?? 0) && x < 200), 'each frame advances within measured bounds');
  chart.flush();
  const final = assertGLFrame(chart, channels, next.length);
  assert.equal(final[0].uniforms.timeRange[0], 200);
  channels.forEach((key, i) => assertRawPoints(chart, final[i], next, key));
  assert.equal(chart.gl.uploads.slice(uploads).reduce((n, u) => n + u.data.length, 0), 4 * 20 * 3);
  assertStats(chart.stats, expectedStats(next, chart.props));
  assertNoCanvasHistory(chart);
  assert.equal(chart.clock.pending, 0);
});

test('smooth scrolling: frequent deliveries keep moving, freeze on pause or drag, and never cross epochs', (t) => {
  let samples = series(3200, 10);
  const chart = mountChart(t, { samples, visibleChannels: ['voltageV'], windowSeconds: 30 },
    { webgl: true, reducedMotion: false, frameInterval: 16 });
  const edge = () => chart.gl.draws.at(-1).uniforms.timeRange[0];
  const append = () => {
    samples = samples.concat(sampleAt(samples.length, 10));
    chart.update({ samples }, false);
    chart.clock.advance(10);
  };
  for (let i = 0; i < 50; i++) append();
  assert.ok(edge() > 350 && edge() < 500);
  const frozen = edge();
  chart.update({ paused: true });
  append(); chart.flush();
  assert.equal(edge(), frozen);
  chart.update({ paused: false });
  assert.equal(chart.gl.draws.at(-1).instances, 3000);
  append();
  chart.update({ smoothScroll: false });
  assertStats(chart.stats, expectedStats(samples, chart.props));
  chart.update({ smoothScroll: true });
  append();
  chart.update({ samples: samples.concat(sampleAt(samples.length, 10)), sampleEpoch: 'next-session' });
  assert.equal(chart.gl.draws.at(-1).instances, 3000);
  assert.equal(chart.clock.pending, 0);
  append(); append();
  chart.pointer('pointerdown', 200, 180);
  chart.pointer('pointermove', 220, 180);
  chart.pointer('pointerup', 220, 180);
  const panned = chart.gl.draws.length;
  assert.equal(chart.pausedEvents.at(-1), true);
  append(); chart.flush();
  assert.equal(chart.gl.draws.length, panned);
});

test('smooth scrolling: visible steps animate at long timebases, reduced motion follows directly', (t) => {
  for (const [webgl, reducedMotion] of [[false, false], [true, false], [true, true]]) {
    const samples = series(1600, 10);
    const chart = mountChart(t, { samples, visibleChannels: ['voltageV'], windowSeconds: 60 },
      { webgl, reducedMotion, strips: true, frameInterval: 16 });
    const before = chart.context.paints;
    const next = samples.concat(Array.from({ length: 20 }, (_, i) => sampleAt(1600 + i, 10)));
    chart.update({ samples: next });
    assert.equal(chart.context.paints - before > 1, !reducedMotion);
    assertStats(chart.stats, expectedStats(next, chart.props));
  }
});

test('WebGL2: a short live view, panning and zoom respond on the next refresh, with no idle redraws', (t) => {
  const samples = series(201, 100);
  const chart = mountChart(t, { samples, smoothScroll: false, stacked: false, visibleChannels: ['voltageV'] },
    { webgl: true, reducedMotion: false, frameInterval: 6 });
  const initial = chart.gl.draws.length;
  const next = samples.concat(sampleAt(201, 100, { voltageV: 27 }));
  chart.update({ samples: next }, false);
  chart.clock.advance(6);
  assert.equal(chart.gl.draws.length, initial + 1);
  assertRawPoints(chart, chart.gl.draws.at(-1), next.slice(-101), 'voltageV');
  chart.clock.advance(12);
  assert.equal(chart.gl.draws.length, initial + 1, 'no trailing easing to the live head');
  chart.pointer('pointerdown', 200, 180, {}, false);
  chart.pointer('pointermove', 260, 180, {}, false);
  chart.clock.advance(6);
  assert.equal(chart.gl.draws.length, initial + 2);
  chart.pointer('pointerup', 260, 180, {}, false);
  chart.handle.zoomTo(5);
  chart.clock.advance(12);
  assert.equal(chart.gl.draws.length, initial + 4, 'both animation refreshes drawn');
  chart.flush();
  const total = chart.gl.draws.length;
  chart.clock.advance(1000);
  assert.equal(chart.gl.draws.length, total);
});

test('five-minute traces use physical plot columns even when only the display scale changes', (t) => {
  const samples = series(30_000, 10);
  const props = { samples, windowSeconds: 300, paused: true, visibleChannels: ['currentA'] };
  const chart = mountChart(t, props, { width: 2113, height: 1232 });
  const expected = expectedStats(samples, props);
  for (const [dpr, columns] of [[1, 2081], [1.5, 3122], [2, 4162], [1.5, 3122]]) {
    if (dpr !== 1) chart.changeDisplayScale(dpr);
    // 16 CSS px padding at each side. Check actual trace coordinates, not buffer capacity.
    const xs = new Set(chart.trace('currentA').map(([, x]) => x));
    assert.equal(xs.size, columns, `distinct plotted x coordinates at ${dpr}x`);
    assert.ok(xs.has(16) && xs.has(2097), 'the entire plot, including its live edge, is covered');
    assertStats(chart.stats, expected, `native ${dpr}x`);
  }
});

test('canvas uses native pixels across fullscreen, fractional DPI and subsequent resizes', (t) => {
  const samples = series(11);
  const chart = mountChart(t, { samples });
  const baseline = structuredClone(chart.stats);
  for (const [width, height, deviceRatio] of [
    [3840, 2160, 1], [3840, 2160, 2], [3840, 2160, 3],
    [2160, 3840, 1.25], [3839, 2159, 1], [7680, 4320, 2],
    [2113, 1232, 1.5], [1039, 696, 1.5], [640, 480, 2], [640, 480, 0.75],
  ]) {
    chart.resize(width, height, deviceRatio);
    const label = `${width}x${height} @ ${deviceRatio}`;
    const { canvas, context } = chart;
    assert.ok(Number.isInteger(canvas.width) && canvas.width > 0, `${label}: integer width`);
    assert.ok(Number.isInteger(canvas.height) && canvas.height > 0, `${label}: integer height`);
    assert.equal(canvas.width, Math.round(width * deviceRatio), `${label}: native width`);
    assert.equal(canvas.height, Math.round(height * deviceRatio), `${label}: native height`);
    assert.deepEqual(context.transform, [canvas.width / width, 0, 0, canvas.height / height, 0, 0]);
    assert.deepEqual(context.frame.rect, [0, 0, width, height], `${label}: drawing stays in CSS coordinates`);
    assert.deepEqual(chart.stats, baseline, `${label}: backing size does not change stats`);
  }
  chart.resize(640, 480, 2);
  assert.deepEqual([chart.canvas.width, chart.canvas.height], [1280, 960], 'small canvases retain native 2x detail');
});

for (const count of [30_000, 36_000]) {
  test('offline rolling statistics: five minutes at 100 Hz with ' + count + ' retained points', (t) => {
    const invalid = [null, Number.NaN, Infinity, -Infinity];
    const edge = Math.max(0, count - 30_001);
    const makeSample = (index) => sampleAt(index, 10, {
      sampledAt: BASE_TIME + 13 + index * 10,
      voltageV: index === edge ? 900 : index === edge + 9 ? -750
        : index % 31 < 4 ? invalid[index % 31] : 12 + (index % 17 - 8) / 100,
      currentA: index % 37 < 4 ? invalid[index % 37] : (index % 13 - 6) / 10,
      powerW: index % 7 === 0 ? null : index % 11 - 4,
      temperatureC: invalid[index % 4],
      energyWh: 24 + (index % 3 - 1) * 1e-6,
    });
    let samples = Array.from({ length: count }, (_, index) => makeSample(index));
    const chart = mountChart(t, { samples, windowSeconds: 300 }, { width: 320 });
    const checkpoints = new Set([0, 3, 4, 24]);
    for (let batch = 0; batch <= 24; batch += 1) {
      if (batch > 0) {
        const nextIndex = count + (batch - 1) * 3;
        samples = samples.slice(3).concat(Array.from({ length: 3 }, (_, at) => makeSample(nextIndex + at)));
        chart.update({ samples });
      }
      if (!checkpoints.has(batch)) continue;
      // last/windowDelta also check the first/last finite raw values; the oracle
      // independently checks counts, moments and extrema, not a cache strategy.
      assertStats(chart.stats, expectedStats(samples, chart.props), count + ' points, batch ' + batch);
      // At 36,000 points expired spikes remain in retention but leave the view;
      // at 30,000 points the same small batches physically trim them away.
      assert.equal(chart.stats.voltageV.max, batch === 0 ? 900 : 12.08, 'expired positive spike is removed');
      assert.equal(chart.stats.voltageV.min, batch <= 3 ? -750 : 11.92, 'negative boundary spike expires after batch 3');
    }
  });
}

test('offline rolling statistics: same-epoch correction replaces only one interior sample object', (t) => {
  const samples = series(36_000, 10);
  const chart = mountChart(t, { samples, windowSeconds: 300 }, { width: 320 });
  assertStats(chart.stats, expectedStats(samples, chart.props), 'before interior correction');
  const epoch = chart.props.sampleEpoch;
  const middle = 18_007;
  const corrected = samples.slice();
  corrected[middle] = {
    ...samples[middle], voltageV: 901, currentA: -81, powerW: null,
    temperatureC: Number.NaN, energyWh: Infinity, capacityAh: -Infinity,
  };
  assert.equal(corrected[middle].sequence, samples[middle].sequence, 'sequence is unchanged');
  assert.equal(corrected[middle].sampledAt, samples[middle].sampledAt, 'timestamp is unchanged');
  assert.equal(corrected.reduce((changed, sample, index) => changed + Number(sample !== samples[index]), 0), 1,
    'every other sample, including both endpoints, retains its exact object reference');
  chart.update({ samples: corrected });
  assert.equal(chart.props.sampleEpoch, epoch, 'correction is in the same acquisition epoch');
  assertStats(chart.stats, expectedStats(corrected, chart.props), 'single immutable interior correction');
});

test('WebGL2: stacked and overlay draw raw segments, preserve gaps/statistics and bypass Canvas2D history', (t) => {
  const invalid = [null, Number.NaN, Infinity, -Infinity];
  const samples = series(30_001, 10, (index) => ({
    ...(index >= 17 && index < 21 ? { voltageV: invalid[index - 17] } : {}),
    ...(index === 12_345 ? { voltageV: 900 } : {}),
    temperatureC: null,
  }));
  const channels = ['voltageV', 'currentA'];
  for (const stacked of [true, false]) {
    const chart = mountChart(t, { samples, stacked, windowSeconds: 300, visibleChannels: [...channels, 'temperatureC'] }, {
      webgl: true, strips: true, width: 1039, height: 697, devicePixelRatio: 1.5,
    });
    const frame = assertGLFrame(chart, channels, samples.length);
    assert.equal(chart.gl.draws.length, 2, 'an all-invalid visible channel does not submit a draw');
    for (const [index, key] of channels.entries()) assertRawPoints(chart, frame[index], samples, key);
    assert.equal(chart.gl.allocations.length, 3, 'one channel allocation each, plus the immutable rectangle corners');
    assert.equal(chart.gl.allocations.filter(({ data }) => data?.length === 8).length, 1, 'rectangle corners are initialized once');
    assertNoCanvasHistory(chart);
    assertStats(chart.stats, expectedStats(samples, chart.props));
    assert.equal(chart.stats.voltageV.max, 900, 'a narrow spike remains in raw-sample statistics');
    assert.equal(chart.stats.temperatureC.count, 0);
  }
});

test('paged live history: retention, GPU deltas, paused snapshots and out-of-order fallback', (t) => {
  const { TelemetryHistory } = offlineLoader(vm.createContext({}))(compile('../telemetryHistory.ts'), {});
  const initial = series(100_000, 10);
  const samples = TelemetryHistory.empty.merge({ epoch: 'a', lostSamples: 0, samples: initial }, null);
  for (const webgl of [false, true]) {
    const chart = mountChart(t, { samples, sampleEpoch: 'a', windowSeconds: 60, visibleChannels: ['voltageV'] }, { webgl });
    const writes = webgl ? chart.gl.uploads.length : 0;
    const points = [sampleAt(100_000, 10), sampleAt(100_001, 10, { voltageV: 33 }), sampleAt(100_002, 10)];
    const next = samples.merge({ epoch: 'a', lostSamples: 0, samples: points }, 'a');
    chart.update({ samples: next });
    assertStats(chart.stats, expectedStats(initial.slice(-6001).concat(points), chart.props));
    if (webgl) assert.deepEqual(chart.gl.uploads.slice(writes).map(write => write.data.length), [9]);
    chart.update({ paused: true });
    const frozen = structuredClone(chart.stats);
    const reset = series(1000, 10, i => i === 512 ? { sampledAt: null } : i === 700 ? { sampledAt: BASE_TIME + 10 } : {});
    const replacement = next.merge({ epoch: 'b', lostSamples: 0, samples: reset }, 'a');
    chart.update({ samples: replacement, sampleEpoch: 'b' });
    assert.deepEqual(chart.stats, frozen);
    chart.update({ paused: false });
    assertStats(chart.stats, expectedStats(reset, chart.props));
  }
});

test('WebGL2: overlapping rolling batches upload only new samples and retain one buffer per channel', (t) => {
  let samples = series(6001, 10);
  const watch = observeValue(samples[3000]);
  const channels = ['voltageV', 'currentA'];
  const chart = mountChart(t, { samples, windowSeconds: 60, visibleChannels: channels }, { webgl: true, strips: true });
  const buffers = assertGLFrame(chart, channels, samples.length).map((draw) => instanceInputs(draw)[0].buffer);
  const allocations = chart.gl.allocations.length;
  watch.reset();
  let next = samples.length;
  for (const count of [3, 4]) {
    const uploaded = chart.gl.uploads.length;
    samples = samples.slice(count).concat(Array.from({ length: count }, () => sampleAt(next++, 10)));
    chart.update({ samples });
    const writes = chart.gl.uploads.slice(uploaded);
    assert.equal(writes.length, channels.length, 'one incremental write per channel');
    assert.ok(writes.every(({ data }) => data.length === count * 3), 'upload only the appended [time,value,valid] triples');
    assert.ok(writes.every(({ length, sourceLength }) => length === count * 3 && sourceLength > length),
      'bufferSubData length limits the larger reusable staging array to the new samples');
    assert.equal(chart.gl.allocations.length, allocations, 'a small append does not reallocate any buffer');
    const frame = assertGLFrame(chart, channels, samples.length);
    assert.deepEqual(frame.map((draw) => instanceInputs(draw)[0].buffer), buffers);
  }
  const uploaded = chart.gl.uploads.length;
  chart.update({ samples: samples.slice() });
  samples = samples.slice(200);
  chart.update({ samples });
  assert.equal(chart.gl.uploads.length, uploaded, 'equivalent arrays and retention-only trims reuse uploaded history');
  assert.equal(watch.reads, 0, 'overlap checks do not rescan interior telemetry values');
  const frame = assertGLFrame(chart, channels, samples.length);
  for (const [index, key] of channels.entries()) assertRawPoints(chart, frame[index], samples, key);
  assertNoCanvasHistory(chart);
  assertStats(chart.stats, expectedStats(samples, chart.props));
});

test('WebGL2: rolling a full five-minute window reuses storage and preserves samples across the buffer boundary', (t) => {
  const count = 30_000;
  const channels = ['voltageV', 'currentA'];
  let next = 0;
  const generate = () => {
    const index = next++;
    return sampleAt(index, 10, index === 59_999 ? { currentA: null } : index === 60_000 ? { voltageV: 29 } : {});
  };
  let samples = Array.from({ length: count }, generate);
  const chart = mountChart(t, { samples, stacked: false, windowSeconds: 300, visibleChannels: channels }, { webgl: true });
  const allocations = chart.gl.allocations.length;
  const append = (size) => {
    samples = samples.slice(size).concat(Array.from({ length: size }, generate));
    chart.update({ samples });
  };
  // Advance exactly to the end of the reserved tail, then cross it mid-batch.
  for (let i = 0; i < 15; i += 1) append(2000);
  for (const size of [0, 3, 4]) {
    if (size) append(size);
    const frame = assertGLFrame(chart, channels, count);
    for (const [index, key] of channels.entries()) assertRawPoints(chart, frame[index], samples, key);
    assertStats(chart.stats, expectedStats(samples, chart.props));
    assert.equal(chart.gl.allocations.length, allocations, 'rebase without allocating more GPU memory');
  }
  assert.equal(chart.stats.voltageV.max, 29);
  assert.equal(chart.stats.currentA.count, count - 1);
  assert.ok(chart.gl.uploads.slice(-channels.length).every(({ length }) => length === 4 * 3),
    'the next update returns to incremental writes');
});

test('WebGL2: same-time interior corrections, epoch-only resets and restarted acquisitions rebuild raw buffers', (t) => {
  const channels = ['voltageV', 'currentA'];
  const samples = series(1025, 10);
  const chart = mountChart(t, { samples, windowSeconds: 60, visibleChannels: channels }, { webgl: true, strips: true });
  const corrected = samples.slice();
  corrected[517] = { ...samples[517], voltageV: 901, currentA: null };
  for (const patch of [{ samples: corrected }, { sampleEpoch: 'offline-gpu-epoch-b' }]) {
    const uploaded = chart.gl.uploads.length;
    chart.update(patch);
    assert.ok(chart.gl.uploads.slice(uploaded).reduce((total, write) => total + write.data.length, 0) >= corrected.length * 3 * channels.length,
      'immutable corrections and epoch changes rebuild rather than reuse stale uploads');
    const frame = assertGLFrame(chart, channels, corrected.length);
    for (const [index, key] of channels.entries()) assertRawPoints(chart, frame[index], corrected, key);
    assertStats(chart.stats, expectedStats(corrected, chart.props));
  }
  const draws = chart.gl.draws.length;
  const clears = chart.gl.calls.filter(({ name }) => name === 'clear').length;
  chart.update({ samples: [], sampleEpoch: 'offline-gpu-empty' });
  assert.equal(chart.gl.draws.length, draws, 'an empty acquisition never draws old segments');
  assert.ok(chart.gl.calls.filter(({ name }) => name === 'clear').length > clears || chart.gpu.style.display === 'none',
    'clear or hide the old GPU image when acquisition becomes empty');
  assertStats(chart.stats, expectedStats([], chart.props));
  const restarted = series(17, 10, (index) => ({ sampledAt: BASE_TIME - 100_000 + index * 10, voltageV: 3 + index }));
  chart.update({ samples: restarted, sampleEpoch: 'offline-gpu-restarted' });
  const frame = assertGLFrame(chart, channels, restarted.length);
  for (const [index, key] of channels.entries()) assertRawPoints(chart, frame[index], restarted, key);
  assertStats(chart.stats, expectedStats(restarted, chart.props));
  assertNoCanvasHistory(chart);
});

test('WebGL2: hover, cursors, focus, Y zoom and animated layout switches reuse uploaded history', (t) => {
  const samples = series(6001, 10);
  const watch = observeValue(samples[3000]);
  const channels = ['voltageV', 'currentA'];
  const chart = mountChart(t, { samples, visibleChannels: channels, windowSeconds: 60 }, { webgl: true, strips: true, reducedMotion: false });
  const baseline = structuredClone(chart.stats);
  const uploads = chart.gl.uploads.length;
  const allocations = chart.gl.allocations.length;
  const publications = chart.statsEvents.length;
  const before = assertGLFrame(chart, channels, samples.length);
  const drawCount = chart.gl.draws.length;
  watch.reset();
  chart.pointer('pointermove', 338, 200, { buttons: 0 });
  assert.ok(chart.layers.interaction.context.frame.texts.some(({ text }) => text.endsWith(' V')), 'GPU history retains real-sample hover');
  chart.pointer('pointerleave', 338, 200, { buttons: 0 });
  chart.update({ showCursors: true });
  assert.ok(chart.summary.textContent.includes('Δt'));
  chart.handle.clearCursors();
  chart.flush();
  assert.equal(chart.gl.draws.length, drawCount, 'interaction-only changes do not redraw GPU history');
  chart.update({ stacked: false, highlightChannel: 'currentA' });
  const overlay = assertGLFrame(chart, channels, samples.length);
  assert.ok(chart.gl.draws.length > drawCount + channels.length, 'animated layout passes intermediate geometry to GL');
  assert.notDeepEqual(overlay.map(({ uniforms, scissor }) => ({ uniforms, scissor })), before.map(({ uniforms, scissor }) => ({ uniforms, scissor })),
    'overlay and focus actually change GPU geometry/style');
  chart.update({ highlightChannel: 'voltageV' });
  chart.handle.zoomY(0.5, 0.5, ['voltageV']);
  chart.flush();
  chart.handle.resetY();
  chart.flush();
  chart.update({ stacked: true, highlightChannel: null });
  assertGLFrame(chart, channels, samples.length);
  assert.equal(chart.gl.uploads.length, uploads, 'UI changes never reupload samples');
  assert.equal(chart.gl.allocations.length, allocations, 'UI changes never reallocate samples or corners');
  assert.equal(watch.reads, 0, 'layout and focus use cached raw history/statistics');
  assert.equal(chart.statsEvents.length, publications, 'UI changes do not republish unchanged statistics');
  assert.deepEqual(chart.stats, baseline);
  assertNoCanvasHistory(chart);
});

test('WebGL2: GPU viewport follows native DPI and CSS width/height without reuploading raw samples', (t) => {
  const samples = series(241, 50);
  const channels = ['voltageV', 'currentA'];
  const chart = mountChart(t, { samples, visibleChannels: channels }, { webgl: true, strips: true, devicePixelRatio: 1.25 });
  const uploads = chart.gl.uploads.length;
  const allocations = chart.gl.allocations.length;
  const baseline = structuredClone(chart.stats);
  for (const [width, height, dpr, displayOnly] of [[640, 480, 1.5, true], [1039, 697, 1.5], [640, 480, 2], [1280, 960, 1], [640, 480, 2]]) {
    if (displayOnly) chart.changeDisplayScale(dpr);
    else chart.resize(width, height, dpr);
    const backing = [Math.round(width * dpr), Math.round(height * dpr)];
    for (const layer of [chart.gpu, chart.canvas, ...Object.values(chart.layers)]) assert.deepEqual([layer.width, layer.height], backing);
    assert.deepEqual([chart.gl.drawingBufferWidth, chart.gl.drawingBufferHeight], backing);
    assert.deepEqual(chart.gl.lastViewport, [0, 0, ...backing], 'GL and all four 2D layers share the full native backing');
    assertGLFrame(chart, channels, 201);
    assert.deepEqual(chart.stats, baseline);
  }
  assert.equal(chart.gl.uploads.length, uploads, 'DPI and CSS size are uniforms, not new sample uploads');
  assert.equal(chart.gl.allocations.length, allocations);
  assertNoCanvasHistory(chart);
});

test('WebGL2: shader/program initialization failures fall back to the original Canvas2D renderer', (t) => {
  const samples = series();
  for (const failure of ['shader', 'link']) {
    const chart = mountChart(t, { samples, visibleChannels: ['voltageV'] }, { webgl: { failure }, strips: true });
    assert.equal(chart.canvas.dataset.renderer, 'canvas2d');
    assert.equal(chart.gl.draws.length, 0, 'a failed GPU initialization never submits a draw');
    assert.ok(chart.trace('voltageV').length > 0, 'the fallback actually draws telemetry');
    assertStats(chart.stats, expectedStats(samples, chart.props));
  }
});

test('WebGL2: context loss falls back, restoration rebuilds current buffers and unmount cancels pending work', (t) => {
  let samples = series(6001, 10);
  const channels = ['voltageV', 'currentA'];
  const chart = mountChart(t, { samples, visibleChannels: channels, windowSeconds: 60, stacked: false }, {
    webgl: true, strips: true, width: 1039, height: 697, devicePixelRatio: 1.5,
  });
  const previous = assertGLFrame(chart, channels, samples.length);
  assertNoCanvasHistory(chart);
  const draws = chart.gl.draws.length;
  assert.equal(chart.gpuEvent('webglcontextlost').defaultPrevented, true, 'permit native WebGL context restoration');
  assert.equal(chart.canvas.dataset.renderer, 'canvas2d');
  assert.equal(chart.context.frame.images.length, 2, 'loss immediately paints overlay fallback strips');
  samples = samples.slice(3).concat(sampleAt(6001, 10), sampleAt(6002, 10), sampleAt(6003, 10));
  chart.update({ samples });
  assert.equal(chart.gl.draws.length, draws, 'do not issue draws against a lost context');
  assertStats(chart.stats, expectedStats(samples, chart.props));
  const bitmapPaints = chart.context.bitmapPaints;
  const strokes = chart.context.strokeColors.length;
  const uploaded = chart.gl.uploads.length;
  chart.gpuEvent('webglcontextrestored');
  const restored = assertGLFrame(chart, channels, samples.length);
  for (const [index, key] of channels.entries()) {
    assert.notEqual(instanceInputs(restored[index])[0].buffer, instanceInputs(previous[index])[0].buffer, 'restoration never reuses a lost GL buffer');
    assertRawPoints(chart, restored[index], samples, key);
  }
  assert.ok(chart.gl.uploads.slice(uploaded).reduce((total, write) => total + write.data.length, 0) >= samples.length * 3 * channels.length,
    'restoration uploads the current acquisition, including data received during loss');
  assert.equal(chart.context.bitmapPaints, bitmapPaints, 'restored WebGL no longer composites fallback history');
  assert.equal(chart.context.strokeColors.length, strokes, 'restored WebGL no longer draws fallback channel paths');
  assertStats(chart.stats, expectedStats(samples, chart.props));
  chart.update({ highlightChannel: 'currentA' }, false);
  assert.ok(chart.clock.pending > 0, 'unmount is tested with scheduled rendering');
  chart.unmount();
});
