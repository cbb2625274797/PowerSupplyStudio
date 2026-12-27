// Windows x64 + MSVC: node electron/tests/rust-cli.check.mjs <host.exe> <dp200.exe> [--legacy-m4]
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeSdk, verifyHost } from './fixtures/fake-atk-dp.mjs';

const args = process.argv.slice(2);
const legacy = args.includes('--legacy-m4');
if (legacy) args.splice(args.indexOf('--legacy-m4'), 1);
const [source, client] = args.map(p => resolve(p));
assert.equal(process.platform, 'win32');
assert.ok(args.length === 2 && [source, client].every(p => /^[a-z]:[\\/].+\.exe$/i.test(p)));
const root = mkdtempSync(join(tmpdir(), 'pss-cli-'));
console.log('Offline CLI evidence:', root);
const contract = JSON.parse(readFileSync(new URL('../../Api/openapi.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''));
const report = row => appendFileSync(join(root, 'checks.jsonl'), JSON.stringify(row) + '\n');
const hex = bytes => randomBytes(bytes).toString('hex');
// Frozen Python on Chinese Windows can ignore PYTHONUTF8 and emit CP936 on pipes.
// Keep UTF-8 strict for the Rust client.
report({ mode: legacy ? 'legacy-m4' : 'strict' });
function decode(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (error) {
    if (!legacy) throw error;
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}
const actions = new Set();
let count = 0, phase = 'setup';

// Legacy stdout is a stream of pretty-printed JSON values (preview, then receipt).
// Do not include child output, process options or JSON parser errors in diagnostics.
function documents(text) {
  const values = [];
  let start = 0, depth = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && '[{'.includes(c)) depth++;
    else if (!quoted && ']}'.includes(c) && --depth === 0) {
      values.push(JSON.parse(text.slice(start, i + 1)));
      start = i + 1;
    }
  }
  assert.ok(!text.slice(start).trim());
  return values;
}

async function suite(fake, test) {
  const cwd = join(root, fake ? 'fixture' : 'offline');
  const host = join(cwd, 'PowerSupplyStudio.exe');
  const cli = join(cwd, 'skills/dp200-studio/bin/dp200.exe');
  mkdirSync(dirname(cli), { recursive: true });
  copyFileSync(source, host);
  verifyHost(host);
  copyFileSync(client, cli);
  const { SystemRoot } = process.env;
  const env = { SystemRoot, PATH: join(SystemRoot, 'System32'), LOCALAPPDATA: cwd, APPDATA: cwd,
    USERPROFILE: cwd, HOME: cwd, TEMP: cwd, TMP: cwd, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
  const runtime = join(cwd, 'PowerSupplyStudio/runtime');
  if (fake) {
    // No --no-hardware here: exercise only the newly compiled fixture, never a packaged DLL.
    phase = 'build fixture';
    // The build helper inherits its environment, unlike the test processes.
    const build = { ...env };
    for (const key of ['ProgramFiles(x86)', 'ProgramFiles', 'ProgramW6432', 'ProgramData', 'ComSpec',
      'SystemDrive', 'windir', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'OS']) build[key] = process.env[key];
    process.env = build;
    copyFileSync(fakeSdk(), join(cwd, 'AtkDpNative.dll'));
  } else env.PSS_OFFLINE_RUNTIME_DIR = join(cwd, 'registry');
  phase = 'bootstrap';
  const child = spawn(host, fake ? ['--electron-host'] : ['--electron-host', '--no-hardware'],
    { cwd, env, windowsHide: true });
  const exit = once(child, 'close');
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
    const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
    assert.ok(line.startsWith(prefix));
    const { endpoint, token, instanceId } = JSON.parse(line.slice(prefix.length));
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(endpoint) && /^[a-f0-9]{64}$/i.test(token));
    assert.ok(/^[a-f0-9]{32}$/.test(instanceId));
    const registry = env.PSS_OFFLINE_RUNTIME_DIR ?? runtime;
    const record = JSON.parse(readFileSync(join(registry, instanceId + '.json'), 'utf8'));
    assert.equal(record.pid, child.pid);
    assert.equal(record.port, Number(new URL(endpoint).port));
    const selector = ['--instance', instanceId];
    function run(args, expected = 0, { select = selector, auth = token, binary = cli } = {}) {
      const action = args[0] === '--write' ? args[1] : args[0];
      phase = (fake ? 'fixture ' : '') + (++count) + ' ' + action;
      if (fake) assert.ok(['state', 'inspect', 'dp200-settings', 'dp200-presets', 'dp200-details',
        'dp200-bluetooth-name', 'devices'].includes(args[0]));
      const start = performance.now();
      const result = spawnSync(binary, [...select, ...args], { cwd, windowsHide: true, timeout: 25000,
        input: '', maxBuffer: 5 * 1024 * 1024,
        env: { ...env, DP200_API_TOKEN: auth } });
      report({ phase, expected, exit: result.status, ms: Math.round(performance.now() - start) });
      assert.ok(!result.error && result.status === expected);
      for (const stream of [result.stdout, result.stderr]) {
        assert.ok(!stream.includes(token) && (!auth || !stream.includes(auth)));
      }
      const docs = documents(decode(result.stdout));
      if (expected === 5) assert.ok(result.stderr.includes('trigger telemetry sample does not match'));
      if (expected === 3 && auth !== token) assert.ok(result.stderr.includes('401'));
      if (expected === 2) assert.ok(decode(result.stderr).trim());
      if (expected === 0) actions.add(action);
      return docs;
    }
    const read = (...args) => {
      const docs = run(args);
      assert.equal(docs.length, 1);
      return docs[0];
    };
    // Diagnostic only for the old strict Python sample validator. No fallback for native CLI failures.
    async function legacyPage(query) {
      const url = new URL('/api/v1/trigger/samples', endpoint);
      url.search = new URLSearchParams(query);
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + token },
        redirect: 'error', signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200);
      return res.json();
    }
    await test({ run, read, cli, instanceId, endpoint, record, registry, cwd, legacyPage });
  } finally {
    child.stdin.end('\n');
    const timeout = setTimeout(() => child.kill(), 8000);
    const [code] = await exit;
    clearTimeout(timeout);
    assert.equal(code, 0);
  }
}

async function until(check) {
  const end = performance.now() + 15000;
  do {
    const value = check();
    if (value) return value;
    await delay(100);
  } while (performance.now() < end);
  throw Error('timeout');
}

function httpError(value, status, code) {
  assert.deepEqual(Object.keys(value).sort(), ['code', 'httpStatus', 'message', 'requestId']);
  assert.equal(value.httpStatus, status);
  assert.ok(value.message && value.code);
  if (code) assert.equal(value.code, code);
  assert.match(value.requestId, /^[a-f0-9]{32}$/);
}

async function offline({ run, read, cli, instanceId, endpoint, record, registry, cwd, legacyPage }) {
  const inspect = { apiVersion: contract.info.version, sourceKind: 'none', isConnected: false,
    hasTelemetry: false, outputOn: null };
  assert.deepEqual(read('inspect'), inspect);
  for (const select of [[], ['--base-url', new URL(endpoint).origin]]) {
    assert.deepEqual(run(['inspect'], 0, { select }), [inspect]);
  }
  for (const select of [['--instance', hex(16)], ['--base-url', 'http://localhost:1234'],
    ['--instance', instanceId, '--base-url', endpoint]]) {
    assert.deepEqual(run(['inspect'], 2, { select }), []);
  }
  // Valid-looking registration, but not this process creation time. Keep the evidence.
  const stale = hex(16);
  writeFileSync(join(registry, stale + '.json'), JSON.stringify({ ...record, instanceId: stale, startedFileTime: '1' }));
  assert.deepEqual(run(['inspect'], 2, { select: ['--instance', stale] }), []);
  const foreign = join(cwd, 'other/skills/dp200-studio/bin/dp200.exe');
  mkdirSync(dirname(foreign), { recursive: true });
  copyFileSync(cli, foreign);
  assert.deepEqual(run(['inspect'], 2, { binary: foreign }), []);
  for (const auth of ['', hex(12)]) assert.deepEqual(run(['state'], 2, { auth }), []);
  assert.deepEqual(run(['state'], 3, { auth: hex(32) }), []);
  for (const args of [['simulate-start'], ['--write', 'state'], ['samples', '--limit', '2001'],
    ['logs', '--limit', '0'], ['trigger-samples', '--capture-id', 'bad'], ['--write', 'ble-connect', '--device-name', 'missing'],
    ['--write', 'automation-timer-update', '--program-json', '{"totalSeconds":2,"totalSeconds":1,"outputOffAtEnd":true}'],
    ['--write', 'trigger-config-update', '--rules-json', '{}'], ['--write', 'replay-start', '--file-name', '../invalid.csv']]) assert.deepEqual(run(args, 2), []);
  assert.deepEqual(read('devices'), []);
  assert.deepEqual(read('replay-files'), []);
  assert.equal(read('latest').sample, null);
  assert.equal(read('openapi').info.version, contract.info.version);
  assert.equal(read('settings').presets.length, 10);
  assert.equal(read('state').sourceKind, 'none');

  function write(args, route, body, expected = 0) {
    const docs = run(['--write', ...args], expected);
    const [method, path] = route.split(' ');
    assert.deepEqual(docs[0], { action: 'write request preview', method, path: '/api/v1/' + path, body });
    assert.equal(docs.length, expected === 2 ? 1 : 2);
    if (!expected && !/^(settings\/(refresh|presets\/\d$)|automation\/programs\/)/.test(path)) {
      assert.equal(docs[1].outcome, 'confirmed');
      assert.ok(docs[1].operationId && docs[1].state);
      if (body.expectedSessionId) assert.equal(docs[1].sessionId, body.expectedSessionId);
    }
    return docs[1];
  }
  for (const op of ['start', 'stop']) {
    httpError(write(['scan-' + op], 'POST ble/scan/' + op, {}, 3), 409, 'hardware_disabled');
  }
  const { sessionId, state } = write(['simulate-start'], 'POST simulation/start', {});
  assert.match(sessionId, /^[a-f0-9]{32}$/);
  assert.equal(state.sourceKind, 'simulation');
  assert.equal(state.outputOn, false);
  const sid = ['--session', sessionId];
  const body = { expectedSessionId: sessionId };
  await until(() => read('state').hasTelemetry);
  write(['simulate-start'], 'POST simulation/start', {}, 2);
  write(['output', '--session', stale, '--on'], 'PUT control/output', { expectedSessionId: stale, enabled: true }, 2);
  assert.equal(read('state').outputOn, false);
  for (const cmd of ['settings', 'presets', 'details', 'bluetooth-name']) {
    httpError(run(['dp200-' + cmd, ...sid], 3)[0], 409);
  }
  const rev = ['--revision', stale];
  for (const args of [['ble-disconnect'], ['dp200-statistics-clear'], ['dp200-settings-update', ...rev, '--volume-level', '1'],
    ['dp200-preset-select', ...rev, '--index', '1'], ['dp200-preset-update', ...rev, '--index', '2', '--set-millivolts', '5000'],
    ['dp200-bluetooth-name-update', ...rev, '--name', 'Test']]) {
    const preview = run(['--write', ...args, ...sid], 2);
    assert.equal(preview.length, 1);
    assert.equal(preview[0].body.expectedSessionId, sessionId);
  }
  for (const args of [['output', '--on', '--off'], ['trigger-arm', ...sid],
    ['dp200-settings-update', ...rev, '--panel-locked', 'true', '--volume-level', '1'],
    ...['NaN', '30.001', '1.2345'].map(v => ['setpoints', '--voltage', v, '--current', '1'])]) {
    assert.deepEqual(run(['--write', ...args, ...sid], 2), []);
  }

  write(['refresh', '--meter-index', '1', '--wave-index', '2'], 'PUT settings/refresh', { meterIndex: 1, waveIndex: 2 });
  const preset = { name: '仿真 A', voltage: 4, current: 1, enabled: true };
  write(['preset-update', '--index', '2', '--name', legacy ? preset.name : ' 仿真 A ', '--voltage', '4', '--current', '1', '--enabled', 'true'],
    'PUT settings/presets/2', preset);
  write(['settings-save'], 'POST settings/save', {});
  const settings = read('settings');
  assert.deepEqual([settings.meterIndex, settings.waveIndex], [1, 2]);
  assert.deepEqual(settings.presets[2], { ...preset, index: 2 });
  write(['preset-apply', ...sid, '--index', '2'], 'POST settings/presets/2/apply', body);
  assert.equal(read('state').voltageSetpoint, 4);
  write(['setpoints', ...sid, '--voltage', '5.125', '--current', '1'], 'PUT control/setpoints',
    { ...body, voltage: 5.125, current: 1 });
  assert.deepEqual(read('settings'), { ...settings, voltageSetpoint: 5.125, currentSetpoint: 1 });
  const current = read('state');
  assert.deepEqual([current.voltageSetpoint, current.currentSetpoint], [5.125, 1]);
  write(['limits', ...sid, '--ovp', '6', '--ocp', '3', '--opp', '10'], 'PUT control/limits',
    { ...body, ovp: 6, ocp: 3, opp: 10 });
  const rules = { ...read('trigger-config'), preTriggerSeconds: 0.05, postTriggerSeconds: 0.075,
    autoSave: false, singleShot: true, conditions: [{ signal: 'Current', comparison: 'GreaterThan',
      threshold: 0.15, upperThreshold: 0, durationMilliseconds: 10, enabled: true }] };
  const configure = ['trigger-config-update', '--rules-json', JSON.stringify(rules)];
  write(configure, 'PUT trigger/config', rules);
  assert.deepEqual(read('trigger-config'), rules);
  write(['trigger-arm', ...sid], 'POST trigger/arm', body);
  assert.equal(read('trigger-status').isArmed, true);
  write(configure, 'PUT trigger/config', rules, 2);
  write(['trigger-disarm', ...sid], 'POST trigger/disarm', body);
  assert.equal(read('trigger-status').isArmed, false);
  write(['record-stop', ...sid], 'POST recording/stop', body, 2);
  write(['record-start', ...sid], 'POST recording/start', body);
  const recording = performance.now();
  write(['record-start', ...sid], 'POST recording/start', body, 2);
  write(['trigger-arm', ...sid], 'POST trigger/arm', body);
  await delay(100);
  const output = (enabled, exit = 0) => write(['output', ...sid, enabled ? '--on' : '--off'],
    'PUT control/output', { ...body, enabled }, exit);
  output(true);
  assert.deepEqual(read('inspect'), { ...inspect, sourceKind: 'simulation', isConnected: true, hasTelemetry: true, outputOn: true });
  const capture = await until(() => read('trigger-captures').find(c => c.isComplete));
  assert.equal(capture.sessionId, sessionId);
  const id = ['--capture-id', capture.id];
  const sampleArgs = ['trigger-samples', ...id, '--cursor', String(capture.triggerIndex), '--limit', '1'];
  let page;
  if (legacy) {
    // M4 serializes workSeconds, which is outside the old Python client's nine-field allowlist.
    assert.deepEqual(run(sampleArgs, 5), []);
    page = await legacyPage({ captureId: capture.id, cursor: capture.triggerIndex, limit: 1 });
    assert.ok(Number.isInteger(page.samples[0].workSeconds));
    report({ legacyMismatch: 'trigger-samples: workSeconds', exit: 5 });
  } else page = read(...sampleArgs);
  assert.equal(page.captureId, capture.id);
  assert.equal(page.samples.length, 1);
  assert.ok(Number.isInteger(page.samples[0].mode));
  assert.ok(Number.isInteger(page.samples[0].workSeconds) && page.samples[0].workSeconds >= 0);
  assert.deepEqual(read('trigger-samples', ...id, '--cursor', String(capture.sampleCount)),
    { captureId: capture.id, total: capture.sampleCount, nextCursor: capture.sampleCount, samples: [] });
  assert.equal(page.total, capture.sampleCount);
  assert.equal(page.nextCursor, capture.triggerIndex + 1);
  assert.ok(page.samples[0].current > 0.15);
  write(['trigger-save', ...id], 'POST trigger/save', { captureId: capture.id });
  assert.match(read('trigger-captures')[0].csvFileName, /\.csv$/);
  assert.ok(read('latest').sample);
  const first = read('samples', '--limit', '3');
  const next = read('samples', '--epoch', String(first.epoch), '--cursor', String(first.nextCursor), '--limit', '3');
  assert.equal(next.requestedCursor, first.nextCursor);
  assert.equal(next.nextCursor, first.nextCursor + 3);
  // Keep enough playback time for several independent processes even with a fast native CLI.
  // The host automatically ends replay at the last CSV timestamp.
  const remaining = 3000 - (performance.now() - recording);
  if (remaining > 0) await delay(remaining);
  output(false);
  assert.equal(read('state').outputOn, false);
  write(['record-stop', ...sid], 'POST recording/stop', body);
  const recordingWindowMs = Math.round(performance.now() - recording);
  const files = read('replay-files');
  assert.equal(files.length, 1);
  assert.ok(files[0].sizeBytes > 200);
  const file = { fileName: files[0].fileName };
  const replay = performance.now();
  write(['replay-start', '--file-name', file.fileName], 'POST replay/start', file);
  const overlay = read('state');
  assert.equal(overlay.isReplaying, true);
  assert.equal(overlay.sourceKind, 'replay');
  assert.equal(overlay.canControl, false);
  output(true, 2);
  write(['replay-stop'], 'POST replay/stop', {});
  report({ recordingWindowMs, replayCheckMs: Math.round(performance.now() - replay) });
  const resumed = read('state');
  assert.equal(resumed.isReplaying, false);
  assert.equal(resumed.sessionId, sessionId);
  assert.equal(resumed.sourceKind, 'simulation');
  assert.equal(resumed.outputOn, false);
  write(['replay-stop'], 'POST replay/stop', {}, 2);

  const programs = read('automation-programs');
  programs.sequence.groups[0].steps = [{ name: '恒压', voltage: 3, current: 0.8, output: true, dwellSeconds: 30 }];
  programs.sweep = { target: 'Voltage', start: 2, stop: 3, step: 0.5, dwellSeconds: 30, outputOffAtEnd: true };
  programs.timer = { totalSeconds: 60, outputOffAtEnd: true };
  if (!legacy) {
    // A partial last interval is not an extra point. Save this boundary program but never run it.
    const edge = { ...programs.sweep, start: 0, stop: 19.9995, step: 0.001 };
    const saveSweep = sweep => write(['automation-sweep-update', '--program-json', JSON.stringify(sweep)],
      'PUT automation/programs/sweep', sweep);
    assert.deepEqual(saveSweep(edge).sweep, edge);
    assert.deepEqual(read('automation-programs').sweep, edge);
    assert.deepEqual(write(['automation-timer-update', '--program-json', JSON.stringify(programs.timer)],
      'PUT automation/programs/timer', programs.timer).sweep, edge);
    assert.deepEqual(run(['--write', 'automation-sweep-update', '--program-json', JSON.stringify({ ...edge, stop: 20 })], 2), []);
    assert.deepEqual(saveSweep(programs.sweep).sweep, programs.sweep);
    assert.equal(read('automation').isRunning, false);
  }
  for (const kind of ['sequence', 'sweep', 'timer']) {
    const program = programs[kind];
    const update = ['automation-' + kind + '-update', '--program-json', JSON.stringify(program)];
    const route = 'PUT automation/programs/' + kind;
    assert.deepEqual(write(update, route, program)[kind], program);
    assert.deepEqual(read('automation-programs')[kind], program);
    write(['automation-run', ...sid, '--program', kind], 'POST automation/run', { ...body, program: kind });
    assert.equal(read('automation').isRunning, true);
    if (kind === 'timer') {
      output(true, 2);
      write(update, route, program, 2);
      write(['emergency-stop', ...sid], 'POST control/emergency-stop', body);
      assert.equal(read('state').outputOn, false);
    } else write(['automation-stop', ...sid], 'POST automation/stop', body);
    assert.equal(read('automation').isRunning, false);
  }
  write(['automation-stop', ...sid], 'POST automation/stop', body, 2);
  write(['fault-clear', ...sid], 'POST control/fault/clear', body);
  assert.equal(read('state').fault, null);
  assert.equal(read('logs', '--limit', '1').length, 1);
}

async function fixture({ read, run, cwd }) {
  const state = await until(() => {
    const s = read('state');
    return s.isConnected && s.hasTelemetry && s;
  });
  assert.equal(state.sourceKind, 'hardware');
  assert.match(readFileSync(join(cwd, 'events.txt'), 'utf8'), /fake-abi-1/);
  const sid = ['--session', state.sessionId];
  assert.equal(read('inspect').sourceKind, 'hardware');
  const settings = read('dp200-settings', ...sid);
  assert.equal(settings.settings.overpowerDeciwatts, 2000);
  assert.match(settings.revision, /^[a-f0-9]{32}$/);
  const presets = read('dp200-presets', ...sid);
  assert.equal(presets.groups.length, 10);
  assert.equal(presets.groups[9].setMillivolts, 5000);
  assert.equal(read('dp200-details', ...sid).details.transport, 'BLE');
  httpError(run(['dp200-bluetooth-name', ...sid], 3)[0], 409);
}

try {
  await suite(false, offline);
  await suite(true, fixture);
  report({ passed: count, successfulActions: [...actions] });
  console.log('Passed:', count, 'CLI invocations;', actions.size, 'distinct successful actions.');
} catch (error) {
  const location = error.stack?.match(/rust-cli\.check\.mjs:\d+:\d+/)?.[0];
  report({ failed: phase, location });
  console.error('Failed:', phase, location);
  process.exitCode = 1;
}
