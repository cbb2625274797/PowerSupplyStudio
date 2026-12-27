import type { LogEntry } from './shared/pss';

// Rust bounds and sanitizes messages at the producer. Keep exports safe even
// if a future producer includes an SDK address, identifier or local path.
function clean(message: string) {
  return message.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ')
    .replace(/(?:\bBearer\s+|\btoken\s*[:=]\s*)\S+/gi, '[已隐藏]')
    .replace(/(?:[a-z]:[\\/]|\\\\|\/[^/\s]+\/).*/i, '[路径]')
    .replace(/(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}|[0-9a-f]{12,}/gi, '[标识]');
}

function entry(raw: unknown, id: string): LogEntry {
  const row = raw as Record<string, unknown> | null;
  const time = typeof row?.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
  if (!Number.isFinite(time) || typeof row?.message !== 'string' || row.message.length > 1024
    || (row.level !== 'INFO' && row.level !== 'WARN' && row.level !== 'ERROR'))
    throw new Error('宿主日志记录无效。');
  return { id, timestamp: time, message: clean(row.message),
    level: row.level === 'ERROR' ? 'error' : row.level === 'WARN' ? 'warning' : 'info' };
}

// One per bootstrapped child, not per device session. Publish only complete
// reads and coalesce simultaneous polls; a failed page cannot advance the cache.
export class RustLogHistory {
  private static generation = 0;
  // Cursors restart at zero in a new child. A renderer must never append
  // records from another child to an older page, even with identical times.
  private readonly generation = ++RustLogHistory.generation;
  private cursor = 0;
  private rows: LogEntry[] = [];
  private pending?: Promise<LogEntry[]>;

  read(page: (cursor: number) => Promise<Record<string, unknown>>): Promise<LogEntry[]> {
    return this.pending ??= this.collect(page).finally(() => { this.pending = undefined; });
  }

  private async collect(page: (cursor: number) => Promise<Record<string, unknown>>) {
    let { rows, cursor } = this;
    let target: number | undefined;
    do {
      const { oldest, end, entries } = await page(cursor);
      const previous = cursor - rows.length;
      if (typeof oldest !== 'number' || !Number.isSafeInteger(oldest) || oldest < previous
        || typeof end !== 'number' || !Number.isSafeInteger(end) || end < Math.max(oldest, target ?? cursor)
        || end - oldest > 1000 || !Array.isArray(entries) || entries.length !== Math.min(100, end - Math.max(cursor, oldest)))
        throw new Error('宿主日志分页不完整。');
      // Drain only to the first observed end, at most ten pages even under load.
      target ??= end;
      cursor = Math.max(cursor, oldest);
      if (oldest !== previous || entries.length) {
        rows = rows.slice(oldest - previous).concat(entries.map((item, i) => entry(item, this.generation + ':' + (cursor + i))));
        cursor += entries.length;
      }
    } while (cursor < target);
    this.rows = rows;
    this.cursor = cursor;
    return rows;
  }
}
