using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

public sealed partial class ScopeControl
{
    public static IReadOnlyList<double> TimeBases { get; } = Array.AsReadOnly<double>(
        [0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600]);

    public static string DurationText(double seconds) => seconds switch
    {
        < 1 => $"{seconds * 1000:0} ms",
        < 60 => $"{seconds:0.##} s",
        < 3600 => $"{seconds / 60:0.##} min",
        _ => "1 h"
    };

    // WindowSeconds is the current rendered width. The destination is kept separately
    // so rapid wheel notches never get lost while the previous zoom is still moving.
    private double _fromWindow, _targetWindow, _anchorAge, _anchorFraction;
    private double _offset, _zoomLeft, _layoutLeft, _layoutFrom, _overlay;
    private const double ZoomDuration = 0.26, LayoutDuration = 0.24;
    private double _dragStartX, _dragStartY, _dragOffset;
    private int _wheelDelta;
    private bool _dragging, _panPending;
    private long _renderedTicks;
    private ScopeChannel? _highlight;

    public bool Interactive { get; set; }
    public double TargetWindow => _zoomLeft > 0 ? _targetWindow : WindowSeconds;
    public double OffsetSeconds => _offset;
    public event EventHandler? ViewChanged;

    public ScopeChannel? Highlight
    {
        get => _highlight;
        set { if (_highlight != value) { _highlight = value; Invalidate(); } }
    }

    private double History => Math.Max(0, (_presented - _oldest).TotalSeconds);
    private double LimitOffset(double age, double width) => Math.Clamp(age, 0, Math.Max(0, History - width));
    private double FractionAt(double x) => Math.Clamp((x - LeftGutter) / Math.Max(1, ActualWidth - LeftGutter - RightGutter), 0, 1);
    private static double Ease(double remaining) => 1 - remaining * remaining * remaining;

    public void ZoomTo(double seconds, double fraction = 0.5)
    {
        if (!double.IsFinite(seconds) || !double.IsFinite(fraction)) return;
        seconds = Math.Clamp(seconds, TimeBases[0], TimeBases[^1]);
        if (seconds == TargetWindow) return;
        _fromWindow = WindowSeconds;
        _targetWindow = seconds;
        _anchorFraction = Paused ? 1 - Math.Clamp(fraction, 0, 1) : 0;
        _anchorAge = _offset + _fromWindow * _anchorFraction;
        _zoomLeft = ZoomDuration;
        if (!SystemParameters.ClientAreaAnimation) AdvanceView(ZoomDuration);
        ViewChanged?.Invoke(this, EventArgs.Empty);
        Invalidate();
    }

    private static void OnLayoutChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var scope = (ScopeControl)d;
        scope._layoutFrom = scope._overlay;
        scope._layoutLeft = LayoutDuration;
        if (!scope.IsVisible || !SystemParameters.ClientAreaAnimation) scope.AdvanceView(LayoutDuration);
        scope.ViewChanged?.Invoke(scope, EventArgs.Empty);
    }

    private static void OnPauseChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var scope = (ScopeControl)d;
        scope.EndPan();
        scope.EndCursorDrag();
        scope._anchorFraction = scope._anchorAge = scope._offset = 0;
        // Freeze the entire available history once, not just the last visible slice.
        if (scope.Paused) scope.PullSamples();
        else { scope._presented = scope._newest; scope._forcePull = true; }
        scope.ViewChanged?.Invoke(scope, EventArgs.Empty);
    }

    private void AdvanceView(double elapsed)
    {
        if (_zoomLeft > 0)
        {
            _zoomLeft = Math.Max(0, _zoomLeft - elapsed);
            double k = Ease(_zoomLeft / ZoomDuration);
            // Logarithmic scaling makes even a 1 h -> 500 ms jump feel continuous.
            double width = _zoomLeft == 0 ? _targetWindow : _fromWindow * Math.Pow(_targetWindow / _fromWindow, k);
            _offset = Paused ? LimitOffset(_anchorAge - width * _anchorFraction, width) : 0;
            SetCurrentValue(WindowSecondsProperty, width);
        }
        if (_layoutLeft > 0)
        {
            _layoutLeft = Math.Max(0, _layoutLeft - elapsed);
            double target = Stacked ? 0 : 1;
            _overlay = _layoutFrom + (target - _layoutFrom) * Ease(_layoutLeft / LayoutDuration);
        }
        Invalidate();
    }

    protected override void OnMouseWheel(MouseWheelEventArgs e)
    {
        base.OnMouseWheel(e);
        if (!Interactive || _dragging || _panPending || _cursorDragging || e.Delta == 0) return;
        e.Handled = true;
        _wheelDelta += e.Delta;
        int steps = _wheelDelta / Mouse.MouseWheelDeltaForOneLine;
        _wheelDelta %= Mouse.MouseWheelDeltaForOneLine;
        if (steps == 0) return;
        int index = 0;
        while (index < TimeBases.Count - 1 && TimeBases[index] < TargetWindow) index++;
        if (steps < 0 && TimeBases[index] > TargetWindow) index--;
        ZoomTo(TimeBases[Math.Clamp(index - steps, 0, TimeBases.Count - 1)], FractionAt(e.GetPosition(this).X));
    }

    private void BeginPan(MouseButtonEventArgs e)
    {
        if (!Interactive || _sampleCount < 2 || _cursorLanes.Count == 0) return;
        var position = e.GetPosition(this);
        var plot = new Rect(LeftGutter, TopGutter, Math.Max(0, ActualWidth - LeftGutter - RightGutter),
            Math.Max(0, ActualHeight - TopGutter - BottomGutter));
        if (!plot.Contains(position)) return;
        if (_zoomLeft > 0) AdvanceView(ZoomDuration);
        _dragOffset = _offset;
        _dragStartX = position.X;
        _dragStartY = position.Y;
        _dragging = false;
        _panPending = CaptureMouse();
        if (_panPending) e.Handled = true;
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        if (e.LeftButton != MouseButtonState.Pressed)
        {
            EndCursorDrag();
            EndPan();
            return;
        }
        if (UpdateCursorDrag(e)) return;
        if (UpdatePan(e.GetPosition(this))) e.Handled = true;
    }

    private bool UpdatePan(Point position)
    {
        if (!_panPending || !double.IsFinite(position.X) || !double.IsFinite(position.Y)) return false;
        var dx = position.X - _dragStartX;
        var dy = position.Y - _dragStartY;
        if (!_dragging)
        {
            if (Math.Abs(dx) < SystemParameters.MinimumHorizontalDragDistance || Math.Abs(dx) < Math.Abs(dy)) return false;
            if (!Paused)
            {
                SetCurrentValue(PausedProperty, true);
                _dragOffset = _offset;
                _panPending = CaptureMouse();
                if (!_panPending) return false;
            }
            _dragging = true;
            Cursor = Cursors.SizeWE;
        }
        _offset = LimitOffset(_dragOffset + dx * WindowSeconds / Math.Max(1, ActualWidth - LeftGutter - RightGutter), WindowSeconds);
        Invalidate();
        return true;
    }

    protected override void OnMouseLeftButtonUp(MouseButtonEventArgs e)
    {
        base.OnMouseLeftButtonUp(e);
        if (_cursorDragging || _panPending) e.Handled = true;
        EndCursorDrag();
        EndPan();
    }

    protected override void OnLostMouseCapture(MouseEventArgs e)
    {
        base.OnLostMouseCapture(e);
        CancelCursorDrag();
        _panPending = false;
        _dragging = false;
        ClearValue(CursorProperty);
    }

    private void EndPan()
    {
        var wasPanning = _panPending || _dragging;
        _panPending = false;
        _dragging = false;
        if (wasPanning && IsMouseCaptured) ReleaseMouseCapture();
        if (wasPanning) ClearValue(CursorProperty);
    }

    private void DrawZoomMarker(DrawingContext dc, Rect plot)
    {
        if (_zoomLeft <= 0) return;
        double t = _zoomLeft / ZoomDuration;
        double x = plot.Right - _anchorFraction * plot.Width;
        dc.PushOpacity(Math.Min(1, t * 3));
        dc.DrawLine(CachedPen(Accent, 1.5), new Point(x, plot.Top), new Point(x, plot.Bottom));
        var label = Text(DurationText(_targetWindow) + " / 屏", _mono, 13, Brushes.White);
        double left = Math.Clamp(x - label.Width / 2 - 12, plot.Left + 6, Math.Max(plot.Left + 6, plot.Right - label.Width - 30));
        double top = plot.Top + 12 + 7 * t;
        dc.DrawRoundedRectangle(SolidBrushFor(Color.FromArgb(238, 34, 29, 59)), CachedPen(Accent, 1),
            new Rect(left, top, label.Width + 24, label.Height + 14), 9, 9);
        dc.DrawText(label, new Point(left + 12, top + 7));
        dc.Pop();
    }
}
