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
    private readonly TelemetrySample[] _buffer;
    private readonly object _gate = new();
    private long _writeIndex;
    private long _count;
    private Guid _epoch = Guid.NewGuid();

    public TelemetryRing(int capacity = 100000)
    {
        if (capacity < 16)
        {
            throw new ArgumentOutOfRangeException(nameof(capacity));
        }

        _buffer = new TelemetrySample[capacity];
    }

    public int Capacity => _buffer.Length;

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
                return _count == 0 ? null : _buffer[(int)((_writeIndex - 1) % _buffer.Length)];
            }
        }
    }

    public void Add(in TelemetrySample sample)
    {
        lock (_gate)
        {
            _buffer[(int)(_writeIndex % _buffer.Length)] = sample;
            _writeIndex++;
            if (_count < _buffer.Length)
            {
                _count++;
            }
        }
    }

    /// <summary>
    /// Copies up to <paramref name="destination"/>.Length newest samples, oldest first.
    /// Returns the number of samples written.
    /// </summary>
    public int Snapshot(TelemetrySample[] destination)
    {
        ArgumentNullException.ThrowIfNull(destination);

        lock (_gate)
        {
            var take = (int)Math.Min(_count, destination.Length);
            var start = _writeIndex - take;
            for (var i = 0; i < take; i++)
            {
                destination[i] = _buffer[(int)((start + i) % _buffer.Length)];
            }

            return take;
        }
    }

    /// <summary>
    /// Copies the newest <paramref name="maxCount"/> samples, oldest first, without
    /// touching more of the ring than the caller asked for. Used by the scope so a
    /// long time base does not copy the whole history every frame.
    /// </summary>
    public int Snapshot(TelemetrySample[] destination, int maxCount)
    {
        ArgumentNullException.ThrowIfNull(destination);

        if (maxCount <= 0)
        {
            return 0;
        }

        lock (_gate)
        {
            var take = (int)Math.Min(_count, Math.Min(destination.Length, maxCount));
            var start = _writeIndex - take;
            for (var i = 0; i < take; i++)
            {
                destination[i] = _buffer[(int)((start + i) % _buffer.Length)];
            }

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
            var start = Math.Max(oldest, Math.Min(requested, _writeIndex));
            var take = (int)Math.Min(limit, _writeIndex - start);
            var samples = new TelemetrySample[take];
            for (var i = 0; i < take; i++)
                samples[i] = _buffer[(int)((start + i) % _buffer.Length)];
            return new TelemetryBatch(_epoch, requested, start + take, oldest,
                Math.Max(0, oldest - requested), samples);
        }
    }

    public void Clear()
    {
        lock (_gate)
        {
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
            for (var i = 0; i < take; i++)
            {
                destination[i] = _buffer[(int)((first + i) % _buffer.Length)];
            }

            return new TelemetryChanges(new TelemetryVersion(_epoch, _writeIndex), first, take, reset);
        }
    }
}

public sealed record TelemetryBatch(Guid Epoch, long RequestedCursor, long NextCursor,
    long OldestCursor, long LostSamples, IReadOnlyList<TelemetrySample> Samples);
