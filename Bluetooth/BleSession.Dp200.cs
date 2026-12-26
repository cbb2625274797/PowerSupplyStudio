using System.Diagnostics;
using System.Text.RegularExpressions;
using PowerSupplyStudio.Core;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.GenericAttributeProfile;

namespace PowerSupplyStudio.Bluetooth;

public sealed partial class BleSession
{
    // Observed on the target: FFF1 is bidirectional. Prefer the dedicated pair;
    // never try arbitrary writable characteristics if this handshake fails.
    private static readonly Guid DpService = new("0000fff0-0000-1000-8000-00805f9b34fb");
    private static readonly Guid DpRx = new("0000fff2-0000-1000-8000-00805f9b34fb");
    private static readonly Guid DpTx = new("0000fff3-0000-1000-8000-00805f9b34fb");
    private static readonly TimeSpan MonitorReadyTimeout = TimeSpan.FromSeconds(15);
    private volatile DeviceInfo _info = DeviceInfo.Unknown("BLE");
    private volatile Dp200DeviceDetails? _deviceDetails;
    private volatile Dp200Reply? _latestReply;
    private long _latestReplyReceivedTick;
    public TelemetrySample? Meter => HasTelemetry ? _latestReply?.Meter : null;
    public bool IsMeasuring => _measurement is not null;
    public Dp200DeviceDetails? DeviceDetails => _deviceDetails;
    public int DroppedSamples => 0;
    public bool SupportsPresetSelection => false;
    public bool SupportsBluetoothName => false;
    public bool SupportsStatisticsClear => true;
    public bool SupportsFullDeviceDetails => false;
    public bool SupportsChannelState => false;
    public bool SupportsDroppedSamples => false;
    private volatile bool _hasTelemetry, _output;
    private volatile OperatingMode _mode;
    private volatile string? _fault;
    private volatile CancellationTokenSource? _measurement;
    private string _measurementStage = "idle";

    private sealed class PeriodicQueryDeferredException : Exception
    {
        internal PeriodicQueryDeferredException() : base("周期查询让出 DP200 通道。") { }
    }

    private void EnsurePeriodicQueryCanDispatch()
    {
        if (Volatile.Read(ref _edit) is not null || Volatile.Read(ref _deviceRequest) is not null)
            throw new PeriodicQueryDeferredException();
    }

    // Give a just-completed automation caller a short chance to enqueue its next
    // edit before a due periodic read. This is an opportunity, not a wall-clock bound.
    private Task WaitForAutomationEditHandoffAsync(CancellationToken token)
    {
        if (Volatile.Read(ref _edit) is not null || Volatile.Read(ref _deviceRequest) is not null)
            return Task.CompletedTask;
        return Task.Delay(1, token);
    }

    internal static bool IsDp200Name(string name) =>
        Regex.IsMatch(name, @"^(?:ATK|ALIENTEK)?[ _-]*DP[ _-]?200(?!\d)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private bool MatchesDp200() => _device is not null && IsDp200Name(_device.Name)
        && _gattServices.Count(s => s.Uuid == DpService) == 1;

    private string ServiceSummary() => MatchesDp200() ? "发现 DP200 候选通道 · 待握手" :
        _gattServices.Count == 0 ? "已连接 · 未发现服务" : "已连接 · 通用 GATT";

    private void EnsureManualChannel()
    {
        if (_measurement is not null)
            throw new InvalidOperationException("请先取消解锁并停止 DP200 采集，再进行手动通信。");
    }

    private void CancelMeasurement()
    {
        lock (_stateGate)
        {
            _measurement?.Cancel();
            _hasTelemetry = false;
            _latestReplyReceivedTick = 0;
        }
    }

    public Task StartDp200Async(CancellationToken cancellationToken = default) =>
        StartMeasurementAsync(false, cancellationToken);

    // Explicit “connect and monitor” action: grant the transport latch only while
    // the dedicated channel owns it. Manual GATT writes stay locked throughout.
    // Do not report success until the identity handshake and first measurement are
    // both confirmed by the existing DP200 channel.
    internal async Task ConnectMonitorAsync(CancellationToken cancellationToken)
    {
        var ready = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            await StartMeasurementAsync(true, cancellationToken, ready).ConfigureAwait(false);
            await WaitForMonitorReadyAsync(ready.Task, cancellationToken, MonitorReadyTimeout).ConfigureAwait(false);
            if (!IsConnected || !IsMeasuring || !HasTelemetry || Info.Model != "DP200")
                throw new InvalidOperationException("DP200 身份或采集状态未保持，连接未确认。");
        }
        catch
        {
            ready.TrySetCanceled();
            CancelMeasurement();
            throw;
        }
    }

    private static async Task WaitForMonitorReadyAsync(Task readyTask, CancellationToken cancellationToken, TimeSpan timeout)
    {
        using var readyTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        readyTimeout.CancelAfter(timeout);
        try
        {
            await readyTask.WaitAsync(readyTimeout.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested
            && readyTimeout.IsCancellationRequested)
        {
            throw new TimeoutException($"DP200 采集在 {timeout.TotalSeconds:0} 秒内未收到有效遥测。");
        }
    }

    private async Task StartMeasurementAsync(bool monitorOnly, CancellationToken cancellationToken,
        TaskCompletionSource<bool>? ready = null)
    {
        await _connectionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            EnsureConnectedDevice();
            EnsureManualChannel();
            if (!monitorOnly) EnsureRawWriteUnlocked();
            if (!MatchesDp200()) throw new InvalidOperationException("设备名称或服务不符合 DP200，未发送查询。");
            if (_subscriptions.Count != 0) throw new InvalidOperationException("请先关闭手动订阅。");
            var service = _gattServices.Single(s => s.Uuid == DpService);
            using var setup = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            setup.CancelAfter(TimeSpan.FromSeconds(6));
            var result = await service.GetCharacteristicsAsync(BluetoothCacheMode.Uncached).AsTask(setup.Token).ConfigureAwait(false);
            if (result.Status != GattCommunicationStatus.Success)
                throw new InvalidOperationException(FormatGattFailure("读取 DP200 通道", result.Status));
            var rx = result.Characteristics.SingleOrDefault(c => c.Uuid == DpRx);
            var tx = result.Characteristics.SingleOrDefault(c => c.Uuid == DpTx);
            if (rx is null || tx is null || !rx.CharacteristicProperties.HasFlag(GattCharacteristicProperties.Notify)
                || !tx.CharacteristicProperties.HasFlag(GattCharacteristicProperties.WriteWithoutResponse))
                throw new InvalidOperationException("未找到专用通知和写入通道，未发送查询。");
            EnsureConnectedDevice();
            if (!monitorOnly) EnsureRawWriteUnlocked();
            cancellationToken.ThrowIfCancellationRequested();
            var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            lock (_stateGate)
            {
                _measurement = lifetime;
                if (monitorOnly) RawWriteUnlocked = true;
            }
            _info = DeviceInfo.Unknown("BLE");
            _deviceDetails = null;
            _statusText = "DP200 · 正在核对设备信息";
            RaiseStateChanged();
            _ = MeasureAsync(lifetime, rx, tx, monitorOnly, ready);
        }
        finally { _connectionGate.Release(); }
    }

    private bool UpdateMeasurementState(Dp200Reply reply, long receivedTick, CancellationToken token)
    {
        if (reply.Meter is not { } meter) return false;
        bool protectionChanged;
        string? fault = Dp200Protection.Describe(reply.ProtectionCode);
        lock (_stateGate)
        {
            token.ThrowIfCancellationRequested();
            if (!_isConnected || !_rawWriteUnlocked || _measurement is null) return false;
            protectionChanged = (_hasTelemetry ? _fault : null) != fault;
            _output = meter.OutputOn;
            _mode = meter.Mode;
            _fault = fault;
            _statusText = fault == null ? "DP200 · 正在采集" : $"DP200 · {fault}";
            _latestReply = reply;
            _latestReplyReceivedTick = receivedTick > 0 ? receivedTick : Stopwatch.GetTimestamp();
            _hasTelemetry = true;
        }
        if (protectionChanged)
        {
            if (fault == null) Log("INFO", "DP200 保护状态已解除。");
            else Log("ERROR", $"DP200 保护触发：{fault}（码 {reply.ProtectionCode}），输出{(meter.OutputOn ? "仍开启" : "已关闭")}。");
        }
        return true;
    }

    private async Task PublishMeasurementAsync(Dp200Reply reply, CancellationToken token,
        TaskCompletionSource<bool>? monitorReady = null, long receivedTick = 0)
    {
        if (reply.Meter is not { } meter) return;
        bool changed;
        lock (_stateGate)
        {
            token.ThrowIfCancellationRequested();
            if (!_isConnected || !_rawWriteUnlocked || _measurement is null) return;
            changed = !_hasTelemetry || _output != meter.OutputOn || _mode != meter.Mode || _fault != Dp200Protection.Describe(reply.ProtectionCode);
        }
        if (!UpdateMeasurementState(reply, receivedTick, token)) return;
        await UiDispatcher.InvokeAsync(() =>
        {
            if (token.IsCancellationRequested || !HasTelemetry) return;
            if (changed) RaiseStateChanged();
            if (reply.Command == 0x0A)
            {
                foreach (var point in reply.Samples)
                {
                    if (token.IsCancellationRequested || !HasTelemetry) return;
                    TelemetryReceived?.Invoke(point);
                }
            }
            if ((reply.Command is 0x04 or 0x0A) && !token.IsCancellationRequested && HasTelemetry)
                StatusSampleReceived?.Invoke(meter, reply.ProtectionCode);
        }).ConfigureAwait(false);
        if (!token.IsCancellationRequested && HasTelemetry && Info.Model == "DP200")
            monitorReady?.TrySetResult(true);
    }

    // DisconnectCoreAsync already owns this gate and never awaits the measurement
    // worker. Acquire it only outside _stateGate, and do not use the cancelled
    // measurement token: stop/fault must finish releasing the preference request.
    private async Task CleanupDp200MeasurementConnectionParametersAsync()
    {
        await _connectionGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await CleanupDp200ConnectionParametersAsync(_device).ConfigureAwait(false);
        }
        finally { _connectionGate.Release(); }
    }

    private async Task MeasureAsync(CancellationTokenSource lifetime, GattCharacteristic rx, GattCharacteristic tx,
        bool monitorOnly, TaskCompletionSource<bool>? monitorReady)
    {
        var token = lifetime.Token;
        var decoder = new Dp200Protocol();
        var endpoint = new GattCharacteristicItem { Uuid = DpTx, Handle = tx.AttributeHandle, CanWrite = true };
        TaskCompletionSource<(Dp200Reply Reply, long ReceivedTick)>? pending = null;
        byte expected = 0;
        bool listening = false;
        string reason = "DP200 · 已停止采集";
        string stage = "订阅通知";
        void SetStage(string value, bool updateReason = true)
        {
            if (updateReason) stage = value;
            Volatile.Write(ref _measurementStage, value switch
            {
                "波形查询" => "waveform",
                "仪表回读" => "meter",
                "输出确认" => "output",
                "空闲" => "idle",
                "设备设置" => "settings",
                _ when value.StartsWith("设备设置", StringComparison.Ordinal) => "settings",
                _ => "other"
            });
        }
        SetStage(stage);
        void Receive(GattCharacteristic sender, GattValueChangedEventArgs args)
        {
            if (token.IsCancellationRequested || !_rawWriteUnlocked || !_isConnected) return;
            try
            {
                var bytes = ReadBytes(args.CharacteristicValue);
                RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, false, "DP200 / FFF2", bytes));
                var wait = Volatile.Read(ref pending);
                if (wait is null) return;
                foreach (var reply in decoder.Feed(bytes))
                    if (reply.Command == expected)
                        wait.TrySetResult((reply, Stopwatch.GetTimestamp()));
            }
            catch (Exception ex) { Volatile.Read(ref pending)?.TrySetException(ex); }
        }
        async Task<(Dp200Reply Reply, long ReceivedTick)> QueryAsync(byte[] request, CancellationToken dispatch = default,
            Func<bool>? canDispatch = null, Action<long>? commandStarted = null,
            Action<long, long>? writeValueTiming = null, Action<long, long>? notificationTiming = null,
            bool fencePeriodicDispatch = false)
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
            limit.CancelAfter(TimeSpan.FromSeconds(3));
            var response = new TaskCompletionSource<(Dp200Reply Reply, long ReceivedTick)>(TaskCreationOptions.RunContinuationsAsynchronously);
            try
            {
                await _connectionGate.WaitAsync(limit.Token).ConfigureAwait(false);
                long writeCompletedAt = 0;
                try
                {
                    EnsureConnectedDevice();
                    EnsureRawWriteUnlocked();
                    limit.Token.ThrowIfCancellationRequested();
                    dispatch.ThrowIfCancellationRequested();
                    if (canDispatch is not null && !canDispatch())
                        throw new Dp200Edit.CachedPreReadExpiredException();
                    if (fencePeriodicDispatch) EnsurePeriodicQueryCanDispatch();
                    Action? beforeDispatch = canDispatch is null && !fencePeriodicDispatch ? null : () =>
                    {
                        if (canDispatch is not null && !canDispatch())
                            throw new Dp200Edit.CachedPreReadExpiredException();
                        if (fencePeriodicDispatch) EnsurePeriodicQueryCanDispatch();
                    };
                    expected = request[3];
                    Volatile.Write(ref pending, response);
                    Action<long, long>? observedWriteTiming = writeValueTiming is null && notificationTiming is null
                        ? null
                        : (startedAt, completedAt) =>
                        {
                            writeCompletedAt = completedAt;
                            try { writeValueTiming?.Invoke(startedAt, completedAt); }
                            catch { }
                        };
                    await WriteCharacteristicCoreAsync(tx, endpoint, request, limit.Token,
                        beforeDispatch, commandStarted, observedWriteTiming,
                        dispatchGate: fencePeriodicDispatch ? _stateGate : null).ConfigureAwait(false);
                }
                finally { _connectionGate.Release(); }
                var result = await response.Task.WaitAsync(limit.Token).ConfigureAwait(false);
                if (notificationTiming is not null)
                {
                    try { notificationTiming(writeCompletedAt, result.ReceivedTick); }
                    catch { }
                }
                return result;
            }
            finally { Volatile.Write(ref pending, null); }
        }
        try
        {
            // StartDp200Async owns the connection gate until this worker is queued.
            await _connectionGate.WaitAsync(token).ConfigureAwait(false);
            try
            {
                EnsureConnectedDevice();
                rx.ValueChanged += Receive;
                listening = true;
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(token);
                limit.CancelAfter(TimeSpan.FromSeconds(3));
                EnsureRawWriteUnlocked();
                token.ThrowIfCancellationRequested();
                var status = await rx.WriteClientCharacteristicConfigurationDescriptorAsync(
                    GattClientCharacteristicConfigurationDescriptorValue.Notify).AsTask(limit.Token).ConfigureAwait(false);
                if (status != GattCommunicationStatus.Success)
                    throw new InvalidOperationException(FormatGattFailure("订阅 DP200", status));
            }
            finally { _connectionGate.Release(); }

            SetStage("型号握手");
            var identity = (await QueryAsync(Dp200Protocol.DeviceQuery()).ConfigureAwait(false)).Reply;
            lock (_stateGate)
            {
                token.ThrowIfCancellationRequested();
                _info = identity.Info ?? throw new InvalidOperationException("设备未返回型号。");
                _deviceDetails = identity.Details;
                if (_info.Model != "DP200") throw new InvalidOperationException("设备型号未确认，未开始 DP200 采集。");
                if (identity.IsBootloader) { reason = "DP200 · BOOT 模式，已停止查询"; return; }
                _statusText = "DP200 · 型号已确认，等待首帧";
            }
            RaiseStateChanged();
            await ApplyDp200ThroughputPreferenceAsync(token).ConfigureAwait(false);
            long lastWave = 0, lastMeter = 0;
            int lastRate = 0;
            bool meterAvailable = true;
            async Task<Dp200Reply> ReadMeterAsync(Action<long, long>? queryTiming = null,
                Action<long, long>? publishTiming = null, bool fencePeriodicDispatch = false, bool notifyUi = true)
            {
                SetStage("仪表回读");
                lastMeter = Environment.TickCount64;
                var queryStartedAt = queryTiming is null ? 0 : Stopwatch.GetTimestamp();
                Dp200Reply result;
                long receivedTick;
                try
                {
                    (result, receivedTick) = await QueryAsync(Dp200Protocol.MeterQuery(),
                        fencePeriodicDispatch: fencePeriodicDispatch).ConfigureAwait(false);
                }
                finally
                {
                    if (queryTiming is not null)
                    {
                        try { queryTiming(queryStartedAt, Stopwatch.GetTimestamp()); }
                        catch { }
                    }
                }
                var publishStartedAt = notifyUi && publishTiming is not null ? Stopwatch.GetTimestamp() : 0;
                try
                {
                    if (notifyUi) await PublishMeasurementAsync(result, token, monitorReady, receivedTick).ConfigureAwait(false);
                    else UpdateMeasurementState(result, receivedTick, token);
                }
                finally
                {
                    if (notifyUi && publishTiming is not null)
                    {
                        try { publishTiming(publishStartedAt, Stopwatch.GetTimestamp()); }
                        catch { }
                    }
                }
                return result;
            }
            while (true)
            {
                token.ThrowIfCancellationRequested();
                SetStage("空闲", updateReason: false);
                if (Volatile.Read(ref _deviceRequest) != null)
                {
                    async Task<Dp200Reply> ExchangeSettingsAsync(byte[] frame, CancellationToken dispatch)
                    {
                            SetStage($"设备设置 0x{frame[3]:X2}");
                        return (await QueryAsync(frame, dispatch).ConfigureAwait(false)).Reply;
                    }
                    await ProcessDeviceRequestAsync(ExchangeSettingsAsync, () => ReadMeterAsync(notifyUi: false), token).ConfigureAwait(false);
                    continue;
                }
                var edit = Volatile.Read(ref _edit);
                if (edit != null)
                {
                    edit.MarkWorkerStarted();
                    bool editCompleted = false;
                    try
                    {
                        async Task<Dp200Reply> ReadForEditAsync(bool postWrite)
                        {
                            return await ReadMeterAsync(
                                (startedAt, completedAt) => edit.RecordMeterRead(postWrite, startedAt, completedAt),
                                (startedAt, completedAt) => edit.RecordPublishMeasurement(postWrite, startedAt, completedAt),
                                notifyUi: false)
                                .ConfigureAwait(false);
                        }

                        Action<long, long>? writeTiming = edit.HasTiming ? edit.RecordGattWriteValueAsync : null;
                        Action<long, long>? ackTiming = edit.HasTiming ? edit.RecordNotificationAck : null;
                        Dp200Reply result;
                        if (edit.AllowCombined && TryGetAutomationCachedStatus(out var cached, out var receivedTick) && cached is not null)
                        {
                            async Task<Dp200Reply> SendCachedAsync(byte[] frame)
                            {
                                SetStage("输出确认");
                                Func<bool>? canDispatch = edit.CachedPreReadSelected
                                    ? () =>
                                    {
                                        var fresh = Dp200Edit.IsCachedPreReadFresh(receivedTick, Stopwatch.GetTimestamp());
                                        if (!fresh) edit.MarkCachedPreReadExpired();
                                        return fresh;
                                    }
                                    : null;
                                return (await QueryAsync(frame, edit.Caller, canDispatch, edit.CommandStarted,
                                    writeTiming, ackTiming).ConfigureAwait(false)).Reply;
                            }
                            result = edit.HasTiming
                                ? await edit.ApplyWithCachedPreReadAndTimedReadAsync(SendCachedAsync,
                                    ReadForEditAsync, cached, receivedTick, token).ConfigureAwait(false)
                                : await edit.ApplyWithCachedPreReadAsync(SendCachedAsync, () => ReadMeterAsync(notifyUi: false),
                                    cached, receivedTick, token).ConfigureAwait(false);
                        }
                        else
                        {
                            async Task<Dp200Reply> SendAsync(byte[] frame)
                            {
                                SetStage("输出确认");
                                return (await QueryAsync(frame, edit.Caller, commandStarted: edit.CommandStarted,
                                    writeValueTiming: writeTiming,
                                    notificationTiming: ackTiming).ConfigureAwait(false)).Reply;
                            }
                            result = edit.HasTiming
                                ? await edit.ApplyWithTimedReadAsync(SendAsync, ReadForEditAsync, token).ConfigureAwait(false)
                                : await edit.ApplyAsync(SendAsync, () => ReadMeterAsync(), token).ConfigureAwait(false);
                        }
                        lock (_stateGate)
                        {
                            token.ThrowIfCancellationRequested();
                            _edit = null;
                            edit.Completion.TrySetResult(result);
                            editCompleted = true;
                        }
                    }
                    catch (Exception ex)
                    {
                        lock (_stateGate)
                        {
                            _edit = null;
                            edit.Completion.TrySetException(ex is OperationCanceledException
                                ? new InvalidOperationException("操作已取消或超时，输出未确认，请核对面板。", ex) : ex);
                        }
                        if (ex is OperationCanceledException cancelled && edit.Caller.IsCancellationRequested &&
                            cancelled.CancellationToken == edit.Caller && !token.IsCancellationRequested) continue;
                        if (ex is not (InvalidOperationException or ArgumentException or TimeoutException)) throw;
                    }
                    if (editCompleted && edit.AllowCombined)
                        await WaitForAutomationEditHandoffAsync(token).ConfigureAwait(false);
                    continue;
                }

                int rate = _waveHz, interval = _meterInterval;
                long now = Environment.TickCount64;
                long waveDue = lastWave + 20000 / rate;
                long meterDue = interval == 0 || !meterAvailable ? long.MaxValue : lastMeter + interval;
                if (lastRate != rate || now >= waveDue)
                {
                    SetStage("波形查询");
                    decoder.SetWaveRate(rate);
                    lastRate = rate;
                    lastWave = lastMeter = now;
                    try
                    {
                        var (wave, receivedTick) = await QueryAsync(Dp200Protocol.WaveformQuery(rate),
                            fencePeriodicDispatch: true).ConfigureAwait(false);
                        await PublishMeasurementAsync(wave, token, monitorReady, receivedTick).ConfigureAwait(false);
                    }
                    catch (PeriodicQueryDeferredException)
                    {
                        SetStage("空闲", updateReason: false);
                        continue;
                    }
                }
                else if (now >= meterDue && waveDue - now >= 50)
                {
                    try { await ReadMeterAsync(fencePeriodicDispatch: true).ConfigureAwait(false); }
                    catch (PeriodicQueryDeferredException)
                    {
                        SetStage("空闲", updateReason: false);
                        continue;
                    }
                    catch (OperationCanceledException) when (!token.IsCancellationRequested)
                    {
                        meterAvailable = false;
                        Log("WARN", "仪表单点查询超时，已恢复随波形刷新。请核对设备固件。");
                    }
                }
                else
                {
                    long due = waveDue - now < 50 ? waveDue : Math.Min(waveDue, meterDue);
                    await _refreshSignal.WaitAsync((int)Math.Max(1, due - now), token).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (OperationCanceledException) { reason = $"DP200 · {stage}超时，未收到有效应答"; }
        catch (Exception ex) { reason = $"DP200 · 采集停止：{ex.Message}"; }
        finally
        {
            try { if (listening) rx.ValueChanged -= Receive; }
            catch (Exception ex) { Log("WARN", $"通知解除失败：{ex.Message}"); }
            monitorReady?.TrySetException(new InvalidOperationException(reason));
            // Keep the measurement latch until teardown is finished, so a new
            // measurement cannot install a preference that this worker then clears.
            try { await CleanupDp200MeasurementConnectionParametersAsync().ConfigureAwait(false); }
            catch (Exception ex) { Log("WARN", $"DP200 BLE 吞吐偏好清理失败：{ex.Message}"); }
            lock (_stateGate)
            {
                if (_isConnected && !_isConnecting && (_rawWriteUnlocked || token.IsCancellationRequested)) _statusText = reason;
                _hasTelemetry = false;
                if (monitorOnly) _rawWriteUnlocked = false;
                _edit?.Completion.TrySetException(new InvalidOperationException("采集已停止，请检查电源面板。"));
                _edit = null;
                _deviceRequest?.Completion.TrySetException(new InvalidOperationException("采集已停止，设备设置未确认。"));
                _deviceRequest = null;
                _settingsSnapshot = null;
                _presetsSnapshot = null;
                _latestReply = null;
                _latestReplyReceivedTick = 0;
                _deviceDetails = null;
                _measurement = null;
            }
            Volatile.Write(ref _measurementStage, "idle");
            lifetime.Dispose();
            Log("INFO", reason);
            RaiseStateChanged();
        }
    }
}
