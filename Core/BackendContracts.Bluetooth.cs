// Backend contract. Owned by the UI side: the XAML binds to exactly these
// members. Implementations live in Bluetooth/, Automation/, Recording/,
// Storage/ and ViewModels/ and must not rename or remove anything here.

using System.Collections.ObjectModel;
using System.Windows.Input;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

public sealed record BleDeviceItem(
    ulong Address,
    string Name,
    short Rssi,
    DateTimeOffset LastSeenUtc)
{
    public string AddressText => Address.ToString("X12");

    public string DisplayName => string.IsNullOrWhiteSpace(Name) ? "未命名设备" : Name;

    public string SignalText => $"{Rssi} dBm";

    public string LastSeenText => LastSeenUtc.ToLocalTime().ToString("HH:mm:ss");
}

public sealed class GattServiceItem : ObservableObject
{
    public Guid Uuid { get; init; }

    public ushort Handle { get; init; }

    public string? Name { get; init; }

    public string UuidText => Uuid.ToString();

    public string DisplayName => string.IsNullOrWhiteSpace(Name) ? UuidText : $"{Name} · {UuidText}";
}

public sealed class GattCharacteristicItem : ObservableObject
{
    private bool _isSubscribed;
    private string? _lastValueHex;
    private string _writeHex = string.Empty;

    public Guid Uuid { get; init; }

    public ushort Handle { get; init; }

    public string? Name { get; init; }

    public string PropertiesText { get; init; } = string.Empty;

    public bool CanRead { get; init; }

    public bool CanWrite { get; init; }

    public bool CanNotify { get; init; }

    public string UuidText => Uuid.ToString();

    public string DisplayName => string.IsNullOrWhiteSpace(Name) ? UuidText : $"{Name} · {UuidText}";

    public bool IsSubscribed
    {
        get => _isSubscribed;
        set => SetProperty(ref _isSubscribed, value);
    }

    public string? LastValueHex
    {
        get => _lastValueHex;
        set => SetProperty(ref _lastValueHex, value);
    }

    /// <summary>Payload sent by the write command; hex, e.g. "A5 01 0A".</summary>
    public string WriteHex
    {
        get => _writeHex;
        set => SetProperty(ref _writeHex, value);
    }
}
