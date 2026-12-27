// Windows x64 + MSVC: node electron/tests/rust-wave-ui.bench.mjs <M3 win-unpacked> <M4 win-unpacked|--m3-only> [rounds=3]
// Add --m5 as the fourth argument for M4 (8 columns) vs M5 (4 columns).
// Fresh processes and profiles, original ASARs. All isolated runs stay in TEMP.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';

import { generate, stem } from './fixtures/wave-archive.mjs';

const shell = 'Power Supply Studio.exe';
const host = 'PowerSupplyStudio.exe';

// Explicit Electron asset list. Never copy resources recursively or use the packaged SDK.
function prepare(root, source, label, dll) {
  const dir = join(root, label);
  mkdirSync(join(dir, 'locales'), { recursive: true });
  const files = [shell, 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'resources.pak', 'icudtl.dat',
    'snapshot_blob.bin', 'v8_context_snapshot.bin', 'ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll', 'd3dcompiler_47.dll',
    'vk_swiftshader_icd.json', 'vk_swiftshader.dll', 'vulkan-1.dll',
    ...readdirSync(join(source, 'locales')).filter(f => /\.pak$/i.test(f)).map(f => join('locales', f))];
  for (const name of files) copyFileSync(join(source, name), join(dir, name));
  for (const name of ['app.asar', 'backend/' + host]) copyFileSync(join(source, 'resources', name), join(dir, basename(name)));
  verifyHost(join(dir, host));
  copyFileSync(dll, join(dir, 'AtkDpNative.dll'));
  return { dir, label, files, runs: [] };
}

function run(root, { dir, label, files }) {
  const home = mkdtempSync(join(root, 'run-' + label + '-'));
  console.log('Launching', basename(home));
  const copy = join(home, 'app'), profile = join(home, 'profile');
  const resources = join(copy, 'resources'), entry = join(resources, 'app'), backend = join(resources, 'backend');
  const captures = join(home, 'PowerSupplyStudio-Rust', 'captures');
  for (const path of [profile, join(copy, 'locales'), entry, backend, captures]) mkdirSync(path, { recursive: true });
  // Hard-link immutable assets only between test copies, never to the source package.
  for (const name of files) linkSync(join(dir, name), join(copy, name));
  linkSync(join(dir, 'app.asar'), join(resources, 'studio.asar'));
  for (const name of [host, 'AtkDpNative.dll']) copyFileSync(join(dir, name), join(backend, name));
  verifyHost(join(backend, host));
  for (const ext of ['.csv', '.json']) copyFileSync(join(root, stem + ext), join(captures, stem + ext));
  writeFileSync(join(entry, 'package.json'), JSON.stringify({ name: 'offline-wave-ui', version: '1.0.5', main: 'entry.mjs', type: 'module' }));
  writeFileSync(join(entry, 'entry.mjs'), "import './harness.mjs';\nimport '../studio.asar/out/main/index.js';\n");
  copyFileSync(new URL('./rust-wave-ui.harness.mjs', import.meta.url), join(entry, 'harness.mjs'));
  const { SystemRoot } = process.env;
  const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), TEMP: home, TMP: home, LOCALAPPDATA: home,
    APPDATA: profile, USERPROFILE: home, HOME: home, PSS_WAVE_TEST: label };
  const child = spawnSync(join(copy, shell), ['--fake-ble-test', '--user-data-dir=' + profile, '--disable-gpu',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
    { cwd: backend, env, windowsHide: true, stdio: 'ignore', timeout: 90000 });
  const report = join(home, 'result.json');
  assert.ok(existsSync(report), 'Missing UI report: ' + (child.error?.code ?? child.status));
  const result = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(result.error, undefined, result.error);
  assert.ok(!child.error && child.status === 0 && !child.signal);
  assert.ok(result.windows === 1 && !result.visible && result.hover && result.dashboard && result.warnings === 0);
  const runtime = join(home, 'PowerSupplyStudio', 'runtime');
  assert.ok(!existsSync(runtime) || !readdirSync(runtime).some(f => f.endsWith('.json')));
  const events = readFileSync(join(backend, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  assert.deepEqual(events.filter(e => !['settings', 'preset', 'probe-ok'].includes(e)),
    ['fake-abi-1', 'scan', 'scan-close', 'open', 'start', 'stop', 'close']);
  return result;
}

function median(values) {
  values.sort((a, b) => a - b);
  return Number(((values[values.length >> 1] + values[(values.length - 1) >> 1]) / 2).toFixed(2));
}

const [before, after, rounds = '3', option] = process.argv.slice(2);
const migration5 = option === '--m5';
const sources = after === '--m3-only' ? [before] : [before, after];
assert.ok(process.platform === 'win32' && process.arch === 'x64' && !process.env.NODE_DEBUG && process.argv.length <= 6
  && (!option || migration5 && sources.length === 2) &&
  /^(?:[1-9]|10)$/.test(rounds) && sources.every(p => /^[a-z]:[\\/]/i.test(p) && basename(p) === 'win-unpacked'),
  'Expected Windows x64, absolute old/new win-unpacked directories (or --m3-only), 1-10 rounds, optional --m5');
const root = mkdtempSync(join(tmpdir(), 'pss-wave-ui-'));
console.log('Retained:', root);
const dll = fakeSdk();
const labels = migration5 ? ['M4', 'M5'] : ['M3', 'M4'];
const builds = sources.map((path, i) => prepare(root, path, labels[i], dll));
generate(root);
for (let round = 1; round <= Number(rounds); round++) {
  for (const build of round % 2 ? builds : [...builds].reverse()) {
    const result = run(root, build);
    console.log(round, build.label, JSON.stringify(result));
    build.runs.push(result);
  }
}
const summary = {};
for (const { label, runs } of builds) {
  summary[label] = Object.fromEntries(['clickToReadyMs', 'clickToSvgMs', 'frameWaitMs', 'ipcSpanMs', 'requests', 'binaryBytes'].map(key => [key, median(runs.map(r => r[key]))]));
}
console.log('Medians:', JSON.stringify(summary));
writeFileSync(join(root, 'medians.json'), JSON.stringify(summary, null, 2));
