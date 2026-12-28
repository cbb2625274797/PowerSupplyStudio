// Validate our own completed build, not a downloaded installer. Extract the
// actual NSIS payload without running Setup, changing shortcuts or starting BLE.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { verifyHost } from './fixtures/fake-atk-dp.mjs';

assert.ok(process.platform === 'win32' && process.arch === 'x64' && process.argv.length === 3,
  'node tests/rust-release.check.mjs <Rust artifact directory>');
const require = createRequire(import.meta.url);
const project = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const { version } = require('../package.json');
const { buildEnv } = require('../build/build-skill.cjs');
const { verifyRust } = require('../build/verify-skill.cjs');
// Reuse the exact archive and block-map tools resolved for electron-builder.
const tools = createRequire(require.resolve('builder-util'));
const { path7za } = tools('7zip-bin');
const { appBuilderPath } = tools('app-builder-bin');
const root = resolve(process.argv[2]);
const original = join(root, 'win-unpacked');
const stem = join(root, 'PowerSupplyStudio-' + version + '-Rust-x64');
const installer = stem + '-Setup.exe';
const home = mkdtempSync(join(tmpdir(), 'DP200 发布核验 '));
const options = { cwd: home, env: buildEnv(), windowsHide: true, encoding: 'utf8', timeout: 120000 };
console.log('Release verification:', home);

function manifest(dir, rel = '') {
  const rows = [];
  for (const name of readdirSync(join(dir, rel)).sort()) {
    const file = join(rel, name);
    const path = join(dir, file);
    const entry = lstatSync(path);
    if (entry.isDirectory()) rows.push(...manifest(dir, file));
    else {
      assert.ok(entry.isFile(), 'Unexpected link or special file: ' + file);
      rows.push({ file, bytes: entry.size, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') });
    }
  }
  return rows;
}

const reference = manifest(original);
const exe = join(original, 'resources/backend/PowerSupplyStudio.exe');
const client = join(original, 'resources/backend/skills/dp200-studio/bin/dp200.exe');
verifyHost(exe);
assert.ok(reference.some(row => row.file === 'Power Supply Studio.exe'));
assert.ok(reference.some(row => row.file === join('resources', 'app.asar')));
assert.ok(!reference.some(row => /(?:^|[\\/])(?:coreclr|clrjit|hostfxr|hostpolicy|mscoree|python\d*|System\..*)\.dll$|\.(?:runtimeconfig|deps)\.json$/i.test(row.file)));
writeFileSync(join(home, 'files.json'), JSON.stringify(reference, null, 2), { flag: 'wx' });
const bytes = reference.reduce((total, item) => total + item.bytes, 0);
const blockmap = join(home, 'setup.blockmap');
execFileSync(appBuilderPath, ['blockmap', '--input', installer, '--output', blockmap], options);
assert.ok(gunzipSync(readFileSync(blockmap)).equals(gunzipSync(readFileSync(installer + '.blockmap'))),
  'NSIS block map does not match the final installer');

// The NSIS container has data on both sides of the embedded 7z. Slice out
// precisely that payload before testing, so no trailing-data warning is ignored.
const listing = execFileSync(path7za, ['l', '-slt', '-t7z', installer], options);
const offset = Number(/^Offset = (\d+)\r?$/m.exec(listing)?.[1]);
const size = Number(/^Physical Size = (\d+)\r?$/m.exec(listing)?.[1]);
const container = readFileSync(installer);
assert.ok(offset > 0 && size > 0 && offset + size <= container.length);
assert.equal(container.subarray(0, 2).toString(), 'MZ');
const payload = join(home, 'setup-payload.7z');
writeFileSync(payload, container.subarray(offset, offset + size), { flag: 'wx' });

for (const [name, file] of [['NSIS', payload], ['ZIP', stem + '.zip']]) {
  const appOutDir = join(home, name, 'win-unpacked');
  execFileSync(path7za, ['t', file], options);
  execFileSync(path7za, ['x', file, '-o' + appOutDir, '-aos'], options);
  assert.deepEqual(manifest(appOutDir), reference);
  await verifyRust({ appOutDir }, { host: exe, client });
  const check = join(project, 'tests/rust-host.check.mjs');
  execFileSync(process.execPath, [check, join(appOutDir, 'resources/backend/PowerSupplyStudio.exe')],
    { ...options, stdio: 'inherit' });
  console.log('PASS:', name, reference.length, 'files,', bytes, 'bytes; CRC, SHA-256, CLI and offline HTTP');
}
