import assert from 'node:assert/strict';
import { mkdirSync, cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import verifySkill from '../build/verify-skill.cjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const src = join(root, '.agents/skills/dp200-studio');
const api = JSON.parse(readFileSync(join(root, 'Api/openapi.json'), 'utf8').replace(/^\uFEFF/, ''));
const version = api.info.version;
const { outputText } = ts.transpileModule(readFileSync(new URL('../src/agentAccess.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { makeAgentPrompt, copyText } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

function bundle(t) {
  const appOutDir = mkdtempSync(join(tmpdir(), '电源 Studio '));
  t.after(() => rmSync(appOutDir, { recursive: true, force: true }));
  const executable = join(appOutDir, 'resources/backend/PowerSupplyStudio.exe');
  const folder = join(dirname(executable), 'skills/dp200-studio');
  for (const file of ['SKILL.md', 'references/guide.md']) cpSync(join(src, file), join(folder, file));
  mkdirSync(join(folder, 'bin'));
  writeFileSync(join(folder, 'bin/dp200.exe'), Buffer.alloc(2048));
  return { executable, appOutDir, folder };
}

test('prompt pins the current host, bundled guide and standalone read-only command', t => {
  const { executable, folder } = bundle(t);
  for (const id of ['a'.repeat(32), 'b'.repeat(32)]) {
    const prompt = makeAgentPrompt(executable, id, version);
    assert.ok(prompt.includes(`"${folder}"`) && prompt.includes(`API ${version}`));
    const command = prompt.split('\r\n').find(line => line.includes('--instance'))?.split('：').at(-1);
    assert.ok(/^& [.]\\bin\\dp200[.]exe --instance [a-f0-9]{32} inspect$/.test(command));
    assert.equal(command.split(' ')[3], id);
    assert.doesNotMatch(prompt, /[\u0000-\u0009\u000b\u000c\u000e-\u001f]/);
    assert.match(prompt, /references\/guide\.md/);
    assert.doesNotMatch(prompt, /Bearer |[a-f0-9]{64}|https?:\/\/|--base-url|python/i);
  }
});

test('rejects invalid instance metadata and mismatched API guides', t => {
  const { executable, folder } = bundle(t);
  for (const bad of ['', 'a'.repeat(64), '../', 'http://127.0.0.1:1234', 'b'.repeat(32) + ' --write'])
    assert.throws(() => makeAgentPrompt(executable, bad, version));
  assert.throws(() => makeAgentPrompt(executable, 'a'.repeat(32), '0.0.0'));
  writeFileSync(join(folder, 'references/guide.md'), '# obsolete');
  assert.throws(() => makeAgentPrompt(executable, 'a'.repeat(32), version));
});

test('packaging and prompt creation refuse incomplete bundles', async t => {
  const { executable, appOutDir, folder } = bundle(t);
  const client = join(folder, 'bin/dp200.exe');
  for (const invalid of [true, false]) {
    if (invalid) writeFileSync(client, '# obsolete'); else rmSync(client);
    assert.throws(() => makeAgentPrompt(executable, 'a'.repeat(32), version));
    await assert.rejects(verifySkill({ appOutDir }));
  }
});

test('entry is portable and points at the running application instead of a source checkout', () => {
  const entry = readFileSync(join(src, 'SKILL.md'), 'utf8');
  assert.match(entry, /Get-Process/);
  assert.match(entry, /ToFileTimeUtc/);
  assert.doesNotMatch(entry, /[A-Z]:[\\/]|scripts[\\/]dp200\.py|Get-Clipboard/i);
});

test('copy returns status only; busy or stale clipboard never reports success', () => {
  let text = 'previous';
  const readText = () => text;
  assert.equal(copyText({ writeText() {}, readText }, 'prompt'), 'clipboard-error');
  assert.equal(copyText({ writeText() { throw new Error('busy'); }, readText }, 'prompt'), 'clipboard-error');
  assert.equal(copyText({ writeText(value) { text = value; }, readText }, 'prompt'), 'copied');
  assert.equal(text, 'prompt');
});
