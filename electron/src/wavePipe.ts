// Child stdout multiplexes the original line protocol with v1 binary pages.
// Never decode sample bytes as UTF-8: a row can contain newlines or even a
// plausible tool reply. Each page owns its backing store across Electron IPC.
const PREFIX = 'PSS_ELECTRON_BLOCK ';
const MAX_LINE = 256 * 1024;
const MAX_FRAME = 16384 * 8 * 8;

interface Frame {
  id: string;
  result: Record<string, unknown>;
  bytes: Uint8Array;
  offset: number;
}

export class WavePipe {
  private frame?: Frame;
  private fragments: Buffer[] = [];
  private length = 0;
  private broken = false;

  constructor(
    private readonly line: (text: string) => void,
    private readonly block: (id: string, result: Record<string, unknown>) => void,
    private readonly invalid: () => void,
  ) {}

  private reject() {
    // Unknown frame length: don't try to resynchronise on arbitrary binary.
    this.broken = true;
    this.fragments = [];
    this.frame = undefined;
    this.invalid();
  }

  private start(line: string) {
    let meta;
    try { meta = JSON.parse(line.slice(PREFIX.length)); } catch { return this.reject(); }
    if (!meta || typeof meta.id !== 'string' || !/^[0-9a-f]{32}$/.test(meta.id)
      || !Number.isInteger(meta.bytes) || meta.bytes < 0 || meta.bytes > MAX_FRAME || meta.bytes % 8 !== 0
      || !meta.result || typeof meta.result !== 'object' || Array.isArray(meta.result)) return this.reject();
    this.frame = { id: meta.id, result: meta.result, bytes: new Uint8Array(meta.bytes), offset: 0 };
    if (!meta.bytes) this.finish(this.frame);
  }

  private finish({ id, result, bytes }: Frame) {
    this.frame = undefined;
    this.block(id, { ...result, rows: new Float64Array(bytes.buffer) });
  }

  push(chunk: Buffer) {
    let pos = 0;
    while (!this.broken && pos < chunk.length) {
      if (this.frame) {
        const frame = this.frame;
        const take = Math.min(chunk.length - pos, frame.bytes.length - frame.offset);
        frame.bytes.set(chunk.subarray(pos, pos + take), frame.offset);
        frame.offset += take;
        pos += take;
        if (frame.offset === frame.bytes.length) this.finish(frame);
        continue;
      }
      const lf = chunk.indexOf(10, pos);
      const end = lf < 0 ? chunk.length : lf;
      this.length += end - pos;
      if (this.length > MAX_LINE) return this.reject();
      const piece = chunk.subarray(pos, end);
      if (lf < 0) { this.fragments.push(piece); break; }
      const raw = this.fragments.length ? Buffer.concat([...this.fragments, piece], this.length) : piece;
      this.fragments = [];
      this.length = 0;
      pos = lf + 1;
      const text = raw.toString('utf8', 0, raw.at(-1) === 13 ? raw.length - 1 : raw.length);
      if (text.startsWith(PREFIX)) this.start(text);
      else this.line(text);
    }
  }
}
