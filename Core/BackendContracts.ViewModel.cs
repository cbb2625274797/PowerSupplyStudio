// Backend contract — the surface the XAML binds to. Owned by the UI side.
// ViewModels/MainViewModel implements this. Add members here first, then bind.

using System.Collections.ObjectModel;
using System.Windows.Input;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.ViewModels;

public interface IMainViewModel
{
    // ---------- link ----------
    ObservableCollection<BleDeviceItem> Devices { get; }

    BleDeviceItem? SelectedDevice { get; set; }

    bool IsScanning { get; }

    bool IsBusy { get; }

    bool IsConnected { get; }

    bool IsSimulated { get; }

    bool CanControl { get; }

    bool CanRunAutomation { get; }

    bool CanStopOutput { get; }

    string AutomationHint { get; }

    bool HasTelemetry { get; }

    string StatusText { get; }

    string ConnectionStateText { get; }

    DeviceInfo DeviceInfo { get; }

    ICommand StartScanCommand { get; }

    ICommand StopScanCommand { get; }

    ICommand ConnectCommand { get; }

    ICommand DisconnectCommand { get; }

    ICommand StartSimulationCommand { get; }

    // ---------- telemetry ----------
    double Voltage { get; }

    double Current { get; }

    double Power { get; }

    double Temperature { get; }

    double EnergyWh { get; }

    double CapacityAh { get; }

    bool OutputOn { get; }

    string ModeText { get; }

    string? FaultText { get; }

    double SampleRateHz { get; }

    /// <summary>Recent history for the dashboard sparkline and statistics.</summary>
    TelemetryRing Ring { get; }

    /// <summary>Live session or the CSV player while replaying; null when idle.</summary>
    ITelemetrySource? TelemetrySource { get; }

    // ---------- control ----------
    double VoltageSetpoint { get; set; }

    double CurrentSetpoint { get; set; }

    ProtectionLimits Limits { get; set; }

    /// <summary>Parameter: bool — the requested output state.</summary>
    ICommand SetOutputCommand { get; }

    ICommand ApplySetpointsCommand { get; }

    ICommand ApplyLimitsCommand { get; }

    ICommand ClearFaultCommand { get; }

    ICommand EmergencyOffCommand { get; }

    // ---------- GATT / raw ----------
    ObservableCollection<GattServiceItem> Services { get; }

    ObservableCollection<GattCharacteristicItem> Characteristics { get; }

    GattServiceItem? SelectedService { get; set; }

    string RawHexInput { get; set; }

    ICommand RefreshServicesCommand { get; }

    /// <summary>Starts model verification and monitoring on an unlocked BLE session.</summary>
    ICommand StartDp200Command { get; }

    /// <summary>Parameter: GattCharacteristicItem.</summary>
    ICommand ReadCharacteristicCommand { get; }

    /// <summary>Parameter: GattCharacteristicItem — writes its WriteHex.</summary>
    ICommand WriteCharacteristicCommand { get; }

    /// <summary>Parameter: GattCharacteristicItem — toggles notify.</summary>
    ICommand ToggleSubscribeCommand { get; }

    /// <summary>Writes RawHexInput to the selected write characteristic.</summary>
    ICommand SendRawCommand { get; }

    /// <summary>
    /// False by default. While false every write to the device is refused, so the
    /// console can explore GATT without risking the supply. The UI flips this
    /// only on an explicit user action.
    /// </summary>
    bool RawWriteUnlocked { get; set; }

    ICommand ClearFramesCommand { get; }

    ObservableCollection<RawFrameRecord> Frames { get; }

    ObservableCollection<LogEntry> Logs { get; }

    ICommand ClearLogsCommand { get; }

    // ---------- automation ----------
    IAutomationEngine Automation { get; }

    /// <summary>Bounded stream of engine events, newest last (cap ~500).</summary>
    ObservableCollection<AutomationEvent> AutomationEvents { get; }

    ObservableCollection<PresetGroup> Presets { get; }

    /// <summary>Parameter: PresetGroup — loads its V/I into the setpoints and applies.</summary>
    ICommand ApplyPresetCommand { get; }

    ICommand SavePresetsCommand { get; }

    // ---------- recording / replay ----------
    bool IsRecording { get; }

    string? RecordingPath { get; }

    bool IsReplaying { get; }

    string? ReplayFileName { get; }

    ICommand StartRecordingCommand { get; }

    ICommand StopRecordingCommand { get; }

    ICommand LoadCsvCommand { get; }

    ICommand StopReplayCommand { get; }
}
