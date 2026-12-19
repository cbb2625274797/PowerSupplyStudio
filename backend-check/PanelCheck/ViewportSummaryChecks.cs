using PowerSupplyStudio.Core;

internal static partial class Program
{
    static Func<TelemetrySample, double>[] ViewportTestSelectors() =>
    [
        sample => sample.Voltage,
        sample => sample.Current,
        sample => sample.Power,
        sample => sample.Temperature,
        sample => sample.EnergyWh
    ];

    static TelemetrySample ViewportTestSample(DateTimeOffset timestamp, int index, int seriesLength)
    {
        var highIndex = seriesLength / 3;
        var lowIndex = (seriesLength * 2) / 3;
        double voltage = index == highIndex ? double.MaxValue
            : index == lowIndex ? -double.MaxValue
            : index % 19 == 0 ? double.NaN
            : index % 19 == 1 ? double.PositiveInfinity
            : index % 19 == 2 ? double.NegativeInfinity
            : index % 13 - 6;
        double power = index % 3 == 0 ? double.NaN
            : index % 3 == 1 ? double.PositiveInfinity
            : double.NegativeInfinity;
        double temperature = index % 23 == 0 ? double.NaN
            : index % 23 == 1 ? double.PositiveInfinity
            : index % 23 == 2 ? double.NegativeInfinity
            : 20 + index % 11;

        // A constant finite channel forces both extrema ties to choose the
        // earliest logical sample, including duplicate timestamps after wrap.
        return new TelemetrySample(timestamp, voltage, 3, power, temperature,
            index % 17, index / 10.0, true, OperatingMode.Cv);
    }

    static TelemetryHistory CreateViewportHistory(IReadOnlyList<TelemetrySample> samples,
        IReadOnlyList<Func<TelemetrySample, double>> selectors)
    {
        var capacity = Math.Max(16, samples.Count);
        var ring = new TelemetryRing(capacity);
        foreach (var sample in samples) ring.Add(sample);

        var history = new TelemetryHistory(capacity, selectors);
        var copied = new TelemetrySample[capacity];
        var changes = ring.CopyChanges(copied, EmptyTelemetryVersion);
        Check(changes.Count == samples.Count, "viewport fixture copied every sample");
        history.Apply(copied, changes);
        Check(history.Count == samples.Count, "viewport fixture retained every sample");
        return history;
    }

    static TelemetrySample[] CreateSortedViewportSamples(int selectedCount, DateTimeOffset newest)
    {
        var samples = new List<TelemetrySample>(selectedCount + 2)
        {
            new(newest.AddSeconds(-11), 12345, 12345, 12345, 12345, 12345, 12345, true, OperatingMode.Cv)
        };
        var pairCount = (selectedCount + 1) / 2;
        var spanTicks = TimeSpan.TicksPerSecond * 10L;
        for (var index = 0; index < selectedCount; index++)
        {
            var pair = index / 2;
            var elapsedTicks = pairCount <= 1 ? 0 : pair * spanTicks / (pairCount - 1);
            var timestamp = new DateTimeOffset(newest.UtcTicks - spanTicks + elapsedTicks, TimeSpan.Zero);
            samples.Add(ViewportTestSample(timestamp, index, selectedCount));
        }
        samples.Add(new(newest.AddTicks(1), -12345, -12345, -12345, -12345, -12345, -12345, true, OperatingMode.Cv));
        return samples.ToArray();
    }

    // Keep the old relative TimeSpan boundary arithmetic: converting absolute
    // UTC ticks to double would lose the one-tick distinctions these checks use.
    static DateTimeOffset ViewportLegacyBoundary(DateTimeOffset newest, double window, int columns, int column)
    {
        var offset = TimeSpan.FromSeconds(window *
            (1 - (column + 1.0) / Math.Max(1, columns - 1)));
        return offset.Ticks > newest.UtcTicks
            ? DateTimeOffset.MinValue
            : newest.ToUniversalTime() - offset;
    }

    static DateTimeOffset ViewportLegacyCutoff(DateTimeOffset newest, double window) =>
        newest.UtcTicks < window * TimeSpan.TicksPerSecond
            ? DateTimeOffset.MinValue
            : newest.ToUniversalTime() - TimeSpan.FromSeconds(window);

    static int ViewportLegacyLowerBound(IReadOnlyList<TelemetrySample> raw, DateTimeOffset timestamp)
    {
        var low = 0;
        var high = raw.Count;
        while (low < high)
        {
            var middle = low + ((high - low) / 2);
            if (raw[middle].Timestamp < timestamp) low = middle + 1;
            else high = middle;
        }
        return low;
    }

    static (int[] First, int[] End) ViewportLegacyBucketOracle(
        IReadOnlyList<TelemetrySample> raw, int first, int end,
        DateTimeOffset newest, double window, int columns)
    {
        var bucketFirst = new int[columns];
        var bucketEnd = new int[columns];
        var cursor = first;
        for (var column = 0; column < columns; column++)
        {
            bucketFirst[column] = cursor;
            cursor = column == columns - 1
                ? end
                : Math.Clamp(ViewportLegacyLowerBound(raw,
                    ViewportLegacyBoundary(newest, window, columns, column)), cursor, end);
            bucketEnd[column] = cursor;
        }
        return (bucketFirst, bucketEnd);
    }

    static int ViewportColumnForTimestamp(DateTimeOffset timestamp, DateTimeOffset newest,
        double window, int columns)
    {
        // Deliberately scan the legacy boundaries rather than using the
        // implementation's binary column search or its returned bucket arrays.
        for (var column = 0; column < columns - 1; column++)
            if (timestamp < ViewportLegacyBoundary(newest, window, columns, column)) return column;
        return columns - 1;
    }

    static (int[] First, int[] End) ViewportUnorderedBucketOracle(
        IReadOnlyList<TelemetrySample> raw, int first, int end,
        DateTimeOffset newest, double window, int columns)
    {
        var firstByColumn = Enumerable.Repeat(end, columns).ToArray();
        var endByColumn = Enumerable.Repeat(end, columns).ToArray();
        var cutoff = ViewportLegacyCutoff(newest, window);
        for (var index = first; index < end; index++)
        {
            var timestamp = raw[index].Timestamp;
            if (timestamp < cutoff || timestamp > newest) continue;
            var column = ViewportColumnForTimestamp(timestamp, newest, window, columns);
            if (firstByColumn[column] == end) firstByColumn[column] = index;
            endByColumn[column] = index + 1;
        }
        return (firstByColumn, endByColumn);
    }

    static TelemetryRange ViewportScanRange(IReadOnlyList<TelemetrySample> raw,
        Func<TelemetrySample, double> selector, int first, int end,
        DateTimeOffset? cutoff = null, DateTimeOffset? newest = null)
    {
        var count = 0;
        var min = double.MaxValue;
        var max = double.MinValue;
        var sum = 0d;
        var sumSquares = 0d;
        var minIndex = -1;
        var maxIndex = -1;
        for (var index = first; index < end; index++)
        {
            var sample = raw[index];
            if ((cutoff is { } lower && sample.Timestamp < lower) ||
                (newest is { } upper && sample.Timestamp > upper)) continue;
            var value = selector(sample);
            if (!double.IsFinite(value)) continue;
            count++;
            sum += value;
            sumSquares += value * value;
            if (minIndex < 0 || value < min) { min = value; minIndex = index; }
            if (maxIndex < 0 || value > max) { max = value; maxIndex = index; }
        }
        return count == 0
            ? new TelemetryRange(0, double.NaN, double.NaN, 0, 0, -1, -1)
            : new TelemetryRange(count, min, max, sum, sumSquares, minIndex, maxIndex);
    }

    static (int Count, double Min, double Max, int MinIndex, int MaxIndex) ViewportScanExtrema(
        IReadOnlyList<TelemetrySample> raw, Func<TelemetrySample, double> selector, int first, int end,
        DateTimeOffset? cutoff = null, DateTimeOffset? newest = null,
        int columns = 0, int targetColumn = -1, double? window = null)
    {
        var count = 0;
        var min = double.MaxValue;
        var max = double.MinValue;
        var minIndex = -1;
        var maxIndex = -1;
        for (var index = first; index < end; index++)
        {
            var sample = raw[index];
            if ((cutoff is { } lower && sample.Timestamp < lower) ||
                (newest is { } upper && sample.Timestamp > upper) ||
                (targetColumn >= 0 && (window is null ||
                    ViewportColumnForTimestamp(sample.Timestamp, newest!.Value, window.Value, columns) != targetColumn)))
                continue;
            var value = selector(sample);
            if (!double.IsFinite(value)) continue;
            count++;
            if (minIndex < 0 || value < min) { min = value; minIndex = index; }
            if (maxIndex < 0 || value > max) { max = value; maxIndex = index; }
        }
        return count == 0
            ? (0, double.NaN, double.NaN, -1, -1)
            : (count, min, max, minIndex, maxIndex);
    }

    static bool SameViewportRange(TelemetryRange left, TelemetryRange right) =>
        left.Count == right.Count && left.Min.Equals(right.Min) && left.Max.Equals(right.Max) &&
        left.Sum.Equals(right.Sum) && left.SumSquares.Equals(right.SumSquares) &&
        left.MinIndex == right.MinIndex && left.MaxIndex == right.MaxIndex;

    static void CheckViewportSummary(TelemetryHistory history, IReadOnlyList<TelemetrySample> raw,
        IReadOnlyList<Func<TelemetrySample, double>> selectors, int first, int end,
        DateTimeOffset newest, double window, int columns, bool[] visible, string label)
    {
        var ordered = Enumerable.Range(1, Math.Max(0, raw.Count - 1))
            .All(index => raw[index - 1].Timestamp <= raw[index].Timestamp);
        Check(history.TimestampsOrdered == ordered, label + ": timestamp ordering metadata agrees with raw samples");
        var cutoff = ViewportLegacyCutoff(newest, window);
        var expectedBuckets = ordered
            ? ViewportLegacyBucketOracle(raw, first, end, newest, window, columns)
            : ViewportUnorderedBucketOracle(raw, first, end, newest, window, columns);
        var slotCount = selectors.Count * columns;
        // Poison every destination so missing writes cannot pass through defaults.
        var ranges = Enumerable.Repeat(new TelemetryRange(991, 992, 993, 994, 995, 996, 997), selectors.Count).ToArray();
        var colMin = Enumerable.Repeat(-1234567.0, slotCount).ToArray();
        var colMax = Enumerable.Repeat(1234567.0, slotCount).ToArray();
        var colMinIndex = Enumerable.Repeat(1234567, slotCount).ToArray();
        var colMaxIndex = Enumerable.Repeat(1234567, slotCount).ToArray();
        var bucketFirst = Enumerable.Repeat(-1234567, columns).ToArray();
        var bucketEnd = Enumerable.Repeat(-1234567, columns).ToArray();
        var revision = history.Revision;

        history.SummarizeViewport(first, end, newest, window, columns, visible,
            ranges, colMin, colMax, colMinIndex, colMaxIndex, bucketFirst, bucketEnd);

        Check(history.Revision == revision && history.Count == raw.Count, label + ": summarizing does not mutate history");
        for (var index = 0; index < raw.Count; index++)
            Check(history[index].Equals(raw[index]), $"{label}: raw sample {index} keeps its original order and value");
        for (var column = 0; column < columns; column++)
        {
            Check(bucketFirst[column] == expectedBuckets.First[column],
                $"{label}: bucket {column} first boundary expected {expectedBuckets.First[column]}, got {bucketFirst[column]}");
            Check(bucketEnd[column] == expectedBuckets.End[column],
                $"{label}: bucket {column} end boundary expected {expectedBuckets.End[column]}, got {bucketEnd[column]}");
        }

        var emptyRange = new TelemetryRange(0, double.NaN, double.NaN, 0, 0, -1, -1);
        for (var channel = 0; channel < selectors.Count; channel++)
        {
            var expectedRange = !visible[channel] ? emptyRange
                : ordered ? history.Query(channel, first, end)
                : ViewportScanRange(raw, selectors[channel], first, end, cutoff, newest);
            Check(SameViewportRange(ranges[channel], expectedRange),
                $"{label}: channel {channel} viewport count/min/max/sums/earliest indices match the independent oracle");
            if (visible[channel] && ordered)
            {
                var directRange = ViewportScanExtrema(raw, selectors[channel], first, end);
                Check(expectedRange.Count == directRange.Count &&
                      (directRange.Count == 0 || (expectedRange.Min == directRange.Min &&
                       expectedRange.Max == directRange.Max && expectedRange.MinIndex == directRange.MinIndex &&
                       expectedRange.MaxIndex == directRange.MaxIndex)),
                    $"{label}: channel {channel} legacy range extrema agree with independent chronological scan");
            }

            for (var column = 0; column < columns; column++)
            {
                var slot = channel * columns + column;
                if (!visible[channel])
                {
                    Check(colMin[slot] == double.MaxValue && colMax[slot] == double.MinValue &&
                          colMinIndex[slot] == -1 && colMaxIndex[slot] == -1,
                        $"{label}: hidden channel {channel}, column {column} remains empty");
                    continue;
                }

                var bucketStart = expectedBuckets.First[column];
                var bucketStop = expectedBuckets.End[column];
                // An unordered bucket is an index envelope, not a contiguous
                // Query range. Scan only timestamp members of this column.
                var direct = ordered
                    ? ViewportScanExtrema(raw, selectors[channel], bucketStart, bucketStop)
                    : ViewportScanExtrema(raw, selectors[channel], first, end, cutoff, newest,
                        columns, column, window);
                if (ordered)
                {
                    var expected = history.Query(channel, bucketStart, bucketStop);
                    Check(expected.Count == direct.Count &&
                          (direct.Count == 0 || (expected.Min == direct.Min && expected.Max == direct.Max &&
                           expected.MinIndex == direct.MinIndex && expected.MaxIndex == direct.MaxIndex)),
                        $"{label}: channel {channel}, column {column} independently bounded legacy Query matches raw scan");
                }

                if (direct.Count == 0)
                {
                    Check(colMin[slot] == double.MaxValue && colMax[slot] == double.MinValue &&
                          colMinIndex[slot] == -1 && colMaxIndex[slot] == -1,
                        $"{label}: channel {channel}, column {column} empty extrema sentinels");
                }
                else
                {
                    Check(colMin[slot] == direct.Min && colMax[slot] == direct.Max &&
                          colMinIndex[slot] == direct.MinIndex && colMaxIndex[slot] == direct.MaxIndex,
                        $"{label}: channel {channel}, column {column} min/max/earliest extrema indices");
                }
            }
        }
    }

    static TelemetrySample[] CreateBoundaryViewportSamples(DateTimeOffset newest, double window, int columns)
    {
        var timestamps = new List<DateTimeOffset> { ViewportLegacyCutoff(newest, window) };
        for (var column = 0; column < columns - 2; column++)
        {
            var boundary = ViewportLegacyBoundary(newest, window, columns, column).UtcTicks;
            timestamps.Add(new DateTimeOffset(boundary - 1, TimeSpan.Zero));
            timestamps.Add(new DateTimeOffset(boundary, TimeSpan.Zero));
            timestamps.Add(new DateTimeOffset(boundary, TimeSpan.Zero));
            timestamps.Add(new DateTimeOffset(boundary + 1, TimeSpan.Zero));
        }
        timestamps.Add(newest.AddTicks(-1));
        timestamps.Add(newest);
        timestamps.Add(newest);

        var samples = new List<TelemetrySample>(timestamps.Count + 2)
        {
            new(newest.AddSeconds(-window - 1), 12345, 12345, 12345, 12345, 12345, 12345, true, OperatingMode.Cv)
        };
        for (var index = 0; index < timestamps.Count; index++)
            samples.Add(ViewportTestSample(timestamps[index], index, timestamps.Count));
        samples.Add(new(newest.AddTicks(1), -12345, -12345, -12345, -12345, -12345, -12345, true, OperatingMode.Cv));
        return samples.ToArray();
    }

    static TelemetrySample[] CreateDenseSentinelViewportSamples(DateTimeOffset newest)
    {
        const int selectedCount = 19;
        var samples = new List<TelemetrySample>(selectedCount + 2)
        {
            new(newest.AddSeconds(-11), 12345, 12345, 12345, 12345, 12345, 12345, true, OperatingMode.Cv)
        };
        var spanTicks = TimeSpan.TicksPerSecond * 10L;
        for (var index = 0; index < selectedCount; index++)
        {
            var timestamp = new DateTimeOffset(newest.UtcTicks - spanTicks + index * spanTicks / (selectedCount - 1), TimeSpan.Zero);
            var voltage = index == 4 ? double.MaxValue
                : index == 15 ? -double.MaxValue
                : index % 3 == 0 ? double.NaN
                : index % 3 == 1 ? double.PositiveInfinity
                : double.NegativeInfinity;
            samples.Add(new TelemetrySample(timestamp, voltage, index % 5, double.NaN,
                25 + index, index, index / 10.0, true, OperatingMode.Cv));
        }
        samples.Add(new(newest.AddTicks(1), -12345, -12345, -12345, -12345, -12345, -12345, true, OperatingMode.Cv));
        return samples.ToArray();
    }

    static void TestTelemetryHistoryViewportSummary()
    {
        var selectors = ViewportTestSelectors();
        var visible = new[] { true, true, true, true, false };
        var newest = DateTimeOffset.UnixEpoch.AddSeconds(100);
        const double window = 10;

        foreach (var columns in new[] { 1, 2, 5, 1024 })
        foreach (var count in new[] { columns * 4 - 1, columns * 4, columns * 4 + 1 })
        {
            var raw = CreateSortedViewportSamples(count, newest);
            var history = CreateViewportHistory(raw, selectors);
            CheckViewportSummary(history, raw, selectors, 1, count + 1, newest, window,
                columns, visible, $"{columns} columns, {count} samples (4x threshold)");
            Check(history.Query(4, 1, count + 1).Count > 0,
                $"{columns} columns, {count} samples: hidden channel fixture contains finite data");
        }

        var boundaryRaw = CreateBoundaryViewportSamples(newest, window, 5);
        var boundaryHistory = CreateViewportHistory(boundaryRaw, selectors);
        CheckViewportSummary(boundaryHistory, boundaryRaw, selectors, 1, boundaryRaw.Length - 1,
            newest, window, 5, visible, "duplicate timestamps at every boundary and last boundary");
        CheckViewportSummary(boundaryHistory, boundaryRaw, selectors, 3, 3,
            newest, window, 5, visible, "empty subrange in a nonempty history");
        CheckViewportSummary(boundaryHistory, boundaryRaw, selectors, 1, boundaryRaw.Length - 1,
            newest, window, 5, new bool[selectors.Length], "all finite-data channels hidden");

        var precisionNewest = DateTimeOffset.UnixEpoch.AddTicks(1).ToOffset(TimeSpan.FromHours(8));
        const double precisionWindow = 0.000001;
        var exactBoundaryTicks = ViewportLegacyBoundary(precisionNewest, precisionWindow, 5, 0).UtcTicks;
        var absoluteDoubleBoundaryTicks = (long)Math.Ceiling(precisionNewest.UtcTicks -
            precisionWindow * TimeSpan.TicksPerSecond * (1 - 1.0 / 4));
        Check(exactBoundaryTicks != absoluteDoubleBoundaryTicks,
            "one-tick fixture distinguishes relative TimeSpan boundary from absolute UtcTicks double");
        var precisionRaw = CreateBoundaryViewportSamples(precisionNewest, precisionWindow, 5);
        var precisionHistory = CreateViewportHistory(precisionRaw, selectors);
        CheckViewportSummary(precisionHistory, precisionRaw, selectors, 1, precisionRaw.Length - 1,
            precisionNewest, precisionWindow, 5, visible, "relative tick precision with nonzero UTC offset");

        var minimumNewest = DateTimeOffset.MinValue.AddTicks(9);
        var minimumRaw = Enumerable.Range(0, 10)
            .Select(index => ViewportTestSample(DateTimeOffset.MinValue.AddTicks(index), index, 10)).ToArray();
        var minimumHistory = CreateViewportHistory(minimumRaw, selectors);
        Check(ViewportLegacyBoundary(minimumNewest, 1, 5, 0) == DateTimeOffset.MinValue,
            "underflow oracle clamps boundary to UTC minimum");
        CheckViewportSummary(minimumHistory, minimumRaw, selectors, 0, minimumRaw.Length,
            minimumNewest, 1, 5, visible, "viewport boundary underflow clamps at UTC minimum");

        var sentinelRaw = CreateDenseSentinelViewportSamples(newest);
        var sentinelHistory = CreateViewportHistory(sentinelRaw, selectors);
        CheckViewportSummary(sentinelHistory, sentinelRaw, selectors, 1, sentinelRaw.Length - 1,
            newest, window, 5, visible, "dense singleton extrema equal to finite double limits");
        var sentinelBuckets = ViewportLegacyBucketOracle(sentinelRaw, 1, sentinelRaw.Length - 1, newest, window, 5);
        var maxIndex = 1 + 4;
        var minIndex = 1 + 15;
        var maxColumn = Enumerable.Range(0, 5).Single(column =>
            sentinelBuckets.First[column] <= maxIndex && maxIndex < sentinelBuckets.End[column]);
        var minColumn = Enumerable.Range(0, 5).Single(column =>
            sentinelBuckets.First[column] <= minIndex && minIndex < sentinelBuckets.End[column]);
        var maxRange = sentinelHistory.Query(0, sentinelBuckets.First[maxColumn], sentinelBuckets.End[maxColumn]);
        var minRange = sentinelHistory.Query(0, sentinelBuckets.First[minColumn], sentinelBuckets.End[minColumn]);
        Check(sentinelHistory[maxIndex].Voltage == double.MaxValue &&
              sentinelHistory[minIndex].Voltage == -double.MaxValue && maxColumn != minColumn &&
              maxRange.Count == 1 && maxRange.Min == double.MaxValue && maxRange.Max == double.MaxValue &&
              minRange.Count == 1 && minRange.Min == -double.MaxValue && minRange.Max == -double.MaxValue,
            "dense fixture isolates exact double.MaxValue and -double.MaxValue in separate buckets");
        Check(maxRange.MinIndex == maxIndex && maxRange.MaxIndex == maxIndex &&
              minRange.MinIndex == minIndex && minRange.MaxIndex == minIndex,
            "legacy Query resolves both exact finite-limit singleton indices");

        var emptyHistory = CreateViewportHistory([], selectors);
        CheckViewportSummary(emptyHistory, [], selectors, 0, 0, DateTimeOffset.UnixEpoch,
            1, 5, visible, "empty history and empty viewport");

        var ring = new TelemetryRing(16);
        var wrappedHistory = new TelemetryHistory(ring.Capacity, selectors);
        var copied = new TelemetrySample[ring.Capacity];
        var written = new List<TelemetrySample>();
        var prior = EmptyTelemetryVersion;
        void AddRange(int first, int end, int valueOffset)
        {
            for (var index = first; index < end; index++)
            {
                var sample = ViewportTestSample(DateTimeOffset.UnixEpoch.AddMilliseconds((index / 2) * 100),
                    index + valueOffset, 256);
                ring.Add(sample);
                written.Add(sample);
            }
        }
        void ApplyRingChanges(bool expectedReset, string phase)
        {
            var changes = ring.CopyChanges(copied, prior);
            Check(changes.Reset == expectedReset, $"{phase}: expected reset metadata");
            wrappedHistory.Apply(copied, changes);
            prior = changes.Version;
            var retained = written.TakeLast(ring.Capacity).ToArray();
            Check(wrappedHistory.Count == retained.Length, $"{phase}: retained history count");
            for (var index = 0; index < retained.Length; index++)
                Check(wrappedHistory[index].Equals(retained[index]), $"{phase}: retained chronological sample {index}");
            if (retained.Length == 0)
                CheckViewportSummary(wrappedHistory, retained, selectors, 0, 0, DateTimeOffset.UnixEpoch,
                    5, 5, visible, phase + " empty summary");
            else
                CheckViewportSummary(wrappedHistory, retained, selectors, 1, retained.Length - 1,
                    retained[^1].Timestamp, 5, 5, visible, phase + " summary");
        }

        AddRange(0, 12, 0);
        ApplyRingChanges(true, "ring initial snapshot");
        AddRange(12, 23, 0);
        ApplyRingChanges(false, "incremental ring wrap");

        ring.Clear();
        written.Clear();
        AddRange(0, 9, 100);
        ApplyRingChanges(true, "ring epoch reset with reused timestamps");

        var nonMonotonicRaw = new[]
        {
            0.0, 5.0, 1.0, 7.0, 2.0, 9.0, 3.0, 10.0, 8.0, 10.0
        }.Select((seconds, index) => ViewportTestSample(newest.AddSeconds(seconds - 10), index, 10)).ToArray();
        Check(Enumerable.Range(1, nonMonotonicRaw.Length - 1).Any(index =>
                nonMonotonicRaw[index].Timestamp < nonMonotonicRaw[index - 1].Timestamp),
            "non-monotonic fixture contains timestamp inversions");
        var nonMonotonicHistory = CreateViewportHistory(nonMonotonicRaw, selectors);
        CheckViewportSummary(nonMonotonicHistory, nonMonotonicRaw, selectors, 0, nonMonotonicRaw.Length,
            newest, window, 5, visible, "non-monotonic timestamps use raw-time column oracle");

        var t0 = newest.AddSeconds(-3);
        var t1 = newest.AddSeconds(-2);
        var t2 = newest.AddSeconds(-1);
        var t3 = newest;
        var skippedTimestampRaw = new[]
        {
            ViewportTestSample(t0, 0, 4) with { Voltage = 10 },
            ViewportTestSample(t2, 1, 4) with { Voltage = 20 },
            ViewportTestSample(t1, 2, 4) with { Voltage = 999 },
            ViewportTestSample(t3, 3, 4) with { Voltage = 30 }
        };
        var skippedTimestampHistory = CreateViewportHistory(skippedTimestampRaw, selectors);
        Check(!skippedTimestampHistory.TimestampsOrdered, "t0,t2,t1,t3 raw order is marked non-monotonic");
        var skippedFirst = skippedTimestampHistory.LowerBound(t0.AddSeconds(1.5));
        var skippedEnd = skippedTimestampHistory.UpperBound(t3);
        Check(skippedFirst == 1 && skippedEnd == 4,
            "non-monotonic public bounds keep the t2 sample preceding t1 in the viewport envelope");
        CheckViewportSummary(skippedTimestampHistory, skippedTimestampRaw, selectors, skippedFirst, skippedEnd,
            t3, 1.5, 5, visible, "non-monotonic t0,t2,t1,t3 viewport from t1.5 to t3");
        CheckViewportSummary(skippedTimestampHistory, skippedTimestampRaw, selectors, 0, skippedTimestampRaw.Length,
            t3, 1.5, 1, visible, "non-monotonic one-column viewport filters both ends of its raw slice");
        var skippedRange = ViewportScanRange(skippedTimestampRaw, selectors[0], 0, skippedTimestampRaw.Length,
            ViewportLegacyCutoff(t3, 1.5), t3);
        Check(skippedRange.Count == 2 && skippedRange.Min == 20 && skippedRange.Max == 30 &&
              skippedRange.MinIndex == 1 && skippedRange.MaxIndex == 3,
            "non-monotonic viewport includes both t2 and t3 but excludes earlier t1 and t0");

        var orderRing = new TelemetryRing(16);
        var orderHistory = new TelemetryHistory(orderRing.Capacity, selectors);
        var orderBuffer = new TelemetrySample[orderRing.Capacity];
        var orderVersion = EmptyTelemetryVersion;
        var orderTimes = new[] { t0, t2, t1, t3 };
        for (var index = 0; index < orderTimes.Length; index++)
            orderRing.Add(ViewportTestSample(orderTimes[index], index, 32));
        var orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
        orderHistory.Apply(orderBuffer, orderChanges);
        orderVersion = orderChanges.Version;
        Check(!orderHistory.TimestampsOrdered, "initial append records adjacent timestamp inversion");

        for (var seconds = 4; seconds <= 20; seconds++)
        {
            var timestamp = t3.AddSeconds(seconds - 3);
            orderRing.Add(ViewportTestSample(timestamp, seconds, 32));
            orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
            Check(!orderChanges.Reset && orderChanges.Count == 1, "ordered overwrite fixture applies one append at a time");
            orderHistory.Apply(orderBuffer, orderChanges);
            orderVersion = orderChanges.Version;
            Check(orderHistory.TimestampsOrdered == (seconds >= 17),
                $"append {seconds}: ordering recovers exactly when the t2-to-t1 inversion leaves the ring");
        }
        Check(orderHistory.TimestampsOrdered,
            "overwriting the older sample of the last inversion restores ordered timestamp metadata");
        var orderedCount = orderRing.Snapshot(orderBuffer);
        var orderedRaw = orderBuffer.Take(orderedCount).ToArray();
        CheckViewportSummary(orderHistory, orderedRaw, selectors, 0, orderedRaw.Length,
            orderedRaw[^1].Timestamp, 30, 5, visible, "ordered summary after old inversion is overwritten");

        orderRing.Clear();
        orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
        Check(orderChanges.Reset && orderChanges.Count == 0, "clear emits an empty new-epoch snapshot");
        orderHistory.Apply(orderBuffer, orderChanges);
        orderVersion = orderChanges.Version;
        Check(orderHistory.Count == 0 && orderHistory.TimestampsOrdered,
            "clear resets inversion count and empties ordered history");
        CheckViewportSummary(orderHistory, [], selectors, 0, 0,
            t3, 3, 5, visible, "summary after empty new-epoch clear");
        foreach (var timestamp in orderTimes) orderRing.Add(ViewportTestSample(timestamp, (int)orderRing.Count, 32));
        orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
        orderHistory.Apply(orderBuffer, orderChanges);
        orderVersion = orderChanges.Version;
        Check(!orderHistory.TimestampsOrdered,
            "new epoch rebuilds ordering metadata from its own non-monotonic samples");

        orderRing.Clear();
        foreach (var timestamp in new[] { t0, t1, t2, t3 })
            orderRing.Add(ViewportTestSample(timestamp, (int)orderRing.Count, 32));
        orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
        Check(orderChanges.Reset && orderChanges.Count == 4,
            "nonempty epoch replacement supplies a fresh raw slice");
        orderHistory.Apply(orderBuffer, orderChanges);
        orderVersion = orderChanges.Version;
        Check(orderHistory.TimestampsOrdered,
            "nonempty epoch replacement clears inversions from the preceding epoch");
        var replacementRaw = orderBuffer.Take(orderChanges.Count).ToArray();
        CheckViewportSummary(orderHistory, replacementRaw, selectors, 0, replacementRaw.Length,
            t3, 3, 5, visible, "ordered epoch replacement with reused timestamps");

        orderRing.Clear();
        orderRing.Add(ViewportTestSample(t2, 0, 32));
        orderRing.Add(ViewportTestSample(t1, 1, 32));
        orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
        orderHistory.Apply(orderBuffer, orderChanges);
        orderVersion = orderChanges.Version;
        Check(!orderHistory.TimestampsOrdered, "replacement epoch records a fresh inversion");
        orderRing.Clear();
        orderChanges = orderRing.CopyChanges(orderBuffer, orderVersion);
        Check(orderChanges.Reset && orderChanges.Count == 0,
            "clear of unordered history supplies an empty new epoch");
        orderHistory.Apply(orderBuffer, orderChanges);
        Check(orderHistory.Count == 0 && orderHistory.TimestampsOrdered,
            "clear of unordered history discards every old inversion");
        CheckViewportSummary(orderHistory, [], selectors, 0, 0,
            t3, 3, 5, visible, "empty summary after clearing unordered history");

        Console.WriteLine("PASS: offline viewport summaries, independent legacy bucket oracle, dense thresholds, edge values, wrap/reset, and non-monotonic fallback");
    }
}
