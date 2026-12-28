// Test-only main-process side effect. Import BEFORE the packaged Studio main module.
import { app, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Fail synchronously before production main can start a host. Never fall back to another SDK.
assert.ok(app.isPackaged && process.argv.includes('--fake-ble-test'));
assert.ok(!process.argv.includes('--no-hardware') && !process.env.PSS_BACKEND_EXE && !process.env.ELECTRON_RENDERER_URL);
const home = realpathSync(process.env.TEMP);
assert.match(basename(home), /^pss-electron-smoke-[a-zA-Z0-9]{6}$/, 'Expected fresh smoke-test TEMP');
assert.equal(process.env.LOCALAPPDATA, process.env.TEMP, 'LOCALAPPDATA must be the disposable TEMP');
assert.equal(realpathSync(process.env.LOCALAPPDATA), home);
const profile = realpathSync(process.env.APPDATA);
const backend = realpathSync(join(process.resourcesPath, 'backend'));
function isolated(path) {
  const rel = relative(home, path);
  assert.ok(rel && !isAbsolute(rel) && rel.split(sep)[0] !== '..', 'Expected disposable TEMP child');
}
isolated(profile);
isolated(backend);
assert.equal(realpathSync(process.cwd()), backend, 'Launch Electron with cwd=resources/backend');
const marker = 'fake-abi-1';
const dll = join(backend, 'AtkDpNative.dll');
assert.equal(realpathSync(dll), dll);
assert.ok(readFileSync(dll).includes(marker), 'Refusing non-fixture SDK');
const exe = join(backend, 'PowerSupplyStudio.exe');
assert.equal(realpathSync(exe), exe);
const host = readFileSync(exe);
assert.ok(['PSS_ELECTRON_TOOL_REPLY', 'AtkDpNative.dll', 'atk_dp_monitor_read'].every(s => host.includes(s)), 'Expected Rust host');
const report = join(home, 'result.json');
assert.ok(!existsSync(report));
for (const name of ['events.txt', 'slow-presets', 'silent', 'recover', 'down']) assert.ok(!existsSync(join(backend, name)), 'Reused fixture: ' + name);
// Never reuse an existing profile (including a junction), even inside a test copy.
assert.ok(!existsSync(join(home, 'PowerSupplyStudio-Rust')));
const legacy = join(home, 'PowerSupplyStudio');
mkdirSync(legacy);
assert.equal(realpathSync(legacy), legacy);
function fixture(name, data) {
  const path = join(legacy, name);
  const bytes = Buffer.from('\uFEFF' + JSON.stringify(data));
  writeFileSync(path, bytes, { flag: 'wx' });
  const modified = statSync(path, { bigint: true }).mtimeNs;
  return () => {
    assert.equal(realpathSync(path), path);
    assert.equal(statSync(path, { bigint: true }).mtimeNs, modified, name + ' was rewritten');
    assert.deepEqual(readFileSync(path), bytes, name + ' changed');
  };
}
const checkSettingsFile = fixture('settings.json', { CaptureRules: 'invalid', MeterIndex: 12, Presets: [
  { Name: '  ', Voltage: 12, Current: 2, Enabled: true },
  { Name: '超压', Voltage: 31, Current: 3, Enabled: true },
  { Name: '正常', Voltage: 7.5, Current: 0.25, Enabled: true },
  { Name: '负电流', Voltage: 9, Current: -1, Enabled: true },
] });
const checkSequenceFile = fixture('sequence.json', { Loop: true, LoopCount: 3, OutputOffAtEnd: true, Steps: [
  { Name: '旧版起点', Voltage: 5.5, Current: null, Output: true, DwellSeconds: 0.25 },
  { Name: null, Current: 0.3, DwellSeconds: 1 },
] });
writeFileSync(join(backend, 'slow-presets'), '', { flag: 'wx' });
app.setPath('userData', profile);

const windows = [];
const navigation = [];
const slowPresets = { requests: 0, states: [], samples: [] };
let finished = false, visible = false, restore;
function finish(summary) {
  if (finished) return;
  finished = true;
  clearTimeout(restore);
  visible ||= windows.some(w => !w.isDestroyed() && w.isVisible());
  writeFileSync(report, JSON.stringify({ ...summary, slowPresets, navigation, windows: windows.length, visible }), { flag: 'wx' });
  app.quit();
}
const fail = error => finish({ error: error.message || String(error) });
setTimeout(() => fail(Error('Fake BLE UI timeout')), 60000).unref();
function events() {
  const lines = readFileSync(join(backend, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(lines.slice(0, 5), [marker, 'scan', 'scan-close', 'open', 'start']);
  assert.equal(lines.filter(x => x === 'open').length, 1, 'Unexpected reconnect');
  assert.ok(!lines.some(x => x.startsWith('unexpected:')), 'Unexpected fixture operation');
  return lines;
}
function inject(name) {
  assert.ok(!finished && ['silent', 'recover', 'down'].includes(name));
  assert.equal(realpathSync(process.cwd()), backend);
  assert.ok(!events().includes('close'), 'Session closed before ' + name);
  writeFileSync(join(backend, name), '', { flag: 'wx' });
}
async function until(test, description, limit = 8000) {
  const start = performance.now();
  do {
    assert.ok(!finished);
    const value = await test();
    if (value) return value;
    await delay(75);
  } while (performance.now() - start < limit);
  throw Error('Timed out: ' + description);
}

// Observe the renderer's IPC, never advance the shared sample cursor ourselves.
let reads = 0, wave, epoch;
// Automatic preset loading may race the first state in check(). Observe from IPC
// registration, but exclude replies flushed after the last SDK sleep.
let presetSnapshot;
function currentGroup() {
  if (!slowPresets.requests || presetSnapshot) return;
  const trace = events();
  if (!trace.includes('presets-done')) return trace.findLast(x => x.startsWith('group:'));
}
const handle = ipcMain.handle;
let imports = 0, actions = 0;
const watched = new Set(['pss:read-dp200-presets', 'pss:get-state', 'pss:get-wave-block', 'pss:read-managed-sequence', 'pss:action']);
ipcMain.handle = function (channel, listener) {
  if (!watched.delete(channel)) return handle.call(this, channel, listener);
  if (!watched.size) ipcMain.handle = handle;
  return handle.call(this, channel, async (event, ...args) => {
    if (event.sender !== windows[0]?.webContents || finished) return listener(event, ...args);
    if (channel === 'pss:read-managed-sequence' || channel === 'pss:action') {
      if (channel === 'pss:read-managed-sequence') imports++;
      else actions++;
      return listener(event, ...args);
    }
    const start = performance.now();
    if (channel === 'pss:read-dp200-presets') {
      slowPresets.requests++;
      const reply = await listener(event, ...args);
      slowPresets.durationMs = Math.round(performance.now() - start);
      if (!reply.ok) fail(Error('Slow preset read failed: ' + reply.message));
      presetSnapshot = reply.snapshot;
      return reply;
    }
    if (channel === 'pss:get-state') {
      const group = currentGroup();
      try {
        const state = await listener(event, ...args);
        if (group) {
          const latencyMs = Math.round(performance.now() - start);
          assert.ok(latencyMs < 2000, 'GET state blocked for ' + latencyMs + ' ms');
          const at = currentGroup();
          if (at) slowPresets.states.push({ group: at, latencyMs, sessionId: state.sessionId,
            mode: state.connection.mode, bridge: state.connection.hostBridge, telemetry: state.hasTelemetry });
        }
        return state;
      } catch (error) {
        if (group) fail(Error('GET state during ' + group + ' after ' + Math.round(performance.now() - start) + ' ms: ' + error.message));
        throw error;
      }
    }
    const duringSweep = currentGroup();
    const read = ++reads;
    const batch = await listener(event, ...args);
    if (event.sender === windows[0]?.webContents && !finished) {
      if (epoch && epoch !== batch.epoch) fail(Error('Renderer sample epoch changed'));
      if (batch.count) {
        wave = { read, epoch: batch.epoch, sequence: batch.nextCursor - 1,
          workSeconds: Math.floor(batch.rows[8 * batch.count - 1] / 8) };
        const group = duringSweep && currentGroup();
        const prior = slowPresets.samples.at(-1);
        if (group && group !== prior?.group && (!prior || wave.sequence > prior.sequence))
          slowPresets.samples.push({ group, ...wave });
      }
    }
    return batch;
  });
};

async function check(main) {
  const run = js => main.webContents.executeJavaScript(js);
  const state = () => run('window.pss.getState()');
  const logs = () => run('window.pss.getLogs()');
  const topbar = () => run('document.querySelector(".topbar-link-state")?.innerText.trim()');
  assert.equal(main.webContents.getURL(), 'pss://app/index.html');
  const first = await until(async () => {
    const s = await state();
    return s.connection.hostBridge === 'ready' && s.hasTelemetry && s;
  }, 'automatic fixture connection', 15000);
  assert.equal(first.rustTools, true);
  assert.equal(first.rustMigration, 6);
  assert.equal(first.compactWave, true);
  assert.equal(first.connection.deviceName, 'DP200');
  assert.equal(first.maskedSerial, '****FAKE');
  const { sessionId } = first;
  assert.match(sessionId, /^[a-f0-9]{32}$/);
  function same(s) {
    assert.equal(s.sessionId, sessionId, 'Detached or switched session');
    assert.equal(s.connection.mode, 'connected');
    assert.equal(s.connection.hostBridge, 'ready');
    assert.equal(s.sourceKind, 'hardware');
    assert.equal(s.transport, 'BLE');
  }
  function healthy(s) {
    same(s);
    assert.equal(s.hasTelemetry, true);
    assert.equal(s.outputEnabled, false);
    assert.equal(s.controlSurface, 'dp200-dedicated-edit');
  }
  healthy(first);
  const pages = [['仪表盘', '.dashboard-view'], ['波形', '.scope-page'], ['触发', '.trigger-page'],
    ['自动化', '.au-page'], ['设备', '.device-hero'], ['系统', '.system-grid']];
  async function mount(index) {
    const [label, content] = pages[index];
    const button = '.primary-nav button[title="' + label + '"]';
    await until(() => run('!!document.querySelector(' + JSON.stringify(button) + ')'), label);
    await run('document.querySelector(' + JSON.stringify(button) + ').click()');
    await until(() => run('!!document.querySelector(' + JSON.stringify(button + '[aria-current="page"]') + ') && ' +
      '!!document.querySelector(' + JSON.stringify('.workspace-scroll ' + content) + ')'), label + ' mounted');
    return label;
  }
  async function visit(index) {
    const label = await mount(index);
    const before = reads, seq = wave?.sequence ?? -1;
    const current = await until(async () => {
      healthy(await state());
      return wave && wave.read > before && wave.sequence > seq && wave;
    }, label + ': new renderer samples');
    assert.ok(current.epoch);
    epoch ??= current.epoch;
    assert.equal(current.epoch, epoch);
    await until(async () => (await topbar()) === 'DP200', label + ': connected topbar');
    navigation.push({ page: label, sequence: current.sequence });
  }
  for (const index of [0, 1, 2, 3, 4, 5, 4, 3, 2, 1, 0, 4]) await visit(index);

  function checkDeviceReads(trace = events()) {
    assert.equal(slowPresets.requests, 1, 'Unexpected renderer preset reload');
    assert.deepEqual(trace.filter(x => x.startsWith('group:')), Array.from({ length: 10 }, (_, i) => 'group:' + i));
    assert.equal(trace.filter(x => x === 'settings').length, 1, 'Unexpected repeat settings read');
    assert.equal(trace.filter(x => x === 'preset').length, 10, 'Unexpected repeat preset load');
  }
  await until(() => presetSnapshot, 'automatic slow preset snapshot', 15000);
  checkDeviceReads();
  assert.ok(events().includes('presets-done') && slowPresets.durationMs >= 3400, 'Incomplete slow SDK sweep');
  assert.equal(presetSnapshot.sessionId, sessionId);
  assert.equal(presetSnapshot.groups.length, 10);
  assert.ok(new Set(slowPresets.states.map(s => s.group)).size >= 2, 'Missing GET state progress during slow presets');
  for (const s of slowPresets.states) {
    assert.equal(s.sessionId, sessionId);
    assert.equal(s.mode, 'connected');
    assert.equal(s.bridge, 'ready');
    assert.equal(s.telemetry, true);
  }
  assert.ok(slowPresets.samples.length >= 3, 'Missing fresh renderer batches during slow presets');
  for (const sample of slowPresets.samples) assert.equal(sample.epoch, epoch);
  const sampleEpoch = epoch;
  // Restore on a main-process timer independent of blocked host reads.
  inject('silent');
  const start = performance.now();
  let silentMs, stale, staleChecks = 0;
  restore = setTimeout(() => {
    try {
      inject('recover');
      silentMs = Math.round(performance.now() - start);
    } catch (error) { fail(error); }
  }, 7800);
  const stalePages = [0, 4];
  function checkStale(s) {
    same(s);
    assert.equal(s.hasTelemetry, false);
    assert.equal(s.canControl, false);
    assert.equal(s.outputEnabled, null);
    assert.equal(s.controlSurface, 'none');
    assert.match(s.connection.detail, /仪表数据暂不可用/);
    staleChecks++;
  }
  while (silentMs === undefined && !finished) {
    const s = await state();
    same(s);
    if (silentMs !== undefined) break;
    if (!s.hasTelemetry || staleChecks) {
      checkStale(s);
      const label = await topbar();
      if (label === 'DP200 · 等待数据' && silentMs === undefined) {
        stale ??= { topbar: label, detail: s.connection.detail, hasTelemetry: s.hasTelemetry,
          outputEnabled: s.outputEnabled, canControl: s.canControl, controlSurface: s.controlSurface };
        // Do not request samples or wait for a new sequence while the SDK is silent.
        while (stalePages.length) {
          const page = await mount(stalePages.shift());
          checkStale(await state());
          assert.equal(await topbar(), label, page + ': waiting topbar');
          if (page === '仪表盘') {
            const dashboard = await run('document.querySelector(".dashboard-view")?.innerText');
            assert.match(dashboard, /输出状态未知/);
            assert.match(dashboard, /故障状态未知/);
            assert.match(dashboard, /等待仪表/);
            assert.equal(await run('!!document.querySelector(".dashboard-view .switch-control")'), false);
          }
          assert.equal(silentMs, undefined, page + ': recovery preceded stale navigation');
          assert.equal(wave.epoch, sampleEpoch);
          checkDeviceReads();
          navigation.push({ page, stale: true, topbar: label, epoch: wave.epoch, ms: Math.round(performance.now() - start) });
        }
      }
    }
    await delay(80);
  }
  assert.ok(stale, 'Missing stale state or DP200 · 等待数据 topbar during silence');
  assert.equal(stalePages.length, 0);
  const before = reads, seq = wave.sequence;
  const recovered = await until(async () => {
    const s = await state();
    same(s);
    if (!s.hasTelemetry || wave.read <= before || wave.sequence <= seq || !(wave.workSeconds >= 2000000)) return false;
    healthy(s);
    assert.equal(wave.epoch, sampleEpoch, 'Sample epoch changed on recovery');
    assert.doesNotMatch(s.connection.detail ?? '', /仪表数据暂不可用/);
    const label = await topbar();
    return label === 'DP200' && { topbar: label, sequence: wave.sequence, workSeconds: wave.workSeconds };
  }, 'fresh tagged monitor samples and restored topbar');
  await visit(0);
  const messages = (await logs()).map(x => x.message);
  const timeout = messages.find(m => /SDK -3\b/.test(m) && m.includes('超时'));
  const recovery = messages.find(m => m.includes('监控数据已恢复'));
  assert.ok(timeout && recovery, 'Missing SDK -3 timeout or recovery log');
  assert.ok(!messages.some(m => /设备失联|会话已结束/.test(m)), 'False disconnect during silence');
  checkDeviceReads();
  epoch = undefined; // Only the deliberate -4 may reset the sample epoch.
  inject('down');
  const cut = performance.now();
  await until(async () => {
    const s = await state();
    if (s.connection.mode !== 'disconnected') return false;
    assert.equal(s.connection.hostBridge, 'ready');
    assert.equal(s.sourceKind, 'none');
    assert.equal(s.sessionId, null);
    assert.equal(s.canControl, false);
    assert.equal(s.hasTelemetry, false);
    assert.equal(s.outputEnabled, null);
    assert.equal(s.controlSurface, 'none');
    return true;
  }, 'SDK -4 disconnect');
  const downMs = Math.round(performance.now() - cut);
  await until(() => run('!document.querySelector(".topbar-link-connected") && !document.querySelector(".topbar-link-state")?.innerText.includes("DP200")'), 'disconnected topbar');
  const final = (await logs()).map(x => x.message);
  const disconnect = final.find(m => m.includes('设备失联') && /SDK -4\b/.test(m));
  assert.ok(disconnect && final.includes('会话已结束'), 'Missing SDK -4 or session end log');
  const trace = await until(() => {
    const lines = events();
    return lines.at(-1) === 'close' && lines;
  }, 'fixture handle closed');
  for (const name of ['silent', 'probe-timeout', 'down', 'stop']) assert.ok(trace.includes(name), name);
  checkDeviceReads(trace);

  // Only after the deliberate disconnect: these are local presets, not SDK groups.
  const { presets } = await run('window.pss.getSettings()');
  assert.equal(presets.length, 10);
  assert.deepEqual(presets.slice(0, 4), [
    { index: 0, name: '预设 1', voltage: 12, current: 2, enabled: true },
    { index: 1, name: '超压', voltage: 5, current: 3, enabled: false },
    { index: 2, name: '正常', voltage: 7.5, current: 0.25, enabled: true },
    { index: 3, name: '负电流', voltage: 9, current: 1, enabled: false },
  ]);
  assert.ok(final.some(m => m.includes('已修复旧版快捷预设 [1, 2, 4]')));
  assert.ok(final.some(m => m.includes('旧版设置无效：仪表刷新、触发规则')));

  const automation = () => run('window.pss.getAutomation()');
  const library = () => run('localStorage.getItem("pss.automation.library.v1")');
  const original = await automation();
  assert.equal(original.isRunning, false);
  assert.deepEqual(original.programs.sequence.groups[0].steps, []);
  assert.equal(await library(), null);
  const priorActions = actions;
  await mount(3);
  const importButton = '[...document.querySelectorAll(".au-library button")].find(b => b.textContent.trim() === "读取旧版序列")';
  await until(() => run(importButton + '?.matches(":enabled")'), 'enabled prior sequence import button');
  assert.equal(imports, 0, 'Legacy sequence read without explicit request');
  assert.equal(await run('document.querySelectorAll(".au-step").length'), 0);
  await run(importButton + '.click()');
  await until(() => run('document.querySelector(".au-editor [role=status]")?.textContent.includes("已读入草稿，未保存或运行")'), 'draft-only import');
  assert.deepEqual(await run(`({
    summary: document.querySelector('.au-tabs small').textContent,
    loop: document.querySelector('.au-options input[type=checkbox]').checked,
    steps: [...document.querySelectorAll('.au-step')].map(row => [...row.querySelectorAll('input, select')].map(el => el.value)),
    runDisabled: document.querySelector('.au-control .button-primary').disabled,
  })`), {
    summary: '1 组 · 展开 6 步', loop: true, runDisabled: true,
    steps: [['旧版起点', '5.5', '', 'true', '0.25'], ['步骤', '', '0.3', 'null', '1']],
  });
  assert.equal(imports, 1);
  assert.equal(await library(), null, 'Draft saved into local library');
  assert.deepEqual(await automation(), original, 'Host automation changed during draft import');
  assert.equal((await state()).connection.mode, 'disconnected');
  assert.equal(actions, priorActions, 'Unexpected host action during draft import');
  assert.deepEqual(events(), trace, 'Unexpected SDK activity during draft import');
  checkSettingsFile();
  checkSequenceFile();
  return { ok: true, sessionId, epoch: sampleEpoch, silentMs, staleChecks, stale, recovered, downMs,
    legacy: { repaired: [1, 2, 4], draftImports: imports, originalFilesIntact: true },
    reasons: { timeout, recovery, disconnect }, events: trace };
}

app.on('browser-window-created', (_event, window) => {
  window.show = window.showInactive = () => {};
  window.on('show', () => { visible = true; window.hide(); fail(Error('Unexpected visible window')); });
  windows.push(window);
  if (windows.length !== 1) return fail(Error('Unexpected additional window'));
  window.webContents.once('did-finish-load', () => check(window).then(finish, fail));
});
