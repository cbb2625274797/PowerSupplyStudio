import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as util from 'node:util';
import ts from 'typescript';

// Compile in memory. No Electron, application lifecycle, credentials, sockets or child processes.
function compile(file, suffix = '') {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source.replaceAll('import.meta.url', '"file:///offline/main.js"') + suffix, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const run = new Function('exports', 'require', 'process', 'fetch', outputText);
  return (modules, fetch) => {
    const exports = {};
    run(exports, name => {
      if (!Object.hasOwn(modules, name)) throw new Error(`Unexpected import: ${name}`);
      return modules[name];
    }, { argv: [], env: {} }, fetch);
    return exports;
  };
}

const dp200 = compile('src/dp200Bridge.ts')({ 'node:util': util });
const shared = compile('src/shared/pss.ts')({});
const main = compile('main.ts', '\nexport { registerIpcHandlers, hostController, HttpHostBridge };');
const preload = compile('preload.ts');
const sessionId = 'a'.repeat(32);
const revision = 'b'.repeat(32);
const next = 'c'.repeat(32);
const state = {
  sessionId, model: 'DP200', sourceKind: 'hardware', controlSurface: 'dp200-dedicated-edit', isConnected: true,
  isSimulated: false, isReplaying: false, hasTelemetry: true, isAutomationRunning: true, canControl: false, sampleRateHz: 10,
};
const settings = {
  overpowerDeciwatts: 1800, overheatCelsius: 65, reverseProtectionEnabled: true, backlightLevel: 10,
  screenOffLevel: 2, volumeLevel: 1, panelLocked: false, autoOutputEnabled: false,
};
const groups = Array.from({ length: 10 }, (_, index) => ({
  index, setMillivolts: 5000, setMilliamps: 500, ovpMillivolts: 30500, ocpMilliamps: 1000,
}));
const initial = { sessionId, revision, settings };
const presets = { sessionId, revision, activeIndex: 1, groups };
const operation = { sessionId, operationId: '22222222-2222-4444-8888-222222222222', outcome: 'confirmed', state };
const patch = { volumeLevel: 0 };
const updated = { ...settings, ...patch };
const getState = 'GET /api/v1/state';
const getSettings = `GET /api/v1/dp200/settings?expectedSessionId=${sessionId}`;
const getPresets = `GET /api/v1/dp200/presets?expectedSessionId=${sessionId}`;

function fixture(...responses) {
  const calls = [];
  const api = dp200.createDp200Bridge(async (path, method, body) => {
    calls.push({ route: `${method} ${path}`, body });
    const reply = responses.shift();
    if (reply instanceof Error) throw reply;
    return structuredClone(reply);
  });
  return { api, calls, routes: () => calls.map(call => call.route) };
}

function ipc(...replies) {
  const handlers = new Map();
  const frame = { url: 'pss://app/index.html' };
  const event = { sender: { mainFrame: frame }, senderFrame: frame };
  let api;
  const electron = {
    app: { isPackaged: false, on() {}, whenReady: () => ({ then() {} }) },
    protocol: { registerSchemesAsPrivileged() {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)(event, ...args) },
    contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'pss'); api = value; } },
  };
  const imports = { electron, './src/shared/pss': shared, './src/dp200Bridge': dp200, './src/agentAccess': {},
    'node:path': { default: { dirname: () => '' } }, 'node:url': { fileURLToPath: () => '' }, 'node:net': {},
    'node:child_process': {}, 'node:fs': {}, 'node:fs/promises': {} };
  const requests = [];
  const { hostController, HttpHostBridge, registerIpcHandlers } = main(imports, async (url, init) => {
    requests.push({ route: `${init.method} ${url.pathname}${url.search}`, ...init });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return Response.json(reply.body ?? reply, { status: reply.status ?? 200 });
  });
  hostController.bridge = new HttpHostBridge({ endpoint: 'http://127.0.0.1:1/', token: 'offline-only' });
  registerIpcHandlers();
  preload(imports);
  return { requests, api, event, handlers };
}

test('isolated preload → IPC → fake transport: dedicated operations, fresh keys, one PUT per save', async () => {
  const changedGroups = groups.map(g => g.index === 9 ? { ...g, setMillivolts: 0 } : g);
  const saved = { sessionId, revision: next, settings: updated };
  const savedPresets = { ...presets, revision: next, groups: changedGroups };
  const { api, requests } = ipc(state, initial, state, presets,
    state, { ...operation, settings: updated }, saved,
    state, { ...operation, activeIndex: 1, groups: changedGroups }, savedPresets);
  assert.deepEqual(await api.readDp200Settings(sessionId), initial);
  assert.deepEqual(await api.readDp200Presets(sessionId), presets);
  assert.deepEqual(await api.saveDp200Settings(sessionId, revision, patch), saved);
  assert.deepEqual(await api.saveDp200Preset(sessionId, revision, 9, { setMillivolts: 0 }), savedPresets);
  assert.deepEqual(requests.map(r => r.route), [getState, getSettings, getState, getPresets,
    getState, 'PUT /api/v1/dp200/settings', getSettings, getState, 'PUT /api/v1/dp200/presets', getPresets]);
  const writes = requests.filter(r => r.method === 'PUT');
  const expected = { expectedSessionId: sessionId, expectedRevision: revision };
  assert.deepEqual(writes.map(r => JSON.parse(r.body)), [{ ...expected, patch }, { ...expected, index: 9, patch: { setMillivolts: 0 } }]);
  const keys = writes.map(r => r.headers.get('Idempotency-Key'));
  assert.equal(new Set(keys).size, 2);
  for (const key of keys) assert.match(key, /^[0-9a-f]{32}$/);
  for (const r of requests) assert.equal(r.redirect, 'error');
});

test('IPC rejects foreign frames, wrong argument count and invalid sessions before transport', async () => {
  const { api, event, handlers, requests } = ipc();
  const read = handlers.get(shared.IPC_CHANNELS.readDp200Settings);
  assert.throws(() => read({ ...event, senderFrame: { ...event.senderFrame } }, sessionId), /不受信任/);
  assert.equal((await read(event, sessionId, 'extra')).ok, false);
  for (const id of ['none', '', 3, null, sessionId + '&x', 'g'.repeat(32)]) await assert.rejects(api.readDp200Settings(id), /会话/);
  event.senderFrame.url = 'https://example.invalid';
  await assert.rejects(api.readDp200Presets(sessionId), /设备通信/);
  assert.equal(requests.length, 0);
});

test('preflight requires this live DP200, not generic control or automation idle', async () => {
  for (const invalid of [{ sessionId: next }, { sourceKind: 'simulation' }, { isSimulated: true }, { isReplaying: true },
    { isConnected: false }, { model: 'other' }, { hasTelemetry: false }, { controlSurface: 'none' }, { hasTelemetry: 1 }]) {
    const { api, routes } = fixture({ ...state, ...invalid });
    await assert.rejects(api.readDp200Presets(sessionId), /实机/);
    assert.deepEqual(routes(), [getState]);
  }
  const { api, routes } = fixture(state, initial, { ...state, sessionId: next });
  await api.readDp200Settings(sessionId);
  await assert.rejects(api.saveDp200Settings(sessionId, revision, patch));
  assert.deepEqual(routes(), [getState, getSettings, getState]);
});

test('validate every setting, group, active index and session/revision, including read-only OVP range', async () => {
  for (const change of [{ sessionId: next }, { revision: 5 }, { revision: 'stale' }, { settings: {} }, { extra: 'private' },
    { settings: { ...settings, autoOutputEnabled: 1 } }, { settings: { ...settings, volumeLevel: 4 } }]) {
    const { api } = fixture(state, { ...initial, ...change });
    await assert.rejects(api.readDp200Settings(sessionId));
  }
  for (const change of [{ activeIndex: undefined }, { activeIndex: 10 }, { groups: groups.slice(1) },
    ...[{ index: 1 }, { setMillivolts: null }, { ovpMillivolts: 30501 }, { extra: 0 }].map(value =>
      ({ groups: [{ ...groups[0], ...value }, ...groups.slice(1)] }))]) {
    const { api } = fixture(state, { ...presets, ...change });
    await assert.rejects(api.readDp200Presets(sessionId));
  }
});

test('reject malformed, combined restricted, unchanged and stale edits before sending anything', async () => {
  const { api, calls } = fixture(state, initial, state, presets);
  const baseline = await api.readDp200Settings(sessionId);
  baseline.settings.volumeLevel = 2;
  await api.readDp200Presets(sessionId);
  for (const value of [null, [], {}, { ...patch, extra: 2 }, { volumeLevel: 1 }, { panelLocked: true, ...patch },
    { autoOutputEnabled: false, panelLocked: true }, { reverseProtectionEnabled: 0 }, { overheatCelsius: 81 },
    { volumeLevel: '1' }, { volumeLevel: null }, { screenOffLevel: 1.5 }, { overpowerDeciwatts: 99 }, { backlightLevel: 1 }])
    await assert.rejects(api.saveDp200Settings(sessionId, revision, value));
  for (const rev of [next, '', 1, 'none']) await assert.rejects(api.saveDp200Settings(sessionId, rev, patch));
  for (const value of [{}, { index: 0 }, { setMilliamps: 500 }, { ovpMillivolts: 30001 }, { setMillivolts: -1 },
    { ocpMilliamps: NaN }, { setMilliamps: 10001 }, { setMillivolts: 30000.1 }, { ocpMilliamps: 0, flags: 1 }])
    await assert.rejects(api.saveDp200Preset(sessionId, revision, 0, value));
  for (const i of [-1, 1.1, '1', 10, 1]) await assert.rejects(api.saveDp200Preset(sessionId, revision, i, { setMilliamps: 0 }));
  assert.equal(calls.length, 4);
});

test('unknown active group forbids setpoints; protection-only write must preserve all other groups and active index', async () => {
  const data = { ...presets, activeIndex: null };
  const changed = groups.map(g => g.index === 0 ? { ...g, ocpMilliamps: 0 } : g);
  for (const wrong of [{ activeIndex: 0 }, { groups: changed.slice(1) }, { groups },
    { groups: changed.map(g => g.index === 3 ? { ...g, setMilliamps: 0 } : g) }]) {
    const { api, calls } = fixture(state, data, state, { ...operation, activeIndex: null, groups: changed, ...wrong });
    await api.readDp200Presets(sessionId);
    await assert.rejects(api.saveDp200Preset(sessionId, revision, 0, { setMilliamps: 0 }), /非活动/);
    await assert.rejects(api.saveDp200Preset(sessionId, revision, 0, { ocpMilliamps: 0 }), /未确认/);
    assert.equal(calls.length, 4);
  }
});

test('incomplete or unconfirmed PUT and inconsistent GET consume revision once, no replay', async () => {
  const put = { ...operation, settings: updated };
  const get = { ...initial, settings: updated, revision: next };
  for (const replies of [[{ ...put, operationId: null }], [{ ...put, outcome: 'pending' }], [{ ...put, sessionId: next }],
    [{ ...put, state: { ...state, isReplaying: true } }], [{ ...put, settings }], [{ ...put, settings: patch }],
    [{ ...put, settings: { ...updated, panelLocked: true } }], [put, { ...get, revision }], [put, { ...get, settings }],
    [put, new Error('offline')], [put, { ...get, sessionId: next }]]) {
    const { api, calls } = fixture(state, initial, state, ...replies);
    await api.readDp200Settings(sessionId);
    await assert.rejects(api.saveDp200Settings(sessionId, revision, patch), /未确认/);
    await assert.rejects(api.saveDp200Settings(sessionId, revision, patch), /版本/);
    assert.equal(calls.length, 3 + replies.length);
    assert.equal(calls.filter(call => call.body).length, 1);
  }
});

test('fresh GET replaces the previous baseline, concurrent requests cannot duplicate a write', async () => {
  const { api, calls } = fixture(state, initial, state, { ...initial, revision: next }, state, new Error('lost'));
  await api.readDp200Settings(sessionId);
  await api.readDp200Settings(sessionId);
  await assert.rejects(api.saveDp200Settings(sessionId, revision, patch), /版本/);
  const results = await Promise.allSettled([api.saveDp200Settings(sessionId, next, patch), api.saveDp200Settings(sessionId, next, patch)]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
  assert.equal(calls.filter(call => call.body).length, 1);
});

test('HTTP refusal, timeout, non-200 and network errors never leak transport details or cause a second PUT', async () => {
  const message = 'http://127.0.0.1:1/private offline-only';
  for (const reply of [new Error(message), { status: 409, body: { code: 'output_active', message } },
    { status: 504, body: { code: 'operation_unknown', message } }, { status: 202, body: { ...operation, settings: updated } }]) {
    const { api, requests } = ipc(state, initial, state, reply);
    await api.readDp200Settings(sessionId);
    await assert.rejects(api.saveDp200Settings(sessionId, revision, patch), error => {
      assert.match(error.message, /未确认/);
      if (reply.status === 409) assert.match(error.message, /输出已关闭/);
      assert.doesNotMatch(error.message, /http|offline-only|127\.0|Error invoking/);
      return true;
    });
    assert.equal(requests.length, 4);
    assert.equal(requests.filter(r => r.method === 'PUT').length, 1);
  }
});
