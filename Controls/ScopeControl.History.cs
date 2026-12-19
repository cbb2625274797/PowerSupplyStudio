using System.Windows;
using System.Windows.Media;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Controls;

public sealed partial class ScopeControl
{
    private TelemetryRing? _historySource;
    private TelemetryHistory? _history;
    private TelemetryVersion _historyVersion;
    private ScopeChannel[] _historyChannels = [];
    private bool _forcePull;
    private bool _summaryValid, _columnsReady;
    private long _summaryHistoryRevision = -1;
    private long _summaryNewestTicks;
    private double _summaryWindow;
    private long _summaryRevision;
    private bool[] _summaryVisible = [];
    private TelemetryRange[] _rangeStats = [];
    private int[] _bucketFirst = [];
    private int[] _bucketEnd = [];
    private int[] _colMinIndex = [];
    private int[] _colMaxIndex = [];
    private StreamGeometry?[] _traceGeometry = [];
    private long[] _traceRevision = [];
    private double[] _traceScale = [];
    private Rect[] _traceRect = [];

    private static void OnRingChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var scope = (ScopeControl)d;
        scope._layers = [];
        scope._historySource = null;
        scope._history = null;
        scope._summaryValid = false;
        scope._sampleCount = 0;
        scope._oldest = scope._newest = scope._presented = default;
        scope._offset = 0;
        scope._summaryValid = false;
        scope._cursorHandles.Clear();
        scope._cursorLanes.Clear();
        if (scope.ShowCursors) scope.ResetCursors();
        else scope.ClearCursors();
        if (scope.Paused) scope.PullSamples();
    }

    private bool EnsureHistory()
    {
        var ring = Ring;
        // A missing channel list is an empty selector set, not a reason to discard
        // frozen raw samples (the UI may replace a list via null while paused).
        var channels = Channels ?? Array.Empty<ScopeChannel>();
        if (ring is null)
        {
            _historySource = null;
            _history = null;
            _historyVersion = default;
            _sampleCount = 0;
            _renderedTicks = 0;
            _oldest = _newest = _presented = default;
            _summaryValid = false;
            return false;
        }

        var selectorsChanged = channels.Count != _historyChannels.Length;
        for (var c = 0; !selectorsChanged && c < channels.Count; c++)
            selectorsChanged = !ReferenceEquals(channels[c], _historyChannels[c]);
        if (_history is null || !ReferenceEquals(_historySource, ring) || selectorsChanged)
        {
            var selectors = new Func<TelemetrySample, double>[channels.Count];
            _historyChannels = new ScopeChannel[channels.Count];
            for (var c = 0; c < channels.Count; c++)
            {
                _historyChannels[c] = channels[c];
                selectors[c] = channels[c].Selector;
            }
            if (_history is null || !ReferenceEquals(_historySource, ring))
            {
                _historySource = ring;
                _history = new TelemetryHistory(ring.Capacity, selectors);
                _historyVersion = default;
                _scratch = new TelemetrySample[ring.Capacity];
                _sampleCount = 0;
                _forcePull = true;
            }
            else
            {
                _history.SetSelectors(selectors);
            }
            _summaryValid = false;
        }
        return true;
    }

    private void PullIndexedSamples()
    {
        if (!EnsureHistory()) return;
        var ring = _historySource!;
        if (!_forcePull && ring.Version == _historyVersion) return;
        var changes = ring.CopyChanges(_scratch, _historyVersion);
        _history!.Apply(_scratch, changes);
        _historyVersion = changes.Version;
        _forcePull = false;
        _sampleCount = _history.Count;
        _renderedTicks = _sampleCount > 0 ? _history[_sampleCount - 1].Timestamp.UtcTicks : 0;
        if (changes.Reset)
        {
            var restoreCursors = ShowCursors && (_seedYCursors || double.IsFinite(_cursorA) || double.IsFinite(_cursorB));
            _presented = default;
            _offset = 0;
            _cursorLanes.Clear();
            if (restoreCursors) ResetCursors();
            else ClearCursors();
            _summaryValid = false;
        }
        if (_sampleCount == 0)
        {
            _oldest = _newest = _presented = default;
            return;
        }

        _oldest = _history[0].Timestamp;
        _newest = _history[_sampleCount - 1].Timestamp;
        _playbackRate = 1;
        if (!SmoothScroll || _sampleCount < 2 || _presented < _oldest || _presented > _newest ||
            _presented >= _history[_sampleCount - 2].Timestamp || _history[_sampleCount - 1].Mode == OperatingMode.Fault)
        {
            _presented = _newest;
        }
        else if (!Paused && _sampleCount >= 20)
        {
            var firstInBatch = _history[_sampleCount - 20].Timestamp;
            var span = (_newest - firstInBatch).TotalSeconds;
            if (changes.Count == 20 && _history.TimestampsOrdered && span is > 0 and <= 2)
            {
                // Twenty points cover nineteen intervals. Leave a small reserve for
                // late BLE notifications instead of snapping ahead on every batch.
                var period = span * 20 / 19;
                var lag = (_newest - _presented).TotalSeconds;
                if (lag > period + 0.18)
                {
                    lag = period + 0.10;
                    _presented = _newest.AddSeconds(-lag);
                }
                _playbackRate = Math.Clamp(1 + (lag - period - 0.10) / (period * 3), 0.93, 1.08);
            }
            else if (_presented < firstInBatch)
                _presented = firstInBatch;
        }
    }

    private void EnsureSummary(int columns, IReadOnlyList<ScopeChannel> channels, int first, int end,
        DateTimeOffset newest, double window, bool deferColumns)
    {
        var slots = columns * channels.Count;
        if (_cachedColumns != columns || _colMin.Length != slots)
        {
            _cachedColumns = columns;
            _colMin = new double[slots];
            _colMax = new double[slots];
            _colMinIndex = new int[slots];
            _colMaxIndex = new int[slots];
            _bucketFirst = new int[columns];
            _bucketEnd = new int[columns];
            _summaryValid = false;
        }
        if (_rangeStats.Length != channels.Count)
        {
            _rangeStats = new TelemetryRange[channels.Count];
            _summaryVisible = new bool[channels.Count];
            _traceGeometry = new StreamGeometry?[channels.Count];
            _traceRevision = new long[channels.Count];
            _traceScale = new double[channels.Count];
            _traceRect = new Rect[channels.Count];
            _summaryValid = false;
        }

        bool unchanged = _summaryValid && _summaryHistoryRevision == _history!.Revision &&
            _summaryNewestTicks == newest.UtcTicks && _summaryWindow == window;
        for (var c = 0; unchanged && c < channels.Count; c++)
            unchanged = _summaryVisible[c] == channels[c].Visible;
        if (unchanged)
        {
            if (!deferColumns) EnsureColumns(first, end);
            return;
        }

        for (var c = 0; c < channels.Count; c++)
            _summaryVisible[c] = channels[c].Visible;

        _columnsReady = false;
        _summaryHistoryRevision = _history!.Revision;
        _summaryNewestTicks = newest.UtcTicks;
        _summaryWindow = window;
        _summaryValid = true;
        _summaryRevision++;
        if (!deferColumns) EnsureColumns(first, end);
        else
        {
            // A translated image needs exact visible statistics, not another
            // per-column envelope. The first image cache miss builds it once.
            for (var c = 0; c < channels.Count; c++)
                _rangeStats[c] = _summaryVisible[c] ? _history.Query(c, first, end) : default;
        }
    }

    private void EnsureColumns(int first, int end)
    {
        if (_columnsReady) return;
        _history!.SummarizeViewport(first, end, new DateTimeOffset(_summaryNewestTicks, TimeSpan.Zero),
            _summaryWindow, _cachedColumns, _summaryVisible, _rangeStats,
            _colMin, _colMax, _colMinIndex, _colMaxIndex, _bucketFirst, _bucketEnd);
        _columnsReady = true;
    }

    private StreamGeometry TraceGeometry(int c, ScopeChannel channel, double low, double high,
        double plotX, double plotW, double laneTop, double laneBottom)
    {
        var laneH = laneBottom - laneTop;
        var rect = new Rect(plotX, laneTop, plotW, laneH);
        if (_traceGeometry[c] is { } cached && _traceRevision[c] == _summaryRevision &&
            _traceScale[c] == channel.Scale && _traceRect[c] == rect) return cached;

        var geometry = new StreamGeometry();
        using (var context = geometry.Open())
        {
            var started = false;
            for (var column = 0; column < _cachedColumns; column++)
            {
                var slot = c * _cachedColumns + column;
                var minIndex = _colMinIndex[slot];
                var maxIndex = _colMaxIndex[slot];
                if (minIndex < 0)
                {
                    // Empty columns are normal at low sample rates. Break only if
                    // samples existed here but all selector values were nonfinite.
                    if (_bucketEnd[column] > _bucketFirst[column]) started = false;
                    continue;
                }
                var x = plotX + column * plotW / Math.Max(1, _cachedColumns - 1);
                var yMin = Math.Clamp(laneBottom - (_colMin[slot] - low) / (high - low) * laneH, laneTop, laneBottom);
                var yMax = Math.Clamp(laneBottom - (_colMax[slot] - low) / (high - low) * laneH, laneTop, laneBottom);
                var first = minIndex <= maxIndex ? yMin : yMax;
                var last = minIndex <= maxIndex ? yMax : yMin;
                if (!started)
                {
                    context.BeginFigure(new Point(x, first), false, false);
                    started = true;
                }
                else context.LineTo(new Point(x, first), true, false);
                if (minIndex != maxIndex && Math.Abs(last - first) > 0.05)
                    context.LineTo(new Point(x, last), true, false);
            }
        }
        geometry.Freeze();
        _traceGeometry[c] = geometry;
        _traceRevision[c] = _summaryRevision;
        _traceScale[c] = channel.Scale;
        _traceRect[c] = rect;
        return geometry;
    }
}
