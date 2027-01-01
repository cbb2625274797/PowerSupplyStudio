// Offline only: compile actual main/preload code in memory; never start Electron or a host.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import ts from 'typescript';

function compile(file, suffix = '') {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source.replaceAll('import.meta.url', '"file:///offline/main.js"') + suffix, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const run = new Function('exports', 'require', 'process', 'fetch', 'crypto', 'AbortSignal', 'Date', outputText);
  return (imports, fetch, crypto) => {
    const exports = {};
    run(exports, name => {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
      return imports[name];
    }, { argv: [], env: {}, platform: 'win32' }, fetch, crypto,
    { timeout: ms => { assert.equal(ms, 20_000); return undefined; } },
    class extends Date { static now() { return 1_700_000_000_000; } });
    return exports;
  };
}

const shared = compile('src/shared/pss.ts')({});
const hostLogs = compile('src/hostLogs.ts')({});
const dp200 = compile('src/dp200Bridge.ts')({ 'node:util': { isDeepStrictEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b) } });
const loadMain = compile('main.ts', '\nexport { registerIpcHandlers, hostController, HttpHostBridge };');
const loadPreload = compile('preload.ts');
const sessionId = 'a'.repeat(32);
const otherSession = 'b'.repeat(32);
const captureId = '11111111-1111-4111-8111-111111111111';
const otherCapture = '22222222-2222-4222-8222-222222222222';
const endpoint = 'http://127.0.0.1:1/'; // Only passed to the fake fetch, never contacted.
const fakeToken = '0'.repeat(64);
const hello = { endpoint, token: fakeToken, rustTools: true, hostProtocol: 'PSS_RUST_HOST_M6', compactWave: 1,
  capturePlot: 1, settingsGuard: 1, logHistory: true, managedSequence: false };
const state = {
  rustTools: true,
  sessionId, sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit', model: 'DP200', transport: 'offline',
  isConnected: true, isSimulated: false, isReplaying: false, canControl: false, hasTelemetry: true,
  isScanning: false, isBusy: false, isRecording: false, isAutomationRunning: false, maskedSerial: null, fault: null,
  outputOn: true, voltageSetpoint: 5, currentSetpoint: 0.5, limits: null, sampleRateHz: 10,
  automationStatus: 'idle', automationProgress: 0,
};
const simulation = { ...state, sourceKind: 'simulation', controlSurface: 'simulation-generic',
  isSimulated: true, canControl: true, outputOn: false, limits: { ovp: 30, ocp: 10, opp: 200 } };
const operation = (value = state) => ({ operationId: otherCapture, sessionId: value.sessionId, outcome: 'confirmed', state: value });
const programs = {
  sequence: { loop: false, loopCount: 1, outputOffAtEnd: true, groups: [
    { name: 'first', repeatCount: 1, steps: [
      { name: 'on', voltage: 5, current: 0.5, output: true, dwellSeconds: 1 },
      { name: 'off', voltage: null, current: 0, output: false, dwellSeconds: 2 },
    ] },
    { name: 'second', repeatCount: 2, steps: [{ name: 'hold', voltage: 3, current: null, output: null, dwellSeconds: 3 }] },
  ] },
  sweep: { target: 'Voltage', start: 0, stop: 5, step: 1, dwellSeconds: 1, outputOffAtEnd: true },
  timer: { totalSeconds: 5, outputOffAtEnd: true },
};
const getState = 'GET /api/v1/state';
const getPrograms = 'GET /api/v1/automation/programs';
const stopRoute = 'POST /api/v1/control/emergency-stop';
const forbid = name => () => { assert.fail(`Unexpected offline access: ${name}`); };

function fixture(t, ...replies) {
  const handlers = new Map(), requests = [], writes = [], unexpected = [];
  const frame = { url: 'pss://app/index.html' };
  const event = { sender: { mainFrame: frame }, senderFrame: frame };
  let api, nonce = 0;
  const electron = {
    app: Object.assign(new EventEmitter(), { isPackaged: false, whenReady: () => ({ then() {} }) }),
    BrowserWindow: forbid('window'), clipboard: { writeText: forbid('clipboard'), readText: forbid('clipboard') },
    protocol: { registerSchemesAsPrivileged() {}, handle: forbid('application protocol') },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    ipcRenderer: { invoke: (channel, ...args) => Promise.resolve().then(() => handlers.get(channel)(event, ...structuredClone(args))) },
    contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'pss'); api = value; } },
  };
  const imports = {
    electron, './src/shared/pss': shared, './src/agentAccess': {},
    './src/wavePipe': compile('src/wavePipe.ts')({}),
    './src/hostLogs': hostLogs,
    // Dedicated DP200 transactions are outside these migration tests.
    './src/dp200Bridge': { createDp200Bridge: () => ({}) },
    'node:path': { default: { dirname: () => '/offline' } }, 'node:url': { fileURLToPath: () => '/offline/main.js' },
    'node:child_process': { spawn: forbid('child process') }, 'node:fs': { existsSync: forbid('filesystem') },
    'node:fs/promises': { readFile: forbid('filesystem') },
    'node:net': { createConnection: forbid('diagnostic pipe') },
  };
  const { hostController: controller, HttpHostBridge, registerIpcHandlers } = loadMain(imports, async (url, init) => {
    assert.equal(url.origin, new URL(endpoint).origin);
    requests.push({ ...init, route: `${init.method} ${url.pathname}${url.search}` });
    if (!replies.length) { unexpected.push(requests.at(-1).route); throw new Error('Unexpected fake request'); }
    let reply = replies.shift();
    if (typeof reply === 'function') reply = await reply();
    if (reply instanceof Error) throw reply;
    if (reply && Object.hasOwn(reply, 'raw')) return new Response(reply.raw, { status: reply.status ?? 200 });
    return Response.json(reply?.body ?? reply, { status: reply?.status ?? 200 });
  }, { randomUUID: () => `00000000-0000-4000-8000-${(++nonce).toString(16).padStart(12, '0')}` });
  const bridge = new HttpHostBridge({ endpoint, token: fakeToken });
  controller.bridge = bridge;
  registerIpcHandlers();
  loadPreload(imports);
  t.after(() => {
    assert.equal(replies.length, 0, 'Every queued fake response must be consumed');
    assert.deepEqual(unexpected, [], 'No unexpected request or implicit retry');
    const keys = [];
    for (const request of requests) {
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.get('Authorization'), `Bearer ${fakeToken}`);
      if (request.method === 'GET') {
        assert.equal(request.body, undefined);
        assert.equal(request.headers.get('Idempotency-Key'), null);
      } else {
        assert.equal(request.headers.get('Content-Type'), 'application/json');
        const key = request.headers.get('Idempotency-Key');
        assert.match(key, /^[0-9a-f]{32}$/);
        keys.push(key);
      }
    }
    assert.equal(new Set(keys).size, keys.length, 'Writes must have distinct idempotency keys');
  });
  return {
    api, controller, bridge, event, requests, writes, electron,
    routes: () => requests.map(request => request.route),
    bodies: () => requests.filter(request => request.method !== 'GET').map(request => JSON.parse(request.body)),
    dispatch: action => electron.ipcRenderer.invoke(shared.IPC_CHANNELS.action, action),
    attach(greeting = hello) {
      const child = Object.assign(new EventEmitter(), { exitCode: null, stderr: new EventEmitter() });
      child.stdin = { writable: true, destroyed: false,
        write(text, callback) { writes.push(text); callback?.(null); },
        end() { child.exitCode = 0; child.emit('close', 0); },
      };
      controller.child = child;
      controller.bridge = null;
      controller.bootstrap = null;
      controller.consumeBootstrapLine('PSS_ELECTRON_BOOTSTRAP ' + JSON.stringify(greeting));
      return child;
    },
  };
}

test('Rust stale BLE telemetry and manual pause keep the handle, but not output or edit controls', async t => {
  const stale = { ...state, rustTools: true, transport: 'BLE', hasTelemetry: false, controlSurface: 'none',
    outputOn: null, voltageSetpoint: null, currentSetpoint: null };
  const f = fixture(t, stale, { ...stale, monitorPaused: true }, { ...state, rustTools: true, transport: 'BLE' });
  const waiting = await f.api.getState();
  assert.equal(waiting.connection.mode, 'connected');
  assert.equal(waiting.sessionId, sessionId);
  assert.equal(waiting.outputEnabled, null);
  assert.equal(waiting.setpoint, null);
  assert.equal(waiting.controlSurface, 'none');
  assert.equal(waiting.monitorPaused, false);
  assert.match(waiting.connection.detail, /等待恢复/);
  const paused = await f.api.getState();
  assert.equal(paused.monitorPaused, true);
  assert.match(paused.connection.detail, /暂停采集/);
  const recovered = await f.api.getState();
  assert.equal(recovered.sessionId, sessionId);
  assert.equal(recovered.controlSurface, state.controlSurface);
  assert.equal(recovered.hasTelemetry, true);
  assert.deepEqual(f.routes(), [getState, getState, getState]);
});

test('telemetry IPC forwards the host cursor and epoch across empty, overwritten and restarted batches', async t => {
  const sample = { timestamp: '2026-01-01T00:00:00.123Z', voltage: 0.123456789012345, current: 0.000000012345678,
    power: 1.23456789012, temperature: 26.25, energyWh: 0.000000000123, capacityAh: 1.13123456789, mode: 1, workSeconds: 0 };
  const page = (epoch, requestedCursor, oldestCursor, samples) => ({ epoch, requestedCursor, oldestCursor,
    nextCursor: Math.max(requestedCursor, oldestCursor) + samples.length,
    lostSamples: Math.max(0, oldestCursor - requestedCursor), samples });
  const f = fixture(t, page(captureId, 101, 101, [sample, sample]), page(captureId, 103, 101, []),
    page(captureId, 103, 150, [sample]), page(otherCapture, 0, 0, []), page(otherCapture, 0, 0, [sample]));
  const read = () => f.api.getSamples({ limit: 2000 });
  const first = await read();
  assert.deepEqual(first.samples.map(s => s.sequence), [101, 102]);
  assert.equal(first.samples[1].voltageV, sample.voltage);
  assert.equal(first.samples[1].energyWh, sample.energyWh);
  assert.equal(first.samples[1].currentA, sample.current);
  assert.equal(first.samples[1].workSeconds, 0);
  assert.deepEqual(await read(), { epoch: captureId, lostSamples: 0, samples: [] });
  const reset = await read();
  assert.equal(reset.lostSamples, 47);
  assert.equal(reset.samples[0].sequence, 150);
  assert.deepEqual(await read(), { epoch: otherCapture, lostSamples: 0, samples: [] });
  assert.equal((await read()).samples[0].sequence, 0);
  const route = (cursor, epoch) => `GET /api/v1/telemetry/samples?cursor=${cursor}&limit=2000${epoch ? '&epoch=' + epoch : ''}`;
  assert.deepEqual(f.routes(), [route(0), route(103, captureId), route(103, captureId), route(151, captureId), route(0, otherCapture)]);
});

// Emergency stop: the dedicated route, a current session and two output-off confirmations.
test('紧急关断：自动化/故障中仍使用专用路由，确认响应后独立回读输出', async t => {
  const active = { ...state, isAutomationRunning: true, isBusy: true, fault: 'offline fault' };
  const off = { ...active, outputOn: false };
  const f = fixture(t, active, operation(off), off);
  assert.deepEqual(await f.api.emergencyStop(sessionId), { ok: true, commandSent: true, message: '已确认输出关闭。' });
  assert.deepEqual(f.routes(), [getState, stopRoute, getState]);
  assert.deepEqual(f.bodies(), [{ expectedSessionId: sessionId }]);
});

test('紧急关断：先刷新会话，旧会话和无活动会话不发送关断', async t => {
  for (const current of [{ ...state, sessionId: otherSession }, { ...state, sessionId: 'none' }]) {
    const f = fixture(t, state, current);
    await f.api.getState();
    await assert.rejects(f.api.emergencyStop(sessionId), /会话/);
    assert.deepEqual(f.routes(), [getState, getState]);
  }
  const f = fixture(t);
  for (const id of ['', 'none', null, 1, 'g'.repeat(32), sessionId + '&extra=1'])
    await assert.rejects(f.api.emergencyStop(id), /会话/);
  assert.deepEqual(f.routes(), []);
});

test('紧急关断：未确认、错误会话、缺失状态或输出未关闭均不成功也不重试', async t => {
  const off = { ...state, outputOn: false };
  for (const patch of [{ outcome: 'pending' }, { sessionId: otherSession }, { state: null },
    { state: { ...off, sessionId: otherSession } }, { state }, { state: { ...off, outputOn: null } }]) {
    const f = fixture(t, state, { ...operation(off), ...patch });
    await assert.rejects(f.api.emergencyStop(sessionId), /紧急关断未确认/);
    assert.deepEqual(f.routes(), [getState, stopRoute]);
  }
});

test('紧急关断：独立回读发现会话变化、输出仍开或回读失败，不能报告成功', async t => {
  const off = { ...state, outputOn: false };
  for (const readback of [state, { ...off, sessionId: otherSession }, { ...off, outputOn: null }, new Error('fake readback failure')]) {
    const f = fixture(t, state, operation(off), readback);
    await assert.rejects(f.api.emergencyStop(sessionId), /未确认|未完成/);
    assert.deepEqual(f.routes(), [getState, stopRoute, getState]);
  }
});

test('紧急关断：HTTP 拒绝、超时、断网和无效 JSON 均不自动补发', async t => {
  for (const reply of [new Error('fake transport failure'), { status: 409, body: { code: 'stale_session', message: 'fake stale session' } },
    { status: 504, body: { code: 'operation_unknown', message: 'fake unknown outcome' } }, { raw: '{invalid' }]) {
    const f = fixture(t, state, reply);
    await assert.rejects(f.api.emergencyStop(sessionId));
    assert.deepEqual(f.routes(), [getState, stopRoute]);
  }
});

test('会话预检期间宿主被替换时，取消关断而不调用旧桥接', async t => {
  let f;
  f = fixture(t, () => { f.controller.bridge = {}; return state; });
  await assert.rejects(f.api.emergencyStop(sessionId), /宿主已切换/);
  assert.deepEqual(f.routes(), [getState]);
});

test('自动化：首读含程序，倒计时轮询只读状态，不重复传输完整草稿', async t => {
  const status = { isRunning: true, progress: 0.25, status: '定时运行中', currentStep: '剩余 3.0 秒', events: [] };
  const f = fixture(t, { body: status }, programs, { body: { ...status, progress: 0.5, currentStep: '剩余 2.0 秒' } });
  assert.deepEqual((await f.api.getAutomation()).programs, programs);
  const tick = await f.api.getAutomation(true);
  assert.equal(tick.programs, null);
  assert.equal(tick.progress, 0.5);
  assert.equal(tick.currentStep, '剩余 2.0 秒');
  assert.deepEqual(f.routes(), ['GET /api/v1/automation', getPrograms, 'GET /api/v1/automation']);
});

// Program consistency uses the production deep comparison, not a copied comparator.
function reorderKeys(value) {
  if (Array.isArray(value)) return value.map(reorderKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reorderKeys(v)]));
  return value;
}

test('程序直接运行：草稿未保存时自动写入内存并核对一致后仅启动一次', async t => {
  const draftsByKind = {
    sequence: { ...programs.sequence, loop: true, loopCount: 2 },
    sweep: { ...programs.sweep, stop: 8 },
    timer: { ...programs.timer, totalSeconds: 12 },
  };
  for (const [program, draft] of Object.entries(draftsByKind)) {
    const f = fixture(t, state, programs, { ...programs, [program]: draft }, operation());
    assert.equal((await f.api.runAutomation(program, sessionId, structuredClone(draft))).ok, true);
    assert.deepEqual(f.routes(), [getState, getPrograms, `PUT /api/v1/automation/programs/${program}`, 'POST /api/v1/automation/run']);
    assert.deepEqual(f.bodies(), [draft, { expectedSessionId: sessionId, program }]);
  }
});

test('程序直接运行：草稿已与宿主一致时不重复写入，忽略对象键顺序', async t => {
  for (const program of ['sequence', 'sweep', 'timer']) {
    const f = fixture(t, state, { ...programs, [program]: reorderKeys(programs[program]) }, operation());
    assert.equal((await f.api.runAutomation(program, sessionId, structuredClone(programs[program]))).ok, true);
    assert.deepEqual(f.routes(), [getState, getPrograms, 'POST /api/v1/automation/run']);
    assert.deepEqual(f.bodies(), [{ expectedSessionId: sessionId, program }]);
  }
});

test('程序直接运行：写入失败、回读不一致、宿主拒绝时绝不启动也不自动重试', async t => {
  const edited = { ...programs.timer, totalSeconds: 9 };
  for (const replies of [
    [state, programs, { status: 409, body: { code: 'busy', message: 'busy' } }],
    [state, programs, new Error('fake write timeout')],
    [state, programs, programs],
    [state, programs, { ...programs, timer: { ...edited, totalSeconds: 99 } }],
  ]) {
    const f = fixture(t, ...replies);
    await assert.rejects(f.api.runAutomation('timer', sessionId, edited));
    assert.ok(!f.routes().includes('POST /api/v1/automation/run'), f.routes().join(','));
  }
  // Startup timeout or unconfirmed result is never retried automatically.
  const timeout = fixture(t, state, programs, operation());
  // Already synced: state, programs, run.
  assert.equal((await timeout.api.runAutomation('timer', sessionId, programs.timer)).ok, true);
  for (const reply of [new Error('fake run timeout'), { ...operation(), outcome: 'pending' }]) {
    const f = fixture(t, state, programs, reply);
    await assert.rejects(f.api.runAutomation('timer', sessionId, programs.timer), /未完成|未确认/);
    assert.deepEqual(f.routes(), [getState, getPrograms, 'POST /api/v1/automation/run']);
  }
});

test('程序运行/停止：旧会话在写入、读取或发送前被拒绝', async t => {
  const edited = { ...programs.timer, totalSeconds: 9 };
  for (const method of ['run', 'stop']) {
    const f = fixture(t, { ...state, sessionId: otherSession });
    await assert.rejects(method === 'run' ? f.api.runAutomation('timer', sessionId, edited) : f.api.stopAutomation(sessionId), /会话/);
    assert.deepEqual(f.routes(), [getState]);
  }
  const f = fixture(t, state, operation({ ...state, isAutomationRunning: false, outputOn: false }));
  assert.equal((await f.api.stopAutomation(sessionId)).ok, true);
  assert.deepEqual(f.routes(), [getState, 'POST /api/v1/automation/stop']);
  assert.deepEqual(f.bodies(), [{ expectedSessionId: sessionId }]);
});

test('自动化先行中止后，不把未关断、未采集、过期或错误会话的响应报为停止成功', async t => {
  const after = { ...state, isAutomationRunning: false, outputOn: false };
  for (const change of [{ outputOn: true }, { outputOn: null }, { hasTelemetry: false },
    { sessionId: otherSession }, { isAutomationRunning: true }, { isConnected: false }, { isReplaying: true }]) {
    const f = fixture(t, state, operation({ ...after, ...change }));
    await assert.rejects(f.api.stopAutomation(sessionId), /输出关闭未确认/);
    assert.deepEqual(f.routes(), [getState, 'POST /api/v1/automation/stop']);
  }
});

test('暂停时显式关断的单次读回不代表恢复采集', async t => {
  const off = { ...state, rustTools: true, monitorPaused: true, offReadbackOnly: true,
    hasTelemetry: true, outputOn: false, controlSurface: 'none' };
  const f = fixture(t, off, operation(off), off, off);
  assert.equal((await f.api.emergencyStop(sessionId)).ok, true);
  const current = await f.api.getState();
  assert.equal(current.hasTelemetry, false);
  assert.equal(current.controlSurface, 'none');
  assert.match(current.connection.detail, /已暂停采集/);
  assert.deepEqual(f.routes(), [getState, stopRoute, getState, getState]);
});

test('程序保存/直接运行：动作白名单拒绝非法类型或缺失字段', async t => {
  const f = fixture(t, state, programs, operation());
  for (const action of [
    { type: 'run-automation', program: 'unknown', expectedSessionId: sessionId, expectedProgram: {} },
    { type: 'run-automation', program: 'timer', expectedSessionId: sessionId },
    { type: 'run-automation', program: 'timer', expectedSessionId: 'none', expectedProgram: programs.timer },
  ]) await assert.rejects(f.dispatch(action));
  assert.equal(f.requests.length, 0);
  await f.api.runAutomation('timer', sessionId, programs.timer);
  assert.equal(f.requests.length, 3);
});

// Local presets are application settings, not DP200 device preset transactions.
const preset = { index: 9, name: 'offline preset', voltage: 5, current: 0.5, enabled: true };

test('本地预设：修剪名称、保留零/禁用值和边界，只保存选中项且返回确认快照', async t => {
  for (const saved of [{ ...preset, voltage: 0, current: 10, enabled: false },
    { ...preset, index: 0, name: 'x'.repeat(64), voltage: 30, current: 0 }]) {
    const f = fixture(t, { presets: [{ ...preset, index: 1 }, saved] });
    const input = { ...saved, name: saved.index === 9 ? `  ${saved.name}  ` : saved.name };
    const result = await f.api.saveLocalPreset(input);
    assert.deepEqual(result.confirmedPreset, saved);
    assert.equal(result.ok, true);
    assert.equal(result.commandSent, false);
    assert.deepEqual(f.routes(), [`PUT /api/v1/settings/presets/${saved.index}`]);
    const { index, ...body } = saved;
    assert.deepEqual(f.bodies(), [body]);
    assert.equal(input.name, saved.index === 9 ? `  ${saved.name}  ` : saved.name, 'IPC uses an isolated clone');
  }
});

test('本地预设：缺失、额外字段、错误类型、空名称和越界均不发送请求', async t => {
  const f = fixture(t);
  for (const patch of [{ index: -1 }, { index: 10 }, { index: 1.5 }, { index: '0' },
    { name: '' }, { name: '   ' }, { name: 'x'.repeat(65) }, { name: null },
    { voltage: -0.001 }, { voltage: 30.001 }, { voltage: NaN }, { voltage: Infinity }, { voltage: '5' },
    { current: -1 }, { current: 10.001 }, { current: null }, { enabled: 1 }, { extra: true }, { name: undefined }])
    await assert.rejects(f.api.saveLocalPreset({ ...preset, ...patch }), /预设|IPC/);
  for (const value of [null, [], {}]) await assert.rejects(f.api.saveLocalPreset(value));
  await assert.rejects(f.dispatch({ type: 'save-local-preset', preset, path: 'fake.csv' }), /IPC/);
  assert.deepEqual(f.routes(), []);
});

test('本地预设：仅确认同一索引且每个字段一致的回读，不因 HTTP 成功误报', async t => {
  for (const body of [{}, { presets: [] }, { presets: [{ ...preset, index: 1 }] },
    ...[{ name: 'different' }, { voltage: 6 }, { current: 1 }, { enabled: false }, { voltage: '5' }]
      .map(patch => ({ presets: [{ ...preset, ...patch }] }))]) {
    const f = fixture(t, body);
    await assert.rejects(f.api.saveLocalPreset(preset), /保存结果未确认/);
    assert.deepEqual(f.routes(), ['PUT /api/v1/settings/presets/9']);
  }
});

test('应用预设：使用刚读到的会话和指定索引，不补发输出或设定命令', async t => {
  const f = fixture(t, simulation, operation(simulation));
  assert.equal((await f.api.applyPreset(9)).ok, true);
  assert.deepEqual(f.routes(), [getState, 'POST /api/v1/settings/presets/9/apply']);
  assert.deepEqual(f.bodies(), [{ expectedSessionId: sessionId }]);
  const invalid = fixture(t);
  for (const index of [-1, 10, 1.5, '1', null]) await assert.rejects(invalid.api.applyPreset(index), /预设索引/);
  assert.deepEqual(invalid.routes(), []);
  const disabled = fixture(t, simulation, { status: 409, body: { code: 'preset_disabled', message: 'fake preset disabled' } });
  await assert.rejects(disabled.api.applyPreset(0), /fake preset disabled/);
  assert.deepEqual(disabled.routes(), [getState, 'POST /api/v1/settings/presets/0/apply']);
});

// Capture pagination/export stays entirely within the fake transport.
const sample = n => ({ timestamp: 1_700_000_000_000 + n * 1000, voltage: 5, current: 0.5, power: 2.5,
  temperature: 25, energyWh: 0, capacityAh: 0, outputOn: false, mode: 'Off' });
const pageRoute = (cursor, limit) => `GET /api/v1/trigger/samples?captureId=${captureId}&cursor=${cursor}&limit=${limit}`;

test('触发分页：正常页、尾页和空尾页保留游标、样本序号及零值', async t => {
  const f = fixture(t, { captureId, total: 5, nextCursor: 4, samples: [sample(2), sample(3)] },
    { captureId, total: 5, nextCursor: 5, samples: [sample(4)] }, { captureId, total: 5, nextCursor: 5, samples: [] });
  const first = await f.api.getTriggerSamples(captureId, 2, 2);
  assert.deepEqual({ captureId: first.captureId, total: first.total, nextCursor: first.nextCursor }, { captureId, total: 5, nextCursor: 4 });
  assert.deepEqual(first.samples[0], { sequence: 2, sampledAt: sample(2).timestamp, voltageV: 5, currentA: 0.5, powerW: 2.5,
    temperatureC: 25, energyWh: 0, capacityAh: 0, outputOn: false, mode: 'Off' });
  assert.equal(first.samples[1].sequence, 3);
  const last = await f.api.getTriggerSamples(captureId, first.nextCursor, 2);
  assert.equal(last.samples[0].sequence, 4);
  assert.deepEqual((await f.api.getTriggerSamples(captureId, last.nextCursor, 2)).samples, []);
  assert.deepEqual(f.routes(), [pageRoute(2, 2), pageRoute(4, 2), pageRoute(5, 2)]);
});

test('触发分页：最大页长、最大捕获大小和无样本捕获边界可读', async t => {
  const f = fixture(t, { captureId, total: 2000, nextCursor: 2000, samples: Array.from({ length: 2000 }, (_, n) => sample(n)) },
    { captureId, total: 500000, nextCursor: 500000, samples: [sample(499999)] }, { captureId, total: 0, nextCursor: 0, samples: [] });
  assert.equal((await f.api.getTriggerSamples(captureId, 0, 2000)).samples.at(-1).sequence, 1999);
  assert.equal((await f.api.getTriggerSamples(captureId, 499999, 1)).samples[0].sequence, 499999);
  assert.equal((await f.api.getTriggerSamples(captureId, 0, 1)).total, 0);
  assert.deepEqual(f.routes(), [pageRoute(0, 2000), pageRoute(499999, 1), pageRoute(0, 1)]);
});

test('触发分页/导出：非法编号、分页、路径和附加字段在请求前拒绝', async t => {
  const f = fixture(t);
  for (const id of ['', null, '0'.repeat(32), '00000000-0000-0000-0000-000000000000', captureId + '&path=fake.csv']) {
    await assert.rejects(f.api.getTriggerSamples(id, 0, 1), /捕获编号/);
    await assert.rejects(f.api.saveTriggerCapture(id), /捕获编号/);
  }
  for (const cursor of [-1, 0.5, 500001, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '0', null])
    await assert.rejects(f.api.getTriggerSamples(captureId, cursor, 1), /分页参数/);
  for (const limit of [0, 2001, 0.5, NaN, Infinity, '1', null])
    await assert.rejects(f.api.getTriggerSamples(captureId, 0, limit), /分页参数/);
  await assert.rejects(f.dispatch({ type: 'save-trigger-capture', captureId, path: 'fake.csv' }), /IPC/);
  assert.deepEqual(f.routes(), []);
});

test('触发分页：捕获串线、总数/页长/游标不一致或样本损坏不返回部分成功', async t => {
  const page = { captureId, total: 5, nextCursor: 4, samples: [sample(2), sample(3)] };
  for (const patch of [{ captureId: otherCapture }, { total: 1 }, { total: 5.5 }, { total: 500001 }, { total: '5' },
    { samples: [] }, { samples: [sample(2)] }, { samples: [...page.samples, sample(4)] }, { samples: null },
    { nextCursor: 2 }, { nextCursor: 3 }, { nextCursor: 5 }, { nextCursor: '4' }, { samples: [null, sample(3)] }]) {
    const f = fixture(t, { ...page, ...patch });
    await assert.rejects(f.api.getTriggerSamples(captureId, 2, 2));
    assert.deepEqual(f.routes(), [pageRoute(2, 2)]);
  }
});

test('触发分页：请求期间宿主切换，丢弃旧宿主返回的数据', async t => {
  let f;
  f = fixture(t, () => { f.controller.bridge = {}; return { captureId, total: 1, nextCursor: 1, samples: [sample(0)] }; });
  await assert.rejects(f.api.getTriggerSamples(captureId, 0, 1), /宿主已切换/);
  assert.deepEqual(f.routes(), [pageRoute(0, 1)]);
});

test('触发导出：只提交捕获编号；保存失败、未确认和网络失败都不重试', async t => {
  const good = fixture(t, operation());
  assert.equal((await good.api.saveTriggerCapture(captureId)).ok, true);
  assert.deepEqual(good.routes(), ['POST /api/v1/trigger/save']);
  assert.deepEqual(good.bodies(), [{ captureId }]);
  for (const reply of [{ status: 409, body: { code: 'save_failed', message: 'fake export failed' } },
    { ...operation(), outcome: 'pending' }, new Error('fake export transport failure'), { raw: 'not JSON' }]) {
    const f = fixture(t, reply);
    await assert.rejects(f.api.saveTriggerCapture(captureId));
    assert.deepEqual(f.routes(), ['POST /api/v1/trigger/save']);
    assert.deepEqual(f.bodies(), [{ captureId }]);
  }
});

// Simulation-only controls must not be sent to hardware or replay sessions.
test('仿真限制/清故障：仅向当前空闲可控仿真会话发送精确载荷和独立幂等键', async t => {
  const f = fixture(t, simulation, operation(simulation), { ...simulation, fault: 'fake simulated fault' }, operation(simulation));
  assert.equal((await f.api.setSimulationLimits(sessionId, 25, 8, 150)).ok, true);
  assert.equal((await f.api.clearSimulationFault(sessionId)).ok, true);
  assert.deepEqual(f.routes(), [getState, 'PUT /api/v1/control/limits', getState, 'POST /api/v1/control/fault/clear']);
  assert.deepEqual(f.bodies(), [{ expectedSessionId: sessionId, ovp: 25, ocp: 8, opp: 150 }, { expectedSessionId: sessionId }]);
});

test('仿真限制/清故障：实机、回放、不可控、自动化运行和过期会话全部拦截', async t => {
  for (const patch of [{ sourceKind: 'hardware' }, { sourceKind: 'replay' }, { isReplaying: true },
    { canControl: false }, { isAutomationRunning: true }, { sessionId: otherSession }]) {
    for (const method of ['limits', 'clear']) {
      const f = fixture(t, { ...simulation, ...patch });
      await assert.rejects(method === 'limits' ? f.api.setSimulationLimits(sessionId, 25, 8, 150) : f.api.clearSimulationFault(sessionId), /仿真会话|会话已切换/);
      assert.deepEqual(f.routes(), [getState]);
    }
  }
  const f = fixture(t, simulation, state);
  await f.api.getState();
  await assert.rejects(f.api.setSimulationLimits(sessionId, 25, 8, 150), /仿真会话/);
  assert.deepEqual(f.routes(), [getState, getState]);
});

test('仿真限制：零、负数、非有限值、字符串及附加字段在 IPC 拒绝', async t => {
  const f = fixture(t);
  for (const key of ['ovp', 'ocp', 'opp']) for (const value of [0, -1, NaN, Infinity, '1', null])
    await assert.rejects(f.dispatch({ type: 'simulation-limits', expectedSessionId: sessionId, ovp: 25, ocp: 8, opp: 150, [key]: value }), /正数/);
  await assert.rejects(f.dispatch({ type: 'simulation-limits', expectedSessionId: sessionId, ovp: 25, ocp: 8, opp: 150, path: 'fake' }), /IPC/);
  await assert.rejects(f.api.clearSimulationFault('none'), /会话/);
  assert.deepEqual(f.routes(), []);
});

test('仿真限制/清故障：宿主拒绝或未确认时不改用其他控制命令、不重试', async t => {
  const limits = fixture(t, simulation, { ...operation(simulation), outcome: 'pending' });
  await assert.rejects(limits.api.setSimulationLimits(sessionId, 25, 8, 150), /未确认/);
  assert.deepEqual(limits.routes(), [getState, 'PUT /api/v1/control/limits']);
  const clear = fixture(t, simulation, { status: 409, body: { code: 'busy', message: 'fake busy' } });
  await assert.rejects(clear.api.clearSimulationFault(sessionId), /fake busy/);
  assert.deepEqual(clear.routes(), [getState, 'POST /api/v1/control/fault/clear']);
});

test('M6：旧版桌面工具通道已撤销，诊断仅使用 Rust 私有命令', async t => {
  const f = fixture(t);
  f.attach();
  assert.equal(f.api.openDesktopTool, undefined);
  assert.equal(shared.IPC_CHANNELS.openDesktopTool, undefined);
  await assert.rejects(f.electron.ipcRenderer.invoke('pss:open-desktop-tool', 'log'));
  await assert.rejects(f.controller.queryDiagnostics('gatt'), /未知/);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.routes(), []);
});

test('M6：拒绝旧宿主、不完整能力、无效回环及错误令牌；只关闭该进程一次，不重启或切换', async t => {
  for (const bad of [
    { hostProtocol: undefined }, { hostProtocol: 'PSS_RUST_HOST_M5' }, { rustTools: 1 }, { rustTools: false },
    { desktopTools: true }, { diagPipeName: 'PowerSupplyStudio.Diag.123' }, { managedSequence: 'false' },
    { compactWave: true }, { compactWave: '1' }, { compactWave: 0 }, { capturePlot: undefined }, { capturePlot: true },
    { logHistory: false }, { settingsGuard: undefined }, { settingsGuard: '1' }, { settingsGuard: true },
    { endpoint: 'http://127.0.0.1:99999/' }, { endpoint: 'http://localhost:1234/' },
    { endpoint: 'http://127.0.0.1:8080/path' }, { endpoint: 'http://127.0.0.1:8080/?token' },
    { token: '' }, { token: 'A'.repeat(63) },
  ]) {
    const f = fixture(t);
    f.controller.bootstrapRequested = true;
    f.attach({ ...hello, ...bad });
    await f.controller.restartInProgress;
    const state = await f.api.getState();
    assert.equal(state.connection.hostBridge, 'offline');
    assert.ok(state.connection.detail.includes('Rust') && !state.connection.detail.includes(fakeToken));
    assert.equal(state.rustMigration, undefined);
    assert.equal(f.controller.child, null);
    assert.equal(f.controller.bootstrap, null);
    assert.equal(f.controller.bridge, null);
    assert.equal(f.controller.restartTimer, null);
    assert.equal(f.controller.autoRestartAttempts, 0);
    await assert.rejects(f.controller.queryDiagnostics('snapshot'));
    assert.equal((await f.api.emergencyStop(sessionId)).ok, false);
    assert.deepEqual(f.writes, ['\n']);
    assert.deepEqual(f.routes(), []);
  }
});

test('M6：握手后反复崩溃不能绕过三次重启预算，稳定运行满一分钟后才恢复', async t => {
  const f = fixture(t);
  const controller = f.controller;
  controller.bootstrapRequested = true;
  const timers = t.mock.method(globalThis, 'setTimeout', (fn, ms) => ({ fn, ms }));
  let starts = 0;
  controller.start = () => { starts++; f.attach(); };
  f.attach();
  function crash() { controller.handleUnexpectedExit(controller.child, 'unexpected exit'); }
  for (const expected of [700, 1500, 3000]) {
    crash();
    const timer = controller.restartTimer;
    assert.equal(timer?.ms, expected);
    timer.fn();
    assert.equal(controller.bootstrap.readyAt > 0, true);
  }
  crash();
  assert.equal(starts, 3);
  assert.equal(timers.mock.callCount(), 3);
  assert.equal(controller.restartTimer, null);
  const offline = await f.api.getState();
  assert.equal(offline.connection.hostBridge, 'offline');
  assert.match(offline.connection.detail, /停止自动重启/);
  await controller.restart();
  assert.equal(starts, 4);
  assert.equal(controller.autoRestartAttempts, 0);
  crash();
  controller.restartTimer.fn();
  controller.bootstrap.readyAt -= 60_000;
  crash();
  assert.equal(controller.restartTimer.ms, 700);
  assert.equal(controller.autoRestartAttempts, 1);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.routes(), []);
});

for (const when of ['restart', 'rejected-handshake', 'quit']) {
  test('M6：强杀后无 close 回报，只有应用退出才结束等待，不重复启动：' + when, async t => {
    const { controller, electron } = fixture(t);
    controller.bootstrapRequested = true;
    const notices = [];
    electron.Notification = class {
      static isSupported() { return true; }
      constructor({ body }) { this.body = body; }
      show() { notices.push(this.body); }
    };
    t.mock.method(console, 'warn', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let starts = 0, kills = 0, unrefs = 0, closed = 0, drained = false;
    controller.start = () => { starts++; };
    const stream = () => Object.assign(new EventEmitter(), { destroy() { closed++; } });
    const child = Object.assign(new EventEmitter(), {
      stdout: stream(), stderr: stream(), exitCode: null, unref() { unrefs++; },
      stdin: Object.assign(stream(), { write() {}, end() {} }),
      kill() { kills++; return when === 'quit'; },
    });
    controller.child = child;
    let pending;
    if (when === 'rejected-handshake') {
      controller.consumeBootstrapLine('PSS_ELECTRON_BOOTSTRAP {');
      pending = controller.restartInProgress;
    } else if (when === 'restart') pending = controller.restart();
    if (pending) {
      pending.then(() => { drained = true; });
      t.mock.timers.tick(120000);
      await new Promise(setImmediate);
      assert.equal(drained, false);
      assert.equal(kills, 1);
      assert.equal(unrefs, 0);
      assert.equal(starts, 0);
    }
    const exiting = controller.shutdown();
    if (when === 'quit') t.mock.timers.tick(15000);
    t.mock.timers.tick(4999);
    assert.equal(unrefs, 0);
    t.mock.timers.tick(1);
    await exiting;
    await pending;
    assert.equal(kills, 1);
    assert.equal(unrefs, 1);
    assert.equal(closed, 3);
    assert.equal(starts, 0);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /无法确认 Rust 宿主/);
    child.emit('close', 0);
    assert.equal(starts, 0);
    assert.equal(notices.length, 1);
  });
}

test('M6：重复握手不会替换存活会话、泄漏权限或降级', async t => {
  const f = fixture(t, state);
  f.attach();
  const first = f.controller.bridge;
  f.controller.consumeBootstrapLine('PSS_ELECTRON_BOOTSTRAP ' + JSON.stringify({ ...hello, managedSequence: true }));
  f.controller.consumeBootstrapLine('PSS_ELECTRON_BOOTSTRAP {');
  assert.equal(f.controller.bridge, first);
  const active = await f.api.getState();
  assert.equal(active.rustMigration, 6);
  assert.equal(active.managedSequence, undefined);
  assert.deepEqual(f.writes, []);
});

test('M6：工具无可写管道、进程退出、私有帧损坏时不派发', async t => {
  for (const change of [f => { f.controller.bridge = null; }, f => { f.controller.child = null; },
    f => { f.controller.child.stdin = null; }, f => { f.controller.shuttingDown = true; },
    f => { f.controller.child.stdin.writable = false; }, f => { f.controller.child.stdin.destroyed = true; },
    f => { f.controller.bootstrap.pipeBroken = true; }]) {
    const f = fixture(t);
    f.attach();
    change(f);
    await assert.rejects(f.controller.queryDiagnostics('snapshot'), /未就绪/);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.routes(), []);
  }
});

test('M6：私有诊断管道写入失败或回复来自上个子进程时不自动重发', async t => {
  for (const replace of [false, true]) {
    const f = fixture(t);
    f.attach().stdin.write = (text, callback) => {
      f.writes.push(text);
      if (replace) f.controller.child = {};
      callback(new Error('fake broken pipe'));
    };
    await assert.rejects(f.controller.queryDiagnostics('snapshot'), /未确认/);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.routes(), []);
  }
});

test('IPC 边界：外部页面或子框架不能执行迁移动作、读取捕获或打开工具', async t => {
  for (const foreign of ['url', 'subframe']) {
    const f = fixture(t);
    f.attach();
    if (foreign === 'url') f.event.senderFrame.url = 'https://example.invalid/';
    else f.event.senderFrame = { url: f.event.sender.mainFrame.url };
    await assert.rejects(f.api.emergencyStop(sessionId), /不受信任/);
    await assert.rejects(f.api.getTriggerSamples(captureId, 0, 1), /不受信任/);
    await assert.rejects(f.api.openDiagnostics(), /不受信任/);
    await assert.rejects(f.api.getLogs(), /不受信任/);
    await assert.rejects(f.api.readManagedSequence(), /不受信任/);
    assert.deepEqual(f.routes(), []);
    assert.deepEqual(f.writes, []);
  }
});


// Rust desktop tools share a single private pipe with the bootstrap handshake.
function rustFixture(t, ...responses) {
  const f = fixture(t, ...responses);
  f.attach();
  f.next = async (index = 0) => {
    for (let n = 0; n < 20 && f.writes.length <= index; n++) await new Promise(resolve => setImmediate(resolve));
    const line = f.writes[index];
    assert.match(line, /^PSS_ELECTRON_TOOL [^\n]+\n$/);
    assert.equal(line.includes(fakeToken), false);
    const request = JSON.parse(line.slice('PSS_ELECTRON_TOOL '.length));
    assert.match(request.id, /^[a-f0-9]{32}$/);
    return request;
  };
  f.reply = (id, result, code) => f.controller.consumeBootstrapLine('PSS_ELECTRON_TOOL_REPLY ' +
    JSON.stringify(code ? { id, ok: false, code } : { id, ok: true, result }));
  return f;
}

test('Rust：仿真负载和结束仅用私有管道，先检查会话，再核对实际回读', async t => {
  const f = rustFixture(t, simulation, simulation);
  const change = f.api.setSimulationLoad(sessionId, 1, 4.25);
  const req = await f.next();
  assert.equal(req.command, 'simulation-load');
  assert.deepEqual(req.body, { expectedSessionId: sessionId, profile: 1, ohms: 4.25 });
  f.reply(req.id, { outcome: 'confirmed', sessionId, state: { ...simulation, simulationLoad: { profile: 1, ohms: 4.25 } } });
  assert.equal((await change).ok, true);
  const stop = f.api.stopSimulation(sessionId);
  const end = await f.next(1);
  assert.equal(end.command, 'simulation-stop');
  assert.deepEqual(end.body, { expectedSessionId: sessionId });
  f.reply(end.id, { outcome: 'confirmed', sessionId, state: { isConnected: false, sourceKind: 'none' } });
  assert.equal((await stop).ok, true);
  assert.deepEqual(f.routes(), [getState, getState]);
});

test('Rust：只接受配对工具回复，乱序、错误、超时和换宿主不会触发 HTTP 重试', async t => {
  const f = rustFixture(t);
  const query = f.controller.queryDiagnostics('snapshot');
  const clear = f.api.clearHostLogs();
  const a = await f.next();
  const b = await f.next(1);
  assert.notEqual(a.id, b.id);
  assert.equal(b.command, 'clear-host-logs');
  assert.deepEqual(b.body, {});
  f.reply(otherSession, {});
  f.controller.consumeBootstrapLine('PSS_ELECTRON_TOOL_REPLY {');
  f.reply(b.id, { outcome: 'confirmed', state: simulation });
  assert.equal((await clear).ok, true);
  f.reply(a.id, { connected: false, supportsGatt: false, supportsRawFrames: false, services: [], frames: [] });
  assert.equal((await query).snapshot.connected, false);
  const stale = f.controller.queryDiagnostics('stop-measure', sessionId);
  const c = await f.next(2);
  assert.deepEqual(c.body, { expectedSessionId: sessionId });
  f.reply(c.id, null, 'stale_session');
  await assert.rejects(stale, /会话已变化/);
  const replaced = f.api.clearHostLogs();
  const d = await f.next(3);
  f.controller.child = { ...f.controller.child };
  f.reply(d.id, { outcome: 'confirmed', state: simulation });
  await assert.rejects(replaced, /未确认/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expired = f.controller.queryDiagnostics('snapshot');
  const e = await f.next(4);
  const timeout = assert.rejects(expired, /未确认/);
  t.mock.timers.tick(15001);
  await timeout;
  f.reply(e.id, { connected: true, supportsGatt: false, supportsRawFrames: false, services: [], frames: [] });
  assert.equal(f.controller.toolReplies.size, 0);
  assert.deepEqual(f.routes(), []);
  assert.equal(f.writes.length, 5);
});

test('Rust：拒绝越界或过期操作，采集切换需要新的 sessionId 和匹配的采集状态', async t => {
  const f = rustFixture(t, { ...simulation, sessionId: otherSession });
  await assert.rejects(f.controller.queryDiagnostics('shell'));
  await assert.rejects(f.controller.queryDiagnostics('stop-measure', 'not-a-session'));
  await assert.rejects(f.controller.queryDiagnostics('gatt'), /未知/);
  await assert.rejects(f.api.setSimulationLoad(sessionId, 3, 10));
  await assert.rejects(f.api.setSimulationLoad(sessionId, 0, NaN));
  await assert.rejects(f.api.stopSimulation(sessionId), /会话/);
  assert.deepEqual(f.writes, []);
  for (const [i, sid] of [sessionId, otherSession].entries()) {
    const pause = f.controller.queryDiagnostics('stop-measure', sessionId);
    f.reply((await f.next(i)).id, { sessionId: sid, connected: true, measuring: false, supportsGatt: false, supportsRawFrames: false, services: [], frames: [] });
    if (i === 0) await assert.rejects(pause, /未确认/);
    else assert.equal((await pause).ok, true);
  }
  assert.deepEqual(f.routes(), [getState]);
});

test('Rust：仿真负载回读不一致不算成功，不重新派发', async t => {
  const f = rustFixture(t, simulation);
  const change = f.api.setSimulationLoad(sessionId, 0, 4.25);
  f.reply((await f.next()).id, { outcome: 'confirmed', sessionId, state: { ...simulation, simulationLoad: { profile: 0, ohms: 5 } } });
  await assert.rejects(change, /未确认/);
  assert.deepEqual(f.routes(), [getState]);
  assert.equal(f.writes.length, 1);
});

function replaceChild(f) {
  f.attach({ ...hello, managedSequence: true });
}
const log = i => ({ timestamp: '2026-12-27T12:23:45.1234567Z', level: 'INFO', message: '事件 ' + i });

test('Rust 日志：一次读满 1000 条后只取增量，滚动与清空不重复或串宿主', async t => {
  const f = rustFixture(t);
  replaceChild(f);
  const read = f.api.getLogs(), sharedRead = f.api.getLogs();
  for (let n = 0; n < 10; n++) {
    const req = await f.next(n);
    assert.equal(req.command, 'log-page');
    assert.deepEqual(req.body, { cursor: n ? 20 + n * 100 : 0 });
    f.reply(req.id, { oldest: 20, end: 1020, entries: Array.from({ length: 100 }, (_, i) => log(20 + 100*n + i)) });
  }
  const rows = await read;
  assert.deepEqual(await sharedRead, rows);
  assert.equal(rows.length, 1000);
  assert.match(rows.at(0).id, /^\d+:20$/);
  assert.equal(rows.at(-1).message, '事件 1019');
  const update = f.api.getLogs();
  const req = await f.next(10);
  assert.deepEqual(req.body, { cursor: 1020 });
  f.reply(req.id, { oldest: 21, end: 1021, entries: [log(1020)] });
  const updated = await update;
  assert.equal(updated.length, 1000);
  assert.equal(updated[0].id, rows[1].id);
  assert.match(updated.at(-1).id, /:1020$/);
  const clear = f.api.getLogs();
  f.reply((await f.next(11)).id, { oldest: 1022, end: 1023, entries: [log(1022)] });
  assert.deepEqual((await clear).map(x => x.message), ['事件 1022']);
  const stale = f.api.getLogs();
  const old = await f.next(12);
  replaceChild(f);
  f.reply(old.id, { oldest: 1022, end: 1023, entries: [] });
  await assert.rejects(stale, /未确认/);
  const next = f.api.getLogs();
  const fresh = await f.next(13);
  assert.deepEqual(fresh.body, { cursor: 0 });
  f.reply(fresh.id, { oldest: 0, end: 1, entries: [log(0)] });
  assert.deepEqual((await next).map(x => x.message), ['事件 0']);
  assert.equal(f.writes.length, 14);
  assert.deepEqual(f.routes(), []);
});

test('Rust 日志：渲染进程只收增量；过期或进程切换后重取，同游标不串行', async t => {
  const f = rustFixture(t);
  replaceChild(f);
  await assert.rejects(f.api.getLogs(1), /日志游标/);
  await assert.rejects(f.api.getLogs('x'.repeat(41)), /日志游标/);
  let n = 0;
  async function poll(id, oldest, end, entries) {
    const read = f.api.getLogs(id);
    f.reply((await f.next(n++)).id, { oldest, end, entries });
    return read;
  }
  const first = await poll('', 0, 2, [log(0), log(1)]);
  assert.equal(first.append, false);
  const last = first.entries.at(-1).id;
  assert.equal(await poll(last, 0, 2, []), null);
  const diff = await poll(last, 0, 3, [log(2)]);
  assert.equal(diff.append, true);
  assert.deepEqual(diff.entries.map(x => x.message), ['事件 2']);
  const expired = await poll(last, 4, 5, [log(4)]);
  assert.equal(expired.append, false);
  assert.deepEqual(expired.entries.map(x => x.message), ['事件 4']);
  replaceChild(f);
  const restarted = await poll(last, 0, 2, [log(0), log(1)]);
  assert.equal(restarted.append, false);
  assert.notEqual(restarted.entries.at(-1).id, last);
  assert.deepEqual(f.routes(), []);
});

test('Rust 日志：分页响应损坏不会提交半页；清空期间不能重新发布旧缓存', async t => {
  const f = rustFixture(t);
  replaceChild(f);
  const read = f.api.getLogs();
  f.reply((await f.next(0)).id, { oldest: 0, end: 102, entries: Array.from({ length: 100 }, (_, i) => log(i)) });
  f.reply((await f.next(1)).id, { oldest: 0, end: 102, entries: [log(100)] });
  await assert.rejects(read, /不完整/);
  const again = f.api.getLogs();
  const retry = await f.next(2);
  assert.deepEqual(retry.body, { cursor: 0 });
  const clear = f.api.clearHostLogs();
  f.reply((await f.next(3)).id, { outcome: 'confirmed', state: simulation });
  assert.equal((await clear).ok, true);
  f.reply(retry.id, { oldest: 0, end: 1, entries: [log(0)] });
  await assert.rejects(again, /重置/);
  const after = f.api.getLogs();
  f.reply((await f.next(4)).id, { oldest: 102, end: 102, entries: [] });
  assert.deepEqual(await after, []);
});

test('Rust 日志：时间到毫秒，消除标识、路径、原始换行和多余字段', async () => {
  const history = new hostLogs.RustLogHistory();
  const extra = ['SDK -4 01:23:45:67:89:ab 112233445566', '出错 C:\\data path\\record',
    '路径 /home/user/test', 'Bearer synthetic-value\r\n伪造行', 'token=synthetic-value'];
  const rows = await history.read(async () => ({ oldest: 0, end: extra.length,
    entries: extra.map(message => ({ ...log(0), level: 'WARN', message, extra: 'not-forwarded' })) }));
  assert.equal(rows[0].timestamp, Date.parse('2026-12-27T12:23:45.123Z'));
  assert.equal(rows[0].level, 'warning');
  assert.equal(rows[0].message, 'SDK -4 [标识] [标识]');
  assert.doesNotMatch(JSON.stringify(rows), /user|data path|synthetic|not-forwarded/);
  assert.ok(rows.every(row => !/[\r\n]/.test(row.message)));
});

test('Rust 旧程序：固定私有读取命令，拒绝意外回包，不运行也不提交', async t => {
  const f = rustFixture(t, { ...state, rustTools: true });
  await assert.rejects(f.api.readManagedSequence(), /不支持/);
  replaceChild(f);
  const flags = await f.api.getState();
  assert.equal(flags.managedSequence, true);
  assert.equal(flags.logHistory, true);
  for (const [i, reply] of [programs.sequence, { ...programs.sequence, extra: 'bad' }, null].entries()) {
    const task = f.api.readManagedSequence('ignore.json');
    const req = await f.next(i);
    assert.equal(req.command, 'managed-sequence');
    assert.deepEqual(req.body, {});
    f.reply(req.id, reply, reply ? undefined : 'body_too_large');
    if (i === 0) assert.deepEqual(await task, programs.sequence);
    else await assert.rejects(task, i === 2 ? /64 KiB/ : /非预期/);
  }
  assert.deepEqual(f.routes(), [getState]);
});

test('Rust 私有管道失效只读当前会话 HTTP 日志，不换宿主或重发工具命令', async t => {
  const f = rustFixture(t, [log(0)]);
  const bridge = f.controller.bridge;
  f.controller.bootstrap.pipeBroken = true;
  f.controller.bootstrap.logHistory = undefined;
  const rows = await f.api.getLogs();
  assert.equal(rows[0].message, '事件 0');
  await assert.rejects(f.api.readManagedSequence(), /不支持/);
  assert.equal(f.controller.bridge, bridge);
  assert.deepEqual(f.routes(), ['GET /api/v1/logs?limit=200']);
  assert.deepEqual(f.writes, []);
});

const waveMeta = (epoch, requestedCursor, oldestCursor, count) => ({ epoch, requestedCursor, oldestCursor,
  nextCursor: Math.max(requestedCursor, oldestCursor) + count, lostSamples: Math.max(0, oldestCursor - requestedCursor) });

test('显式 JSON 游标与旧版调用隔离：丢掉回复后仍可重读，不跳页', async t => {
  const start = { ...waveMeta(captureId, 100, 100, 1), samples: [sample(100)] };
  const page = { ...waveMeta(captureId, 101, 100, 1), samples: [sample(101)] };
  const f = fixture(t, start, start, page, page, page);
  const implicit = await f.api.getSamples();
  assert.equal(implicit.samples[0].sequence, 100);
  assert.equal('nextCursor' in implicit, false);
  const first = await f.api.getSamples({ epoch: null, cursor: 0, limit: 2 });
  const query = { epoch: first.epoch, cursor: first.nextCursor, limit: 2 };
  const discarded = await f.api.getSamples(query);
  const accepted = await f.api.getSamples(query);
  assert.deepEqual(accepted, discarded);
  assert.equal(accepted.nextCursor, 102);
  assert.equal((await f.api.getSamples()).samples[0].sequence, 101);
  assert.deepEqual(f.routes().map(path => path.split('?')[1]), ['cursor=0&limit=200', 'cursor=0&limit=2',
    'cursor=101&limit=2&epoch=' + captureId, 'cursor=101&limit=2&epoch=' + captureId, 'cursor=101&limit=200&epoch=' + captureId]);
});

test('显式波形分页：非法 IPC 参数、页长不符、响应串线或切换宿主均拒绝', async t => {
  const good = { epoch: captureId, cursor: 1, limit: 2 };
  const f = fixture(t);
  for (const q of [{ cursor: 0 }, { epoch: null }, { ...good, epoch: null }, { ...good, epoch: 'x' },
    { ...good, cursor: Number.MAX_SAFE_INTEGER + 1 }, { ...good, cursor: -1 }, { ...good, limit: 2001 },
    { ...good, cursor: 0.5 }, { ...good, since: 2 }, { ...good, key: null }]) await assert.rejects(f.api.getSamples(q));
  assert.deepEqual(f.routes(), []);
  const page = { ...waveMeta(captureId, 1, 0, 1), samples: [sample(1)] };
  for (const patch of [{ samples: [] }, { requestedCursor: 2 }, { oldestCursor: -1 }, { lostSamples: 1 },
    { epoch: otherCapture }, { nextCursor: null }, { nextCursor: '2' }, { nextCursor: 4 }, { samples: [null] }]) {
    const bad = fixture(t, { ...page, ...patch });
    await assert.rejects(bad.api.getSamples(good));
    assert.equal(bad.routes().length, 1);
  }
  const swap = fixture(t, () => { swap.controller.bridge = {}; return page; });
  await assert.rejects(swap.api.getSamples(good), /宿主已切换/);
});

function compactFixture(t, ...responses) {
  const f = rustFixture(t, ...responses);
  // Inject frames at the same reply boundary as WavePipe. Byte-level
  // fragmentation and data validation have separate wave-pipe coverage.
  f.block = (key, result) => f.controller.toolReplies.get(key)?.({ ok: true, result });
  return f;
}

test('M6 波形只接受有效请求，非法 IPC 参数不调用任何宿主命令', async t => {
  const start = { cursor: 0, epoch: null, limit: 8192 };
  const f = compactFixture(t, state);
  assert.equal((await f.api.getState()).compactWave, true);
  for (const bad of [null, {}, { ...start, limit: 8193 }, { ...start, since: 0 }, { ...start, cursor: 1 },
    { ...start, epoch: 'fake' }, { ...start, cursor: -1 }]) await assert.rejects(f.api.getWaveBlock(bad));
  for (const bad of [[captureId, 1, 0], ['fake', 0, 10], [captureId, 0, 16385], [captureId, 500001, 1]])
    await assert.rejects(f.api.getCaptureBlock(...bad));
  assert.deepEqual(f.writes, []);
});

test('系统页只信任配对的 M6 握手，传输异常不改变版本', async t => {
  const current = { ...state, rustMigration: 100 };
  const f = rustFixture(t, current, current);
  assert.equal((await f.api.getState()).rustMigration, 6);
  f.controller.bootstrap.compactWave = false;
  f.controller.bootstrap.logHistory = undefined;
  const degraded = await f.api.getState();
  assert.equal(degraded.compactWave, undefined);
  assert.equal(degraded.rustMigration, 6);
});

test('M6 只分派四列捕获投影；拒绝错配，不重放旧命令', async t => {
  const f = compactFixture(t);
  for (const n of [4, 8]) {
    const idx = f.writes.length;
    const call = f.api.getCaptureBlock(captureId, 0, 1);
    const query = await f.next(idx);
    assert.equal(query.command, 'capture-plot');
    const page = { captureId, nextCursor: 1, total: 1, rows: new Float64Array(n) };
    f.block(query.id, page);
    if (n === 4) assert.deepEqual(await call, { ...page, stride: 4 });
    else await assert.rejects(call, /数据不完整/);
  }
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.routes(), []);
});

test('波形及档案并发、乱序回复及重复读取：不改 HTTP 游标、不跨宿主复用', async t => {
  const f = compactFixture(t);
  const wave = f.api.getWaveBlock({ cursor: 0, epoch: null, limit: 8192 });
  const capture = f.api.getCaptureBlock(captureId, 3, 16384);
  const a = await f.next(0), b = await f.next(1);
  assert.equal(a.command, 'wave-block');
  assert.deepEqual(a.body, { cursor: 0, limit: 8192 });
  assert.equal(b.command, 'capture-plot');
  assert.deepEqual(b.body, { captureId, cursor: 3, limit: 16384 });
  const rows = new Float64Array(8);
  const block = { captureId, total: 4, nextCursor: 4, rows: new Float64Array(4) };
  f.block(b.id, block);
  assert.deepEqual(await capture, { ...block, stride: 4 });
  f.block(a.id, { ...waveMeta(captureId, 127, 127, 1), rows: new Float64Array(68) });
  assert.equal((await wave).count, 1);
  const query = { epoch: captureId, cursor: 128, limit: 1 };
  const pending = f.api.getWaveBlock(query);
  const c = await f.next(2);
  assert.deepEqual(c.body, query);
  f.block(c.id, { ...waveMeta(captureId, 128, 170, 1), rows });
  assert.deepEqual(await pending, { epoch: captureId, lostSamples: 42, nextCursor: 171, count: 1, rows });
  const stale = f.api.getCaptureBlock(captureId, 3, 1);
  const d = await f.next(3);
  f.controller.child = null;
  f.block(d.id, block);
  await assert.rejects(stale, /宿主工具未确认/);
  assert.deepEqual(f.routes(), []);
});

test('波形和档案数据块：长度、总数、ID、序号和统计尾巴必须一致', async t => {
  const f = compactFixture(t);
  const rows = new Float64Array(4);
  for (const patch of [{ total: 500001 }, { captureId: otherCapture }, { nextCursor: 2 }, { rows: [] }, { rows: new Float64Array(9) }]) {
    const index = f.writes.length;
    const call = f.api.getCaptureBlock(captureId, 0, 1);
    f.block((await f.next(index)).id, { rows, captureId, nextCursor: 1, total: 1, ...patch });
    await assert.rejects(call);
  }
  for (const patch of [{}, { oldestCursor: 5 }, { nextCursor: 120 }, { requestedCursor: 129 }, { rows: new Uint8Array(68) }]) {
    const index = f.writes.length;
    const call = f.api.getWaveBlock({ epoch: captureId, cursor: 127, limit: 1 });
    f.block((await f.next(index)).id, { ...waveMeta(captureId, 127, 0, 1), rows, ...patch });
    await assert.rejects(call);
  }
  assert.deepEqual(f.routes(), []);
});


test('shutdown drains split capture markers, extends disk time only once and reports failures without raw stderr', async t => {
  const f = fixture(t);
  const notices = [];
  f.electron.Notification = class {
    static isSupported() { return true; }
    constructor(info) { this.info = info; }
    show() { notices.push(this.info.body); }
  };
  const warnings = t.mock.method(console, 'warn', () => {});
  const timeout = t.mock.method(globalThis, 'setTimeout', (fn, ms) => ({ fn, ms }));
  t.mock.method(globalThis, 'clearTimeout', timer => { timer.cleared = true; });
  const latest = () => timeout.mock.calls.at(-1).result;
  for (const action of ['normal', 'saved', 'error', 'timeout', 'connect', 'connect-save']) {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    let kills = 0;
    child.kill = () => { kills++; return true; };
    const closing = f.controller.stopChild(child, 8000);
    const base = latest();
    assert.equal(base.ms, 8000);
    const send = text => child.stderr.emit('data', Buffer.from(text));
    send('not a log to forward\n');
    if (action.startsWith('connect')) {
      send('PSS_ELECTRON_FLUSH con');
      send('nect\n');
      assert.equal(base.cleared, true);
      const extended = latest();
      assert.equal(extended.ms, 25000);
      send('PSS_ELECTRON_FLUSH connect\n');
      assert.equal(latest(), extended);
    }
    if (action !== 'normal' && action !== 'connect') {
      send('PSS_ELECTRON_FL');
      send('USH captures\n');
      assert.equal(base.cleared, true);
      const extended = latest();
      assert.equal(extended.ms, 60000);
      send('PSS_ELECTRON_FLUSH captures\n');
      assert.equal(latest(), extended);
    } else if (action === 'normal') assert.equal(latest(), base);
    if (action === 'error') {
      child.emit('exit', 0);
      send('PSS_ELECTRON_ERROR capt');
      send('ure-save 2\nignored detail');
    }
    if (action === 'timeout') latest().fn();
    child.emit('close', 0);
    await closing;
    assert.equal(kills, action === 'timeout' ? 1 : 0);
    assert.equal(latest().cleared, true);
    assert.equal(child.stderr.listenerCount('data'), 0);
  }
  assert.equal(notices.length, 2);
  assert.equal(warnings.mock.calls.length, 2);
  assert.deepEqual(notices, warnings.mock.calls.map(entry => entry.arguments[0]));
  assert.ok(notices.every(text => text.includes('触发档案') && !text.includes('ignored')));
});

test('IPC settings never coerce a missing or invalid rate to a real acquisition setting', async t => {
  for (const key of ['meterIndex','waveIndex']) {
    for (const bad of [undefined, null, false, '', '1', 1.5, -1, 3]) {
      const f = fixture(t, { meterIndex: 1, waveIndex: 2, [key]: bad, presets: [] }, state);
      await assert.rejects(f.api.getSettings(), /采集档位无效/);
    }
  }
  for (const index of [0, 1, 2]) {
    const { api } = fixture(t, { meterIndex: index, waveIndex: index, presets: [] }, state);
    const settings = await api.getSettings();
    assert.deepEqual([settings.meterIndex, settings.waveIndex], [index, index]);
  }
});

for (const restarting of [false, true]) {
  test('Electron waits for one pending native open on ' + (restarting ? 'restart followed by quit' : 'repeated quit'), async t => {
    const { controller, electron: { app } } = fixture(t);
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), exitCode: null });
    let stops = 0, quits = 0, starts = 0;
    child.stdin = { write() {}, end() { stops++; } };
    controller.child = child;
    controller.bootstrapRequested = true;
    controller.start = () => { starts++; };
    app.quit = () => { quits++; };
    const attempt = () => {
      let blocked = false;
      app.emit('before-quit', { preventDefault() { blocked = true; } });
      return blocked;
    };
    const pending = restarting ? controller.restart() : null;
    try {
      assert.ok(attempt());
      child.stderr.emit('data', Buffer.from('PSS_ELECTRON_FLUSH connect'));
      await new Promise(setImmediate);
      assert.equal(quits, 0);
      assert.ok(attempt());
      assert.equal(stops, 1);
    } finally {
      child.emit('close', 0);
      await pending;
    }
    await new Promise(setImmediate);
    assert.equal(starts, 0);
    assert.equal(quits, 1);
    assert.equal(attempt(), false);
  });
}

for (const enabled of [true, false]) {
  test('scan ' + (enabled ? 'start' : 'stop') + ': keep the original intent across preflight and check the receipt', async t => {
    const before = { ...state, isScanning: !enabled };
    const after = { ...state, isScanning: enabled };
    const stale = fixture(t, after);
    await assert.rejects(stale.api.scanDevices(enabled), /扫描状态已变化/);
    assert.deepEqual(stale.routes(), [getState]);
    const success = fixture(t, before, operation(after));
    assert.ok((await success.api.scanDevices(enabled)).ok);
    const expected = [getState, 'POST /api/v1/ble/scan/' + (enabled ? 'start' : 'stop')];
    assert.deepEqual(success.routes(), expected);
    assert.deepEqual(success.bodies(), [{}]);
    const mismatch = fixture(t, before, operation(before));
    await assert.rejects(mismatch.api.scanDevices(enabled), /扫描.*未确认/);
    assert.deepEqual(mismatch.routes(), expected);
  });
}

test('scan: missing or coerced intents cannot reach the host', async t => {
  const f = fixture(t);
  await assert.rejects(f.dispatch({ type: 'scan-devices' }));
  for (const invalid of [undefined, null, 0, 1, 'false', {}]) await assert.rejects(f.api.scanDevices(invalid));
  assert.deepEqual(f.routes(), []);
});

for (const scan of [true, false]) {
  test('confirmed ' + (scan ? 'scan' : 'connect') + ' on a retired host cannot be reported as a current success', async t => {
    const sent = Promise.withResolvers(), late = Promise.withResolvers();
    const f = fixture(t, { ...state, isScanning: true }, () => { sent.resolve(); return late.promise; });
    const result = scan ? f.api.scanDevices(false) : f.api.connectDevice('0123456789AB');
    await sent.promise;
    f.controller.bridge = null;
    late.resolve(operation());
    await assert.rejects(result, /宿主已切换.*未确认/);
    assert.equal(f.bodies().length, 1);
  });
}

for (const kill of ['sent', 'refused', 'exception', 'error-event']) {
  test('force ' + kill + ': do not restart until the original host actually closes', async t => {
    const f = fixture(t);
    const timeout = t.mock.method(globalThis, 'setTimeout', (fn, ms) => ({ fn, ms }));
    t.mock.method(globalThis, 'clearTimeout', timer => { timer.cleared = true; });
    const warnings = t.mock.method(console, 'warn', () => {});
    let starts = 0, kills = 0;
    const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), exitCode: null,
      stdin: { write() {}, end() {} }, kill() {
        kills++;
        if (kill === 'exception') throw Error('must not leak');
        if (kill === 'error-event') child.emit('error', Error('must not leak'));
        return kill === 'sent';
      } });
    f.controller.child = child;
    f.controller.bootstrapRequested = true;
    f.controller.start = () => { starts++; };
    const pending = f.controller.restart();
    const last = () => timeout.mock.calls.at(-1).result;
    const original = last();
    child.stderr.emit('data', Buffer.from('PSS_ELECTRON_FLUSH sc'));
    child.stderr.emit('data', Buffer.from('an\n'));
    assert.ok(original.cleared && last().ms === 25000);
    const extended = last();
    child.stderr.emit('data', Buffer.from('PSS_ELECTRON_FLUSH scan\n'));
    assert.equal(last(), extended);
    extended.fn();
    await new Promise(setImmediate);
    assert.equal(kills, 1);
    assert.equal(starts, 0);
    assert.equal(warnings.mock.calls.length, kill === 'sent' ? 0 : 1);
    assert.ok(warnings.mock.calls.every(entry => !entry.arguments.join().includes('must not leak')));
    child.emit('exit', null);
    await new Promise(setImmediate);
    assert.equal(starts, 0);
    child.emit('close', null);
    await pending;
    assert.equal(starts, 1);
    assert.ok(extended.cleared);
    assert.equal(child.listenerCount('error'), 0);
  });
}

test('all asynchronous page resources reject responses from a retired host', async t => {
  for (const method of ['getLatest', 'getSettings', 'getAutomation', 'getDevices', 'getReplayFiles',
      'getLogs', 'getTriggerConfig', 'getTriggerStatus', 'getTriggerCaptures']) {
    const f = fixture(t);
    const sent = Promise.withResolvers(), late = Promise.withResolvers();
    f.bridge[method] = () => { sent.resolve(); return late.promise; };
    const pending = f.api[method]();
    await sent.promise;
    f.controller.bridge = null;
    late.resolve({});
    await assert.rejects(pending, /宿主已切换/, method);
  }
});

test('retiring the host during a scan preflight prevents the write altogether', async t => {
  const sent = Promise.withResolvers(), late = Promise.withResolvers();
  const f = fixture(t, () => { sent.resolve(); return late.promise; });
  const pending = f.api.scanDevices(false);
  await sent.promise;
  f.controller.bridge = null;
  late.resolve({ ...state, isScanning: true });
  await assert.rejects(pending, /宿主已切换/);
  assert.deepEqual(f.routes(), [getState]);
});

test('DP200 UI: write verification and uncertainty are independent of the protection fault', async t => {
  const initial = { ...state, rustTools: true, canControl: true, controlSurface: 'dp200-dedicated-edit' };
  const pending = { ...initial, writeVerificationPending: true };
  const unknown = { ...initial, writeUnconfirmed: true };
  const protection = { ...initial, fault: '设备过流保护' };
  const f = fixture(t, pending, initial, unknown, { ...protection, writeUnconfirmed: true }, protection);
  for (const [flag, locked] of [['writeVerificationPending', true], [null, false], ['writeUnconfirmed', true]]) {
    const current = await f.api.getState();
    assert.equal(current.writeVerificationPending, flag === 'writeVerificationPending');
    assert.equal(current.writeUnconfirmed, flag === 'writeUnconfirmed');
    assert.equal(current.canControl, !locked);
    assert.equal(current.controlSurface, locked ? 'none' : 'dp200-dedicated-edit');
    assert.equal(current.hasTelemetry, true);
    assert.equal(current.outputEnabled, true);
    assert.equal(current.fault.active, false);
    assert.equal(current.fault.code, null);
  }
  for (const locked of [true, false]) {
    const current = await f.api.getState();
    assert.equal(current.writeUnconfirmed, locked);
    assert.equal(current.fault.active, true);
    assert.equal(current.fault.code, 'DP200_PROTECTION');
    assert.equal(current.fault.message, protection.fault);
  }
  assert.deepEqual(f.routes(), Array(5).fill(getState));
});

test('DP200 dedicated settings bridge blocks a lock even if controlSurface is stale', async () => {
  for (const flag of ['writeVerificationPending', 'writeUnconfirmed']) {
    const calls = [];
    let locked = false;
    const request = async (path, method) => {
      calls.push(`${method} ${path}`);
      if (path === '/api/v1/state') return { ...state, [flag]: locked };
      if (path.startsWith('/api/v1/dp200/bluetooth-name?'))
        return { sessionId, revision: '1'.repeat(32), name: 'Bench' };
      assert.fail(`unexpected request after lock: ${method} ${path}`);
    };
    const bridge = dp200.createDp200Bridge(request);
    const before = await bridge.readDp200BluetoothName(sessionId);
    locked = true;
    await assert.rejects(bridge.saveDp200BluetoothName(sessionId, before.revision, 'BenchUSB'), /锁定/);
    assert.deepEqual(calls, ['GET /api/v1/state', `GET /api/v1/dp200/bluetooth-name?expectedSessionId=${sessionId}`,
      'GET /api/v1/state']);
  }
});

test('DP200 UI: a new preflight lock blocks normal commands, not emergency OFF', async t => {
  for (const flag of ['writeVerificationPending', 'writeUnconfirmed']) {
    const blocked = { ...state, [flag]: true };
    const off = { ...blocked, outputOn: false };
    const f = fixture(t, blocked, blocked, blocked, blocked, blocked, operation(off), off);
    for (const action of [() => f.api.setOutput(true), () => f.api.applyPreset(1),
        () => f.api.setSetpoint({ voltageV: 6, currentLimitA: 1 }, sessionId, { voltageV: 5, currentLimitA: 0.5 }),
        () => f.api.runAutomation('sequence', sessionId, programs.sequence)]) {
      await assert.rejects(action(), /锁定/);
    }
    assert.deepEqual(f.routes(), Array(4).fill(getState));
    assert.equal((await f.api.emergencyStop(sessionId)).ok, true);
    assert.deepEqual(f.routes(), [...Array(5).fill(getState), stopRoute, getState]);
  }
});
