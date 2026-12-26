using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

/// <summary>
/// Verified DP200 control and telemetry surface shared by the WinRT BLE path and
/// the native SDK USB HID/BLE path. Feature flags describe transport/protocol
/// capabilities; unsupported writes must fail before sending anything.
/// </summary>
public interface IDp200Session : IDeviceSession, IDp200AutomationChannel
{
    bool IsMeasuring { get; }

    Dp200Reply? LiveReading { get; }

    object? MeasurementIdentity { get; }

    bool IsCurrentSnapshot(object? value);

    Dp200DeviceDetails? DeviceDetails { get; }

    int DroppedSamples { get; }

    bool SupportsPresetSelection { get; }

    bool SupportsBluetoothName { get; }

    bool SupportsStatisticsClear { get; }

    bool SupportsFullDeviceDetails { get; }

    bool SupportsChannelState { get; }

    bool SupportsDroppedSamples { get; }

    event Action<TelemetrySample, int>? StatusSampleReceived;

    void SetRefresh(int waveHz, int meterInterval);

    Task<Dp200Reply> EditOutputAsync(Dp200Reply displayed, bool? enabled, int? voltage, int? current,
        CancellationToken cancellationToken = default);

    Task<Dp200Reply> ClearStatisticsAsync(CancellationToken cancellationToken = default);

    Task<Dp200DeviceSettings> ReadDeviceSettingsAsync(CancellationToken cancellationToken = default);

    Task<Dp200DeviceSettings> WriteDeviceSettingsAsync(Dp200DeviceSettings displayed, Dp200SettingsPatch patch,
        CancellationToken cancellationToken = default);

    Task<Dp200DevicePresets> ReadDevicePresetsAsync(CancellationToken cancellationToken = default);

    Task<Dp200DevicePresets> WriteDevicePresetAsync(Dp200DevicePresets displayed, int index,
        int? setMillivolts, int? setMilliamps, int? ovpMillivolts, int? ocpMilliamps,
        CancellationToken cancellationToken = default);

    Task<Dp200DevicePresets> SelectDevicePresetAsync(Dp200DevicePresets displayed, int index,
        CancellationToken cancellationToken = default);

    Task<string> ReadBluetoothNameAsync(CancellationToken cancellationToken = default);

    Task WriteBluetoothNameAsync(string name, CancellationToken cancellationToken = default);

    Task<Dp200DeviceDetails> ReadDeviceDetailsAsync(CancellationToken cancellationToken = default);
}
