// Always stage a fresh Rust backend from both locked crates.
const { execFileSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { Arch, build, Platform } = require('electron-builder');
const { buildEnv, root, source, requireFile, requireRustSources } = require('./build-skill.cjs');
const { verifyBackend, verifyRust } = require('./verify-skill.cjs');

const projectDir = resolve(__dirname, '..');
const exec = (exe, args, overrides = {}) => execFileSync(exe, args, {
  cwd: projectDir, env: { ...buildEnv(), ...overrides }, windowsHide: true, stdio: 'inherit',
});

function stage(backend) {
  requireRustSources();
  // The parent must already exist. Refuse even an empty pre-existing directory.
  mkdirSync(backend);
  const triple = 'x86_64-pc-windows-msvc';
  function buildRust(crate, binary) {
    const dir = join(root, 'rust', crate), target = join(dir, 'target');
    // Apply only to target crates: neither EXE should need an installed VC redistributable.
    exec('cargo', ['build', '--locked', '--release', '--target', triple, '--manifest-path', join(dir, 'Cargo.toml'), '--target-dir', target],
      { CARGO_ENCODED_RUSTFLAGS: '-Ctarget-feature=+crt-static' });
    return requireFile(join(target, triple, 'release', binary), 'Rust ' + crate + ' output');
  }
  const host = buildRust('host', 'pss-host.exe');
  const client = buildRust('cli', 'dp200.exe');
  mkdirSync(join(backend, 'licenses'));
  copyFileSync(host, join(backend, 'PowerSupplyStudio.exe'));
  copyFileSync(join(root, 'native/AtkDpNative.dll'), join(backend, 'AtkDpNative.dll'));
  for (const name of readdirSync(join(root, 'native/licenses')))
    copyFileSync(join(root, 'native/licenses', name), join(backend, 'licenses', name));
  const bundle = join(backend, 'skills/dp200-studio');
  for (const dir of ['references', 'bin']) mkdirSync(join(bundle, dir), { recursive: true });
  for (const name of ['SKILL.md', 'references/guide.md']) copyFileSync(join(source, name), join(bundle, name));
  copyFileSync(client, join(bundle, 'bin/dp200.exe'));
  return { host, client };
}

function verifyUi(appOutDir) {
  const asar = require('@electron/asar');
  const archive = join(appOutDir, 'resources/app.asar');
  const assets = readdirSync(join(projectDir, 'out/renderer/assets'), { withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join('out/renderer/assets', entry.name));
  if (!assets.some(name => name.endsWith('.js')) || !assets.some(name => name.endsWith('.css')))
    throw new Error('Missing renderer assets');
  for (const file of ['out/main/index.js', 'out/preload/index.cjs', 'out/preload/diagnostics.cjs',
    'out/renderer/index.html', 'out/renderer/diagnostics.html', 'out/renderer/icon.svg', ...assets]) {
    if (!asar.extractFile(archive, join(file)).equals(readFileSync(join(projectDir, file))))
      throw new Error('Outdated Electron file: ' + file);
  }
}

// Run even on a direct electron-builder invocation. A failed check prevents
// creation of either distributable.
async function afterPack(context) {
  if (context.electronPlatformName !== 'win32' || context.arch !== Arch.x64)
    throw new Error('Expected a Windows x64 package');
  const backend = join(context.appOutDir, 'resources/backend');
  const rust = stage(backend);
  await verifyRust(context, rust);
  verifyUi(context.appOutDir);
  exec(process.execPath, ['tests/rust-host.check.mjs', join(backend, 'PowerSupplyStudio.exe')]);
  exec(process.execPath, ['tests/rust-instances.check.mjs', context.appOutDir]);
  exec(process.execPath, ['tests/rust-electron.check.mjs', context.appOutDir, '--reject-host']);
  exec(process.execPath, ['tests/rust-electron.check.mjs', context.appOutDir, '--restart-budget']);
  exec(process.execPath, ['tests/rust-electron.check.mjs', context.appOutDir]);
  exec(process.execPath, ['tests/rust-settings.check.mjs', join(backend, 'PowerSupplyStudio.exe')]);
}

async function main(args) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');
  const [mode] = args;
  if (args.length > 1 || (args.length && !['--installer', '--host'].includes(mode)))
    throw new Error('Expected --installer, --host or no arguments');
  const artifacts = join(projectDir, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const candidate = mkdtempSync(join(artifacts, (mode === '--host' ? 'host-' : 'rust-') + stamp + '-'));
  console.log('Isolated Rust build:', candidate);
  if (mode === '--host') {
    const backend = join(candidate, 'backend');
    verifyBackend(backend, stage(backend));
    const exe = join(backend, 'PowerSupplyStudio.exe');
    exec(process.execPath, ['tests/rust-host.check.mjs', exe]);
    console.log('Verified Rust host:', exe);
    return;
  }
  const installer = mode === '--installer';
  const built = await build({
    projectDir,
    targets: Platform.WINDOWS.createTarget(installer ? ['nsis', 'zip'] : 'dir', Arch.x64),
    publish: 'never',
    config: { directories: { output: candidate } },
  });
  if (installer && !['-Setup.exe', '.zip'].every(ext => built.some(file => file.endsWith(ext))))
    throw new Error('Missing installer or ZIP');
  if (installer) exec(process.execPath, ['tests/rust-release.check.mjs', candidate]);
  console.log('Verified Rust directory:', join(candidate, 'win-unpacked'));
}

module.exports = afterPack;
if (require.main === module) main(process.argv.slice(2)).catch(err => {
  // Errors after electron-builder returns (e.g. an archive check) must also
  // fail the CLI, regardless of any still-pending builder cleanup handlers.
  console.error('Rust release validation failed:', err.message);
  process.exit(1);
});
