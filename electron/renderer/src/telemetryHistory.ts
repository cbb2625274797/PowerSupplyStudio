import type { PackedWave } from './wavePage';
import type { TelemetryBatch, TelemetrySample } from '@shared/pss';

// Match TelemetryRing: one full hour at 100 Hz with room to pan back.
export const MAX_RETAINED_SAMPLES = 400_000;
const PAGE = 512;
const packedKey = Symbol.for('pss.packedWave');
const originalKey = Symbol.for('pss.waveOriginal');
const BLOCK = 128;
const FIELDS = ['voltageV', 'currentA', 'powerW', 'temperatureC', 'energyWh', 'capacityAh'] as const;
const BLOCK_WORDS = FIELDS.length * 10;

// Put adjacent summaries in adjacent memory for the six-channel rolling
// reduction. The slices are disjoint and never recycled under a paused view.
let blockPool = new Float64Array(0);
let blockPos = 0;
function copyBlock(data: Float64Array, pos: number): Float64Array {
  if (blockPos === blockPool.length) {
    blockPool = new Float64Array(64 * BLOCK_WORDS);
    blockPos = 0;
  }
  const slot = blockPool.subarray(blockPos, blockPos + BLOCK_WORDS);
  slot.set(data.subarray(pos, pos + BLOCK_WORDS));
  blockPos += BLOCK_WORDS;
  return slot;
}

function validBlock(data: Float64Array, pos: number, first: TelemetrySample, last: TelemetrySample): boolean {
  for (let j = pos; j < pos + BLOCK_WORDS; j++) if (!Number.isFinite(data[j])) return false;
  for (const field of FIELDS) {
    const lo = data[pos + 2], hi = data[pos + 3];
    if (data[pos] !== first[field] || data[pos + 1] !== last[field]
      || lo > Math.min(data[pos], data[pos + 1]) || hi < Math.max(data[pos], data[pos + 1])
      || data[pos + 5] < 0 || data[pos + 7] < 0) return false;
    pos += 10;
  }
  return true;
}

// Flat index of block endings relative to the first retained page. Only
// copy on a new summary or page eviction, never per 3-point frame. Keep
// the exact ending within each slot for clipped and unaligned acquisitions.
type SummarySlot = { end: number; data: Float64Array };
type Slab = PackedWave['slabs'][number];
type HistoryPage = (TelemetrySample | Slab)[] & {
  // A slab slot at offset i addresses sequence zero + i. JSON rows still
  // occupy their own slots and retain the exact references passed to merge.
  zero?: number;
};

// Preview data and the fallback sorted by the scope are ordinary arrays.
export type TelemetrySeries = TelemetrySample[] | TelemetryHistory;

// React, paused views and the last painted frame can all hold different snapshots.
// Share sealed pages, not a mutable ring or a chain of previous snapshots.
export class TelemetryHistory {
  static readonly empty = new TelemetryHistory([], 0, 0, -1);

  private constructor(
    private readonly pages: HistoryPage[],
    private readonly offset: number,
    readonly length: number,
    private readonly lastUnordered: number,
    private lastBlockEnd = -1,
    private blocks: SummarySlot[] = [],
    // Only an unfinished absolute group can contaminate a later append.
    private readonly dirtyTail = -1,
  ) {}

  get hasScopeBlocks(): boolean { return this.lastBlockEnd >= BLOCK - 1; }
  get ordered(): boolean { return this.lastUnordered < 0; }

  at(index: number): TelemetrySample | undefined {
    if (index < 0) index += this.length;
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return undefined;
    const position = this.offset + index;
    const page = this.pages[Math.floor(position / PAGE)];
    const slot = position % PAGE;
    const row = page[slot];
    if (page.zero === undefined) return row as TelemetrySample;
    return 'sequence' in row ? row : row.point(page.zero + slot);
  }

  // Write [relative time, relative value, valid] triples for a built-in
  // channel without materialising a WavePoint per sample on first paint.
  // No underlying f64 storage is exposed to the caller or rounded in place.
  copyChannelTrace(first: number, end: number, field: typeof FIELDS[number], timeOrigin: number,
    valueOrigin: number, out: Float32Array): void {
    const word = FIELDS.indexOf(field) + 1;
    let cursor = 0;
    for (let pos = this.offset + first, stop = this.offset + end; pos < stop;) {
      const page = this.pages[Math.floor(pos / PAGE)];
      const from = pos % PAGE, limit = Math.min(PAGE, from + stop - pos);
      let i = from;
      while (i < limit) {
        const row = page[i];
        if ('sequence' in row) {
          // JSON, edited batches and the tiny, coalesced live polls.
          const value = row[field];
          const valid = value != null && Number.isFinite(value);
          out[cursor++] = row.sampledAt! - timeOrigin;
          out[cursor++] = valid ? value - valueOrigin : 0;
          out[cursor++] = valid ? 1 : 0;
          i++;
          continue;
        }
        // A clipped range may start or end inside a slab, cross a history
        // page, or abut rows from a different revision of the same source.
        const words = row.rows;
        let j = (page.zero! + i - row.first) * 8;
        do {
          out[cursor++] = words[j] - timeOrigin;
          out[cursor++] = words[j + word] - valueOrigin;
          out[cursor++] = 1;
          j += 8;
        } while (++i < limit && page[i] === row);
      }
      pos += limit - from;
    }
  }

  // The bridge assigns consecutive sequences from the host cursor. A sequence
  // match alone is not sufficient when an acquisition has been replaced.
  indexOf(sample: TelemetrySample, from = 0): number {
    if (!this.length) return -1;
    const index = sample.sequence - this.at(0)!.sequence;
    return index >= from && this.at(index) === sample ? index : -1;
  }

  sharesRange(start: number, other: TelemetryHistory, otherStart: number, count: number): boolean {
    for (let i = 0; i < count;) {
      const left = this.offset + start + i;
      const right = other.offset + otherStart + i;
      const a = this.pages[Math.floor(left / PAGE)], b = other.pages[Math.floor(right / PAGE)];
      if (left % PAGE === right % PAGE && a === b) {
        i += PAGE - left % PAGE;
      } else if (a && b && a.zero === b.zero && left % PAGE === right % PAGE && a[left % PAGE] === b[right % PAGE]) {
        // The copied tail still references the same slab. Don't instantiate
        // points for every retained slot on each three-sample poll.
        i++;
      } else {
        if (this.at(start + i) !== other.at(otherStart + i)) return false;
        i++;
      }
    }
    return true;
  }

  scopeBlockAt(start: number): Readonly<Float64Array> | undefined {
    if (!this.ordered || start < 0 || start + BLOCK > this.length) return undefined;
    const end = this.offset + start + BLOCK - 1;
    const slot = this.blocks[Math.floor(end / BLOCK)];
    return slot?.end === end % BLOCK ? slot.data : undefined;
  }

  // Called only before publication. Each ending in the original batch consumes
  // one slot, even if merge discarded that row or Rust sent a NaN sentinel.
  private attachBlocks(rows: TelemetrySample[], first: number, data: Float64Array,
    shared: boolean, dirty: Set<number> | undefined, packed?: PackedWave): void {
    if (!ArrayBuffer.isView(data) || Object.prototype.toString.call(data) !== '[object Float64Array]') return;
    const seq = packed?.first ?? rows[0].sequence;
    const firstEnd = BLOCK - 1 - seq % BLOCK;
    const length = rows.length;
    const count = Math.floor((seq % BLOCK + length) / BLOCK);
    if (!Number.isSafeInteger(seq) || seq < 0 || data.length !== count * BLOCK_WORDS) return;
    // The accepted suffix was checked in the merge loop. A malformed skipped
    // prefix also makes the position of all subsequent block endings ambiguous.
    if (!packed) {
      for (let i = 0; i < first; i++) if (rows[i].sequence !== seq + i) return;
    }

    const origin = this.length - length;
    for (let i = firstEnd, pos = 0; i < length; i += BLOCK, pos += BLOCK_WORDS) {
      const start = origin + i + 1 - BLOCK;
      // A skipped overlap may contain different values. Only a clean append
      // can complete a block whose prefix came from a previous batch.
      if (start < 0 || (first > 0 && i + 1 - BLOCK < first)) continue;
      if (dirty?.has(Math.floor((seq + i) / BLOCK))) continue;
      const prefix = BLOCK - 1 - i;
      let valid = true;
      for (let j = 0; j < prefix; j++) {
        if (this.at(start + j)!.sequence !== seq - prefix + j) { valid = false; break; }
      }
      if (!valid || !validBlock(data, pos, this.at(start)!, this.at(origin + i)!)) continue;
      const end = this.offset + origin + i;
      if (shared) {
        this.blocks = this.blocks.slice();
        shared = false;
      }
      this.blocks[Math.floor(end / BLOCK)] = { end: end % BLOCK, data: copyBlock(data, pos) };
      this.lastBlockEnd = end - this.offset;
    }
  }

  // Only needed for invalid/out-of-order timestamps. Never sort shared pages.
  toArray(): TelemetrySample[] {
    const result = new Array<TelemetrySample>(this.length);
    for (let i = 0; i < this.length; i++) result[i] = this.at(i)!;
    return result;
  }

  merge(batch: TelemetryBatch, previousEpoch: string | null): TelemetryHistory {
    const rows = batch.samples;
    const packed = (rows as TelemetrySample[] & { [packedKey]?: PackedWave })[packedKey];
    const original = (batch as TelemetryBatch & { [originalKey]?: PackedWave | TelemetrySample[] })[originalKey];
    const count = rows.length;
    let base: TelemetryHistory = this;
    let first = 0;
    if (batch.epoch !== previousEpoch || batch.lostSamples > 0) {
      base = TelemetryHistory.empty;
    } else if (this.length) {
      const last = this.at(-1)!.sequence;
      if (packed) first = Math.max(0, Math.min(count, last + 1 - packed.first));
      else while (first < count && rows[first].sequence <= last) first++;
      if (first < count && (packed ? packed.first + first : rows[first].sequence) > last + 1) base = TelemetryHistory.empty;
    }
    if (first === count) return base;

    first = Math.max(first, count - MAX_RETAINED_SAMPLES);
    const added = count - first;
    const kept = Math.min(base.length, MAX_RETAINED_SAMPLES - added);
    const dropped = base.length - kept;
    const head = base.offset + dropped;
    const skip = Math.floor(head / PAGE);
    const pages = kept ? base.pages.slice(skip) : [];
    const blocks = !kept ? [] : skip ? base.blocks.slice(skip * (PAGE / BLOCK)) : base.blocks;
    let tail = pages.at(-1);
    if (tail && tail.length < PAGE) {
      const zero = tail.zero;
      tail = tail.slice();
      tail.zero = zero;
      pages[pages.length - 1] = tail;
    }

    // Check only the new timestamps and their join with the previous tail. The
    // fallback expires when the last offending sample leaves the window.
    let lastUnordered = Math.max(-1, base.lastUnordered - dropped);
    let data = batch.scopeBlocks;
    const seq = packed?.first ?? rows[0].sequence;
    // No per-point work for untouched slabs. Only edited batches allocate a
    // set, and it never escapes merge or mutates previously published views.
    let dirty = kept && base.dirtyTail >= 0 ? new Set([base.dirtyTail]) : undefined;
    if (packed && original && packed !== original) {
      // An entire array from a different decode replaced this batch's rows.
      data = undefined;
      (dirty ??= new Set()).add(Math.floor((seq + count - 1) / BLOCK));
    }
    let slabIndex = 0;
    let prior = kept ? base.at(-1)!.sampledAt : null;
    for (let i = first; i < count; i++) {
      if (!tail || tail.length === PAGE) {
        tail = [];
        tail.zero = undefined;
        pages.push(tail);
      }
      let time: number | null;
      if (packed) {
        const sequence = seq + i;
        let slab = packed.slabs[slabIndex];
        while (sequence >= slab.first + slab.rows.length / 8) slab = packed.slabs[++slabIndex];
        time = slab.rows[(sequence - slab.first) * 8];
        tail.zero ??= sequence - tail.length;
        // A nonconsecutive JSON insertion may have changed the mapping.
        tail.push(tail.zero + tail.length === sequence ? slab : slab.point(sequence));
      } else {
        const row = rows[i];
        if (data && row.sequence !== seq + i) data = undefined;
        if (original && row !== (Array.isArray(original) ? original[i] : i < original.count ? original.point(i) : undefined)) {
          (dirty ??= new Set()).add(Math.floor(row.sequence / BLOCK));
        }
        time = row.sampledAt;
        tail.push(row);
      }
      if (time == null || !Number.isFinite(time) || (prior != null && time < prior)) lastUnordered = kept + i - first;
      prior = time;
    }
    const last = packed ? seq + count - 1 : rows[count - 1].sequence;
    const group = Math.floor(last / BLOCK);
    const dirtyTail = dirty && last % BLOCK !== BLOCK - 1 && dirty.has(group) ? group : -1;
    const result = new TelemetryHistory(pages, kept ? head % PAGE : 0, kept + added,
      lastUnordered, Math.max(-1, base.lastBlockEnd - dropped), blocks, dirtyTail);
    if (data) result.attachBlocks(rows, first, data, blocks === base.blocks, dirty, packed);
    return result;
  }
}
