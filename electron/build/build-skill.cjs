const { lstatSync, readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const source = join(root, '.agents/skills/dp200-studio');

function buildEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'DP200_API_TOKEN') delete env[key];
  }
  return env;
}

function requireFile(file, label) {
  const stat = typeof file === 'string' && file.trim() && lstatSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || !stat.size) throw new Error('Missing or invalid ' + label + ': ' + file);
  return file;
}

function requireRustSources() {
  for (const crate of ['host', 'cli']) {
    for (const input of ['Cargo.toml', 'Cargo.lock', 'src/main.rs'])
      requireFile(join(root, 'rust', crate, input), 'Rust ' + crate + ' input');
  }
}

// Both publish and afterPack must contain this exact tree, without links or caches.
function checkSkillFiles(skills, rustClient) {
  requireFile(rustClient, 'Rust CLI');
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
  for (const [file, original] of [
    ['SKILL.md', join(source, 'SKILL.md')],
    ['references/guide.md', join(source, 'references/guide.md')],
    ['bin/dp200.exe', rustClient],
  ]) {
    if (!readFileSync(join(folder, file)).equals(readFileSync(original)))
      throw new Error(`Outdated skill file: ${join(folder, file)}`);
  }
  return folder;
}

if (require.main === module) throw new Error('Run npm run build:skill to build the Rust host and CLI together');
module.exports = { root, source, buildEnv, requireFile, requireRustSources, checkSkillFiles };
