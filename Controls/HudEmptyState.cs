using System.Windows;
using System.Windows.Controls;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// A compact, reusable empty state for panels that have not received data yet.
/// The visual treatment lives in the HUD theme so the pages keep their layout
/// markup small and consistent.
/// </summary>
public sealed class HudEmptyState : Control
{
    public static readonly DependencyProperty GlyphProperty = DependencyProperty.Register(
        nameof(Glyph), typeof(string), typeof(HudEmptyState), new FrameworkPropertyMetadata(string.Empty));

    public static readonly DependencyProperty TitleProperty = DependencyProperty.Register(
        nameof(Title), typeof(string), typeof(HudEmptyState), new FrameworkPropertyMetadata(string.Empty));

    public static readonly DependencyProperty MessageProperty = DependencyProperty.Register(
        nameof(Message), typeof(string), typeof(HudEmptyState), new FrameworkPropertyMetadata(string.Empty));

    public string Glyph
    {
        get => (string)GetValue(GlyphProperty);
        set => SetValue(GlyphProperty, value);
    }

    public string Title
    {
        get => (string)GetValue(TitleProperty);
        set => SetValue(TitleProperty, value);
    }

    public string Message
    {
        get => (string)GetValue(MessageProperty);
        set => SetValue(MessageProperty, value);
    }
}
