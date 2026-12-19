namespace PowerSupplyStudio.Core;

public readonly record struct TelemetryRange(
    int Count,
    double Min,
    double Max,
    double Sum,
    double SumSquares,
    int MinIndex,
    int MaxIndex);

/// <summary>
/// Render-only raw history and per-selector segment-tree aggregates. The source
/// ring remains the owner of raw telemetry and this index is fed from its changes.
/// </summary>
public sealed class TelemetryHistory
{
    private readonly object _gate = new();
    private readonly int _capacity;
    private readonly TelemetrySample[] _samples;
    private Func<TelemetrySample, double>[] _selectors;
    private ChannelTree[] _trees;
    private int _head;
    private int _count;
    private int _timestampReversals;
    private bool _hasVersion;
    private Guid _epoch;
    private long _oldestCursor;
    private long _nextCursor;
    private long _revision;
    private long _queryNodeVisits;

    public TelemetryHistory(int capacity, IReadOnlyList<Func<TelemetrySample, double>> selectors)
    {
        if (capacity < 1 || capacity > int.MaxValue / 2)
        {
            throw new ArgumentOutOfRangeException(nameof(capacity));
        }

        _capacity = capacity;
        _samples = new TelemetrySample[capacity];
        _selectors = CopySelectors(selectors);
        _trees = CreateTrees(_selectors.Length, capacity);
    }

    public int Capacity => _capacity;

    public int Count
    {
        get
        {
            lock (_gate)
            {
                return _count;
            }
        }
    }

    public long Revision
    {
        get
        {
            lock (_gate)
            {
                return _revision;
            }
        }
    }

    public bool TimestampsOrdered
    {
        get
        {
            lock (_gate)
            {
                return _timestampReversals == 0;
            }
        }
    }

    public long QueryNodeVisits
    {
        get
        {
            lock (_gate)
            {
                return _queryNodeVisits;
            }
        }
    }

    public TelemetrySample this[int logicalIndex]
    {
        get
        {
            lock (_gate)
            {
                if ((uint)logicalIndex >= (uint)_count)
                {
                    throw new ArgumentOutOfRangeException(nameof(logicalIndex));
                }

                return _samples[PhysicalIndex(logicalIndex)];
            }
        }
    }

    public void Apply(TelemetrySample[] samples, TelemetryChanges changes)
    {
        ArgumentNullException.ThrowIfNull(samples);
        if (changes.Count < 0 || changes.Count > samples.Length)
        {
            throw new ArgumentOutOfRangeException(nameof(changes), "Change count must fit in the supplied sample array.");
        }

        if (changes.FirstCursor < 0 || changes.Version.NextCursor < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(changes), "Telemetry cursors cannot be negative.");
        }

        long sliceEnd;
        try
        {
            sliceEnd = checked(changes.FirstCursor + changes.Count);
        }
        catch (OverflowException)
        {
            throw new ArgumentOutOfRangeException(nameof(changes), "The change cursor range is too large.");
        }

        lock (_gate)
        {
            var inconsistent = sliceEnd != changes.Version.NextCursor;
            var discontinuous = _hasVersion &&
                (changes.Version.Epoch != _epoch || changes.FirstCursor != _nextCursor);
            var firstData = _count == 0 && changes.Count > 0;

            if (changes.Reset || inconsistent || discontinuous || firstData)
            {
                ResetToSlice(samples, changes, sliceEnd);
                _revision++;
                return;
            }

            if (!_hasVersion)
            {
                _hasVersion = true;
                _epoch = changes.Version.Epoch;
                _oldestCursor = changes.FirstCursor;
                _nextCursor = changes.FirstCursor;
            }

            if (changes.Count == 0)
            {
                _nextCursor = sliceEnd;
                return;
            }

            for (var i = 0; i < changes.Count; i++)
            {
                Append(samples[i], unchecked(changes.FirstCursor + i));
            }

            _nextCursor = sliceEnd;
            _epoch = changes.Version.Epoch;
            _hasVersion = true;
            _revision++;
        }
    }

    public void SetSelectors(IReadOnlyList<Func<TelemetrySample, double>> selectors)
    {
        var newSelectors = CopySelectors(selectors);

        lock (_gate)
        {
            var newTrees = CreateTrees(newSelectors.Length, _capacity);
            for (var channel = 0; channel < newTrees.Length; channel++)
            {
                var tree = newTrees[channel];
                for (var logical = 0; logical < _count; logical++)
                {
                    var physical = PhysicalIndex(logical);
                    var cursor = unchecked((int)(_oldestCursor + logical));
                    tree.Nodes[_capacity + physical] = MakeLeaf(
                        newSelectors[channel](_samples[physical]), cursor, tree.Generation);
                }

                BuildActiveTree(tree, _head, _count);
            }

            _selectors = newSelectors;
            _trees = newTrees;
            _revision++;
        }
    }

    public int LowerBound(DateTimeOffset timestamp)
    {
        lock (_gate)
        {
            return LowerBoundLocked(timestamp);
        }
    }

    private int LowerBoundLocked(DateTimeOffset timestamp)
    {
        if (_timestampReversals != 0)
        {
            for (var index = 0; index < _count; index++)
                if (_samples[PhysicalIndex(index)].Timestamp >= timestamp) return index;
            return _count;
        }

        var low = 0;
        var high = _count;
        while (low < high)
        {
            var middle = low + ((high - low) / 2);
            if (_samples[PhysicalIndex(middle)].Timestamp < timestamp)
            {
                low = middle + 1;
            }
            else
            {
                high = middle;
            }
        }

        return low;
    }

    public int UpperBound(DateTimeOffset timestamp)
    {
        lock (_gate)
        {
            return UpperBoundLocked(timestamp);
        }
    }

    private int UpperBoundLocked(DateTimeOffset timestamp)
    {
        if (_timestampReversals != 0)
        {
            var last = -1;
            for (var index = 0; index < _count; index++)
                if (_samples[PhysicalIndex(index)].Timestamp <= timestamp) last = index;
            return last + 1;
        }

        var low = 0;
        var high = _count;
        while (low < high)
        {
            var middle = low + ((high - low) / 2);
            if (_samples[PhysicalIndex(middle)].Timestamp <= timestamp)
                low = middle + 1;
            else
                high = middle;
        }

        return low;
    }

    public TelemetryRange Query(int channel, int first, int end)
    {
        lock (_gate)
        {
            return QueryLocked(channel, first, end);
        }
    }

    public void SummarizeViewport(int first, int end, DateTimeOffset newest, double window, int columns,
        bool[] visible, TelemetryRange[] ranges, double[] colMin, double[] colMax,
        int[] colMinIndex, int[] colMaxIndex, int[] bucketFirst, int[] bucketEnd)
    {
        ArgumentNullException.ThrowIfNull(visible);
        ArgumentNullException.ThrowIfNull(ranges);
        ArgumentNullException.ThrowIfNull(colMin);
        ArgumentNullException.ThrowIfNull(colMax);
        ArgumentNullException.ThrowIfNull(colMinIndex);
        ArgumentNullException.ThrowIfNull(colMaxIndex);
        ArgumentNullException.ThrowIfNull(bucketFirst);
        ArgumentNullException.ThrowIfNull(bucketEnd);
        if (columns < 1 || !double.IsFinite(window) || window <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(columns));
        }

        lock (_gate)
        {
            if (first < 0 || end < first || end > _count || visible.Length != _selectors.Length ||
                ranges.Length < _selectors.Length || bucketFirst.Length < columns || bucketEnd.Length < columns)
            {
                throw new ArgumentOutOfRangeException(nameof(first));
            }

            var slots = checked(columns * _selectors.Length);
            if (colMin.Length < slots || colMax.Length < slots || colMinIndex.Length < slots || colMaxIndex.Length < slots)
            {
                throw new ArgumentException("Column buffers are too small.");
            }

            Array.Fill(colMin, double.MaxValue, 0, slots);
            Array.Fill(colMax, double.MinValue, 0, slots);
            Array.Fill(colMinIndex, -1, 0, slots);
            Array.Fill(colMaxIndex, -1, 0, slots);

            var timestampsOrdered = _timestampReversals == 0;
            var newestTicks = newest.UtcTicks;
            var cutoffTicks = ViewportCutoffTicks(newestTicks, window);
            int cursor = first;
            if (!timestampsOrdered)
            {
                // Unordered samples need per-timestamp membership; these bounds are
                // index envelopes, not contiguous ranges that can be tree-queried.
                Array.Fill(bucketFirst, end, 0, columns);
                Array.Fill(bucketEnd, end, 0, columns);
                for (var index = first; index < end; index++)
                {
                    var timestampTicks = _samples[PhysicalIndex(index)].Timestamp.UtcTicks;
                    if (timestampTicks < cutoffTicks || timestampTicks > newestTicks) continue;
                    var column = FindViewportColumn(timestampTicks, newestTicks, window, columns);
                    if (bucketFirst[column] == end) bucketFirst[column] = index;
                    bucketEnd[column] = index + 1;
                }
            }
            else
            {
                for (var column = 0; column < columns; column++)
                {
                    bucketFirst[column] = cursor;
                    if (column == columns - 1)
                    {
                        cursor = end;
                    }
                    else
                    {
                        var boundary = ViewportBoundaryTicks(newestTicks, window, column, columns);
                        while (cursor < end && _samples[PhysicalIndex(cursor)].Timestamp.UtcTicks < boundary)
                            cursor++;
                    }
                    bucketEnd[column] = cursor;
                }
            }

            var dense = (long)(end - first) <= (long)columns * 4;
            for (var channel = 0; channel < _selectors.Length; channel++)
            {
                if (!visible[channel])
                {
                    ranges[channel] = EmptyRange;
                    continue;
                }

                ranges[channel] = timestampsOrdered
                    ? QueryLocked(channel, first, end)
                    : QueryViewportLocked(channel, first, end, cutoffTicks, newestTicks);
                if (dense || !timestampsOrdered)
                {
                    var column = 0;
                    for (var index = first; index < end; index++)
                    {
                        var timestampTicks = _samples[PhysicalIndex(index)].Timestamp.UtcTicks;
                        if (!timestampsOrdered)
                        {
                            if (timestampTicks < cutoffTicks || timestampTicks > newestTicks)
                                continue;
                            column = FindViewportColumn(timestampTicks, newestTicks, window, columns);
                        }
                        else
                        {
                            while (column < columns - 1 && index >= bucketEnd[column])
                                column++;
                        }

                        var value = _selectors[channel](_samples[PhysicalIndex(index)]);
                        if (!double.IsFinite(value)) continue;
                        var slot = channel * columns + column;
                        if (colMinIndex[slot] < 0 || value < colMin[slot])
                        {
                            colMin[slot] = value;
                            colMinIndex[slot] = index;
                        }
                        if (colMaxIndex[slot] < 0 || value > colMax[slot])
                        {
                            colMax[slot] = value;
                            colMaxIndex[slot] = index;
                        }
                    }
                }
                else
                {
                    for (var column = 0; column < columns; column++)
                    {
                        if (bucketFirst[column] == bucketEnd[column]) continue;
                        var bucket = QueryLocked(channel, bucketFirst[column], bucketEnd[column]);
                        if (bucket.Count == 0) continue;
                        var slot = channel * columns + column;
                        colMin[slot] = bucket.Min;
                        colMax[slot] = bucket.Max;
                        colMinIndex[slot] = bucket.MinIndex;
                        colMaxIndex[slot] = bucket.MaxIndex;
                    }
                }
            }
        }
    }

    private static long ViewportCutoffTicks(long newestTicks, double window)
    {
        var windowTicks = window * TimeSpan.TicksPerSecond;
        if (newestTicks < windowTicks) return DateTimeOffset.MinValue.UtcTicks;
        return newestTicks - TimeSpan.FromSeconds(window).Ticks;
    }

    private static long ViewportBoundaryTicks(long newestTicks, double window, int column, int columns)
    {
        var fraction = 1 - (column + 1.0) / Math.Max(1, columns - 1);
        var offsetSeconds = window * fraction;
        if (!double.IsFinite(offsetSeconds) ||
            offsetSeconds >= newestTicks / (double)TimeSpan.TicksPerSecond)
            return DateTimeOffset.MinValue.UtcTicks;

        var offsetTicks = TimeSpan.FromSeconds(offsetSeconds).Ticks;
        return newestTicks - Math.Min(offsetTicks, newestTicks - DateTimeOffset.MinValue.UtcTicks);
    }

    private static int FindViewportColumn(long timestampTicks, long newestTicks, double window, int columns)
    {
        var low = 0;
        var high = columns - 1;
        while (low < high)
        {
            var middle = low + ((high - low) / 2);
            if (timestampTicks < ViewportBoundaryTicks(newestTicks, window, middle, columns))
                high = middle;
            else
                low = middle + 1;
        }
        return low;
    }

    private TelemetryRange QueryViewportLocked(int channel, int first, int end, long cutoffTicks, long newestTicks)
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
            var sample = _samples[PhysicalIndex(index)];
            if (sample.Timestamp.UtcTicks < cutoffTicks || sample.Timestamp.UtcTicks > newestTicks) continue;
            var value = _selectors[channel](sample);
            if (!double.IsFinite(value)) continue;
            count++;
            sum += value;
            sumSquares += value * value;
            if (minIndex < 0 || value < min)
            {
                min = value;
                minIndex = index;
            }
            if (maxIndex < 0 || value > max)
            {
                max = value;
                maxIndex = index;
            }
        }

        return count == 0
            ? EmptyRange
            : new TelemetryRange(count, min, max, sum, sumSquares, minIndex, maxIndex);
    }

    private TelemetryRange QueryLocked(int channel, int first, int end)
    {
        if ((uint)channel >= (uint)_trees.Length)
        {
            throw new ArgumentOutOfRangeException(nameof(channel));
        }

        if (first < 0 || end < first || end > _count || first == end)
        {
            return EmptyRange;
        }

        var tree = _trees[channel];
        var physicalStart = PhysicalIndex(first);
        var length = end - first;
        SegmentNode aggregate;
        if (physicalStart + length <= _capacity)
        {
            aggregate = QueryPhysicalRange(tree, physicalStart, physicalStart + length);
        }
        else
        {
            var firstLength = _capacity - physicalStart;
            var firstRange = QueryPhysicalRange(tree, physicalStart, _capacity);
            var secondRange = QueryPhysicalRange(tree, 0, length - firstLength);
            aggregate = Combine(firstRange, secondRange, tree.Generation);
        }

        if (aggregate.Count == 0)
        {
            return EmptyRange;
        }

        var oldest = unchecked((int)_oldestCursor);
        return new TelemetryRange(
            aggregate.Count,
            aggregate.Min,
            aggregate.Max,
            aggregate.Sum,
            aggregate.SumSquares,
            unchecked(aggregate.MinCursor - oldest),
            unchecked(aggregate.MaxCursor - oldest));
    }

    public void ResetQueryDiagnostics()
    {
        lock (_gate)
        {
            _queryNodeVisits = 0;
        }
    }

    private void ResetToSlice(TelemetrySample[] samples, TelemetryChanges changes, long sliceEnd)
    {
        _head = 0;
        _count = 0;
        _timestampReversals = 0;
        _oldestCursor = changes.FirstCursor;
        _nextCursor = sliceEnd;
        _epoch = changes.Version.Epoch;
        _hasVersion = true;

        foreach (var tree in _trees)
        {
            StartNewGeneration(tree);
        }

        var dropped = Math.Max(0, changes.Count - _capacity);
        for (var i = dropped; i < changes.Count; i++)
        {
            var physical = i - dropped;
            _samples[physical] = samples[i];
            if (_count > 0 && samples[i].Timestamp < _samples[physical - 1].Timestamp)
                _timestampReversals++;
            _count++;

            var cursor = unchecked((int)(changes.FirstCursor + i));
            for (var channel = 0; channel < _trees.Length; channel++)
            {
                var tree = _trees[channel];
                tree.Nodes[_capacity + physical] = MakeLeaf(
                    _selectors[channel](samples[i]), cursor, tree.Generation);
            }
        }

        _oldestCursor = unchecked(changes.FirstCursor + dropped);
        foreach (var tree in _trees)
        {
            BuildActiveTree(tree, 0, _count);
        }
    }

    private void Append(in TelemetrySample sample, long cursor)
    {
        int physical;
        if (_count < _capacity)
        {
            physical = (_head + _count) % _capacity;
            _count++;
        }
        else
        {
            if (_count > 1 && _samples[PhysicalIndex(1)].Timestamp < _samples[_head].Timestamp)
                _timestampReversals--;
            physical = _head;
            _head = (_head + 1) % _capacity;
            _oldestCursor++;
        }

        if (_count > 1 && sample.Timestamp < _samples[PhysicalIndex(_count - 2)].Timestamp)
            _timestampReversals++;
        _samples[physical] = sample;
        var cursorIndex = unchecked((int)cursor);
        for (var channel = 0; channel < _trees.Length; channel++)
        {
            var tree = _trees[channel];
            var leaf = _capacity + physical;
            tree.Nodes[leaf] = MakeLeaf(_selectors[channel](sample), cursorIndex, tree.Generation);
            for (var node = leaf >> 1; node > 0; node >>= 1)
            {
                tree.Nodes[node] = Combine(
                    ReadNode(tree, node << 1),
                    ReadNode(tree, (node << 1) | 1),
                    tree.Generation);
            }
        }
    }

    private void BuildActiveTree(ChannelTree tree, int head, int count)
    {
        if (count == 0)
        {
            return;
        }

        var firstLength = Math.Min(count, _capacity - head);
        BuildTreeRange(tree, head, head + firstLength);
        var remaining = count - firstLength;
        if (remaining > 0)
        {
            BuildTreeRange(tree, 0, remaining);
        }
    }

    private void BuildTreeRange(ChannelTree tree, int start, int end)
    {
        var left = start + _capacity;
        var right = end + _capacity;
        while (left < right)
        {
            if ((left & 1) != 0)
            {
                BuildSubtree(tree, left);
                left++;
            }

            if ((right & 1) != 0)
            {
                --right;
                BuildSubtree(tree, right);
            }

            left >>= 1;
            right >>= 1;
        }
    }

    private void BuildSubtree(ChannelTree tree, int node)
    {
        if (node >= _capacity)
        {
            return;
        }

        BuildSubtree(tree, node << 1);
        BuildSubtree(tree, (node << 1) | 1);
        tree.Nodes[node] = Combine(
            ReadNode(tree, node << 1),
            ReadNode(tree, (node << 1) | 1),
            tree.Generation);
    }

    private SegmentNode QueryPhysicalRange(ChannelTree tree, int start, int end)
    {
        var left = start + _capacity;
        var right = end + _capacity;
        var leftAggregate = EmptyNode(tree.Generation);
        var rightAggregate = EmptyNode(tree.Generation);

        while (left < right)
        {
            if ((left & 1) != 0)
            {
                _queryNodeVisits++;
                leftAggregate = Combine(leftAggregate, ReadNode(tree, left), tree.Generation);
                left++;
            }

            if ((right & 1) != 0)
            {
                --right;
                _queryNodeVisits++;
                rightAggregate = Combine(ReadNode(tree, right), rightAggregate, tree.Generation);
            }

            left >>= 1;
            right >>= 1;
        }

        return Combine(leftAggregate, rightAggregate, tree.Generation);
    }

    private int PhysicalIndex(int logicalIndex)
    {
        var physical = _head + logicalIndex;
        if (physical >= _capacity)
        {
            physical -= _capacity;
        }

        return physical;
    }

    private static Func<TelemetrySample, double>[] CopySelectors(
        IReadOnlyList<Func<TelemetrySample, double>> selectors)
    {
        ArgumentNullException.ThrowIfNull(selectors);
        var copied = new Func<TelemetrySample, double>[selectors.Count];
        for (var i = 0; i < copied.Length; i++)
        {
            copied[i] = selectors[i] ?? throw new ArgumentException("Selectors cannot contain null entries.", nameof(selectors));
        }

        return copied;
    }

    private static ChannelTree[] CreateTrees(int count, int capacity)
    {
        var trees = new ChannelTree[count];
        for (var i = 0; i < count; i++)
        {
            trees[i] = new ChannelTree(checked(capacity * 2));
        }

        return trees;
    }

    private static void StartNewGeneration(ChannelTree tree)
    {
        if (tree.Generation == int.MaxValue)
        {
            Array.Clear(tree.Nodes);
            tree.Generation = 1;
        }
        else
        {
            tree.Generation++;
            if (tree.Generation == 0)
            {
                tree.Generation = 1;
            }
        }
    }

    private static SegmentNode MakeLeaf(double value, int cursor, int generation)
    {
        if (!double.IsFinite(value))
        {
            return EmptyNode(generation);
        }

        return new SegmentNode
        {
            Count = 1,
            Min = value,
            Max = value,
            Sum = value,
            SumSquares = value * value,
            MinCursor = cursor,
            MaxCursor = cursor,
            Generation = generation
        };
    }

    private static SegmentNode EmptyNode(int generation) => new() { Generation = generation };

    private static SegmentNode ReadNode(ChannelTree tree, int index)
    {
        var node = tree.Nodes[index];
        return node.Generation == tree.Generation ? node : EmptyNode(tree.Generation);
    }

    private static SegmentNode Combine(in SegmentNode left, in SegmentNode right, int generation)
    {
        if (left.Count == 0)
        {
            return right.Count == 0 ? EmptyNode(generation) : right;
        }

        if (right.Count == 0)
        {
            return left;
        }

        var minFromLeft = left.Min < right.Min ||
            (left.Min == right.Min && IsEarlier(left.MinCursor, right.MinCursor));
        var maxFromLeft = left.Max > right.Max ||
            (left.Max == right.Max && IsEarlier(left.MaxCursor, right.MaxCursor));

        return new SegmentNode
        {
            Count = left.Count + right.Count,
            Min = minFromLeft ? left.Min : right.Min,
            Max = maxFromLeft ? left.Max : right.Max,
            Sum = left.Sum + right.Sum,
            SumSquares = left.SumSquares + right.SumSquares,
            MinCursor = minFromLeft ? left.MinCursor : right.MinCursor,
            MaxCursor = maxFromLeft ? left.MaxCursor : right.MaxCursor,
            Generation = generation
        };
    }

    private static bool IsEarlier(int leftCursor, int rightCursor) => unchecked(leftCursor - rightCursor) < 0;

    private static readonly TelemetryRange EmptyRange = new(0, double.NaN, double.NaN, 0, 0, -1, -1);

    private sealed class ChannelTree
    {
        public ChannelTree(int nodeCount)
        {
            Nodes = new SegmentNode[nodeCount];
            Generation = 1;
        }

        public SegmentNode[] Nodes { get; }
        public int Generation { get; set; }
    }

    private struct SegmentNode
    {
        public int Count;
        public int MinCursor;
        public int MaxCursor;
        public int Generation;
        public double Min;
        public double Max;
        public double Sum;
        public double SumSquares;
    }
}
