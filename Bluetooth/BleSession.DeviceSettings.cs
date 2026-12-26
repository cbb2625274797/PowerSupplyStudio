using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

public sealed partial class BleSession
{
    // Only MeasureAsync consumes this slot, mutually exclusive with _edit. A read
    // of unchanged fields can share a baseline between UI and API. Writes consume it.
    public object? MeasurementIdentity => _measurement is { IsCancellationRequested: false } active ? active : null;
    public bool IsCurrentSnapshot(object? value)
    {
        lock (_stateGate)
            return value != null && (ReferenceEquals(value, _settingsSnapshot) || ReferenceEquals(value, _presetsSnapshot));
    }
    private Dp200DeviceSettings? _settingsSnapshot;
    private Dp200DevicePresets? _presetsSnapshot;
    private DeviceRequest? _deviceRequest;

    public Task<Dp200DeviceSettings> ReadDeviceSettingsAsync(CancellationToken cancellationToken = default) =>
        QueueDeviceRequest<Dp200DeviceSettings>(null, null, false, cancellationToken);

    public Task<Dp200DeviceSettings> WriteDeviceSettingsAsync(Dp200DeviceSettings displayed,
        Dp200SettingsPatch patch, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(displayed);
        ArgumentNullException.ThrowIfNull(patch);
        var target = displayed.Apply(patch);
        return QueueDeviceRequest(displayed, new DeviceChange(target,
            before => Dp200Protocol.SettingsWrite(((Dp200DeviceSettings)before).Apply(patch))),
            patch.RequiresOff, cancellationToken);
    }

    public Task<Dp200DevicePresets> ReadDevicePresetsAsync(CancellationToken cancellationToken = default) =>
        QueueDeviceRequest<Dp200DevicePresets>(null, null, false, cancellationToken);

    internal Task<Dp200DevicePresets> WriteDevicePresetProtectionAsync(Dp200DevicePresets displayed, int index,
        int? ovpMillivolts, int? ocpMilliamps, CancellationToken cancellationToken = default) =>
        WriteDevicePresetAsync(displayed, index, null, null, ovpMillivolts, ocpMilliamps, cancellationToken);

    public Task<Dp200DevicePresets> WriteDevicePresetAsync(Dp200DevicePresets displayed, int index,
        int? setMillivolts, int? setMilliamps, int? ovpMillivolts, int? ocpMilliamps,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(displayed);
        var target = displayed.Apply(index, setMillivolts, setMilliamps, ovpMillivolts, ocpMilliamps);
        return QueueDeviceRequest(displayed, new DeviceChange(target, _ => Dp200Protocol.PresetWrite(target, index)),
            true, cancellationToken);
    }

    private sealed record DeviceChange(object Target, Func<object, byte[]> BuildFrame);

    private async Task<T> QueueDeviceRequest<T>(T? displayed, DeviceChange? change, bool requiresOff,
        CancellationToken cancellationToken) where T : class
    {
        cancellationToken.ThrowIfCancellationRequested();
        DeviceRequest request;
        lock (_stateGate)
        {
            if (_measurement is not { IsCancellationRequested: false } || !HasTelemetry || Info.Model != "DP200" ||
                _edit != null || _deviceRequest != null)
                throw new InvalidOperationException("等待 DP200 专用通道就绪或上一条指令完成。");
            var resource = typeof(T) == typeof(Dp200DeviceDetails) ? DeviceResource.Identity
                : typeof(T) == typeof(Dp200DevicePresets) ? DeviceResource.Presets : DeviceResource.Settings;
            object? snapshot = resource switch
            {
                DeviceResource.Presets => _presetsSnapshot,
                DeviceResource.Settings => _settingsSnapshot,
                _ => null
            };
            if (change != null)
            {
                if (!ReferenceEquals(displayed, snapshot) || snapshot == null)
                    throw new InvalidOperationException("请重新读取本次采集的设备设置后再修改。");
                if (!CanEditOutput || _fault != null || (requiresOff && _output))
                    throw new InvalidOperationException("需要有效读数且无故障；除背光、音量和暗屏外，修改前须关闭输出。");
            }
            if (resource == DeviceResource.Presets) _presetsSnapshot = null;
            if (resource == DeviceResource.Settings) _settingsSnapshot = null;
            request = new DeviceRequest(resource, snapshot, change, requiresOff, cancellationToken);
            Volatile.Write(ref _deviceRequest, request);
            WakeLoop();
        }
        return (T)await request.Completion.Task.ConfigureAwait(false);
    }

    private enum DeviceResource { Settings, Presets, Identity }

    private sealed class DeviceRequest(DeviceResource resource, object? displayed, DeviceChange? change, bool requiresOff,
        CancellationToken caller)
    {
        internal readonly TaskCompletionSource<object> Completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly long _deadline = Environment.TickCount64 + 3000;

        private static bool Matches(object expected, object actual) => (expected, actual) switch
        {
            (Dp200DevicePresets groups, Dp200DevicePresets current) => groups.Matches(current),
            (Dp200DeviceSettings settings, Dp200DeviceSettings current) => settings.Matches(current),
            _ => false
        };

        private static async Task<object> ReadAsync(bool presets, Func<byte[], Task<Dp200Reply>> exchange)
        {
            if (!presets)
            {
                var reply = await exchange(Dp200Protocol.SettingsQuery()).ConfigureAwait(false);
                if (reply is not { Command: 0x20, DeviceSettings: { Valid: true } settings })
                    throw new InvalidOperationException("系统参数回读无效或超出已知范围。");
                return settings;
            }
            var first = await exchange(Dp200Protocol.PresetsQuery(false)).ConfigureAwait(false);
            if (first is not { Command: 6, PresetPage: { } low }) throw new InvalidOperationException("前五组预设回读无效。");
            var second = await exchange(Dp200Protocol.PresetsQuery(true)).ConfigureAwait(false);
            if (second is not { Command: 6, PresetPage: { } high }) throw new InvalidOperationException("后五组预设回读无效。");
            return Dp200DevicePresets.Decode(low, high);
        }

        private static bool Healthy(Dp200Reply meter) => meter is { Command: 4, ProtectionCode: 0 } && Dp200Edit.ValidSettings(meter);

        internal async Task<object> ApplyAsync(Func<byte[], CancellationToken, Task<Dp200Reply>> exchange,
            Func<Task<Dp200Reply>> readMeter, CancellationToken lifetime)
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(lifetime, caller);
            var token = limit.Token;
            void CheckCaller()
            {
                lifetime.ThrowIfCancellationRequested();
                if (caller.IsCancellationRequested) throw new InvalidOperationException("设备设置已取消，未写入。");
            }
            async Task<Dp200Reply> Dispatch(byte[] frame, CancellationToken dispatch)
            {
                CheckCaller();
                try { return await exchange(frame, dispatch).ConfigureAwait(false); }
                // QueryAsync only checks this token BEFORE GATT dispatch. Transport
                // cancellation uses a different token and must still end acquisition.
                catch (OperationCanceledException ex) when (ex.CancellationToken == dispatch && !lifetime.IsCancellationRequested)
                { throw new InvalidOperationException("设备设置已取消或过期，未下发。", ex); }
            }
            if (resource == DeviceResource.Identity)
            {
                var identity = await Dispatch(Dp200Protocol.DeviceQuery(), token).ConfigureAwait(false);
                CheckCaller();
                return identity;
            }
            var presets = resource == DeviceResource.Presets;
            var before = await ReadAsync(presets, frame => Dispatch(frame, token)).ConfigureAwait(false);
            CheckCaller();
            if (change == null) return displayed != null && Matches(displayed, before) ? displayed : before;
            if (displayed == null || !Matches(displayed, before))
                throw new InvalidOperationException("面板设置已变化，未写入，请重新读取。");
            var meter = await readMeter().ConfigureAwait(false);
            CheckCaller();
            if (!Healthy(meter) || (requiresOff && meter.Meter!.Value.OutputOn))
                throw new InvalidOperationException("仪表回读无效、有故障或输出未关闭，未写入。");
            if (Matches(before, change.Target)) return before; // Already correct: no write and no invented ACK.
            long remaining = _deadline - Environment.TickCount64;
            if (remaining <= 0) throw new TimeoutException("设备设置请求已过期，未写入。");
            // Deadline applies up to dispatch. Once sent, allow a full response
            // window and read back even if the original caller stops waiting.
            using var dispatch = CancellationTokenSource.CreateLinkedTokenSource(token);
            dispatch.CancelAfter(TimeSpan.FromMilliseconds(remaining));
            var frame = change.BuildFrame(before);
            var ack = await Dispatch(frame, dispatch.Token).ConfigureAwait(false);
            if (ack.Command != frame[3] || ack.AckStatus != 0)
                throw new InvalidOperationException("设备未确认设置，未重发，请重新读取并核对面板。");
            var after = await ReadAsync(presets, frame => exchange(frame, lifetime)).ConfigureAwait(false);
            var final = await readMeter().ConfigureAwait(false);
            lifetime.ThrowIfCancellationRequested();
            if (!Matches(change.Target, after) || !Healthy(final) || final.Meter?.OutputOn != meter.Meter?.OutputOn ||
                final.SetMillivolts != meter.SetMillivolts || final.SetMilliamps != meter.SetMilliamps)
                throw new InvalidOperationException("设置、输出或保护回读不符，未重发，请核对面板。");
            return after;
        }
    }

    private async Task ProcessDeviceRequestAsync(Func<byte[], CancellationToken, Task<Dp200Reply>> exchange,
        Func<Task<Dp200Reply>> readMeter, CancellationToken token)
    {
        var request = Volatile.Read(ref _deviceRequest)!;
        try
        {
            var result = await request.ApplyAsync(exchange, readMeter, token).ConfigureAwait(false);
            lock (_stateGate)
            {
                token.ThrowIfCancellationRequested();
                if (!HasTelemetry) throw new InvalidOperationException("采集中断，设备设置未确认。");
                if (result is Dp200Reply identity)
                {
                    if (identity is not { Command: 0x10, IsBootloader: false, Info: { Model: "DP200" } info, Details: { } details }
                        || info.Serial != _info.Serial)
                        throw new InvalidOperationException("设备身份与当前连接不符，请重新连接。");
                    _info = info;
                    _deviceDetails = details;
                    result = details;
                }
                else if (result is Dp200DeviceSettings settings) _settingsSnapshot = settings;
                else _presetsSnapshot = (Dp200DevicePresets)result;
                _deviceRequest = null;
                request.Completion.TrySetResult(result);
            }
        }
        catch (Exception ex)
        {
            lock (_stateGate)
            {
                _deviceRequest = null;
                request.Completion.TrySetException(ex is OperationCanceledException
                    ? new InvalidOperationException("设备设置已取消或通信超时，结果未确认，未重发。", ex) : ex);
            }
            // A timed-out exchange has no sequence tag. Do not let a late reply
            // satisfy the next request on the same acquisition.
            if (ex is not (InvalidOperationException or ArgumentException or TimeoutException)) throw;
        }
    }
}
