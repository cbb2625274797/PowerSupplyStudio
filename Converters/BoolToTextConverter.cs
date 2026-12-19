using System.Globalization;
using System.Windows.Data;

namespace PowerSupplyStudio.Converters;

/// <summary>
/// Maps a boolean to one of two words, so a state never renders as "True"/"False".
/// </summary>
public sealed class BoolToTextConverter : IValueConverter
{
    public string TrueText { get; set; } = "开";

    public string FalseText { get; set; } = "关";

    public object Convert(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        value is true ? TrueText : FalseText;

    public object ConvertBack(object? value, Type targetType, object? parameter, CultureInfo culture) =>
        Binding.DoNothing;
}
