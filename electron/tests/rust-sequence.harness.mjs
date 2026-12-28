// Real packaged Electron renderer, preload and Rust engine. No real device SDK,
// current-user storage, live credentials, or replacement IPC responses.
import { app, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = realpathSync(process.env.TEMP);
const profile = join(home, 'profile'), backend = join(home, 'app/resources/backend');
const scenario = process.env.PSS_SEQUENCE_CASE;
assert.ok(app.isPackaged && process.argv.includes('--fake-ble-test'));
assert.match(basename(home), /^pss-electron-smoke-[a-zA-Z0-9]{6}$/);
assert.ok(!process.env.PSS_BACKEND_EXE && !process.env.ELECTRON_RENDERER_URL && !process.env.DP200_API_TOKEN);
for (const key of ['LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TMP']) assert.equal(realpathSync(process.env[key]), home);
assert.equal(realpathSync(process.env.APPDATA), profile);
assert.equal(realpathSync(process.cwd()), backend);
assert.equal(realpathSync(join(process.resourcesPath, 'backend')), backend);
assert.deepEqual(readdirSync(backend).sort(), ['AtkDpNative.dll', 'PowerSupplyStudio.exe']);
const dll = join(backend, 'AtkDpNative.dll');
assert.equal(realpathSync(dll), dll);
assert.ok(readFileSync(dll).includes('sequence-fixture-abi1'), 'Refusing non-test DLL');
assert.match(scenario, /^(clean|stay|read-old|read-busy|read-stuck|read-conflict|read-protection|ack-timeout|restore-stale)$/);
for (const path of ['PowerSupplyStudio', 'PowerSupplyStudio-Rust', 'result.json']) assert.ok(!existsSync(join(home, path)));
mkdirSync(join(home, 'PowerSupplyStudio'));
writeFileSync(join(home, 'PowerSupplyStudio/settings.json'), JSON.stringify({ MeterIndex: 0, WaveIndex: 2 }), { flag: 'wx' });
writeFileSync(join(backend, scenario), '', { flag: 'wx' });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const summary = { scenario, windows: 0, visible: false, actions: [], switched: false, waves: 0 };
const report = join(home, 'result.json');
const trace = () => readFileSync(join(backend, 'events.txt'), 'utf8').trim().split(/\r?\n/);
let phase = 'loading', finished = false;
function finish(ok) {
  if (finished) return;
  finished = true;
  writeFileSync(report, JSON.stringify({ ...summary, ok, error: ok ? undefined : phase }), { flag: 'wx' });
  app.quit();
}
const fail = () => finish(false);
setTimeout(fail, 48000).unref();
const handle = ipcMain.handle;
ipcMain.handle = function (channel, handler) {
  if (channel === 'pss:action') return handle.call(this, channel, (event, action) => {
    summary.actions.push(action.type);
    assert.deepEqual(summary.actions, ['run-automation']);
    assert.equal(action.program, 'sequence');
    return handler(event, action);
  });
  if (channel === 'pss:get-wave-block') return handle.call(this, channel, async (...args) => {
    const page = await handler(...args);
    if (summary.switched && page.count) summary.waves += page.count;
    return page;
  });
  return handle.call(this, channel, handler);
};
async function until(check, timeout = 9000) {
  const end = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (performance.now() < end);
  throw Error(phase);
}
async function exercise(main) {
  const run = script => main.webContents.executeJavaScript(script);
  assert.equal(main.webContents.getURL(), 'pss://app/index.html');
  const state = () => run('window.pss.getState()');
  const events = () => run('window.pss.getAutomation(true)');
  const select = async (name, content) => {
    const selector = JSON.stringify('.primary-nav button[title="' + name + '"]');
    await run('document.querySelector(' + selector + ').click()');
    await until(() => run('!!document.querySelector(' + JSON.stringify('.workspace-scroll ' + content) + ')'));
  };
  phase = 'isolated fixture startup';
  const first = await until(async () => {
    const s = await state();
    return s.hasTelemetry && s.maskedSerial === '****FAKE' && trace().filter(x => x === 'preset').length === 10 && s;
  });
  assert.equal(first.transport, 'BLE');
  assert.equal(first.outputEnabled, true);
  assert.equal(first.setpoint.voltageV, 24);
  assert.equal(first.setpoint.currentLimitA, 2);
  phase = 'sequence draft';
  const sequence = { loop: true, loopCount: 5, outputOffAtEnd: false, groups: [
    { name: '模拟台架', repeatCount: 1, steps: [24, 23].map(voltage => ({ name: '测试点', voltage,
      current: null, output: null, dwellSeconds: 1 })) },
  ] };
  const library = { version: 1, last: 'sequence', saved: { sequence }, files: [] };
  await run('localStorage.setItem("pss.automation.library.v1", ' + JSON.stringify(JSON.stringify(library)) + ')');
  await select('自动化', '.au-page');
  const button = 'document.querySelector(".au-control .button-primary")';
  await until(() => run(button + '?.matches(":enabled") && document.querySelector(".au-tabs small")?.textContent.includes("10 步")'));
  phase = 'run once';
  await run(button + '.click()');
  await until(async () => (await state()).isAutomationRunning && trace().includes('set:23'));
  phase = 'page change while running';
  if (scenario !== 'stay') {
    await select('波形', '.scope-page');
    summary.switched = true;
  }
  phase = 'waiting for terminal event';
  const a = await until(async () => { const a = await events(); return !a.isRunning && a; }, 18000);
  // Allow the monitor to produce fresh frames after any failed command.
  await delay(1100);
  const last = await state();
  const calls = trace();
  const confirmed = a.events.filter(e => e.message.startsWith('序列 '));
  Object.assign(summary, { confirmed: confirmed.length, lastEvent: a.events.at(-1)?.message, status: a.status,
    fault: last.fault?.code, output: last.outputEnabled, voltage: last.setpoint?.voltageV,
    writes: calls.filter(x => x.startsWith('set:')).length, reads: calls.filter(x => x.startsWith('read:')) });
  phase = 'session and controls';
  assert.equal(last.sessionId, first.sessionId);
  assert.equal(last.connection.mode, 'connected');
  assert.equal(last.hasTelemetry, true);
  assert.equal(last.outputEnabled, true);
  assert.equal(last.setpoint.currentLimitA, 2);
  assert.deepEqual(summary.actions, ['run-automation']);
  if (summary.switched) assert.ok(summary.waves > 200);
  await select('仪表盘', '.dashboard-view');
  phase = 'dashboard result';
  if (['clean', 'stay', 'read-old', 'read-busy'].includes(scenario)) {
    assert.equal(a.status, '已完成');
    assert.equal(summary.confirmed, 10);
    assert.equal(summary.writes, 10); // Step 1 matches the baseline; the last write restores 24 V.
    assert.ok(!last.fault.active && last.setpoint.voltageV === 24);
    if (scenario.startsWith('read-')) {
      assert.deepEqual(summary.reads.slice(0, 2), [scenario === 'read-old' ? 'read:prior' : 'read:-7', 'read:current']);
      assert.match(confirmed[5].message, /只读复核/);
    }
  } else {
    const restoring = scenario === 'restore-stale';
    assert.equal(summary.writes, restoring ? 10 : 5);
    assert.equal(summary.confirmed, restoring ? 10 : 5);
    assert.ok(last.fault.active && last.controlSurface === 'none');
    assert.match(summary.lastEvent, restoring ? /恢复启动状态/ : /序列 6\/10/);
    assert.match(summary.lastEvent, /未重发/);
    const expected = { 'ack-timeout': /写入.*SDK -3/, 'read-conflict': /22000 mV/,
      'read-protection': /保护/, 'read-stuck': /24000 mV/, 'restore-stale': /23000 mV/ };
    assert.match(summary.lastEvent, expected[scenario]);
    assert.equal(summary.reads.length, scenario === 'ack-timeout' ? 0 : restoring || scenario === 'read-stuck' ? 2 : 1);
    await until(() => run('document.querySelector(".shutdown-warning")?.textContent.includes("写入未确认")'));
    assert.equal(await run('document.querySelector(".output-control-panel [role=switch], .control-panel [role=switch]")?.disabled'), true);
    assert.equal(await run('document.querySelector(".shutdown-action")?.disabled'), false);
    assert.ok(!await run('document.querySelector(".command-state-badges").textContent.includes("FAULT")'));
    assert.ok(await run('document.querySelector(".command-state-badges").textContent.includes("写入未确认")'));
    if (scenario === 'read-protection') assert.match(last.fault.message, /保护/);
    await select('自动化', '.au-page');
    await until(() => run('document.querySelector(".au-events > .au-event")?.textContent.includes("未重发")'));
    assert.equal(await run(button + '.disabled'), true);
  }
  phase = 'exit';
}
app.on('browser-window-created', (_, win) => {
  win.show = win.showInactive = () => {};
  win.once('show', () => { summary.visible = true; win.hide(); fail(); });
  if (++summary.windows !== 1) return fail();
  win.webContents.once('did-finish-load', () => exercise(win).then(() => finish(true), fail));
});
