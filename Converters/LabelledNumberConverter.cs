using System.Globalization;
using System.Windows;
using System.Windows.Data;

namespace PowerSupplyStudio.Converters;

/// <summary>
/// Formats a number for a labelled read-out: "最小 0.000", or "最小 --" when the
/// value is not available. Using StringFormat here would print "NaN".
/// </summary>
public sealed class LabelledNumberConverter : IValueConverter
{
    public string Label { get; set; } = string.Empty;

    public int Decimals { get; set; } = 3;

    public string Placeholder { get; set; } = "--";

    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var text = value switch
        {
            double d when !double.IsNaN(d) && !double.IsInfinity(d) =>
                d.ToString("F" + Decimals, CultureInfo.InvariantCulture),
            float f when !float.IsNaN(f) && !float.IsInfinity(f) =>
                f.ToString("F" + Decimals, CultureInfo.InvariantCulture),
            _ => Placeholder
        };

        return string.IsNullOrEmpty(Label) ? text : $"{Label} {text}";
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}

/// <summary>
/// Shows an element only while the bound collection is empty, which is how the
/// list placeholders ("暂无设备") appear.
/// </summary>
public sealed class EmptyCollectionToVisibilityConverter : IValueConverter
{
    public bool Invert { get; set; }

    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var empty = value switch
        {
            null => true,
            int count => count == 0,
            System.Collections.ICollection collection => collection.Count == 0,
            System.Collections.IEnumerable enumerable => !enumerable.GetEnumerator().MoveNext(),
            _ => false
        };

        if (Invert)
        {
            empty = !empty;
        }

        return empty ? Visibility.Visible : Visibility.Collapsed;
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}
