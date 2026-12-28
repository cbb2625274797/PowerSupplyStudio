// Exercise the actual child process. Never use an existing session, a fixed port or a real device.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Agent, request } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const exe = resolve(process.argv[2] ?? '../rust/host/target/release/pss-host.exe');
const localContract = JSON.parse(readFileSync(new URL('../../Api/openapi.json', import.meta.url), 'utf8').replace(/^\uFEFF/, ''));
const home = mkdtempSync(join(tmpdir(), 'dp200-rust-smoke-'));
const env = { ...process.env, TEMP: home, TMP: home, LOCALAPPDATA: home, PSS_OFFLINE_RUNTIME_DIR: join(home, 'runtime') };
delete env.DP200_API_TOKEN;
const boot = performance.now();
const child = spawn(exe, ['--electron-host', '--no-hardware'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
const exit = once(child, 'close');
// One isolated host, at most the twelve startup reads in flight. Never
// reuse this pool for another child or replay a request on socket failure.
const agent = new Agent({ keepAlive: true, maxSockets: 12, maxFreeSockets: 12 });
class ChunkedBody extends Array {}
let flushing = false, saveFailed = false, tail = '', partialId;
child.stderr.on('data', chunk => {
  const text = tail + chunk.toString('ascii');
  flushing ||= text.includes('PSS_ELECTRON_FLUSH captures');
  saveFailed ||= text.includes('PSS_ELECTRON_ERROR capture-save ');
  tail = text.slice(-48);
});
const lines = createInterface({ input: child.stdout });
let count = 0;
const seen = new Set();
const paths = new Set(Object.entries(localContract.paths).flatMap(([path, methods]) =>
  Object.keys(methods).filter(m => ['get', 'post', 'put'].includes(m)).map(m => m.toUpperCase() + ' ' + path)));
try {
  const first = await Promise.race([once(lines, 'line', { signal: AbortSignal.timeout(8000) }), exit.then(() => { throw Error('Host exited before bootstrap'); })]);
  const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
  assert.ok(first[0].startsWith(prefix));
  const { endpoint, token, instanceId, hostProtocol, rustTools, logHistory, managedSequence, compactWave, capturePlot, settingsGuard } = JSON.parse(first[0].slice(prefix.length));
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/?$/);
  assert.ok(/^[0-9a-f]{64}$/i.test(token));
  assert.match(instanceId, /^[0-9a-f]{32}$/);
  assert.equal(hostProtocol, 'PSS_RUST_HOST_M6');
  assert.equal(rustTools, true);
  assert.equal(logHistory, true);
  assert.equal(compactWave, 1);
  assert.equal(capturePlot, 1);
  assert.equal(settingsGuard, 1);
  assert.equal(managedSequence, false);
  async function desktop(command, body = {}, ok = true) {
    const id = randomUUID().replaceAll('-', '');
    const response = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
    child.stdin.write('PSS_ELECTRON_TOOL ' + JSON.stringify({ id, command, body }) + '\n');
    const [line] = await response;
    assert.ok(Buffer.byteLength(line) < 256 * 1024);
    const prefix = 'PSS_ELECTRON_TOOL_REPLY ';
    assert.ok(line.startsWith(prefix));
    const reply = JSON.parse(line.slice(prefix.length));
    assert.equal(reply.id, id);
    assert.equal(reply.ok, ok, command + ': ' + reply.code);
    return reply.result ?? reply.code;
  }
  for (const command of ['capture-plot', 'capture-block']) {
    for (const body of [{}, { captureId: randomUUID(), cursor: 0, limit: 16385 },
      { captureId: randomUUID(), cursor: 0, limit: 1, path: 'unused' }])
      assert.equal(await desktop(command, body, false), 'invalid_request');
  }
  const regPath = join(home, 'runtime', instanceId + '.json');
  const reg = JSON.parse(readFileSync(regPath, 'utf8'));
  assert.equal(reg.pid, child.pid);
  assert.equal(reg.port, Number(new URL(endpoint).port));
  assert.equal(reg.apiVersion, localContract.info.version);
  assert.ok(!JSON.stringify(reg).includes(token));
  console.log('Isolated bootstrap (ms)', (performance.now() - boot).toFixed(1));
  async function call(method, name, body, status = 200, extra = {}) {
    const path = name.startsWith('/') ? name : '/api/v1/' + name;
    const headers = { Authorization: 'Bearer ' + token, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }), ...extra };
    let response, value;
    try {
      const chunks = body instanceof ChunkedBody;
      const bytes = chunks || body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      if (bytes) headers['Content-Length'] = bytes.length;
      if (chunks) headers['Transfer-Encoding'] = 'chunked';
      response = await new Promise((resolve, reject) => {
        const req = request(new URL(path, endpoint), { agent, method, headers, signal: AbortSignal.timeout(8000) }, res => {
          const parts = [];
          res.on('error', reject);
          res.on('data', data => parts.push(data));
          res.on('end', () => {
            if (!res.complete) return reject(new Error('Incomplete HTTP response'));
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) });
          });
        });
        req.on('error', reject);
        if (chunks) for (const part of body) req.write(part);
        req.end(bytes);
      });
      value = JSON.parse(response.body.toString('utf8'));
    } catch (error) {
      throw new Error(method + ' ' + path.split('?')[0] + ' expecting ' + status + ': '
        + (error.cause?.code ?? error.name) + ' after ' + count + ' successful checks');
    }
    assert.equal(response.status, status, method + ' ' + name + ' expected ' + status + ' received ' + response.status + ' ' + (value.code ?? ''));
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.match(response.headers['x-request-id'], /^[0-9a-f]{32}$/);
    if (status !== 200) assert.equal(value.requestId, response.headers['x-request-id']);
    if (status === 200 && method !== 'GET' && !/^(settings\/(refresh|presets\/\d$)|automation\/programs\/)/.test(name)) {
      assert.equal(value.outcome, 'confirmed');
      assert.ok(value.operationId && value.state);
    }
    count++;
    seen.add(method + ' ' + path.split('?')[0].replace(/presets\/\d/, 'presets/{index}'));
    return value;
  }
  const get = (name, status) => call('GET', name, undefined, status);
  const post = (name, body = {}, status) => call('POST', name, body, status);
  const put = (name, body, status) => call('PUT', name, body, status);
  async function until(check, name) {
    for (let n = 0; n < 120; n++) { const v = await check(); if (v) return v; await delay(20); }
    throw new Error('Timed out: ' + name);
  }
  const client = join(dirname(exe), 'skills/dp200-studio/bin/dp200.exe');
  if (existsSync(client)) {
    // The packaged CLI must locate this exact disposable host, validate its PID,
    // creation time, executable and port, and read the live contract and state.
    const check = spawnSync(client, ['--instance', instanceId, 'inspect'], {
      windowsHide: true, encoding: 'utf8', timeout: 20000, cwd: home,
      env: { ...env, DP200_API_TOKEN: token },
    });
    assert.equal(check.status, 0, 'Bundled CLI did not discover its offline child: ' + check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), { apiVersion: localContract.info.version,
      sourceKind: 'none', isConnected: false, hasTelemetry: false, outputOn: null });
    console.log('Bundled dp200.exe verified the isolated child via --instance inspect.');
  }
  const spec = await get('/openapi.json');
  assert.deepEqual(spec, localContract);
  const initial = await Promise.all(['state', 'telemetry/latest', 'telemetry/samples?cursor=0&limit=2000', 'settings', 'automation', 'automation/programs', 'ble/devices', 'replay/files', 'logs?limit=200', 'trigger/config', 'trigger/status', 'trigger/captures'].map(path => get(path)));
  assert.equal(initial[0].sourceKind, 'none');
  assert.equal(initial[0].rustTools, true);
  assert.equal(initial[1].sample, null);
  assert.equal(initial[3].presets.length, 10);
  assert.equal(initial[6].length, 0);
  assert.deepEqual(initial[5].sequence.groups[0].steps, []);
  assert.deepEqual(await desktop('log-page', { cursor: 0 }), { oldest: 0, end: 1, entries: initial[8] });
  for (const body of [{}, { cursor: 0, limit: 10 }, { cursor: -1 }, { cursor: 1.5 }, { cursor: '0' }, { cursor: 2 }]) {
    assert.equal(await desktop('log-page', body, false), 'invalid_request');
  }
  assert.equal(await desktop('managed-sequence', {}, false), 'unavailable');
  assert.equal(await desktop('managed-sequence', { path: 'arbitrary.json' }, false), 'invalid_request');
  await get('logs?limit=201', 422);
  await get('log-page', 404);
  await get('managed-sequence', 404);
  await call('GET', 'state', undefined, 401, { Authorization: '' });
  await call('GET', 'state', undefined, 403, { Cookie: 'test=1' });
  await call('POST', 'simulation/start', {}, 403, { Origin: 'https://test.invalid' });
  await call('POST', 'simulation/start', {}, 400, { 'Idempotency-Key': 'short' });
  await call('POST', 'simulation/start', {}, 415, { 'Content-Type': 'text/plain' });
  for (const size of [65536, 65537, 100000]) {
    // Whitespace + {} would be a valid start if an oversized body slipped through.
    const payload = '{}'.padEnd(size);
    const status = size === 65536 ? 422 : 413;
    const fixed = await post('simulation/start', size === 65536 ? '{"extra":1}'.padEnd(size) : payload, status);
    assert.equal(fixed.code, size === 65536 ? 'invalid_request' : 'body_too_large');
    if (size > 65536) {
      const stream = new ChunkedBody();
      for (let i = 0; i < size; i += 8192) stream.push(Buffer.from(payload.slice(i, i + 8192)));
      assert.equal((await post('simulation/start', stream, 413)).code, 'body_too_large');
    }
    assert.equal((await get('state')).sourceKind, 'none');
  }
  await post('simulation/start', { extra: true }, 422);
  await get('/openapi.json?extra=true', 422);
  await post('simulation/start', '{"x":1,"x":2}', 422);
  await call('POST', 'simulation/start', {}, 403, { 'Sec-Fetch-Site': 'cross-site' });
  await get('telemetry/samples?limit=2001', 422);
  await get('telemetry/samples?cursor=1&cursor=2', 422);
  await get('telemetry/samples?epoch=bad', 422);
  for (const path of ['ble/scan/start', 'ble/scan/stop', 'ble/connect']) {
    const body = path === 'ble/connect' ? { address: '0F1D00000000' } : {};
    assert.equal((await post(path, body, 409)).code, 'hardware_disabled');
  }
  const onceOnly = { 'Idempotency-Key': randomUUID() };
  const { sessionId, state } = await call('POST', 'simulation/start', {}, 200, onceOnly);
  assert.equal(state.sourceKind, 'simulation');
  assert.equal(state.outputOn, false);
  const sid = { expectedSessionId: sessionId };
  assert.equal((await call('POST', 'simulation/start', {}, 409, onceOnly)).code, 'duplicate_operation');
  assert.equal((await call('POST', 'settings/save', {}, 409, onceOnly)).code, 'idempotency_conflict');
  await put('control/output', { enabled: true }, 422);
  await put('control/output', { expectedSessionId: 'a'.repeat(32), enabled: true }, 409);
  await put('control/output', '{"expectedSessionId":"' + sessionId + '","enabled":false,"enabled":true}', 422);
  await put('control/setpoints', { ...sid, voltage: 1.2345, current: 1 }, 422);
  assert.equal((await get('state')).outputOn, false);
  assert.equal((await post('ble/disconnect', sid, 409)).code, 'hardware_disabled');
  for (const resource of ['settings', 'presets', 'details', 'bluetooth-name']) await get('dp200/' + resource + '?expectedSessionId=' + sessionId, 409);
  for (const resource of ['settings', 'presets', 'bluetooth-name']) await put('dp200/' + resource, sid, 409);
  for (const resource of ['presets/1/select', 'statistics/clear']) await post('dp200/' + resource, sid, 409);
  await put('settings/refresh', { waveIndex: 2, meterIndex: 2 });
  await put('settings/presets/0', { name: '仿真测试', voltage: 4, current: 1, enabled: true });
  assert.equal((await post('settings/presets/0/apply', sid)).state.voltageSetpoint, 4);
  await post('settings/save');
  const diagnostic = await desktop('snapshot');
  assert.equal(diagnostic.isSimulated, true);
  assert.equal(diagnostic.connected, false);
  assert.equal(diagnostic.canManage, false);
  assert.equal(diagnostic.supportsGatt, false);
  assert.equal(diagnostic.supportsRawFrames, false);
  assert.equal(await desktop('unknown', {}, false), 'invalid_request');
  assert.equal(await desktop('simulation-stop', { expectedSessionId: '0'.repeat(32) }, false), 'stale_session');
  for (const command of ['stop-measure', 'resume-measure']) assert.equal(await desktop(command, sid, false), 'not_controllable');
  assert.equal(await desktop('gatt', {}, false), 'invalid_request');
  assert.equal(await desktop('simulation-stop', { expectedSessionId: 'd'.repeat(32) }, false), 'stale_session');
  assert.equal(await desktop('simulation-load', { ...sid, profile: 3, ohms: 10 }, false), 'invalid_request');
  await put('simulation/load', { ...sid, profile: 0, ohms: 10 }, 404);
  assert.equal((await desktop('simulation-load', { ...sid, profile: 0, ohms: 10 })).outcome, 'confirmed');
  await put('control/setpoints', { ...sid, voltage: 5, current: 1 });
  await put('control/limits', { ...sid, ovp: 6, ocp: 3, opp: 10 });
  const confirmedLogs = (await get('logs')).map(row => row.message);
  assert.ok(confirmedLogs.includes('本地快捷预设已应用至仿真：设定电压 4.000 V / 设定电流 1.000 A（仿真）'));
  assert.ok(!confirmedLogs.some(message => message.includes('仿真测试') || message.includes(sessionId)));
  assert.deepEqual(confirmedLogs.filter(message => message.startsWith('仿真负载已更新')), ['仿真负载已更新：恒阻 10.00 Ω']);
  assert.ok(confirmedLogs.includes('电压与电流设定已确认：设定电压 5.000 V / 设定电流 1.000 A（仿真）'));
  assert.ok(confirmedLogs.includes('保护限值 OVP 6.0 V / OCP 3.0 A / OPP 10.0 W（仿真）'));
  const rule = { ...initial[9], autoSave: false, singleShot: true, preTriggerSeconds: 0.05, postTriggerSeconds: 0.075,
    conditions: [{ signal: 'Current', comparison: 'GreaterThan', threshold: 0.15, upperThreshold: 0, durationMilliseconds: 10, enabled: true }] };
  await put('trigger/config', rule);
  assert.deepEqual(await get('trigger/config'), rule);
  await post('trigger/arm', sid);
  await put('trigger/config', rule, 409);
  await post('trigger/disarm', sid);
  await post('recording/start', sid);
  assert.equal(await desktop('simulation-load', { ...sid, profile: 2, ohms: 2 }, false), 'recording_active');
  assert.deepEqual((await get('state')).simulationLoad, { profile: 0, ohms: 10 });
  await post('trigger/arm', sid);
  await delay(100);
  await put('control/output', { ...sid, enabled: true });
  const capture = await until(async () => (await get('trigger/captures'))[0], 'trigger');
  assert.equal(capture.sessionId, sessionId);
  assert.equal(capture.isComplete, true);
  assert.ok(capture.triggerIndex > 0);
  const page = await get('trigger/samples?captureId=' + capture.id + '&limit=2000');
  assert.equal(page.total, capture.sampleCount);
  assert.ok(page.samples[capture.triggerIndex].current > 0.15);
  assert.ok(page.samples.every(s => Number.isInteger(s.mode)));
  await post('trigger/save', { captureId: capture.id });
  const saved = (await get('trigger/captures'))[0];
  assert.match(saved.csvFileName, /\.csv$/);
  const samples = await get('telemetry/samples?cursor=0&limit=3');
  const next = await get('telemetry/samples?cursor=' + samples.nextCursor + '&epoch=' + samples.epoch + '&limit=3');
  assert.equal(next.requestedCursor, 3);
  assert.equal(next.nextCursor, 6);
  const measuredHz = (await get('state')).sampleRateHz;
  assert.ok(measuredHz > 20 && measuredHz < 70, 'expected measured simulation rate, not 100 Hz configuration');
  await post('recording/stop', sid);
  await get('replay/files?extra=1', 422);
  const files = await get('replay/files');
  assert.equal(files.length, 1);
  assert.ok(files[0].sizeBytes > 200);
  const programs = initial[5];
  await put('automation/programs/sequence', { ...programs.sequence, groups: [] });
  await post('automation/run', { ...sid, program: 'sequence' }, 422);
  programs.sequence.groups[0].steps = [{ name: '恒压', voltage: 3, current: 0.8, output: true, dwellSeconds: 0.08 }];
  for (const badName of [' ', 'x'.repeat(65)]) {
    const bad = structuredClone(programs.sequence);
    bad.groups[0].steps[0].name = badName;
    await put('automation/programs/sequence', bad, 422);
  }
  programs.timer.totalSeconds = 0.08;
  programs.sweep = { target: 'Voltage', start: 2, stop: 3, step: 0.5, dwellSeconds: 0.04, outputOffAtEnd: true };
  for (const [kind, program] of Object.entries(programs)) {
    const savedPrograms = await put('automation/programs/' + kind, program);
    assert.deepEqual(savedPrograms[kind], program);
    const before = await get('state');
    await post('automation/run', { ...sid, program: kind });
    await until(async () => !(await get('automation')).isRunning, 'automation ' + kind);
    const after = await get('state');
    assert.equal(after.automationStatus, '已完成');
    assert.equal((await get('automation')).progress, 1);
    for (const key of ['outputOn','voltageSetpoint','currentSetpoint']) assert.equal(after[key], before[key], kind + ' restore ' + key);
  }
  await put('automation/programs/timer', { totalSeconds: 5, outputOffAtEnd: false });
  await post('automation/run', { ...sid, program: 'timer' });
  const running = await until(async () => {
    const status = await get('automation');
    return status.currentStep && status;
  }, 'timer countdown');
  assert.equal(running.status, '定时运行中');
  assert.match(running.currentStep, /^剩余 [0-5]\.\d 秒$/);
  assert.equal(running.events.at(-1).message, '定时 5 s · 保持，无写入');
  assert.equal(running.events.filter(e => e.message.startsWith('扫描 ')).length, 3);
  assert.ok(!(await get('logs')).some(e => e.message.startsWith('扫描 ')));
  assert.equal(await desktop('simulation-load', { ...sid, profile: 2, ohms: 2 }, false), 'busy');
  await put('control/output', { ...sid, enabled: false }, 409);
  assert.equal((await post('automation/stop', sid)).state.outputOn, false);
  await put('control/output', { ...sid, enabled: true });
  await post('automation/run', { ...sid, program: 'timer' });
  assert.equal((await post('control/emergency-stop', sid)).state.outputOn, false);
  assert.equal((await get('automation')).isRunning, false);
  await put('control/limits', { ...sid, ovp: 1, ocp: 1, opp: 20 });
  await put('control/output', { ...sid, enabled: true });
  await until(async () => (await get('state')).fault, 'protection');
  assert.equal((await get('state')).outputOn, false);
  const protectedSample = (await get('telemetry/latest')).sample;
  assert.deepEqual([protectedSample.voltage, protectedSample.current, protectedSample.power, protectedSample.outputOn], [0, 0, 0, false]);
  assert.equal((await put('control/output', { ...sid, enabled: true }, 409)).code, 'fault_latched');
  assert.equal(await desktop('simulation-load', { ...sid, profile: 2, ohms: 2 }, false), 'fault_latched');
  await post('control/fault/clear', sid);
  // Replay is a read-only telemetry overlay, not a disconnect or an output command.
  await put('control/limits', { ...sid, ovp: 6, ocp: 3, opp: 10 });
  await put('control/output', { ...sid, enabled: true });
  await post('recording/start', sid);
  const file = { fileName: files[0].fileName };
  assert.equal((await post('replay/start', file, 409)).code, 'recording_active');
  await post('recording/stop', sid);
  const overlay = (await post('replay/start', file)).state;
  assert.equal(overlay.sourceKind, 'replay');
  assert.equal(overlay.sessionId, sessionId);
  assert.equal(overlay.isConnected, true);
  assert.equal(overlay.canControl, false);
  assert.equal(overlay.controlSurface, 'none');
  assert.equal(overlay.outputOn, true);
  assert.equal(overlay.hasTelemetry, true);
  assert.equal((await get('telemetry/latest')).sourceKind, 'replay');
  assert.equal((await put('control/output', { ...sid, enabled: true }, 409)).code, 'replay_read_only');
  assert.equal((await post('recording/start', sid, 409)).code, 'replay_read_only');
  assert.equal((await post('trigger/arm', sid, 409)).code, 'replay_read_only');
  const resumed = (await post('replay/stop')).state;
  assert.equal(resumed.sourceKind, 'simulation');
  assert.equal(resumed.sessionId, sessionId);
  assert.equal(resumed.outputOn, true);
  await post('replay/start', file);
  const stopped = (await post('control/emergency-stop', sid)).state;
  assert.equal(stopped.outputOn, false);
  assert.equal(stopped.isReplaying, false);
  assert.equal(stopped.sessionId, sessionId);
  assert.equal((await post('replay/stop', {}, 409)).code, 'not_replaying');
  assert.equal((await desktop('simulation-stop', sid)).state.sourceKind, 'none');
  await post('replay/start', { fileName: '../invalid.csv' }, 422);
  await post('replay/start', { fileName: files[0].fileName });
  const replayed = await until(async () => { const batch = await get('telemetry/samples?limit=2000'); return batch.samples.length >= 5 && batch; }, 'replay');
  assert.equal(replayed.sourceKind, 'replay');
  assert.notEqual(replayed.epoch, samples.epoch);
  await put('control/output', { ...sid, enabled: true }, 409);
  await post('replay/stop');
  await post('replay/start', { fileName: files[0].fileName.toUpperCase() });
  const finished = await until(async () => { const s = await get('state'); return !s.isReplaying && s; }, 'natural replay end');
  assert.equal(finished.sourceKind, 'none');
  assert.equal(finished.sampleRateHz, 0);
  assert.equal(finished.replayFileName, null);
  assert.equal((await get('telemetry/latest')).sample, null);
  assert.ok((await get('logs')).some(row => row.message === 'CSV 回放已结束'));
  const beforeClear = await desktop('log-page', { cursor: 0 });
  assert.deepEqual(beforeClear.entries, await get('logs'));
  await desktop('clear-host-logs');
  assert.equal((await get('logs')).length, 0);
  assert.deepEqual(await desktop('log-page', { cursor: 0 }), { oldest: beforeClear.end, end: beforeClear.end, entries: [] });
  assert.equal((await get('state')).sourceKind, 'none');
  // Exit in a long trigger window: the child must retain the partial record
  // after releasing the session and acknowledge its background disk drain.
  await put('trigger/config', { ...rule, autoSave: true, preTriggerSeconds: 0, postTriggerSeconds: 120,
    conditions: [{ ...rule.conditions[0], signal: 'Temperature', threshold: 0, durationMilliseconds: 0 }] });
  const manual = (await post('simulation/start')).state;
  assert.equal(manual.outputOn, false);
  const pair = { expectedSessionId: manual.sessionId, voltage: 7.125, current: 0.65 };
  await put('control/setpoints', pair);
  assert.equal((await get('settings')).voltageSetpoint, pair.voltage);
  assert.equal((await desktop('simulation-stop', { expectedSessionId: manual.sessionId })).state.sourceKind, 'none');
  const last = (await post('simulation/start')).state;
  await until(async () => (await get('state')).hasTelemetry, 'last simulation telemetry');
  await post('trigger/arm', { expectedSessionId: last.sessionId });
  const partial = await until(async () => { const s = await get('trigger/status'); return s.isCapturing && s; }, 'exit partial');
  partialId = partial.activeCaptureId;
  assert.match(partialId, /^[0-9a-f-]{36}$/);
  assert.deepEqual([...paths].filter(r => !seen.has(r)), []);
  console.log('PASS: ' + count + ' HTTP requests, ' + paths.size + ' contract routes covered including offline rejections.');
} finally {
  agent.destroy();
  child.stdin.end('\n');
  const timeout = setTimeout(() => child.kill(), 4000);
  const [code] = await exit;
  clearTimeout(timeout);
  assert.equal(code, 0);
  assert.ok(!existsSync(join(home, 'runtime')) || !readdirSync(join(home, 'runtime')).some(f => f.endsWith('.json')));
  console.log('Child exit and private registry cleanup confirmed. Test directory:', home);
}
const stores = readdirSync(home).filter(name => /^pss-offline-[a-f0-9]{32}$/.test(name));
assert.equal(stores.length, 1);
const savedPreferences = JSON.parse(readFileSync(join(home, stores[0], 'settings.rust.json'), 'utf8'));
assert.deepEqual([savedPreferences.voltageSetpoint, savedPreferences.currentSetpoint], [7.125, 0.65]);
assert.ok(!Object.hasOwn(savedPreferences, 'outputOn') && !Object.hasOwn(savedPreferences, 'checkpoint'));
console.log('Shutdown preferences: confirmed manual simulation pair persisted, no output switch.');
assert.equal(flushing, true);
assert.equal(saveFailed, false);
const captures = join(home, stores[0], 'captures');
const metadata = readdirSync(captures).find(n => n.endsWith(partialId.replaceAll('-', '') + '.json'));
assert.ok(metadata);
const final = JSON.parse(readFileSync(join(captures, metadata), 'utf8'));
assert.equal(final.postTriggerComplete, false);
assert.match(final.incompleteReason, /应用关闭/);
assert.ok(final.sampleCount >= 1 && final.csvFileName === metadata.replace(/json$/, 'csv'));
assert.equal(readFileSync(join(captures, final.csvFileName), 'utf8').trim().split('\n').length, final.sampleCount + 1);
console.log('Shutdown capture: partial window, CSV and metadata committed before exit.');
