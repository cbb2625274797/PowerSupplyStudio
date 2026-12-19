using System.Globalization;
using System.Windows;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// Live WPF rendering statistics for the status bar: the measured composition callback
/// cadence and the smoothed cost of one synchronous drawing pass. This is not a
/// DWM-present counter; it is more useful than displaying the ticker's target interval.
/// </summary>
public sealed class HudStatsControl : FrameworkElement, IHudAnimated
{
    private const double RefreshSeconds = 0.25;

    private readonly VisualCollection _visuals;
    private readonly DrawingVisual _visual = new();
    private readonly Typeface _mono = new("Cascadia Mono, Consolas");
    private readonly SolidColorBrush _muted = new(Color.FromArgb(150, 163, 163, 178));
    private readonly SolidColorBrush _warn = new(Color.FromArgb(210, 255, 200, 87));

    private double _sinceRefresh = RefreshSeconds;
    private double _sinceRendering;
    private TimeSpan _lastRendering;
    private TimeSpan _renderWindowStart;
    private int _renderedFrames;
    private double _renderHz;
    private string _text = string.Empty;
    private bool _throttled;

    public HudStatsControl()
    {
        _visuals = new VisualCollection(this) { _visual };
        IsHitTestVisible = false;
        _muted.Freeze();
        _warn.Freeze();
        Loaded += OnLoaded;
        Unloaded += OnUnloaded;
    }

    private void OnLoaded(object sender, RoutedEventArgs e)
    {
        HudTicker.Subscribe(this);
        CompositionTarget.Rendering += OnRendering;
        _sinceRendering = 0;
        _lastRendering = TimeSpan.Zero;
        _renderWindowStart = TimeSpan.Zero;
        _renderedFrames = 0;
        _renderHz = 0;
    }

    private void OnUnloaded(object sender, RoutedEventArgs e)
    {
        CompositionTarget.Rendering -= OnRendering;
        HudTicker.Unsubscribe(this);
    }

    private void OnRendering(object? sender, EventArgs e)
    {
        if (e is not RenderingEventArgs args || args.RenderingTime <= _lastRendering) return;
        _sinceRendering = 0;
        if (_lastRendering == TimeSpan.Zero)
        {
            _lastRendering = args.RenderingTime;
            _renderWindowStart = args.RenderingTime;
            return;
        }

        _lastRendering = args.RenderingTime;
        _renderedFrames++;
        var elapsed = args.RenderingTime - _renderWindowStart;
        if (elapsed.TotalSeconds < 1) return;
        _renderHz = _renderedFrames / elapsed.TotalSeconds;
        _renderedFrames = 0;
        _renderWindowStart = args.RenderingTime;
    }

    protected override int VisualChildrenCount => _visuals.Count;

    protected override Visual GetVisualChild(int index) => _visuals[index];

    public void HudTick(double seconds, double frameMs)
    {
        _sinceRefresh += seconds;
        _sinceRendering += seconds;
        if (_sinceRefresh < RefreshSeconds)
        {
            return;
        }

        _sinceRefresh = 0;
        var renderHz = _sinceRendering <= 0.5 ? _renderHz : 0;
        var next = $"WPF {renderHz:0} Hz · {frameMs:0.0} ms";
        var throttled = HudTicker.IsThrottled;
        if (next != _text || throttled != _throttled)
        {
            _text = next;
            _throttled = throttled;
            InvalidateVisual();
        }
    }

    protected override Size MeasureOverride(Size availableSize)
    {
        var w = double.IsInfinity(availableSize.Width) ? 140 : availableSize.Width;
        return new Size(w, 16);
    }

    protected override void OnRender(DrawingContext dc)
    {
        if (_text.Length == 0)
        {
            return;
        }

        var ft = new FormattedText(_text, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
            _mono, 11, _throttled ? _warn : _muted, 1.0);
        dc.DrawText(ft, new Point(Math.Max(0, ActualWidth - ft.Width), 0));
    }
}
