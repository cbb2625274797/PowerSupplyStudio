// Windows x64: node tests/rust-instances.check.mjs <win-unpacked>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { verifyHost } from './fixtures/fake-atk-dp.mjs';

let phase = 'setup', calls = 0, selection = '';
const live = new Set();
const history = [];

async function start(ctx) {
  phase = 'offline bootstrap';
  const child = spawn(ctx.exe, ['--electron-host', '--no-hardware'], ctx.options);
  const closed = new Promise(resolve => child.once('close', resolve));
  const host = { child, closed };
  live.add(host);
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
    closed.then(() => { throw new Error('early exit'); }),
  ]);
  assert.ok(line.startsWith(prefix));
  const { instanceId, token, endpoint, rustTools, managedSequence } = JSON.parse(line.slice(prefix.length));
  assert.ok(rustTools === true && managedSequence === false);
  assert.ok(/^[a-f0-9]{32}$/.test(instanceId) && /^[a-f0-9]{64}$/.test(token));
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint));
  const name = instanceId + '.json';
  const raw = readFileSync(join(ctx.registry, name), 'utf8');
  const record = JSON.parse(raw);
  assert.ok(record.pid === child.pid && record.instanceId === instanceId);
  assert.equal(record.port, Number(new URL(endpoint).port));
  assert.ok(/^[1-9]\d+$/.test(record.startedFileTime));
  for (const prev of history) {
    assert.ok(prev.name !== name && prev.token !== token);
    if (live.has(prev)) assert.notEqual(prev.record.port, record.port);
  }
  Object.assign(host, { name, record, raw, token, id: ['--instance', instanceId], url: ['--base-url', endpoint] });
  history.push(host);
  return host;
}

async function stop(host, eof = false) {
  const timer = setTimeout(() => host.child.kill(), 8000);
  host.child.stdin.end(eof ? '' : '\n');
  const code = await host.closed;
  clearTimeout(timer);
  live.delete(host);
  assert.equal(code, 0);
}

function checkRegistry(dir) {
  phase = 'registration ownership and cleanup';
  assert.deepEqual(readdirSync(dir).sort(), [...live].map(h => h.name).sort());
  for (const host of live) {
    const raw = readFileSync(join(dir, host.name), 'utf8');
    assert.equal(raw, host.raw);
    assert.ok(history.every(h => !raw.includes(h.token)));
  }
}

async function check() {
  assert.ok(process.platform === 'win32' && process.arch === 'x64' && process.argv.length === 3);
  const source = resolve(process.argv[2], 'resources/backend');
  assert.ok([source, tmpdir()].every(p => /^[a-z]:[\\/]/i.test(p)));
  const cwd = mkdtempSync(join(tmpdir(), 'pss-instances-'));
  const registry = join(cwd, 'runtime');
  const exe = join(cwd, 'PowerSupplyStudio.exe');
  const relative = 'skills/dp200-studio/bin/dp200.exe';
  const cli = join(cwd, relative);
  mkdirSync(registry);
  mkdirSync(dirname(cli), { recursive: true });
  copyFileSync(join(source, 'PowerSupplyStudio.exe'), exe);
  verifyHost(exe);
  copyFileSync(join(source, relative), cli);
  const pe = readFileSync(cli);
  const offset = pe.readUInt32LE(0x3c);
  assert.ok(pe.readUInt16LE(0) === 0x5a4d && pe.readUInt32LE(offset) === 0x4550 &&
    pe.readUInt16LE(offset + 4) === 0x8664 && !(pe.readUInt16LE(offset + 22) & 0x2000) &&
    ['rustc', '--instance', 'DP200_API_TOKEN', 'dp200-preset-update'].every(s => pe.includes(s)));
  const { SystemRoot } = process.env;
  const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), HOME: cwd, USERPROFILE: cwd,
    TEMP: cwd, TMP: cwd, LOCALAPPDATA: cwd, APPDATA: cwd, PSS_OFFLINE_RUNTIME_DIR: registry };
  const options = { cwd, windowsHide: true, env };
  const ctx = { registry, exe, options };

  // Negative cases must fail at discovery, before authentication. Never supply a token there.
  function inspect(dir, selector, host, reason = 'no verified instance') {
    calls++;
    selection = selector[0] ?? 'auto';
    const childEnv = { ...env, PSS_OFFLINE_RUNTIME_DIR: dir };
    if (host) childEnv.DP200_API_TOKEN = host.token;
    const result = spawnSync(cli, [...selector, 'inspect'], { ...options, env: childEnv,
      encoding: 'utf8', input: '', timeout: 15000 });
    assert.ok(!result.error && result.status === (host ? 0 : 2));
    assert.ok(history.every(h => !result.stdout.includes(h.token) && !result.stderr.includes(h.token)));
    selection = '';
    if (!host) {
      assert.ok(!result.stdout.trim() && result.stderr.includes('discovery: ' + reason));
      return;
    }
    const state = JSON.parse(result.stdout);
    assert.ok(state.sourceKind === 'none' && state.isConnected === false && state.outputOn === null);
  }

  // Keep test records separate from host-owned files. Only use our live children's PIDs and ports.
  function invalid(label, owner, fields, url) {
    phase = label;
    const dir = mkdtempSync(join(cwd, 'fixture-'));
    writeFileSync(join(dir, owner.name), JSON.stringify({ ...owner.record, ...fields }), { flag: 'wx' });
    for (const selector of [[], owner.id, url]) inspect(dir, selector);
  }

  const a = await start(ctx);
  checkRegistry(registry);
  const b = await start(ctx);
  checkRegistry(registry);
  phase = 'simultaneous selection';
  inspect(registry, [], null, 'multiple instances');
  for (const host of [a, b]) {
    for (const selector of [host.id, host.url]) inspect(registry, selector, host);
  }
  // Positive control: an alternate directory must actually be read, not silently ignored.
  phase = 'isolated registry control';
  const control = mkdtempSync(join(cwd, 'fixture-'));
  writeFileSync(join(control, a.name), a.raw, { flag: 'wx' });
  inspect(control, [], a);
  invalid('other live listener', a, { port: b.record.port }, b.url);
  invalid('wrong schema', a, { schemaVersion: 2 }, a.url);
  invalid('wrong product', a, { product: 'Other' }, a.url);
  phase = 'EOF exit';
  await stop(b, true);
  checkRegistry(registry);
  phase = 'survivor';
  inspect(registry, [], a);
  const c = await start(ctx);
  checkRegistry(registry);
  phase = 'restart';
  assert.notEqual(b.record.startedFileTime, c.record.startedFileTime);
  // Model PID reuse without waiting for Windows to recycle a PID or querying an exited process.
  invalid('stale creation time', b, { pid: c.record.pid, port: c.record.port }, c.url);
  inspect(registry, c.id, c);
  await stop(a);
  checkRegistry(registry);
  phase = 'restarted survivor';
  inspect(registry, [], c);
  await stop(c);
  checkRegistry(registry);
  phase = 'empty after exit';
  for (const selector of [[], c.id, c.url]) inspect(registry, selector);
}

try {
  await check();
} catch {
  // Never print assertion details, child output, bootstrap data or process arguments.
  console.error('FAIL:', phase, 'CLI checks attempted:', calls, selection);
  process.exitCode = 1;
} finally {
  const results = await Promise.allSettled([...live].map(h => stop(h)));
  if (results.some(r => r.status === 'rejected')) {
    console.error('FAIL: offline child shutdown');
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log('PASS: Rust offline instances, 3 hosts,', calls, 'read-only CLI checks');
