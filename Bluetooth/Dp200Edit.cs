using System.Diagnostics;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

// One output transaction is consumed by the measurement loop, never by a second
// GATT writer. No retries: a lost reply does not mean the command wasn't applied.
internal sealed class Dp200Edit(Dp200Reply baseline, bool? enabled, int? voltage, int? current,
    CancellationToken caller, bool allowCombined = false, Action<long>? commandStarted = null,
    Action<Dp200AutomationTiming>? timing = null, string? queueStage = null, bool clearCapacity = false)
{
    private static readonly long CachedPreReadTtlTicks = Math.Max(1,
        (long)Math.Ceiling(Stopwatch.Frequency * 0.050));

    private readonly Action<Dp200AutomationTiming>? _timingSink = timing;
    private readonly long _queuedAt = timing is null ? 0 : Stopwatch.GetTimestamp();
    private readonly string? _queueStage = queueStage;
    private long? _workerStartedAt;
    private bool? _cachedStatusHit;
    private long? _cachedStatusAgeTicks;
    private bool? _cachedStatusExpiredDuringValidation;
    private long? _freshPreReadTicks;
    private long? _gattWriteValueAsyncTicks;
    private long? _notificationAckWaitTicks;
    private bool? _notificationAckArrivedDuringWrite;
    private long? _postWriteMeterReadTicks;
    private long? _preReadPublishMeasurementTicks;
    private long? _postWritePublishMeasurementTicks;
    private int _timingReported;

    internal TaskCompletionSource<Dp200Reply> Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    internal CancellationToken Caller { get; } = caller;
    internal long Deadline { get; } = Environment.TickCount64 + 3000;
    internal bool AllowCombined { get; } = allowCombined;
    internal bool ClearCapacity { get; } = clearCapacity;
    internal Action<long>? CommandStarted { get; } = commandStarted;
    internal bool HasTiming => _timingSink is not null;
    internal bool CachedPreReadSelected { get; private set; }

    internal sealed class CachedPreReadExpiredException : Exception { }

    internal void MarkWorkerStarted()
    {
        if (_timingSink is not null) _workerStartedAt = Stopwatch.GetTimestamp();
    }

    internal void ObserveCachedStatus(Dp200Reply? cached, long receivedTick, bool hit)
    {
        if (_timingSink is null) return;
        _cachedStatusHit = hit;
        _cachedStatusExpiredDuringValidation = cached is null ? null : false;
        if (cached is not null && receivedTick > 0)
        {
            var now = Stopwatch.GetTimestamp();
            if (now >= receivedTick) _cachedStatusAgeTicks = now - receivedTick;
        }
    }

    internal void MarkCachedPreReadExpired()
    {
        if (_timingSink is not null) _cachedStatusExpiredDuringValidation = true;
    }

    internal void RecordGattWriteValueAsync(long startedAt, long completedAt)
    {
        if (_timingSink is not null) AddElapsed(ref _gattWriteValueAsyncTicks, startedAt, completedAt);
    }

    internal void RecordNotificationAck(long writeCompletedAt, long receivedAt)
    {
        if (_timingSink is null || writeCompletedAt <= 0 || receivedAt <= 0) return;
        if (receivedAt < writeCompletedAt)
        {
            _notificationAckArrivedDuringWrite = true;
            _notificationAckWaitTicks = AddValue(_notificationAckWaitTicks, 0);
        }
        else
        {
            _notificationAckArrivedDuringWrite = false;
            AddElapsed(ref _notificationAckWaitTicks, writeCompletedAt, receivedAt);
        }
    }

    internal void RecordMeterRead(bool postWrite, long startedAt, long completedAt)
    {
        if (_timingSink is null) return;
        if (postWrite) AddElapsed(ref _postWriteMeterReadTicks, startedAt, completedAt);
        else AddElapsed(ref _freshPreReadTicks, startedAt, completedAt);
    }

    internal void RecordPublishMeasurement(bool postWrite, long startedAt, long completedAt)
    {
        if (_timingSink is null) return;
        if (postWrite) AddElapsed(ref _postWritePublishMeasurementTicks, startedAt, completedAt);
        else AddElapsed(ref _preReadPublishMeasurementTicks, startedAt, completedAt);
    }

    internal static bool ValidSettings(Dp200Reply value) => value.Meter.HasValue
        && value.SetMillivolts is >= 0 and <= 30000 && value.SetMillivolts <= value.MaxMillivolts
        && value.SetMilliamps is >= 0 and <= 10000;

    internal static bool ValidCachedAutomationSnapshot(Dp200Reply value)
    {
        // Max voltage is a device capability readback (real DP200 reports 32110 mV), not a command limit.
        if (value.Command is not (0x04 or 0x0A) || !ValidSettings(value)
            || !Dp200Protection.IsKnown(value.ProtectionCode)
            || value.Meter is not { } meter)
            return false;

        bool modeMatches = value.ProtectionCode != 0
            ? meter.Mode == OperatingMode.Fault
            : meter.OutputOn
                ? meter.Mode is OperatingMode.Cv or OperatingMode.Cc
                : meter.Mode == OperatingMode.Off;
        return modeMatches
            && meter.Timestamp != default
            && double.IsFinite(meter.Voltage) && meter.Voltage >= 0
            && double.IsFinite(meter.Current) && meter.Current >= 0
            && double.IsFinite(meter.Power) && meter.Power >= 0
            && double.IsFinite(meter.Temperature)
            && double.IsFinite(meter.EnergyWh) && meter.EnergyWh >= 0
            && double.IsFinite(meter.CapacityAh) && meter.CapacityAh >= 0;
    }

    internal static bool IsCachedPreReadFresh(long receivedTick, long now) =>
        receivedTick > 0 && now >= receivedTick && now - receivedTick < CachedPreReadTtlTicks;

    internal Task<Dp200Reply> ApplyAsync(Func<byte[], Task<Dp200Reply>> exchange,
        Func<Task<Dp200Reply>> read, CancellationToken token) =>
        ApplyCoreAsync(exchange, read, token, null, 0);

    internal Task<Dp200Reply> ApplyWithTimedReadAsync(Func<byte[], Task<Dp200Reply>> exchange,
        Func<bool, Task<Dp200Reply>> read, CancellationToken token) =>
        ApplyCoreAsync(exchange, () => read(false), token, null, 0, read);

    internal Task<Dp200Reply> ApplyWithCachedPreReadAsync(Func<byte[], Task<Dp200Reply>> exchange,
        Func<Task<Dp200Reply>> read, Dp200Reply cached, long receivedTick, CancellationToken token)
    {
        ArgumentNullException.ThrowIfNull(cached);
        return !AllowCombined
            ? ApplyAsync(exchange, read, token)
            : ApplyCoreAsync(exchange, read, token, cached, receivedTick);
    }

    internal Task<Dp200Reply> ApplyWithCachedPreReadAndTimedReadAsync(Func<byte[], Task<Dp200Reply>> exchange,
        Func<bool, Task<Dp200Reply>> read, Dp200Reply cached, long receivedTick, CancellationToken token)
    {
        ArgumentNullException.ThrowIfNull(cached);
        return !AllowCombined
            ? ApplyWithTimedReadAsync(exchange, read, token)
            : ApplyCoreAsync(exchange, () => read(false), token, cached, receivedTick, read);
    }

    private async Task<Dp200Reply> ApplyCoreAsync(Func<byte[], Task<Dp200Reply>> exchange,
        Func<Task<Dp200Reply>> read, CancellationToken token, Dp200Reply? cached, long receivedTick,
        Func<bool, Task<Dp200Reply>>? timedRead = null)
    {
        try
        {
            Caller.ThrowIfCancellationRequested();
            bool useCached = cached is not null && IsCachedPreReadUsable(cached, receivedTick);
            ObserveCachedStatus(cached, receivedTick, useCached);
            CachedPreReadSelected = useCached;
            Task<Dp200Reply> ReadAsync(bool postWrite) => timedRead?.Invoke(postWrite) ?? read();
            var before = useCached ? cached! : await ReadAsync(postWrite: false).ConfigureAwait(false);

            while (true)
            {
                token.ThrowIfCancellationRequested();
                Caller.ThrowIfCancellationRequested();
                if (Environment.TickCount64 >= Deadline) throw new TimeoutException("请求已过期，未写入。");
                if (useCached && !IsCachedPreReadUsable(before, receivedTick))
                {
                    MarkCachedPreReadExpired();
                    useCached = false;
                    CachedPreReadSelected = false;
                    before = await ReadAsync(postWrite: false).ConfigureAwait(false);
                    continue;
                }
                if (!ValidSettings(before) || !ValidSettings(baseline))
                    throw new InvalidOperationException("设备设定值无效，未写入。");
                bool offOnly = enabled == false && voltage is null && current is null;
                if (!offOnly && (before.ProtectionCode != 0 || baseline.ProtectionCode != 0))
                    throw new InvalidOperationException("设备处于保护状态，只允许关闭输出。");
                if (ClearCapacity && before.Meter!.Value.OutputOn)
                    throw new InvalidOperationException("清除统计前请先关闭输出。");
                if (!offOnly && (before.Meter!.Value.OutputOn != baseline.Meter!.Value.OutputOn ||
                    before.SetMillivolts != baseline.SetMillivolts || before.SetMilliamps != baseline.SetMilliamps))
                    throw new InvalidOperationException("面板设定已变化，未写入，请核对最新读数。");
                bool output = enabled ?? before.Meter!.Value.OutputOn;
                int mv = voltage ?? before.SetMillivolts, ma = current ?? before.SetMilliamps;
                if (mv > before.MaxMillivolts) throw new InvalidOperationException("超过设备当前电压上限。");
                if (output && (long)mv * ma > 200_000_000 && enabled != false)
                    throw new InvalidOperationException("电压与限流的乘积超过 200 W，请先降低设定。");

                // The cached status is only a pre-read substitute. If the same worker
                // spent the whole TTL validating it, fall back to the original fresh
                // meter query before deciding no-op or dispatching the write.
                if (useCached && !IsCachedPreReadFresh(receivedTick, Stopwatch.GetTimestamp()))
                {
                    MarkCachedPreReadExpired();
                    useCached = false;
                    CachedPreReadSelected = false;
                    before = await ReadAsync(postWrite: false).ConfigureAwait(false);
                    continue;
                }

                if (!ClearCapacity && before.Meter!.Value.OutputOn == output && before.SetMillivolts == mv && before.SetMilliamps == ma)
                    return before;

                var request = Dp200Protocol.BasicOutput(output, mv, ma, ClearCapacity);
                token.ThrowIfCancellationRequested();
                Caller.ThrowIfCancellationRequested();

                Dp200Reply ack;
                try
                {
                    ack = await exchange(request).ConfigureAwait(false);
                }
                catch (CachedPreReadExpiredException) when (useCached)
                {
                    MarkCachedPreReadExpired();
                    useCached = false;
                    CachedPreReadSelected = false;
                    before = await ReadAsync(postWrite: false).ConfigureAwait(false);
                    continue;
                }
                if (ack.Command != 3 || ack.AckStatus != 0)
                    throw new InvalidOperationException($"设备未确认设置（状态 {ack.AckStatus:X2}），请核对面板。");
                var after = await ReadAsync(postWrite: true).ConfigureAwait(false);
                if (!ValidSettings(after) || after.Meter?.OutputOn != output || after.SetMillivolts != mv || after.SetMilliamps != ma ||
                    (!offOnly && after.ProtectionCode != 0))
                    throw new InvalidOperationException("设备回读与指令不一致，未重发，请核对面板。");
                if (ClearCapacity && (after.Meter!.Value.WorkSeconds > before.Meter!.Value.WorkSeconds
                    || after.Meter.Value.CapacityAh > before.Meter.Value.CapacityAh
                    || after.Meter.Value.EnergyWh > before.Meter.Value.EnergyWh))
                    throw new InvalidOperationException("设备已确认统计清零但统计回读未下降，请核对面板。");
                return after;
            }
        }
        finally
        {
            if (_timingSink is not null) CompleteTiming(Stopwatch.GetTimestamp());
        }
    }

    private void CompleteTiming(long completedAt)
    {
        if (_timingSink is null || Interlocked.Exchange(ref _timingReported, 1) != 0) return;
        var queueDelay = _workerStartedAt is { } workerStarted && workerStarted >= _queuedAt
            ? ToDuration(workerStarted - _queuedAt) : null;
        var total = completedAt >= _queuedAt ? ToDuration(completedAt - _queuedAt) : null;
        var publishMeasurement = _preReadPublishMeasurementTicks is not null || _postWritePublishMeasurementTicks is not null
            ? new Dp200PublishMeasurementTiming(
                ToDuration(_preReadPublishMeasurementTicks), ToDuration(_postWritePublishMeasurementTicks))
            : null;
        var timing = new Dp200AutomationTiming(
            queueDelay,
            _queueStage,
            _cachedStatusHit,
            ToDuration(_cachedStatusAgeTicks),
            _cachedStatusExpiredDuringValidation,
            ToDuration(_freshPreReadTicks),
            ToDuration(_gattWriteValueAsyncTicks),
            ToDuration(_notificationAckWaitTicks),
            _notificationAckArrivedDuringWrite,
            ToDuration(_postWriteMeterReadTicks),
            publishMeasurement,
            total);
        try { _timingSink(timing); }
        catch { }
    }

    private static void AddElapsed(ref long? total, long startedAt, long completedAt)
    {
        if (completedAt < startedAt) return;
        total = AddValue(total, completedAt - startedAt);
    }

    private static long? AddValue(long? value, long addition)
    {
        var current = value ?? 0;
        return long.MaxValue - current < addition ? long.MaxValue : current + addition;
    }

    private static TimeSpan? ToDuration(long? ticks) => ticks is { } value
        ? TimeSpan.FromSeconds((double)value / Stopwatch.Frequency) : null;

    private bool IsCachedPreReadUsable(Dp200Reply cached, long receivedTick) =>
        AllowCombined && IsCachedPreReadFresh(receivedTick, Stopwatch.GetTimestamp())
        && ValidCachedAutomationSnapshot(cached) && ValidCachedAutomationSnapshot(baseline)
        && cached.Meter!.Value.OutputOn == baseline.Meter!.Value.OutputOn
        && cached.SetMillivolts == baseline.SetMillivolts
        && cached.SetMilliamps == baseline.SetMilliamps
        && cached.MaxMillivolts == baseline.MaxMillivolts
        && cached.ProtectionCode == baseline.ProtectionCode;
}

public sealed partial class BleSession : IDp200AutomationChannel
{
    private Dp200Edit? _edit;
    private readonly SemaphoreSlim _refreshSignal = new(0, 1);
    private volatile int _waveHz = 50, _meterInterval = 200;
    public Dp200Reply? LiveReading => HasTelemetry ? _latestReply : null;

    internal bool TryGetAutomationCachedStatus(out Dp200Reply? reply, out long receivedTick)
    {
        lock (_stateGate)
        {
            reply = _latestReply;
            receivedTick = _latestReplyReceivedTick;
            return _hasTelemetry && _isConnected && _rawWriteUnlocked && reply is not null;
        }
    }

    public bool CanEditOutput => _measurement is { IsCancellationRequested: false } && Info.Model == "DP200" && LiveReading is { } value
        && Dp200Edit.ValidSettings(value) && DateTimeOffset.UtcNow - value.Meter!.Value.Timestamp < TimeSpan.FromSeconds(3);

    public void SetRefresh(int waveHz, int meterInterval)
    {
        if (waveHz is not (10 or 50 or 100) || meterInterval is not (0 or 100 or 200))
            throw new ArgumentOutOfRangeException(nameof(waveHz));
        _waveHz = waveHz;
        _meterInterval = meterInterval;
        WakeLoop();
    }

    private void WakeLoop()
    {
        if (_refreshSignal.CurrentCount == 0)
            try { _refreshSignal.Release(); } catch (SemaphoreFullException) { }
    }

    // Manual toggles never apply pending settings. Only a program step can combine them.
    public Task<Dp200Reply> EditOutputAsync(Dp200Reply displayed, bool? enabled, int? voltage, int? current,
        CancellationToken cancellationToken = default)
    {
        return QueueEdit(displayed, enabled, voltage, current, allowCombined: false, cancellationToken: cancellationToken);
    }

    public Task<Dp200Reply> ClearStatisticsAsync(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var displayed = LiveReading;
        if (displayed?.Meter is not { } meter)
            throw new InvalidOperationException("等待 DP200 有效读数。");
        if (meter.OutputOn)
            throw new InvalidOperationException("清除统计前请先关闭输出。");
        if (displayed.ProtectionCode != 0 || _fault != null)
            throw new InvalidOperationException("设备处于保护状态，不能清除统计。");
        return QueueEdit(displayed, false, displayed.SetMillivolts, displayed.SetMilliamps,
            allowCombined: false, clearCapacity: true, cancellationToken: cancellationToken);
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
        return QueueEdit(displayed, outputEnabled, mv, ma, allowCombined: true, cancellationToken, commandStarted, timing);
    }

    private Task<Dp200Reply> QueueEdit(Dp200Reply displayed, bool? enabled, int? voltage, int? current,
        bool allowCombined, CancellationToken cancellationToken = default, Action<long>? commandStarted = null,
        Action<Dp200AutomationTiming>? timing = null, bool clearCapacity = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        lock (_stateGate)
        {
            if (!CanEditOutput || _measurement is not { IsCancellationRequested: false } || _edit != null || _deviceRequest != null)
                throw new InvalidOperationException("等待有效读数或上一条指令完成。");
            EnsureRawWriteUnlocked();
            if (allowCombined)
            {
                if (enabled is null && voltage is null && current is null)
                    throw new ArgumentException("自动化编辑至少要包含一个目标值。");
            }
            else if (clearCapacity)
            {
                if (enabled != false || !voltage.HasValue || !current.HasValue)
                    throw new ArgumentException("清除统计只能保持输出关闭和当前设定值。");
            }
            else if (enabled.HasValue ? voltage.HasValue || current.HasValue : !voltage.HasValue || !current.HasValue)
                throw new ArgumentException("输出切换和设定值修改不能混用。");
            var edit = new Dp200Edit(displayed, enabled, voltage, current, cancellationToken, allowCombined, commandStarted,
                timing, timing is null ? null : Volatile.Read(ref _measurementStage), clearCapacity);
            Volatile.Write(ref _edit, edit);
            WakeLoop();
            // The measurement loop owns the in-flight transaction. A caller timeout
            // must not complete this wrapper early and release a shared write lease
            // while the device may still be processing the command.
            return edit.Completion.Task;
        }
    }
}
