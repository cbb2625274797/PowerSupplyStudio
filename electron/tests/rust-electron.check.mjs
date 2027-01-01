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
const smooth = process.argv[3] === '--smooth-test';
const sequence = smooth || process.argv[3] === '--ble-sequence';
const ble = process.argv[3] === '--fake-ble-test' || sequence;
const scenario = smooth ? 'clean' : process.argv[4] ?? 'clean';
if (sequence) assert.ok(['clean', 'stay', 'read-old', 'read-busy', 'ack-timeout', 'read-stuck',
  'read-conflict', 'read-protection', 'restore-stale'].includes(scenario));
const wrap = process.argv[3] === '--scope-wrap-test';
const scope = process.argv[3] === '--scope-test' || wrap;
const wave = process.argv[3] === '--wave-test' || scope;
const rejectHost = process.argv[3] === '--reject-host';
const restartTest = process.argv[3] === '--restart-budget';
assert.ok(!process.argv[3] || ble || wave || rejectHost || restartTest, 'Unknown smoke test mode');
const backend = join(source, 'resources', 'backend');
const hostName = 'PowerSupplyStudio.exe';
const runtimeConfig = 'PowerSupplyStudio.runtimeconfig.json';
assert.ok(!existsSync(join(backend, runtimeConfig)), 'Expected a clean Rust package');

for (const rejection of rejectHost ? ['missing', 'mixed', 'mismatched'] : ['']) {
  const home = mkdtempSync(join(tmpdir(), 'pss-electron-smoke-'));
  const copy = join(home, 'app');
  const resources = join(copy, 'resources');
  const entry = join(resources, 'app');
  const profile = join(home, 'profile');
  const env = { ...process.env, TEMP: home, TMP: home, LOCALAPPDATA: home, APPDATA: profile,
    USERPROFILE: home, HOME: home, PSS_REJECT_HOST: rejection, PSS_RESTART_TEST: restartTest ? '1' : '', PSS_SCOPE_ONLY: '', PSS_OFFLINE_RUNTIME_DIR: join(home, 'runtime') };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'PSS_BACKEND_EXE', 'DP200_API_TOKEN', 'NODE_OPTIONS']) delete env[k];
  const exe = 'VoltHelm.exe';
  console.log('Disposable hidden Electron smoke:', rejection, home);
  mkdirSync(profile);
  mkdirSync(entry, { recursive: true });
  mkdirSync(join(resources, 'backend'));
  for (const file of readdirSync(source)) {
    if (file !== 'resources') cpSync(join(source, file), join(copy, file), { recursive: true, force: false });
  }
  copyFileSync(join(source, 'resources/app.asar'), join(resources, 'studio.asar'));
  const host = join(resources, 'backend', hostName);
  if (rejection !== 'missing') {
    copyFileSync(join(backend, hostName), host);
    verifyHost(host);
  }
  if (!rejection && !ble && !wave && !restartTest) {
    for (const name of ['SKILL.md', 'references/guide.md', 'bin/dp200.exe']) {
      const path = join('skills/dp200-studio', name);
      const dest = join(resources, 'backend', path);
      mkdirSync(join(dest, '..'), { recursive: true });
      copyFileSync(join(backend, path), dest);
    }
  }
  if (rejection) {
    // Even when development overrides point at a valid M6, a packaged app must
    // not search outside its own backend. The harness prevents all launches.
    env.PSS_BACKEND_EXE = join(home, hostName);
    copyFileSync(join(backend, hostName), env.PSS_BACKEND_EXE);
    verifyHost(env.PSS_BACKEND_EXE);
  }
  if (rejection === 'mismatched') {
    // Simulate an old host at the expected path without using any other runtime.
    // Modify only our isolated, launch-blocked test copy.
    const bytes = readFileSync(host);
    const marker = 'PSS_RUST_HOST_M6';
    assert.ok(bytes.includes(marker));
    for (let i = bytes.indexOf(marker); i >= 0; i = bytes.indexOf(marker, i + marker.length)) bytes[i] = 0;
    writeFileSync(host, bytes);
  }
  if (rejection === 'mixed') {
    // Only the marker is synthetic. No managed executable or SDK is copied.
    writeFileSync(join(resources, 'backend', runtimeConfig), '{"runtimeOptions":{}}', { flag: 'wx' });
  }
  assert.ok(!existsSync(join(resources, 'backend/AtkDpNative.dll')));
  if (ble) {
    copyFileSync(fakeSdk(sequence ? 'sequence' : 'ble'), join(resources, 'backend/AtkDpNative.dll'));
    if (sequence) env.PSS_SEQUENCE_CASE = scenario;
    env.PSS_SMOOTH_TEST = smooth ? '1' : '';
  }
  writeFileSync(join(entry, 'package.json'), JSON.stringify({ name: 'offline-pss-smoke', version: '1.0.5', type: 'module', main: 'entry.mjs' }));
  writeFileSync(join(entry, 'entry.mjs'), "import './harness.mjs';\nimport '../studio.asar/out/main/index.js';\n");
  const harness = sequence ? './rust-sequence.harness.mjs' : ble ? './rust-ble-ui.harness.mjs' : wave ? './rust-wave.harness.mjs' : './rust-electron.harness.mjs';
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
    ...(smooth ? ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] : []),
    ...((scope || smooth) && process.argv[4] === '--allow-gpu' ? [] : ['--disable-gpu'])], {
    cwd: ble ? join(resources, 'backend') : copy, windowsHide: true, encoding: 'utf8', timeout: wave ? 200000 : 75000, env,
  });
  const report = join(home, 'result.json');
  if (!existsSync(report)) throw new Error('Missing Electron result: ' + (result.error?.message ?? result.status));
  const summary = JSON.parse(readFileSync(report, 'utf8'));
  if (smooth && summary.error) console.error(summary);
  assert.equal(summary.error, undefined, summary.error);
  assert.equal(result.status, 0);
  assert.equal(summary.windows, ble || wave || rejectHost || restartTest ? 1 : 2);
  assert.equal(summary.visible, false);
  if (sequence) {
    assert.equal(summary.scenario, scenario);
    if (smooth) {
      assert.deepEqual(summary.actions, []);
      assert.equal(summary.writes, 0);
      assert.ok(summary.smooth && summary.direct && summary.frozen && summary.resumed);
    }
    assert.equal(summary.ok, true);
    const events = readFileSync(join(resources, 'backend/events.txt'), 'utf8').trim().split(/\r?\n/);
    assert.equal(events[0], 'sequence-fixture-abi1');
    for (const step of ['open', 'start', 'stop', 'close']) assert.equal(events.filter(x => x === step).length, 1);
    assert.ok(!events.some(e => e.startsWith('unexpected:')));
    assert.deepEqual(events.filter(e => e.startsWith('set:')), Array.from({ length: summary.writes }, (_, i) => i % 2 ? 'set:24' : 'set:23'));
  } else if (ble) {
    assert.equal(summary.ok, true);
    assert.ok(summary.staleChecks > 0 && summary.recovered && summary.downMs >= 0);
    assert.equal(summary.legacy.draftImports, 1);
    assert.equal(summary.legacy.originalFilesIntact, true);
  } else if (rejectHost) {
    assert.equal(summary.rejection, rejection);
    assert.equal(summary.packaged, true);
    assert.equal(summary.hostBridge, 'offline');
    assert.equal(summary.launchAttempts, 0);
    assert.equal(summary.retried, true);
  } else if (restartTest) {
    assert.equal(summary.restarts, 3);
    assert.equal(summary.manual, true);
    assert.equal(summary.launches, 5);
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
    assert.equal(summary.agentPrompt, true);
    assert.equal(summary.diagnostics, true);
    assert.equal(summary.tools, true);
    assert.equal(summary.migration.exported, 225);
    assert.equal(summary.migration.cleared, true);
  }
  const runtime = ble ? join(home, 'PowerSupplyStudio/runtime') : env.PSS_OFFLINE_RUNTIME_DIR;
  assert.ok(!existsSync(runtime) || !readdirSync(runtime).some(file => file.endsWith('.json')));
  console.log(rejectHost ? 'PASS: packaged UI rejected host before launch' : 'PASS: Electron main -> isolated preload -> host -> renderer',
    JSON.stringify(summary, (key, value) => ['sessionId', 'epoch'].includes(key) ? undefined : value));
}
