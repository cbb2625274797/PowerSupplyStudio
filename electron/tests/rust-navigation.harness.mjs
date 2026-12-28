// Imported before the real packaged main. No renderer replacement, synthetic data or IPC replies.
import { app, ipcMain } from 'electron';
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function check(ok) { if (!ok) throw Error(); }
const home = realpathSync(process.env.TEMP);
const profile = join(home, 'profile');
const backend = join(home, 'app/resources/backend');
const report = join(home, 'result.json');
const baseline = process.argv.includes('--baseline');
const soak = process.argv.includes('--switch-soak');
const stress = soak || process.argv.includes('--switch-stress');
const mode = process.argv.find(s => ['--quit-opening', '--restart-quit', '--quit-scan', '--restart-scan', '--stop-scan'].includes(s));
const scanning = mode?.endsWith('-scan');
const restarting = mode?.startsWith('--restart-');
const delayMarker = scanning ? mode === '--stop-scan' ? 'click-scan' : 'drain-scan' : mode ? 'timeout-open' : 'long-open';
check(app.isPackaged && process.argv.includes('--offline-navigation') && /^pss-navigation-[a-zA-Z0-9]{6}$/.test(basename(home)));
check(!process.env.PSS_BACKEND_EXE && !process.env.ELECTRON_RENDERER_URL && !process.env.DP200_API_TOKEN);
for (const key of ['LOCALAPPDATA', 'USERPROFILE', 'HOME', 'TMP']) check(realpathSync(process.env[key]) === home);
check(realpathSync(process.env.APPDATA) === profile && realpathSync(profile) === profile);
check(realpathSync(process.cwd()) === backend && realpathSync(join(process.resourcesPath, 'backend')) === backend);
check(!existsSync(report) && !existsSync(join(home, 'PowerSupplyStudio')) && !existsSync(join(home, 'PowerSupplyStudio-Rust')));
const markers = scanning ? [delayMarker] : ['manual', delayMarker];
const files = ['AtkDpNative.dll', 'PowerSupplyStudio.exe', ...markers];
check(readdirSync(backend).sort().join() === files.sort().join());
for (const file of files) check(realpathSync(join(backend, file)) === join(backend, file));
for (const name of markers) check(statSync(join(backend, name)).size === 0);
const dll = readFileSync(join(backend, 'AtkDpNative.dll'));
check(['fake-abi-1', delayMarker, 'DP200 Offline'].every(s => dll.includes(s)));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
if (stress) {
  // Only after the disposable profile and freshly built fake DLL were verified.
  check(!baseline && !mode && dll.includes('intermittent'));
  const original = join(home, 'PowerSupplyStudio');
  mkdirSync(original);
  writeFileSync(join(original, 'settings.json'), JSON.stringify({ MeterIndex: 0, WaveIndex: 2 }), { flag: 'wx' });
}

const pages = {
  dashboard: ['仪表盘', '.dashboard-view', ['settings'], []],
  scope: ['波形', '.scope-page', ['replay-files'], []],
  trigger: ['触发', '.trigger-page', ['trigger-config'], ['trigger-status', 'trigger-captures']],
  automation: ['自动化', '.au-page', [], ['automation']],
  device: ['设备', '.device-hero', ['replay-files'], ['devices']],
  system: ['系统', '.system-grid', ['settings'], ['logs']],
};
const summary = { baseline, windows: 0, visible: false, connects: 0, visits: [] };
let phase = 'load', main, finished = false, session, epoch, cursor, connected, triggerReady = false;
let counts = {};
function finish(ok) {
  if (finished) return;
  finished = true;
  // Never serialize exceptions, IPC payloads, device identifiers, DOM text or host logs.
  writeFileSync(report, JSON.stringify({ ...summary, ok, phase }, null, 2), { flag: 'wx' });
  if (ok && mode === '--quit-opening') setTimeout(() => app.quit(), 150);
  app.quit();
}
const fail = () => finish(false);
setTimeout(fail, soak ? 2400000 : stress ? 150000 : 70000).unref();
function events() {
  return readFileSync(join(backend, 'events.txt'), 'utf8').trim().split(/\r?\n/);
}
function healthy(s) {
  return s.connection.mode === 'connected' && s.connection.hostBridge === 'ready' && s.hasTelemetry === true
    && s.transport === 'BLE' && s.sourceKind === 'hardware' && s.outputEnabled === false && s.compactWave === true
    && !!s.sessionId && (!session || session === s.sessionId);
}

// Observe calls at registration; count starts (not late responses) against the originating visit.
const handle = ipcMain.handle;
const subscriptions = new Set(Object.values(pages).flatMap(([, , once, repeated]) => [...once, ...repeated]));
const channels = ['state', 'latest', 'wave-block', ...subscriptions];
ipcMain.handle = function (channel, listener) {
  if (!channel.startsWith('pss:')) return handle.call(this, channel, listener);
  return handle.call(this, channel, async (event, ...args) => {
    const key = channel.slice('pss:get-'.length);
    const live = !!session;
    try {
      check(event.sender === main?.webContents);
      if (channel === 'pss:restart-host' && restarting) {
        check(!summary.restart && phase === 'restart');
        summary.restart = true;
        return listener(event, ...args);
      }
      if (channel === 'pss:action') {
        if (mode === '--stop-scan') {
          check(args[0]?.type === 'scan-devices' && args[0].enabled === false && !summary.stops);
          summary.stops = 1;
        } else check(!scanning && args[0]?.type === 'connect-device' && ++summary.connects === 1);
      } else if (channel.startsWith('pss:get-') && channels.includes(key)) {
        counts[key] = (counts[key] ?? 0) + 1;
        if (key === 'automation' && args[0] !== true) counts.full = (counts.full ?? 0) + 1;
      } else {
        // Only the application's automatic read-only DP200 bootstrap is allowed.
        check(['pss:read-dp200-settings', 'pss:read-dp200-presets', 'pss:read-dp200-details'].includes(channel));
      }
      const reply = await listener(event, ...args);
      if (channel === 'pss:action') {
        check(reply.ok === true);
        if (mode === '--stop-scan') summary.stopped = true;
        else connected = true;
      }
      if (live && key === 'state') check(healthy(reply));
      if (live && key === 'latest') check(reply != null);
      if (live && key === 'trigger-status') {
        check(reply.status === '未布防' && !reply.isArmed && !reply.isCapturing);
        triggerReady = true;
      }
      if (live && key === 'wave-block') {
        check(reply.epoch && reply.lostSamples === 0 && Number.isSafeInteger(reply.nextCursor));
        epoch ??= reply.epoch;
        check(epoch === reply.epoch && (cursor === undefined || reply.nextCursor - reply.count === cursor));
        cursor = reply.nextCursor;
      }
      return reply;
    } catch (error) {
      const read = channel.startsWith('pss:get-') && channels.includes(key);
      if (read && ['state', 'wave-block'].includes(key) && phase === 'opening') {
        (summary.openReadFailures ??= []).push(key);
      } else {
        summary.failedIpc = read ? key : channel === 'pss:action' ? 'action' : 'other';
        fail();
      }
      throw error;
    }
  });
};

const run = script => main.webContents.executeJavaScript(script);
async function until(test, limit = 8000) {
  const start = performance.now();
  do {
    check(!finished);
    const value = await test();
    if (value) return value;
    await delay(40);
  } while (performance.now() - start < limit);
  throw Error();
}
async function mount(page) {
  const [label, content] = pages[page];
  const button = '.primary-nav button[title="' + label + '"]';
  const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  await until(() => run('!!' + find(button)));
  await run(find(button) + '.click()');
  await until(() => run('!!' + find(button + '[aria-current="page"]') + ' && !!' + find('.workspace-scroll ' + content)));
}

async function visit(page) {
  phase = 'mount ' + page;
  counts = {};
  triggerReady = false;
  const visit = { page, ipc: counts };
  summary.visits.push(visit);
  await mount(page);
  const before = cursor;
  const start = performance.now();
  phase = 'poll ' + page;
  // Span two slow ticks even when Chromium throttles the hidden renderer.
  await delay(2250);
  visit.ms = Math.round(performance.now() - start);
  visit.samples = cursor - before;
  check(visit.samples > 0 && counts.state >= 2 && counts.latest >= 2 && counts['wave-block'] >= 2);
  check(await run('document.querySelector(".topbar-link-state")?.innerText.trim() === "DP200"'));
  if (page === 'trigger') {
    phase = 'trigger readback';
    visit.rendered = triggerReady && await run('document.querySelector(".trigger-state-pill")?.textContent.trim() === "未布防"');
    check(visit.rendered && counts['trigger-status'] && counts['trigger-captures']);
  }
  if (!baseline) {
    check(counts.state <= 4 && counts.latest <= 4);
    phase = 'subscriptions ' + page;
    const [, , once, repeated] = pages[page];
    for (const key of subscriptions) {
      const n = counts[key] ?? 0;
      check(once.includes(key) ? n === 1 : repeated.includes(key) ? n >= 2 && n <= 4 : n === 0);
    }
    if (page === 'automation') check(counts.full === 1);
  }
}

// Exercise actual page lifecycles during the same transient faults as the
// stand-alone 100 Hz host soak. All IPC calls still use the packaged bridge.
async function switchStress() {
  phase = 'switching pages';
  const s = summary.stress = { switches: 0, injections: [], cycles: [] };
  const pages = ['dashboard', 'device', 'scope', 'trigger', 'system', 'automation'];
  const faults = [[3000, 'flap-3'], [soak ? 600000 : 14000, 'flap-7'], [soak ? 1500000 : 48000, 'flap-8']];
  const inject = name => writeFileSync(join(backend, name), '', { flag: 'wx' });
  const start = performance.now(), initial = cursor, latencies = [];
  inject('intermittent');
  for (let i = 0; i < (soak ? 600 : 20); i++) {
    counts = {};
    const before = cursor;
    for (const page of pages) {
      const t = performance.now();
      const fault = faults[s.injections.length];
      if (fault && t - start >= fault[0]) {
        if (s.injections.length) check(cursor > s.injections.at(-1).cursor);
        inject(fault[1]);
        s.injections.push({ ms: Math.round(t - start), page, cursor });
      }
      await mount(page);
      latencies.push(performance.now() - t);
      s.switches++;
      await delay(500);
      check(await run('document.querySelector(".topbar-link-state")?.innerText.trim() === "DP200"'));
    }
    // The IPC observer checks session, epoch, successive cursors and zero
    // lost samples on every page, not just these six-page checkpoints.
    const samples = cursor - before;
    check(samples >= 20 && counts.state > 0 && counts.latest > 0 && counts['wave-block'] > 0);
    s.cycles.push({ samples, state: counts.state, latest: counts.latest, waves: counts['wave-block'] });
    if (soak && (i + 1) % 20 === 0) {
      const snapshot = { switches: s.switches, ms: Math.round(performance.now() - start), samples: cursor - initial,
        faults: s.injections.length, processes: app.getAppMetrics().map(({ type, memory }) => ({ type, workingSetKiB: memory.workingSetSize })) };
      writeFileSync(join(home, 'progress.jsonl'), JSON.stringify(snapshot) + '\n', { flag: 'a' });
    }
  }
  check(s.injections.length === 3 && cursor > s.injections.at(-1).cursor && healthy(await run('window.pss.getState()')));
  check(events().filter(x => x.startsWith('flap-')).join() === 'flap-3,flap-7,flap-8');
  latencies.sort((a, b) => a - b);
  s.ms = Math.round(performance.now() - start);
  s.samples = cursor - initial;
  s.p95MountMs = Math.round(latencies[Math.ceil(0.95 * latencies.length) - 1]);
  s.maxMountMs = Math.round(latencies.at(-1));
}

async function restartBeforeQuit() {
  if (!restarting) return;
  phase = 'restart';
  await run('void window.pss.restartHost().catch(() => {})');
  await until(() => summary.restart);
}

async function exercise() {
  check(main.webContents.getURL() === 'pss://app/index.html');
  phase = 'discover';
  await mount('device');
  if (scanning) {
    summary.mode = mode;
    const scanButton = 'document.querySelector(".device-scan-row button.button:enabled")';
    await until(() => run(scanButton + '?.textContent.trim() === "停止扫描"'));
    check(events().join() === 'fake-abi-1,scan');
    summary.scanning = true;
    if (mode === '--stop-scan') {
      phase = 'stop scan';
      await run(scanButton + '.click()');
      await until(() => summary.stopped);
      await until(() => run(scanButton + '?.textContent.trim() === "扫描设备"'));
      check(events().join() === 'fake-abi-1,scan,scan-close');
    } else {
      await restartBeforeQuit();
      phase = 'quit scanning';
    }
    return;
  }
  const button = 'document.querySelector(".device-connect-actions button.button-primary:enabled")';
  await until(() => run('document.querySelector(".dropdown-device")?.textContent.includes("DP200 Offline") && '
    + button + '?.textContent.trim() === "连接"'), 15000);
  check(events().join() === 'fake-abi-1,scan,scan-close');
  phase = 'opening';
  await run(button + '.click()');
  await until(() => events().includes('open'));
  const opening = performance.now();
  await mount('scope');
  summary.switchMs = Math.round(performance.now() - opening);
  check(!events().includes('start') && !connected);
  const start = performance.now();
  const busy = await run('window.pss.getState().then(s => s.connection.hostBridge === "ready" && s.isBusy === true && '
    + 's.connection.mode !== "connected" && !s.sessionId && !s.hasTelemetry && s.outputEnabled === null, () => false)');
  summary.stateMs = Math.round(performance.now() - start);
  summary.busyBeforeStart = busy && !events().includes('start') && !connected;
  if (!baseline) check(summary.busyBeforeStart && summary.stateMs < 1000 && summary.switchMs < 1000);
  if (mode) {
    summary.mode = mode;
    await restartBeforeQuit();
    phase = 'quit opening';
    check(!events().includes('start') && !events().includes('close'));
    return;
  }
  await until(() => connected);
  summary.openMs = Math.round(performance.now() - opening);
  check(summary.openMs >= 2200 && (baseline || !summary.openReadFailures));
  phase = 'telemetry';
  const first = await until(async () => {
    const s = await run('window.pss.getState()');
    return healthy(s) && s;
  });
  session = first.sessionId;
  await until(() => cursor > 0 && events().filter(x => x === 'preset').length === 10);
  if (stress) await switchStress();
  else {
    for (const page of ['dashboard', 'scope', 'trigger', 'automation', 'device', 'system',
      'trigger', 'dashboard', 'device', 'automation', 'scope', 'system']) await visit(page);
  }
  phase = 'exit';
  if (!stress) {
    summary.offscreenArchives = summary.visits.filter(v => v.page !== 'trigger')
      .reduce((sum, v) => sum + (v.ipc['trigger-captures'] ?? 0), 0);
  }
  check(summary.connects === 1 && summary.windows === 1 && !summary.visible && !main.isVisible());
}

app.on('browser-window-created', (_, window) => {
  window.show = window.showInactive = () => {};
  window.on('show', () => { summary.visible = true; window.hide(); fail(); });
  if (++summary.windows !== 1) return fail();
  main = window;
  window.webContents.once('did-finish-load', () => exercise().then(() => finish(true), fail));
});
