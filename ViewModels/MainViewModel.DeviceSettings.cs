using System.Globalization;
using System.Windows.Input;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel
{
    private IDp200Session? _settingsSource;
    private object? _settingsAcquisition;
    private bool _hardwareBusy, _initialReadAttempted;
    internal bool HardwarePanelVisible { get; set; }
    private readonly GroupDraft?[] _groupDrafts = new GroupDraft?[10];
    private Dp200DeviceSettings? _deviceSettings;
    private Dp200DevicePresets? _devicePresets;
    private string _settingsStatus = "连接 DP200 后读取设备参数";
    private int _hardwareGroup = -1;
    private string _ovp = "", _ocp = "", _opp = "", _otp = "";
    private int _brightness = -1, _screenOff = -1, _volume = -1;
    private bool _reverse, _autoOutput, _panelLock;
    private string _groupVoltage = "", _groupCurrent = "";
    public bool AutoOutput { get => _autoOutput; set => SetProperty(ref _autoOutput, value); }
    public bool LockPanel { get => _panelLock; set => SetProperty(ref _panelLock, value); }
    public string GroupVoltage { get => _groupVoltage; set => SetProperty(ref _groupVoltage, value); }
    public string GroupCurrent { get => _groupCurrent; set => SetProperty(ref _groupCurrent, value); }

    public ICommand ReadHardwareCommand { get; private set; } = null!;
    public ICommand SaveHardwareCommand { get; private set; } = null!;
    public ICommand ResetHardwareDraftCommand { get; private set; } = null!;
    public string SettingsStatus { get => _settingsStatus; private set => SetProperty(ref _settingsStatus, value); }
    public string HardwareOvp { get => _ovp; set => SetProperty(ref _ovp, value); }
    public string HardwareOcp { get => _ocp; set => SetProperty(ref _ocp, value); }
    public string HardwareOpp { get => _opp; set => SetProperty(ref _opp, value); }
    public string HardwareOtp { get => _otp; set => SetProperty(ref _otp, value); }
    public bool ReverseProtection { get => _reverse; set => SetProperty(ref _reverse, value); }
    public int BrightnessIndex { get => _brightness; set => SetProperty(ref _brightness, value); }
    public int ScreenOffIndex { get => _screenOff; set => SetProperty(ref _screenOff, value); }
    public int VolumeIndex { get => _volume; set => SetProperty(ref _volume, value); }
    public static string[] BrightnessOptions { get; } = Enumerable.Range(2, 19).Select(n => $"{n * 5}%").ToArray();
    public static string[] ScreenOffOptions { get; } = ["不暗屏", "30 秒", "1 分钟", "5 分钟", "10 分钟", "30 分钟", "60 分钟"];
    public static string[] VolumeOptions { get; } = ["关闭", "低", "中", "高"];
    public static string[] HardwareGroups { get; } = Enumerable.Range(0, 10).Select(n => $"M{n}").ToArray();
    public int HardwareGroup
    {
        get => _hardwareGroup;
        set
        {
            if (value is < -1 or > 9 || value == _hardwareGroup) return;
            StoreGroupDraft();
            SetProperty(ref _hardwareGroup, value);
            LoadGroup();
        }
    }
    public string GroupSetpoints => _devicePresets?.ActiveIndex is int active
        ? $"当前 M{active} · {(HardwareGroup == active ? "活动组电压电流只读" : "浏览或保存不会切换输出组")}"
        : GroupsRead ? "活动组未知 · 预设电压电流只读" : "等待设备预设读数";
    public bool CanEditGroupValues => CanEditGroup && _devicePresets?.ActiveIndex is int active && HardwareGroup != active;
    private Dp200DevicePreset? CurrentGroup => _devicePresets != null && HardwareGroup is >= 0 and < 10
        ? _devicePresets.Groups[HardwareGroup] : null;
    public bool SettingsRead => _deviceSettings != null;
    public bool GroupsRead => _devicePresets != null;
    public bool CanEditHardware => SettingsRead && CurrentAcquisition;
    public bool CanViewGroups => GroupsRead && CurrentAcquisition;
    public bool CanEditGroup => CanViewGroups && CurrentGroup != null;
    public string ProtectionHint
    {
        get
        {
            if (!CurrentAcquisition) return "连接并采集后自动读取，不会自动下发。";
            if (FaultText != null) return "设备保护中 · 可以读取和编辑草稿，暂不能保存。";
            if (!_hardwareBusy && _settingsSource is { } source &&
                (SettingsRead && !source.IsCurrentSnapshot(_deviceSettings) || GroupsRead && !source.IsCurrentSnapshot(_devicePresets)))
                return "部分设备读数已失效 · 草稿已保留，请重新读取后核对。";
            return OutputOn ? "输出开启 · 可编辑草稿并保存显示与声音。其他设置需输出关闭后手动保存。"
                : "自动化期间也可分项保存。编辑或切组不会下发。";
        }
    }

    private IDp200Session? HardwareSource => !IsReplaying && _session is IDp200Session
        { IsConnected: true, Info.Model: "DP200", MeasurementIdentity: not null, LiveReading.Meter: not null } ble &&
        ReferenceEquals(TelemetrySource, ble) ? ble : null;
    private bool CurrentAcquisition => HardwareSource is { } source && ReferenceEquals(source, _settingsSource) &&
        ReferenceEquals(source.MeasurementIdentity, _settingsAcquisition);
    private bool CanAccessHardware() => CurrentAcquisition && !IsBusy && !_sending && !_hardwareBusy;
    private bool CanSaveHardware(object? section)
    {
        if (!CanAccessHardware() || HardwareSource is not { FaultText: null, LiveReading.ProtectionCode: 0 } source || FaultText != null)
            return false;
        if (section is not "display" && (OutputOn || source.OutputEnabled || source.LiveReading?.Meter?.OutputOn != false)) return false;
        return section switch
        {
            "group" => CanEditGroup && source.IsCurrentSnapshot(_devicePresets),
            "protection" or "startup" or "panel" or "display" => source.IsCurrentSnapshot(_deviceSettings),
            _ => false
        };
    }

    private void InitHardwareCommands()
    {
        ReadHardwareCommand = CreateAsyncCommand(ReadHardwareAsync, () => !_apiUiOperationScheduler.IsBusy && CanAccessHardware());
        SaveHardwareCommand = CreateAsyncCommand(SaveHardwareAsync, section => !_apiUiOperationScheduler.IsBusy && CanSaveHardware(section));
        ResetHardwareDraftCommand = new RelayCommand(ResetHardwareDraft, () => !_hardwareBusy && (CanEditHardware || CanEditGroup));
    }

    // The UI/API scheduler already owns the session. Do not recursively acquire it
    // or lock the entire dashboard while waiting for an automation step to finish.
    internal async Task<T> RunHardwareOperationAsync<T>(Func<Task<T>> action)
    {
        if (_hardwareBusy) throw new OperationBusyException();
        _hardwareBusy = true;
        try
        {
            SyncOutputPanel();
            NotifyHardware();
            return await action();
        }
        finally
        {
            _hardwareBusy = false;
            SyncOutputPanel();
            NotifyHardware();
        }
    }

    private void TryInitialHardwareRead()
    {
        if (!HardwarePanelVisible || _initialReadAttempted || !ReadHardwareCommand.CanExecute(null)) return;
        ReadHardwareCommand.Execute(null);
    }

    private void NotifyHardware()
    {
        OnPropertyChanged(nameof(SettingsRead));
        OnPropertyChanged(nameof(GroupsRead));
        OnPropertyChanged(nameof(CanEditHardware));
        OnPropertyChanged(nameof(CanViewGroups));
        OnPropertyChanged(nameof(CanEditGroup));
        OnPropertyChanged(nameof(CanEditGroupValues));
        OnPropertyChanged(nameof(GroupSetpoints));
        OnPropertyChanged(nameof(ProtectionHint));
        CommandManager.InvalidateRequerySuggested();
    }

    private void SyncHardwareSource()
    {
        var source = HardwareSource;
        var acquisition = source?.MeasurementIdentity;
        if (ReferenceEquals(source, _settingsSource) && ReferenceEquals(acquisition, _settingsAcquisition)) return;
        _settingsSource = source;
        _settingsAcquisition = acquisition;
        _initialReadAttempted = false;
        _deviceSettings = null;
        _devicePresets = null;
        Array.Clear(_groupDrafts);
        HardwareGroup = -1;
        HardwareOpp = HardwareOtp = "";
        ReverseProtection = AutoOutput = LockPanel = false;
        BrightnessIndex = ScreenOffIndex = VolumeIndex = -1;
        SettingsStatus = source == null ? "连接 DP200 后读取设备参数" : "等待首次读取 · 不会自动下发";
        NotifyHardware();
    }

    private sealed record GroupDraft(string Voltage, string Current, string Ovp, string Ocp)
    {
        private static string Milli(int value) => (value / 1000m).ToString("F3", CultureInfo.InvariantCulture);
        internal static GroupDraft From(Dp200DevicePreset row) => new(Milli(row.SetMillivolts), Milli(row.SetMilliamps),
            Milli(row.OvpMillivolts), Milli(row.OcpMilliamps));

        internal GroupDraft Merge(GroupDraft previous, GroupDraft next) => new(
            Voltage == previous.Voltage ? next.Voltage : Voltage, Current == previous.Current ? next.Current : Current,
            Ovp == previous.Ovp ? next.Ovp : Ovp, Ocp == previous.Ocp ? next.Ocp : Ocp);
    }

    private void StoreGroupDraft()
    {
        if (CurrentGroup is not { } row) return;
        var original = _groupDrafts[row.Index] ?? GroupDraft.From(row);
        _groupDrafts[row.Index] = new(CanEditGroupValues ? GroupVoltage : original.Voltage,
            CanEditGroupValues ? GroupCurrent : original.Current, HardwareOvp, HardwareOcp);
    }

    private void LoadGroup()
    {
        var actual = CurrentGroup is { } row ? GroupDraft.From(row) : null;
        var draft = actual == null ? null : _groupDrafts[HardwareGroup] ?? actual;
        // If the panel activated a previously edited group, retain its draft but
        // never display a pending V/I as the active group's read-only values.
        var values = CanEditGroupValues ? draft : actual;
        GroupVoltage = values?.Voltage ?? "";
        GroupCurrent = values?.Current ?? "";
        HardwareOvp = draft?.Ovp ?? "";
        HardwareOcp = draft?.Ocp ?? "";
        NotifyHardware();
    }

    internal void AcceptDevicePresets(IDp200Session source, Dp200DevicePresets presets)
    {
        if (HardwareSource != source || !source.IsCurrentSnapshot(presets)) return;
        SyncHardwareSource();
        StoreGroupDraft();
        if (_devicePresets is { } previous)
        {
            for (int i = 0; i < _groupDrafts.Length; i++)
                if (_groupDrafts[i] is { } draft)
                    _groupDrafts[i] = draft.Merge(GroupDraft.From(previous.Groups[i]), GroupDraft.From(presets.Groups[i]));
        }
        _devicePresets = presets;
        if (HardwareGroup < 0) HardwareGroup = presets.ActiveIndex ?? 0;
        else LoadGroup();
        SettingsStatus = "已同步设备预设 · 保留未保存的编辑";
    }

    private void LoadSystemDraft(Dp200DeviceSettings next, Dp200DeviceSettings? previous)
    {
        static string Power(Dp200DeviceSettings s) => (s.OverpowerDeciwatts / 10m).ToString("F1", CultureInfo.InvariantCulture);
        static string Heat(Dp200DeviceSettings s) => s.OverheatCelsius.ToString(CultureInfo.InvariantCulture);
        if (previous == null || HardwareOpp == Power(previous)) HardwareOpp = Power(next);
        if (previous == null || HardwareOtp == Heat(previous)) HardwareOtp = Heat(next);
        if (previous == null || ReverseProtection == previous.ReverseProtectionEnabled) ReverseProtection = next.ReverseProtectionEnabled;
        if (previous == null || AutoOutput == previous.AutoOutputEnabled) AutoOutput = next.AutoOutputEnabled;
        if (previous == null || LockPanel == previous.PanelLocked) LockPanel = next.PanelLocked;
        if (previous == null || BrightnessIndex == previous.BacklightLevel - 2) BrightnessIndex = next.BacklightLevel - 2;
        if (previous == null || VolumeIndex == previous.VolumeLevel) VolumeIndex = next.VolumeLevel;
        if (previous == null || ScreenOffIndex == previous.ScreenOffLevel) ScreenOffIndex = next.ScreenOffLevel;
    }

    private void ResetHardwareDraft()
    {
        if (_hardwareBusy || !CurrentAcquisition) return;
        if (_deviceSettings != null) LoadSystemDraft(_deviceSettings, null);
        if (CurrentGroup != null)
        {
            _groupDrafts[HardwareGroup] = null;
            LoadGroup();
        }
        SettingsStatus = "已还原为最近读数 · 未下发";
    }

    internal void AcceptDeviceSettings(IDp200Session source, Dp200DeviceSettings settings)
    {
        if (HardwareSource != source || !source.IsCurrentSnapshot(settings)) return;
        SyncHardwareSource();
        LoadSystemDraft(settings, _deviceSettings);
        _deviceSettings = settings;
        SettingsStatus = "已同步设备设置 · 保留未保存的编辑";
        NotifyHardware();
    }

    private async Task ReadHardwareAsync(object? _)
    {
        if (!CanAccessHardware() || HardwareSource is not { } source) return;
        var acquisition = _settingsAcquisition;
        _initialReadAttempted = true;
        await RunHardwareOperationAsync(async () =>
        {
            SettingsStatus = "正在读取设备设置和预设…";
            bool gotSettings = false;
            try
            {
                var settings = await _automation.ExecuteDeviceSettingsAsync(source, source.ReadDeviceSettingsAsync, _lifetime.Token);
                if (!ReferenceEquals(acquisition, source.MeasurementIdentity) || HardwareSource != source) return false;
                AcceptDeviceSettings(source, settings);
                gotSettings = true;
                SettingsStatus = "系统设置已读取 · 正在读取预设…";
                var presets = await _automation.ExecuteDeviceSettingsAsync(source, source.ReadDevicePresetsAsync, _lifetime.Token);
                if (!ReferenceEquals(acquisition, source.MeasurementIdentity) || HardwareSource != source) return false;
                AcceptDevicePresets(source, presets);
                SettingsStatus = "已读取设备设置和 10 组预设 · 保留未保存的编辑";
                return true;
            }
            catch (Exception ex)
            {
                if (HardwareSource == source && ReferenceEquals(acquisition, source.MeasurementIdentity))
                    SettingsStatus = (gotSettings ? "设置已读取，预设读取失败：" : "设备读取失败：") + ex.Message;
                return false;
            }
        });
    }

    internal static int ParseHardwareNumber(string text, int scale, int min, int max, string label)
    {
        if (!decimal.TryParse(text.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var d) ||
            d < (decimal)min / scale || d > (decimal)max / scale || decimal.Truncate(d * scale) != d * scale)
            throw new FormatException($"{label} 范围 {(decimal)min / scale}–{(decimal)max / scale}，步长 {1m / scale}");
        return (int)(d * scale);
    }

    private async Task SaveHardwareAsync(object? section)
    {
        if (!CanSaveHardware(section) || HardwareSource is not { } source) return;
        var acquisition = _settingsAcquisition;
        static int? Changed(int value, int original) => value == original ? null : value;
        var group = CurrentGroup;
        var index = HardwareGroup;
        var settings = _deviceSettings;
        var presets = _devicePresets;
        Dp200SettingsPatch? patch = null;
        int? ovp = null, ocp = null, mv = null, ma = null;
        try
        {
            if (section is "group" && group is { } g && presets != null)
            {
                if (CanEditGroupValues)
                {
                    mv = Changed(ParseHardwareNumber(GroupVoltage, 1000, 0, 30000, "预设电压 (V)"), g.SetMillivolts);
                    ma = Changed(ParseHardwareNumber(GroupCurrent, 1000, 0, 10000, "预设电流 (A)"), g.SetMilliamps);
                }
                // Do not resubmit the existing device-only OVP when editing another field.
                if (!decimal.TryParse(HardwareOvp.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var volts)
                    || volts != g.OvpMillivolts / 1000m)
                    ovp = ParseHardwareNumber(HardwareOvp, 1000, 0, 30000, "OVP (V)");
                ocp = Changed(ParseHardwareNumber(HardwareOcp, 1000, 0, 10000, "OCP (A)"), g.OcpMilliamps);
            }
            else if (section is "protection" && settings != null)
            {
                patch = new(OverpowerDeciwatts: Changed(ParseHardwareNumber(HardwareOpp, 10, 100, 2150, "OPP (W)"), settings.OverpowerDeciwatts),
                    OverheatCelsius: Changed(ParseHardwareNumber(HardwareOtp, 1, 50, 80, "OTP (°C)"), settings.OverheatCelsius),
                    ReverseProtectionEnabled: ReverseProtection == settings.ReverseProtectionEnabled ? null : ReverseProtection);
            }
            else if (section is "startup" && settings != null)
            {
                patch = new(AutoOutputEnabled: AutoOutput == settings.AutoOutputEnabled ? null : AutoOutput);
            }
            else if (section is "panel" && settings != null)
            {
                patch = new(PanelLocked: LockPanel == settings.PanelLocked ? null : LockPanel);
            }
            else if (section is "display" && settings != null && BrightnessIndex >= 0 && ScreenOffIndex >= 0 && VolumeIndex >= 0)
            {
                patch = new(BacklightLevel: Changed(BrightnessIndex + 2, settings.BacklightLevel),
                    ScreenOffLevel: Changed(ScreenOffIndex, settings.ScreenOffLevel), VolumeLevel: Changed(VolumeIndex, settings.VolumeLevel));
            }
            else return;
        }
        catch (FormatException ex) { SettingsStatus = ex.Message; return; }
        if (mv == null && ma == null && ovp == null && ocp == null && (patch == null || patch == new Dp200SettingsPatch()))
        {
            SettingsStatus = "本节参数未变化 · 未下发";
            return;
        }
        await RunHardwareOperationAsync(async () =>
        {
            SettingsStatus = "等待设备通道，写入后将回读核对…";
            try
            {
                // Capture the submitted patch and group, not the live editors. The user
                // may keep typing or switch groups while waiting for a program step.
                if (patch != null)
                {
                    var confirmed = await _automation.ExecuteDeviceSettingsAsync(source,
                        ct => source.WriteDeviceSettingsAsync(settings!, patch, ct), _lifetime.Token);
                    if (HardwareSource != source || !ReferenceEquals(acquisition, source.MeasurementIdentity)) return false;
                    _deviceSettings = confirmed;
                }
                else
                {
                    var confirmed = await _automation.ExecuteDeviceSettingsAsync(source,
                        ct => source.WriteDevicePresetAsync(presets!, index, mv, ma, ovp, ocp, ct), _lifetime.Token);
                    if (HardwareSource != source || !ReferenceEquals(acquisition, source.MeasurementIdentity)) return false;
                    StoreGroupDraft();
                    _devicePresets = confirmed;
                }
                SettingsStatus = section is "group" ? $"M{index} 已回读确认" : "本次提交的设备参数已回读确认";
                return true;
            }
            catch (Exception ex)
            {
                // BLE consumes the baseline on dispatch. Retain the last values for
                // merging drafts, but never use an invalid baseline for another write.
                if (HardwareSource == source && ReferenceEquals(acquisition, source.MeasurementIdentity))
                    SettingsStatus = "本次保存未确认，请重新读取 · " + ex.Message;
                return false;
            }
        });
    }
}
