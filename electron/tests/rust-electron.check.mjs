// Run with Node, not Electron. A disposable copy uses the actual Electron runtime,
// original ASAR, isolated profile, and the exact Rust host, but no device SDK.
// --fake-ble-test uses only a freshly compiled test stub beside the copied host.
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(process.platform, 'win32');
assert.ok(process.argv[2], 'Pass win-unpacked directory');
const source = resolve(process.argv[2]);
const ble = process.argv[3] === '--fake-ble-test';
const wrap = process.argv[3] === '--scope-wrap-test';
const scope = process.argv[3] === '--scope-test' || wrap;
const wave = process.argv[3] === '--wave-test' || scope;
const compatibility = process.argv[3] === '--compat-test';
assert.ok(!process.argv[3] || ble || wave || compatibility);
const home = mkdtempSync(join(tmpdir(), 'pss-electron-smoke-'));
const copy = join(home, 'app');
const resources = join(copy, 'resources');
const entry = join(resources, 'app');
const profile = join(home, 'profile');
const env = { ...process.env, TEMP: home, TMP: home, LOCALAPPDATA: home, APPDATA: profile,
  USERPROFILE: home, HOME: home, PSS_COMPAT_TEST: '', PSS_SCOPE_ONLY: '', PSS_OFFLINE_RUNTIME_DIR: join(home, 'runtime') };
for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'PSS_BACKEND_EXE', 'DP200_API_TOKEN', 'NODE_OPTIONS']) delete env[k];
const exe = 'Power Supply Studio.exe';
console.log('Disposable hidden Electron smoke:', home);
mkdirSync(profile);
mkdirSync(entry, { recursive: true });
mkdirSync(join(resources, 'backend'));
for (const file of readdirSync(source)) {
  if (file !== 'resources') cpSync(join(source, file), join(copy, file), { recursive: true, force: false });
}
copyFileSync(join(source, 'resources/app.asar'), join(resources, 'studio.asar'));
const backend = join(compatibility ? resolve(process.argv[4]) : source, 'resources', 'backend');
if (compatibility && existsSync(join(backend, 'PowerSupplyStudio.runtimeconfig.json'))) {
  env.PSS_COMPAT_TEST = 'net10';
  env.PSS_REPLAY_MANAGED = '1';
  for (const file of readdirSync(backend)) {
    if (!/^(?:AtkDpNative\.dll|skills|licenses)$/i.test(file))
      cpSync(join(backend, file), join(resources, 'backend', file), { recursive: true, force: false });
  }
} else {
  if (compatibility) env.PSS_COMPAT_TEST = process.argv[5] === '--m4' ? 'compact-rust' : 'legacy-rust';
  copyFileSync(join(backend, 'PowerSupplyStudio.exe'), join(resources, 'backend/PowerSupplyStudio.exe'));
}
assert.ok(!existsSync(join(resources, 'backend/AtkDpNative.dll')));
if (ble) {
  verifyHost(join(resources, 'backend/PowerSupplyStudio.exe'));
  copyFileSync(fakeSdk(), join(resources, 'backend/AtkDpNative.dll'));
}
writeFileSync(join(entry, 'package.json'), JSON.stringify({ name: 'offline-pss-smoke', version: '1.0.5', type: 'module', main: 'entry.mjs' }));
writeFileSync(join(entry, 'entry.mjs'), "import './harness.mjs';\nimport '../studio.asar/out/main/index.js';\n");
const harness = ble ? './rust-ble-ui.harness.mjs' : wave ? './rust-wave.harness.mjs' : './rust-electron.harness.mjs';
if (scope) {
  env.PSS_SCOPE_ONLY = wrap ? 'wrap' : '1';
} else if (wave) {
  const rounds = Number(process.argv[4] ?? 5);
  assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 11 && rounds % 2);
  env.PSS_WAVE_ROUNDS = String(rounds);
  // Bundle only the checked-out renderer modules under test, not the host
  // or preload. The original ASAR and Electron IPC remain unmodified.
  const { buildSync } = await import('esbuild');
  buildSync({ entryPoints: [fileURLToPath(new URL('./rust-wave-renderer.mjs', import.meta.url))], bundle: true,
    outfile: join(entry, 'wave-bench.js'), format: 'iife', globalName: 'waveBench', platform: 'browser' });
}
copyFileSync(fileURLToPath(new URL(harness, import.meta.url)), join(entry, 'harness.mjs'));
const result = spawnSync(join(copy, exe), [ble ? '--fake-ble-test' : '--no-hardware', '--user-data-dir=' + profile,
  ...(scope && process.argv[4] === '--allow-gpu' ? [] : ['--disable-gpu'])], {
  cwd: ble ? join(resources, 'backend') : copy, windowsHide: true, encoding: 'utf8', timeout: wave ? 200000 : 75000, env,
});
const report = join(home, 'result.json');
if (!existsSync(report)) throw new Error('Missing Electron result: ' + (result.error?.message ?? result.status));
const summary = JSON.parse(readFileSync(report, 'utf8'));
assert.equal(summary.error, undefined, summary.error);
assert.equal(result.status, 0);
assert.equal(summary.windows, ble || wave || compatibility ? 1 : 2);
assert.equal(summary.visible, false);
if (ble) {
  assert.equal(summary.ok, true);
  assert.ok(summary.staleChecks > 0 && summary.recovered && summary.downMs >= 0);
  assert.equal(summary.legacy.draftImports, 1);
  assert.equal(summary.legacy.originalFilesIntact, true);
} else if (compatibility) {
  assert.equal(summary.compatibility, env.PSS_COMPAT_TEST);
  assert.equal(summary.navigation.length, 7);
} else if (scope) {
  assert.equal(summary.points, 400000);
  assert.equal(summary.channels, 6);
  assert.ok(summary.paused && summary.cursors && summary.resumed);
  if (wrap) {
    assert.equal(summary.lost, 599999);
    assert.equal(summary.compared, 400000);
    assert.equal(summary.pages, 200);
    assert.ok(summary.pausedChecks > summary.pages);
  }
} else if (wave) {
  assert.equal(summary.count, 400000);
  assert.equal(summary.groups, 3125);
  assert.equal(summary.rounds, Number(env.PSS_WAVE_ROUNDS));
} else {
  assert.equal(summary.diagnostics, true);
  assert.equal(summary.tools, true);
  assert.equal(summary.migration.exported, 225);
  assert.equal(summary.migration.cleared, true);
}
const runtime = ble ? join(home, 'PowerSupplyStudio/runtime') : env.PSS_OFFLINE_RUNTIME_DIR;
assert.ok(!existsSync(runtime) || !readdirSync(runtime).some(file => file.endsWith('.json')));
console.log('PASS: Electron main -> isolated preload -> host -> renderer', JSON.stringify(summary));
