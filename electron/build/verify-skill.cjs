const { execFileSync } = require('node:child_process');
const { lstatSync, readdirSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { root, requireFile, checkSkillFiles } = require('./build-skill.cjs');

// Check outside resources/backend too, before generating any installer or ZIP.
const managedFile = /^(?:(?:coreclr|clrjit|hostfxr|hostpolicy|mscoree|PowerSupplyStudio|System(?:\..*)?|Microsoft\..*)\.dll|dotnet\.exe)$|\.(?:runtimeconfig|deps)\.json$/i;
function rejectManagedFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) rejectManagedFiles(path);
    else if (!entry.isFile() || managedFile.test(entry.name)) throw new Error('Unexpected runtime file or link: ' + path);
  }
}

function verifyRustFiles(backend, host) {
  const entries = readdirSync(backend, { withFileTypes: true });
  const files = entries.map(entry => entry.name).sort();
  if (!lstatSync(backend).isDirectory() || files.join(',') !== 'AtkDpNative.dll,PowerSupplyStudio.exe,licenses,skills'
      || entries.some(entry => ['licenses', 'skills'].includes(entry.name) ? !entry.isDirectory() : !entry.isFile()))
    throw new Error('Standalone Rust package contains unexpected backend files: ' + files.join(', '));
  if (!readFileSync(join(backend, 'PowerSupplyStudio.exe')).equals(readFileSync(host)))
    throw new Error('Standalone host does not match this Rust build');
  const licenses = join(root, 'native/licenses');
  const names = readdirSync(licenses).sort();
  if (!names.length || names.some(name => managedFile.test(name)) ||
      names.join(',') !== readdirSync(join(backend, 'licenses')).sort().join(',') || names.some(name =>
    !lstatSync(join(backend, 'licenses', name)).isFile() ||
    !readFileSync(join(backend, 'licenses', name)).equals(readFileSync(join(licenses, name)))))
    throw new Error('Missing or modified SDK license documents');
}

function verifyBackend(backend, rust) {
  const host = requireFile(rust?.host, 'Rust host');
  const client = requireFile(rust?.client, 'Rust CLI');
  verifyRustFiles(backend, host);
  if (!readFileSync(join(backend, 'AtkDpNative.dll')).equals(readFileSync(join(root, 'native/AtkDpNative.dll'))))
    throw new Error('Packaged DP200 SDK does not match the source distribution');
  const bundled = checkSkillFiles(join(backend, 'skills'), client);
  const contract = join(root, 'Api/openapi.json');
  const schema = JSON.parse(readFileSync(contract, 'utf8').replace(/^\uFEFF/, ''));
  const version = schema.info.version;
  const methods = new Set(['get', 'post', 'put', 'delete', 'patch', 'head', 'options', 'trace']);
  const operations = Object.values(schema.paths).reduce((n, item) =>
    n + Object.keys(item).filter(key => methods.has(key)).length, 0);
  if (operations !== 50) throw new Error('Expected 50 API operations, got ' + operations);
  const entry = readFileSync(join(bundled, 'SKILL.md'), 'utf8');
  const guide = readFileSync(join(bundled, 'references/guide.md'), 'utf8');
  if (!/^name: dp200-studio\r?$/m.test(entry) || !entry.includes('references/guide.md') ||
      ![...guide.matchAll(/API\s*(?:版本\s*)?`?(\d+\.\d+\.\d+)\b/g)].some(match => match[1] === version))
    throw new Error('Update the Agent skill and guide to match the API contract before packaging');

  // Do not inherit API credentials or development tools.
  const windows = process.env.SystemRoot;
  const output = execFileSync(join(bundled, 'bin/dp200.exe'), ['--self-test'], {
    cwd: bundled, encoding: 'utf8', windowsHide: true, timeout: 120000,
    // The offline self-test deliberately exercises failing requests.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      SystemRoot: windows, WINDIR: windows, TEMP: tmpdir(), TMP: tmpdir(),
      PATH: `${join(windows, 'System32')};${windows}`,
    },
  });
  const check = /^Offline self-test passed: ([1-9]\d*) checks \(Rust, API ([\d.]+), (\d+) operations\)\r?$/m.exec(output);
  if (!check || Number(check[1]) < 700 || check[2] !== version || Number(check[3]) !== operations)
    throw new Error('Bundled native CLI failed to check the current contract and offline command suite');
  console.log(`Verified bundled dp200-studio skill and standalone client (API ${version}, ${operations} operations): ${check[0]}`);
}

async function verify({ appOutDir }, rust) {
  rejectManagedFiles(appOutDir);
  const locales = readdirSync(join(appOutDir, 'locales')).filter(file => file.endsWith('.pak')).sort();
  if (locales.join(',') !== 'en-US.pak,zh-CN.pak,zh-TW.pak')
    throw new Error('Expected the English, Simplified Chinese and Traditional Chinese locale packs');
  verifyBackend(resolve(appOutDir, 'resources/backend'), rust);
}

module.exports = verify;
module.exports.verifyRust = verify;
module.exports.verifyBackend = verifyBackend;
