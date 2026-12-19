using System.Globalization;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

public sealed partial class ScopeControl
{
    private enum CursorHandle { None, X1, X2, Y1, Y2 }

    private readonly record struct CursorLane(double Low, double High, Rect Bounds);

    private readonly Dictionary<CursorHandle, StreamGeometry> _cursorHandles = [];
    private readonly Dictionary<ScopeChannel, CursorLane> _cursorLanes = [];
    private CursorHandle _dragCursor;
    private bool _cursorDragging, _seedYCursors;

    /// <summary>Restores both cursor pairs inside the current viewport.</summary>
    public void ResetCursors()
    {
        EndPan();
        EndCursorDrag();
        _cursorHandles.Clear();
        _cursorA = _offset + WindowSeconds * 0.7;
        _cursorB = _offset + WindowSeconds * 0.3;
        _cursorY1 = _cursorY2 = double.NaN;
        _seedYCursors = true;
        Invalidate();
    }

    private ScopeChannel? ActiveCursorChannel()
    {
        var channels = Channels;
        if (channels is null) return null;
        if (_cursorChannel is { Visible: true } selected && channels.Contains(selected)) return selected;
        return channels.FirstOrDefault(channel => channel.Visible);
    }

    private void DrawCursors(DrawingContext dc, Brush accent, double plotX, double plotY, double plotW, double plotH,
        DateTimeOffset newest, int first, int end)
    {
        _cursorHandles.Clear();
        if (!ShowCursors)
        {
            CursorSummary = string.Empty;
            return;
        }

        var pen = CachedPen(accent, 1, dash: DashStyles.Dash);
        var window = Math.Max(0.001, WindowSeconds);
        DrawXCursor(dc, pen, accent, _cursorA, window, plotX, plotY, plotW, plotH, CursorHandle.X1, "X1");
        DrawXCursor(dc, pen, accent, _cursorB, window, plotX, plotY, plotW, plotH, CursorHandle.X2, "X2");

        var channel = ActiveCursorChannel();
        if (channel is not null && _cursorLanes.TryGetValue(channel, out var lane))
        {
            var span = lane.High - lane.Low;
            if (span > 0 && double.IsFinite(span) && (_seedYCursors || double.IsFinite(_cursorY1) || double.IsFinite(_cursorY2)))
            {
                if (_seedYCursors) _cursorY1 = lane.Low + span * 2 / 3;
                if (_seedYCursors) _cursorY2 = lane.Low + span / 3;
                _seedYCursors = false;
                DrawYCursor(dc, pen, accent, lane, _cursorY1, CursorHandle.Y1, "Y1");
                DrawYCursor(dc, pen, accent, lane, _cursorY2, CursorHandle.Y2, "Y2");
            }
        }

        CursorSummary = BuildCursorSummary(newest, first, end, channel);
    }

    private void DrawXCursor(DrawingContext dc, Pen pen, Brush accent, double age, double window,
        double plotX, double plotY, double plotW, double plotH, CursorHandle handle, string tag)
    {
        if (!double.IsFinite(age)) return;
        var secondsAgo = age - _offset;
        if (secondsAgo < 0 || secondsAgo > window) return;
        var x = plotX + (1 - Math.Clamp(secondsAgo / window, 0, 1)) * plotW;
        dc.DrawLine(pen, new Point(x, plotY), new Point(x, plotY + plotH));

        var triangle = Triangle(new Point(x - 7, plotY), new Point(x + 7, plotY), new Point(x, plotY + 9));
        _cursorHandles[handle] = triangle;
        dc.DrawGeometry(accent, null, triangle);
        var label = Text(tag, _mono, 10, Brushes.White);
        dc.DrawText(label, new Point(Math.Clamp(x + 5, plotX + 2, plotX + plotW - label.Width - 2), plotY + 10));
    }

    private void DrawYCursor(DrawingContext dc, Pen pen, Brush accent, CursorLane lane,
        double value, CursorHandle handle, string tag)
    {
        var span = lane.High - lane.Low;
        if (!double.IsFinite(value) || span <= 0) return;
        var fraction = Math.Clamp((value - lane.Low) / span, 0, 1);
        var y = lane.Bounds.Bottom - fraction * lane.Bounds.Height;
        dc.DrawLine(pen, new Point(lane.Bounds.Left, y), new Point(lane.Bounds.Right, y));

        var triangle = Triangle(new Point(lane.Bounds.Left, y - 7),
            new Point(lane.Bounds.Left, y + 7), new Point(lane.Bounds.Left + 9, y));
        _cursorHandles[handle] = triangle;
        dc.DrawGeometry(accent, null, triangle);
        var label = Text(tag, _mono, 10, Brushes.White);
        dc.DrawText(label, new Point(lane.Bounds.Left + 11, Math.Clamp(y - label.Height / 2,
            lane.Bounds.Top + 1, lane.Bounds.Bottom - label.Height - 1)));
    }

    private static StreamGeometry Triangle(Point first, Point second, Point tip)
    {
        var geometry = new StreamGeometry();
        using (var context = geometry.Open())
        {
            context.BeginFigure(first, true, true);
            context.LineTo(second, true, false);
            context.LineTo(tip, true, false);
        }
        geometry.Freeze();
        return geometry;
    }

    private string BuildCursorSummary(DateTimeOffset newest, int first, int end, ScopeChannel? yChannel)
    {
        var channels = Channels;
        if (channels is null || _sampleCount == 0) return string.Empty;

        var hasX1 = double.IsFinite(_cursorA);
        var hasX2 = double.IsFinite(_cursorB);
        var indexA = hasX1 && _cursorA <= History
            ? IndexAt(newest - TimeSpan.FromSeconds(_cursorA), first, end) : -1;
        var indexB = hasX2 && _cursorB <= History
            ? IndexAt(newest - TimeSpan.FromSeconds(_cursorB), first, end) : -1;
        var builder = new System.Text.StringBuilder();

        if (hasX1 && indexA < 0 || hasX2 && indexB < 0)
            builder.Append("游标位置没有采样数据");
        else if (indexB >= 0)
            builder.Append("Δt ").Append(Math.Abs(_cursorA - _cursorB).ToString("0.000", CultureInfo.InvariantCulture)).Append(" s");

        if (indexA >= 0)
        {
            foreach (var channel in channels)
            {
                if (!channel.Visible) continue;
                var valueA = channel.Selector(_history![indexA]);
                if (indexB >= 0)
                {
                    var valueB = channel.Selector(_history[indexB]);
                    builder.Append("   ").Append(channel.Label).Append(" Δ ")
                        .Append((valueA - valueB).ToString("+0.000;-0.000", CultureInfo.InvariantCulture))
                        .Append(' ').Append(channel.Unit);
                }
                else
                {
                    builder.Append("   ").Append(channel.Label).Append(' ')
                        .Append(valueA.ToString("0.000", CultureInfo.InvariantCulture)).Append(' ').Append(channel.Unit);
                }
            }
        }

        if (yChannel is not null && double.IsFinite(_cursorY1))
        {
            builder.Append(builder.Length == 0 ? string.Empty : "   ")
                .Append("Y ").Append(yChannel.Label).Append(" Y1 ")
                .Append(_cursorY1.ToString("0.000", CultureInfo.InvariantCulture)).Append(' ').Append(yChannel.Unit);
            if (double.IsFinite(_cursorY2))
            {
                builder.Append("  Y2 ").Append(_cursorY2.ToString("0.000", CultureInfo.InvariantCulture)).Append(' ').Append(yChannel.Unit)
                    .Append("  ΔY ").Append((_cursorY1 - _cursorY2).ToString("+0.000;-0.000", CultureInfo.InvariantCulture))
                    .Append(' ').Append(yChannel.Unit);
            }
        }

        return builder.ToString();
    }

    private CursorHandle HitCursorHandle(Point position)
    {
        if (!ShowCursors || !double.IsFinite(position.X) || !double.IsFinite(position.Y)) return CursorHandle.None;
        foreach (var (handle, geometry) in _cursorHandles)
        {
            if (geometry.FillContains(position)) return handle;
        }
        return CursorHandle.None;
    }

    private bool BeginCursorDrag(MouseButtonEventArgs e)
    {
        var handle = HitCursorHandle(e.GetPosition(this));
        if (handle == CursorHandle.None) return false;
        _dragCursor = handle;
        _cursorDragging = CaptureMouse();
        if (_cursorDragging)
            Cursor = handle is CursorHandle.X1 or CursorHandle.X2 ? Cursors.SizeWE : Cursors.SizeNS;
        else
            _dragCursor = CursorHandle.None;
        e.Handled = true;
        return true;
    }

    private bool UpdateCursorDrag(MouseEventArgs e)
    {
        if (!_cursorDragging) return false;
        MoveCursor(e.GetPosition(this));
        e.Handled = true;
        return true;
    }

    private void MoveCursor(Point position)
    {
        if (!double.IsFinite(position.X) || !double.IsFinite(position.Y)) return;
        switch (_dragCursor)
        {
            case CursorHandle.X1:
                _cursorA = _offset + (1 - FractionAt(position.X)) * WindowSeconds;
                break;
            case CursorHandle.X2:
                _cursorB = _offset + (1 - FractionAt(position.X)) * WindowSeconds;
                break;
            case CursorHandle.Y1:
                if (TryValueAt(position, out var y1)) _cursorY1 = y1;
                break;
            case CursorHandle.Y2:
                if (TryValueAt(position, out var y2)) _cursorY2 = y2;
                break;
        }
        Invalidate();
    }

    private bool TryValueAt(Point position, out double value)
    {
        var channel = ActiveCursorChannel();
        if (channel is not null && _cursorLanes.TryGetValue(channel, out var lane) && lane.Bounds.Height > 0)
        {
            var fraction = 1 - Math.Clamp((position.Y - lane.Bounds.Top) / lane.Bounds.Height, 0, 1);
            value = lane.Low + fraction * (lane.High - lane.Low);
            return true;
        }
        value = double.NaN;
        return false;
    }

    private void EndCursorDrag()
    {
        if (!_cursorDragging) return;
        _cursorDragging = false;
        _dragCursor = CursorHandle.None;
        if (IsMouseCaptured) ReleaseMouseCapture();
        ClearValue(CursorProperty);
    }

    private void CancelCursorDrag()
    {
        _cursorDragging = false;
        _dragCursor = CursorHandle.None;
    }
}
