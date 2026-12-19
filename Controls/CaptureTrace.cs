using System.Globalization;
using System.Text;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

namespace PowerSupplyStudio.Controls;

/// <summary>Static, sample-timestamped preview of a completed telemetry capture.</summary>
public sealed class CaptureTrace : FrameworkElement
{
    private const int MaximumColumns = 2048;
    private const int MaximumCadenceSamples = 2048;
    private const double AxisHeight = 16;
    private const double LeftInset = 8;
    private const double RightInset = 8;

    private readonly VisualCollection _visuals;
    private readonly DrawingVisual _plotVisual = new();
    private readonly DrawingVisual _overlayVisual = new();
    private readonly TraceRange[] _ranges = new TraceRange[3];
    private TelemetrySample[] _samples = [];
    private int _sampleCount;
    private DateTimeOffset _triggeredAt;
    private double _windowStartSeconds = -0.5;
    private double _windowEndSeconds = 0.5;
    private double _gapThresholdSeconds = 0.75;
    private bool _timestampsMonotonic = true;
    private Point _hoverPoint;
    private bool _hoverActive;

    private static readonly SolidColorBrush VoltageBrush = Freeze(Color.FromRgb(186, 151, 255));
    private static readonly SolidColorBrush CurrentBrush = Freeze(Color.FromRgb(78, 224, 170));
    private static readonly SolidColorBrush PowerBrush = Freeze(Color.FromRgb(255, 190, 93));
    private static readonly SolidColorBrush[] TraceBrushes = [VoltageBrush, CurrentBrush, PowerBrush];
    private static readonly SolidColorBrush[] GlowBrushes =
    [
        Freeze(Color.FromArgb(48, 186, 151, 255)),
        Freeze(Color.FromArgb(48, 78, 224, 170)),
        Freeze(Color.FromArgb(48, 255, 190, 93))
    ];
    private static readonly SolidColorBrush GridBrush = Freeze(Color.FromArgb(29, 205, 214, 234));
    private static readonly SolidColorBrush DividerBrush = Freeze(Color.FromArgb(31, 205, 214, 234));
    private static readonly SolidColorBrush MutedBrush = Freeze(Color.FromRgb(150, 159, 178));
    private static readonly SolidColorBrush TriggerBrush = Freeze(Color.FromRgb(255, 220, 145));
    private static readonly SolidColorBrush TriggerGlowBrush = Freeze(Color.FromArgb(60, 255, 220, 145));
    private static readonly SolidColorBrush CrosshairBrush = Freeze(Color.FromArgb(200, 230, 236, 248));
    private static readonly SolidColorBrush TooltipBrush = Freeze(Color.FromArgb(226, 12, 16, 24));
    private static readonly Pen GridPen = MakePen(GridBrush, 1);
    private static readonly Pen DividerPen = MakePen(DividerBrush, 1);
    private static readonly Pen TriggerPen = MakePen(TriggerBrush, 1.25);
    private static readonly Pen TriggerGlowPen = MakePen(TriggerGlowBrush, 4);
    private static readonly Pen CrosshairPen = MakePen(CrosshairBrush, 1);
    private static readonly Pen[] TracePens =
    [
        MakePen(VoltageBrush, 1.35),
        MakePen(CurrentBrush, 1.35),
        MakePen(PowerBrush, 1.35)
    ];
    private static readonly Pen[] TraceGlowPens =
    [
        MakePen(GlowBrushes[0], 3.4),
        MakePen(GlowBrushes[1], 3.4),
        MakePen(GlowBrushes[2], 3.4)
    ];

    public CaptureTrace()
    {
        _visuals = new VisualCollection(this) { _plotVisual, _overlayVisual };
        ClipToBounds = true;
        Focusable = false;
        IsHitTestVisible = true;
    }

    public static readonly DependencyProperty CaptureProperty = DependencyProperty.Register(
        nameof(Capture), typeof(TelemetryCapture), typeof(CaptureTrace),
        new FrameworkPropertyMetadata(null, OnCaptureChanged));

    public TelemetryCapture? Capture
    {
        get => (TelemetryCapture?)GetValue(CaptureProperty);
        set => SetValue(CaptureProperty, value);
    }

    protected override int VisualChildrenCount => _visuals.Count;

    protected override Visual GetVisualChild(int index) => _visuals[index];

    protected override Size MeasureOverride(Size availableSize)
    {
        var width = double.IsInfinity(availableSize.Width) ? 800 : availableSize.Width;
        var height = double.IsInfinity(availableSize.Height) ? 240 : availableSize.Height;
        return new Size(width, height);
    }

    protected override void OnRenderSizeChanged(SizeChangedInfo sizeInfo)
    {
        base.OnRenderSizeChanged(sizeInfo);
        RenderPlot();
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
        base.OnMouseMove(e);
        _hoverPoint = e.GetPosition(this);
        _hoverActive = double.IsFinite(_hoverPoint.X) && double.IsFinite(_hoverPoint.Y);
        RenderOverlay();
    }

    protected override void OnMouseLeave(MouseEventArgs e)
    {
        base.OnMouseLeave(e);
        _hoverActive = false;
        RenderOverlay();
    }

    private static void OnCaptureChanged(DependencyObject dependencyObject, DependencyPropertyChangedEventArgs e)
    {
        var control = (CaptureTrace)dependencyObject;
        control.PrepareCapture(e.NewValue as TelemetryCapture);
        control.RenderPlot();
    }

    private void PrepareCapture(TelemetryCapture? capture)
    {
        _samples = capture?.Samples ?? [];
        _sampleCount = _samples.Length;
        _triggeredAt = capture?.TriggeredAt ?? default;
        Array.Clear(_ranges);
        _timestampsMonotonic = true;
        _gapThresholdSeconds = 0.75;
        _hoverActive = false;

        if (_sampleCount == 0)
        {
            _windowStartSeconds = -0.5;
            _windowEndSeconds = 0.5;
            return;
        }

        var hasRequestedWindow = false;
        var configuration = capture?.Configuration;
        if (configuration is not null
            && double.IsFinite(configuration.PreTriggerSeconds)
            && double.IsFinite(configuration.PostTriggerSeconds)
            && configuration.PreTriggerSeconds is >= 0 and <= 300
            && configuration.PostTriggerSeconds is >= 0 and <= 120
            && configuration.PreTriggerSeconds + configuration.PostTriggerSeconds > 0.000001)
        {
            _windowStartSeconds = -configuration.PreTriggerSeconds;
            _windowEndSeconds = configuration.PostTriggerSeconds;
            hasRequestedWindow = true;
        }

        if (!hasRequestedWindow)
        {
            var minSeconds = double.PositiveInfinity;
            var maxSeconds = double.NegativeInfinity;
            for (var i = 0; i < _sampleCount; i++)
            {
                var seconds = SecondsFromTrigger(_samples[i].Timestamp);
                if (!double.IsFinite(seconds)) continue;
                minSeconds = Math.Min(minSeconds, seconds);
                maxSeconds = Math.Max(maxSeconds, seconds);
            }

            if (double.IsFinite(minSeconds) && double.IsFinite(maxSeconds))
            {
                _windowStartSeconds = Math.Min(0, minSeconds);
                _windowEndSeconds = Math.Max(0, maxSeconds);
                if (_windowEndSeconds - _windowStartSeconds < 0.000001)
                {
                    _windowStartSeconds -= 0.5;
                    _windowEndSeconds += 0.5;
                }
                else
                {
                    var padding = Math.Max(0.02, (_windowEndSeconds - _windowStartSeconds) * 0.015);
                    _windowStartSeconds -= padding;
                    _windowEndSeconds += padding;
                }
            }
            else
            {
                _windowStartSeconds = -0.5;
                _windowEndSeconds = 0.5;
            }
        }

        if (!double.IsFinite(_windowStartSeconds) || !double.IsFinite(_windowEndSeconds)
            || _windowEndSeconds - _windowStartSeconds < 0.000001)
        {
            _windowStartSeconds = -0.5;
            _windowEndSeconds = 0.5;
        }

        DateTimeOffset previousTimestamp = _samples[0].Timestamp;
        for (var i = 0; i < _sampleCount; i++)
        {
            var sample = _samples[i];
            if (i > 0 && sample.Timestamp < previousTimestamp) _timestampsMonotonic = false;
            previousTimestamp = sample.Timestamp;

            var seconds = SecondsFromTrigger(sample.Timestamp);
            if (!double.IsFinite(seconds) || seconds < _windowStartSeconds || seconds > _windowEndSeconds) continue;
            AddRange(0, sample.Voltage);
            AddRange(1, sample.Current);
            AddRange(2, sample.Power);
        }

        ComputeGapThreshold();
    }

    private void ComputeGapThreshold()
    {
        if (_sampleCount < 2) return;

        var stride = Math.Max(1, (_sampleCount + MaximumCadenceSamples - 1) / MaximumCadenceSamples);
        var intervals = new double[MaximumCadenceSamples];
        var count = 0;
        for (var i = stride; i < _sampleCount && count < intervals.Length; i += stride)
        {
            var seconds = (_samples[i].Timestamp - _samples[i - stride].Timestamp).TotalSeconds / stride;
            if (double.IsFinite(seconds) && seconds > 0) intervals[count++] = seconds;
        }

        if (count == 0) return;
        Array.Sort(intervals, 0, count);
        var cadence = intervals[count / 2];
        if (double.IsFinite(cadence) && cadence > 0)
            _gapThresholdSeconds = Math.Max(0.12, cadence * 6);
    }

    private void AddRange(int channel, double value)
    {
        if (!double.IsFinite(value)) return;
        ref var range = ref _ranges[channel];
        if (!range.HasValue)
        {
            range.HasValue = true;
            range.Minimum = range.Maximum = value;
            return;
        }
        range.Minimum = Math.Min(range.Minimum, value);
        range.Maximum = Math.Max(range.Maximum, value);
    }

    private void RenderPlot()
    {
        using (var dc = _plotVisual.RenderOpen())
        {
            if (ActualWidth > 0 && ActualHeight > 0)
                dc.DrawRectangle(Brushes.Transparent, null, new Rect(0, 0, ActualWidth, ActualHeight));

            if (_sampleCount > 0 && ActualWidth >= 120 && ActualHeight >= 120
                && TryCreateLayout(ActualWidth, ActualHeight, out var layout))
            {
                DrawGrid(dc, layout);
                var columns = (int)Math.Clamp(Math.Ceiling(layout.PlotWidth), 2, MaximumColumns);
                for (var channel = 0; channel < 3; channel++)
                    DrawChannel(dc, channel, layout, columns);
                DrawTrigger(dc, layout);
                DrawHeadersAndAxis(dc, layout);
            }
        }
        RenderOverlay();
    }

    private void DrawGrid(DrawingContext dc, PlotLayout layout)
    {
        var tickCount = TickCount(layout.PlotWidth);
        for (var lane = 0; lane < 3; lane++)
        {
            var graphTop = layout.GraphTop(lane);
            var graphBottom = layout.GraphBottom(lane);
            dc.DrawLine(GridPen, new Point(layout.Left, graphTop + (graphBottom - graphTop) * 0.5),
                new Point(layout.Right, graphTop + (graphBottom - graphTop) * 0.5));

            for (var tick = 0; tick < tickCount; tick++)
            {
                var fraction = tick / (double)(tickCount - 1);
                var x = layout.Left + layout.PlotWidth * fraction;
                dc.DrawLine(GridPen, new Point(x, graphTop), new Point(x, graphBottom));
            }
        }

        for (var lane = 1; lane < 3; lane++)
        {
            var y = layout.Top + layout.LaneHeight * lane;
            dc.DrawLine(DividerPen, new Point(layout.Left, y), new Point(layout.Right, y));
        }
    }

    private void DrawChannel(DrawingContext dc, int channel, PlotLayout layout, int columns)
    {
        var range = _ranges[channel];
        if (!range.HasValue) return;

        var buckets = new TraceBucket[columns];
        var previousIndex = -1;
        var previousColumn = -1;
        var previousSeconds = 0.0;
        var previousValid = false;

        for (var index = 0; index < _sampleCount; index++)
        {
            var sample = _samples[index];
            var seconds = SecondsFromTrigger(sample.Timestamp);
            if (!double.IsFinite(seconds) || seconds < _windowStartSeconds || seconds > _windowEndSeconds)
            {
                previousValid = false;
                if (_timestampsMonotonic && seconds > _windowEndSeconds) break;
                continue;
            }

            var value = ChannelValue(sample, channel);
            var fraction = (seconds - _windowStartSeconds) / (_windowEndSeconds - _windowStartSeconds);
            var column = Math.Clamp((int)(fraction * columns), 0, columns - 1);
            if (!double.IsFinite(value))
            {
                if (previousValid && previousColumn == column && buckets[column].HasValue)
                    buckets[column].HasBreak = true;
                previousValid = false;
                continue;
            }

            var broken = previousValid && (seconds < previousSeconds || seconds - previousSeconds > _gapThresholdSeconds);
            if (broken)
            {
                if (previousColumn == column && buckets[column].HasValue) buckets[column].HasBreak = true;
                previousValid = false;
            }

            ref var bucket = ref buckets[column];
            if (!previousValid && bucket.HasValue) bucket.HasBreak = true;
            if (previousValid && _timestampsMonotonic && column > previousColumn)
            {
                bucket.HasJoin = true;
                bucket.JoinFrom = previousIndex;
                bucket.JoinTo = index;
            }

            if (!bucket.HasValue)
            {
                bucket.HasValue = true;
                bucket.FirstIndex = index;
                bucket.MinimumIndex = index;
                bucket.MaximumIndex = index;
                bucket.Minimum = bucket.Maximum = value;
            }
            else
            {
                if (value < bucket.Minimum)
                {
                    bucket.Minimum = value;
                    bucket.MinimumIndex = index;
                }
                if (value > bucket.Maximum)
                {
                    bucket.Maximum = value;
                    bucket.MaximumIndex = index;
                }
            }
            bucket.LastIndex = index;
            bucket.PointCount++;
            if (!_timestampsMonotonic) bucket.HasBreak = true;

            previousIndex = index;
            previousColumn = column;
            previousSeconds = seconds;
            previousValid = true;
        }

        var graphTop = layout.GraphTop(channel);
        var graphBottom = layout.GraphBottom(channel);
        var pen = TracePens[channel];
        var glowPen = TraceGlowPens[channel];
        var brush = TraceBrushes[channel];
        for (var column = 0; column < columns; column++)
        {
            ref var bucket = ref buckets[column];
            if (!bucket.HasValue) continue;

            if (bucket.HasJoin)
            {
                var from = _samples[bucket.JoinFrom];
                var to = _samples[bucket.JoinTo];
                var fromPoint = new Point(XFromSample(from, layout), YFromValue(ChannelValue(from, channel), range, graphTop, graphBottom));
                var toPoint = new Point(XFromSample(to, layout), YFromValue(ChannelValue(to, channel), range, graphTop, graphBottom));
                DrawTraceLine(dc, glowPen, pen, fromPoint, toPoint);
            }

            var minY = YFromValue(bucket.Minimum, range, graphTop, graphBottom);
            var maxY = YFromValue(bucket.Maximum, range, graphTop, graphBottom);
            var first = _samples[bucket.FirstIndex];
            var last = _samples[bucket.LastIndex];
            var firstX = XFromSample(first, layout);
            var lastX = XFromSample(last, layout);
            var cellLeft = layout.Left + layout.PlotWidth * column / columns;
            var cellRight = layout.Left + layout.PlotWidth * (column + 1) / columns;

            if (bucket.PointCount == 1)
            {
                var point = new Point(firstX, YFromValue(bucket.Minimum, range, graphTop, graphBottom));
                dc.DrawEllipse(brush, null, point, 2.1, 2.1);
            }
            else if (bucket.HasBreak)
            {
                dc.DrawEllipse(brush, null,
                    new Point(XFromSample(_samples[bucket.MinimumIndex], layout), minY), 1.35, 1.35);
                if (bucket.MaximumIndex != bucket.MinimumIndex)
                    dc.DrawEllipse(brush, null,
                        new Point(XFromSample(_samples[bucket.MaximumIndex], layout), maxY), 1.35, 1.35);
            }
            else if (Math.Abs(maxY - minY) < 0.35)
            {
                var y = (minY + maxY) * 0.5;
                var x1 = Math.Min(firstX, lastX);
                var x2 = Math.Max(firstX, lastX);
                if (x2 - x1 < 0.5) { x1 = cellLeft; x2 = cellRight; }
                DrawTraceLine(dc, glowPen, pen, new Point(x1, y), new Point(x2, y));
            }
            else
            {
                var x = (cellLeft + cellRight) * 0.5;
                DrawTraceLine(dc, glowPen, pen, new Point(x, minY), new Point(x, maxY));
            }
        }
    }

    private static void DrawTraceLine(DrawingContext dc, Pen glow, Pen pen, Point start, Point end)
    {
        dc.DrawLine(glow, start, end);
        dc.DrawLine(pen, start, end);
    }

    private void DrawTrigger(DrawingContext dc, PlotLayout layout)
    {
        if (_windowStartSeconds > 0 || _windowEndSeconds < 0) return;
        var x = XFromSeconds(0, layout);
        for (var lane = 0; lane < 3; lane++)
        {
            var top = layout.GraphTop(lane);
            var bottom = layout.GraphBottom(lane);
            dc.DrawLine(TriggerGlowPen, new Point(x, top), new Point(x, bottom));
            dc.DrawLine(TriggerPen, new Point(x, top), new Point(x, bottom));
        }
        dc.DrawLine(TriggerPen, new Point(x, layout.AxisTop - 3), new Point(x, layout.AxisTop + 2));
    }

    private void DrawHeadersAndAxis(DrawingContext dc, PlotLayout layout)
    {
        string[] names = ["VOLTAGE / V", "CURRENT / A", "POWER / W"];
        for (var lane = 0; lane < 3; lane++)
        {
            var title = CreateText(names[lane], 10.2, TraceBrushes[lane]);
            dc.DrawText(title, new Point(layout.Left, layout.RowTop(lane) + 1));

            var range = _ranges[lane];
            var valueSummary = range.HasValue
                ? $"HI {FormatValue(range.Maximum)}   LO {FormatValue(range.Minimum)}"
                : "HI —   LO —";
            var summary = CreateText(valueSummary, 9.6, MutedBrush);
            dc.DrawText(summary, new Point(Math.Max(layout.Left + 100, layout.Right - summary.Width), layout.RowTop(lane) + 1.2));
        }

        var tickCount = TickCount(layout.PlotWidth);
        var zeroX = _windowStartSeconds <= 0 && _windowEndSeconds >= 0 ? XFromSeconds(0, layout) : double.NaN;
        var previousRight = double.NegativeInfinity;
        var axisY = layout.AxisTop + 1;
        for (var tick = 0; tick < tickCount; tick++)
        {
            var fraction = tick / (double)(tickCount - 1);
            var seconds = _windowStartSeconds + (_windowEndSeconds - _windowStartSeconds) * fraction;
            var x = layout.Left + layout.PlotWidth * fraction;
            var label = CreateText(FormatAxisSeconds(seconds), 9.1, MutedBrush);
            var labelX = Math.Clamp(x - label.Width * 0.5, layout.Left, Math.Max(layout.Left, layout.Right - label.Width));
            if (double.IsFinite(zeroX) && Math.Abs(x - zeroX) < 36) continue;
            if (labelX < previousRight + 4) continue;
            dc.DrawText(label, new Point(labelX, axisY));
            previousRight = labelX + label.Width;
        }

        if (double.IsFinite(zeroX))
        {
            var zero = CreateText("0s", 9.5, TriggerBrush);
            var x = Math.Clamp(zeroX - zero.Width * 0.5, layout.Left, Math.Max(layout.Left, layout.Right - zero.Width));
            var y = layout.AxisTop + 0.5;
            dc.DrawRoundedRectangle(TooltipBrush, null,
                new Rect(x - 3, y - 0.4, zero.Width + 6, zero.Height + 1.2), 2, 2);
            dc.DrawText(zero, new Point(x, y));
        }
    }

    private void RenderOverlay()
    {
        using var dc = _overlayVisual.RenderOpen();
        if (!_hoverActive || _sampleCount == 0 || !TryCreateLayout(ActualWidth, ActualHeight, out var layout)
            || _hoverPoint.X < layout.Left || _hoverPoint.X > layout.Right
            || _hoverPoint.Y < layout.GraphTop(0) || _hoverPoint.Y > layout.GraphBottom(2))
            return;

        var cursorX = _hoverPoint.X;
        var selectedIndex = -1;
        if (_timestampsMonotonic)
        {
            var targetSeconds = _windowStartSeconds
                + (_hoverPoint.X - layout.Left) / layout.PlotWidth * (_windowEndSeconds - _windowStartSeconds);
            selectedIndex = FindNearestSample(targetSeconds);
            if (selectedIndex >= 0) cursorX = XFromSample(_samples[selectedIndex], layout);
        }

        dc.DrawLine(CrosshairPen, new Point(cursorX, layout.GraphTop(0)), new Point(cursorX, layout.GraphBottom(2)));
        var readout = new StringBuilder();
        if (selectedIndex >= 0)
        {
            var sample = _samples[selectedIndex];
            readout.Append(FormatHoverSeconds(SecondsFromTrigger(sample.Timestamp)));
            AppendReadout(readout, sample.Voltage, "V");
            AppendReadout(readout, sample.Current, "A");
            AppendReadout(readout, sample.Power, "W");

            for (var channel = 0; channel < 3; channel++)
            {
                var value = ChannelValue(sample, channel);
                if (!double.IsFinite(value)) continue;
                var y = YFromValue(value, _ranges[channel], layout.GraphTop(channel), layout.GraphBottom(channel));
                dc.DrawLine(TracePens[channel], new Point(cursorX - 4, y), new Point(cursorX + 4, y));
                dc.DrawEllipse(TraceBrushes[channel], null, new Point(cursorX, y), 2, 2);
            }
        }

        if (readout.Length == 0) return;
        var text = CreateText(readout.ToString(), 10, CrosshairBrush);
        var boxWidth = text.Width + 10;
        var boxHeight = text.Height + 5;
        var boxX = cursorX + 9;
        if (boxX + boxWidth > ActualWidth - 3) boxX = cursorX - boxWidth - 9;
        boxX = Math.Clamp(boxX, 3, Math.Max(3, ActualWidth - boxWidth - 3));
        var boxY = Math.Clamp(_hoverPoint.Y - boxHeight - 8, 3, Math.Max(3, ActualHeight - boxHeight - 3));
        dc.DrawRoundedRectangle(TooltipBrush, null, new Rect(boxX, boxY, boxWidth, boxHeight), 3, 3);
        dc.DrawText(text, new Point(boxX + 5, boxY + 2));
    }

    private int FindNearestSample(double targetSeconds)
    {
        var low = 0;
        var high = _sampleCount;
        while (low < high)
        {
            var middle = low + ((high - low) >> 1);
            if (SecondsFromTrigger(_samples[middle].Timestamp) < targetSeconds) low = middle + 1;
            else high = middle;
        }

        var before = low - 1;
        var after = low;
        var beforeDistance = before >= 0 ? Math.Abs(SecondsFromTrigger(_samples[before].Timestamp) - targetSeconds) : double.PositiveInfinity;
        var afterDistance = after < _sampleCount ? Math.Abs(SecondsFromTrigger(_samples[after].Timestamp) - targetSeconds) : double.PositiveInfinity;
        var selected = beforeDistance <= afterDistance ? before : after;
        if (selected < 0 || selected >= _sampleCount) return -1;
        var seconds = SecondsFromTrigger(_samples[selected].Timestamp);
        return seconds >= _windowStartSeconds && seconds <= _windowEndSeconds ? selected : -1;
    }

    private static void AppendReadout(StringBuilder builder, double value, string unit)
    {
        if (!double.IsFinite(value)) return;
        builder.Append("  ").Append(FormatValue(value)).Append(' ').Append(unit);
    }

    private double SecondsFromTrigger(DateTimeOffset timestamp) => (timestamp - _triggeredAt).TotalSeconds;

    private double XFromSample(in TelemetrySample sample, PlotLayout layout) =>
        XFromSeconds(SecondsFromTrigger(sample.Timestamp), layout);

    private double XFromSeconds(double seconds, PlotLayout layout)
    {
        var fraction = (seconds - _windowStartSeconds) / (_windowEndSeconds - _windowStartSeconds);
        return layout.Left + Math.Clamp(fraction, 0, 1) * layout.PlotWidth;
    }

    private static double ChannelValue(in TelemetrySample sample, int channel) => channel switch
    {
        0 => sample.Voltage,
        1 => sample.Current,
        _ => sample.Power
    };

    private static double YFromValue(double value, TraceRange range, double top, double bottom)
    {
        var scale = Math.Max(Math.Abs(range.Minimum), Math.Abs(range.Maximum));
        if (!double.IsFinite(scale) || scale == 0) scale = 1;
        var low = range.Minimum / scale;
        var high = range.Maximum / scale;
        var span = high - low;
        if (!(span > 1e-12))
        {
            var center = (low + high) * 0.5;
            var padding = Math.Max(Math.Abs(center) * 0.06, 0.06);
            low = center - padding;
            high = center + padding;
        }
        else
        {
            var padding = span * 0.075;
            low -= padding;
            high += padding;
        }

        var normalized = value / scale;
        var fraction = (normalized - low) / (high - low);
        if (!double.IsFinite(fraction)) fraction = 0.5;
        fraction = Math.Clamp(fraction, 0, 1);
        return bottom - fraction * (bottom - top);
    }

    private static bool TryCreateLayout(double width, double height, out PlotLayout layout)
    {
        layout = default;
        if (!double.IsFinite(width) || !double.IsFinite(height) || width < 120 || height < 120) return false;
        var left = LeftInset;
        var right = Math.Max(left + 1, width - RightInset);
        var top = 3.0;
        var axisTop = height - AxisHeight;
        var laneHeight = (axisTop - top) / 3;
        if (laneHeight < 20) return false;
        layout = new PlotLayout(left, right, top, axisTop, laneHeight);
        return true;
    }

    private static int TickCount(double plotWidth) => plotWidth >= 780 ? 7 : 5;

    private static string FormatValue(double value)
    {
        var magnitude = Math.Abs(value);
        if (value != 0 && (magnitude >= 100_000 || magnitude < 0.001))
            return value.ToString("0.##E+0", CultureInfo.InvariantCulture);
        return value.ToString("0.###", CultureInfo.InvariantCulture);
    }

    private static string FormatAxisSeconds(double seconds)
    {
        if (Math.Abs(seconds) < 0.0005) return "0s";
        var value = Math.Abs(seconds) >= 100 ? seconds.ToString("0.#", CultureInfo.InvariantCulture)
            : Math.Abs(seconds) >= 10 ? seconds.ToString("0", CultureInfo.InvariantCulture)
            : seconds.ToString("0.0", CultureInfo.InvariantCulture);
        return seconds > 0 ? $"+{value}s" : $"{value}s";
    }

    private static string FormatHoverSeconds(double seconds) =>
        seconds.ToString("0.###", CultureInfo.InvariantCulture) + "s";

    private static FormattedText CreateText(string text, double size, Brush brush) =>
        new(text, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
            new Typeface("Cascadia Mono, Consolas"), size, brush, 1.0);

    private static SolidColorBrush Freeze(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
    }

    private static Pen MakePen(Brush brush, double width)
    {
        var pen = new Pen(brush, width)
        {
            StartLineCap = PenLineCap.Round,
            EndLineCap = PenLineCap.Round,
            LineJoin = PenLineJoin.Round
        };
        pen.Freeze();
        return pen;
    }

    private struct TraceRange
    {
        internal bool HasValue;
        internal double Minimum;
        internal double Maximum;
    }

    private struct TraceBucket
    {
        internal bool HasValue;
        internal bool HasBreak;
        internal bool HasJoin;
        internal int FirstIndex;
        internal int LastIndex;
        internal int MinimumIndex;
        internal int MaximumIndex;
        internal int JoinFrom;
        internal int JoinTo;
        internal int PointCount;
        internal double Minimum;
        internal double Maximum;
    }

    private readonly struct PlotLayout(double left, double right, double top, double axisTop, double laneHeight)
    {
        internal double Left { get; } = left;
        internal double Right { get; } = right;
        internal double Top { get; } = top;
        internal double AxisTop { get; } = axisTop;
        internal double LaneHeight { get; } = laneHeight;
        internal double PlotWidth => Right - Left;
        internal double RowTop(int lane) => Top + LaneHeight * lane;
        internal double GraphTop(int lane) => RowTop(lane) + 15;
        internal double GraphBottom(int lane) => RowTop(lane) + LaneHeight - 3;
    }
}
