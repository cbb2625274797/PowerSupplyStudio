import type { SampleQuery, TelemetryBatch, TelemetrySample, WaveBlock } from '@shared/pss';

const modes = ['Off', 'Cv', 'Cc', 'Fault'];

const SIZE = 512;
const originalKey = Symbol.for('pss.waveOriginal');
const packedKey = Symbol.for('pss.packedWave');

// No per-field boxed doubles. A visited point needs only a stable handle;
// scanning the entire trace never expands the archive into full JS records.
class WavePoint implements TelemetrySample {
  readonly #rows: Float64Array;
  readonly #pos: number;
  constructor(readonly sequence: number, rows: Float64Array, pos: number) {
    this.#rows = rows;
    this.#pos = pos;
    Object.freeze(this);
  }
  get sampledAt() { return this.#rows[this.#pos]; }
  get voltageV() { return this.#rows[this.#pos + 1]; }
  get currentA() { return this.#rows[this.#pos + 2]; }
  get powerW() { return this.#rows[this.#pos + 3]; }
  get temperatureC() { return this.#rows[this.#pos + 4]; }
  get energyWh() { return this.#rows[this.#pos + 5]; }
  get capacityAh() { return this.#rows[this.#pos + 6]; }
  get workSeconds() { return Math.floor(this.#rows[this.#pos + 7] / 8); }
  get mode() { return modes[(this.#rows[this.#pos + 7] >>> 1) & 3]; }
  get outputOn() { return (this.#rows[this.#pos + 7] & 1) !== 0; }

  toJSON(): TelemetrySample {
    return record(this.sequence, this.#rows, this.#pos);
  }
}

function record(sequence: number, rows: Float64Array, pos: number): TelemetrySample {
  const status = rows[pos + 7];
  return {
    sequence, sampledAt: rows[pos], voltageV: rows[pos + 1], currentA: rows[pos + 2], powerW: rows[pos + 3],
    temperatureC: rows[pos + 4], energyWh: rows[pos + 5], capacityAh: rows[pos + 6],
    workSeconds: Math.floor(status / 8), mode: modes[(status >>> 1) & 3], outputOn: (status & 1) !== 0,
  };
}

// Slabs own exactly their accepted wire words, never a whole IPC buffer.
// The identity cache belongs to the slab, not a particular history snapshot.
class WaveSlab {
  private readonly points: TelemetrySample[];
  constructor(readonly first: number, readonly rows: Float64Array) {
    this.points = new Array(rows.length / 8);
  }
  point(sequence: number): TelemetrySample {
    const slot = sequence - this.first;
    return this.points[slot] ??= new WavePoint(sequence, this.rows, slot * 8);
  }
}

// Coalesce the usual 3-4 point polls without retaining one backing buffer
// per poll. Only the allocator can write, and never to an issued slot.
let pool = new Float64Array(0);
let used = 0;
function smallBatch(first: number, count: number, rows: Float64Array) {
  const samples = new Array<TelemetrySample>(count);
  const words = count * 8;
  if (used + words > pool.length) {
    pool = new Float64Array(SIZE * 8);
    used = 0;
  }
  for (let i = 0; i < words; i++) pool[used + i] = rows[i];
  for (let i = 0; i < count; i++) samples[i] = new WavePoint(first + i, pool, used + i * 8);
  used += words;
  return samples;
}

export interface PackedWave {
  first: number;
  slabs: WaveSlab[];
  count: number;
  point(index: number): TelemetrySample;
}

// Keep the batch interface at the App boundary. History reads the slabs
// directly, never the array proxy. No IPC buffer survives in a retained slab.
function sampleArray(first: number, count: number, rows: Float64Array): TelemetrySample[] {
  if (!count) return [];
  if (count <= 32) return smallBatch(first, count, rows);
  const slabs: WaveSlab[] = [];
  for (let i = 0; i < count; i += SIZE) {
    slabs.push(new WaveSlab(first + i, rows.slice(i * 8, Math.min(count, i + SIZE) * 8)));
  }
  const packed: PackedWave = { first, count, slabs, point };
  const samples = new Array<TelemetrySample>(count);
  // Dense own keys for slice, map, entries and JSON. A write detaches the
  // array from the fast path so edited batches use ordinary reference semantics.
  samples.fill(slabs.at(-1)!.point(first + count - 1));
  let detached = false;
  function index(key: string | symbol) {
    if (detached || typeof key !== 'string') return -1;
    const i = Number(key);
    return Number.isInteger(i) && i >= 0 && i < count && String(i) === key ? i : -1;
  }
  function point(i: number) {
    const sequence = first + i;
    return slabs[Math.floor(i / SIZE)].point(sequence);
  }
  function detach() {
    if (!detached) for (let i = 0; i < count; i++) samples[i] = point(i);
    detached = true;
  }
  return new Proxy(samples, {
    get(target, key, receiver) {
      if (!detached && key === packedKey) return packed;
      const i = index(key);
      return i < 0 ? Reflect.get(target, key, receiver) : point(i);
    },
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      const i = index(key);
      if (descriptor && i >= 0) descriptor.value = point(i);
      return descriptor;
    },
    defineProperty(target, key, descriptor) { detach(); return Reflect.defineProperty(target, key, descriptor); },
    deleteProperty(target, key) { detach(); return Reflect.deleteProperty(target, key); },
  });
}

// Keep provenance on the batch, not the mutable array. A shallow batch copy
// with replaced samples must not silently reattach the original wire summaries.
type DecodedBatch = TelemetryBatch & { [originalKey]?: PackedWave | TelemetrySample[] };
export function decodeWavePage({ epoch, lostSamples, nextCursor, count, rows }: WaveBlock): DecodedBatch {
  const first = nextCursor - count;
  const groups = Math.floor(nextCursor / 128) - Math.floor(first / 128);
  if (!Number.isSafeInteger(nextCursor) || !(rows instanceof Float64Array) || !Number.isSafeInteger(first) || first < 0
    || !Number.isInteger(count) || count < 0 || count > 8192 || rows.length !== count * 8 + groups * 60)
    throw new Error('波形数据块不完整。');
  for (let i = 0, j = 0; i < count; i++, j += 8) {
    const status = rows[j + 7];
    if (!Number.isSafeInteger(status) || status < 0 || status >= 2 ** 35
      || !Number.isSafeInteger(rows[j]) || Math.abs(rows[j]) > 8640000000000000
      || !Number.isFinite(rows[j + 1]) || !Number.isFinite(rows[j + 2]) || !Number.isFinite(rows[j + 3])
      || !Number.isFinite(rows[j + 4]) || !Number.isFinite(rows[j + 5]) || !Number.isFinite(rows[j + 6]))
      throw new Error('波形样本无效。');
  }
  const samples = sampleArray(first, count, rows);
  const packed = (samples as TelemetrySample[] & { [packedKey]?: PackedWave })[packedKey];
  return { epoch, lostSamples, nextCursor, samples, scopeBlocks: groups ? rows.subarray(count * 8) : undefined,
    [originalKey]: packed ?? samples.slice() };
}

export async function readWavePage(query: SampleQuery): Promise<TelemetryBatch> {
  return decodeWavePage(await window.pss.getWaveBlock(query));
}
