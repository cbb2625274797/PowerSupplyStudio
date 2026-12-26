using System.Diagnostics;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

public enum Dp200NativeTransport
{
    UsbHid,
    Ble
}

/// <summary>
/// DP200 session backed by the vendor AtkDpNative.dll. Supports USB HID and BLE
/// transports with the same verified safety rules as the WinRT BLE session.
/// All device calls are serialized through one gate; writes are never retried.
/// </summary>
public sealed class Dp200NativeSession : IDp200Session
{
    private const uint DeviceTimeoutMs = 10000;
    private static readonly ProtectionLimits DefaultLimits = new(31.0, 10.5, 205.0);

    private readonly object _stateGate = new();
    private readonly SemaphoreSlim _ioGate = new(1, 1);
    private readonly Dp200NativeTransport _transport;
    private readonly string _deviceKey;
    private readonly string _transportText;
    private readonly IAtkDpNativeApi _native;
    private ulong _handle;
    private volatile bool _connected, _measuring, _hasTelemetry, _output;
    private CancellationTokenSource? _monitorCts;
    private Task? _monitorTask;
    private volatile int _waveHz = 50, _meterInterval = 200;
    private int _monitorSettingsChanged;
    private volatile DeviceInfo _info;
    private volatile Dp200DeviceDetails? _details;
    private string? _sdkVersion;
    private Dp200Reply? _latestReply;
    private AtkDpRealtimeData? _latestRealtime;
    private long _latestReplyReceivedTick;
    private volatile OperatingMode _mode;
    private volatile string? _fault;
    private volatile string _statusText = "未连接";
    private Dp200DeviceSettings? _settingsSnapshot;
    private Dp200DevicePresets? _presetsSnapshot;
    private int _droppedSamples;
    private int _disposed;
    private DateTimeOffset _lastWaveTimestamp;
    private bool _hasWaveTimestamp;

    public Dp200NativeSession(Dp200NativeTransport transport, string deviceKey)
        : this(transport, deviceKey, null)
    {
    }

    internal Dp200NativeSession(Dp200NativeTransport transport, string deviceKey, IAtkDpNativeApi? native)
    {
        _transport = transport;
        _native = native ?? AtkDpNativeApi.Instance;
        _deviceKey = string.IsNullOrWhiteSpace(deviceKey)
            ? throw new ArgumentException("DP200 设备标识不能为空。", nameof(deviceKey)) : deviceKey;
        _transportText = transport == Dp200NativeTransport.UsbHid ? "USB HID" : "BLE";
        DisplayName = $"{_transportText} DP200";
        _info = DeviceInfo.Unknown(_transportText);
    }

    public string DisplayName { get; }
    public DeviceInfo Info => _info;
    public bool IsSimulated => false;
    public bool IsConnected => _connected;
    public bool CanControl => false;
    public bool HasTelemetry => _connected && _hasTelemetry && _latestReply is not null;
    public bool OutputEnabled => HasTelemetry && _output;
    public double VoltageSetpoint => double.NaN;
    public double CurrentSetpoint => double.NaN;
    public ProtectionLimits Limits => new(DefaultLimits.Ovp, DefaultLimits.Ocp, DefaultLimits.Opp);
    public OperatingMode Mode => HasTelemetry ? _mode : OperatingMode.Off;
    public string? FaultText => HasTelemetry ? _fault : null;
    public string StatusText => _statusText;
    public bool IsMeasuring => _measuring;
    public Dp200Reply? LiveReading => HasTelemetry ? _latestReply : null;
    public object? MeasurementIdentity => _monitorCts is { IsCancellationRequested: false } active ? active : null;
    public Dp200DeviceDetails? DeviceDetails => _details is { } details
        ? details with { ChannelState = _latestRealtime?.ChannelState, DroppedSamples = DroppedSamples }
        : null;
    public int DroppedSamples => Volatile.Read(ref _droppedSamples);
    public bool SupportsPresetSelection => true;
    public bool SupportsBluetoothName => true;
    public bool SupportsStatisticsClear => true;
    public bool SupportsFullDeviceDetails => true;
    public bool SupportsChannelState => true;
    public bool SupportsDroppedSamples => true;

    public bool IsCurrentSnapshot(object? value)
    {
        lock (_stateGate)
            return value != null && (ReferenceEquals(value, _settingsSnapshot) || ReferenceEquals(value, _presetsSnapshot));
    }

    public bool CanEditOutput => _connected && _measuring && Info.Model == "DP200" && LiveReading is { } value
        && Dp200Edit.ValidSettings(value) && DateTimeOffset.UtcNow - value.Meter!.Value.Timestamp < TimeSpan.FromSeconds(3);

    public event Action<TelemetrySample>? TelemetryReceived;
    public event Action<string, string>? LogMessage;
    public event Action? StateChanged;
#pragma warning disable CS0067 // Native SDK hides raw frames; diagnostics are unavailable on this transport.
    public event Action<RawFrameRecord>? RawFrame;
#pragma warning restore CS0067
    public event Action<TelemetrySample, int>? StatusSampleReceived;

    public async Task ConnectAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        AtkDpNativeSdk.EnsureSupported();
        cancellationToken.ThrowIfCancellationRequested();
        if (_connected) return;

        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (_connected) return;
            _handle = _transport == Dp200NativeTransport.UsbHid
                ? _native.OpenHid(_deviceKey, DeviceTimeoutMs)
                : _native.OpenBle(_deviceKey, DeviceTimeoutMs);
            _connected = true;
            _statusText = $"DP200 · {_transportText} 正在连接";
            _sdkVersion = TryGetSdkVersion();
        }
        catch
        {
            await CloseHandleCoreAsync().ConfigureAwait(false);
            throw;
        }
        finally { _ioGate.Release(); }

        try
        {
            var info = await RunOnHandleAsync("读取设备信息", h => _native.GetInfo(h, DeviceTimeoutMs), cancellationToken)
                .ConfigureAwait(false);
            ApplyDeviceInfo(info);
            var realtime = await RunOnHandleAsync("读取实时数据", h => _native.GetRealtime(h, DeviceTimeoutMs), cancellationToken)
                .ConfigureAwait(false);
            ApplyRealtime(realtime, "初始状态");
            var cts = new CancellationTokenSource();
            lock (_stateGate) { _monitorCts = cts; _measuring = true; _statusText = $"DP200 · {_transportText} 正在采集"; }
            await RunOnHandleAsync("启动后台监控", h =>
            {
                _native.MonitorStart(h, MonitorIntervalMs(), true, (uint)_waveHz, 4096);
                return 0;
            }, cancellationToken).ConfigureAwait(false);
            _monitorTask = Task.Run(() => MonitorLoopAsync(cts.Token), CancellationToken.None);
            Log("INFO", $"已连接 {DisplayName} · {_info.Firmware} · SDK {_sdkVersion ?? "未知"}。");
            StateChanged?.Invoke();
        }
        catch
        {
            await CleanupConnectionAsync().ConfigureAwait(false);
            throw;
        }
    }

    public async Task DisconnectAsync()
    {
        var cts = _monitorCts;
        lock (_stateGate) { _monitorCts = null; }
        try { cts?.Cancel(); } catch { }
        var monitor = _monitorTask;
        _monitorTask = null;
        if (monitor is not null)
        {
            try { await monitor.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); }
            catch { /* The connection is being torn down; close the handle below. */ }
        }
        await CloseHandleCoreAsync().ConfigureAwait(false);
        lock (_stateGate)
        {
            _connected = false;
            _measuring = false;
            _hasTelemetry = false;
            _latestReply = null;
            _latestRealtime = null;
            _latestReplyReceivedTick = 0;
            _settingsSnapshot = null;
            _presetsSnapshot = null;
            _fault = null;
            _fault = null;
            _output = false;
            _mode = OperatingMode.Off;
            _statusText = "未连接";
        }
        cts?.Dispose();
        StateChanged?.Invoke();
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        try { await DisconnectAsync().ConfigureAwait(false); } catch { }
        _ioGate.Dispose();
    }

    public Task SetOutputAsync(bool enabled, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("输出控制");

    public Task SetVoltageAsync(double volts, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("电压设定");

    public Task SetCurrentAsync(double amps, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("电流设定");

    public Task SetLimitsAsync(ProtectionLimits limits, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("保护限值设定");

    public Task SendRawAsync(ReadOnlyMemory<byte> frame, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("原始写入");

    private static Task RefuseControlAsync(string operation) =>
        Task.FromException(new NotSupportedException($"已拒绝{operation}：DP200 原生会话只接受专用事务接口。"));

    private async Task CleanupConnectionAsync()
    {
        var cts = _monitorCts;
        lock (_stateGate) { _monitorCts = null; _connected = false; _measuring = false; _hasTelemetry = false; _statusText = "连接失败"; }
        try { cts?.Cancel(); } catch { }
        cts?.Dispose();
        await CloseHandleCoreAsync().ConfigureAwait(false);
        StateChanged?.Invoke();
    }

    private async Task CloseHandleCoreAsync()
    {
        await _ioGate.WaitAsync().ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (_handle == 0) return;
            var handle = _handle;
            _handle = 0;
            try { _native.MonitorStop(handle); } catch { }
            try { _native.Close(handle); } catch { }
        }
        finally { _ioGate.Release(); }
    }

    private string? TryGetSdkVersion()
    {
        try { return _native.GetSdkVersion(); }
        catch { return null; }
    }

    private uint MonitorIntervalMs() => _meterInterval == 0 ? 200u : (uint)_meterInterval;

    public void SetRefresh(int waveHz, int meterInterval)
    {
        if (waveHz is not (10 or 50 or 100) || meterInterval is not (0 or 100 or 200))
            throw new ArgumentOutOfRangeException(nameof(waveHz));
        if (_waveHz == waveHz && _meterInterval == meterInterval) return;
        _waveHz = waveHz;
        _meterInterval = meterInterval;
        Interlocked.Exchange(ref _monitorSettingsChanged, 1);
    }

    private async Task MonitorLoopAsync(CancellationToken token)
    {
        var buffer = new AtkDpNativeSdk.AtkDpSampleBuffer(2048);
        try
        {
            while (!token.IsCancellationRequested)
            {
                try
                {
                    if (Interlocked.Exchange(ref _monitorSettingsChanged, 0) != 0)
                        await ReconfigureMonitorAsync(token).ConfigureAwait(false);
                    var result = await RunOnHandleAsync("读取后台监控", h => _native.MonitorRead(h, buffer), token)
                        .ConfigureAwait(false);
                    if (result.Dropped > 0)
                    {
                        var total = Interlocked.Add(ref _droppedSamples, checked((int)Math.Min(int.MaxValue - DroppedSamples, result.Dropped)));
                        Log("WARN", $"原生监控队列丢弃 {result.Dropped} 条样本（累计 {total}）。");
                    }
                    if (result.Samples.Length > 0)
                        await PublishSamplesAsync(result.Samples, token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { break; }
                catch (AtkDpNativeException ex) when (ex.Status == -4)
                {
                    MarkDisconnected("设备连接已断开");
                    break;
                }
                catch (Exception ex)
                {
                    Log("ERROR", $"原生监控失败：{ex.Message}");
                    lock (_stateGate)
                    {
                        _measuring = false;
                        _statusText = "DP200 · 原生监控已停止";
                    }
                    StateChanged?.Invoke();
                    break;
                }
                try { await Task.Delay(20, token).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
            }
        }
        finally { }
    }

    private async Task ReconfigureMonitorAsync(CancellationToken token)
    {
        await _ioGate.WaitAsync(token).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0) return;
            try { _native.MonitorStop(_handle); } catch { }
            _native.MonitorStart(_handle, MonitorIntervalMs(), true, (uint)_waveHz, 4096);
        }
        finally { _ioGate.Release(); }
    }

    private async Task PublishSamplesAsync(AtkDpMonitorSample[] samples, CancellationToken token)
    {
        var statusEvents = new List<(TelemetrySample Meter, int Code)>();
        foreach (var sample in samples)
        {
            if (sample.Kind != 1) continue;
            var reply = ApplyRealtime(sample.Realtime, "实时状态");
            if (reply?.Meter is { } meter) statusEvents.Add((meter, reply.ProtectionCode));
        }

        var points = new List<TelemetrySample>();
        var waveform = samples.Where(sample => sample.Kind == 2).ToArray();
        if (waveform.Length > 0 && _latestRealtime is { } realtime)
        {
            var now = DateTimeOffset.UtcNow;
            var intervalMs = Math.Max(1u, waveform[0].IntervalMs);
            var interval = TimeSpan.FromMilliseconds(intervalMs);
            var start = now - TimeSpan.FromMilliseconds((waveform.Length - 1) * intervalMs);
            if (_hasWaveTimestamp && start <= _lastWaveTimestamp) start = _lastWaveTimestamp + interval;
            var metadata = BuildMeter(realtime, start);
            for (int i = 0; i < waveform.Length; i++)
            {
                var current = waveform[i];
                var timestamp = start.AddTicks(interval.Ticks * i);
                var voltage = current.VoltageMv / 1000d;
                var amperes = current.CurrentMa / 1000d;
                points.Add(metadata with { Timestamp = timestamp, Voltage = voltage, Current = amperes, Power = voltage * amperes });
            }
            _lastWaveTimestamp = points[^1].Timestamp;
            _hasWaveTimestamp = true;
        }

        await UiDispatcher.InvokeAsync(() =>
        {
            if (token.IsCancellationRequested || !HasTelemetry) return;
            foreach (var point in points) TelemetryReceived?.Invoke(point);
            foreach (var (meter, code) in statusEvents) StatusSampleReceived?.Invoke(meter, code);
        }).ConfigureAwait(false);
    }

    private Dp200Reply? ApplyRealtime(AtkDpRealtimeData data, string source)
    {
        var reply = SynthesizeReply(data);
        var meter = reply.Meter!.Value;
        var fault = Dp200Protection.Describe(reply.ProtectionCode);
        bool changed, protectionChanged;
        lock (_stateGate)
        {
            protectionChanged = (_hasTelemetry ? _fault : null) != fault;
            changed = !_hasTelemetry || _output != meter.OutputOn || _mode != meter.Mode || _fault != fault;
            _latestRealtime = data;
            _latestReply = reply;
            _latestReplyReceivedTick = Stopwatch.GetTimestamp();
            _hasTelemetry = true;
            _output = meter.OutputOn;
            _mode = meter.Mode;
            _fault = fault;
            _statusText = fault == null ? $"DP200 · {_transportText} 正在采集" : $"DP200 · {fault}";
        }
        if (protectionChanged)
        {
            if (fault == null) Log("INFO", "DP200 保护状态已解除。");
            else Log("ERROR", $"DP200 保护触发：{fault}（码 {reply.ProtectionCode}），输出{(meter.OutputOn ? "仍开启" : "已关闭")}。");
        }
        if (changed) StateChanged?.Invoke();
        return reply;
    }

    private Dp200Reply SynthesizeReply(AtkDpRealtimeData data)
    {
        var timestamp = data.TimestampUnixMs > 0
            ? DateTimeOffset.FromUnixTimeMilliseconds(data.TimestampUnixMs) : DateTimeOffset.UtcNow;
        var meter = BuildMeter(data, timestamp);
        var protection = data.ProtectionState <= byte.MaxValue ? (byte)data.ProtectionState : (byte)255;
        return new Dp200Reply(0x0A, _info, [], false)
        {
            Meter = meter,
            ProtectionCode = protection,
            MaxMillivolts = checked((int)Math.Min(data.MaxVoltageMv, int.MaxValue)),
            SetMillivolts = checked((int)Math.Min(data.SetVoltageMv, int.MaxValue)),
            SetMilliamps = checked((int)Math.Min(data.SetCurrentMa, int.MaxValue)),
            ChannelState = data.ChannelState,
            Details = _details
        };
    }

    private static TelemetrySample BuildMeter(AtkDpRealtimeData data, DateTimeOffset timestamp)
    {
        var voltage = data.VoltageMv / 1000d;
        var current = data.CurrentMa / 1000d;
        var mode = data.ProtectionState != 0 ? OperatingMode.Fault : data.OutputMode switch
        {
            1 => OperatingMode.Cv,
            2 => OperatingMode.Cc,
            _ => OperatingMode.Off
        };
        var outputOn = data.OutputMode is 1 or 2;
        return new TelemetrySample(timestamp, voltage, current, voltage * current,
            data.TemperatureDecicelsius / 10d, data.EnergyMwh / 1000d, data.CapacityMah / 1000d,
            outputOn, mode, data.WorkSeconds);
    }

    private void ApplyDeviceInfo(AtkDpInfoData info)
    {
        var serial = string.IsNullOrWhiteSpace(info.SerialNumber) ? "--" : info.SerialNumber.Trim();
        var details = new Dp200DeviceDetails("DP200", (int)info.DeviceType, (int)info.HardwareVersion,
            (int)info.FirmwareVersion, (int)info.FirmwareCount, (int)info.RunFlag, (int)info.Year,
            (int)info.Month, (int)info.Day, (int)info.BootVersion, (int)info.AppVersion, serial,
            _transportText, _sdkVersion, _latestRealtime?.ChannelState, DroppedSamples, true);
        _details = details;
        _info = new DeviceInfo("DP200", $"0x{info.FirmwareVersion:X}", $"0x{info.HardwareVersion:X}",
            serial, _transportText);
    }

    private void MarkDisconnected(string message)
    {
        lock (_stateGate)
        {
            _connected = false;
            _measuring = false;
            _hasTelemetry = false;
            _statusText = message;
            _fault = null;
            _latestReply = null;
        }
        try { _monitorCts?.Cancel(); } catch { }
        StateChanged?.Invoke();
    }

    private static Task HopOffUiThreadAsync() => SynchronizationContext.Current is null
        ? Task.CompletedTask
        : Task.Run(static () => { });

    private async Task<T> RunOnHandleAsync<T>(string operation, Func<ulong, T> action, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!_connected || _handle == 0) throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try { return action(_handle); }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    private async Task<T> WithHandleAsync<T>(string operation, Func<ulong, T> action, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!_connected || _handle == 0) throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try { return action(_handle); }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    private void Log(string level, string message) => LogMessage?.Invoke(level, message);

    private Dp200DeviceSettings MapSystem(AtkDpSystemData data) =>
        Dp200DeviceSettings.FromSdkValues((int)data.OverPowerDeciwatts, (int)data.OverheatCelsius,
            data.ReverseProtection == 1, (int)data.Backlight, (int)data.ScreenOffTime, (int)data.Volume,
            data.PanelLocked == 1, data.AutoOutput == 1, (int)(data.WirelessSignalStrength & 7));

    private static AtkDpSystemData ToSdkSystem(Dp200DeviceSettings target, AtkDpSystemData original) => new(
        (uint)target.OverpowerDeciwatts, (uint)target.OverheatCelsius, target.ReverseProtectionEnabled ? 1u : 0u,
        (uint)target.BacklightLevel, (uint)target.ScreenOffLevel, (uint)target.VolumeLevel,
        target.AutoOutputEnabled ? 1u : 0u, original.BodyTemperatureDecicelsius, target.PanelLocked ? 1u : 0u,
        original.WirelessSignalStrength);

    public async Task<Dp200DeviceDetails> ReadDeviceDetailsAsync(CancellationToken cancellationToken = default)
    {
        var info = await RunOnHandleAsync("读取设备信息", h => _native.GetInfo(h, DeviceTimeoutMs), cancellationToken)
            .ConfigureAwait(false);
        ApplyDeviceInfo(info);
        var realtime = await RunOnHandleAsync("读取实时数据", h => _native.GetRealtime(h, DeviceTimeoutMs), cancellationToken)
            .ConfigureAwait(false);
        ApplyRealtime(realtime, "读取设备信息");
        return DeviceDetails ?? throw new InvalidOperationException("设备信息尚未返回。");
    }

    public async Task<Dp200DeviceSettings> ReadDeviceSettingsAsync(CancellationToken cancellationToken = default)
    {
        var settings = await WithHandleAsync("读取系统设置",
            h => MapSystem(_native.GetSystem(h, DeviceTimeoutMs)), cancellationToken).ConfigureAwait(false);
        lock (_stateGate) _settingsSnapshot = settings;
        return settings;
    }

    public async Task<Dp200DeviceSettings> WriteDeviceSettingsAsync(Dp200DeviceSettings displayed,
        Dp200SettingsPatch patch, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(displayed);
        ArgumentNullException.ThrowIfNull(patch);
        var target = displayed.Apply(patch);
        if (!_connected || !_measuring || !HasTelemetry) throw new InvalidOperationException("DP200 原生采集尚未就绪。");
        if (!_connected || _handle == 0) throw new InvalidOperationException("DP200 原生连接尚未就绪。");
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0) throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try
            {
                var beforeMeter = _native.GetRealtime(_handle, DeviceTimeoutMs);
                if (beforeMeter.ProtectionState != 0 || FaultText != null)
                    throw new InvalidOperationException("设备处于保护状态，不能修改系统设置。");
                if (patch.RequiresOff && BuildMeter(beforeMeter, DateTimeOffset.UtcNow).OutputOn)
                    throw new InvalidOperationException("该设置需要先关闭输出。");
                var beforeRaw = _native.GetSystem(_handle, DeviceTimeoutMs);
                var before = MapSystem(beforeRaw);
                Dp200DeviceSettings? snapshot;
                lock (_stateGate) snapshot = _settingsSnapshot;
                if (!ReferenceEquals(displayed, snapshot) || !displayed.Matches(before))
                    throw new InvalidOperationException("请重新读取本次采集的设备设置后再修改。");
                if (before.Matches(target))
                {
                    lock (_stateGate) _settingsSnapshot = before;
                    return before;
                }
                _native.SetSystem(_handle, ToSdkSystem(target, beforeRaw), DeviceTimeoutMs);
                var after = MapSystem(_native.GetSystem(_handle, DeviceTimeoutMs));
                var final = _native.GetRealtime(_handle, DeviceTimeoutMs);
                if (!target.Matches(after) || final.ProtectionState != 0 || (patch.RequiresOff && BuildMeter(final, DateTimeOffset.UtcNow).OutputOn) ||
                    BuildMeter(final, DateTimeOffset.UtcNow).OutputOn != BuildMeter(beforeMeter, DateTimeOffset.UtcNow).OutputOn ||
                    final.SetVoltageMv != beforeMeter.SetVoltageMv || final.SetCurrentMa != beforeMeter.SetCurrentMa)
                    throw new InvalidOperationException("设置、输出或保护回读不符，未重发，请核对面板。");
                lock (_stateGate) _settingsSnapshot = after;
                ApplyRealtime(final, "设置回读");
                return after;
            }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    public async Task<Dp200DevicePresets> ReadDevicePresetsAsync(CancellationToken cancellationToken = default)
    {
        var presets = await WithHandleAsync("读取预设组", ReadPresetsCore, cancellationToken).ConfigureAwait(false);
        lock (_stateGate) _presetsSnapshot = presets;
        return presets;
    }

    private Dp200DevicePresets ReadPresetsCore(ulong handle)
    {
        var groups = new Dp200DevicePreset[10];
        int? active = null;
        for (uint index = 0; index < 10; index++)
        {
            var preset = _native.GetPreset(handle, index, DeviceTimeoutMs);
            if (preset.Enabled != 0)
            {
                if (active is not null) throw new InvalidOperationException("设备返回了多个活动预设组。");
                active = (int)index;
            }
            groups[index] = new Dp200DevicePreset((int)index, checked((int)preset.VoltageMv),
                checked((int)preset.CurrentMa), checked((int)preset.OvpMv), checked((int)preset.OcpMa));
        }
        return Dp200DevicePresets.FromGroups(active, groups);
    }

    public async Task<Dp200DevicePresets> WriteDevicePresetAsync(Dp200DevicePresets displayed, int index,
        int? setMillivolts, int? setMilliamps, int? ovpMillivolts, int? ocpMilliamps,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(displayed);
        var target = displayed.Apply(index, setMillivolts, setMilliamps, ovpMillivolts, ocpMilliamps);
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0 || !_measuring || !HasTelemetry)
                throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try
            {
                var meter = _native.GetRealtime(_handle, DeviceTimeoutMs);
                if (meter.ProtectionState != 0 || BuildMeter(meter, DateTimeOffset.UtcNow).OutputOn)
                    throw new InvalidOperationException("修改预设需要无故障且输出已关闭。");
                var before = ReadPresetsCore(_handle);
                Dp200DevicePresets? snapshot;
                lock (_stateGate) snapshot = _presetsSnapshot;
                if (!ReferenceEquals(displayed, snapshot) || !displayed.Matches(before))
                    throw new InvalidOperationException("请重新读取本次采集的预设组后再修改。");
                if (target.Matches(before))
                {
                    lock (_stateGate) _presetsSnapshot = before;
                    return before;
                }
                var row = target.Groups[index];
                _native.SetPreset(_handle, new AtkDpPresetData((uint)index, (uint)row.SetMillivolts,
                    (uint)row.SetMilliamps, (uint)row.OvpMillivolts, (uint)row.OcpMilliamps, 0), false, false, DeviceTimeoutMs);
                var after = ReadPresetsCore(_handle);
                if (!target.Matches(after)) throw new InvalidOperationException("预设组回读与指令不一致，未重发，请核对面板。");
                lock (_stateGate) _presetsSnapshot = after;
                return after;
            }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    public async Task<Dp200DevicePresets> SelectDevicePresetAsync(Dp200DevicePresets displayed, int index,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(displayed);
        if (index is < 0 or > 9) throw new ArgumentOutOfRangeException(nameof(index));
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0 || !_measuring || !HasTelemetry)
                throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try
            {
                var meter = _native.GetRealtime(_handle, DeviceTimeoutMs);
                if (meter.ProtectionState != 0 || BuildMeter(meter, DateTimeOffset.UtcNow).OutputOn)
                    throw new InvalidOperationException("启用预设组需要无故障且输出已关闭。");
                var before = ReadPresetsCore(_handle);
                Dp200DevicePresets? snapshot;
                lock (_stateGate) snapshot = _presetsSnapshot;
                if (!ReferenceEquals(displayed, snapshot) || !displayed.Matches(before))
                    throw new InvalidOperationException("请重新读取本次采集的预设组后再启用。");
                if (before.ActiveIndex == index)
                {
                    lock (_stateGate) _presetsSnapshot = before;
                    return before;
                }
                _native.SelectPreset(_handle, (uint)index, DeviceTimeoutMs);
                var after = ReadPresetsCore(_handle);
                var final = _native.GetRealtime(_handle, DeviceTimeoutMs);
                if (after.ActiveIndex != index || final.ProtectionState != 0 || BuildMeter(final, DateTimeOffset.UtcNow).OutputOn)
                    throw new InvalidOperationException("启用预设后回读未确认，请核对面板。");
                lock (_stateGate) _presetsSnapshot = after;
                ApplyRealtime(final, "预设启用");
                return after;
            }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    public async Task<Dp200Reply> ClearStatisticsAsync(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0 || !_measuring || !HasTelemetry)
                throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try
            {
                var before = _native.GetRealtime(_handle, DeviceTimeoutMs);
                var beforeMeter = BuildMeter(before, DateTimeOffset.UtcNow);
                if (before.ProtectionState != 0 || beforeMeter.OutputOn)
                    throw new InvalidOperationException("清除统计前需要无故障且输出已关闭。");
                _native.SetOutput(_handle, false, before.SetVoltageMv, before.SetCurrentMa, true, DeviceTimeoutMs);
                var after = _native.GetRealtime(_handle, DeviceTimeoutMs);
                var afterMeter = BuildMeter(after, DateTimeOffset.UtcNow);
                if (after.ProtectionState != 0 || afterMeter.OutputOn ||
                    after.SetVoltageMv != before.SetVoltageMv || after.SetCurrentMa != before.SetCurrentMa ||
                    afterMeter.WorkSeconds > beforeMeter.WorkSeconds || afterMeter.CapacityAh > beforeMeter.CapacityAh ||
                    afterMeter.EnergyWh > beforeMeter.EnergyWh)
                    throw new InvalidOperationException("清除统计回读未确认，请核对面板。");
                var reply = ApplyRealtime(after, "统计清零") ?? throw new InvalidOperationException("设备未返回实时数据。");
                return reply;
            }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    public async Task<string> ReadBluetoothNameAsync(CancellationToken cancellationToken = default)
    {
        var name = await WithHandleAsync("读取蓝牙名称", h => _native.GetBluetoothName(h, DeviceTimeoutMs), cancellationToken)
            .ConfigureAwait(false);
        return name;
    }

    public async Task WriteBluetoothNameAsync(string name, CancellationToken cancellationToken = default)
    {
        var normalized = NormalizeBluetoothName(name);
        cancellationToken.ThrowIfCancellationRequested();
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0) throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try
            {
                _native.SetBluetoothName(_handle, normalized, DeviceTimeoutMs);
                var readback = _native.GetBluetoothName(_handle, DeviceTimeoutMs);
                if (!StringComparer.Ordinal.Equals(readback, normalized))
                    throw new InvalidOperationException("蓝牙名称回读与写入值不一致，请重新读取并核对设备。");
            }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }

    private static string NormalizeBluetoothName(string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        var trimmed = name.Trim();
        if (trimmed.Length == 0 || trimmed.Length > 19 || trimmed.Any(character => character is < ' ' or > '~'))
            throw new ArgumentException("蓝牙名称须为 1–19 个可打印 ASCII 字符。", nameof(name));
        return trimmed;
    }

    public async Task<Dp200Reply> EditOutputAsync(Dp200Reply displayed, bool? enabled, int? voltage, int? current,
        CancellationToken cancellationToken = default)
    {
        if (enabled.HasValue ? voltage.HasValue || current.HasValue : !voltage.HasValue || !current.HasValue)
            throw new ArgumentException("输出切换和设定值修改不能混用。");
        return await ApplyEditCoreAsync(displayed, enabled, voltage, current, false, cancellationToken, null, null)
            .ConfigureAwait(false);
    }

    Task IDp200AutomationChannel.ApplyAutomationEditAsync(double? voltageVolts, double? currentAmps,
        bool? outputEnabled, CancellationToken cancellationToken, Action<long>? commandStarted,
        Action<Dp200AutomationTiming>? timing)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (voltageVolts is { } voltage && (!double.IsFinite(voltage) || voltage < 0 || voltage > 30
            || decimal.Round((decimal)voltage, 3) != (decimal)voltage))
            throw new ArgumentOutOfRangeException(nameof(voltageVolts));
        if (currentAmps is { } current && (!double.IsFinite(current) || current < 0 || current > 10
            || decimal.Round((decimal)current, 3) != (decimal)current))
            throw new ArgumentOutOfRangeException(nameof(currentAmps));
        var displayed = LiveReading ?? throw new InvalidOperationException("等待 DP200 有效读数。");
        var mv = voltageVolts is { } v ? checked((int)Math.Round(v * 1000, MidpointRounding.ToEven)) : (int?)null;
        var ma = currentAmps is { } a ? checked((int)Math.Round(a * 1000, MidpointRounding.ToEven)) : (int?)null;
        return ApplyEditCoreAsync(displayed, outputEnabled, mv, ma, true, cancellationToken, commandStarted, timing);
    }

    private async Task<Dp200Reply> ApplyEditCoreAsync(Dp200Reply displayed, bool? enabled, int? voltage, int? current,
        bool allowCombined, CancellationToken cancellationToken, Action<long>? commandStarted, Action<Dp200AutomationTiming>? timing)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!_connected || !_measuring || !HasTelemetry) throw new InvalidOperationException("等待 DP200 有效读数。");
        if (allowCombined && enabled is null && voltage is null && current is null)
            throw new ArgumentException("自动化编辑至少要包含一个目标值。");
        await _ioGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        await HopOffUiThreadAsync().ConfigureAwait(false);
        try
        {
            if (!_connected || _handle == 0) throw new InvalidOperationException("DP200 原生连接尚未就绪。");
            try
            {
                var beforeData = _native.GetRealtime(_handle, DeviceTimeoutMs);
                var before = SynthesizeReply(beforeData);
                if (!Dp200Edit.ValidSettings(before) || !Dp200Edit.ValidSettings(displayed))
                    throw new InvalidOperationException("设备设定值无效，未写入。");
                bool offOnly = enabled == false && voltage is null && current is null;
                if (!offOnly && (before.ProtectionCode != 0 || displayed.ProtectionCode != 0))
                    throw new InvalidOperationException("设备处于保护状态，只允许关闭输出。");
                if (!offOnly && (before.Meter!.Value.OutputOn != displayed.Meter!.Value.OutputOn ||
                    before.SetMillivolts != displayed.SetMillivolts || before.SetMilliamps != displayed.SetMilliamps))
                    throw new InvalidOperationException("面板设定已变化，未写入，请核对最新读数。");
                bool output = enabled ?? before.Meter!.Value.OutputOn;
                int mv = voltage ?? before.SetMillivolts, ma = current ?? before.SetMilliamps;
                if (mv > before.MaxMillivolts) throw new InvalidOperationException("超过设备当前电压上限。");
                if (output && (long)mv * ma > 200_000_000 && enabled != false)
                    throw new InvalidOperationException("电压与限流的乘积超过 200 W，请先降低设定。");
                var startedAt = Stopwatch.GetTimestamp();
                commandStarted?.Invoke(startedAt);
                var same = before.Meter!.Value.OutputOn == output && before.SetMillivolts == mv && before.SetMilliamps == ma;
                if (!same)
                {
                    _native.SetOutput(_handle, output, (uint)mv, (uint)ma, false, DeviceTimeoutMs);
                    var afterData = _native.GetRealtime(_handle, DeviceTimeoutMs);
                    var after = SynthesizeReply(afterData);
                    if (!Dp200Edit.ValidSettings(after) || after.Meter?.OutputOn != output ||
                        after.SetMillivolts != mv || after.SetMilliamps != ma || (!offOnly && after.ProtectionCode != 0))
                        throw new InvalidOperationException("设备回读与指令不一致，未重发，请核对面板。");
                    var reply = ApplyRealtime(afterData, "输出确认") ?? after;
                    timing?.Invoke(new Dp200AutomationTiming(null, "native-sdk", null, null, null, null, null, null,
                        null, null, null, TimeSpan.FromSeconds((Stopwatch.GetTimestamp() - startedAt) / (double)Stopwatch.Frequency)));
                    return reply;
                }
                var unchanged = ApplyRealtime(beforeData, "输出确认") ?? before;
                timing?.Invoke(new Dp200AutomationTiming(null, "native-sdk", null, null, null, null, null, null,
                    null, null, null, TimeSpan.FromSeconds((Stopwatch.GetTimestamp() - startedAt) / (double)Stopwatch.Frequency)));
                return unchanged;
            }
            catch (AtkDpNativeException ex) when (ex.Status == -4)
            {
                MarkDisconnected("设备连接已断开");
                throw new InvalidOperationException("DP200 设备连接已断开。", ex);
            }
        }
        finally { _ioGate.Release(); }
    }
}
