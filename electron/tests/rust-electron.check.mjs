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
assert.ok(!process.argv[3] || ble);
const home = mkdtempSync(join(tmpdir(), 'pss-electron-smoke-'));
const copy = join(home, 'app');
const resources = join(copy, 'resources');
const entry = join(resources, 'app');
const profile = join(home, 'profile');
const env = { ...process.env, TEMP: home, TMP: home, LOCALAPPDATA: home, APPDATA: profile, PSS_OFFLINE_RUNTIME_DIR: join(home, 'runtime') };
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
copyFileSync(join(source, 'resources/backend/PowerSupplyStudio.exe'), join(resources, 'backend/PowerSupplyStudio.exe'));
assert.ok(!existsSync(join(resources, 'backend/AtkDpNative.dll')));
if (ble) {
  verifyHost(join(resources, 'backend/PowerSupplyStudio.exe'));
  copyFileSync(fakeSdk(), join(resources, 'backend/AtkDpNative.dll'));
}
writeFileSync(join(entry, 'package.json'), JSON.stringify({ name: 'offline-pss-smoke', version: '1.0.5', type: 'module', main: 'entry.mjs' }));
writeFileSync(join(entry, 'entry.mjs'), "import './harness.mjs';\nimport '../studio.asar/out/main/index.js';\n");
const harness = ble ? './rust-ble-ui.harness.mjs' : './rust-electron.harness.mjs';
copyFileSync(fileURLToPath(new URL(harness, import.meta.url)), join(entry, 'harness.mjs'));
const result = spawnSync(join(copy, exe), [ble ? '--fake-ble-test' : '--no-hardware', '--user-data-dir=' + profile, '--disable-gpu'], {
  cwd: ble ? join(resources, 'backend') : copy, windowsHide: true, encoding: 'utf8', timeout: 75000, env,
});
const report = join(home, 'result.json');
if (!existsSync(report)) throw new Error('Missing Electron result: ' + (result.error?.message ?? result.status));
const summary = JSON.parse(readFileSync(report, 'utf8'));
assert.equal(summary.error, undefined, summary.error);
assert.equal(result.status, 0);
assert.equal(summary.windows, ble ? 1 : 2);
assert.equal(summary.visible, false);
if (ble) {
  assert.equal(summary.ok, true);
  assert.ok(summary.staleChecks > 0 && summary.recovered && summary.downMs >= 0);
  assert.equal(summary.legacy.draftImports, 1);
  assert.equal(summary.legacy.originalFilesIntact, true);
} else {
  assert.equal(summary.diagnostics, true);
  assert.equal(summary.tools, true);
  assert.equal(summary.migration.exported, 225);
  assert.equal(summary.migration.cleared, true);
}
const runtime = ble ? join(home, 'PowerSupplyStudio/runtime') : env.PSS_OFFLINE_RUNTIME_DIR;
assert.ok(!existsSync(runtime) || !readdirSync(runtime).some(file => file.endsWith('.json')));
console.log('PASS: Electron main -> isolated preload -> Rust -> renderer', JSON.stringify(summary));
