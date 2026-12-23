const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { root, script, pythonEnv, checkSkillFiles } = require('./build-skill.cjs');

// Check the actual unpacked resources before an installer can be generated.
module.exports = async ({ appOutDir }) => {
  const bundled = checkSkillFiles(resolve(appOutDir, 'resources/backend/skills'));
  const contract = join(root, 'Api/openapi.json');
  const version = JSON.parse(readFileSync(contract, 'utf8').replace(/^\uFEFF/, '')).info.version;
  const entry = readFileSync(join(bundled, 'SKILL.md'), 'utf8');
  const guide = readFileSync(join(bundled, 'references/guide.md'), 'utf8');
  if (!/^name: dp200-studio\r?$/m.test(entry) || !entry.includes('references/guide.md') ||
      ![...guide.matchAll(/API\s*(?:版本\s*)?`?(\d+\.\d+\.\d+)\b/g)].some(match => match[1] === version))
    throw new Error('Update the Agent skill and guide to match the API contract before packaging');

  // Use the source client's inspect check, never a Python script from the package.
  const operations = execFileSync('python', ['-I', '-X', 'utf8', '-c', [
    'import pathlib, runpy, sys',
    'if sys.version_info < (3, 11): raise SystemExit("Python 3.11+ is required")',
    'client = runpy.run_path(sys.argv[1])',
    'print(client["check_contract"](pathlib.Path(sys.argv[2]).read_bytes()))',
  ].join('\n'), script, contract], { env: pythonEnv(), encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
  if (operations !== '45') throw new Error(`Expected 45 API operations, got ${operations}`);

  // Allowlist the Windows environment: no inherited token, Python paths or virtualenv.
  const windows = process.env.SystemRoot;
  const output = execFileSync(join(bundled, 'bin/dp200.exe'), ['--self-test'], {
    cwd: bundled, encoding: 'utf8', windowsHide: true, timeout: 120000,
    env: {
      SystemRoot: windows, WINDIR: windows, TEMP: tmpdir(), TMP: tmpdir(),
      PATH: `${join(windows, 'System32')};${windows}`,
      PYTHONHOME: join(bundled, 'no-python-installed'),
    },
  });
  if (!/^Offline self-test passed: [1-9]\d* checks\b/m.test(output))
    throw new Error('Bundled dp200.exe did not confirm its offline self-test');
  console.log(`Verified bundled dp200-studio skill and standalone client (API ${version}, ${operations} operations)`);
};
