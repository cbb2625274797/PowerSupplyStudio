import type { TelemetryBatch, TelemetrySample } from '@shared/pss';

// Match TelemetryRing: one full hour at 100 Hz with room to pan back.
export const MAX_RETAINED_SAMPLES = 400_000;
const PAGE = 512;
const BLOCK = 128;
const FIELDS = ['voltageV', 'currentA', 'powerW', 'temperatureC', 'energyWh', 'capacityAh'] as const;
const BLOCK_WORDS = FIELDS.length * 10;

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

// Key by the immutable page containing the block END, not by sequence or
// even by a single sample (snapshots may share an endpoint but not its prefix).
// At most one ending per 128 positions. Keep its exact offset too: sequence
// zero need not coincide with the start of a page or a clipped viewport.
type HistoryPage = TelemetrySample[] & {
  blocks?: { end: number; data: Float64Array }[];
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
  ) {}

  get hasScopeBlocks(): boolean { return this.lastBlockEnd >= BLOCK - 1; }
  get ordered(): boolean { return this.lastUnordered < 0; }

  at(index: number): TelemetrySample | undefined {
    if (index < 0) index += this.length;
    if (index < 0 || index >= this.length) return undefined;
    const position = this.offset + index;
    return this.pages[Math.floor(position / PAGE)][position % PAGE];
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
      if (left % PAGE === right % PAGE && this.pages[Math.floor(left / PAGE)] === other.pages[Math.floor(right / PAGE)]) {
        i += PAGE - left % PAGE;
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
    const slot = this.pages[Math.floor(end / PAGE)].blocks?.[Math.floor(end % PAGE / BLOCK)];
    return slot?.end === end % PAGE ? slot.data : undefined;
  }

  // Called only before publication. Each ending in the original batch consumes
  // one slot, even if merge discarded that row or Rust sent a NaN sentinel.
  private attachBlocks(rows: TelemetrySample[], first: number, data: Float64Array): void {
    if (!ArrayBuffer.isView(data) || Object.prototype.toString.call(data) !== '[object Float64Array]') return;
    const seq = rows[0].sequence;
    const firstEnd = BLOCK - 1 - seq % BLOCK;
    const count = Math.floor((seq % BLOCK + rows.length) / BLOCK);
    if (!Number.isSafeInteger(seq) || seq < 0 || data.length !== count * BLOCK_WORDS) return;
    // The accepted suffix was checked in the merge loop. A malformed skipped
    // prefix also makes the position of all subsequent block endings ambiguous.
    for (let i = 0; i < first; i++) if (rows[i].sequence !== seq + i) return;

    const origin = this.length - rows.length;
    for (let i = firstEnd, pos = 0; i < rows.length; i += BLOCK, pos += BLOCK_WORDS) {
      const start = origin + i + 1 - BLOCK;
      // A skipped overlap may contain different values. Only a clean append
      // can complete a block whose prefix came from a previous batch.
      if (start < 0 || (first > 0 && i + 1 - BLOCK < first)) continue;
      const prefix = BLOCK - 1 - i;
      let valid = true;
      for (let j = 0; j < prefix; j++) {
        if (this.at(start + j)!.sequence !== seq - prefix + j) { valid = false; break; }
      }
      if (!valid || !validBlock(data, pos, this.at(start)!, rows[i])) continue;
      const end = this.offset + origin + i;
      const page = this.pages[Math.floor(end / PAGE)];
      const blocks = page.blocks ??= [];
      // Own just these 60 words; do not pin a large IPC buffer in a paused view.
      blocks[Math.floor(end % PAGE / BLOCK)] = { end: end % PAGE, data: data.slice(pos, pos + BLOCK_WORDS) };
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
    let base: TelemetryHistory = this;
    let first = 0;
    if (batch.epoch !== previousEpoch || batch.lostSamples > 0) {
      base = TelemetryHistory.empty;
    } else if (this.length) {
      const last = this.at(-1)!.sequence;
      while (first < rows.length && rows[first].sequence <= last) first++;
      if (first < rows.length && rows[first].sequence > last + 1) base = TelemetryHistory.empty;
    }
    if (first === rows.length) return base;

    first = Math.max(first, rows.length - MAX_RETAINED_SAMPLES);
    const added = rows.length - first;
    const kept = Math.min(base.length, MAX_RETAINED_SAMPLES - added);
    const dropped = base.length - kept;
    const head = base.offset + dropped;
    const pages = kept ? base.pages.slice(Math.floor(head / PAGE)) : [];
    let tail = pages.at(-1);
    if (tail && tail.length < PAGE) {
      const inherited = tail.blocks;
      tail = tail.slice();
      if (inherited) tail.blocks = inherited.slice();
      pages[pages.length - 1] = tail;
    }

    // Check only the new timestamps and their join with the previous tail. The
    // fallback expires when the last offending sample leaves the window.
    let lastUnordered = Math.max(-1, base.lastUnordered - dropped);
    let data = batch.scopeBlocks;
    const seq = rows[0].sequence;
    let prior = kept ? base.at(-1)!.sampledAt : null;
    for (let i = first; i < rows.length; i++) {
      if (!tail || tail.length === PAGE) {
        tail = [];
        pages.push(tail);
      }
      const row = rows[i];
      if (data && row.sequence !== seq + i) data = undefined;
      const time = row.sampledAt;
      if (time == null || !Number.isFinite(time) || (prior != null && time < prior)) lastUnordered = kept + i - first;
      prior = time;
      tail.push(row);
    }
    const result = new TelemetryHistory(pages, kept ? head % PAGE : 0, kept + added, lastUnordered, Math.max(-1, base.lastBlockEnd - dropped));
    if (data) result.attachBlocks(rows, first, data);
    return result;
  }
}
