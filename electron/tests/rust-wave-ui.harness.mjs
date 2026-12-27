// Imported before the original Studio main entry, only inside the bench copy.
import { app, ipcMain } from 'electron';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const label = process.env.PSS_WAVE_TEST;
const home = realpathSync(process.env.TEMP);
const profile = join(home, 'profile'), backend = join(home, 'app/resources/backend');
const report = join(home, 'result.json');
assert.ok(app.isPackaged && process.argv.includes('--fake-ble-test') && ['M3', 'M4', 'M5'].includes(label));
assert.match(basename(home), new RegExp('^run-' + label + '-[a-zA-Z0-9]{6}$'));
assert.equal(realpathSync(process.env.LOCALAPPDATA), home);
assert.equal(realpathSync(process.env.APPDATA), profile);
assert.equal(realpathSync(process.cwd()), backend);
assert.equal(realpathSync(join(process.resourcesPath, 'backend')), backend);
assert.deepEqual(readdirSync(backend).sort(), ['AtkDpNative.dll', 'PowerSupplyStudio.exe']);
assert.ok(!existsSync(report) && !process.env.PSS_BACKEND_EXE && !process.env.ELECTRON_RENDERER_URL);
assert.ok(readFileSync(join(backend, 'AtkDpNative.dll')).includes('fake-abi-1'));
app.setPath('userData', profile);
app.setPath('downloads', home);

const compact = label !== 'M3';
const stride = label === 'M5' ? 4 : 8;
const channel = compact ? 'pss:get-capture-block' : 'pss:get-trigger-samples';
const size = compact ? 16384 : 2000;
const count = 400000, triggerIndex = 280000, start = Date.UTC(2026, 0, 2, 3);
const id = '00112233-4455-4677-8899-aabbccddeeff';
let phase = 'startup', error, main, metrics, first, last, reading = false;
let windows = 0, visible = false, requests = 0, cursor = 0;
function fail(reason) {
  if (!error) {
    error = reason;
    app.quit();
  }
}
// Never serialize raw exceptions, application messages, IPC payloads or child stdio.
app.on('quit', () => writeFileSync(report, JSON.stringify({ ...metrics, windows, visible, requests, cursor,
  error: error ?? (metrics ? undefined : phase) }), { flag: 'wx' }));
setTimeout(() => fail('timeout: ' + phase), 60000).unref();
app.on('render-process-gone', () => fail('renderer gone'));
app.on('child-process-gone', (_event, details) => {
  if (details.reason !== 'clean-exit') fail('child process gone');
});
process.on('uncaughtException', () => fail('main exception: ' + phase));
process.on('unhandledRejection', () => fail('main rejection: ' + phase));

// Observe only the actual renderer's archive requests. Never initiate a sample read.
let captures, paints = 0, binaryBytes = 0;
const handle = ipcMain.handle;
ipcMain.handle = function (name, listener) {
  if (/^pss:(action|save-|select-|clear-|open-|copy-|diag-|restart-)/.test(name))
    return handle.call(this, name, () => fail('unexpected non-read IPC'));
  if (name === 'pss:get-trigger-captures') return handle.call(this, name, async (event, ...args) => {
    captures = await listener(event, ...args);
    return captures;
  });
  if (!['pss:get-trigger-samples', 'pss:get-capture-block'].includes(name)) return handle.call(this, name, listener);
  return handle.call(this, name, async (event, key, offset, limit) => {
    try {
      assert.ok(name === channel && phase === 'plot' && event.sender === main.webContents && !reading);
      assert.ok(key === id && offset === cursor && cursor < count && limit === Math.min(size, count - cursor));
      reading = true;
      first ??= performance.now();
      requests++;
      const page = await listener(event, key, offset, limit);
      last = performance.now();
      assert.ok(page.captureId === id && page.total === count && page.nextCursor === offset + limit);
      assert.ok(compact ? page.rows instanceof Float64Array && page.rows.length === limit * stride
        && (page.stride ?? 8) === stride : page.samples.length === limit);
      if (compact) binaryBytes += page.rows.byteLength;
      for (const i of [offset, triggerIndex - 1, triggerIndex, offset + limit - 1]) {
        if (i < offset || i >= page.nextCursor) continue;
        const j = i - offset, sample = page.samples?.[j];
        const values = compact ? Array.from(page.rows.subarray(j * stride, j * stride + 4))
          : [sample.sampledAt, sample.voltageV, sample.currentA, sample.powerW];
        const amps = i < triggerIndex ? 1 : 2;
        assert.deepEqual(values, [start + i, 5, amps, 5 * amps]);
      }
      cursor = page.nextCursor;
      // Let Chromium composite the hidden window at frame cadence, not at ~1 Hz.
      // Subscribe only after the last backend reply; no image is stored.
      if (cursor === count) main.webContents.beginFrameSubscription(true, () => { paints++; });
      reading = false;
      return page;
    } catch { fail('archive IPC at ' + cursor); }
  });
};

// Run in the renderer so polling/executeJavaScript round trips do not enter timings.
async function measure() {
  const one = selector => document.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const paths = () => [...document.querySelectorAll('.tr-plot .tr-lane svg path')];
  const button = one('.primary-nav button[title="触发"]');
  if (!button || one('.trigger-page')) return { failed: 'navigation' };
  const svg = new Promise(resolve => {
    const observer = new MutationObserver(() => {
      if (paths().length === 3 && paths().every(p => p.getAttribute('d'))) {
        observer.disconnect();
        resolve(performance.now());
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  const t = performance.now();
  button.click();
  const mounted = await svg;
  const plot = one('.tr-plot');
  plot.scrollIntoView({ block: 'center', behavior: 'instant' });
  await frame();
  await frame();
  const ready = performance.now();
  if (!button.matches('[aria-current="page"]') || paths().length !== 3 ||
    paths().some(p => p.getTotalLength() < 99 || !p.ownerSVGElement.getBoundingClientRect().height)) return { failed: 'lanes' };
  const marks = [...document.querySelectorAll('.tr-zero, .tr-lane i')];
  if (marks.length !== 4 || !marks.every(m => Math.abs(parseFloat(m.style.left) - 70) < 0.001)) return { failed: 'trigger marks' };
  const readout = () => [...document.querySelectorAll('.tr-readout span')].map(s => s.textContent).join('|');
  const trigger = '触发样本 #280001 · 0 s|5.000 V|2.000 A|10.000 W';
  if (readout() !== trigger) return { failed: 'trigger sample' };
  const rect = plot.getBoundingClientRect();
  if (!rect.width || rect.bottom <= 0 || rect.top >= innerHeight) return { failed: 'plot viewport' };
  // An rAF callback is not a React commit barrier, especially if the hidden
  // Chromium compositor is busy. Check the effect of a single event, never
  // dispatch the event a second time. Keep this outside click-to-ready.
  const settled = async (expected, hover) => {
    const deadline = performance.now() + 1500;
    do {
      await frame();
      if (!!one('.tr-crosshair') === hover && readout() === expected) return true;
    } while (performance.now() < deadline);
    return false;
  };
  for (const [fraction, expected] of [[0, '样本 #1 · -280 s|5.000 V|1.000 A|5.000 W'],
    [1, '样本 #400000 · 119.999 s|5.000 V|2.000 A|10.000 W']]) {
    plot.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: rect.left + fraction * rect.width }));
    if (!await settled(expected, true)) return { failed: fraction ? 'hover last' : 'hover first' };
  }
  plot.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
  if (!await settled(trigger, false)) return { failed: 'hover reset' };
  if (one('.tr-warning,[role=alert]')) return { failed: 'preview alert' };
  return { clickToSvgMs: mounted - t, clickToReadyMs: ready - t, frameWaitMs: ready - mounted, hover: true };
}

async function check(contents) {
  contents.setBackgroundThrottling(false);
  assert.equal(contents.getURL(), 'pss://app/index.html');
  const run = fn => contents.executeJavaScript('(' + fn.toString() + ')()');
  phase = 'dashboard and archive';
  const session = await run(async () => {
    for (;;) {
      const s = await window.pss.getState();
      if (s.hasTelemetry && document.querySelector('.dashboard-view')) return s.sessionId;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  });
  async function healthy() {
    const s = await run(() => window.pss.getState());
    assert.ok(session && s.sessionId === session && s.connection.hostBridge === 'ready' && s.connection.mode === 'connected' &&
      s.hasTelemetry && s.outputEnabled === false && s.maskedSerial === '****FAKE' && s.transport === 'BLE' && !!s.compactWave === compact);
  }
  await healthy();
  // Wait for background recovery outside the click measurement. M5 deliberately
  // does not poll archives on Dashboard. Probe only metadata on both versions,
  // never request samples or put data into the application's React state.
  await run(async () => {
    while (!(await window.pss.getTriggerCaptures()).length) await new Promise(resolve => setTimeout(resolve, 50));
  });
  const c = captures[0];
  assert.ok(captures.length === 1 && c.id === id && c.triggerIndex === triggerIndex && c.sampleCount === count &&
    c.triggeredAt === start + triggerIndex && c.isComplete && c.sourceKind === 'replay');
  phase = 'plot';
  const result = await run(measure);
  if (result.failed) return fail('plot: ' + result.failed);
  phase = 'plot pagination';
  assert.ok(requests === Math.ceil(count / size) && cursor === count && !reading && result.clickToReadyMs > result.clickToSvgMs);
  phase = 'plot compositor';
  assert.ok(paints > 0, 'No composited frames during preview');
  const previewFrames = paints;
  phase = 'dashboard return';
  await run(async () => {
    document.querySelector('.primary-nav button[title="仪表盘"]').click();
    while (!document.querySelector('.dashboard-view') || document.querySelector('.trigger-page'))
      await new Promise(resolve => requestAnimationFrame(resolve));
  });
  await healthy();
  contents.endFrameSubscription();
  phase = 'application logs';
  const warnings = await run(async () => {
    const logs = await window.pss.getLogs();
    return logs.length ? logs.filter(l => l.level !== 'info').length : -1;
  });
  assert.equal(warnings, 0);
  assert.ok(!main.isVisible() && !visible);
  assert.equal(binaryBytes, compact ? count * stride * 8 : 0);
  metrics = { ...result, previewFrames, binaryBytes, channel, ipcSpanMs: last - first, triggerIndex, warnings, dashboard: true };
  app.quit();
}

app.on('browser-window-created', (_event, window) => {
  window.show = window.showInactive = () => {};
  window.on('show', () => { visible = true; window.hide(); fail('visible window'); });
  if (++windows !== 1 || window.isVisible()) return fail('unexpected window');
  main = window;
  const contents = window.webContents;
  contents.on('console-message', (_event, level) => { if (level >= 2) fail('renderer warning or error'); });
  contents.on('preload-error', () => fail('preload failed'));
  contents.once('did-fail-load', () => fail('load failed'));
  contents.once('did-finish-load', () => check(contents).catch(() => fail(phase)));
});
