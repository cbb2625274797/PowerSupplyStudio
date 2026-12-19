using System.Globalization;
using System.Windows.Data;
using PowerSupplyStudio.Automation;

namespace PowerSupplyStudio.Converters;

/// <summary>
/// Maps <see cref="SweepTarget"/> to a combo box index and back.
/// <para>
/// The combo uses plain string items rather than ComboBoxItem elements on purpose:
/// with UIElement items WPF reuses the element itself as the selection-box content
/// and never applies ItemContainerStyle to it, which left the closed combo showing
/// black text on the dark background.
/// </para>
/// </summary>
public sealed class SweepTargetIndexConverter : IValueConverter
{
    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        value is SweepTarget.Current ? 1 : 0;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        value is 1 ? SweepTarget.Current : SweepTarget.Voltage;
}
