// Backend contract — automation surface. Owned by the UI side.

using System.Collections.Immutable;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Globalization;
using System.Windows.Input;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Automation;

public enum SweepTarget
{
    Voltage,
    Current
}

public sealed class SequenceStep : ObservableObject, IDataErrorInfo
{
    private string _name = "步骤";
    private double? _voltage;
    private double? _current;
    private bool? _output;
    private bool _isExpanded = true;
    private double _dwellSeconds = 1.0;
    private string _voltageText = string.Empty;
    private string _currentText = string.Empty;
    private string _dwellSecondsText = "1";

    public string Name
    {
        get => _name;
        set => SetProperty(ref _name, value);
    }

    public bool IsExpanded
    {
        get => _isExpanded;
        set => SetProperty(ref _isExpanded, value);
    }

    public string SummaryText => $"V {SummaryValue(_voltageText)} · A {SummaryValue(_currentText)} · 输出 {Output switch { true => "开启", false => "关闭", null => "保持" }} · 停留 {_dwellSecondsText} s";

    /// <summary>Null keeps the previous setpoint.</summary>
    public double? Voltage
    {
        get => _voltage;
        set
        {
            var changed = SetProperty(ref _voltage, value);
            if (SetProperty(ref _voltageText, FormatNumber(value), nameof(VoltageText)) || changed)
            {
                OnPropertyChanged(nameof(Error));
                OnPropertyChanged(nameof(SummaryText));
            }
        }
    }

    /// <summary>Editable buffer; blank means keep the previous setpoint.</summary>
    public string VoltageText
    {
        get => _voltageText;
        set
        {
            if (!SetProperty(ref _voltageText, value ?? string.Empty)) return;
            if (string.IsNullOrWhiteSpace(_voltageText))
                SetProperty(ref _voltage, null, nameof(Voltage));
            else if (TryParseFinite(_voltageText, out var parsed))
                SetProperty(ref _voltage, parsed, nameof(Voltage));
            OnPropertyChanged(nameof(Error));
            OnPropertyChanged(nameof(SummaryText));
        }
    }

    /// <summary>Null keeps the previous setpoint.</summary>
    public double? Current
    {
        get => _current;
        set
        {
            var changed = SetProperty(ref _current, value);
            if (SetProperty(ref _currentText, FormatNumber(value), nameof(CurrentText)) || changed)
            {
                OnPropertyChanged(nameof(Error));
                OnPropertyChanged(nameof(SummaryText));
            }
        }
    }

    /// <summary>Editable buffer; blank means keep the previous setpoint.</summary>
    public string CurrentText
    {
        get => _currentText;
        set
        {
            if (!SetProperty(ref _currentText, value ?? string.Empty)) return;
            if (string.IsNullOrWhiteSpace(_currentText))
                SetProperty(ref _current, null, nameof(Current));
            else if (TryParseFinite(_currentText, out var parsed))
                SetProperty(ref _current, parsed, nameof(Current));
            OnPropertyChanged(nameof(Error));
            OnPropertyChanged(nameof(SummaryText));
        }
    }

    /// <summary>Null leaves the output state untouched.</summary>
    public bool? Output
    {
        get => _output;
        set
        {
            if (SetProperty(ref _output, value))
            {
                OnPropertyChanged(nameof(OutputIndex));
                OnPropertyChanged(nameof(SummaryText));
            }
        }
    }

    public int OutputIndex
    {
        get => Output switch { true => 1, false => 2, null => 0 };
        set { if (value is >= 0 and <= 2) Output = value switch { 1 => true, 2 => false, _ => null }; }
    }

    public double DwellSeconds
    {
        get => _dwellSeconds;
        set
        {
            var changed = SetProperty(ref _dwellSeconds, value);
            if (SetProperty(ref _dwellSecondsText, FormatNumber(value), nameof(DwellSecondsText)) || changed)
            {
                OnPropertyChanged(nameof(Error));
                OnPropertyChanged(nameof(SummaryText));
            }
        }
    }

    /// <summary>Editable buffer for dwell time; invalid intermediate text is preserved.</summary>
    public string DwellSecondsText
    {
        get => _dwellSecondsText;
        set
        {
            if (!SetProperty(ref _dwellSecondsText, value ?? string.Empty)) return;
            if (TryParseFinite(_dwellSecondsText, out var parsed))
                SetProperty(ref _dwellSeconds, parsed, nameof(DwellSeconds));
            OnPropertyChanged(nameof(Error));
            OnPropertyChanged(nameof(SummaryText));
        }
    }

    public string Error => string.Join(Environment.NewLine, new[]
    {
        this[nameof(VoltageText)], this[nameof(CurrentText)], this[nameof(DwellSecondsText)]
    }.Where(error => error.Length > 0));

    public string this[string columnName] => columnName switch
    {
        nameof(VoltageText) => ValidateOptionalSetpointText(_voltageText, 30, "步骤电压必须是 0..30 V 的有限数值，空白表示保持。"),
        nameof(CurrentText) => ValidateOptionalSetpointText(_currentText, 10, "步骤电流必须是 0..10 A 的有限数值，空白表示保持。"),
        nameof(DwellSecondsText) => ValidateDwellText(_dwellSecondsText),
        _ => string.Empty
    };

    internal SequenceStepSnapshot CreateSnapshot()
    {
        var voltageError = this[nameof(VoltageText)];
        var currentError = this[nameof(CurrentText)];
        var dwellError = this[nameof(DwellSecondsText)];
        if (voltageError.Length > 0 || currentError.Length > 0 || dwellError.Length > 0)
            throw new InvalidOperationException(string.Join(" ", new[] { voltageError, currentError, dwellError }
                .Where(error => error.Length > 0)));

        double? voltage = string.IsNullOrWhiteSpace(_voltageText) ? null : ParseFinite(_voltageText);
        double? current = string.IsNullOrWhiteSpace(_currentText) ? null : ParseFinite(_currentText);
        var dwell = ParseFinite(_dwellSecondsText);
        return new SequenceStepSnapshot(Name, voltage, current, Output, dwell);
    }

    internal SequenceStep Clone()
    {
        var clone = new SequenceStep { Name = Name, Output = Output };
        clone.VoltageText = VoltageText;
        clone.CurrentText = CurrentText;
        clone.DwellSecondsText = DwellSecondsText;
        return clone;
    }

    private static string SummaryValue(string text) =>
        string.IsNullOrWhiteSpace(text) ? "保持" : text;

    private static string ValidateOptionalSetpointText(string text, double maximum, string message)
    {
        if (string.IsNullOrWhiteSpace(text)) return string.Empty;
        return TryParseFinite(text, out var value) && value is >= 0 && value <= maximum ? string.Empty : message;
    }

    private static string ValidateDwellText(string text) =>
        TryParseFinite(text, out var value) && value is >= 0 and <= 86400
            ? string.Empty : "每步停留时间必须是 0..86400 秒的有限数值。";

    private static bool TryParseFinite(string text, out double value) =>
        (double.TryParse(text, NumberStyles.Float, CultureInfo.CurrentCulture, out value)
            || double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value)) && double.IsFinite(value);

    private static double ParseFinite(string text) =>
        TryParseFinite(text, out var value) ? value : throw new InvalidOperationException("步骤数值无效。");

    private static string FormatNumber(double? value) => value?.ToString("G", CultureInfo.CurrentCulture) ?? string.Empty;
}

public sealed class OutputSequenceGroup : ObservableObject, IDataErrorInfo
{
    private string _name = "分组";
    private int _repeatCount = 1;
    private string _repeatCountText = "1";

    public OutputSequenceGroup() => Steps = [];

    public string Name
    {
        get => _name;
        set => SetProperty(ref _name, value);
    }

    /// <summary>Times to execute this group's complete step list; validated before save and run.</summary>
    public int RepeatCount
    {
        get => _repeatCount;
        set
        {
            var changed = SetProperty(ref _repeatCount, value);
            if (SetProperty(ref _repeatCountText, value.ToString(CultureInfo.CurrentCulture), nameof(RepeatCountText)) || changed)
                OnPropertyChanged(nameof(Error));
        }
    }

    /// <summary>Editable buffer; invalid intermediate text is retained and blocks save and run.</summary>
    public string RepeatCountText
    {
        get => _repeatCountText;
        set
        {
            if (!SetProperty(ref _repeatCountText, value ?? string.Empty)) return;
            if (TryParseRepeatCount(_repeatCountText, out var parsed))
                SetProperty(ref _repeatCount, parsed, nameof(RepeatCount));
            OnPropertyChanged(nameof(Error));
        }
    }

    public string Error => this[nameof(RepeatCountText)];

    public string this[string columnName] => columnName is nameof(RepeatCount) or nameof(RepeatCountText)
        && (!TryParseRepeatCount(_repeatCountText, out var value) || value is < 1 or > 10_000)
            ? "分组重复次数必须是 1..10000 的整数。" : string.Empty;

    public ObservableCollection<SequenceStep> Steps { get; }

    internal SequenceGroupSnapshot CreateSnapshot()
    {
        if (!TryParseRepeatCount(_repeatCountText, out var repeatCount) || repeatCount is < 1 or > 10_000)
            throw new InvalidOperationException(this[nameof(RepeatCountText)]);
        return new SequenceGroupSnapshot(Name, repeatCount, Steps.Select(step => step.CreateSnapshot()).ToImmutableArray());
    }

    internal OutputSequenceGroup Clone()
    {
        var clone = new OutputSequenceGroup { Name = Name, RepeatCountText = RepeatCountText };
        foreach (var step in Steps) clone.Steps.Add(step.Clone());
        return clone;
    }

    private static bool TryParseRepeatCount(string text, out int value) =>
        int.TryParse(text, NumberStyles.Integer, CultureInfo.CurrentCulture, out value)
        || int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out value);
}


public sealed record AutomationEvent(DateTimeOffset Timestamp, string Level, string Message)
{
    public string TimeText => Timestamp.ToLocalTime().ToString("HH:mm:ss.fff");
}

public interface ISequenceProgram
{
    ObservableCollection<OutputSequenceGroup> Groups { get; }

    /// <summary>Total number of authored steps across groups, without repetitions.</summary>
    int StepCount { get; }

    bool Loop { get; set; }

    int LoopCount { get; set; }

    bool OutputOffAtEnd { get; set; }

    ICommand AddGroupCommand { get; }

    /// <summary>Parameter: OutputSequenceGroup.</summary>
    ICommand RemoveGroupCommand { get; }

    /// <summary>Parameter: OutputSequenceGroup.</summary>
    ICommand MoveGroupUpCommand { get; }

    /// <summary>Parameter: OutputSequenceGroup.</summary>
    ICommand MoveGroupDownCommand { get; }

    /// <summary>Parameter: OutputSequenceGroup.</summary>
    ICommand DuplicateGroupCommand { get; }

    /// <summary>Parameter: OutputSequenceGroup, or null to append to the last group.</summary>
    ICommand AddStepCommand { get; }

    /// <summary>Parameter: SequenceStep.</summary>
    ICommand RemoveStepCommand { get; }

    /// <summary>Parameter: SequenceStep; moves within its group.</summary>
    ICommand MoveStepUpCommand { get; }

    /// <summary>Parameter: SequenceStep; moves within its group.</summary>
    ICommand MoveStepDownCommand { get; }

    /// <summary>Parameter: SequenceStep.</summary>
    ICommand DuplicateStepCommand { get; }

    ICommand LoadExampleCommand { get; }

    ICommand SaveCommand { get; }

    ICommand LoadCommand { get; }
}

public interface ISweepProgram
{
    SweepTarget Target { get; set; }

    double Start { get; set; }

    double Stop { get; set; }

    double Step { get; set; }

    double DwellSeconds { get; set; }

    bool OutputOffAtEnd { get; set; }
}

public interface ITimerProgram
{
    double TotalSeconds { get; set; }

    bool OutputOffAtEnd { get; set; }
}

public interface IAutomationEngine
{
    bool IsRunning { get; }

    /// <summary>0..1 across the whole run.</summary>
    double Progress { get; }

    string StatusText { get; }

    string? CurrentStepText { get; }

    ISequenceProgram Sequence { get; }

    ISweepProgram Sweep { get; }

    ITimerProgram Timer { get; }

    ICommand RunSequenceCommand { get; }

    ICommand RunSweepCommand { get; }

    ICommand RunTimerCommand { get; }

    ICommand StopCommand { get; }

    event Action<AutomationEvent>? Event;
}
