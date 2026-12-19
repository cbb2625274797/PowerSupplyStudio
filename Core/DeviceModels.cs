namespace PowerSupplyStudio.Core;

public sealed record DeviceInfo(string Model, string Firmware, string Hardware, string Serial, string Transport)
{
    public static DeviceInfo Unknown(string transport) => new("未识别", "--", "--", "--", transport);
}

/// <summary>
/// Over-voltage / over-current / over-power protection limits. Mutable on
/// purpose: the UI edits the three values in place and binds two-way to them.
/// The three-argument constructor and <c>with</c> still work.
/// </summary>
public sealed record ProtectionLimits
{
    public ProtectionLimits()
    {
    }

    public ProtectionLimits(double ovp, double ocp, double opp)
    {
        Ovp = ovp;
        Ocp = ocp;
        Opp = opp;
    }

    public double Ovp { get; set; }

    public double Ocp { get; set; }

    public double Opp { get; set; }
}

public sealed class PresetGroup : ObservableObject
{
    private string _name = string.Empty;
    private double _voltage = 5.0;
    private double _current = 1.0;
    private bool _enabled;

    public int Index { get; init; }

    public string Name
    {
        get => _name;
        set => SetProperty(ref _name, value);
    }

    public double Voltage
    {
        get => _voltage;
        set => SetProperty(ref _voltage, value);
    }

    public double Current
    {
        get => _current;
        set => SetProperty(ref _current, value);
    }

    public bool Enabled
    {
        get => _enabled;
        set => SetProperty(ref _enabled, value);
    }
}

public sealed record RawFrameRecord(
    DateTimeOffset Timestamp,
    bool Outbound,
    string Endpoint,
    byte[] Data,
    string? Note = null)
{
    public string Hex => Convert.ToHexString(Data);

    public string TimeText => Timestamp.ToLocalTime().ToString("HH:mm:ss.fff");

    public string DirectionText => Outbound ? "TX" : "RX";
}

public sealed record LogEntry(DateTimeOffset Timestamp, string Level, string Message)
{
    public string TimeText => Timestamp.ToLocalTime().ToString("HH:mm:ss.fff");
}
