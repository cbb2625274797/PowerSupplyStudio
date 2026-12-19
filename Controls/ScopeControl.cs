using System.ComponentModel;
using System.Globalization;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// One trace on the scope. Statistic properties are updated by the control at
/// its own refresh cadence and raise <see cref="ObservableObject.PropertyChanged"/>
/// so the read-out strip can bind to them.
/// </summary>
public sealed class ScopeChannel : ObservableObject
{
    private bool _visible = true;
    private double _scale = 1.0;
    private double _last;
    private double _min;
    private double _max;
    private double _avg;
    private double _rms;

    public string Key { get; init; } = string.Empty;

    public string Label { get; init; } = string.Empty;

    public string Unit { get; init; } = string.Empty;

    public Brush Stroke { get; init; } = Brushes.Cyan;

    public Func<TelemetrySample, double> Selector { get; init; } = _ => 0.0;

    public bool Visible
    {
        get => _visible;
        set => SetProperty(ref _visible, value);
    }

    /// <summary>Vertical gain chosen by the user; the trace is stretched by it.</summary>
    public double Scale
    {
        get => _scale;
        set => SetProperty(ref _scale, Math.Clamp(value, 0.1, 100.0));
    }

    public double Last
    {
        get => _last;
        internal set => SetProperty(ref _last, value);
    }

    public double Min
    {
        get => _min;
        internal set => SetProperty(ref _min, value);
    }

    public double Max
    {
        get => _max;
        internal set => SetProperty(ref _max, value);
    }

    public double Avg
    {
        get => _avg;
        internal set => SetProperty(ref _avg, value);
    }

    public double Rms
    {
        get => _rms;
        internal set => SetProperty(ref _rms, value);
    }
}

/// <summary>
/// Multi-channel oscilloscope drawn through the retained WPF visual tree.
/// <para>
/// Rendering is driven by <see cref="Invalidate"/> at the UI's own cadence, never
/// per telemetry sample. An incremental rendering index retains exact raw samples
/// for cursors and queries min/max envelopes by pixel column. Retained history is
/// never rescanned for layout, hover or overlay-only redraws.
/// </para>
/// </summary>
public sealed partial class ScopeControl : FrameworkElement, INotifyPropertyChanged, IHudAnimated
{
    private const double LeftGutter = 12;
    private const double RightGutter = 12;
    private const double TopGutter = 8;
    private const double BottomGutter = 22;
    private const int MaxTraceColumns = 1024;
    private const int GlowMaxColumns = 720;

    private readonly VisualCollection _visuals;
    private readonly DrawingVisual _plot = new();
    private readonly Dictionary<string, FormattedText> _textCache = new(StringComparer.Ordinal);
    private readonly Dictionary<Color, SolidColorBrush> _solidBrushCache = [];
    private readonly Dictionary<(Brush Brush, double Thickness, PenLineJoin Join, DashStyle? Dash), Pen> _penCache = [];
    private readonly Typeface _mono = new("Cascadia Mono, Consolas");
    private readonly Typeface _ui = new("Microsoft YaHei UI, Segoe UI");

    private TelemetrySample[] _scratch = [];
    private int _sampleCount;
    private DateTimeOffset _newest;
    private DateTimeOffset _oldest;
    private DateTimeOffset _presented;
    private double _playbackRate = 1;
    public static readonly DependencyProperty SmoothScrollProperty = DependencyProperty.Register(
        nameof(SmoothScroll), typeof(bool), typeof(ScopeControl),
        new FrameworkPropertyMetadata(false, FrameworkPropertyMetadataOptions.AffectsRender));
    public bool SmoothScroll
    {
        get => (bool)GetValue(SmoothScrollProperty);
        set => SetValue(SmoothScrollProperty, value);
    }
    private double _cursorA = double.NaN;
    private double _cursorB = double.NaN;
    private double _cursorY1 = double.NaN;
    private double _cursorY2 = double.NaN;
    private ScopeChannel? _cursorChannel;
    private string _cursorSummary = string.Empty;
    private string _timeBaseText = string.Empty;
    private int _cachedColumns;
    private double[] _colMin = [];
    private double[] _colMax = [];
    private IReadOnlyList<ScopeChannel>? _attached;
    private double _clock;
    private Brush? _idleBeamBrush;
    private Pen? _idleLinePen;
    private Color _idlePaletteColor;
    private bool _idlePaletteReady;

    public ScopeControl()
    {
        _visuals = new VisualCollection(this) { _plot };
        ClipToBounds = true;
        Focusable = false;
        Loaded += (_, _) => HudTicker.Subscribe(this);
        Unloaded += (_, _) => HudTicker.Unsubscribe(this);
    }

    public void HudTick(double seconds, double frameMs)
    {
        _clock += seconds;
        // The cached bitmap supports fractional translation. Waiting for a full DIP
        // here would throttle a 30 s viewport to ~30 updates/s even on a fast display.
        if (!Paused && SmoothScroll && seconds > 0 && _sampleCount > 1 && _presented < _newest)
        {
            var advance = seconds * _playbackRate;
            _presented = advance >= (_newest - _presented).TotalSeconds ? _newest : _presented.AddSeconds(advance);
            Invalidate();
        }
        if (_zoomLeft > 0 || _layoutLeft > 0) AdvanceView(seconds);
        else if (!Paused && (_sampleCount < 2 || _forcePull || Ring?.Version != _historyVersion))
            Invalidate();
    }

    public event PropertyChangedEventHandler? PropertyChanged;

    protected override int VisualChildrenCount => _visuals.Count;

    protected override Visual GetVisualChild(int index) => _visuals[index];

    public static readonly DependencyProperty RingProperty = DependencyProperty.Register(
        nameof(Ring), typeof(TelemetryRing), typeof(ScopeControl),
        new FrameworkPropertyMetadata(null, FrameworkPropertyMetadataOptions.AffectsRender, OnRingChanged));

    public TelemetryRing? Ring
    {
        get => (TelemetryRing?)GetValue(RingProperty);
        set => SetValue(RingProperty, value);
    }

    public static readonly DependencyProperty ChannelsProperty = DependencyProperty.Register(
        nameof(Channels), typeof(IReadOnlyList<ScopeChannel>), typeof(ScopeControl),
        new FrameworkPropertyMetadata(null, FrameworkPropertyMetadataOptions.AffectsRender, OnChannelsChanged));

    public IReadOnlyList<ScopeChannel>? Channels
    {
        get => (IReadOnlyList<ScopeChannel>?)GetValue(ChannelsProperty);
        set => SetValue(ChannelsProperty, value);
    }

    public static readonly DependencyProperty WindowSecondsProperty = DependencyProperty.Register(
        nameof(WindowSeconds), typeof(double), typeof(ScopeControl),
        new FrameworkPropertyMetadata(30.0, FrameworkPropertyMetadataOptions.AffectsRender, OnWindowChanged, CoerceWindow));

    /// <summary>Width of the visible time base in seconds.</summary>
    public double WindowSeconds
    {
        get => (double)GetValue(WindowSecondsProperty);
        set => SetValue(WindowSecondsProperty, value);
    }

    public static readonly DependencyProperty PausedProperty = DependencyProperty.Register(
        nameof(Paused), typeof(bool), typeof(ScopeControl),
        new FrameworkPropertyMetadata(false, FrameworkPropertyMetadataOptions.AffectsRender, OnPauseChanged));

    public bool Paused
    {
        get => (bool)GetValue(PausedProperty);
        set => SetValue(PausedProperty, value);
    }

    public static readonly DependencyProperty ShowCursorsProperty = DependencyProperty.Register(
        nameof(ShowCursors), typeof(bool), typeof(ScopeControl),
        new FrameworkPropertyMetadata(false, FrameworkPropertyMetadataOptions.AffectsRender, OnCursorsChanged));

    public bool ShowCursors
    {
        get => (bool)GetValue(ShowCursorsProperty);
        set => SetValue(ShowCursorsProperty, value);
    }

    public static readonly DependencyProperty StackedProperty = DependencyProperty.Register(
        nameof(Stacked), typeof(bool), typeof(ScopeControl),
        new FrameworkPropertyMetadata(true, FrameworkPropertyMetadataOptions.AffectsRender, OnLayoutChanged));

    /// <summary>True gives each channel its own lane; false overlays them normalised to their own range.</summary>
    public bool Stacked
    {
        get => (bool)GetValue(StackedProperty);
        set => SetValue(StackedProperty, value);
    }

    public static readonly DependencyProperty ShowGridProperty = DependencyProperty.Register(
        nameof(ShowGrid), typeof(bool), typeof(ScopeControl),
        new FrameworkPropertyMetadata(true, FrameworkPropertyMetadataOptions.AffectsRender));

    public bool ShowGrid
    {
        get => (bool)GetValue(ShowGridProperty);
        set => SetValue(ShowGridProperty, value);
    }

    public static readonly DependencyProperty AccentProperty = DependencyProperty.Register(
        nameof(Accent), typeof(Brush), typeof(ScopeControl),
        new FrameworkPropertyMetadata(Brushes.Cyan, FrameworkPropertyMetadataOptions.AffectsRender));

    public static readonly DependencyProperty ComputeStatsProperty = DependencyProperty.Register(
        nameof(ComputeStats), typeof(bool), typeof(ScopeControl),
        new FrameworkPropertyMetadata(true, FrameworkPropertyMetadataOptions.AffectsRender));

    /// <summary>
    /// When false the control still draws, but does not push statistics back into
    /// the channels. Used by the small dashboard scope so a second view of the
    /// same data costs nothing extra.
    /// </summary>
    public bool ComputeStats
    {
        get => (bool)GetValue(ComputeStatsProperty);
        set => SetValue(ComputeStatsProperty, value);
    }

    public Brush Accent
    {
        get => (Brush)GetValue(AccentProperty);
        set => SetValue(AccentProperty, value);
    }

    public static readonly DependencyProperty MutedBrushProperty = DependencyProperty.Register(
        nameof(MutedBrush), typeof(Brush), typeof(ScopeControl),
        new FrameworkPropertyMetadata(Brushes.Gray, FrameworkPropertyMetadataOptions.AffectsRender));

    public Brush MutedBrush
    {
        get => (Brush)GetValue(MutedBrushProperty);
        set => SetValue(MutedBrushProperty, value);
    }

    /// <summary>Per-channel values at the two cursors and the delta between them.</summary>
    public string CursorSummary
    {
        get => _cursorSummary;
        private set
        {
            if (!string.Equals(_cursorSummary, value, StringComparison.Ordinal))
            {
                _cursorSummary = value;
                PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(CursorSummary)));
            }
        }
    }

    public ScopeChannel? CursorChannel
    {
        get => _cursorChannel;
        set
        {
            if (ReferenceEquals(_cursorChannel, value)) return;
            EndCursorDrag();
            _cursorHandles.Clear();
            _cursorChannel = value;
            _cursorY1 = _cursorY2 = double.NaN;
            _seedYCursors = ShowCursors;
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(CursorChannel)));
            Invalidate();
        }
    }

    private static void OnCursorsChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var scope = (ScopeControl)d;
        if ((bool)e.NewValue) scope.ResetCursors();
        else scope.ClearCursors();
    }

    /// <summary>Human readable time base, e.g. "30 s / 屏 · 采样 50 Hz".</summary>
    public string TimeBaseText
    {
        get => _timeBaseText;
        private set
        {
            if (!string.Equals(_timeBaseText, value, StringComparison.Ordinal))
            {
                _timeBaseText = value;
                PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(nameof(TimeBaseText)));
            }
        }
    }

    /// <summary>Redraw now. Cheap enough to call at 20 Hz.</summary>
    public void Invalidate() => InvalidateVisual();

    private static object CoerceWindow(DependencyObject d, object baseValue)
    {
        var v = (double)baseValue;
        return double.IsNaN(v) ? 30.0 : Math.Clamp(v, 0.5, 3600.0);
    }

    private static void OnWindowChanged(DependencyObject d, DependencyPropertyChangedEventArgs e) =>
        ((ScopeControl)d).Invalidate();

    private static void OnChannelsChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var scope = (ScopeControl)d;
        scope.DetachChannels(e.OldValue as IReadOnlyList<ScopeChannel>);
        scope.AttachChannels(e.NewValue as IReadOnlyList<ScopeChannel>);
        scope._summaryValid = false;
        scope.CursorChannel = (e.NewValue as IReadOnlyList<ScopeChannel>)?.FirstOrDefault(channel => channel.Visible);
        // Refresh selector indexes only from the render-owned raw history. Pulling
        // here would consume live ring changes and advance a paused snapshot.
        if (scope.Paused) scope.EnsureHistory();
        scope.Invalidate();
    }

    private void AttachChannels(IReadOnlyList<ScopeChannel>? channels)
    {
        _attached = channels;
        if (channels is null)
        {
            return;
        }

        foreach (var channel in channels)
        {
            channel.PropertyChanged += OnChannelChanged;
        }
    }

    private void DetachChannels(IReadOnlyList<ScopeChannel>? channels)
    {
        if (channels is null)
        {
            return;
        }

        foreach (var channel in channels)
        {
            channel.PropertyChanged -= OnChannelChanged;
        }
    }

    private void OnChannelChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(ScopeChannel.Visible) && sender is ScopeChannel { Visible: false } hidden &&
            ReferenceEquals(_cursorChannel, hidden))
            CursorChannel = Channels?.FirstOrDefault(channel => channel.Visible);
        // Statistic notifications are outputs of a render pass, not invalidations.
        if (e.PropertyName is nameof(ScopeChannel.Visible) or nameof(ScopeChannel.Scale)) Invalidate();
    }

    protected override Size MeasureOverride(Size availableSize)
    {
        var w = double.IsInfinity(availableSize.Width) ? 800 : availableSize.Width;
        var h = double.IsInfinity(availableSize.Height) ? 300 : availableSize.Height;
        return new Size(w, h);
    }

    protected override void OnMouseLeftButtonDown(MouseButtonEventArgs e)
    {
        base.OnMouseLeftButtonDown(e);
        if (!Interactive || BeginCursorDrag(e)) return;
        BeginPan(e);
    }

    protected override void OnMouseRightButtonDown(MouseButtonEventArgs e)
    {
        base.OnMouseRightButtonDown(e);
        if (!Interactive || !ShowCursors) return;
        ClearCursors();
        e.Handled = true;
    }

    private void PullSamples() => PullIndexedSamples();

    private int FirstIndexWithinWindow(DateTimeOffset cutoff) => _history?.LowerBound(cutoff) ?? 0;

    private FormattedText Text(string text, Typeface typeface, double size, Brush brush)
    {
        var key = string.Concat(text, "|", size.ToString("0.##", CultureInfo.InvariantCulture), "|",
            brush is SolidColorBrush solid ? solid.Color.ToString() : brush.ToString());
        if (_textCache.TryGetValue(key, out var cached))
        {
            return cached;
        }

        if (_textCache.Count > 600)
        {
            _textCache.Clear();
        }

        var formatted = new FormattedText(text, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
            typeface, size, brush, 1.0);
        _textCache[key] = formatted;
        return formatted;
    }

    private SolidColorBrush SolidBrushFor(Color color)
    {
        if (_solidBrushCache.TryGetValue(color, out var cached)) return cached;
        if (_solidBrushCache.Count > 64) _solidBrushCache.Clear();
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        _solidBrushCache[color] = brush;
        return brush;
    }

    private Pen CachedPen(Brush brush, double thickness, PenLineJoin join = PenLineJoin.Miter, DashStyle? dash = null)
    {
        var key = (brush, thickness, join, dash);
        if (brush.IsFrozen && _penCache.TryGetValue(key, out var cached)) return cached;
        if (_penCache.Count > 128) _penCache.Clear();
        // Never freeze a caller-owned mutable brush. Animated/theme brushes need a
        // fresh snapshot; only immutable brushes can safely share a cached pen.
        var pen = new Pen(brush.IsFrozen ? brush : brush.CloneCurrentValue(), thickness) { LineJoin = join };
        if (dash is not null) pen.DashStyle = dash;
        pen.Freeze();
        if (brush.IsFrozen) _penCache[key] = pen;
        return pen;
    }

    protected override void OnRender(DrawingContext dc)
    {
        HudRenderCost.Begin();
        try
        {
            _cursorHandles.Clear();
            _cursorLanes.Clear();
            var w = ActualWidth;
            var h = ActualHeight;
            if (w < 60 || h < 60)
            {
                CursorSummary = string.Empty;
                return;
            }

            if (!Paused)
            {
                PullSamples();
            }

            var plotX = LeftGutter;
            var plotY = TopGutter;
            var plotW = Math.Max(1, w - LeftGutter - RightGutter);
            var plotH = Math.Max(1, h - TopGutter - BottomGutter);
            var columns = Math.Max(8, Math.Min(MaxTraceColumns, (int)plotW));

            var accent = Accent;
            var muted = MutedBrush;

            // background + grid
            dc.DrawRectangle(SolidBrushFor(Color.FromArgb(90, 10, 10, 14)), null,
                new Rect(plotX, plotY, plotW, plotH));

            if (ShowGrid)
            {
                var gridPen = CachedPen(SolidBrushFor(Color.FromArgb(20, 255, 255, 255)), 1);
                const int hDiv = 10;
                const int vDiv = 6;
                for (var i = 0; i <= hDiv; i++)
                {
                    var x = plotX + plotW * i / hDiv;
                    dc.DrawLine(gridPen, new Point(x, plotY), new Point(x, plotY + plotH));
                }

                for (var i = 0; i <= vDiv; i++)
                {
                    var y = plotY + plotH * i / vDiv;
                    dc.DrawLine(gridPen, new Point(plotX, y), new Point(plotX + plotW, y));
                }

                var axisPen = CachedPen(SolidBrushFor(Color.FromArgb(46, 255, 255, 255)), 1);
                dc.DrawRectangle(null, axisPen, new Rect(plotX, plotY, plotW, plotH));
            }

            var window = WindowSeconds;
            if (!Paused && !SmoothScroll) _presented = _newest;
            var newest = _sampleCount > 0 ? _presented - TimeSpan.FromSeconds(_offset) : DateTimeOffset.UtcNow;
            var cutoff = newest.UtcTicks < window * TimeSpan.TicksPerSecond ? DateTimeOffset.MinValue : newest - TimeSpan.FromSeconds(window);

            // time axis
            for (var i = 0; i <= 10; i += 2)
            {
                var x = plotX + plotW * i / 10;
                var secondsAgo = _offset + window * (1 - (double)i / 10);
                var label = secondsAgo < 0.0005 ? (Paused || _presented < _newest ? "0 s" : "now") : secondsAgo < 1
                    ? $"-{secondsAgo * 1000:0}ms" : $"-{secondsAgo:0.###}s";
                var ft = Text(label, _mono, 10, muted);
                dc.DrawText(ft, new Point(Math.Min(Math.Max(x - ft.Width / 2, plotX), plotX + plotW - ft.Width),
                    plotY + plotH + 5));
            }

            var channels = Channels;
            var visibleCount = 0;
            if (channels is not null)
            {
                for (var i = 0; i < channels.Count; i++)
                {
                    if (channels[i].Visible)
                    {
                        visibleCount++;
                    }
                }
            }

            if (channels is null || visibleCount == 0)
            {
                var ft = Text("没有可见通道", _ui, 13, muted);
                dc.DrawText(ft, new Point(plotX + plotW / 2 - ft.Width / 2, plotY + plotH / 2 - ft.Height / 2));
                CursorSummary = string.Empty;
                TimeBaseText = $"{DurationText(TargetWindow)} / 屏";
                return;
            }

            int first = _sampleCount == 0 ? 0 : FirstIndexWithinWindow(cutoff);
            int end = _sampleCount == 0 ? 0 : _history!.UpperBound(newest);
            int range = end - first;
            if (range < 1 || _sampleCount < 2)
            {
                if (!Paused) DrawIdleBeam(dc, accent, plotX, plotY, plotW, plotH);
                var ft = Text(Paused ? "当前视窗无数据" : "等待遥测数据…", _ui, 15, accent);
                dc.DrawText(ft, new Point(plotX + plotW / 2 - ft.Width / 2, plotY + plotH / 2 - ft.Height / 2));
                if (ComputeStats)
                {
                    foreach (var channel in channels)
                    {
                        channel.Last = double.NaN;
                        channel.Min = double.NaN;
                        channel.Max = double.NaN;
                        channel.Avg = double.NaN;
                        channel.Rms = double.NaN;
                    }
                }

                CursorSummary = string.Empty;
                TimeBaseText = $"{DurationText(TargetWindow)} / 屏";
                return;
            }

            var raster = range >= 512 && _history!.TimestampsOrdered && _layoutLeft <= 0;
            EnsureSummary(columns, channels, first, end, newest, window, raster && SmoothScroll && !Paused && newest < _newest);
            var newestSample = _history![end - 1];
            var spacing = plotH / visibleCount * (1 - _overlay);
            var laneH = spacing + plotH * _overlay;
            var focus = !Stacked && Highlight is { Visible: true } ? Highlight : null;
            var lane = 0;

            for (var c = 0; c < channels.Count; c++)
            {
                var channel = channels[c];
                if (!channel.Visible)
                {
                    continue;
                }

                var stats = _rangeStats[c];
                if (ComputeStats)
                {
                    channel.Last = channel.Selector(newestSample);
                    channel.Min = stats.Count > 0 ? stats.Min : double.NaN;
                    channel.Max = stats.Count > 0 ? stats.Max : double.NaN;
                    channel.Avg = stats.Count > 0 ? stats.Sum / stats.Count : double.NaN;
                    channel.Rms = stats.Count > 0 ? Math.Sqrt(stats.SumSquares / stats.Count) : double.NaN;
                }

                if (stats.Count == 0)
                {
                    lane++;
                    continue;
                }

                var low = stats.Min;
                var high = stats.Max;
                var span = high - low;
                if (span < 1e-9)
                {
                    var pad = Math.Max(1e-3, Math.Abs(high) * 0.05);
                    low -= pad;
                    high += pad;
                    span = high - low;
                }
                else
                {
                    var pad = span * 0.08;
                    low -= pad;
                    high += pad;
                    span = high - low;
                }

                var center = (low + high) / 2;
                var half = span / 2 / channel.Scale;
                low = center - half;
                high = center + half;

                var laneTop = plotY + lane * spacing;
                var laneBottom = laneTop + laneH;
                _cursorLanes[channel] = new CursorLane(low, high, new Rect(plotX, laneTop, plotW, laneH));
                lane++;

                bool dim = focus != null && channel != focus;
                if (dim) dc.PushOpacity(0.17);
                if (raster && double.IsFinite(span) && high > low && double.IsFinite(high - low) &&
                    channel.Stroke is SolidColorBrush { IsFrozen: true, Opacity: 1, Color.A: 255 })
                    DrawRasterTrace(dc, c, channel, first, end, _cursorLanes[channel].Bounds, low, high, focus);
                else
                {
                    EnsureColumns(first, end);
                    var geometry = TraceGeometry(c, channel, low, high, plotX, plotW, laneTop, laneBottom);
                    var lineJoin = columns < GlowMaxColumns ? PenLineJoin.Round : PenLineJoin.Bevel;
                    // Keep the expensive wide halo for compact plots; dense plots use the crisp trace only.
                    if (!dim && _overlay <= 0.01 && columns < GlowMaxColumns)
                    {
                        var glowColor = Color.FromArgb(46, channel.Stroke is SolidColorBrush sb ? sb.Color.R : (byte)139,
                            channel.Stroke is SolidColorBrush sb2 ? sb2.Color.G : (byte)124,
                            channel.Stroke is SolidColorBrush sb3 ? sb3.Color.B : (byte)255);
                        var glowPen = CachedPen(SolidBrushFor(glowColor), 5.0, lineJoin);
                        dc.DrawGeometry(null, glowPen, geometry);
                    }

                    var pen = CachedPen(channel.Stroke, focus == channel ? 2.3 : 1.6, lineJoin);
                    dc.DrawGeometry(null, pen, geometry);
                }

                // live head: a bright dot at the newest sample so the eye can find "now"
                var headValue = channel.Selector(newestSample);
                if (!double.IsNaN(headValue) && !double.IsInfinity(headValue))
                {
                    var headY = Math.Clamp(laneBottom - (headValue - low) / (high - low) * laneH, laneTop, laneBottom);
                    var headX = plotX + plotW * Math.Clamp(1 - (newest - newestSample.Timestamp).TotalSeconds / window, 0, 1);
                    var halo = SolidBrushFor(Color.FromArgb(70,
                        channel.Stroke is SolidColorBrush hc ? hc.Color.R : (byte)139,
                        channel.Stroke is SolidColorBrush hc2 ? hc2.Color.G : (byte)124,
                        channel.Stroke is SolidColorBrush hc3 ? hc3.Color.B : (byte)255));
                    dc.DrawEllipse(halo, null, new Point(headX, headY), 7, 7);
                    dc.DrawEllipse(channel.Stroke, null, new Point(headX, headY), 3.2, 3.2);
                    dc.DrawEllipse(Brushes.White, null, new Point(headX, headY), 1.4, 1.4);
                }

                if (dim) dc.Pop();
                if (_overlay > 0.01) continue;
                if (ShowGrid)
                {
                    var sep = CachedPen(SolidBrushFor(Color.FromArgb(18, 255, 255, 255)), 1);
                    dc.DrawLine(sep, new Point(plotX, laneTop), new Point(plotX + plotW, laneTop));
                }

                var topLabel = Text($"{channel.Label}  {high:0.###} {channel.Unit}", _mono, 10, muted);
                dc.DrawText(topLabel, new Point(plotX + 6, laneTop + 3));
                var bottomLabel = Text(low.ToString("0.###", CultureInfo.InvariantCulture), _mono, 10, muted);
                dc.DrawText(bottomLabel, new Point(plotX + 6, laneBottom - bottomLabel.Height - 3));
            }

            DrawCursors(dc, accent, plotX, plotY, plotW, plotH, _presented, first, end);
            DrawZoomMarker(dc, new Rect(plotX, plotY, plotW, plotH));

            if (Paused)
            {
                var ft = Text(_offset > 0 ? $"暂停 · -{_offset:0.###} s" : "已暂停", _ui, 11, accent);
                dc.DrawText(ft, new Point(plotX + plotW - ft.Width - 8, plotY + 6));
            }

            var rate = range > 1
                ? (range - 1) / Math.Max(0.001, (newestSample.Timestamp - _history![first].Timestamp).TotalSeconds)
                : 0;
            TimeBaseText = $"{DurationText(TargetWindow)} / 屏"
                            + (rate > 0 ? $" · {rate:0.#} Hz · {range} 点" : string.Empty);
        }
        finally
        {
            HudRenderCost.End();
        }
    }

    /// <summary>
    /// A slow sweep across the empty plot, so an idle scope reads as "armed and
    /// waiting" rather than broken. Cheap: one gradient rectangle per frame.
    /// </summary>
    private void DrawIdleBeam(DrawingContext dc, Brush accent, double plotX, double plotY, double plotW, double plotH)
    {
        var color = accent is SolidColorBrush solid ? solid.Color : Color.FromRgb(139, 124, 255);
        if (!_idlePaletteReady || color != _idlePaletteColor)
        {
            var beam = new LinearGradientBrush { StartPoint = new Point(0, 0), EndPoint = new Point(1, 0) };
            beam.GradientStops.Add(new GradientStop(Color.FromArgb(0, color.R, color.G, color.B), 0));
            beam.GradientStops.Add(new GradientStop(Color.FromArgb(34, color.R, color.G, color.B), 1));
            beam.Freeze();

            var lineBrush = new SolidColorBrush(Color.FromArgb(90, color.R, color.G, color.B));
            lineBrush.Freeze();
            var linePen = new Pen(lineBrush, 1);
            linePen.Freeze();

            _idleBeamBrush = beam;
            _idleLinePen = linePen;
            _idlePaletteColor = color;
            _idlePaletteReady = true;
        }

        var phase = (_clock % 3.2) / 3.2;
        var x = plotX + phase * plotW;
        dc.DrawRectangle(_idleBeamBrush, null, new Rect(Math.Max(plotX, x - plotW * 0.18), plotY, plotW * 0.18, plotH));
        dc.DrawLine(_idleLinePen, new Point(x, plotY), new Point(x, plotY + plotH));
    }

    // Floor lookup over the visible history slice; exact timestamp ties resolve to
    // the final duplicate. Clamp cursor positions at either edge to visible samples.
    private int IndexAt(DateTimeOffset timestamp, int first, int end)
    {
        if (_sampleCount == 0 || first < 0 || end <= first || end > _sampleCount) return -1;
        if (!_history!.TimestampsOrdered)
        {
            var floor = -1;
            for (var index = first; index < end; index++)
                if (_history[index].Timestamp <= timestamp) floor = index;
            return Math.Clamp(floor < 0 ? first : floor, first, end - 1);
        }

        var low = first;
        var high = end;
        while (low < high)
        {
            var middle = low + ((high - low) / 2);
            if (_history![middle].Timestamp <= timestamp) low = middle + 1;
            else high = middle;
        }
        return Math.Clamp(low - 1, first, end - 1);
    }

    /// <summary>Clears both X and Y cursor pairs.</summary>
    public void ClearCursors()
    {
        EndCursorDrag();
        EndPan();
        _cursorA = _cursorB = _cursorY1 = _cursorY2 = double.NaN;
        _seedYCursors = false;
        _cursorHandles.Clear();
        CursorSummary = string.Empty;
        Invalidate();
    }

    /// <summary>Places cursor A / B at the given age in seconds.</summary>
    public void SetCursors(double aSecondsAgo, double? bSecondsAgo)
    {
        if (!double.IsFinite(aSecondsAgo)) return;
        _cursorA = _offset + Math.Clamp(aSecondsAgo, 0, WindowSeconds);
        _cursorB = bSecondsAgo is { } age && double.IsFinite(age)
            ? _offset + Math.Clamp(age, 0, WindowSeconds) : double.NaN;
        Invalidate();
    }
}
