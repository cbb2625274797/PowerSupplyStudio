// Windows x64 + MSVC. node electron/tests/rust-navigation.check.mjs <absolute win-unpacked> [--baseline|--switch-stress|--switch-soak|--quit-opening|--restart-quit|--quit-scan|--restart-scan|--stop-scan]
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { verifyHost } from './fixtures/fake-atk-dp.mjs';

const [, , source, mode] = process.argv;
const baseline = mode === '--baseline';
const soak = mode === '--switch-soak';
const stress = soak || mode === '--switch-stress';
const quitOpening = mode === '--quit-opening' || mode === '--restart-quit';
const quitScan = mode === '--quit-scan' || mode === '--restart-scan';
const stopScan = mode === '--stop-scan';
const shell = 'Power Supply Studio.exe';
const host = 'PowerSupplyStudio.exe';
let phase = 'arguments';
function check(ok) { if (!ok) throw Error(); }
try {
  check(process.platform === 'win32' && source && isAbsolute(source) && basename(source) === 'win-unpacked'
    && process.argv.length === (baseline || stress || quitOpening || quitScan || stopScan ? 4 : 3));
  phase = 'prepare';
  const home = mkdtempSync(join(tmpdir(), 'pss-navigation-'));
  console.log('Navigation run:', basename(home));
  const profile = join(home, 'profile');
  const copy = join(home, 'app');
  const resources = join(copy, 'resources');
  const entry = join(resources, 'app');
  const backend = join(resources, 'backend');
  for (const dir of [profile, entry, backend, join(copy, 'locales')]) mkdirSync(dir, { recursive: true });
  const { SystemRoot, ProgramFiles, ProgramData } = process.env;
  const env = { SystemRoot, windir: SystemRoot, ComSpec: join(SystemRoot, 'System32/cmd.exe'),
    PATH: join(SystemRoot, 'System32') + ';' + SystemRoot, TEMP: home, TMP: home, LOCALAPPDATA: home,
    APPDATA: profile, USERPROFILE: home, HOME: home, PSS_OFFLINE_RUNTIME_DIR: join(home, 'runtime') };
  const opts = { cwd: backend, windowsHide: true, stdio: 'ignore', timeout: 90000 };
  // Isolate compiler flags and suppress compiler diagnostics as well as Electron output.
  phase = 'compile fixture';
  const fixture = new URL('./fixtures/fake-atk-dp.mjs', import.meta.url);
  const build = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { copyFileSync } from 'node:fs'; import { fakeSdk } from " + JSON.stringify(fixture.href) +
    "; copyFileSync(fakeSdk(), 'AtkDpNative.dll');"], { ...opts, env: { ...env, ProgramFiles, ProgramData,
      'ProgramFiles(x86)': process.env['ProgramFiles(x86)'], PROCESSOR_ARCHITECTURE: 'AMD64', PATHEXT: '.COM;.EXE;.BAT;.CMD' } });
  check(build.status === 0);
  phase = 'copy package';
  const assets = [shell, 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'resources.pak', 'icudtl.dat',
    'snapshot_blob.bin', 'v8_context_snapshot.bin', 'ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll', 'd3dcompiler_47.dll',
    'vk_swiftshader_icd.json', 'vk_swiftshader.dll', 'vulkan-1.dll',
    ...readdirSync(join(source, 'locales')).filter(n => /^[a-z0-9-]+[.]pak$/i.test(n)).map(n => join('locales', n))];
  for (const name of assets) copyFileSync(join(source, name), join(copy, name));
  copyFileSync(join(source, 'resources/app.asar'), join(resources, 'studio.asar'));
  copyFileSync(join(source, 'resources/backend', host), join(backend, host));
  verifyHost(join(backend, host));
  // No manual marker in scan tests: a missed cancellation would auto-connect.
  const markers = quitScan ? ['drain-scan'] : stopScan ? ['click-scan'] : ['manual', quitOpening ? 'timeout-open' : 'long-open'];
  for (const name of markers) writeFileSync(join(backend, name), '', { flag: 'wx' });
  writeFileSync(join(entry, 'package.json'), JSON.stringify({ name: 'offline-navigation', version: '1.0.5', type: 'module', main: 'entry.mjs' }));
  writeFileSync(join(entry, 'entry.mjs'), "import './harness.mjs';\nimport '../studio.asar/out/main/index.js';\n");
  copyFileSync(new URL('./rust-navigation.harness.mjs', import.meta.url), join(entry, 'harness.mjs'));
  phase = 'hidden Electron';
  const launched = performance.now();
  const child = spawnSync(join(copy, shell), ['--offline-navigation', '--user-data-dir=' + profile, '--disable-gpu',
    '--disable-background-networking', ...(mode ? [mode] : [])], { ...opts, env, timeout: soak ? 2450000 : stress ? 170000 : opts.timeout });
  const elapsedMs = Math.round(performance.now() - launched);
  const summary = JSON.parse(readFileSync(join(home, 'result.json'), 'utf8'));
  if (!summary.ok && /^[a-z -]{1,40}$/.test(summary.phase)) phase = 'hidden Electron / ' + summary.phase;
  check(summary.ok && summary.baseline === baseline && child.status === 0);
  phase = 'shutdown events';
  const trace = readFileSync(join(backend, 'events.txt'), 'utf8').trim().split(/\r?\n/);
  const count = name => trace.filter(x => x === name).length;
  if (quitScan || stopScan) {
    check(summary.mode === mode && summary.connects === 0 && summary.scanning && elapsedMs >= (quitScan ? 17000 : 4600));
    check(trace.join() === 'fake-abi-1,scan,scan-close');
    if (stopScan) check(summary.stops === 1 && summary.stopped);
  } else if (quitOpening) {
    check(summary.mode === mode && summary.connects === 1 && summary.busyBeforeStart && elapsedMs >= 19000);
    check(trace.join() === 'fake-abi-1,scan,scan-close,open,close');
  } else {
    const expected = stress ? ['intermittent', 'flap-3', 'flap-7', 'flap-8'] : [];
    const extra = trace.slice(5, -2).filter(x => !['settings', 'preset'].includes(x));
    check(extra.length === expected.length && extra.every((event, i) => event === expected[i]));
    if (stress) {
      const s = summary.stress;
      check(s?.switches === (soak ? 3600 : 120) && s.injections.length === 3 && s.cycles.length * 6 === s.switches);
      if (soak) check(s.ms >= 1800000 && s.samples >= 120000 && s.injections[2].ms >= 1500000);
    }
    check(count('settings') === 1 && count('preset') === 10
      && trace.slice(0, 5).join() === 'fake-abi-1,scan,scan-close,open,start' && trace.slice(-2).join() === 'stop,close');
  }
  for (const dir of [env.PSS_OFFLINE_RUNTIME_DIR, join(home, 'PowerSupplyStudio/runtime')])
    check(!existsSync(dir) || !readdirSync(dir).some(n => n.endsWith('.json')));
  const result = { ...summary, elapsedMs, events: { open: count('open'), start: count('start'), stop: count('stop'), close: count('close') } };
  writeFileSync(join(home, 'verified.json'), JSON.stringify(result, null, 2), { flag: 'wx' });
  if (soak) result.stress.cycles = result.stress.cycles.length;
  console.log(baseline ? 'BASELINE' : 'PASS', JSON.stringify(result));
} catch {
  console.error('Navigation check failed:', phase, '(see isolated result.json if available)');
  process.exitCode = 1;
}
