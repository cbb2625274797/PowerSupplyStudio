using System.Diagnostics;
using PowerSupplyStudio.Core;

internal static partial class Program
{
    static void TestTelemetryHistory()
    {
        TestTelemetryHistoryCursors();
        TestTelemetryHistoryRanges();
        TestTelemetryHistorySelectors();
        TestTelemetryHistoryWorkBound();
        TestTelemetryHistoryViewportSummary();
        Console.WriteLine("PASS: offline indexed telemetry history, raw cursors, wrap/epoch, ranges, selectors, paused ownership, and bounded query work");
    }

    static TelemetryVersion EmptyTelemetryVersion => new(Guid.Empty, 0);

    static Func<TelemetrySample, double>[] HistoryTestSelectors() =>
    [
        sample => sample.Voltage,
        sample => sample.Current,
        sample => sample.Power,
        sample => sample.Temperature,
        sample => sample.EnergyWh,
        sample => sample.CapacityAh
    ];

    static TelemetrySample HistoryTestSample(int index) => new(
        DateTimeOffset.UnixEpoch.AddMilliseconds(index / 3),
        index % 73 - 36, index * 7 % 101 - 50, index * 11 % 127 - 63,
        index % 3 - 1, index * 13 % 41, index % 17 - 8,
        index % 2 == 0, index % 4 == 0 ? OperatingMode.Cc : OperatingMode.Cv);

    static void CheckHistoryRaw(TelemetryHistory history, IReadOnlyList<TelemetrySample> expected, string label)
    {
        Check(history.Count == expected.Count, label + ": retained count");
        for (int index = 0; index < expected.Count; index++)
            Check(history[index].Equals(expected[index]), $"{label}: raw chronological sample {index}");
    }

    static void CheckHistoryRange(TelemetryHistory history, IReadOnlyList<TelemetrySample> raw,
        IReadOnlyList<Func<TelemetrySample, double>> selectors, int channel, int first, int end, string label)
    {
        int count = 0, minIndex = -1, maxIndex = -1;
        double min = double.PositiveInfinity, max = double.NegativeInfinity, sum = 0, sumSquares = 0;
        for (int index = first; index < end; index++)
        {
            double value = selectors[channel](raw[index]);
            if (!double.IsFinite(value)) continue;
            count++;
            sum += value;
            sumSquares += value * value;
            if (value < min) { min = value; minIndex = index; }
            if (value > max) { max = value; maxIndex = index; }
        }

        var actual = history.Query(channel, first, end);
        string context = $"{label}: channel {channel}, [{first},{end})";
        bool Near(double left, double right) => left == right
            || Math.Abs(left - right) <= Math.Max(1, Math.Abs(right)) * 1e-12;
        Check(actual.Count == count && Near(actual.Sum, sum) && Near(actual.SumSquares, sumSquares), context + " aggregates");
        Check(actual.MinIndex == minIndex && actual.MaxIndex == maxIndex, context + " chronological extrema indices");
        if (count > 0)
            Check(Near(actual.Min, min) && Near(actual.Max, max), context + " extrema");
    }

    static void CheckAllHistoryRanges(TelemetryHistory history, IReadOnlyList<TelemetrySample> raw,
        IReadOnlyList<Func<TelemetrySample, double>> selectors, string label)
    {
        for (int channel = 0; channel < selectors.Count; channel++)
            for (int first = 0; first <= raw.Count; first++)
                for (int end = first; end <= raw.Count; end++)
                    CheckHistoryRange(history, raw, selectors, channel, first, end, label);
    }

    static void CheckHistoryBounds(TelemetryHistory history, IReadOnlyList<TelemetrySample> raw, string label)
    {
        var timestamps = raw.SelectMany(sample => new[]
        {
            sample.Timestamp.AddTicks(-1), sample.Timestamp, sample.Timestamp.AddTicks(1),
            sample.Timestamp.ToOffset(TimeSpan.FromHours(8))
        }).Append(DateTimeOffset.UnixEpoch.AddDays(-1)).Append(DateTimeOffset.UnixEpoch.AddDays(1)).Distinct();
        foreach (var timestamp in timestamps)
        {
            Check(history.LowerBound(timestamp) == raw.Count(sample => sample.Timestamp < timestamp), label + ": lower bound");
            Check(history.UpperBound(timestamp) == raw.Count(sample => sample.Timestamp <= timestamp), label + ": upper bound");
        }
    }

    static void CheckRawHistoryRing(TelemetryRing ring, IReadOnlyList<TelemetrySample> written, string label, Guid? oldEpoch = null)
    {
        var version = ring.Version;
        long oldest = Math.Max(0, written.Count - ring.Capacity);
        var expected = written.Skip((int)oldest).ToArray();
        var destination = new TelemetrySample[ring.Capacity + 3];
        Check(ring.Count == expected.Length && version.NextCursor == written.Count, label + ": ring count/cursor");
        Check(Nullable.Equals(ring.Latest, expected.Length == 0 ? null : expected[^1]), label + ": latest raw sample");
        int count = ring.Snapshot(destination);
        Check(count == expected.Length && destination.Take(count).SequenceEqual(expected), label + ": exact raw snapshot");
        var shortDestination = new TelemetrySample[5];
        count = ring.Snapshot(shortDestination);
        Check(count == Math.Min(5, expected.Length) && shortDestination.Take(count).SequenceEqual(expected.TakeLast(count)), label + ": short raw snapshot");
        count = ring.Snapshot(destination, 3);
        Check(count == Math.Min(3, expected.Length) && destination.Take(count).SequenceEqual(expected.TakeLast(count)), label + ": limited raw snapshot");

        foreach (Guid? epoch in new Guid?[] { null, version.Epoch, oldEpoch ?? Guid.Empty })
            foreach (long cursor in new long[] { 0, Math.Max(0, oldest - 1), oldest, version.NextCursor, version.NextCursor + 7 })
                foreach (int limit in new[] { 1, 3, 2000 })
                {
                    long requested = epoch == version.Epoch ? Math.Min(cursor, written.Count) : oldest;
                    long start = Math.Max(oldest, requested);
                    int take = (int)Math.Min(limit, written.Count - start);
                    var batch = ring.SnapshotSince(epoch, cursor, limit);
                    Check(batch.Epoch == version.Epoch && batch.RequestedCursor == requested
                        && batch.NextCursor == start + take && batch.OldestCursor == oldest
                        && batch.LostSamples == Math.Max(0, oldest - requested), label + ": exact SnapshotSince cursor metadata");
                    Check(batch.Samples.SequenceEqual(written.Skip((int)start).Take(take)), label + ": exact SnapshotSince samples");
                }
        Check(ring.Version.Equals(version), label + ": raw reads must not change version");
    }

    static void TestTelemetryHistoryCursors()
    {
        var selectors = HistoryTestSelectors();
        var ring = new TelemetryRing(16);
        var history = new TelemetryHistory(ring.Capacity, selectors);
        var written = new List<TelemetrySample>();
        // Poisoned trailing entries ensure Apply consumes only changes.Count samples from offset zero.
        var destination = new TelemetrySample[ring.Capacity + 5];
        var poison = HistoryTestSample(9000) with { Voltage = 123456 };
        var prior = EmptyTelemetryVersion;
        Guid firstEpoch = ring.Version.Epoch;

        void Append(int first, int end)
        {
            for (int index = first; index < end; index++)
            {
                var sample = HistoryTestSample(index);
                ring.Add(sample);
                written.Add(sample);
            }
        }
        void Pull(bool reset, long first, int count, string label)
        {
            CheckRawHistoryRing(ring, written, label + " before", firstEpoch);
            Array.Fill(destination, poison);
            var version = ring.Version;
            var changes = ring.CopyChanges(destination, prior);
            Check(changes.Version.Equals(version) && changes.Reset == reset
                && changes.FirstCursor == first && changes.Count == count, label + ": change metadata");
            Check(destination.Take(count).SequenceEqual(written.Skip((int)first).Take(count)), label + ": exact change payload at offset zero");
            long revision = history.Revision;
            history.Apply(destination, changes);
            prior = changes.Version;
            var expected = written.TakeLast(ring.Capacity).ToArray();
            CheckHistoryRaw(history, expected, label);
            if (count > 0) Check(history.Revision > revision, label + ": applied-data revision");
            for (int channel = 0; channel < selectors.Length; channel++)
                CheckHistoryRange(history, expected, selectors, channel, 0, history.Count, label);
            CheckRawHistoryRing(ring, written, label + " after", firstEpoch);
        }

        Pull(true, 0, 0, "empty initial reset");
        CheckHistoryBounds(history, [], "empty history");
        Append(0, 10);
        prior = EmptyTelemetryVersion;
        Pull(true, 0, 10, "initial full copy");
        Pull(false, 10, 0, "unchanged version");
        Append(10, 19);
        Pull(false, 10, 9, "incremental physical wrap");
        Append(19, 41);
        Pull(true, 25, 16, "overrun requires retained snapshot");

        var paused = written.TakeLast(ring.Capacity).ToArray();
        long pausedRevision = history.Revision;
        Append(41, 66);
        CheckRawHistoryRing(ring, written, "ring wraps while render history paused");
        CheckHistoryRaw(history, paused, "paused history survives ring overwrite");
        Check(history.Revision == pausedRevision, "ring overwrite must not change render-owned revision");
        CheckHistoryRange(history, paused, selectors, 0, 0, paused.Length, "paused indexed query");

        Guid previousEpoch = ring.Version.Epoch;
        ring.Clear();
        written.Clear();
        Check(ring.Version.Epoch != previousEpoch && ring.Version.NextCursor == 0, "clear creates a fresh epoch/cursor");
        CheckHistoryRaw(history, paused, "paused history survives ring clear");
        Check(history.Revision == pausedRevision, "ring clear must not change render-owned revision before Apply");
        foreach (var sample in paused)
        {
            var replacement = sample with { Voltage = sample.Voltage + 512, Current = sample.Current - 256 };
            ring.Add(replacement);
            written.Add(replacement);
        }
        Pull(true, 0, 16, "new epoch reuses identical timestamps");
        CheckHistoryBounds(history, written, "reused timestamps after epoch reset");
        Check(!history[0].Equals(paused[0]) && history[0].Timestamp == paused[0].Timestamp, "epoch reset must replace values even with identical timestamps");

        ring.Clear();
        written.Clear();
        long beforeEmptyReset = history.Revision;
        Pull(true, 0, 0, "apply empty clear");
        Check(history.Count == 0 && history.Revision > beforeEmptyReset, "applied clear invalidates old indexed data");
        Append(0, 2);
        Pull(false, 0, 2, "append after applied clear");
    }

    static void TestTelemetryHistoryRanges()
    {
        var selectors = HistoryTestSelectors();
        var ring = new TelemetryRing(128);
        var history = new TelemetryHistory(ring.Capacity, selectors);
        var destination = new TelemetrySample[ring.Capacity];
        var all = new List<TelemetrySample>();
        TelemetrySample Sample(int index) => HistoryTestSample(index) with
        {
            Voltage = index is 0 or 30 ? double.NaN : index is 1 or 31 ? double.PositiveInfinity
                : index is 2 or 32 ? double.NegativeInfinity : index is 43 or 145 ? 900
                : index is 44 or 146 ? -800 : 7,
            Current = index is 47 or 147 ? -700 : index is 48 or 148 ? 800 : 3,
            Power = index % 5 - 2,
            Temperature = index % 3 == 0 ? double.NaN : index % 3 == 1 ? double.PositiveInfinity : double.NegativeInfinity,
            EnergyWh = index % 7 * 0.5
        };
        void Append(int first, int end)
        {
            for (int index = first; index < end; index++)
            {
                var sample = Sample(index);
                all.Add(sample);
                ring.Add(sample);
            }
        }

        Append(0, 96);
        var changes = ring.CopyChanges(destination, EmptyTelemetryVersion);
        history.Apply(destination, changes);
        var raw = all.ToArray();
        CheckHistoryRaw(history, raw, "duplicate/invalid data");
        CheckHistoryBounds(history, raw, "duplicate timestamps");
        CheckAllHistoryRanges(history, raw, selectors, "exhaustive ranges before wrap");
        var voltage = history.Query(0, 0, raw.Length);
        var current = history.Query(1, 0, raw.Length);
        Check(voltage.MaxIndex == 43 && voltage.MinIndex == 44 && raw[43].Timestamp == raw[44].Timestamp,
            "narrow max-before-min spikes at duplicate timestamps keep chronological indices");
        Check(current.MinIndex == 47 && current.MaxIndex == 48, "narrow min-before-max spikes keep chronological indices");
        Check(history.Query(0, 3, 30).MinIndex == 3 && history.Query(0, 3, 30).MaxIndex == 3,
            "equal extrema prefer the earliest chronological sample");
        Check(history.Query(0, 0, 3).Count == 0 && history.Query(3, 0, raw.Length).Count == 0,
            "NaN and both infinities are excluded from valid counts");

        Append(96, 176);
        changes = ring.CopyChanges(destination, changes.Version);
        Check(!changes.Reset && changes.Count == 80, "range history uses incremental updates across wrap");
        history.Apply(destination, changes);
        raw = all.TakeLast(ring.Capacity).ToArray();
        CheckHistoryRaw(history, raw, "range data after wrap");
        CheckHistoryBounds(history, raw, "wrapped duplicate timestamps");
        CheckAllHistoryRanges(history, raw, selectors, "exhaustive ranges after wrap");
        voltage = history.Query(0, 0, raw.Length);
        Check(voltage.MaxIndex == 97 && voltage.MinIndex == 98, "wrapped extrema indices are oldest-first, not physical slots/cursors");
    }

    static void TestTelemetryHistorySelectors()
    {
        var selectors = HistoryTestSelectors();
        var ring = new TelemetryRing(32);
        var history = new TelemetryHistory(ring.Capacity, selectors);
        var destination = new TelemetrySample[ring.Capacity];
        var all = new List<TelemetrySample>();
        void Append(int first, int end)
        {
            for (int index = first; index < end; index++)
            {
                var sample = HistoryTestSample(index);
                all.Add(sample);
                ring.Add(sample);
            }
        }
        Append(0, 48);
        var changes = ring.CopyChanges(destination, EmptyTelemetryVersion);
        history.Apply(destination, changes);
        var raw = all.TakeLast(ring.Capacity).ToArray();
        long revision = history.Revision;
        Func<TelemetrySample, double>[] replacement =
        [
            sample => sample.Voltage * sample.Current + sample.Power,
            sample => sample.OutputOn ? sample.EnergyWh - 3 * sample.CapacityAh : 0.5 * sample.Temperature,
            sample => sample.Mode == OperatingMode.Cv ? double.NaN : sample.Current - sample.Temperature
        ];
        history.SetSelectors(replacement);
        Check(history.Revision > revision, "selector replacement invalidates indexed revision");
        CheckHistoryRaw(history, raw, "selector replacement preserves exact raw samples");
        CheckAllHistoryRanges(history, raw, replacement, "arbitrary replacement selectors");

        Append(48, 58);
        changes = ring.CopyChanges(destination, changes.Version);
        history.Apply(destination, changes);
        raw = all.TakeLast(ring.Capacity).ToArray();
        CheckHistoryRaw(history, raw, "append after selector replacement");
        CheckAllHistoryRanges(history, raw, replacement, "replacement selectors apply to new and retained samples");
        history.SetSelectors(selectors);
        CheckHistoryRaw(history, raw, "restore six selectors");
        CheckAllHistoryRanges(history, raw, selectors, "six channels rebuilt from retained raw samples");
    }

    static void TestTelemetryHistoryWorkBound()
    {
        const int capacity = 36000, buckets = 1000, channels = 6;
        var rawSelectors = HistoryTestSelectors();
        long selectorCalls = 0;
        var countedSelectors = rawSelectors.Select(selector => (Func<TelemetrySample, double>)(sample =>
        {
            selectorCalls++;
            return selector(sample);
        })).ToArray();
        var ring = new TelemetryRing(capacity);
        var history = new TelemetryHistory(capacity, countedSelectors);
        var destination = new TelemetrySample[capacity];
        var prior = EmptyTelemetryVersion;
        void AppendAndApply(int first, int end)
        {
            for (int index = first; index < end; index++) ring.Add(HistoryTestSample(index));
            var changes = ring.CopyChanges(destination, prior);
            history.Apply(destination, changes);
            prior = changes.Version;
        }
        long Measure(string label)
        {
            long callsBeforeQueries = selectorCalls;
            history.ResetQueryDiagnostics();
            Check(history.QueryNodeVisits == 0, label + ": reset query diagnostics");
            var timer = Stopwatch.StartNew();
            for (int bucket = 0; bucket < buckets; bucket++)
            {
                int first = bucket * history.Count / buckets;
                int end = (bucket + 1) * history.Count / buckets;
                for (int channel = 0; channel < channels; channel++)
                {
                    var range = history.Query(channel, first, end);
                    Check(range.Count == end - first && range.MinIndex >= first && range.MinIndex < end
                        && range.MaxIndex >= first && range.MaxIndex < end, label + ": bucket query");
                }
            }
            timer.Stop();
            long visits = history.QueryNodeVisits;
            Check(selectorCalls == callsBeforeQueries, label + ": Query must not invoke selectors");
            Check(visits > 0 && visits < (long)buckets * channels * 50, label + ": fewer than 50 visited nodes/query");
            Console.WriteLine($"HISTORY {label}: {buckets * channels} queries, {visits} nodes ({visits / (double)(buckets * channels):F2}/query), {timer.Elapsed.TotalMilliseconds:F2} ms (informational)");
            return visits;
        }

        AppendAndApply(0, 6000);
        Check(history.Count == 6000 && selectorCalls > 0, "6k baseline history indexed at ingestion");
        long smallVisits = Measure("6k");
        AppendAndApply(6000, capacity);
        AppendAndApply(capacity, capacity + 6000);
        Check(history.Count == capacity && history[0].Equals(HistoryTestSample(6000))
            && history[capacity - 1].Equals(HistoryTestSample(capacity + 5999)), "full 36k render-owned history after incremental wrap");
        long fullVisits = Measure("36k + wrap");
        Check(fullVisits <= smallVisits * 3, "sixfold retained samples must not produce sample-linear query work");
    }
}
