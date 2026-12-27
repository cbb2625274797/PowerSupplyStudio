// Private fixture for --wave-test, --scope-test and --scope-wrap-test.
import { app } from 'electron';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = realpathSync(process.env.TEMP), rounds = Number(process.env.PSS_WAVE_ROUNDS);
assert.ok(app.isPackaged && process.argv.includes('--no-hardware'));
assert.match(basename(home), /^pss-electron-smoke-[a-zA-Z0-9]{6}$/);
assert.equal(realpathSync(process.env.LOCALAPPDATA), home);
assert.equal(realpathSync(process.resourcesPath), join(home, 'app', 'resources'));
assert.ok(!existsSync(join(process.resourcesPath, 'backend/AtkDpNative.dll')));
app.setPath('userData', process.env.APPDATA);
const wrap = process.env.PSS_SCOPE_ONLY === 'wrap';
const name = wrap ? 'wave-1m.csv' : 'wave-400k.csv';
function seed() {
  const roots = readdirSync(home).filter(n => /^pss-offline-[0-9a-f]{32}$/.test(n));
  assert.equal(roots.length, 1);
  const dir = join(home, roots[0], 'recordings');
  mkdirSync(dir, { recursive: true });
  const csv = join(dir, name);
  const stamp = ms => new Date(Date.UTC(2026, 0, 1) + ms).toISOString().replace('Z', '0000+00:00');
  writeFileSync(csv, 'timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode\r\n', { flag: 'wx' });
  for (let i = 0; i < 400000; i += 5000) {
    const lines = [];
    for (let j = i; j < i + 5000; j++) {
      const v = j === 123455 ? 29.999 : 5.1 + (j % 91) / 17;
      const a = (j % 331) / 300;
      lines.push([stamp(Math.floor(j / 200)), v, a, v * a, 25 + (j % 15) / 9, j * 1e-8, j * 1e-9,
        j % 4 !== 0, ['Off', 'Cv', 'Cc', 'Fault'][j % 4]].join(',') + '\r\n');
    }
    appendFileSync(csv, lines.join(''));
  }
  if (wrap) {
    // Leave time to freeze the first window. The sentinel below brings the
    // file to exactly one million rows with an unaligned final cursor.
    for (let i = 400000; i < 999999; i += 5000) {
      const lines = [];
      for (let j = i; j < Math.min(999999, i + 5000); j++) {
        const v = j === 999998 ? 18.375 : 12 + (j % 16) / 16;
        lines.push([stamp(25000 + Math.floor((j - 400000) / 200)), v, 1, v, 25,
          j / 1048576, j / 2097152, true, 'Cv'].join(',') + '\r\n');
      }
      appendFileSync(csv, lines.join(''));
    }
  }
  // A final point well in the future holds the replay open. It never enters
  // the 400k ring before the test stops playback in this disposable host.
  appendFileSync(csv, stamp(3600000) + ',0,0,0,25,0,0,false,Off\r\n');
}
let windows = 0, shown = false, done = false;
function finish(result) {
  if (done) return;
  done = true;
  writeFileSync(join(home, 'result.json'), JSON.stringify({ ...result, windows, visible: shown }));
  app.quit();
}
async function until(test, label) {
  for (let n = 0; n < 400; n++) {
    const v = await test();
    if (v) return v;
    await delay(50);
  }
  throw new Error('Timeout: ' + label);
}
// Runs inside the isolated renderer. A lagging consumer must see exactly the
// overwritten prefix once. A new reader starts at the oldest retained point.
async function checkWrap(frozen) {
  const api = window.pss;
  const start = () => api.getWaveBlock({ epoch: null, cursor: 0, limit: 1 });
  const first = await start();
  if (!first.epoch || first.nextCursor !== 1 || first.lostSamples !== 0) throw Error('wrap: initial range');
  const epoch = first.epoch;
  const deadline = performance.now() + 65000;
  let pausedChecks = 0;
  while ((await api.getLatest())?.energyWh !== 999998 / 1048576) {
    if (!frozen() || performance.now() > deadline) throw Error('wrap: pause lost or replay stalled');
    pausedChecks++;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  const state = await api.getState();
  if (state.sourceKind !== 'replay' || !state.isReplaying || state.canControl !== false || state.controlSurface !== 'none')
    throw Error('wrap: replay is not read-only');
  const fresh = await start();
  if (fresh.epoch !== epoch || fresh.lostSamples !== 0 || fresh.nextCursor !== 600000) throw Error('wrap: fresh cursor');
  let cursor = 0, compared = 0, lost = 0, pages = 0;
  for (; cursor < 999999; pages++) {
    const query = { epoch, cursor, limit: 2000 }, skipped = cursor === 0 ? 599999 : 0;
    const [json, compact] = await Promise.all([api.getSamples(query), api.getWaveBlock(query)]);
    if (json.epoch !== epoch || compact.epoch !== epoch || compact.lostSamples !== skipped || json.lostSamples !== skipped
        || compact.count !== 2000 || json.samples.length !== 2000 || compact.nextCursor !== json.nextCursor
        || json.nextCursor !== cursor + skipped + 2000) throw Error('wrap: range at ' + cursor);
    for (let i = 0; i < 2000; i++) {
      const row = json.samples[i], k = cursor + skipped + i;
      const t = Date.UTC(2026, 0, 1) + 25000 + Math.floor((k - 400000) / 200);
      const v = k === 999998 ? 18.375 : 12 + (k % 16) / 16;
      if (row.sequence !== k || row.sampledAt !== t || row.voltageV !== v || row.currentA !== 1 || row.powerW !== v
          || row.temperatureC !== 25 || row.energyWh !== k / 1048576 || row.capacityAh !== k / 2097152
          || row.outputOn !== true || row.mode !== 'Cv' || row.workSeconds !== 0) throw Error('wrap: JSON at ' + k);
      const words = [t, v, 1, v, 25, k / 1048576, k / 2097152, 3]; // workSeconds=0, Cv, ON
      if (words.some((value, j) => !Object.is(compact.rows[i * 8 + j], value))) throw Error('wrap: compact at ' + k);
      compared++;
    }
    cursor = compact.nextCursor;
    lost += compact.lostSamples;
    if (!frozen()) throw Error('wrap: frozen readings changed');
    pausedChecks++;
  }
  const tail = await api.getWaveBlock({ epoch, cursor, limit: 8192 });
  if (tail.count !== 0 || tail.epoch !== epoch || tail.lostSamples !== 0 || tail.nextCursor !== 999999)
    throw Error('wrap: invalid end of data');
  return { compared, lost, pages, pausedChecks };
}
// Exercise the packaged renderer itself, without injecting the benchmark
// implementation. The CSV has 200 points per millisecond over 2 s, so select
// the 1 h view for density and then a 1 s view to place both time cursors.
async function scopeUI(verifyWrap) {
  const one = selector => document.querySelector(selector);
  const text = selector => one(selector)?.textContent?.trim();
  const count = selector => document.querySelectorAll(selector).length;
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const until = async (fn, phase) => {
    const end = performance.now() + 15000;
    do { if (fn()) return; await frame(); } while (performance.now() < end);
    throw Error('scope: ' + phase);
  };
  const ready = () => text('.scope-view-info')?.endsWith(' 400000 点');
  const channels = () => count('.scope-channel-card.is-visible');
  const nav = one('.primary-nav button[title="波形"]');
  if (!nav) throw Error('scope: navigation');
  nav.click();
  await until(ready, 'all samples loaded');
  one('.scope-channel-section-head button').click();
  one('.scope-timebase-button.timebase-11').click();
  await until(() => ready() && channels() === 6 && text('.scope-view-info').startsWith('1 h / 屏')
    && [...document.querySelectorAll('.scope-channel-latest')].every(c => /^-?[0-9]+[.][0-9]+$/.test(c.textContent.trim())), 'six channels at one hour');
  const gpu = one('[data-layer="gpu"]'), layer = one('.scope-canvas');
  const renderer = gpu.style.visibility === 'visible' ? 'WebGL2' : 'Canvas2D';
  if (!layer.width || !layer.height) throw Error('scope: empty viewport');
  const pause = one('button[title^="暂停或继续"]');
  pause.click();
  await until(() => pause.textContent.trim() === '继续', 'pause');
  one('.scope-timebase-button.timebase-1').click();
  await until(() => text('.scope-view-info')?.startsWith('1 s / 屏') && / 200[0-9]{3} 点$/.test(text('.scope-view-info')), 'one second');
  const cursor = one('button[title^="显示或隐藏测量游标"]');
  if (cursor.getAttribute('aria-pressed') !== 'true') cursor.click();
  await until(() => !!one('button[title^="重置游标"]'), 'cursor controls');
  // The view label reflects the target before the 260 ms zoom finishes.
  // Wait for the transition, perform one reset and require a stable readout.
  const settle = performance.now() + 320;
  while (performance.now() < settle) await frame();
  await frame();
  one('button[title^="重置游标"]').click();
  await until(() => {
    const readout = text('.scope-cursor-summary');
    return readout?.includes('Δt 0.400 s') && ['电压','电流','功率','温度','能量','容量'].every(name => readout.includes(name + ' Δ '));
  }, 'cursor readings');
  const readings = () => [...document.querySelectorAll('.scope-channel-latest')].map(c => c.textContent.trim());
  const original = readings(), cursors = text('.scope-cursor-summary');
  const result = verifyWrap && await verifyWrap(() => pause.textContent.trim() === '继续'
    && text('.scope-cursor-summary') === cursors && original.length === 6 && readings().join() === original.join());
  one('button[title^="清除游标"]').click();
  await until(() => !text('.scope-cursor-summary'), 'clear cursors');
  one('button[title^="返回实时跟随"]').click();
  one('.scope-timebase-button.timebase-11').click();
  await until(() => pause.textContent.trim() === '暂停' && ready() && channels() === 6, 'return to live');
  if (verifyWrap) await until(() => ready() && readings()[0] === '18.375', 'resume at new voltage');
  return { ...result, points: 400000, channels: channels(), renderer, paused: true, cursors: true, resumed: true };
}
async function check(window) {
  const run = code => window.webContents.executeJavaScript(code);
  assert.equal(window.webContents.getURL(), 'pss://app/index.html');
  await until(() => run('window.pss.getState().then(s => s.compactWave && s.sourceKind === "none" && !s.isScanning)'), 'offline bootstrap');
  await run('document.querySelector(\'.primary-nav button[title="系统"]\').click()');
  await until(() => run('!!document.querySelector(".system-grid")'), 'system page');
  assert.ok((await run('window.pss.saveSettings()')).ok);
  seed();
  assert.ok((await run('window.pss.startReplay(' + JSON.stringify(name) + ')')).ok);
  await until(() => run('window.pss.getLatest().then(s => s?.sampledAt === 1767225601999 && s?.energyWh === 399999 * 1e-8)'), '400k replay');
  let report;
  if (process.env.PSS_SCOPE_ONLY === '1' || wrap) {
    report = await run('(' + scopeUI.toString() + ')(' + (wrap ? checkWrap.toString() : '') + ')');
  } else {
    const js = readFileSync(new URL('./wave-bench.js', import.meta.url), 'utf8');
    report = await run('(() => {\n' + js + '\nreturn waveBench.run(' + rounds + '); })()');
  }
  assert.ok((await run('window.pss.stopReplay()')).ok);
  assert.equal((await run('window.pss.getState()')).sourceKind, 'none');
  return report;
}
setTimeout(() => finish({ error: 'Benchmark timeout' }), 185000).unref();
app.on('browser-window-created', (_event, window) => {
  window.show = () => {};
  window.on('show', () => { shown = true; });
  window.webContents.setBackgroundThrottling(false);
  if (++windows === 1) window.webContents.once('did-finish-load', () => {
    check(window).then(finish, error => finish({ error: error.message }));
  });
});
