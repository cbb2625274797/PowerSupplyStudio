using System.Runtime.InteropServices;

namespace PowerSupplyStudio.Core;

public enum OperatingMode
{
    Off,
    Cv,
    Cc,
    Fault
}

/// <summary>
/// One telemetry point. A sample is only ever produced by a session that can
/// actually measure the device; the UI never synthesises values.
/// </summary>
public readonly record struct TelemetrySample(
    DateTimeOffset Timestamp,
    double Voltage,
    double Current,
    double Power,
    double Temperature,
    double EnergyWh,
    double CapacityAh,
    bool OutputOn,
    OperatingMode Mode,
    uint WorkSeconds = 0);

public readonly record struct TelemetryVersion(Guid Epoch, long NextCursor);

public readonly record struct TelemetryChanges(TelemetryVersion Version, long FirstCursor, int Count, bool Reset);

/// <summary>
/// Fixed-capacity ring buffer. One writer (device thread) and one reader (UI
/// thread); every access is guarded by a short lock, which is ample at the
/// ~100 Hz rates involved and keeps the reader free of torn samples.
/// </summary>
public sealed class TelemetryRing
{
    // Allocate history as it arrives. A page of 1024 samples stays below the LOH threshold.
    private const int PageSize = 1024;
    private readonly TelemetrySample[]?[] _pages;
    private readonly object _gate = new();
    private long _lastReversal;
    private long _writeIndex;
    private long _count;
    private Guid _epoch = Guid.NewGuid();

    // Keep the full 1 h scope window at 100 Hz (360,001 inclusive points), plus headroom for panning.
    public TelemetryRing(int capacity = 400_000)
    {
        if (capacity < 16)
        {
            throw new ArgumentOutOfRangeException(nameof(capacity));
        }

        Capacity = capacity;
        _pages = new TelemetrySample[(capacity - 1) / PageSize + 1][];
    }

    public int Capacity { get; }

    public TelemetryVersion Version
    {
        get
        {
            lock (_gate)
            {
                return new TelemetryVersion(_epoch, _writeIndex);
            }
        }
    }

    public long Count
    {
        get
        {
            lock (_gate)
            {
                return _count;
            }
        }
    }

    public TelemetrySample? Latest
    {
        get
        {
            lock (_gate)
            {
                if (_count == 0) return null;
                var index = (int)((_writeIndex - 1) % Capacity);
                return _pages[index / PageSize]![index % PageSize];
            }
        }
    }

    public void Add(in TelemetrySample sample)
    {
        lock (_gate)
        {
            if (_count > 0 && sample.Timestamp < TimestampAt(_writeIndex - 1)) _lastReversal = _writeIndex;
            var index = (int)(_writeIndex % Capacity);
            var pageIndex = index / PageSize;
            var page = _pages[pageIndex] ??= new TelemetrySample[Math.Min(PageSize, Capacity - pageIndex * PageSize)];
            page[index % PageSize] = sample;
            _writeIndex++;
            if (_count < Capacity) _count++;
        }
    }

    // Callers hold _gate and only request retained cursors. The last page can be short.
    private void CopyRange(long first, Span<TelemetrySample> destination)
    {
        var index = (int)(first % Capacity);
        while (!destination.IsEmpty)
        {
            var source = _pages[index / PageSize]!.AsSpan(index % PageSize);
            var take = Math.Min(source.Length, destination.Length);
            source[..take].CopyTo(destination);
            destination = destination[take..];
            index += take;
            if (index == Capacity) index = 0;
        }
    }

    // Cursors refer to logical order even when the storage wraps.
    private DateTimeOffset TimestampAt(long cursor)
    {
        var index = (int)(cursor % Capacity);
        return _pages[index / PageSize]![index % PageSize].Timestamp;
    }

    private long Bound(long lo, DateTimeOffset time, bool upper)
    {
        var hi = _writeIndex;
        while (lo < hi)
        {
            var mid = lo + (hi - lo) / 2;
            var at = TimestampAt(mid);
            if (at < time || (upper && at == time)) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    internal List<TelemetrySample> SnapshotWindow(DateTimeOffset from, DateTimeOffset to)
    {
        if (from > to) return [];
        TelemetrySample[] unsorted;
        lock (_gate)
        {
            var oldest = _writeIndex - _count;
            // A backward step no longer matters once its left sample has expired.
            if (_lastReversal <= oldest)
            {
                var start = Bound(oldest, from, upper: false);
                var length = (int)(Bound(start, to, upper: true) - start);
                var points = new List<TelemetrySample>(length);
                CollectionsMarshal.SetCount(points, length);
                CopyRange(start, CollectionsMarshal.AsSpan(points));
                return points;
            }
            unsorted = SnapshotAll();
        }
        // Preserve arrival order for ties. Never sort under the writer lock.
        return unsorted.Where(p => p.Timestamp >= from && p.Timestamp <= to)
            .OrderBy(p => p.Timestamp).ToList();
    }

    internal TelemetrySample[] SnapshotAll()
    {
        lock (_gate)
        {
            if (_count == 0) return [];
            var samples = new TelemetrySample[(int)_count];
            CopyRange(_writeIndex - _count, samples);
            return samples;
        }
    }

    /// <summary>Copies the newest samples that fit, oldest first.</summary>
    public int Snapshot(TelemetrySample[] destination) => Snapshot(destination, int.MaxValue);

    public int Snapshot(TelemetrySample[] destination, int maxCount)
    {
        ArgumentNullException.ThrowIfNull(destination);
        if (maxCount <= 0) return 0;
        lock (_gate)
        {
            var take = (int)Math.Min(_count, Math.Min(destination.Length, maxCount));
            CopyRange(_writeIndex - take, destination.AsSpan(0, take));
            return take;
        }
    }

    public TelemetryBatch SnapshotSince(Guid? epoch, long cursor, int limit)
    {
        if (cursor < 0) throw new ArgumentOutOfRangeException(nameof(cursor));
        if (limit is < 1 or > 2000) throw new ArgumentOutOfRangeException(nameof(limit));
        lock (_gate)
        {
            var oldest = _writeIndex - _count;
            var requested = epoch == _epoch ? Math.Min(cursor, _writeIndex) : oldest;
            var start = Math.Max(oldest, requested);
            var take = (int)Math.Min(limit, _writeIndex - start);
            var samples = take == 0 ? Array.Empty<TelemetrySample>() : new TelemetrySample[take];
            CopyRange(start, samples);
            return new TelemetryBatch(_epoch, requested, start + take, oldest,
                Math.Max(0, oldest - requested), samples);
        }
    }

    public void Clear()
    {
        lock (_gate)
        {
            Array.Clear(_pages);
            _lastReversal = 0;
            _writeIndex = 0;
            _count = 0;
            _epoch = Guid.NewGuid();
        }
    }

    public TelemetryChanges CopyChanges(TelemetrySample[] destination, TelemetryVersion version)
    {
        ArgumentNullException.ThrowIfNull(destination);
        if (destination.Length < Capacity)
        {
            throw new ArgumentException("Destination must be at least the ring capacity.", nameof(destination));
        }

        lock (_gate)
        {
            var oldest = _writeIndex - _count;
            var reset = version.Epoch != _epoch || version.NextCursor < oldest || version.NextCursor > _writeIndex;
            var first = reset ? oldest : version.NextCursor;
            var take = (int)(_writeIndex - first);
            CopyRange(first, destination.AsSpan(0, take));
            return new TelemetryChanges(new TelemetryVersion(_epoch, _writeIndex), first, take, reset);
        }
    }
}

public sealed record TelemetryBatch(Guid Epoch, long RequestedCursor, long NextCursor,
    long OldestCursor, long LostSamples, IReadOnlyList<TelemetrySample> Samples);
