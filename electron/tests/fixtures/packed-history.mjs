// Renderer-only compactWave v1 fixture. Constant per 128-point block so all
// six summaries are exact (including tie times); no host or device involved.
export function frame(first, count) {
  const nextCursor = first + count;
  const blocks = Math.floor(nextCursor / 128) - Math.floor(first / 128);
  const rows = new Float64Array(count * 8 + blocks * 60);
  let pos = count * 8;
  for (let i = 0; i < count; i++) {
    const seq = first + i, time = 1700000000000 + seq * 10;
    rows[i * 8] = time;
    rows[i * 8 + 7] = (2 ** 32 - 1) * 8 + seq % 8;
    for (let k = 1; k <= 6; k++) {
      const v = k + (Math.floor(seq / 128) % 101) / 1024;
      rows[i * 8 + k] = v;
      if (seq % 128 === 127) {
        rows.set([v, v, v, v, v * 128, v * v * 128, v, 0, time - 1270, time - 1270], pos);
        pos += 10;
      }
    }
  }
  return { epoch: 'a', lostSamples: 0, nextCursor, count, rows };
}
