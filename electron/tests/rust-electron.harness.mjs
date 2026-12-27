// Test-only Electron main entry. Never included in a production ASAR.
import { app, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.ok(process.argv.includes('--no-hardware'));
assert.ok(process.env.PSS_OFFLINE_RUNTIME_DIR);
assert.ok(!existsSync(join(process.resourcesPath, 'backend/AtkDpNative.dll')));
app.setPath('userData', process.env.APPDATA);
const windows = [];
// Observe the renderer's own reads. A second getSamples consumer would advance
// the shared bridge cursor and could mask a stopped renderer poll loop.
let reads = 0;
let wave;
const handle = ipcMain.handle;
ipcMain.handle = function (channel, listener) {
  if (channel !== 'pss:get-samples') return handle.call(this, channel, listener);
  ipcMain.handle = handle;
  return handle.call(this, channel, async (event, ...args) => {
    const read = ++reads;
    const batch = await listener(event, ...args);
    if (event.sender === windows[0]?.webContents && batch.samples.length) {
      wave = { read, epoch: batch.epoch, sequence: batch.samples.at(-1).sequence };
    }
    return batch;
  });
};
let finished = false;
function finish(summary) {
  if (finished) return;
  finished = true;
  writeFileSync(join(process.env.TEMP, 'result.json'), JSON.stringify({ ...summary, windows: windows.length, visible: windows.some(w => w.isVisible()) }));
  app.quit();
}
setTimeout(() => finish({ error: 'Timed out waiting for isolated Electron windows' }), 30000).unref();
async function until(check, description) {
  for (let n = 0; n < 100; n++) {
    const value = await check();
    if (value) return value;
    await delay(80);
  }
  throw new Error('Timed out: ' + description);
}
async function checkNavigation(run, sessionId) {
  const route = [
    ['仪表盘', '.dashboard-view'], ['波形', '.scope-page'], ['触发', '.trigger-page'],
    ['自动化', '.au-page'], ['设备', '.device-hero'], ['系统', '.system-grid'],
    ['仪表盘', '.dashboard-view'],
  ];
  const checkpoints = [];
  let previous;
  for (const [label, content] of route) {
    const button = '.primary-nav button[title="' + label + '"]';
    if (previous) await run('document.querySelector(' + JSON.stringify(button) + ').click()');
    await until(() => run(
      '!!document.querySelector(' + JSON.stringify(button + '[aria-current="page"]') + ') && ' +
      '!!document.querySelector(' + JSON.stringify('.workspace-scroll ' + content) + ')'
    ), label + ' mounted');
    const before = reads;
    const current = await until(async () => {
      const state = await run('window.pss.getState()');
      assert.equal(state.sessionId, sessionId, label + ': session changed');
      assert.equal(state.sourceKind, 'simulation', label);
      assert.equal(state.connection.mode, 'connected', label);
      if (!state.hasTelemetry || !wave || wave.read <= before) return false;
      if (previous) assert.equal(wave.epoch, previous.epoch, label + ': sample epoch changed');
      return wave.sequence > (previous?.sequence ?? -1) && wave;
    }, label + ': new renderer samples');
    await until(() => run('!!document.querySelector(".topbar-link-connected")'), label + ' connected');
    checkpoints.push({ page: label, sequence: current.sequence });
    previous = current;
  }
  return checkpoints;
}
async function check(main) {
  const run = js => main.webContents.executeJavaScript(js);
  assert.equal(main.webContents.getURL(), 'pss://app/index.html');
  await until(() => run('document.body.innerText.trim().length > 40'), 'main renderer');
  const initial = await until(async () => {
    const s = await run('window.pss.getState()');
    return s.connection.hostBridge === 'ready' && s;
  }, 'Rust bootstrap');
  assert.equal(initial.rustTools, true);
  assert.equal(initial.sourceKind, 'none');
  assert.equal(initial.isScanning, false);
  assert.equal((await run('window.pss.startSimulation()')).ok, true);
  const sim = await run('window.pss.getState()');
  assert.equal(sim.sourceKind, 'simulation');
  assert.match(sim.sessionId, /^[a-f0-9]{32}$/);
  const sid = JSON.stringify(sim.sessionId);
  assert.equal((await run('window.pss.setSimulationLoad(' + sid + ', 1, 4.25)')).ok, true);
  assert.equal((await run('window.pss.getState()')).simulationLoad.ohms, 4.25);
  assert.equal((await run('window.pss.getSettings()')).presets.length, 10);
  assert.ok((await run('window.pss.getTriggerConfig()')).conditions.length > 0);
  const navigation = await checkNavigation(run, sim.sessionId);
  assert.equal((await run('window.pss.openDiagnostics()')).ok, true);
  const diag = await until(() => windows.find(w => w !== main && !w.webContents.isLoading() && w.webContents.getURL() === 'pss://app/diagnostics.html'), 'diagnostic window');
  const snapshot = await diag.webContents.executeJavaScript("window.diag.command('snapshot')");
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.snapshot.sessionId, sim.sessionId);
  assert.equal(snapshot.snapshot.supportsGatt, false);
  assert.equal(snapshot.snapshot.supportsRawFrames, false);
  await until(() => diag.webContents.executeJavaScript("document.body.innerText.includes('官方 SDK')"), 'SDK capability display');
  const latest = await run('window.pss.getLatest()');
  assert.equal(latest.outputOn, false);
  assert.equal(latest.voltageV, 0);
  assert.equal((await run('window.pss.stopSimulation(' + sid + ')')).ok, true);
  assert.equal((await run('window.pss.getState()')).sourceKind, 'none');
  assert.equal((await run('window.pss.clearHostLogs()')).ok, true);
  return { diagnostics: true, tools: true, navigation };
}
app.on('browser-window-created', (_event, window) => {
  // The production code calls show() once ready; keep only this disposable copy hidden.
  window.show = () => {};
  windows.push(window);
  if (windows.length === 1) window.webContents.once('did-finish-load', () => {
    check(window).then(finish, error => finish({ error: String(error.message) }));
  });
});
