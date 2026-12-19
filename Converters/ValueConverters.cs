using System.Globalization;
using System.Windows;
using System.Windows.Data;
using System.Windows.Media;

namespace PowerSupplyStudio.Converters;

/// <summary>NaN (or any non-finite value) becomes "--", otherwise the value with <see cref="Decimals"/> places.</summary>
public sealed class NaNTextConverter : IValueConverter
{
    public int Decimals { get; set; } = 2;

    public string Placeholder { get; set; } = "--";

    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var decimals = parameter is string s && int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var d)
            ? d
            : Decimals;

        if (value is double dbl)
        {
            return double.IsNaN(dbl) || double.IsInfinity(dbl)
                ? Placeholder
                : dbl.ToString("F" + decimals, CultureInfo.InvariantCulture);
        }

        if (value is float f)
        {
            return float.IsNaN(f) || float.IsInfinity(f) ? Placeholder : f.ToString("F" + decimals, CultureInfo.InvariantCulture);
        }

        return value is null ? Placeholder : value.ToString() ?? Placeholder;
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}

/// <summary>Non-finite double -> 0, used for gauge needles and progress bars that cannot show "--".</summary>
public sealed class NaNToZeroConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        value is double d && !double.IsNaN(d) && !double.IsInfinity(d) ? d : 0.0;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}

public sealed class BoolToBrushConverter : IValueConverter
{
    public Brush TrueBrush { get; set; } = Brushes.LimeGreen;

    public Brush FalseBrush { get; set; } = Brushes.Gray;

    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        value is true ? TrueBrush : FalseBrush;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}

/// <summary>Multiplies a double by the converter parameter, for bar widths.</summary>
public sealed class MultiplyConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var factor = parameter is string s && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p)
            ? p
            : 1.0;
        return value is double d && !double.IsNaN(d) ? d * factor : 0.0;
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}

/// <summary>Inverts a boolean, e.g. to disable controls while busy.</summary>
public sealed class InverseBooleanConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture) => value is not true;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) => value is not true;
}

/// <summary>Collapses an element when the bound value is null / empty / false.</summary>
public sealed class NullToVisibilityConverter : IValueConverter
{
    public bool Invert { get; set; }

    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        var present = value switch
        {
            null => false,
            string s => !string.IsNullOrWhiteSpace(s),
            bool b => b,
            _ => true
        };

        if (Invert)
        {
            present = !present;
        }

        return present ? Visibility.Visible : Visibility.Collapsed;
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}

/// <summary>Hex string -> one-line spaced hex, for frame logs.</summary>
public sealed class HexSpacedConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture)
    {
        if (value is not string hex || hex.Length < 2)
        {
            return string.Empty;
        }

        var builder = new System.Text.StringBuilder(hex.Length + hex.Length / 2);
        for (var i = 0; i < hex.Length; i += 2)
        {
            if (i > 0)
            {
                builder.Append(' ');
            }

            builder.Append(hex, i, Math.Min(2, hex.Length - i));
        }

        return builder.ToString();
    }

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}
