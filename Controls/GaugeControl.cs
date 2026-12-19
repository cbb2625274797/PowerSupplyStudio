using System.Globalization;
using System.Windows;
using System.Windows.Media;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// Radial gauge for one measured quantity. Drawn through the retained visual
/// tree; <see cref="Invalidate"/> is called at the UI refresh cadence, not per
/// telemetry sample.
/// </summary>
public sealed class GaugeControl : FrameworkElement, IHudAnimated
{
    private readonly VisualCollection _visuals;
    private readonly DrawingVisual _visual = new();
    private double _shownValue;

    public GaugeControl()
    {
        _visuals = new VisualCollection(this) { _visual };
        ClipToBounds = true;
        Loaded += (_, _) => HudTicker.Subscribe(this);
        Unloaded += (_, _) => HudTicker.Unsubscribe(this);
    }

    private bool _easing;
    private double _ease = 0.35;

    public void HudTick(double seconds, double frameMs)
    {
        _ease = 1 - Math.Pow(0.65, 60 * seconds);
        // Bound values already invalidate the gauge. Only redraw between changes
        // while the needle is actually travelling.
        if (_easing) Invalidate();
    }

    protected override int VisualChildrenCount => _visuals.Count;

    protected override Visual GetVisualChild(int index) => _visuals[index];

    public static readonly DependencyProperty ValueProperty = DependencyProperty.Register(
        nameof(Value), typeof(double), typeof(GaugeControl),
        new FrameworkPropertyMetadata(double.NaN, FrameworkPropertyMetadataOptions.AffectsRender));

    public double Value
    {
        get => (double)GetValue(ValueProperty);
        set => SetValue(ValueProperty, value);
    }

    public static readonly DependencyProperty MaximumProperty = DependencyProperty.Register(
        nameof(Maximum), typeof(double), typeof(GaugeControl),
        new FrameworkPropertyMetadata(30.0, FrameworkPropertyMetadataOptions.AffectsRender));

    public double Maximum
    {
        get => (double)GetValue(MaximumProperty);
        set => SetValue(MaximumProperty, value);
    }

    public static readonly DependencyProperty LabelProperty = DependencyProperty.Register(
        nameof(Label), typeof(string), typeof(GaugeControl),
        new FrameworkPropertyMetadata(string.Empty, FrameworkPropertyMetadataOptions.AffectsRender));

    public string Label
    {
        get => (string)GetValue(LabelProperty);
        set => SetValue(LabelProperty, value);
    }

    public static readonly DependencyProperty UnitProperty = DependencyProperty.Register(
        nameof(Unit), typeof(string), typeof(GaugeControl),
        new FrameworkPropertyMetadata(string.Empty, FrameworkPropertyMetadataOptions.AffectsRender));

    public string Unit
    {
        get => (string)GetValue(UnitProperty);
        set => SetValue(UnitProperty, value);
    }

    public static readonly DependencyProperty AccentProperty = DependencyProperty.Register(
        nameof(Accent), typeof(Brush), typeof(GaugeControl),
        new FrameworkPropertyMetadata(Brushes.Cyan, FrameworkPropertyMetadataOptions.AffectsRender));

    public Brush Accent
    {
        get => (Brush)GetValue(AccentProperty);
        set => SetValue(AccentProperty, value);
    }

    public static readonly DependencyProperty DecimalsProperty = DependencyProperty.Register(
        nameof(Decimals), typeof(int), typeof(GaugeControl),
        new FrameworkPropertyMetadata(2, FrameworkPropertyMetadataOptions.AffectsRender));

    public int Decimals
    {
        get => (int)GetValue(DecimalsProperty);
        set => SetValue(DecimalsProperty, value);
    }

    public static readonly DependencyProperty CaptionProperty = DependencyProperty.Register(
        nameof(Caption), typeof(string), typeof(GaugeControl),
        new FrameworkPropertyMetadata(string.Empty, FrameworkPropertyMetadataOptions.AffectsRender));

    public string Caption
    {
        get => (string)GetValue(CaptionProperty);
        set => SetValue(CaptionProperty, value);
    }

    public void Invalidate() => InvalidateVisual();

    protected override Size MeasureOverride(Size availableSize)
    {
        var w = double.IsInfinity(availableSize.Width) ? 180 : availableSize.Width;
        var h = double.IsInfinity(availableSize.Height) ? 180 : availableSize.Height;
        return new Size(w, h);
    }

    protected override void OnRender(DrawingContext dc)
    {
        HudRenderCost.Begin();
        try
        {
            var w = ActualWidth;
            var h = ActualHeight;
            if (w < 40 || h < 40)
            {
                return;
            }

            // In a wide card the ring sits on the left and the read-out beside it, which
            // is what fills a full-width metric card; in a square one it stays stacked.
            var horizontal = w > h * 1.45;
            var size = horizontal ? Math.Min(h, w * 0.45) : Math.Min(w, h);
            var center = horizontal
                ? new Point(size / 2 + 4, h / 2)
                : new Point(w / 2, h / 2 + size * 0.04);
            var radius = size / 2 - size * 0.14;
            const double startAngle = 135;
            const double sweep = 270;
            var thickness = Math.Max(4, size * 0.075);

            var trackPen = new Pen(new SolidColorBrush(Color.FromArgb(30, 255, 255, 255)), thickness);
            trackPen.StartLineCap = PenLineCap.Round;
            trackPen.EndLineCap = PenLineCap.Round;
            dc.DrawArc(center, radius, startAngle, sweep, trackPen);

            var value = Value;
            var hasValue = !double.IsNaN(value) && !double.IsInfinity(value);
            var max = Maximum <= 0 ? 1 : Maximum;
            var ratio = hasValue ? Math.Clamp(value / max, 0, 1) : 0;

            // ease the needle so the eye can follow fast transients
            _shownValue += (ratio - _shownValue) * _ease;
            if (Math.Abs(ratio - _shownValue) < 0.002)
            {
                _shownValue = ratio;
            }

            _easing = _shownValue != ratio;
            if (_shownValue > 0.001)
            {
                var glowColor = Accent is SolidColorBrush accentBrush
                    ? Color.FromArgb(52, accentBrush.Color.R, accentBrush.Color.G, accentBrush.Color.B)
                    : Color.FromArgb(52, 139, 124, 255);
                var glow = new Pen(new SolidColorBrush(glowColor), thickness * 2.1);
                glow.StartLineCap = PenLineCap.Round;
                glow.EndLineCap = PenLineCap.Round;
                dc.DrawArc(center, radius, startAngle, sweep * _shownValue, glow);

                var pen = new Pen(Accent, thickness);
                pen.StartLineCap = PenLineCap.Round;
                pen.EndLineCap = PenLineCap.Round;
                dc.DrawArc(center, radius, startAngle, sweep * _shownValue, pen);

                // lit end cap
                var endAngle = (startAngle + sweep * _shownValue) * Math.PI / 180;
                var tip = new Point(center.X + Math.Cos(endAngle) * radius, center.Y + Math.Sin(endAngle) * radius);
                dc.DrawEllipse(Brushes.White, null, tip, thickness * 0.22, thickness * 0.22);
            }

            var tickPen = new Pen(new SolidColorBrush(Color.FromArgb(60, 255, 255, 255)), 1);
            const int ticks = 9;
            for (var i = 0; i <= ticks; i++)
            {
                var a = (startAngle + sweep * i / ticks) * Math.PI / 180;
                var p1 = new Point(center.X + Math.Cos(a) * (radius - thickness * 1.6),
                    center.Y + Math.Sin(a) * (radius - thickness * 1.6));
                var p2 = new Point(center.X + Math.Cos(a) * (radius - thickness * 1.0),
                    center.Y + Math.Sin(a) * (radius - thickness * 1.0));
                dc.DrawLine(tickPen, p1, p2);
            }

            var textBrush = new SolidColorBrush(Color.FromArgb(240, 245, 245, 247));
            var muted = new SolidColorBrush(Color.FromArgb(160, 163, 163, 178));
            var valueText = hasValue ? value.ToString("F" + Decimals, CultureInfo.InvariantCulture) : "--";

            if (horizontal)
            {
                var left = center.X + radius + thickness * 2.2;
                var width = Math.Max(10, w - left - 4);

                var labelFt = new FormattedText(Label, CultureInfo.CurrentCulture, FlowDirection.LeftToRight,
                    new Typeface("Microsoft YaHei UI, Segoe UI"), 12, muted, 1.0);
                dc.DrawText(labelFt, new Point(left, h / 2 - labelFt.Height - 16));

                var valueFt = new FormattedText(valueText, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
                    new Typeface("Segoe UI Variable Display, Segoe UI"), Math.Min(40, Math.Max(24, h * 0.36)), textBrush, 1.0);
                dc.DrawText(valueFt, new Point(left, h / 2 - valueFt.Height / 2 + 2));

                var unitFt = new FormattedText(Unit, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
                    new Typeface("Cascadia Mono, Consolas"), 13, Accent, 1.0);
                dc.DrawText(unitFt, new Point(Math.Min(left + valueFt.Width + 8, left + width - unitFt.Width),
                    h / 2 + valueFt.Height / 2 - unitFt.Height));

                if (!string.IsNullOrEmpty(Caption))
                {
                    var capFt = new FormattedText(Caption, CultureInfo.CurrentCulture, FlowDirection.LeftToRight,
                        new Typeface("Microsoft YaHei UI, Segoe UI"), 12, muted, 1.0);
                    dc.DrawText(capFt, new Point(left, h / 2 + valueFt.Height / 2 + 12));
                }
            }
            else
            {
                var valueFt = new FormattedText(valueText, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
                    new Typeface("Segoe UI Variable Display, Segoe UI"), size * 0.2, textBrush, 1.0);
                dc.DrawText(valueFt, new Point(center.X - valueFt.Width / 2, center.Y - valueFt.Height / 2 - size * 0.03));

                var unitFt = new FormattedText(Unit, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
                    new Typeface("Cascadia Mono, Consolas"), size * 0.085, Accent, 1.0);
                dc.DrawText(unitFt, new Point(center.X - unitFt.Width / 2, center.Y + size * 0.13));

                var labelFt = new FormattedText(Label, CultureInfo.CurrentCulture, FlowDirection.LeftToRight,
                    new Typeface("Microsoft YaHei UI, Segoe UI"), size * 0.075, muted, 1.0);
                dc.DrawText(labelFt, new Point(center.X - labelFt.Width / 2, center.Y + size * 0.22));

                if (!string.IsNullOrEmpty(Caption))
                {
                    var capFt = new FormattedText(Caption, CultureInfo.CurrentCulture, FlowDirection.LeftToRight,
                        new Typeface("Cascadia Mono, Consolas"), size * 0.065, muted, 1.0);
                    dc.DrawText(capFt, new Point(center.X - capFt.Width / 2, h - capFt.Height - 2));
                }
            }
        }
        finally
        {
            HudRenderCost.End();
        }
    }
}

internal static class DrawingExtensions
{
    public static void DrawArc(this DrawingContext dc, Point center, double radius, double startAngleDegrees,
        double sweepDegrees, Pen pen)
    {
        if (Math.Abs(sweepDegrees) < 0.01)
        {
            return;
        }

        var start = new Point(center.X + Math.Cos(startAngleDegrees * Math.PI / 180) * radius,
            center.Y + Math.Sin(startAngleDegrees * Math.PI / 180) * radius);
        var end = new Point(center.X + Math.Cos((startAngleDegrees + sweepDegrees) * Math.PI / 180) * radius,
            center.Y + Math.Sin((startAngleDegrees + sweepDegrees) * Math.PI / 180) * radius);

        var geometry = new StreamGeometry();
        using (var ctx = geometry.Open())
        {
            ctx.BeginFigure(start, false, false);
            ctx.ArcTo(end, new Size(radius, radius), 0,
                Math.Abs(sweepDegrees) > 180, sweepDegrees > 0 ? SweepDirection.Clockwise : SweepDirection.Counterclockwise,
                true, false);
        }

        geometry.Freeze();
        dc.DrawGeometry(null, pen, geometry);
    }
}
