using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Animation;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// Shared entrance motion for the pages: a short fade with a small upward slide.
/// It runs once when a view loads and then releases the transform, so it costs
/// nothing during normal redraws.
/// </summary>
public static class HudAnimation
{
    /// <summary>
    /// Runs the entrance on <paramref name="element"/>. <paramref name="owner"/> is the
    /// element that owns the storyboard (a UserControl or Window), which must be a
    /// <see cref="FrameworkElement"/> for <c>Begin</c> to accept it.
    /// </summary>
    public static void Entrance(UIElement element, FrameworkElement owner, double delaySeconds = 0)
    {
        ArgumentNullException.ThrowIfNull(element);
        ArgumentNullException.ThrowIfNull(owner);

        var translate = new TranslateTransform { Y = 12 };
        element.RenderTransform = translate;
        element.Opacity = 0;

        var begin = TimeSpan.FromSeconds(Math.Max(0, delaySeconds));
        var ease = new CubicEase { EasingMode = EasingMode.EaseOut };

        var fade = new DoubleAnimation(0, 1, new Duration(TimeSpan.FromMilliseconds(260)))
        {
            BeginTime = begin,
            EasingFunction = ease
        };
        Storyboard.SetTarget(fade, element);
        Storyboard.SetTargetProperty(fade, new PropertyPath(UIElement.OpacityProperty));

        var slide = new DoubleAnimation(12, 0, new Duration(TimeSpan.FromMilliseconds(320)))
        {
            BeginTime = begin,
            EasingFunction = ease
        };
        Storyboard.SetTarget(slide, element);
        Storyboard.SetTargetProperty(slide, new PropertyPath("(UIElement.RenderTransform).(TranslateTransform.Y)"));

        var storyboard = new Storyboard();
        storyboard.Children.Add(fade);
        storyboard.Children.Add(slide);
        storyboard.Begin(owner, true);
    }
}
