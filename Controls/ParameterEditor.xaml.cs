using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Data;
using System.Windows.Input;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// An invariant-culture numeric draft editor. Reading the source value only
/// positions the internal slider; only explicit pointer/keyboard input changes Text.
/// </summary>
public partial class ParameterEditor : UserControl
{
    public static readonly DependencyProperty IsCompactProperty = DependencyProperty.Register(
        nameof(IsCompact), typeof(bool), typeof(ParameterEditor), new FrameworkPropertyMetadata(false));

    public static readonly DependencyProperty LabelProperty = DependencyProperty.Register(
        nameof(Label), typeof(string), typeof(ParameterEditor), new FrameworkPropertyMetadata(string.Empty));

    public static readonly DependencyProperty UnitProperty = DependencyProperty.Register(
        nameof(Unit), typeof(string), typeof(ParameterEditor), new FrameworkPropertyMetadata(string.Empty));

    public static readonly DependencyProperty TextProperty = DependencyProperty.Register(
        nameof(Text), typeof(string), typeof(ParameterEditor), new FrameworkPropertyMetadata(string.Empty,
            FrameworkPropertyMetadataOptions.BindsTwoWayByDefault, OnEditorValueChanged));

    public static readonly DependencyProperty MinimumProperty = DependencyProperty.Register(
        nameof(Minimum), typeof(double), typeof(ParameterEditor), new FrameworkPropertyMetadata(0d, OnEditorValueChanged));

    public static readonly DependencyProperty MaximumProperty = DependencyProperty.Register(
        nameof(Maximum), typeof(double), typeof(ParameterEditor), new FrameworkPropertyMetadata(100d, OnEditorValueChanged));

    public static readonly DependencyProperty StepProperty = DependencyProperty.Register(
        nameof(Step), typeof(double), typeof(ParameterEditor), new FrameworkPropertyMetadata(1d, OnEditorValueChanged));

    public static readonly DependencyProperty DecimalsProperty = DependencyProperty.Register(
        nameof(Decimals), typeof(int), typeof(ParameterEditor), new FrameworkPropertyMetadata(0, OnEditorValueChanged));

    private static readonly DependencyPropertyKey SliderValuePropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(SliderValue), typeof(double), typeof(ParameterEditor), new FrameworkPropertyMetadata(0d));
    public static readonly DependencyProperty SliderValueProperty = SliderValuePropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey IsSliderUsablePropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(IsSliderUsable), typeof(bool), typeof(ParameterEditor), new FrameworkPropertyMetadata(false));
    public static readonly DependencyProperty IsSliderUsableProperty = IsSliderUsablePropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey IsDraftValidPropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(IsDraftValid), typeof(bool), typeof(ParameterEditor), new FrameworkPropertyMetadata(false));
    public static readonly DependencyProperty IsDraftValidProperty = IsDraftValidPropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey HasDraftWarningPropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(HasDraftWarning), typeof(bool), typeof(ParameterEditor), new FrameworkPropertyMetadata(false));
    public static readonly DependencyProperty HasDraftWarningProperty = HasDraftWarningPropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey CanStepBackwardPropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(CanStepBackward), typeof(bool), typeof(ParameterEditor), new FrameworkPropertyMetadata(false));
    public static readonly DependencyProperty CanStepBackwardProperty = CanStepBackwardPropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey CanStepForwardPropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(CanStepForward), typeof(bool), typeof(ParameterEditor), new FrameworkPropertyMetadata(false));
    public static readonly DependencyProperty CanStepForwardProperty = CanStepForwardPropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey RangeSummaryPropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(RangeSummary), typeof(string), typeof(ParameterEditor), new FrameworkPropertyMetadata(string.Empty));
    public static readonly DependencyProperty RangeSummaryProperty = RangeSummaryPropertyKey.DependencyProperty;

    private static readonly DependencyPropertyKey StatusMessagePropertyKey = DependencyProperty.RegisterReadOnly(
        nameof(StatusMessage), typeof(string), typeof(ParameterEditor), new FrameworkPropertyMetadata("等待设备读数"));
    public static readonly DependencyProperty StatusMessageProperty = StatusMessagePropertyKey.DependencyProperty;

    private bool _sliderGesture;

    public ParameterEditor()
    {
        InitializeComponent();
        RefreshDraftState();
    }

    public bool IsCompact { get => (bool)GetValue(IsCompactProperty); set => SetValue(IsCompactProperty, value); }
    public string Label { get => (string)GetValue(LabelProperty); set => SetValue(LabelProperty, value); }
    public string Unit { get => (string)GetValue(UnitProperty); set => SetValue(UnitProperty, value); }
    public string Text { get => (string)GetValue(TextProperty); set => SetValue(TextProperty, value); }
    public double Minimum { get => (double)GetValue(MinimumProperty); set => SetValue(MinimumProperty, value); }
    public double Maximum { get => (double)GetValue(MaximumProperty); set => SetValue(MaximumProperty, value); }
    public double Step { get => (double)GetValue(StepProperty); set => SetValue(StepProperty, value); }
    public int Decimals { get => (int)GetValue(DecimalsProperty); set => SetValue(DecimalsProperty, value); }
    public double SliderValue => (double)GetValue(SliderValueProperty);
    public bool IsSliderUsable => (bool)GetValue(IsSliderUsableProperty);
    public bool IsDraftValid => (bool)GetValue(IsDraftValidProperty);
    public bool HasDraftWarning => (bool)GetValue(HasDraftWarningProperty);
    public bool CanStepBackward => (bool)GetValue(CanStepBackwardProperty);
    public bool CanStepForward => (bool)GetValue(CanStepForwardProperty);
    public string RangeSummary => (string)GetValue(RangeSummaryProperty);
    public string StatusMessage => (string)GetValue(StatusMessageProperty);

    private static void OnEditorValueChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        if (d is ParameterEditor editor) editor.RefreshDraftState();
    }

    private void RefreshDraftState()
    {
        decimal minimum = ToDecimal(Minimum);
        decimal maximum = ToDecimal(Maximum);
        decimal step = ToDecimal(Step);
        int decimals = Math.Clamp(Decimals, 0, 6);
        string format = "F" + decimals.ToString(CultureInfo.InvariantCulture);
        SetValue(RangeSummaryPropertyKey,
            $"{minimum.ToString(format, CultureInfo.InvariantCulture)}–{maximum.ToString(format, CultureInfo.InvariantCulture)} {Unit} · 步进 {step.ToString(format, CultureInfo.InvariantCulture)} {Unit}");

        bool parsed = decimal.TryParse(Text?.Trim(), NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint,
            CultureInfo.InvariantCulture, out decimal value);
        bool usableRange = minimum <= maximum && step > 0m;
        bool inRange = parsed && usableRange && value >= minimum && value <= maximum;
        bool onStep = inRange && decimal.Truncate((value - minimum) / step) == (value - minimum) / step;
        SetValue(IsSliderUsablePropertyKey, parsed && usableRange);
        SetValue(IsDraftValidPropertyKey, onStep);
        SetValue(CanStepBackwardPropertyKey, onStep && value - step >= minimum);
        SetValue(CanStepForwardPropertyKey, onStep && value + step <= maximum);
        SetValue(HasDraftWarningPropertyKey, !string.IsNullOrWhiteSpace(Text) && !onStep);

        string status;
        if (string.IsNullOrWhiteSpace(Text))
            status = "等待设备读数";
        else if (!parsed)
            status = "输入格式无效 · 原草稿保留，保存时校验";
        else if (!usableRange || value < minimum || value > maximum)
            status = "当前值超出新设范围 · 不会自动修正，拖动滑块才会更新草稿";
        else if (!onStep)
            status = "当前精度不符合步长 · 原草稿保留";
        else
            status = "滑块快速选值 · 按步长精调";
        SetValue(StatusMessagePropertyKey, status);

        double sliderValue = parsed && double.IsFinite((double)value)
            ? Math.Clamp((double)value, Minimum, Maximum)
            : Minimum;
        SetValue(SliderValuePropertyKey, sliderValue);
    }

    private void StepDown_Click(object sender, RoutedEventArgs e) => StepBy(-1);
    private void StepUp_Click(object sender, RoutedEventArgs e) => StepBy(1);

    private void StepBy(int direction)
    {
        if (!IsDraftValid || !decimal.TryParse(Text?.Trim(), NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint,
                CultureInfo.InvariantCulture, out decimal current)) return;
        decimal next = current + ToDecimal(Step) * direction;
        if (next < ToDecimal(Minimum) || next > ToDecimal(Maximum)) return;
        Text = next.ToString("F" + Math.Clamp(Decimals, 0, 6).ToString(CultureInfo.InvariantCulture),
            CultureInfo.InvariantCulture);
    }

    private void ValueSlider_ValueChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (!_sliderGesture || !double.IsFinite(e.NewValue)) return;
        decimal minimum = ToDecimal(Minimum);
        decimal maximum = ToDecimal(Maximum);
        decimal step = ToDecimal(Step);
        if (step <= 0m || !decimal.TryParse(e.NewValue.ToString("R", CultureInfo.InvariantCulture),
                NumberStyles.Float, CultureInfo.InvariantCulture, out decimal selected)) return;
        decimal steps = decimal.Round((selected - minimum) / step, 0, MidpointRounding.AwayFromZero);
        decimal next = Math.Clamp(minimum + steps * step, minimum, maximum);
        Text = next.ToString("F" + Math.Clamp(Decimals, 0, 6).ToString(CultureInfo.InvariantCulture),
            CultureInfo.InvariantCulture);
    }

    private void Editor_PreviewMouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        _sliderGesture = IsWithinSlider(e.OriginalSource as DependencyObject);
    }

    private void Editor_PreviewMouseLeftButtonUp(object sender, MouseButtonEventArgs e) => _sliderGesture = false;

    private void Editor_PreviewKeyDown(object sender, KeyEventArgs e)
    {
        if (IsWithinSlider(e.OriginalSource as DependencyObject) && e.Key is Key.Left or Key.Right or Key.Up or Key.Down or Key.PageUp or Key.PageDown or Key.Home or Key.End)
            _sliderGesture = true;
    }

    private void Editor_PreviewKeyUp(object sender, KeyEventArgs e) => _sliderGesture = false;

    private bool IsWithinSlider(DependencyObject? source)
    {
        while (source != null)
        {
            if (ReferenceEquals(source, ValueSlider)) return true;
            source = source is Visual or System.Windows.Media.Media3D.Visual3D
                ? VisualTreeHelper.GetParent(source)
                : LogicalTreeHelper.GetParent(source);
        }
        return false;
    }

    private static decimal ToDecimal(double value) =>
        decimal.TryParse(value.ToString("R", CultureInfo.InvariantCulture), NumberStyles.Float,
            CultureInfo.InvariantCulture, out decimal result) ? result : 0m;
}

public sealed class BrightnessPercentConverter : IValueConverter
{
    public object Convert(object value, Type targetType, object parameter, CultureInfo culture) =>
        value is int index && index is >= 0 and <= 18
            ? $"{(index + 2) * 5}%"
            : "—";

    public object ConvertBack(object value, Type targetType, object parameter, CultureInfo culture) => Binding.DoNothing;
}
