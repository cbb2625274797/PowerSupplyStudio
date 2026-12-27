// No Electron or host needed. Test arbitrary byte boundaries on the same
// mixed text/binary reader as packaged Electron, including multi-byte lines.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compile } from './telemetry-fixture.mjs';

const { WavePipe } = compile('../../src/wavePipe.ts')();
const { decodeWavePage } = compile('wavePage.ts')();
const id = 'a'.repeat(32);
const epoch = 'c16088e6-8c5b-41a3-bed8-e78d7038aaa7';
const header = (bytes, result = {}) => Buffer.from('PSS_ELECTRON_BLOCK ' + JSON.stringify({ id, bytes, result }) + '\n');
function read(stream, step) {
  const calls = [];
  const reader = new WavePipe(line => calls.push(line), (key, data) => {
    assert.equal(key, id);
    calls.push(data);
  }, () => calls.push(false));
  for (let i = 0; i < stream.length; i += step) reader.push(stream.subarray(i, i + step));
  return calls;
}

test('compact pipe: binary newlines, Unicode splits, concatenated empty and nonempty frames', () => {
  const data = Buffer.alloc(256, 0xff);
  data.write('\nPSS_ELECTRON_TOOL_REPLY {"id":"a"}\r\nPSS_ELECTRON_BLOCK {}\n', 8);
  const stream = Buffer.concat([Buffer.from('控制行\r\n'), header(data.length, { epoch }), data,
    header(0, { epoch }), Buffer.from('结束\n')]);
  for (const n of [1, 2, 7, 31, 127, 256, stream.length]) {
    const replies = read(stream, n);
    assert.equal(replies.length, 4);
    assert.equal(replies[0], '控制行');
    assert.equal(replies[1].epoch, epoch);
    assert.ok(replies[1].rows instanceof Float64Array);
    assert.deepEqual(Buffer.from(replies[1].rows.buffer), data);
    assert.equal(replies[2].rows.length, 0);
    assert.equal(replies[3], '结束');
  }
});

test('compact pipe: full 1 MiB frames are independent of the bounded text line', () => {
  const body = Buffer.alloc(1024 * 1024, 10);
  const stream = Buffer.concat([header(body.length), body, Buffer.from('next\n')]);
  for (const n of [16384, 65532, 65536, stream.length]) {
    const [reply, line] = read(stream, n);
    assert.deepEqual(Buffer.from(reply.rows.buffer), body);
    assert.equal(line, 'next');
  }
  assert.deepEqual(read(stream.subarray(0, -10), 999), []);
  assert.deepEqual(read(Buffer.from('中'.repeat(85000) + '\n' + 'a'.repeat(10000) + '\n'), 500000).map(s => s.length), [85000, 10000]);
});

test('compact pipe: corrupt control frames cannot turn payloads into text commands', () => {
  for (const bad of [header(-8), header(0.5), header(17), header('8'), header(1048584), header(0, null), header(0, []),
    Buffer.from('PSS_ELECTRON_BLOCK {\n'), Buffer.from('a'.repeat(262145) + '\n')]) {
    const stream = Buffer.concat([bad, Buffer.from('PSS_ELECTRON_TOOL_REPLY {}\n'), header(0)]);
    assert.deepEqual(read(stream, 712), [false]);
  }
});

const page = (rows, count = 1, nextCursor = count) => ({ rows, nextCursor, count, epoch, lostSamples: 0 });
test('compact decoder: six f64 channels, 35-bit counter/flags and cross-page scope suffix', () => {
  const rows = new Float64Array(4 * 8 + 60);
  const stamp = Date.UTC(2026, 0, 1);
  const values = [1.0000076293945312, -0, 3.123456789012345, -1.5, Number.MIN_VALUE, 1e30];
  for (let i = 0; i < 4; i++) rows.set([stamp + i, ...values, (2 ** 32 - 1) * 8 + i * 2 + i % 2], i * 8);
  rows.fill(10, 32);
  const block = decodeWavePage(page(rows, 4, 130));
  assert.deepEqual(block.scopeBlocks, new Float64Array(60).fill(10));
  for (const [i, row] of block.samples.entries()) {
    assert.equal(row.sequence, 126 + i);
    assert.equal(row.sampledAt, stamp + i);
    assert.deepEqual([row.voltageV, row.currentA, row.powerW, row.temperatureC, row.energyWh, row.capacityAh], values);
    assert.equal(row.mode, ['Off', 'Cv', 'Cc', 'Fault'][i]);
    assert.equal(row.outputOn, i % 2 === 1);
    assert.equal(row.workSeconds, 4294967295);
  }
  assert.deepEqual(decodeWavePage(page(new Float64Array(0), 0)).samples, []);
});

test('compact decoder: malformed frames are rejected before any cursor acknowledgement', () => {
  for (const v of [page([]), page(new Float64Array(9)), page(new Float64Array(8), 1, 128),
    page(new Float64Array(8), 1, 0), page(new Float64Array(8), -1)]) assert.throws(() => decodeWavePage(v));
  for (let i = 0; i < 8; i++) {
    const words = new Float64Array(8);
    for (const n of [NaN, Infinity, -Infinity]) {
      words[i] = n;
      assert.throws(() => decodeWavePage(page(words)));
    }
  }
  for (const n of [-1, 0.5, 2 ** 35]) {
    const words = new Float64Array(8); words[7] = n;
    assert.throws(() => decodeWavePage(page(words)));
  }
});
