using PowerSupplyStudio.Core;

internal static class TelemetryRingCheck
{
    internal static void Run()
    {
        CheckTimeWindows();
        var live = new TelemetryRing();
        if (live.Capacity != 400_000) throw new InvalidDataException("live history capacity");
        foreach (var capacity in new[] { 16, 1024, 1025, 2511, 100_000, live.Capacity })
        {
            var ring = new TelemetryRing(capacity);
            var first = ring.Version;
            var scratch = new TelemetrySample[capacity];
            if (ring.Latest is not null || ring.SnapshotAll().Length != 0) throw new InvalidDataException("empty ring");
            for (var i = 0; i < 2 * capacity + 11; i++) ring.Add(default(TelemetrySample) with { Voltage = i });
            var oldest = capacity + 11;
            var next = oldest + capacity;
            if (ring.Latest?.Voltage != next - 1 || ring.Count != capacity) throw new InvalidDataException("latest");
            Verify(ring.SnapshotAll(), oldest, capacity);
            var count = ring.Snapshot(scratch, 14);
            Verify(scratch.AsSpan(0, count), next - 14, 14);
            var delta = ring.CopyChanges(scratch, first);
            if (!delta.Reset || delta.FirstCursor != oldest || delta.Count != capacity) throw new InvalidDataException("overrun");
            Verify(scratch, oldest, capacity);
            var page = ring.SnapshotSince(first.Epoch, 0, 2000);
            if (page.LostSamples != oldest || page.OldestCursor != oldest) throw new InvalidDataException("page gap");
            var cursor = oldest;
            while (cursor < next)
            {
                int take = Math.Min(2000, next - cursor);
                Verify(page.Samples.ToArray(), cursor, take);
                cursor += take;
                if (page.NextCursor != cursor) throw new InvalidDataException("cursor");
                page = ring.SnapshotSince(first.Epoch, cursor, 2000);
            }
            if (page.Samples.Count != 0 || page.LostSamples != 0) throw new InvalidDataException("empty tail");
            ring.Clear();
            ring.Add(default(TelemetrySample) with { Voltage = 42 });
            var reset = ring.SnapshotSince(first.Epoch, next, 2000);
            if (reset.Epoch == first.Epoch || reset.LostSamples != 0 || reset.NextCursor != 1 || reset.Samples.Single().Voltage != 42)
                throw new InvalidDataException("epoch reset");
        }
        Console.WriteLine("PASS: telemetry page boundaries, short last page, wrap, cursor gaps and epoch reset");
    }

    private static void CheckTimeWindows()
    {
        var origin = DateTimeOffset.UnixEpoch;
        var rng = new Random(123);
        foreach (var size in new[] { 16, 1024, 1025, 2511 })
        {
            var ring = new TelemetryRing(size);
            void VerifyWindow(int a, int b)
            {
                var from = origin.AddTicks(a);
                var to = origin.AddTicks(b);
                var expected = ring.SnapshotAll().Where(p => p.Timestamp >= from && p.Timestamp <= to)
                    .OrderBy(p => p.Timestamp);
                if (!expected.SequenceEqual(ring.SnapshotWindow(from, to)))
                    throw new InvalidDataException($"window mismatch: size {size}, range {a}..{b}");
            }
            VerifyWindow(0, 0);
            for (var i = 0; i < size * 4; i++)
            {
                var tick = i / 3 - (i == size + 2 ? 12 : 0);
                ring.Add(default(TelemetrySample) with { Timestamp = origin.AddTicks(tick), Voltage = i });
                if (i % 13 == 0 || i == size + 2 || i == 2 * size + 1)
                {
                    VerifyWindow(tick, tick);
                    VerifyWindow(tick - rng.Next(size), tick + rng.Next(4));
                    VerifyWindow(tick + 1, tick);
                }
            }
            ring.Clear();
            VerifyWindow(0, 10);
        }
    }

    private static void Verify(ReadOnlySpan<TelemetrySample> samples, int start, int count)
    {
        if (samples.Length != count) throw new InvalidDataException("sample count");
        for (var i = 0; i < count; i++)
            if (samples[i].Voltage != start + i) throw new InvalidDataException("sample order");
    }
}
