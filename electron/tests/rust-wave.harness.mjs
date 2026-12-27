// Private fixture loaded only by rust-electron.check.mjs --wave-test.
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
const name = 'wave-400k.csv';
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
  const js = readFileSync(new URL('./wave-bench.js', import.meta.url), 'utf8');
  const report = await run('(() => {\n' + js + '\nreturn waveBench.run(' + rounds + '); })()');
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
