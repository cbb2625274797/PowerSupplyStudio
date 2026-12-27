const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { root, script, pythonEnv, checkSkillFiles } = require('./build-skill.cjs');

// Check the actual unpacked resources before an installer can be generated.
function verifyDotnet(backend) {
  const runtime = JSON.parse(readFileSync(join(backend, 'PowerSupplyStudio.runtimeconfig.json'), 'utf8')).runtimeOptions;
  if (runtime.tfm !== 'net10.0' || ['Microsoft.NETCore.App', 'Microsoft.WindowsDesktop.App', 'Microsoft.AspNetCore.App']
    .some(name => !runtime.includedFrameworks?.some(f => f.name === name && /^10\.0\.\d+$/.test(f.version))))
    throw new Error('Expected the self-contained .NET 10 desktop and API runtimes');
  const replayDll = join(backend, 'pss_replay.dll');
  if (runtime.configProperties?.['PowerSupplyStudio.RustReplay'] === true) {
    const decoder = join(root, 'rust/replay/target/x86_64-pc-windows-msvc/release/pss_replay.dll');
    if (!readFileSync(replayDll).equals(readFileSync(decoder)))
      throw new Error('Packaged Rust replay decoder does not match this build');
  } else if (existsSync(replayDll)) {
    throw new Error('Unexpected Rust replay decoder in a managed build');
  }
}

function verifyRustFiles(backend, host) {
  const files = readdirSync(backend).sort();
  if (files.join(',') !== 'AtkDpNative.dll,PowerSupplyStudio.exe,licenses,skills')
    throw new Error('Standalone Rust package contains unexpected backend files: ' + files.join(', '));
  if (!readFileSync(join(backend, 'PowerSupplyStudio.exe')).equals(readFileSync(host)))
    throw new Error('Standalone host does not match this Rust build');
  const licenses = join(root, 'native/licenses');
  const names = readdirSync(licenses).sort();
  if (names.join(',') !== readdirSync(join(backend, 'licenses')).sort().join(',') || names.some(name =>
    !readFileSync(join(backend, 'licenses', name)).equals(readFileSync(join(licenses, name)))))
    throw new Error('Missing or modified SDK license documents');
}

async function verify({ appOutDir }, rust) {
  const backend = resolve(appOutDir, 'resources/backend');
  if (rust) verifyRustFiles(backend, rust.host);
  else verifyDotnet(backend);
  if (!readFileSync(join(backend, 'AtkDpNative.dll')).equals(readFileSync(join(root, 'native/AtkDpNative.dll'))))
    throw new Error('Packaged DP200 SDK does not match the source distribution');
  const locales = readdirSync(join(appOutDir, 'locales')).filter(file => file.endsWith('.pak')).sort();
  if (locales.join(',') !== 'en-US.pak,zh-CN.pak,zh-TW.pak')
    throw new Error('Expected the English, Simplified Chinese and Traditional Chinese locale packs');
  const bundled = checkSkillFiles(join(backend, 'skills'), rust?.client);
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

  // The Rust CLI checks its embedded contract during --self-test; the host
  // smoke suite also runs inspect against the actual staged child. Keep the
  // original source-client check for .NET builds without requiring Python here.
  if (!rust && Number(execFileSync('python', ['-I', '-X', 'utf8', '-c', [
    'import pathlib, runpy, sys',
    'if sys.version_info < (3, 11): raise SystemExit("Python 3.11+ is required")',
    'client = runpy.run_path(sys.argv[1])',
    'print(client["check_contract"](pathlib.Path(sys.argv[2]).read_bytes()))',
  ].join('\n'), script, contract], { env: pythonEnv(), encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim()) !== operations)
    throw new Error('The fallback client does not match the current API operations');

  // Allowlist the Windows environment: no inherited token, Python paths or virtualenv.
  const windows = process.env.SystemRoot;
  const output = execFileSync(join(bundled, 'bin/dp200.exe'), ['--self-test'], {
    cwd: bundled, encoding: 'utf8', windowsHide: true, timeout: 120000,
    // The offline self-test deliberately exercises failing requests.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      SystemRoot: windows, WINDIR: windows, TEMP: tmpdir(), TMP: tmpdir(),
      PATH: `${join(windows, 'System32')};${windows}`,
      PYTHONHOME: join(bundled, 'no-python-installed'),
    },
  });
  if (!/^Offline self-test passed: [1-9]\d* checks\b/m.test(output))
    throw new Error('Bundled dp200.exe did not confirm its offline self-test');
  if (rust) {
    const check = /^Offline self-test passed: (\d+) checks \(Rust, API ([\d.]+), (\d+) operations\)\r?$/m.exec(output);
    if (!check || Number(check[1]) < 700 || check[2] !== version || Number(check[3]) !== operations)
      throw new Error('Bundled native CLI failed to check the current contract and offline command suite');
  }
  console.log(`Verified bundled dp200-studio skill and standalone client (API ${version}, ${operations} operations): ${output.match(/^Offline self-test passed: .*$/m)[0]}`);
}

module.exports = context => verify(context);
module.exports.verifyRust = (context, rust) => verify(context, rust);
