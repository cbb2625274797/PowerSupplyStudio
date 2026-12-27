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
const details = {
  model: 'DP200', deviceType: 257, hardwareVersionRaw: 12, firmwareVersionRaw: 24, firmwareCount: 1,
  runFlag: 160, year: 25, month: 3, day: 9, bootVersion: 1, appVersion: 2, serialNumber: '******ABCD',
  transport: 'USB HID', sdkVersion: '1.1.0', channelState: 0, droppedSamples: 0, fullMetadata: true,
  supportsPresetSelection: true, supportsBluetoothName: true, supportsStatisticsClear: true,
  supportsFullDeviceDetails: true, supportsChannelState: true, supportsDroppedSamples: true,
};
const nameRead = { sessionId, revision, name: 'DP200' };
const selected = { ...presets, revision: next, activeIndex: 2 };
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
    './src/wavePipe': {},
    './src/hostLogs': {},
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

test('select preset requires the current revision and a confirmed, re-read active group', async () => {
  const postReply = { ...operation, activeIndex: 2, groups };
  const { api, calls } = fixture(state, presets, state, postReply, selected);
  assert.deepEqual(await api.readDp200Presets(sessionId), presets);
  assert.deepEqual(await api.selectDp200Preset(sessionId, revision, 2), selected);
  assert.deepEqual(calls.map(call => call.route), [
    getState, getPresets, getState, 'POST /api/v1/dp200/presets/2/select', getPresets,
  ]);
  assert.deepEqual(calls[3].body, { expectedSessionId: sessionId, expectedRevision: revision });
  await assert.rejects(api.selectDp200Preset(sessionId, revision, 3), /版本/);
  await assert.rejects(api.selectDp200Preset(sessionId, next, 2), /已经是当前组/);
  for (const index of [-1, 10, 1.5, '2'])
    await assert.rejects(api.selectDp200Preset(sessionId, next, index), /预设组号/);
  for (const args of [['none', revision, 2], [sessionId, 'stale', 2]])
    await assert.rejects(api.selectDp200Preset(...args), /有效的会话、版本和预设组号/);
  assert.equal(calls.length, 5, 'refused selections never reach the transport');
});

test('select preset rejects unconfirmed, mismatched or stale readbacks and consumes the baseline once', async () => {
  const postReply = { ...operation, activeIndex: 2, groups };
  for (const replies of [
    [{ ...postReply, outcome: 'pending' }],
    [{ ...postReply, sessionId: next }],
    [{ ...postReply, activeIndex: 3 }],
    [postReply, { ...selected, revision }],
    [postReply, { ...selected, activeIndex: 1 }],
  ]) {
    const { api, calls } = fixture(state, presets, state, ...replies);
    await api.readDp200Presets(sessionId);
    await assert.rejects(api.selectDp200Preset(sessionId, revision, 2), /未确认/);
    await assert.rejects(api.selectDp200Preset(sessionId, revision, 2), /版本/);
    assert.equal(calls.length, 3 + replies.length);
    assert.equal(calls.filter(call => call.route.startsWith('POST')).length, 1);
  }
});

test('clear statistics posts only the session, requires confirmation and preflights live state', async () => {
  const { api, calls } = fixture(state, operation);
  assert.deepEqual(await api.clearDp200Statistics(sessionId),
    { ok: true, message: '设备已确认清除统计。', commandSent: true });
  assert.deepEqual(calls.map(call => call.route), [getState, 'POST /api/v1/dp200/statistics/clear']);
  assert.deepEqual(calls[1].body, { expectedSessionId: sessionId });

  for (const bad of [{ ...operation, outcome: 'pending' }, { ...operation, sessionId: next }, { ...operation, operationId: 'x' }]) {
    const { api: badApi, calls: badCalls } = fixture(state, bad);
    await assert.rejects(badApi.clearDp200Statistics(sessionId), /未确认/);
    assert.equal(badCalls.filter(call => call.route.startsWith('POST')).length, 1);
  }
  const invalid = fixture();
  await assert.rejects(invalid.api.clearDp200Statistics('none'), /会话/);
  const preflight = fixture({ ...state, sourceKind: 'simulation' });
  await assert.rejects(preflight.api.clearDp200Statistics(sessionId), /实机/);
  assert.equal(preflight.calls.length, 1);
});

test('details read is preflight-gated, session-bound and schema-validated', async () => {
  const { api, calls } = fixture(state, { sessionId, details });
  assert.deepEqual(await api.readDp200Details(sessionId), { sessionId, details });
  assert.deepEqual(calls.map(call => call.route),
    [getState, `GET /api/v1/dp200/details?expectedSessionId=${sessionId}`]);
  const invalid = fixture();
  await assert.rejects(invalid.api.readDp200Details('none'), /会话/);
  const preflight = fixture({ ...state, isReplaying: true });
  await assert.rejects(preflight.api.readDp200Details(sessionId), /实机/);
  assert.equal(preflight.calls.length, 1);
  for (const bad of [
    { sessionId: next, details },
    { sessionId, details: { ...details, model: 5 } },
    { sessionId, details: { ...details, supportsBluetoothName: 'yes' } },
    { sessionId, details: { ...details, supportsDroppedSamples: undefined } },
    { sessionId, details, extra: true },
  ]) {
    const { api: badApi } = fixture(state, bad);
    await assert.rejects(badApi.readDp200Details(sessionId));
  }
});

test('bluetooth name read and save validate ASCII, revisions and confirmed readback', async () => {
  const saved = { sessionId, revision: next, name: 'DP200-B' };
  const { api, calls } = fixture(state, nameRead, state,
    { ...operation, name: 'DP200-B' }, saved);
  assert.deepEqual(await api.readDp200BluetoothName(sessionId), nameRead);
  assert.deepEqual(await api.saveDp200BluetoothName(sessionId, revision, 'DP200-B'), saved);
  assert.deepEqual(calls.map(call => call.route), [
    getState, `GET /api/v1/dp200/bluetooth-name?expectedSessionId=${sessionId}`,
    getState, 'PUT /api/v1/dp200/bluetooth-name',
    `GET /api/v1/dp200/bluetooth-name?expectedSessionId=${sessionId}`,
  ]);
  assert.deepEqual(calls[3].body, { expectedSessionId: sessionId, expectedRevision: revision, name: 'DP200-B' });
  await assert.rejects(api.saveDp200BluetoothName(sessionId, revision, 'DP200-C'), /版本/);
  await assert.rejects(api.saveDp200BluetoothName(sessionId, next, 'DP200-B'), /没有变化/);
  for (const bad of ['', ' ', 'A'.repeat(20), ' DP200', 'DP200 ', '中文', 'DP\n200', 'DP\t200'])
    await assert.rejects(api.saveDp200BluetoothName(sessionId, next, bad), /ASCII/);
  for (const bad of ['', 'k'.repeat(31), 'nonhex'])
    await assert.rejects(api.saveDp200BluetoothName(sessionId, bad, 'DP200-C'), /ASCII/);
  for (const bad of ['none', '']) await assert.rejects(api.readDp200BluetoothName(bad), /会话/);
  assert.equal(calls.length, 5, 'invalid names and revisions never reach the transport');
});

test('bluetooth name save rejects unconfirmed or mismatched readback and consumes its baseline', async () => {
  for (const replies of [
    [state, { ...operation, name: 'DP200-B', outcome: 'pending' }],
    [state, { ...operation, name: 'DP200-B' }, { ...nameRead, revision: next, name: 'DP200-C' }],
  ]) {
    const { api, calls } = fixture(state, nameRead, ...replies);
    await api.readDp200BluetoothName(sessionId);
    await assert.rejects(api.saveDp200BluetoothName(sessionId, revision, 'DP200-B'), /未确认/);
    await assert.rejects(api.saveDp200BluetoothName(sessionId, revision, 'DP200-B'), /版本/);
    assert.equal(calls.length, 2 + replies.length);
    assert.equal(calls.filter(call => call.route.startsWith('PUT')).length, 1);
  }
  for (const bad of [{ sessionId: next, revision, name: 'DP200' }, { sessionId, revision: 'bad', name: 'DP200' },
    { sessionId, revision, name: 5 }, { sessionId, revision, name: 'DP200', extra: true }]) {
    const { api, calls } = fixture(state, bad);
    await assert.rejects(api.readDp200BluetoothName(sessionId));
    assert.equal(calls.length, 2);
  }
});

test('isolated preload to IPC exposes new operations with idempotency keys on writes only', async () => {
  const detailsSnapshot = { sessionId, details };
  const saved = { sessionId, revision: next, name: 'DP200-B' };
  const { api, requests } = ipc(
    state, presets,
    state, { ...operation, activeIndex: 2, groups }, selected,
    state, operation,
    state, detailsSnapshot,
    state, nameRead,
    state, { ...operation, name: 'DP200-B' }, saved,
  );
  assert.deepEqual(await api.readDp200Presets(sessionId), presets);
  assert.deepEqual(await api.selectDp200Preset(sessionId, revision, 2), selected);
  assert.deepEqual(await api.clearDp200Statistics(sessionId),
    { ok: true, message: '设备已确认清除统计。', commandSent: true });
  assert.deepEqual(await api.readDp200Details(sessionId), detailsSnapshot);
  assert.deepEqual(await api.readDp200BluetoothName(sessionId), nameRead);
  assert.deepEqual(await api.saveDp200BluetoothName(sessionId, revision, 'DP200-B'), saved);
  assert.deepEqual(requests.map(r => r.route), [
    getState, getPresets, getState, 'POST /api/v1/dp200/presets/2/select', getPresets,
    getState, 'POST /api/v1/dp200/statistics/clear',
    getState, `GET /api/v1/dp200/details?expectedSessionId=${sessionId}`,
    getState, `GET /api/v1/dp200/bluetooth-name?expectedSessionId=${sessionId}`,
    getState, 'PUT /api/v1/dp200/bluetooth-name',
    `GET /api/v1/dp200/bluetooth-name?expectedSessionId=${sessionId}`,
  ]);
  const writes = requests.filter(r => r.method !== 'GET');
  assert.deepEqual(writes.map(r => JSON.parse(r.body)), [
    { expectedSessionId: sessionId, expectedRevision: revision },
    { expectedSessionId: sessionId },
    { expectedSessionId: sessionId, expectedRevision: revision, name: 'DP200-B' },
  ]);
  const keys = writes.map(r => r.headers.get('Idempotency-Key'));
  assert.equal(new Set(keys).size, 3);
  for (const key of keys) assert.match(key, /^[0-9a-f]{32}$/);
  for (const r of requests.filter(r => r.method === 'GET')) assert.equal(r.headers.get('Idempotency-Key'), null);
});

test('new IPC handlers enforce trusted frames and argument count before transport', async () => {
  const { handlers, event, requests } = ipc();
  for (const [name, args] of [
    ['selectDp200Preset', [sessionId, revision, 2, 'extra']],
    ['clearDp200Statistics', [sessionId, 'extra']],
    ['readDp200Details', []],
    ['readDp200BluetoothName', []],
    ['saveDp200BluetoothName', [sessionId, revision]],
  ]) {
    const reply = await handlers.get(shared.IPC_CHANNELS[name])(event, ...args);
    assert.equal(reply.ok, false);
    assert.match(reply.message, /参数数量/);
    assert.throws(() => handlers.get(shared.IPC_CHANNELS[name])({ ...event, senderFrame: { ...event.senderFrame } }, ...args), /不受信任/);
  }
  assert.equal(requests.length, 0);
});

test('unsupported transport feature maps to a fixed USB HID hint without leaking transport details', async () => {
  const { api, requests } = ipc(state, initial, state,
    { status: 409, body: { code: 'unsupported_feature', message: 'http://127.0.0.1/private offline-only' } });
  await api.readDp200Settings(sessionId);
  await assert.rejects(api.saveDp200Settings(sessionId, revision, patch), error => {
    assert.match(error.message, /USB HID/);
    assert.doesNotMatch(error.message, /http|offline-only|127\.0|Error invoking/);
    return true;
  });
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1);
});

test('host busy conflict during connect maps to a friendly retry message without IPC wrapper text', async () => {
  const { api, requests } = ipc(state,
    { status: 409, body: { code: 'busy', message: 'Another UI/API operation is in progress.' } });
  await assert.rejects(api.connectDevice('0F1D00000000'), error => {
    assert.equal(error.message, '宿主正忙：另一项界面或 API 操作正在进行中，请稍候重试。');
    assert.doesNotMatch(error.message, /invoking remote|Another UI\/API/);
    return true;
  });
  assert.deepEqual(requests.map(r => r.route), [getState, 'POST /api/v1/ble/connect']);
});
