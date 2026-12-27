import type { TelemetryBatch, TelemetrySample } from '@shared/pss';

// Match TelemetryRing: one full hour at 100 Hz with room to pan back.
export const MAX_RETAINED_SAMPLES = 400_000;
const PAGE = 512;

// Preview data and the fallback sorted by the scope are ordinary arrays.
export type TelemetrySeries = TelemetrySample[] | TelemetryHistory;

// React, paused views and the last painted frame can all hold different snapshots.
// Share sealed pages, not a mutable ring or a chain of previous snapshots.
export class TelemetryHistory {
  static readonly empty = new TelemetryHistory([], 0, 0, -1);

  private constructor(
    private readonly pages: TelemetrySample[][],
    private readonly offset: number,
    readonly length: number,
    private readonly lastUnordered: number,
  ) {}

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
      tail = tail.slice();
      pages[pages.length - 1] = tail;
    }

    // Check only the new timestamps and their join with the previous tail. The
    // fallback expires when the last offending sample leaves the window.
    let lastUnordered = Math.max(-1, base.lastUnordered - dropped);
    let prior = kept ? base.at(-1)!.sampledAt : null;
    for (let i = first; i < rows.length; i++) {
      if (!tail || tail.length === PAGE) {
        tail = [];
        pages.push(tail);
      }
      const row = rows[i];
      const time = row.sampledAt;
      if (time == null || !Number.isFinite(time) || (prior != null && time < prior)) lastUnordered = kept + i - first;
      prior = time;
      tail.push(row);
    }
    return new TelemetryHistory(pages, kept ? head % PAGE : 0, kept + added, lastUnordered);
  }
}
