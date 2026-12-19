using System.IO;
using System.Text.Json.Serialization;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Recording;

[JsonConverter(typeof(JsonStringEnumConverter<CaptureSignal>))]
public enum CaptureSignal
{
    Voltage,
    Current,
    Power,
    CurrentSlewRate,
    Temperature,
    Protection,
    OperatingMode,
    Output,
    ConnectionLoss,
    SampleGap
}

[JsonConverter(typeof(JsonStringEnumConverter<CaptureComparison>))]
public enum CaptureComparison
{
    GreaterThan,
    GreaterThanOrEqual,
    LessThan,
    LessThanOrEqual,
    Equal,
    NotEqual,
    InsideRange,
    OutsideRange,
    RisingEdge,
    FallingEdge,
    Changed
}

[JsonConverter(typeof(JsonStringEnumConverter<CaptureMatchMode>))]
public enum CaptureMatchMode
{
    All,
    Any
}

public sealed record CaptureCondition(
    CaptureSignal Signal,
    CaptureComparison Comparison,
    double Threshold,
    double UpperThreshold = 0,
    int DurationMilliseconds = 0,
    bool Enabled = true)
{
    internal void Validate()
    {
        if (!Enum.IsDefined(Signal) || !Enum.IsDefined(Comparison)
            || !double.IsFinite(Threshold) || !double.IsFinite(UpperThreshold)
            || DurationMilliseconds is < 0 or > 600_000)
            throw new ArgumentOutOfRangeException(nameof(CaptureCondition), "触发条件字段超出允许范围。");
        if ((Comparison is CaptureComparison.InsideRange or CaptureComparison.OutsideRange)
            && UpperThreshold <= Threshold)
            throw new ArgumentOutOfRangeException(nameof(UpperThreshold), "区间上限必须大于下限。");
        if ((Comparison is CaptureComparison.RisingEdge or CaptureComparison.FallingEdge or CaptureComparison.Changed)
            && DurationMilliseconds != 0)
            throw new ArgumentOutOfRangeException(nameof(DurationMilliseconds), "边沿/变化条件不支持持续确认时间。");
        if (Signal == CaptureSignal.ConnectionLoss && DurationMilliseconds != 0)
            throw new ArgumentOutOfRangeException(nameof(DurationMilliseconds), "连接中断是瞬时事件，不支持持续确认时间。");
        if ((Signal is CaptureSignal.ConnectionLoss or CaptureSignal.SampleGap)
            && (Comparison is CaptureComparison.Equal or CaptureComparison.NotEqual or CaptureComparison.InsideRange or CaptureComparison.OutsideRange))
            throw new ArgumentOutOfRangeException(nameof(Comparison), "此事件信号不支持该比较方式。");
        var maximum = Signal switch
        {
            CaptureSignal.Voltage => 30,
            CaptureSignal.Current => 10,
            CaptureSignal.CurrentSlewRate => 10_000,
            CaptureSignal.Power => 300,
            CaptureSignal.Temperature => 200,
            CaptureSignal.Protection => 6,
            CaptureSignal.OperatingMode => 3,
            CaptureSignal.Output or CaptureSignal.ConnectionLoss => 1,
            CaptureSignal.SampleGap => 60_000,
            _ => 0
        };
        var minimum = Signal == CaptureSignal.CurrentSlewRate ? -maximum : 0;
        if (Threshold < minimum || Threshold > maximum || UpperThreshold < minimum || UpperThreshold > maximum)
            throw new ArgumentOutOfRangeException(nameof(Threshold), "触发阈值超出该采样信号的允许范围。");
    }
}

public sealed record CaptureRuleSet(
    CaptureMatchMode MatchMode,
    IReadOnlyList<CaptureCondition> Conditions,
    double PreTriggerSeconds,
    double PostTriggerSeconds,
    bool SingleShot,
    bool AutoSave)
{
    public static CaptureRuleSet CreateDefault() => new(
        CaptureMatchMode.All,
        [new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2, DurationMilliseconds: 100)],
        30,
        15,
        true,
        true);

    public void Validate()
    {
        ArgumentNullException.ThrowIfNull(Conditions);
        if (!Enum.IsDefined(MatchMode) || Conditions.Count is < 1 or > 8
            || !double.IsFinite(PreTriggerSeconds) || PreTriggerSeconds is < 0 or > 300
            || !double.IsFinite(PostTriggerSeconds) || PostTriggerSeconds is < 0 or > 120)
            throw new ArgumentOutOfRangeException(nameof(CaptureRuleSet), "触发规则数量或采集窗口超出允许范围。");
        foreach (var condition in Conditions)
        {
            if (condition is null) throw new ArgumentException("触发条件不能为空。", nameof(Conditions));
            condition.Validate();
        }
        if (!Conditions.Any(condition => condition.Enabled))
            throw new ArgumentException("至少启用一个触发条件。", nameof(Conditions));
    }
}

public sealed record TelemetryCapture(
    Guid Id,
    string SessionId,
    string Reason,
    DateTimeOffset TriggeredAt,
    DateTimeOffset? CompletedAt)
{
    public int TriggerIndex { get; init; }
    public bool PreTriggerComplete { get; init; }
    public bool PostTriggerComplete { get; init; }
    public string? IncompleteReason { get; init; }
    public string? CsvFileName { get; init; }
    public string SourceKind { get; init; } = "hardware";
    public CaptureRuleSet Configuration { get; init; } = CaptureRuleSet.CreateDefault();
    public TelemetrySample[] Samples { get; init; } = [];

    public bool IsComplete => PreTriggerComplete && PostTriggerComplete && IncompleteReason is null;
}

/// <summary>Sample-timestamp-driven trigger, pre/post capture state machine and bounded in-memory history.</summary>
public sealed class TelemetryTriggerEngine
{
    public const int MaximumRetainedCaptures = 32;
    public const int MaximumRetainedSamples = 500_000;

    private sealed class ConditionState
    {
        internal double PreviousValue;
        internal bool HasPrevious;
        internal DateTimeOffset? SatisfiedSince;
        internal DateTimeOffset? ObservedAt;
        internal bool Satisfied;
    }

    private sealed class ActiveCapture(
        Guid id,
        string sessionId,
        string reason,
        DateTimeOffset triggeredAt,
        List<TelemetrySample> samples,
        int triggerIndex,
        bool preTriggerComplete,
        DateTimeOffset postEnd,
        CaptureRuleSet configuration,
        string sourceKind,
        string? integrityReason)
    {
        internal Guid Id { get; } = id;
        internal string SessionId { get; } = sessionId;
        internal string Reason { get; } = reason;
        internal DateTimeOffset TriggeredAt { get; } = triggeredAt;
        internal List<TelemetrySample> Samples { get; } = samples;
        internal int TriggerIndex { get; } = triggerIndex;
        internal bool PreTriggerComplete { get; } = preTriggerComplete;
        internal DateTimeOffset PostEnd { get; } = postEnd;
        internal CaptureRuleSet Configuration { get; } = configuration;
        internal string SourceKind { get; } = sourceKind;
        internal string? IntegrityReason { get; set; } = integrityReason;
        internal bool PostTriggerGap { get; set; }
    }

    private readonly object _gate = new();
    private readonly List<TelemetryCapture> _captures = [];
    private readonly Queue<double> _recentIntervals = new();
    private ConditionState?[] _conditions = new ConditionState?[1];
    private CaptureRuleSet _configuration = CaptureRuleSet.CreateDefault();
    private ActiveCapture? _active;
    private string? _sessionId;
    private string? _acquisitionToken;
    private string _sourceKind = "hardware";
    private DateTimeOffset? _previousSampleTime;
    private DateTimeOffset? _previousStatusTime;
    private DateTimeOffset? _progressTime;
    private DateTimeOffset? _lastProgressPublishAt;
    private TelemetrySample? _previousSample;
    private bool _armed;
    private bool _needsRearm;
    private TelemetryCapture? _instantCompleted;
    private string _status = "未布防";
    private int _retainedSamples;

    public event Action? Changed;
    public event Action<TelemetryCapture>? CaptureCompleted;
    public event Action<TelemetryCapture>? AutoSaveRequested;

    public CaptureRuleSet Configuration { get { lock (_gate) return _configuration; } }
    public bool IsArmed { get { lock (_gate) return _armed; } }
    public bool IsCapturing { get { lock (_gate) return _active is not null; } }
    public Guid? ActiveCaptureId { get { lock (_gate) return _active?.Id; } }
    public string Status { get { lock (_gate) return _status; } }
    public double Progress
    {
        get
        {
            lock (_gate)
            {
                if (_active is null) return 0;
                var span = _active.PostEnd - _active.TriggeredAt;
                if (span <= TimeSpan.Zero) return 1;
                var now = _progressTime ?? _active.TriggeredAt;
                return Math.Clamp((now - _active.TriggeredAt).TotalSeconds / span.TotalSeconds, 0, 1);
            }
        }
    }
    public IReadOnlyList<TelemetryCapture> Captures { get { lock (_gate) return _captures.AsEnumerable().Reverse().ToArray(); } }

    public void Configure(CaptureRuleSet configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        configuration.Validate();
        lock (_gate)
        {
            if (_armed) throw new InvalidOperationException("请先停止触发监听，再编辑规则。");
            _configuration = configuration with { Conditions = configuration.Conditions.ToArray() };
            _conditions = new ConditionState?[configuration.Conditions.Count];
            _status = "规则已保存 · 未布防";
        }
        Changed?.Invoke();
    }

    public void Arm(TelemetryRing ring, string sessionId, string? captureSessionId = null, string sourceKind = "hardware")
    {
        ArgumentNullException.ThrowIfNull(ring);
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        if (sourceKind is not ("hardware" or "simulation"))
            throw new ArgumentOutOfRangeException(nameof(sourceKind), "触发监听只允许实时硬件或仿真遥测。");
        lock (_gate)
        {
            if (_armed) throw new InvalidOperationException("触发监听已经布防。");
            _configuration.Validate();
            _conditions = new ConditionState?[_configuration.Conditions.Count];
            _recentIntervals.Clear();
            var history = new TelemetrySample[Math.Min(128, ring.Capacity)];
            var historyCount = ring.Snapshot(history, history.Length);
            for (var index = Math.Max(1, historyCount - 128); index < historyCount; index++)
            {
                var interval = (history[index].Timestamp - history[index - 1].Timestamp).TotalMilliseconds;
                if (interval > 0 && double.IsFinite(interval)) AddRecentInterval(interval);
            }
            _previousSample = ring.Latest;
            _previousSampleTime = _previousSample?.Timestamp;
            _previousStatusTime = null;
            _progressTime = _previousSampleTime ?? DateTimeOffset.UtcNow;
            _lastProgressPublishAt = null;
            if (_previousSample is { } baseline)
            {
                for (var index = 0; index < _configuration.Conditions.Count; index++)
                {
                    var condition = _configuration.Conditions[index];
                    var state = _conditions[index] = new ConditionState();
                    state.PreviousValue = condition.Signal == CaptureSignal.CurrentSlewRate
                        ? 0
                        : GetValue(condition.Signal, baseline, 0, connected: true, gapMilliseconds: 0);
                    state.HasPrevious = true;
                }
            }
            _sessionId = string.IsNullOrWhiteSpace(captureSessionId) ? sessionId : captureSessionId;
            _acquisitionToken = sessionId;
            _sourceKind = sourceKind;
            _needsRearm = false;
            _active = null;
            _armed = true;
            _status = "已布防 · 等待触发";
        }
        Changed?.Invoke();
    }

    /// <summary>BLE waveform history must pass observeStatus: false; its copied reply-time status is not historical telemetry.</summary>
    public bool ObserveSample(in TelemetrySample sample, TelemetryRing ring, int protectionCode = 0, bool connected = true,
        bool observeStatus = true)
    {
        ArgumentNullException.ThrowIfNull(ring);
        TelemetryCapture? completed = null;
        string? triggerReason = null;
        bool stateChanged = false;
        lock (_gate)
        {
            if (!_armed && _active is null) return false;
            var statusBefore = _status;
            var gap = _previousSampleTime.HasValue
                ? (sample.Timestamp - _previousSampleTime.Value).TotalMilliseconds
                : 0;
            if (gap <= 0 && _previousSampleTime.HasValue)
            {
                if (_active is { } active)
                {
                    active.PostTriggerGap = true;
                    active.IntegrityReason ??= "采样时间戳重复或倒退";
                }
            }
            else
            {
                var gapLimit = GetSampleGapLimitMilliseconds();
                if (gap > gapLimit)
                {
                    if (_active is { } active && sample.Timestamp > active.TriggeredAt)
                    {
                        active.PostTriggerGap = true;
                        active.IntegrityReason ??= $"触发后存在 {gap:0} ms 采样间断";
                    }
                    for (var index = 0; index < _configuration.Conditions.Count; index++)
                    {
                        var condition = _configuration.Conditions[index];
                        if (condition.DurationMilliseconds <= 0 || condition.Signal == CaptureSignal.SampleGap
                            || IsStatusSignal(condition.Signal) && (!observeStatus
                                || _previousStatusTime is { } statusAt && sample.Timestamp <= statusAt)) continue;
                        if (_conditions[index] is { } state)
                        {
                            state.Satisfied = false;
                            state.SatisfiedSince = null;
                        }
                    }
                }
                AddRecentInterval(gap);
                _instantCompleted = null;
                triggerReason = ObserveCore(sample, ring, sample.Timestamp, protectionCode, connected, Math.Max(0, gap),
                    observeStatus: observeStatus);
                completed = AppendPostSample(sample, sample.Timestamp) ?? _instantCompleted;
                _instantCompleted = null;
                _previousSample = sample;
                _previousSampleTime = sample.Timestamp;
                if (_active is not null && (!_progressTime.HasValue || sample.Timestamp > _progressTime.Value))
                    _progressTime = sample.Timestamp;
                if (_active is not null && (!_lastProgressPublishAt.HasValue
                    || sample.Timestamp - _lastProgressPublishAt.Value >= TimeSpan.FromMilliseconds(100)))
                {
                    _lastProgressPublishAt = sample.Timestamp;
                    stateChanged = true;
                }
            }
            stateChanged |= statusBefore != _status;
        }
        if (stateChanged || triggerReason is not null || completed is not null)
            Publish(completed, triggerReason);
        return triggerReason is not null;
    }

    /// <summary>Observes reply-time status (including meter temperature) without treating it as a waveform sample.</summary>
    public bool ObserveStatus(in TelemetrySample sample, TelemetryRing ring, int protectionCode, bool connected)
    {
        ArgumentNullException.ThrowIfNull(ring);
        TelemetryCapture? completed;
        string? triggerReason;
        bool stateChanged = false;
        lock (_gate)
        {
            var watchesStatus = _configuration.Conditions.Any(condition => condition.Enabled && IsStatusSignal(condition.Signal));
            if ((!_armed && _active is null) || !watchesStatus
                || _previousStatusTime is { } previousStatus && sample.Timestamp <= previousStatus)
                return false;
            var statusBefore = _status;
            _previousStatusTime = sample.Timestamp;
            _instantCompleted = null;
            triggerReason = ObserveCore(sample, ring, sample.Timestamp, protectionCode, connected, gapMilliseconds: 0, statusOnly: true);
            completed = _instantCompleted;
            _instantCompleted = null;
            stateChanged |= statusBefore != _status;
        }
        if (stateChanged || triggerReason is not null || completed is not null)
            Publish(completed, triggerReason);
        return triggerReason is not null;
    }

    public bool ObserveSilence(TelemetryRing ring, DateTimeOffset now)
    {
        ArgumentNullException.ThrowIfNull(ring);
        TelemetryCapture? completed = null;
        string? triggerReason = null;
        bool stateChanged = false;
        lock (_gate)
        {
            var statusBefore = _status;
            if (_previousSample is not { } sample || _previousSampleTime is not { } previousAt)
                return false;
            var gap = Math.Max(0, (now - previousAt).TotalMilliseconds);
            if (_active is { } active)
            {
                if (!_progressTime.HasValue || now > _progressTime.Value) _progressTime = now;
                if (!_lastProgressPublishAt.HasValue || now - _lastProgressPublishAt.Value >= TimeSpan.FromMilliseconds(100))
                {
                    _lastProgressPublishAt = now;
                    stateChanged = true;
                }
                if (now >= active.PostEnd && gap > GetSampleGapLimitMilliseconds())
                {
                    active.PostTriggerGap = true;
                    active.IntegrityReason ??= "触发后窗口未收到完整的真实遥测样本";
                    completed = CompleteActive(false, "触发后窗口采样中断，部分数据已保全");
                }
            }
            else if (_armed)
            {
                var states = new bool[_configuration.Conditions.Count];
                for (var index = 0; index < _configuration.Conditions.Count; index++)
                {
                    var condition = _configuration.Conditions[index];
                    if (!condition.Enabled)
                    {
                        states[index] = _configuration.MatchMode == CaptureMatchMode.All;
                        continue;
                    }
                    var state = _conditions[index] ??= new ConditionState();
                    if (condition.Signal != CaptureSignal.SampleGap)
                    {
                        states[index] = state.Satisfied;
                        continue;
                    }
                    state.Satisfied = UpdateDuration(condition, state, Matches(condition, gap, state), now);
                    states[index] = state.Satisfied;
                }
                var combined = _configuration.MatchMode == CaptureMatchMode.All ? states.All(value => value) : states.Any(value => value);
                if (_needsRearm)
                {
                    if (!combined) { _needsRearm = false; _status = "已重新布防 · 等待下一次触发"; }
                }
                else if (combined)
                {
                    var selected = -1;
                    for (var index = 0; index < states.Length; index++)
                    {
                        if (states[index] && _configuration.Conditions[index].Enabled
                            && _configuration.Conditions[index].Signal == CaptureSignal.SampleGap)
                        {
                            selected = index;
                            break;
                        }
                    }
                    if (selected >= 0)
                    {
                        triggerReason = DescribeReason(_configuration.Conditions[selected], sample, 0, gap);
                        StartCapture(sample, ring, now, triggerReason, "触发时检测到采样间断，捕获按真实可用样本保全");
                        if (_active is { } gapCapture)
                        {
                            gapCapture.PostTriggerGap = true;
                            gapCapture.IntegrityReason ??= "触发事件由静默计时器检测，触发后窗口缺少连续真实采样";
                            completed = CompleteActive(false, "采样中断后未收到后续真实样本");
                        }
                        else
                        {
                            completed = _instantCompleted;
                            _instantCompleted = null;
                        }
                    }
                }
            }
            stateChanged |= statusBefore != _status;
        }
        if (stateChanged || triggerReason is not null || completed is not null)
            Publish(completed, triggerReason);
        return triggerReason is not null;
    }

    /// <summary>Must run before the telemetry ring is cleared when the source or acquisition ends.</summary>
    public bool EndAcquisition(TelemetryRing ring, string sessionId, bool unexpected, string reason, int protectionCode = 0)
    {
        ArgumentNullException.ThrowIfNull(ring);
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        TelemetryCapture? completed = null;
        string? triggerReason = null;
        lock (_gate)
        {
            if (!StringComparer.Ordinal.Equals(_acquisitionToken, sessionId)) return false;
            var latest = ring.Latest ?? _previousSample;
            var now = DateTimeOffset.UtcNow;
            _instantCompleted = null;
            if (unexpected && latest is { } sample && _armed)
            {
                var gap = _previousSampleTime is { } previousAt ? Math.Max(0, (now - previousAt).TotalMilliseconds) : 0;
                triggerReason = ObserveCore(sample, ring, now, protectionCode, connected: false, gapMilliseconds: gap, statusOnly: true);
            }
            completed = _instantCompleted;
            _instantCompleted = null;
            if (_active is { } active)
            {
                completed = CompleteActive(false, StringComparer.Ordinal.Equals(reason, "采样中断")
                    ? "采样中断，未收到完整触发后窗口"
                    : string.IsNullOrWhiteSpace(reason) ? "采集在触发后窗口完成前结束" : reason);
            }
            _armed = false;
            _needsRearm = false;
            _sessionId = null;
            _acquisitionToken = null;
            _previousSample = null;
            _previousSampleTime = null;
            _recentIntervals.Clear();
            Array.Clear(_conditions);
            _status = unexpected && triggerReason is not null ? "连接中断 · 已保全故障前波形" : "采集结束 · 监听已停止";
        }
        Publish(completed, triggerReason);
        if (completed is null) Changed?.Invoke();
        return completed is not null || triggerReason is not null;
    }

    public void Disarm(string reason = "用户停止监听")
    {
        TelemetryCapture? partial = null;
        lock (_gate)
        {
            if (!_armed && _active is null) return;
            if (_active is { } active)
            {
                partial = MakeRecord(active, postComplete: false, reason);
                _active = null;
                AddRecord(partial);
            }
            _armed = false;
            _needsRearm = false;
            _status = partial is null ? reason : "监听已停止 · 保留部分捕获";
        }
        if (partial is not null) Publish(partial, null);
        else Changed?.Invoke();
    }

    public void RestoreCapture(TelemetryCapture capture)
    {
        ArgumentNullException.ThrowIfNull(capture);
        if (capture.Id == Guid.Empty || capture.Samples.Length > MaximumRetainedSamples) return;
        lock (_gate)
        {
            if (_captures.Any(item => item.Id == capture.Id)) return;
            _captures.Add(capture);
            _retainedSamples += capture.Samples.Length;
            while (_captures.Count > MaximumRetainedCaptures || _retainedSamples > MaximumRetainedSamples)
            {
                var oldest = _captures[0];
                _retainedSamples -= oldest.Samples.Length;
                _captures.RemoveAt(0);
            }
        }
        Changed?.Invoke();
    }

    public TelemetryCapture? Find(Guid id)
    {
        lock (_gate) return _captures.FirstOrDefault(capture => capture.Id == id);
    }

    public TelemetryCapture? UpdateSavedFile(Guid id, string fileName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(fileName);
        TelemetryCapture? updated;
        lock (_gate)
        {
            var index = _captures.FindIndex(capture => capture.Id == id);
            if (index < 0) return null;
            updated = _captures[index] with { CsvFileName = Path.GetFileName(fileName) };
            _captures[index] = updated;
        }
        Changed?.Invoke();
        return updated;
    }

    private static bool IsStatusSignal(CaptureSignal signal) => signal is CaptureSignal.Temperature
        or CaptureSignal.Protection or CaptureSignal.OperatingMode or CaptureSignal.Output or CaptureSignal.ConnectionLoss;

    private string? ObserveCore(in TelemetrySample sample, TelemetryRing ring, DateTimeOffset at, int protectionCode, bool connected,
        double gapMilliseconds, bool statusOnly = false, bool observeStatus = true)
    {
        var states = new bool[_configuration.Conditions.Count];
        var hasFutureState = false;
        for (var index = 0; index < _configuration.Conditions.Count; index++)
        {
            var condition = _configuration.Conditions[index];
            if (!condition.Enabled) { states[index] = _configuration.MatchMode == CaptureMatchMode.All; continue; }
            var state = _conditions[index] ??= new ConditionState();
            var statusSignal = IsStatusSignal(condition.Signal);
            if (statusOnly && !statusSignal
                || !statusOnly && statusSignal && (!observeStatus || _previousStatusTime is { } statusAt && at <= statusAt)
                || state.ObservedAt is { } observedAt && at < observedAt)
            {
                var future = state.ObservedAt is { } knownAt && at < knownAt;
                hasFutureState |= future;
                states[index] = state.Satisfied && !future;
                continue;
            }
            var value = condition.Signal == CaptureSignal.CurrentSlewRate
                ? CurrentSlewRate(sample)
                : GetValue(condition.Signal, sample, protectionCode, connected, gapMilliseconds);
            var matched = Matches(condition, value, state);
            state.Satisfied = UpdateDuration(condition, state, matched, at);
            state.ObservedAt = at;
            states[index] = state.Satisfied;
            state.PreviousValue = value;
            state.HasPrevious = true;
        }
        var combined = _configuration.MatchMode == CaptureMatchMode.All ? states.All(value => value) : states.Any(value => value);
        if (_active is not null) return null;
        if (!_armed) return null;
        if (_needsRearm)
        {
            // Historical points cannot clear a latch established by a later reply-time status event.
            if (!combined && !hasFutureState) { _needsRearm = false; _status = "已重新布防 · 等待下一次触发"; }
            return null;
        }
        if (!combined) return null;
        var selected = -1;
        for (var index = 0; index < states.Length; index++)
        {
            if (states[index] && _configuration.Conditions[index].Enabled)
            {
                selected = index;
                break;
            }
        }
        if (selected < 0) return null;
        var triggerCondition = _configuration.Conditions[selected];
        var reason = DescribeReason(triggerCondition, sample, protectionCode, gapMilliseconds);
        StartCapture(sample, ring, at, reason, triggerCondition.Signal == CaptureSignal.SampleGap
            ? "触发时检测到采样间断，捕获按真实可用样本保全" : null);
        return reason;
    }

    private void StartCapture(in TelemetrySample sample, TelemetryRing ring, DateTimeOffset triggerAt, string reason,
        string? eventIntegrityReason = null)
    {
        var buffer = new TelemetrySample[ring.Capacity];
        var count = ring.Snapshot(buffer);
        var preStart = triggerAt - TimeSpan.FromSeconds(_configuration.PreTriggerSeconds);
        var pre = buffer.AsSpan(0, count).ToArray()
            .Where(point => point.Timestamp >= preStart && point.Timestamp <= triggerAt)
            .OrderBy(point => point.Timestamp).ToList();
        var preGapLimit = EstimateGapLimitMilliseconds(pre);
        var medianInterval = EstimateMedianIntervalMilliseconds(pre);
        var preCoverageTolerance = TimeSpan.FromMilliseconds(Math.Max(20, medianInterval * 2));
        var hasPreGap = HasSampleGap(pre, preGapLimit)
            || pre.Count > 0 && (triggerAt - pre[^1].Timestamp).TotalMilliseconds > Math.Max(preGapLimit, 500);
        var preComplete = _configuration.PreTriggerSeconds <= 0
            || (pre.Count > 0 && pre[0].Timestamp <= preStart + preCoverageTolerance && !hasPreGap);
        var triggerIndex = Math.Max(0, pre.Count - 1);
        var sampleTimestamp = sample.Timestamp;
        var sampleIndex = pre.FindLastIndex(point => point.Timestamp == sampleTimestamp);
        if (sampleIndex >= 0)
        {
            triggerIndex = sampleIndex;
        }
        var integrityReason = !preComplete
            ? hasPreGap ? "预触发窗口存在采样间断" : "预触发窗口历史不足"
            : eventIntegrityReason;
        _active = new ActiveCapture(Guid.NewGuid(), _sessionId ?? "none", reason, triggerAt, pre, triggerIndex,
            preComplete, triggerAt + TimeSpan.FromSeconds(_configuration.PostTriggerSeconds),
            _configuration, _sourceKind, integrityReason);
        _progressTime = triggerAt;
        _lastProgressPublishAt = triggerAt;
        _status = _configuration.PostTriggerSeconds <= 0 ? "触发已完成" : "触发后采集中";
        if (_configuration.PostTriggerSeconds <= 0)
            _instantCompleted = CompleteActive(true, null);
    }

    private TelemetryCapture? AppendPostSample(in TelemetrySample sample, DateTimeOffset at, bool include = true)
    {
        if (_active is not { } active) return null;
        if (include && sample.Timestamp > active.TriggeredAt && sample.Timestamp <= active.PostEnd
            && (active.Samples.Count == 0 || sample.Timestamp > active.Samples[^1].Timestamp))
        {
            if (active.Samples.Count >= MaximumRetainedSamples)
            {
                active.PostTriggerGap = true;
                active.IntegrityReason ??= "捕获已达到样本内存上限";
                return CompleteActive(false, active.IntegrityReason);
            }
            active.Samples.Add(sample);
        }
        if (!include) return null;
        if (at < active.PostEnd) return null;
        return CompleteActive(true, null);
    }

    private TelemetryCapture? CompleteActive(bool postComplete, string? incompleteReason)
    {
        if (_active is not { } active) return null;
        var record = MakeRecord(active, postComplete, incompleteReason);
        _active = null;
        AddRecord(record);
        if (active.Configuration.SingleShot)
        {
            _armed = false;
            _status = record.IsComplete ? "单次捕获完成 · 监听已停止" : "部分捕获已保全 · 监听已停止";
        }
        else
        {
            _needsRearm = true;
            _status = record.IsComplete ? "捕获完成 · 等待条件解除后重新布防" : "部分捕获已保全 · 等待重新布防";
        }
        return record;
    }

    private static TelemetryCapture MakeRecord(ActiveCapture active, bool postComplete, string? incompleteReason)
    {
        var reasons = new[] { active.IntegrityReason, incompleteReason }
            .Where(reason => !string.IsNullOrWhiteSpace(reason))
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        return new TelemetryCapture(active.Id, active.SessionId, active.Reason, active.TriggeredAt,
            active.Samples.Count > 0 && active.Samples[^1].Timestamp > active.TriggeredAt
                ? active.Samples[^1].Timestamp : active.TriggeredAt)
        {
            TriggerIndex = Math.Clamp(active.TriggerIndex, 0, Math.Max(0, active.Samples.Count - 1)),
            PreTriggerComplete = active.PreTriggerComplete,
            PostTriggerComplete = postComplete && !active.PostTriggerGap,
            IncompleteReason = reasons.Length == 0 ? null : string.Join("；", reasons),
            SourceKind = active.SourceKind,
            Configuration = active.Configuration,
            Samples = active.Samples.ToArray()
        };
    }

    private void AddRecord(TelemetryCapture record)
    {
        _captures.Add(record);
        _retainedSamples += record.Samples.Length;
        while (_captures.Count > MaximumRetainedCaptures || _retainedSamples > MaximumRetainedSamples)
        {
            _retainedSamples -= _captures[0].Samples.Length;
            _captures.RemoveAt(0);
        }
    }

    private void Publish(TelemetryCapture? completed, string? triggerReason)
    {
        Changed?.Invoke();
        if (completed is null) return;
        CaptureCompleted?.Invoke(completed);
        if (completed.Configuration.AutoSave) AutoSaveRequested?.Invoke(completed);
    }

    private void AddRecentInterval(double interval)
    {
        if (!double.IsFinite(interval) || interval <= 0) return;
        _recentIntervals.Enqueue(interval);
        while (_recentIntervals.Count > 128) _recentIntervals.Dequeue();
    }

    private double GetSampleGapLimitMilliseconds()
    {
        var intervals = _recentIntervals.OrderBy(value => value).ToArray();
        return intervals.Length == 0 ? 100 : Math.Max(50, intervals[intervals.Length / 2] * 3.5);
    }

    private static double EstimateMedianIntervalMilliseconds(IReadOnlyList<TelemetrySample> samples)
    {
        var intervals = new List<double>(Math.Max(0, samples.Count - 1));
        for (var index = 1; index < samples.Count; index++)
        {
            var interval = (samples[index].Timestamp - samples[index - 1].Timestamp).TotalMilliseconds;
            if (interval > 0 && double.IsFinite(interval)) intervals.Add(interval);
        }
        if (intervals.Count == 0) return 10;
        intervals.Sort();
        return intervals[intervals.Count / 2];
    }

    private static double EstimateGapLimitMilliseconds(IReadOnlyList<TelemetrySample> samples) =>
        Math.Max(50, EstimateMedianIntervalMilliseconds(samples) * 3.5);

    private static bool HasSampleGap(IReadOnlyList<TelemetrySample> samples, double gapLimitMilliseconds)
    {
        for (var index = 1; index < samples.Count; index++)
        {
            var interval = (samples[index].Timestamp - samples[index - 1].Timestamp).TotalMilliseconds;
            if (interval <= 0 || interval > gapLimitMilliseconds) return true;
        }
        return false;
    }

    private static bool UpdateDuration(CaptureCondition condition, ConditionState state, bool matched, DateTimeOffset at)
    {
        if (!matched)
        {
            state.SatisfiedSince = null;
            return false;
        }
        state.SatisfiedSince ??= at;
        return condition.DurationMilliseconds == 0 || at - state.SatisfiedSince.Value >= TimeSpan.FromMilliseconds(condition.DurationMilliseconds);
    }

    private static bool Matches(CaptureCondition condition, double value, ConditionState state) => condition.Comparison switch
    {
        CaptureComparison.GreaterThan => value > condition.Threshold,
        CaptureComparison.GreaterThanOrEqual => value >= condition.Threshold,
        CaptureComparison.LessThan => value < condition.Threshold,
        CaptureComparison.LessThanOrEqual => value <= condition.Threshold,
        CaptureComparison.Equal => value == condition.Threshold,
        CaptureComparison.NotEqual => value != condition.Threshold,
        CaptureComparison.InsideRange => value >= condition.Threshold && value <= condition.UpperThreshold,
        CaptureComparison.OutsideRange => value < condition.Threshold || value > condition.UpperThreshold,
        CaptureComparison.RisingEdge => state.HasPrevious && state.PreviousValue <= condition.Threshold && value > condition.Threshold,
        CaptureComparison.FallingEdge => state.HasPrevious && state.PreviousValue >= condition.Threshold && value < condition.Threshold,
        CaptureComparison.Changed => state.HasPrevious && value != state.PreviousValue,
        _ => false
    };

    private double CurrentSlewRate(in TelemetrySample sample)
    {
        if (_previousSample is not { } previous || _previousSampleTime is not { } time) return 0;
        var seconds = (sample.Timestamp - time).TotalSeconds;
        return seconds > 0 && seconds * 1000 <= GetSampleGapLimitMilliseconds()
            ? (sample.Current - previous.Current) / seconds : 0;
    }

    private static double GetValue(CaptureSignal signal, in TelemetrySample sample, int protectionCode, bool connected, double gapMilliseconds) => signal switch
    {
        CaptureSignal.Voltage => sample.Voltage,
        CaptureSignal.Current => sample.Current,
        CaptureSignal.Power => sample.Power,
        CaptureSignal.Temperature => sample.Temperature,
        CaptureSignal.Protection => protectionCode != 0 ? protectionCode : sample.Mode == OperatingMode.Fault ? 1 : 0,
        CaptureSignal.OperatingMode => (int)sample.Mode,
        CaptureSignal.Output => sample.OutputOn ? 1 : 0,
        CaptureSignal.ConnectionLoss => connected ? 0 : 1,
        CaptureSignal.SampleGap => gapMilliseconds,
        _ => double.NaN
    };

    private static string DescribeReason(CaptureCondition? condition, in TelemetrySample sample, int protection, double gap)
    {
        if (condition is null) return "组合触发条件已满足";
        return condition.Signal switch
        {
            CaptureSignal.Protection => protection is >= 1 and <= 6 ? $"保护事件 · {ProtectionName(protection)}" : "保护事件 · 波形进入保护模式",
            CaptureSignal.ConnectionLoss => "采集连接中断",
            CaptureSignal.SampleGap => $"采样间断 · {gap:0} ms",
            CaptureSignal.Voltage => $"电压触发 · {sample.Voltage:0.###} V",
            CaptureSignal.Current => $"电流触发 · {sample.Current:0.###} A",
            CaptureSignal.Power => $"功率触发 · {sample.Power:0.###} W",
            CaptureSignal.Temperature => $"温度触发 · {sample.Temperature:0.#} °C",
            CaptureSignal.CurrentSlewRate => "电流变化率触发",
            CaptureSignal.OperatingMode => $"工作模式触发 · {sample.Mode}",
            CaptureSignal.Output => $"输出状态触发 · {(sample.OutputOn ? "ON" : "OFF")}",
            _ => "组合触发条件已满足"
        };
    }

    private static string ProtectionName(int code) => code switch
    {
        1 => "OVP 过压", 2 => "OCP 过流", 3 => "OPP 过功率", 4 => "OTP 过温", 5 => "RPP 反接保护", 6 => "UVP 欠压", _ => "未知保护"
    };
}
