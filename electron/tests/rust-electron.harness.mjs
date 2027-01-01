// Test-only Electron main entry. Never included in a production ASAR.
import { app, clipboard, ipcMain } from 'electron';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

assert.ok(process.argv.includes('--no-hardware'));
assert.ok(process.env.PSS_OFFLINE_RUNTIME_DIR);
assert.ok(!existsSync(join(process.resourcesPath, 'backend/AtkDpNative.dll')));
const home = realpathSync(process.env.TEMP);
assert.match(basename(home), /^pss-electron-smoke-[a-zA-Z0-9]{6}$/);
assert.equal(realpathSync(process.env.LOCALAPPDATA), home);
app.setPath('userData', process.env.APPDATA);
app.setPath('downloads', home);
const windows = [];
const rejection = process.env.PSS_REJECT_HOST;
const restartTest = process.env.PSS_RESTART_TEST === '1';
let launchAttempts = 0;
const children = [];
if (restartTest) {
  const launch = childProcess.spawn;
  childProcess.spawn = function (file, args, options) {
    assert.equal(file, join(process.resourcesPath, 'backend', 'PowerSupplyStudio.exe'));
    assert.deepEqual(args, ['--electron-host', '--no-hardware']);
    assert.ok(++launchAttempts <= 5 && (!children.length || children.at(-1).exitCode !== null));
    const child = launch(file, args, options);
    children.push(child);
    return child;
  };
  syncBuiltinESMExports();
  assert.equal(spawn, childProcess.spawn);
}
if (rejection) {
  assert.ok(['missing', 'mixed', 'mismatched'].includes(rejection));
  assert.equal(process.env.PSS_BACKEND_EXE, join(home, 'PowerSupplyStudio.exe'));
  assert.ok(readFileSync(process.env.PSS_BACKEND_EXE).includes('PSS_RUST_HOST_M6'));
  const backend = join(process.resourcesPath, 'backend');
  assert.deepEqual(readdirSync(backend).sort(), rejection === 'missing' ? [] : rejection === 'mismatched' ? ['PowerSupplyStudio.exe'] :
    ['PowerSupplyStudio.exe', 'PowerSupplyStudio.runtimeconfig.json']);
  // Installed before packaged main runs. Count even short-lived attempts and
  // block them before any executable can run, even if main catches the error.
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[method] = () => {
      launchAttempts++;
      throw new Error('Unexpected child process in rejection test: ' + method);
    };
  }
  syncBuiltinESMExports();
  assert.equal(spawn, childProcess.spawn, 'Packaged main must see the child launch guard');
}
// Observe the actual renderer polls without creating a second consumer.
let reads = 0;
let wave;
const handle = ipcMain.handle;
ipcMain.handle = function (channel, listener) {
  if (channel !== 'pss:get-wave-block') return handle.call(this, channel, listener);
  ipcMain.handle = handle;
  return handle.call(this, channel, async (event, ...args) => {
    const read = ++reads;
    const batch = await listener(event, ...args);
    if (event.sender === windows[0]?.webContents && batch.count) {
      wave = { read, epoch: batch.epoch, sequence: batch.nextCursor - 1 };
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
setTimeout(() => finish({ error: 'Timed out waiting for isolated Electron windows' }), 55000).unref();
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
    const checkpoint = { page: label, sequence: current.sequence };
    if (label === '系统') {
      const version = await run('document.querySelector(".system-version-row strong")?.innerText.trim()');
      assert.equal(version, 'VoltHelm 1.0.5 · Rust · 迁移 6');
      await checkSecurity(run, true);
      checkpoint.version = version;
    }
    checkpoints.push(checkpoint);
    previous = current;
  }
  return checkpoints;
}
async function checkMigration(main, run, sid) {
  const navigate = label => run('document.querySelector(\'.primary-nav button[title="' + label + '"]\').click()');
  const click = label => run('[...document.querySelectorAll(".logs-panel button:enabled, .sim-controls button:enabled")]'
    + '.find(b => b.textContent.trim() === ' + JSON.stringify(label) + ').click()');
  const input = (selector, value) => run('(() => { const el = document.querySelector(' + JSON.stringify(selector) + ');'
    + 'Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ' + JSON.stringify(value) + ');'
    + 'el.dispatchEvent(new Event("input", { bubbles: true })); })()');
  const select = value => run('(() => { const el = document.querySelector(".sim-controls select"); el.value = "' + value
    + '"; el.dispatchEvent(new Event("change", { bubbles: true })); })()');
  const apply = 'document.querySelector(".sim-controls .button-primary")';
  await navigate('设备');
  await until(() => run(apply + '?.matches(":enabled")'), 'simulation controls');
  await select(0);
  await input('.sim-controls input', '');
  await until(() => run(apply + '.disabled'), 'blocking invalid steady resistance');
  await select(2);
  await until(() => run('document.querySelector(".sim-controls input").disabled && !' + apply + '.disabled'), 'dynamic profile ignores draft');
  await click('应用负载');
  const load = await until(async () => {
    const s = await run('window.pss.getState()');
    return s.simulationLoad?.profile === 2 && s.simulationLoad;
  }, 'confirmed load');
  assert.equal(load.ohms, 4.25);
  // Exceed the old 200-entry cap with the isolated software model only.
  const generate = count => run('(async () => { for (let i=0; i<' + count + '; i++) {'
    + 'const change = await window.pss.setSimulationLoad(' + sid + ', 1 + i % 2, 4.25); if (!change.ok) return false; } return true; })()');
  assert.equal(await generate(221), true);
  const query = '仿真负载已更新';
  const logs = await run('window.pss.getLogs()');
  const count = logs.filter(r => /^仿真负载已更新：(脉冲|阶梯)$/.test(r.message)).length;
  assert.equal(count, 223);
  assert.ok(logs.length > count);
  await navigate('系统');
  const page = () => run('document.querySelector(".log-pager span")?.textContent');
  const waitPage = (end, total) => until(async () => await page() === (end - 49) + '–' + end + ' / ' + total, 'log page ' + end + '/' + total);
  await waitPage(logs.length, logs.length);
  assert.equal(await run('document.querySelectorAll(".log-table-row").length'), 50);
  assert.match(await run('document.querySelector(".log-table-row span").textContent'), /^\d\d:\d\d:\d\d\.\d{3}$/);
  await input('.log-filters input', query);
  await waitPage(count, count);
  await click('较早');
  await waitPage(count - 50, count);
  const table = () => run('document.querySelector(".log-table").innerText');
  const older = await table();
  assert.equal(await generate(1), true);
  await waitPage(count - 50, count + 1);
  assert.equal(await table(), older, 'new arrivals moved an older log page');
  await click('较新');
  await waitPage(count, count + 1);
  await click('最新');
  await waitPage(count + 1, count + 1);
  const scrolled = () => run('(() => { const t = document.querySelector(".log-table"); return t.scrollHeight - t.clientHeight - t.scrollTop; })()');
  await until(async () => await scrolled() < 4, 'scroll to end');
  await run('document.querySelector(".log-table").scrollTop = 0');
  await until(async () => await scrolled() > 100, 'reading earlier events');
  const pinned = await table();
  assert.equal(await generate(1), true);
  await waitPage(count + 1, count + 2);
  assert.equal(await table(), pinned);
  await click('最新');
  await waitPage(count + 2, count + 2);
  const level = async name => {
    await run('document.querySelector(".log-filters [role=combobox]").click()');
    await until(() => run('!!document.querySelector(".dropdown-menu [role=option]")'), 'level options');
    await run('[...document.querySelectorAll(".dropdown-menu [role=option]")].find(o => o.textContent === ' + JSON.stringify(name) + ').click()');
  };
  await level('警告和错误');
  await until(() => run('document.querySelector(".logs-panel").innerText.includes("没有匹配的事件")'), 'empty log filter');
  await level('信息');
  await waitPage(count + 2, count + 2);
  const file = join(home, 'filtered.txt');
  assert.ok(!existsSync(file));
  let result;
  main.webContents.session.once('will-download', (event, item, sender) => {
    if (sender !== main.webContents || !/^DP200-log-.*\.txt$/.test(item.getFilename())) {
      event.preventDefault(); result = 'unexpected download'; return;
    }
    item.setSavePath(file);
    item.once('done', (_event, state) => { result = state; });
  });
  await click('导出匹配日志');
  assert.equal(await until(() => result, 'filtered log export'), 'completed');
  const lines = readFileSync(file, 'utf8').trimEnd().split('\r\n');
  assert.equal(lines.shift(), '\uFEFF时间（本机）\t级别\t消息');
  assert.equal(lines.length, count + 2);
  assert.ok(lines.every(s => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}\t信息\t仿真负载已更新：(脉冲|阶梯)$/.test(s)));
  await click('清空日志');
  await until(() => run('document.querySelector(".logs-panel").innerText.includes("暂无事件")'), 'cleared logs');
  assert.deepEqual(await run('window.pss.getLogs()'), []);
  assert.equal(await generate(1), true);
  await until(() => run('document.querySelectorAll(".log-table-row").length === 1'), 'cursor after clear');
  return { load, exported: lines.length, pinned: true, cleared: true };
}
async function checkSecurity(run, ready) {
  const row = await run('document.querySelector(".security-check-list > div:last-child")?.innerText');
  assert.match(row, /渲染进程直连设备/);
  assert.match(row, /已阻止/);
  if (ready) assert.match(row, /由 Rust 宿主服务管理/);
}
async function checkRejectedHost(run) {
  const offline = async () => {
    assert.equal(launchAttempts, 0, 'Host launch attempted before rejection');
    const state = await run('window.pss.getState()');
    assert.equal(state.connection.hostBridge, 'offline');
    assert.equal(state.connection.mode, 'disconnected');
    assert.ok(state.connection.detail?.trim());
    assert.match(state.connection.detail, /Rust/i);
    assert.equal(state.sourceKind, 'none');
    assert.equal(state.sessionId, null);
    assert.equal(state.isScanning, false);
    assert.equal(state.canControl, false);
    assert.equal(state.hasTelemetry, false);
    return state.connection.hostBridge;
  };
  await offline();
  await until(() => run('document.body.innerText.includes("宿主离线")'), 'offline indicator');
  await run('document.querySelector(".primary-nav button[title=系统]").click()');
  const version = await until(() => run('document.querySelector(".system-version-row strong")?.innerText.trim()'), 'system version');
  assert.equal(version, 'VoltHelm 1.0.5 · 宿主未就绪');
  assert.equal(await run('document.body.innerText.includes("宿主未就绪")'), true);
  await checkSecurity(run, false);
  // Cross the first auto-restart interval before exercising explicit retry.
  await delay(1000);
  await offline();
  await run('window.pss.restartHost()');
  await delay(1000);
  const hostBridge = await offline();
  assert.equal(await run('document.querySelector(".system-version-row strong")?.innerText.trim()'), version);
  return { rejection, packaged: app.isPackaged, hostBridge, version, launchAttempts, retried: true };
}
async function checkRestartBudget(run) {
  const state = () => run('window.pss.getState()');
  const ready = async n => until(async () => {
    const s = await state();
    return children.length === n && !s.sessionId && !s.isScanning && s.rustMigration === 6 && s.connection.hostBridge === 'ready';
  }, 'ready after isolated restart');
  // Close the offline fixture's stdin from outside HostController. This is
  // indistinguishable from an unexpected normal exit to packaged main.
  for (let n = 1; n <= 4; n++) {
    await ready(n);
    children[n - 1].stdin.end('\n');
    await until(() => children[n - 1].exitCode === 0, 'disposable child exit');
  }
  await until(async () => (await state()).connection.hostBridge === 'offline', 'stop after third automatic recovery');
  await delay(3300);
  assert.equal(launchAttempts, 4);
  const stopped = await state();
  assert.match(stopped.connection.detail, /停止自动重启/);
  assert.equal(stopped.rustMigration, undefined);
  await run('window.pss.restartHost()');
  await ready(5);
  return { restarts: 3, manual: true, launches: launchAttempts };
}

// Never read or write the operating system clipboard. Verify the actual ASAR's
// prompt as a command, including literal Windows backslashes, not a JS escape.
async function checkPrompt(run) {
  let prompt = '';
  const write = value => { prompt = value; };
  const read = () => prompt;
  clipboard.writeText = write;
  clipboard.readText = read;
  assert.ok(clipboard.writeText === write && clipboard.readText === read);
  assert.equal(await run('window.pss.copyAgentPrompt()'), 'copied');
  assert.ok(prompt.includes('伏序 VoltHelm'));
  assert.ok(!/[\x00-\x09\x0b\x0c\x0e-\x1f]|[a-f0-9]{64}/i.test(prompt));
  assert.ok(prompt.includes(join(process.resourcesPath, 'backend/skills/dp200-studio')));
  assert.ok(/& [.]\\bin\\dp200[.]exe --instance [a-f0-9]{32} inspect\r?$/m.test(prompt));
  prompt = '';
  return true;
}

async function check(main) {
  assert.equal(app.isPackaged, true);
  assert.equal(app.getName(), 'VoltHelm');
  assert.equal(app.getPath('userData'), process.env.APPDATA);
  const run = js => main.webContents.executeJavaScript(js);
  assert.equal(main.webContents.getURL(), 'pss://app/index.html');
  await until(() => run('document.body.innerText.trim().length > 40'), 'main renderer');
  assert.equal(await run('document.title'), '伏序 VoltHelm · DP200');
  assert.equal(await run('document.querySelector(".brand-lockup strong").textContent'), '伏序');
  assert.ok(await run('document.querySelector(".brand-lockup span").textContent.includes("VoltHelm")'));
  assert.equal(await run('document.body.innerText.includes("电源工作室")'), false);
  if (rejection) return checkRejectedHost(run);
  if (restartTest) return checkRestartBudget(run);
  assert.equal(await run('typeof window.pss.openDesktopTool'), 'undefined');
  const initial = await until(async () => {
    const s = await run('window.pss.getState()');
    return s.connection.hostBridge === 'ready' && s;
  }, 'Rust bootstrap');
  assert.equal(initial.rustTools, true);
  assert.equal(initial.rustMigration, 6);
  assert.equal(initial.logHistory, true);
  assert.equal(initial.compactWave, true);
  assert.ok(!initial.managedSequence);
  assert.equal(initial.sourceKind, 'none');
  assert.equal(initial.isScanning, false);
  const agentPrompt = await checkPrompt(run);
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
  // Cross the real contextBridge. A plain object in place of a typed array
  // would break the decoder even if the main process saw valid samples.
  const compact = await run("(async () => { const key = { epoch: null, cursor: 0, limit: 1 }; " +
    "const a = await window.pss.getWaveBlock(key), b = await window.pss.getSamples(key); " +
    "const s = b.samples[0]; return a.rows instanceof Float64Array && a.epoch === b.epoch && a.count === 1 " +
    "&& a.nextCursor === b.nextCursor && a.rows[0] === s.sampledAt && a.rows[1] === s.voltageV && a.rows[2] === s.currentA; })()");
  assert.equal(compact, true);
  const migration = await checkMigration(main, run, sid);
  assert.equal((await run('window.pss.openDiagnostics()')).ok, true);
  const diag = await until(() => windows.find(w => w !== main && !w.webContents.isLoading() && w.webContents.getURL() === 'pss://app/diagnostics.html'), 'diagnostic window');
  assert.equal(await diag.webContents.executeJavaScript('document.title'), '设备诊断 · 伏序 VoltHelm');
  const snapshot = await diag.webContents.executeJavaScript("window.diag.command('snapshot')");
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.snapshot.sessionId, sim.sessionId);
  assert.equal(snapshot.snapshot.supportsGatt, false);
  assert.equal(snapshot.snapshot.supportsRawFrames, false);
  await until(() => diag.webContents.executeJavaScript("document.body.innerText.includes('官方 SDK')"), 'SDK capability display');
  assert.equal(await diag.webContents.executeJavaScript("document.body.innerText.includes('读取 GATT 列表')"), false);
  const latest = await run('window.pss.getLatest()');
  assert.equal(latest.outputOn, false);
  assert.equal(latest.voltageV, 0);
  assert.equal((await run('window.pss.stopSimulation(' + sid + ')')).ok, true);
  assert.equal((await run('window.pss.getState()')).sourceKind, 'none');
  assert.equal((await run('window.pss.clearHostLogs()')).ok, true);
  return { diagnostics: true, tools: true, navigation, migration, compact, agentPrompt };
}
app.on('browser-window-created', (_event, window) => {
  // The production code calls show() once ready; keep only this disposable copy hidden.
  window.show = () => {};
  windows.push(window);
  if (windows.length === 1) window.webContents.once('did-finish-load', () => {
    check(window).then(finish, error => finish({ error: String(error.message) }));
  });
});
