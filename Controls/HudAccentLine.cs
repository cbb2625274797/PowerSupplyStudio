using System.Windows;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// A restrained animated light sweep for the custom window chrome. It is drawn as
/// a retained WPF visual and shares the HUD ticker, so it adds motion without a
/// per-frame control tree or bitmap effect.
/// </summary>
public sealed class HudAccentLine : FrameworkElement, IHudAnimated
{
    private static readonly Brush BaseBrush = CreateBaseBrush();
    private static readonly Brush SweepBrush = CreateSweepBrush();
    private static readonly Brush HeadBrush = CreateHeadBrush();

    private double _phase;

    public HudAccentLine()
    {
        IsHitTestVisible = false;
        Loaded += (_, _) => HudTicker.Subscribe(this);
        Unloaded += (_, _) => HudTicker.Unsubscribe(this);
    }

    public void HudTick(double seconds, double frameMs)
    {
        _phase = (_phase + seconds * 0.28) % 1.0;
        InvalidateVisual();
    }

    protected override Size MeasureOverride(Size availableSize)
    {
        var width = double.IsInfinity(availableSize.Width) ? 0 : availableSize.Width;
        return new Size(width, 2);
    }

    protected override void OnRender(DrawingContext dc)
    {
        HudRenderCost.Begin();
        try
        {
            var width = ActualWidth;
            var height = ActualHeight;
            if (width <= 0 || height <= 0)
            {
                return;
            }

            dc.DrawRectangle(BaseBrush, null, new Rect(0, 0, width, height));

            var x = _phase * (width + 120) - 60;
            dc.DrawRectangle(SweepBrush, null, new Rect(x - 60, 0, 120, height));
            dc.DrawEllipse(HeadBrush, null, new Point(x, height / 2), 1.6, 1.6);
        }
        finally
        {
            HudRenderCost.End();
        }
    }

    private static Brush CreateBaseBrush()
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(1, 0)
        };
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(0, 139, 124, 255), 0));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(90, 139, 124, 255), 0.38));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(70, 255, 111, 174), 0.68));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(0, 255, 111, 174), 1));
        brush.Freeze();
        return brush;
    }

    private static Brush CreateSweepBrush()
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(1, 0)
        };
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(0, 255, 255, 255), 0));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(170, 193, 184, 255), 0.48));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(210, 255, 177, 214), 0.56));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(0, 255, 255, 255), 1));
        brush.Freeze();
        return brush;
    }

    private static Brush CreateHeadBrush()
    {
        var brush = new SolidColorBrush(Color.FromArgb(245, 255, 255, 255));
        brush.Freeze();
        return brush;
    }
}
