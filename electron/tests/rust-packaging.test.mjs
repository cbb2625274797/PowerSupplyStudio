import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);

test('all Windows and skill entry points use the Rust packager', () => {
  const { scripts, build } = require('../package.json');
  assert.doesNotMatch(JSON.stringify({ scripts, build }), /dotnet|msbuild|pyinstaller|publish-net/i);
  assert.equal(build.afterPack, 'build/package-rust.cjs');
  assert.equal(scripts['build:skill'], 'npm run publish:host');
  assert.equal(scripts['publish:host'], 'node build/package-rust.cjs --host');
  for (const key of ['package:win:stage', 'package:win:rust'])
    assert.equal(scripts[key], 'npm run package:win:dir');
  assert.equal(scripts['package:win:dir'], 'npm run build && node build/package-rust.cjs');
  assert.equal(scripts['package:win'], scripts['package:win:dir'] + ' --installer');
});

test('a failed archive check after builder completion cannot report success', { skip: process.platform !== 'win32' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'pss-builder-failure-'));
  const build = join(tmp, 'build');
  mkdirSync(build);
  for (const file of ['build-skill.cjs', 'package-rust.cjs', 'verify-skill.cjs'])
    copyFileSync(new URL('../build/' + file, import.meta.url), join(build, file));
  const mock = join(tmp, 'node_modules/electron-builder');
  mkdirSync(mock, { recursive: true });
  writeFileSync(join(mock, 'index.js'), [
    'exports.Platform = { WINDOWS: { createTarget: () => [] } };',
    'exports.Arch = { x64: 1 };',
    'exports.build = async () => {',
    '  process.on("beforeExit", () => { process.exitCode = 0; });',
    '  return ["broken-Setup.exe", "broken.zip"];',
    '};',
  ].join('\n'));
  mkdirSync(join(tmp, 'tests'));
  writeFileSync(join(tmp, 'tests/rust-release.check.mjs'), 'console.error("archive fixture failed"); process.exit(8);');
  const { SystemRoot } = process.env;
  const result = childProcess.spawnSync(process.execPath, [join(build, 'package-rust.cjs'), '--installer'], {
    env: { SystemRoot, PATH: join(SystemRoot, 'System32'), TEMP: tmp, TMP: tmp }, cwd: tmp,
    windowsHide: true, encoding: 'utf8', timeout: 10000,
  });
  assert.match(result.stderr, /archive fixture failed/);
  assert.match(result.stderr, /Rust release validation failed/);
  assert.doesNotMatch(result.stdout, /Verified Rust directory/);
  assert.equal(result.status, 1);
});

// Load the real verifier against a private source tree. Never launch a binary.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pss-rust-check-'));
  const appOutDir = join(root, 'app');
  const backend = join(appOutDir, 'resources/backend');
  const skills = join(backend, 'skills');
  const bundle = join(skills, 'dp200-studio');
  function put(path, data = 'fixture') {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return path;
  }
  const build = join(root, 'electron/build');
  mkdirSync(build, { recursive: true });
  for (const name of ['build-skill.cjs', 'verify-skill.cjs'])
    copyFileSync(new URL('../build/' + name, import.meta.url), join(build, name));
  for (const locale of ['en-US', 'zh-CN', 'zh-TW']) put(join(appOutDir, 'locales', locale + '.pak'));
  for (const dir of [join(root, 'native'), backend]) {
    put(join(dir, 'AtkDpNative.dll'));
    put(join(dir, 'licenses/dotnet-LICENSE.txt'));
  }
  for (const dir of [join(root, '.agents/skills/dp200-studio'), bundle]) {
    put(join(dir, 'SKILL.md'), 'name: dp200-studio\nreferences/guide.md');
    put(join(dir, 'references/guide.md'), 'API 1.2.3');
  }
  const paths = Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['/' + i, { get: {} }]));
  put(join(root, 'Api/openapi.json'), JSON.stringify({ info: { version: '1.2.3' }, paths }));
  const host = put(join(root, 'pss-host.exe'), 'host');
  const client = put(join(root, 'dp200.exe'), 'cli');
  put(join(backend, 'PowerSupplyStudio.exe'), 'host');
  const exe = put(join(bundle, 'bin/dp200.exe'), 'cli');
  const run = t.mock.method(childProcess, 'execFileSync', () => 'Offline self-test passed: 700 checks (Rust, API 1.2.3, 50 operations)');
  const verify = require(join(build, 'verify-skill.cjs'));
  const { checkSkillFiles, requireRustSources } = require(join(build, 'build-skill.cjs'));
  return { root, requireRustSources, appOutDir, backend, skills, host, client, exe, run, verify, checkSkillFiles, put };
}

test('both locked Rust crates are mandatory even with existing binaries', t => {
  const { root, requireRustSources, put } = fixture(t);
  for (const crate of ['host', 'cli']) {
    for (const input of ['Cargo.toml', 'Cargo.lock', 'src/main.rs']) {
      assert.throws(requireRustSources, new RegExp('Rust ' + crate + ' input'));
      put(join(root, 'rust', crate, input));
    }
  }
  assert.doesNotThrow(requireRustSources);
});

test('missing, empty and mismatched Rust inputs stop before any self-test', async t => {
  const { appOutDir, backend, skills, host, client, run, verify, checkSkillFiles, put } = fixture(t);
  await assert.rejects(verify({ appOutDir }), /Rust host/);
  assert.throws(() => checkSkillFiles(skills), /Rust CLI/);
  for (const invalid of [undefined, '', backend, join(backend, 'missing'), put(join(backend, '../empty'), '')]) {
    assert.throws(() => verify.verifyBackend(backend, { host: invalid, client }), /Rust host/);
    assert.throws(() => verify.verifyBackend(backend, { host, client: invalid }), /Rust CLI/);
  }
  assert.throws(() => verify.verifyBackend(backend, { host: client, client }), /host does not match/);
  assert.throws(() => verify.verifyBackend(backend, { host, client: host }), /Outdated skill file/);
  assert.equal(run.mock.callCount(), 0);
});

test('reject runtime fragments inside and outside the backend before execution', async t => {
  const { appOutDir, backend, host, client, run, verify, put } = fixture(t);
  put(join(appOutDir, 'resources/extra/CoreCLR.dll'));
  await assert.rejects(verify.verifyRust({ appOutDir }, { host, client }), /CoreCLR.dll/);
  put(join(backend, 'PowerSupplyStudio.runtimeconfig.json'));
  assert.throws(() => verify.verifyBackend(backend, { host, client }), /unexpected backend files/);
  assert.equal(run.mock.callCount(), 0);
});

test('only the bundled Rust CLI reporting the current API and full suite passes', async t => {
  const { appOutDir, host, client, exe, run, verify } = fixture(t);
  assert.equal(verify, verify.verifyRust);
  await verify({ appOutDir }, { host, client });
  const [file, args, options] = run.mock.calls[0].arguments;
  assert.equal(file, exe);
  assert.deepEqual(args, ['--self-test']);
  assert.equal(options.env.DP200_API_TOKEN, undefined);
  for (const result of ['700 checks', '699 checks (Rust, API 1.2.3, 50 operations)',
    '700 checks (Rust, API 1.2.2, 50 operations)', '700 checks (Rust, API 1.2.3, 49 operations)']) {
    run.mock.mockImplementation(() => 'Offline self-test passed: ' + result);
    await assert.rejects(verify({ appOutDir }, { host, client }), /native CLI failed/);
  }
});
