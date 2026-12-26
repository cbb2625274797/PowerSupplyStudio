using System.Globalization;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel
{
    private int _meterIndex = 1, _waveIndex = 1;
    private bool _editing, _sending, _canSwitch, _canSet;
    private string _draftVoltage = "", _draftCurrent = "", _outputMessage = "等待设备读数";
    private Dp200Reply? _displayed;
    private Dp200Reply? _draftBase;
    private double _displayVoltage = double.NaN, _displayCurrent = double.NaN;

    public int MeterIndex
    {
        get => _meterIndex;
        set { if (value is >= 0 and <= 2 && SetProperty(ref _meterIndex, value)) UpdateRefresh(); }
    }
    public int WaveIndex
    {
        get => _waveIndex;
        set { if (value is >= 0 and <= 2 && SetProperty(ref _waveIndex, value)) UpdateRefresh(); }
    }
    private void UpdateRefresh()
    {
        if (_session is IDp200Session dp200)
            dp200.SetRefresh(WaveIndex switch { 0 => 10, 2 => 100, _ => 50 },
                MeterIndex switch { 0 => 0, 2 => 100, _ => 200 });
    }

    private bool _canRunAutomation, _canStopOutput;
    private string _automationHint = "请先连接并采集 DP200，或启动仿真";
    public bool CanRunAutomation { get => _canRunAutomation; private set => SetProperty(ref _canRunAutomation, value); }
    public bool CanStopOutput { get => _canStopOutput; private set => SetProperty(ref _canStopOutput, value); }
    public string AutomationHint { get => _automationHint; private set => SetProperty(ref _automationHint, value); }
    public bool CanSwitchOutput { get => _canSwitch; private set => SetProperty(ref _canSwitch, value); }
    public bool CanSetOutput { get => _canSet; private set => SetProperty(ref _canSet, value); }
    public string OutputMessage { get => _outputMessage; private set => SetProperty(ref _outputMessage, value); }
    public string DraftVoltage
    {
        get => _draftVoltage;
        set { if (SetProperty(ref _draftVoltage, value)) MarkDraft(); }
    }
    public string DraftCurrent
    {
        get => _draftCurrent;
        set { if (SetProperty(ref _draftCurrent, value)) MarkDraft(); }
    }
    private void MarkDraft()
    {
        if (!_editing) _draftBase = _displayed;
        _editing = true;
        OutputMessage = "待下发 · 开关不会应用编辑中的数值";
    }

    private void SyncOutputPanel(bool reset = false)
    {
        SyncHardwareSource();
        var ble = _session as IDp200Session;
        var live = !IsReplaying && ReferenceEquals(TelemetrySource, ble) ? ble?.LiveReading : null;
        bool simulated = !IsReplaying && IsSimulated && CanControl;
        bool ready = simulated || (live != null && ble!.CanEditOutput);
        bool idle = ready && !IsBusy && !_hardwareBusy && !_sending && !_automation.IsRunning;
        CanSetOutput = idle && _session?.FaultText == null;
        CanSwitchOutput = CanSetOutput || (idle && _session?.OutputEnabled == true);
        CanStopOutput = ready;
        CanRunAutomation = CanSetOutput;
        AutomationHint = IsReplaying ? "回放中，禁止控制" : !ready ? "请连接并采集 DP200，等待有效读数，或启动仿真"
            : _session?.FaultText is { } fault ? $"保护：{fault}，仅可关断"
            : _automation.IsRunning ? "程序执行中，手动设定已锁定" : !idle ? "设备操作中"
            : simulated ? "仿真 · 不影响实机" : "DP200 实机 · 序列可直接改变输出";
        if (_sending && !reset) return;
        if (reset || !ready)
        {
            _editing = false;
            _draftBase = null;
            OutputMessage = IsReplaying ? "回放中 · 禁止控制" : "等待设备有效读数";
        }
        _displayed = live;
        double v = simulated ? VoltageSetpoint : ready ? live!.SetMillivolts / 1000d : double.NaN;
        double a = simulated ? CurrentSetpoint : ready ? live!.SetMilliamps / 1000d : double.NaN;
        bool changed = !_displayVoltage.Equals(v) || !_displayCurrent.Equals(a);
        if (!reset && !changed && (ready || !_editing && _draftVoltage.Length == 0 && _draftCurrent.Length == 0)) return;
        if (_editing)
        {
            OutputMessage = $"面板已变更：{v:F3} V / {a:F3} A · 请重新读取";
            return;
        }
        _displayVoltage = v;
        _displayCurrent = a;
        SetProperty(ref _draftVoltage, ready ? v.ToString("F3", CultureInfo.InvariantCulture) : "", nameof(DraftVoltage));
        SetProperty(ref _draftCurrent, ready ? a.ToString("F3", CultureInfo.InvariantCulture) : "", nameof(DraftCurrent));
        if (ready) OutputMessage = simulated ? "仿真设定" : "已同步电源设定值";
    }

    public void ResetDraft() { if (!_sending) SyncOutputPanel(true); }

    private static bool TryMilli(string text, int max, out int result)
    {
        result = 0;
        if (!decimal.TryParse(text.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var n)
            || n < 0 || n > max || decimal.Round(n, 3) != n) return false;
        result = (int)(n * 1000);
        return true;
    }

    private async Task ApplyDraftAsync(object? parameter)
    {
        if (!CanSetOutput || IsReplaying) return;
        if (!TryMilli(DraftVoltage, 30, out int mv) || !TryMilli(DraftCurrent, 10, out int ma))
        {
            OutputMessage = "请输入 0–30 V、0–10 A，最多三位小数";
            return;
        }
        if (_session is IDp200Session ble)
            await SendEditAsync(ble, null, mv, ma);
        else if (_session is SimulatedSession)
        {
            VoltageSetpoint = mv / 1000d;
            CurrentSetpoint = ma / 1000d;
            await ApplySetpointsAsync(parameter);
            ResetDraft();
        }
    }

    private async Task<bool> SendEditAsync(IDp200Session ble, bool? enabled, int? mv = null, int? ma = null,
        bool throwOnError = false, bool allowBusy = false, CancellationToken cancellationToken = default)
    {
        var displayed = enabled == null ? _draftBase ?? _displayed : _displayed;
        if (_sending || IsBusy && !allowBusy || IsReplaying || displayed == null || !ReferenceEquals(TelemetrySource, ble))
            return false;
        _sending = true;
        SyncOutputPanel();
        OutputMessage = "正在核对电源状态…";
        var confirmed = false;
        try
        {
            Dp200Reply? result = null;
            await _automation.ExecuteManualAsync(ble, async token =>
            {
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(token, cancellationToken);
                result = await ble.EditOutputAsync(displayed, enabled, mv, ma, linked.Token).ConfigureAwait(false);
            }, allowFault: enabled == false);
            var reply = result ?? throw new InvalidOperationException("DP200 未返回读数。");
            if (!ReferenceEquals(_session, ble)) return false;
            OutputOn = reply.Meter!.Value.OutputOn;
            if (enabled == null) { _editing = false; _draftBase = null; }
            OutputMessage = enabled == null ? "设定已回读确认" : OutputOn ? "已确认开启输出" : "已确认关闭输出";
            AddLog("INFO", OutputMessage);
            confirmed = enabled is null
                ? reply.SetMillivolts == mv && reply.SetMilliamps == ma
                : reply.Meter.Value.OutputOn == enabled.Value;
            if (!confirmed && throwOnError)
                throw ApiRequestException.Conflict("operation_unconfirmed", "DP200 ACK/readback did not match the requested state.");
            return confirmed;
        }
        catch (Exception ex)
        {
            if (ReferenceEquals(_session, ble)) OutputMessage = ex.Message;
            AddLog("ERROR", $"DP200 控制失败：{ex.Message}");
            if (throwOnError) throw;
            return false;
        }
        finally
        {
            _sending = false;
            var message = OutputMessage;
            SyncOutputPanel();
            if (ReferenceEquals(_session, ble)) OutputMessage = message;
            OnPropertyChanged(nameof(OutputOn));
        }
    }
}
