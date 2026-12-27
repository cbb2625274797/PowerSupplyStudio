// Isolated Windows directory build. No dotnet publish, no WPF or CLR payload.
const { execFileSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { Arch, build, Platform } = require('electron-builder');
const { buildClient, checkSkillFiles, pythonEnv, root, source } = require('./build-skill.cjs');
const { verifyRust } = require('./verify-skill.cjs');

const projectDir = resolve(__dirname, '..');
const crate = join(root, 'rust/host');
const exec = (exe, args, overrides = {}) => execFileSync(exe, args, {
  cwd: projectDir, env: { ...pythonEnv(), ...overrides }, windowsHide: true, stdio: 'inherit',
});

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');
  const artifacts = join(projectDir, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const candidate = mkdtempSync(join(artifacts, 'rust-' + stamp + '-'));
  console.log('Isolated Rust build:', candidate);
  const backend = join(candidate, 'stage/backend');
  const staging = join(candidate, 'stage/dp200-staging');
  const target = join(crate, 'target');
  const triple = 'x86_64-pc-windows-msvc';
  const host = join(target, triple, 'release/pss-host.exe');
  // Apply to target crates only: the standalone host should not require an installed VC redistributable.
  exec('cargo', ['build', '--locked', '--release', '--target', triple, '--manifest-path', join(crate, 'Cargo.toml'), '--target-dir', target],
    { CARGO_ENCODED_RUSTFLAGS: '-Ctarget-feature=+crt-static' });
  mkdirSync(join(backend, 'licenses'), { recursive: true });
  copyFileSync(host, join(backend, 'PowerSupplyStudio.exe'));
  copyFileSync(join(root, 'native/AtkDpNative.dll'), join(backend, 'AtkDpNative.dll'));
  for (const name of readdirSync(join(root, 'native/licenses')))
    copyFileSync(join(root, 'native/licenses', name), join(backend, 'licenses', name));
  buildClient(staging);
  const skills = join(backend, 'skills');
  const bundle = join(skills, 'dp200-studio');
  for (const dir of ['references', 'bin']) mkdirSync(join(bundle, dir), { recursive: true });
  for (const name of ['SKILL.md', 'references/guide.md']) copyFileSync(join(source, name), join(bundle, name));
  copyFileSync(join(staging, 'dist/dp200.exe'), join(bundle, 'bin/dp200.exe'));
  checkSkillFiles(skills, staging);

  await build({
    projectDir,
    targets: Platform.WINDOWS.createTarget('dir', Arch.x64),
    publish: 'never',
    config: {
      directories: { output: candidate },
      // electron-builder concatenates arrays with package.json. Use a single
      // FileSet to replace (not append to) the default .NET publish directory.
      extraResources: { from: backend, to: 'backend', filter: ['**/*'] },
      afterPack: async context => {
        await verifyRust(context, { host, staging });
        const asar = require('@electron/asar');
        const archive = join(context.appOutDir, 'resources/app.asar');
        const assets = readdirSync(join(projectDir, 'out/renderer/assets'), { withFileTypes: true })
          .filter(entry => entry.isFile()).map(entry => join('out/renderer/assets', entry.name));
        if (!assets.some(name => name.endsWith('.js')) || !assets.some(name => name.endsWith('.css')))
          throw new Error('Missing renderer assets');
        for (const file of ['out/main/index.js', 'out/preload/index.cjs', 'out/preload/diagnostics.cjs',
          'out/renderer/index.html', 'out/renderer/diagnostics.html', 'out/renderer/icon.svg', ...assets]) {
          if (!asar.extractFile(archive, join(file)).equals(readFileSync(join(projectDir, file))))
            throw new Error('Outdated Electron file: ' + file);
        }
        exec(process.execPath, ['tests/rust-host.check.mjs', join(context.appOutDir, 'resources/backend/PowerSupplyStudio.exe')]);
      },
    },
  });
  console.log('Verified Rust directory:', join(candidate, 'win-unpacked'));
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
