const { execFileSync } = require('node:child_process');
const { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const source = join(root, '.agents/skills/dp200-studio');
const script = join(source, 'scripts/dp200.py');
const staging = join(root, 'bin/Release/dp200-staging');


function pythonEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'DP200_API_TOKEN') delete env[key];
  }
  return env;
}

// Both publish and afterPack must contain this exact tree, without links or caches.
function checkSkillFiles(skills, rustClient) {
  const stagedScript = join(staging, 'dp200.py');
  const stagedExe = rustClient ?? join(staging, 'dist/dp200.exe');
  const folder = join(skills, 'dp200-studio');
  for (const [dir, directories, files] of [
    [skills, ['dp200-studio'], []],
    [folder, ['bin', 'references'], ['SKILL.md']],
    [join(folder, 'references'), [], ['guide.md']],
    [join(folder, 'bin'), [], ['dp200.exe']],
  ]) {
    if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a real directory: ${dir}`);
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.length !== directories.length + files.length || entries.some(entry =>
      !(entry.isDirectory() && directories.includes(entry.name)) && !(entry.isFile() && files.includes(entry.name))))
      throw new Error(`Missing or unexpected skill files in ${dir}`);
  }
  if (!rustClient && !readFileSync(stagedScript).equals(readFileSync(script)))
    throw new Error('dp200.py changed since the onefile build; rerun publish:host');
  for (const [file, original] of [
    ['SKILL.md', join(source, 'SKILL.md')],
    ['references/guide.md', join(source, 'references/guide.md')],
    ['bin/dp200.exe', stagedExe],
  ]) {
    if (!readFileSync(join(folder, file)).equals(readFileSync(original)))
      throw new Error(`Outdated skill file: ${join(folder, file)}`);
  }
  return folder;
}

// Only .NET fallback builds run PyInstaller. Rust builds verify their native binary directly.
function buildClient(staging) {
  const stagedScript = join(staging, 'dp200.py');
  mkdirSync(staging, { recursive: true });
  const options = { cwd: staging, env: { ...pythonEnv(), PYINSTALLER_CONFIG_DIR: join(staging, 'cache') }, stdio: 'inherit' };
  execFileSync('python', ['-I', '-c', [
    'import PyInstaller, sys, sysconfig',
    'if sys.version_info < (3, 11) or sysconfig.get_platform() != "win-amd64" or PyInstaller.__version__ != "6.19.0":',
    '    raise SystemExit("Requires Windows x64 Python 3.11+ and PyInstaller 6.19.0")',
  ].join('\n')], options);
  copyFileSync(script, stagedScript);
  execFileSync('python', ['-I', '-m', 'PyInstaller', '--onefile', '--clean', '--noconfirm', '--noupx', stagedScript], options);

}

function buildSkill() {
  const skills = join(root, 'bin/Release/publish-net10/skills');
  const folder = join(skills, 'dp200-studio');
  const scripts = join(folder, 'scripts');
  const bin = join(folder, 'bin');
  // Only this private workspace is disposable. Keep the exact build input for afterPack.
  rmSync(staging, { recursive: true, force: true });
  buildClient(staging);
  const stagedExe = join(staging, 'dist/dp200.exe');
  // Never recursively clean publish or follow a redirected legacy scripts directory.
  for (const dir of [skills, folder, scripts, bin]) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Expected a real directory: ${dir}`);
  }
  if (lstatSync(scripts, { throwIfNoEntry: false })) {
    rmSync(join(scripts, 'dp200.py'), { force: true });
    if (!readdirSync(scripts).length) rmdirSync(scripts);
  }
  mkdirSync(bin, { recursive: true });
  const target = join(bin, 'dp200.exe');
  const previous = lstatSync(target, { throwIfNoEntry: false });
  if (previous && (!previous.isFile() || previous.nlink !== 1))
    throw new Error(`Refusing to overwrite a linked or non-regular file: ${target}`);
  copyFileSync(stagedExe, target);
  checkSkillFiles(skills);
}

if (require.main === module) buildSkill();
module.exports = { root, source, script, pythonEnv, buildClient, checkSkillFiles };
