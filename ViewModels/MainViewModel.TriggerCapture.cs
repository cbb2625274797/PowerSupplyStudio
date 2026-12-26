using System.Collections.ObjectModel;
using System.Collections.Specialized;
using System.Threading.Channels;
using System.Windows.Input;
using System.IO;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel
{
    private readonly TelemetryCaptureStore _captureStore;
    private readonly Func<TelemetryCapture, CancellationToken, Task<string>> _saveCaptureAsync;
    // Queue/retry state holds IDs only; sample arrays stay within engine retention.
    private readonly Channel<Guid> _captureSaveQueue = Channel.CreateBounded<Guid>(
        new BoundedChannelOptions(4) { FullMode = BoundedChannelFullMode.Wait, SingleReader = true, SingleWriter = false });
    private readonly object _captureSaveGate = new();
    private readonly HashSet<Guid> _queuedCaptureSaves = [];
    private readonly HashSet<Guid> _pendingCaptureSaves = [];
    private readonly HashSet<Guid> _failedCaptureSaves = [];
    private bool _completingCaptureSaves;
    private Task? _captureSaveWorker;
    private string? _triggerSessionToken;
    private string _triggerCaptureStatus = "未布防 · 规则仅监听遥测";
    private string _triggerPreview = "等待触发";
    private double _triggerThreshold = 2;
    private double _triggerUpperThreshold = 5;
    private double _triggerPreSeconds = 30;
    private double _triggerPostSeconds = 15;
    private double _triggerDurationMilliseconds = 100;
    private CaptureSignal _triggerSignal = CaptureSignal.Current;
    private CaptureComparison _triggerComparison = CaptureComparison.GreaterThan;
    private CaptureMatchMode _triggerMatchMode = CaptureMatchMode.All;
    private bool _triggerSingleShot = true;
    private bool _triggerAutoSave = true;
    private bool _loadingCaptureRules;
    private bool _triggerRulesValid = true;
    private int _triggerSettingsVersion;
    private CancellationTokenSource? _triggerSettingsDebounce;
    private Task? _captureRulesSaveTask;
    private string? _triggerSaveError;
    private object? _triggerAcquisitionIdentity;
    private ITelemetrySource? _triggerSource;
    internal bool TriggerCapturePanelVisible { get; set; }

    public TelemetryTriggerEngine TriggerEngine { get; } = new();
    public ObservableCollection<TelemetryCapture> TriggerCaptures { get; } = [];
    public ObservableCollection<CaptureConditionEditor> TriggerConditions { get; } = [];
    public ICommand ArmTriggerCommand { get; private set; } = null!;
    public ICommand DisarmTriggerCommand { get; private set; } = null!;
    public ICommand AddTriggerConditionCommand { get; private set; } = null!;
    public ICommand RemoveTriggerConditionCommand { get; private set; } = null!;
    public ICommand SaveCaptureCommand { get; private set; } = null!;
    public ICommand SelectCaptureCommand { get; private set; } = null!;
    public CaptureConditionEditor? SelectedCaptureCondition { get; private set; }
    public TelemetryCapture? SelectedTriggerCapture { get; private set; }
    public string TriggerCaptureStatus { get => _triggerCaptureStatus; private set => SetProperty(ref _triggerCaptureStatus, value); }
    public string? TriggerSaveError { get => _triggerSaveError; private set => SetProperty(ref _triggerSaveError, value); }
    public string TriggerPreview { get => _triggerPreview; private set => SetProperty(ref _triggerPreview, value); }
    public double TriggerThreshold { get => _triggerThreshold; set { if (SetProperty(ref _triggerThreshold, Math.Clamp(value, -300, 300))) UpdateFirstCondition(editor => editor.Threshold = value); } }
    public double TriggerUpperThreshold { get => _triggerUpperThreshold; set { if (SetProperty(ref _triggerUpperThreshold, Math.Clamp(value, -300, 300))) UpdateFirstCondition(editor => editor.UpperThreshold = value); } }
    public double TriggerPreSeconds { get => _triggerPreSeconds; set { if (SetProperty(ref _triggerPreSeconds, Math.Clamp(value, 0, 300))) UpdateTriggerConfiguration(); } }
    public double TriggerPostSeconds { get => _triggerPostSeconds; set { if (SetProperty(ref _triggerPostSeconds, Math.Clamp(value, 0, 120))) UpdateTriggerConfiguration(); } }
    public double TriggerDurationMilliseconds { get => _triggerDurationMilliseconds; set { if (SetProperty(ref _triggerDurationMilliseconds, Math.Clamp(value, 0, 600_000))) UpdateFirstCondition(editor => editor.DurationMilliseconds = (int)value); } }
    public CaptureSignal TriggerSignal { get => _triggerSignal; set { if (SetProperty(ref _triggerSignal, value)) UpdateFirstCondition(editor => editor.Signal = value); } }
    public CaptureComparison TriggerComparison { get => _triggerComparison; set { if (SetProperty(ref _triggerComparison, value)) UpdateFirstCondition(editor => editor.Comparison = value); } }
    public CaptureMatchMode TriggerMatchMode { get => _triggerMatchMode; set { if (SetProperty(ref _triggerMatchMode, value)) UpdateTriggerConfiguration(); } }
    public bool TriggerSingleShot { get => _triggerSingleShot; set { if (SetProperty(ref _triggerSingleShot, value)) UpdateTriggerConfiguration(); } }
    public bool TriggerAutoSave { get => _triggerAutoSave; set { if (SetProperty(ref _triggerAutoSave, value)) UpdateTriggerConfiguration(); } }
    public bool IsTriggerArmed => TriggerEngine.IsArmed;
    public bool IsTriggerCapturing => TriggerEngine.IsCapturing;
    public double TriggerProgress => TriggerEngine.Progress;
    public string TriggerStatus => TriggerEngine.Status;
    public bool CanArmTrigger => _triggerRulesValid && !TriggerEngine.IsArmed && HasTelemetry && !IsReplaying && _triggerSessionToken is not null;
    public bool CanEditTriggerConfiguration => !TriggerEngine.IsArmed;
    public IReadOnlyList<CaptureChoice> CaptureSignals { get; } = Enum.GetValues<CaptureSignal>()
        .Select(value => new CaptureChoice(value, value switch
        {
            CaptureSignal.Voltage => "电压 / V",
            CaptureSignal.Current => "电流 / A",
            CaptureSignal.Power => "功率 / W",
            CaptureSignal.CurrentSlewRate => "电流变化率 / A·s⁻¹",
            CaptureSignal.Temperature => "温度 / °C",
            CaptureSignal.Protection => "保护状态",
            CaptureSignal.OperatingMode => "CV / CC 模式",
            CaptureSignal.Output => "输出开关",
            CaptureSignal.ConnectionLoss => "设备断连",
            CaptureSignal.SampleGap => "采样中断 / ms",
            _ => value.ToString()
        })).ToArray();
    public IReadOnlyList<CaptureChoice> CaptureComparisons { get; } = Enum.GetValues<CaptureComparison>()
        .Select(value => new CaptureChoice(value, value switch
        {
            CaptureComparison.GreaterThan => "> 高于",
            CaptureComparison.GreaterThanOrEqual => "≥ 不低于",
            CaptureComparison.LessThan => "< 低于",
            CaptureComparison.LessThanOrEqual => "≤ 不高于",
            CaptureComparison.Equal => "= 等于",
            CaptureComparison.NotEqual => "≠ 不等于",
            CaptureComparison.InsideRange => "区间内",
            CaptureComparison.OutsideRange => "区间外",
            CaptureComparison.RisingEdge => "上升沿",
            CaptureComparison.FallingEdge => "下降沿",
            CaptureComparison.Changed => "状态改变",
            _ => value.ToString()
        })).ToArray();
    public IReadOnlyList<CaptureChoice> CaptureMatchModes { get; } = Enum.GetValues<CaptureMatchMode>()
        .Select(value => new CaptureChoice(value, value == CaptureMatchMode.All ? "全部满足" : "任一满足")).ToArray();
    public IReadOnlyList<int> TriggerDurationChoices { get; } = [0, 50, 100, 200, 500, 1000];
    public IReadOnlyList<int> TriggerWindowChoices { get; } = [0, 1, 5, 10, 15, 30, 60];

    private void InitializeTriggerCapture()
    {
        TriggerConditions.CollectionChanged += OnTriggerConditionsChanged;
        TriggerEngine.Changed += OnTriggerEngineChanged;
        TriggerEngine.CaptureCompleted += capture => UiDispatcher.Post(() =>
        {
            if (TriggerCaptures.All(item => item.Id != capture.Id)) TriggerCaptures.Insert(0, capture);
            SelectedTriggerCapture = capture;
            TriggerPreview = $"{capture.Reason} · {capture.Samples.Length:N0} 点 · {(capture.IsComplete ? "完整" : "部分保全")}";
            TriggerSaveError = null;
            OnPropertyChanged(nameof(SelectedTriggerCapture));
        });
        TriggerEngine.AutoSaveRequested += QueueCaptureAutoSave;
        _captureSaveWorker = Task.Run(ProcessCaptureSaveQueueAsync);
        ArmTriggerCommand = new AsyncRelayCommand(ArmTriggerAsync, () => CanArmTrigger);
        DisarmTriggerCommand = new RelayCommand(() => TriggerEngine.Disarm(), () => TriggerEngine.IsArmed);
        AddTriggerConditionCommand = new RelayCommand(AddTriggerCondition, () => CanEditTriggerConfiguration && TriggerConditions.Count < 8);
        RemoveTriggerConditionCommand = new RelayCommand(parameter =>
        {
            if (parameter is CaptureConditionEditor condition && TriggerConditions.Count > 1) TriggerConditions.Remove(condition);
        }, parameter => CanEditTriggerConfiguration && TriggerConditions.Count > 1 && parameter is CaptureConditionEditor);
        SaveCaptureCommand = CreateAsyncCommand(SaveCaptureAsync, parameter => parameter is Guid id && TriggerEngine.Find(id) is not null);
        SelectCaptureCommand = new RelayCommand(parameter => SelectCapture(parameter), parameter => parameter is Guid id && TriggerEngine.Find(id) is not null);
        RestoreTriggerConfiguration(CaptureRuleSet.CreateDefault());
        _ = LoadSavedCapturesAsync();
    }

    private async Task LoadSavedCapturesAsync()
    {
        try
        {
            var saved = await _captureStore.LoadRecentAsync(TelemetryTriggerEngine.MaximumRetainedCaptures, _lifetime.Token);
            await UiDispatcher.InvokeAsync(() =>
            {
                if (Volatile.Read(ref _disposed) != 0) return;
                foreach (var capture in saved.Reverse()) TriggerEngine.RestoreCapture(capture);
            });
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested) { }
        catch (Exception exception) { AddLog("WARN", $"读取故障捕获记录失败：{exception.Message}"); }
    }

    private void QueueCaptureAutoSave(TelemetryCapture capture)
    {
        lock (_captureSaveGate)
        {
            if (_completingCaptureSaves) return;
            PruneCaptureSaveIds();
            QueueCaptureAutoSaveCore(capture);
            PromotePendingCaptureSaves();
        }
    }

    // These helpers run under _captureSaveGate. I/O failures await explicit manual
    // save, not automatic retries (including the shutdown reconciliation).
    private void QueueCaptureAutoSaveCore(TelemetryCapture capture)
    {
        var retained = TriggerEngine.Find(capture.Id);
        if (retained is null || !retained.Configuration.AutoSave || retained.CsvFileName is not null
            || _queuedCaptureSaves.Contains(capture.Id) || _pendingCaptureSaves.Contains(capture.Id)
            || _failedCaptureSaves.Contains(capture.Id)) return;
        if (_captureSaveQueue.Writer.TryWrite(capture.Id)) _queuedCaptureSaves.Add(capture.Id);
        else if (_pendingCaptureSaves.Count < TelemetryTriggerEngine.MaximumRetainedCaptures)
            _pendingCaptureSaves.Add(capture.Id);
    }

    private void PruneCaptureSaveIds()
    {
        var retained = TriggerEngine.Captures.Select(capture => capture.Id).ToHashSet();
        _pendingCaptureSaves.RemoveWhere(id => !retained.Contains(id));
        _failedCaptureSaves.RemoveWhere(id => !retained.Contains(id));
    }

    private void PromotePendingCaptureSaves()
    {
        foreach (var id in _pendingCaptureSaves.ToArray())
        {
            var capture = TriggerEngine.Find(id);
            if (capture is null || capture.CsvFileName is not null || _failedCaptureSaves.Contains(id))
            {
                _pendingCaptureSaves.Remove(id);
                continue;
            }
            if (!_captureSaveQueue.Writer.TryWrite(id)) break;
            _pendingCaptureSaves.Remove(id);
            _queuedCaptureSaves.Add(id);
        }
        if (_completingCaptureSaves && _pendingCaptureSaves.Count == 0) _captureSaveQueue.Writer.TryComplete();
    }

    private void CompleteCaptureSaveQueue()
    {
        lock (_captureSaveGate)
        {
            PruneCaptureSaveIds();
            foreach (var capture in TriggerEngine.Captures) QueueCaptureAutoSaveCore(capture);
            _completingCaptureSaves = true;
            PromotePendingCaptureSaves();
        }
    }

    private async Task ProcessCaptureSaveQueueAsync()
    {
        await foreach (var id in _captureSaveQueue.Reader.ReadAllAsync().ConfigureAwait(false))
        {
            TelemetryCapture? capture;
            lock (_captureSaveGate)
            {
                capture = TriggerEngine.Find(id);
                // Dequeue freed a slot even if this ID was evicted from the engine.
                PromotePendingCaptureSaves();
            }
            try
            {
                if (capture is null || capture.CsvFileName is not null) continue;
                var file = await _saveCaptureAsync(capture, CancellationToken.None).ConfigureAwait(false);
                var updated = TriggerEngine.UpdateSavedFile(capture.Id, file);
                if (updated is not null) UiDispatcher.Post(() =>
                {
                    ReplaceCapture(updated);
                    TriggerSaveError = null;
                });
                AddLog("INFO", $"故障捕获已保存：{file}");
            }
            catch (Exception exception)
            {
                lock (_captureSaveGate) _failedCaptureSaves.Add(id);
                AddLog("ERROR", $"故障捕获自动保存失败：{exception.Message}");
                UiDispatcher.Post(() =>
                {
                    TriggerSaveError = exception.Message;
                    TriggerCaptureStatus = $"保存失败 · {exception.Message}";
                });
            }
            finally
            {
                lock (_captureSaveGate)
                {
                    _queuedCaptureSaves.Remove(id);
                    PruneCaptureSaveIds();
                    PromotePendingCaptureSaves();
                }
            }
        }
    }

    private Task ArmTriggerAsync()
    {
        if (!CanArmTrigger || _triggerSessionToken is not { } token || !HasTelemetry || IsReplaying)
            throw new InvalidOperationException("布防需要当前有效且非回放的实时遥测。");
        TriggerEngine.Arm(Ring, token, sourceKind: IsSimulated ? "simulation" : "hardware");
        TriggerCaptureStatus = "监听中 · 仅观察遥测，不会控制电源";
        NotifyTriggerCapture();
        return Task.CompletedTask;
    }

    private async Task SaveCaptureAsync(object? parameter)
    {
        if (parameter is not Guid id || TriggerEngine.Find(id) is not { } capture)
            throw new InvalidOperationException("所选捕获已不存在。");
        try
        {
            var file = await _saveCaptureAsync(capture, _lifetime.Token);
            if (TriggerEngine.UpdateSavedFile(id, file) is { } updated) ReplaceCapture(updated);
            TriggerSaveError = null;
            TriggerCaptureStatus = $"捕获已保存 · {file}";
            AddLog("INFO", $"手动保存故障捕获：{file}");
        }
        catch (Exception exception)
        {
            TriggerSaveError = exception.Message;
            TriggerCaptureStatus = $"保存失败 · {exception.Message}";
            throw;
        }
    }

    private void SelectCapture(object? parameter)
    {
        if (parameter is not Guid id) return;
        var capture = TriggerEngine.Find(id);
        if (capture is null) return;
        SelectedTriggerCapture = capture;
        TriggerPreview = $"{capture.Reason} · {capture.Samples.Length:N0} 点 · {(capture.IsComplete ? "完整" : "部分保全")}";
        OnPropertyChanged(nameof(SelectedTriggerCapture));
        CommandManager.InvalidateRequerySuggested();
    }

    private void ReplaceCapture(TelemetryCapture capture)
    {
        var index = -1;
        for (var i = 0; i < TriggerCaptures.Count; i++) if (TriggerCaptures[i].Id == capture.Id) { index = i; break; }
        if (index >= 0) TriggerCaptures[index] = capture;
        if (SelectedTriggerCapture?.Id == capture.Id) SelectedTriggerCapture = capture;
        OnPropertyChanged(nameof(SelectedTriggerCapture));
    }

    private void AddTriggerCondition()
    {
        if (!CanEditTriggerConfiguration || TriggerConditions.Count >= 8) return;
        var condition = new CaptureConditionEditor(new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 12), UpdateTriggerConfiguration);
        TriggerConditions.Add(condition);
        CommandManager.InvalidateRequerySuggested();
    }

    private void OnTriggerConditionsChanged(object? sender, NotifyCollectionChangedEventArgs args)
    {
        CommandManager.InvalidateRequerySuggested();
        UpdateTriggerConfiguration();
    }

    private void UpdateFirstCondition(Action<CaptureConditionEditor> update)
    {
        if (TriggerConditions.Count == 0)
        {
            if (!_loadingCaptureRules) AddTriggerCondition();
            if (TriggerConditions.Count == 0) return;
        }
        update(TriggerConditions[0]);
    }

    private void UpdateTriggerConfiguration()
    {
        if (_loadingCaptureRules || TriggerEngine.IsArmed) return;
        _triggerSettingsDebounce?.Cancel();
        var version = ++_triggerSettingsVersion;
        try
        {
            if (TriggerConditions.Any(condition => !condition.IsValid))
                throw new ArgumentException("阈值或持续时间输入未完成或超出当前信号范围。");
            var rules = new CaptureRuleSet(TriggerMatchMode, TriggerConditions.Select(condition => condition.ToModel()).ToArray(),
                TriggerPreSeconds, TriggerPostSeconds, TriggerSingleShot, TriggerAutoSave);
            TriggerEngine.Configure(rules);
            _triggerRulesValid = true;
            var snapshot = CreateCurrentSettingsSnapshot() with { CaptureRules = rules };
            Volatile.Write(ref _settingsSaveRequested, 1);
            TriggerSaveError = null;
            TriggerCaptureStatus = "规则已更新 · 正在保存";
            var debounce = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            _triggerSettingsDebounce = debounce;
            _captureRulesSaveTask = PersistTriggerSettingsAsync(snapshot, version, debounce);
        }
        catch (Exception exception) when (exception is ArgumentException or InvalidOperationException)
        {
            _triggerRulesValid = false;
            TriggerCaptureStatus = "规则无效 · " + exception.Message;
        }
        NotifyTriggerCapture();
    }

    private async Task PersistTriggerSettingsAsync(AppSettings settings, int version, CancellationTokenSource debounce)
    {
        try
        {
            await Task.Delay(250, debounce.Token).ConfigureAwait(false);
            await _settingsStore.SaveAsync(settings, debounce.Token).ConfigureAwait(false);
            await UiDispatcher.InvokeAsync(() =>
            {
                if (version == _triggerSettingsVersion && !TriggerEngine.IsArmed && _triggerRulesValid
                    && RulesEqual(TriggerEngine.Configuration, settings.CaptureRules))
                    TriggerCaptureStatus = "规则已保存 · 未布防";
            });
        }
        catch (OperationCanceledException) when (debounce.IsCancellationRequested) { }
        catch (Exception exception)
        {
            AddLog("ERROR", $"保存触发规则失败：{exception.Message}");
            UiDispatcher.Post(() =>
            {
                if (version != _triggerSettingsVersion) return;
                TriggerSaveError = exception.Message;
                TriggerCaptureStatus = "规则已更新，但本地保存失败 · " + exception.Message;
            });
        }
        finally
        {
            await UiDispatcher.InvokeAsync(() =>
            {
                if (ReferenceEquals(_triggerSettingsDebounce, debounce)) _triggerSettingsDebounce = null;
            });
            debounce.Dispose();
        }
    }

    private static bool RulesEqual(CaptureRuleSet left, CaptureRuleSet right) =>
        left.MatchMode == right.MatchMode && left.PreTriggerSeconds == right.PreTriggerSeconds
        && left.PostTriggerSeconds == right.PostTriggerSeconds && left.SingleShot == right.SingleShot
        && left.AutoSave == right.AutoSave && left.Conditions.SequenceEqual(right.Conditions);

    private AppSettings CreateCurrentSettingsSnapshot() => new(
        VoltageSetpoint,
        CurrentSetpoint,
        Presets.Select(preset => new PresetSettings(preset.Name, preset.Voltage, preset.Current, preset.Enabled)).ToList())
    {
        WaveIndex = WaveIndex,
        MeterIndex = MeterIndex,
        CaptureRules = CurrentCaptureRules
    };

    internal async Task ApiConfigureCaptureAsync(CaptureRuleSet rules, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(rules);
        rules.Validate();
        cancellationToken.ThrowIfCancellationRequested();
        AppSettings? snapshot = null;
        await UiDispatcher.InvokeAsync(() =>
        {
            if (TriggerEngine.IsArmed) throw new InvalidOperationException("请先停止触发监听，再更新规则。");
            RestoreTriggerConfiguration(rules);
            snapshot = CreateCurrentSettingsSnapshot() with { CaptureRules = rules };
            Volatile.Write(ref _settingsSaveRequested, 1);
        });
        try
        {
            await _settingsStore.SaveAsync(snapshot!, cancellationToken).ConfigureAwait(false);
            await UiDispatcher.InvokeAsync(() =>
            {
                TriggerSaveError = null;
                if (!TriggerEngine.IsArmed) TriggerCaptureStatus = "规则已保存 · 未布防";
            });
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            UiDispatcher.Post(() =>
            {
                TriggerSaveError = exception.Message;
                TriggerCaptureStatus = "规则已更新，但本地保存失败 · " + exception.Message;
            });
            throw;
        }
    }

    internal void RestoreTriggerConfiguration(CaptureRuleSet rules)
    {
        rules.Validate();
        _triggerSettingsDebounce?.Cancel();
        ++_triggerSettingsVersion;
        _triggerRulesValid = true;
        _loadingCaptureRules = true;
        try
        {
            TriggerEngine.Configure(rules);
            TriggerMatchMode = rules.MatchMode;
            TriggerPreSeconds = rules.PreTriggerSeconds;
            TriggerPostSeconds = rules.PostTriggerSeconds;
            TriggerSingleShot = rules.SingleShot;
            TriggerAutoSave = rules.AutoSave;
            TriggerConditions.Clear();
            foreach (var condition in rules.Conditions)
                TriggerConditions.Add(new CaptureConditionEditor(condition, UpdateTriggerConfiguration));
            if (rules.Conditions.Count > 0)
            {
                TriggerSignal = rules.Conditions[0].Signal;
                TriggerComparison = rules.Conditions[0].Comparison;
                TriggerThreshold = rules.Conditions[0].Threshold;
                TriggerUpperThreshold = rules.Conditions[0].UpperThreshold;
                TriggerDurationMilliseconds = rules.Conditions[0].DurationMilliseconds;
            }
        }
        finally { _loadingCaptureRules = false; }
        NotifyTriggerCapture();
    }

    internal void SyncTriggerAcquisition(ITelemetrySource? source, bool force = false)
    {
        object? identity = source is IDp200Session ble ? ble.MeasurementIdentity : source;
        if (!force && ReferenceEquals(source, _triggerSource) && ReferenceEquals(identity, _triggerAcquisitionIdentity)) return;
        var oldSource = _triggerSource;
        var oldToken = _triggerSessionToken;
        if (oldSource is not null && oldToken is not null && (TriggerEngine.IsArmed || TriggerEngine.IsCapturing))
        {
            var unexpected = oldSource is IDeviceSession device &&
                (!device.IsConnected || device is IDp200Session oldBle && !oldBle.IsMeasuring && !oldBle.StatusText.Contains("已停止采集", StringComparison.Ordinal));
            var reason = unexpected ? "连接中断，触发后窗口不完整" : "采集已结束，触发后窗口不完整";
            TriggerEngine.EndAcquisition(Ring, oldToken, unexpected, reason);
        }
        _triggerSource = source;
        _triggerAcquisitionIdentity = identity;
        _triggerSessionToken = source is null ? null : Guid.NewGuid().ToString("N");
        NotifyTriggerCapture();
    }

    internal void ObserveTriggerSample(in TelemetrySample sample, int protectionCode = 0, bool observeStatus = true)
    {
        if (_triggerSessionToken is null || (!TriggerEngine.IsArmed && !TriggerEngine.IsCapturing)) return;
        TriggerEngine.ObserveSample(sample, Ring, protectionCode, observeStatus: observeStatus);
    }

    internal void ObserveTriggerStatus(in TelemetrySample sample, int protectionCode, bool connected)
    {
        if (_triggerSessionToken is null || (!TriggerEngine.IsArmed && !TriggerEngine.IsCapturing)) return;
        TriggerEngine.ObserveStatus(sample, Ring, protectionCode, connected);
    }

    private void OnTriggerEngineChanged() => UiDispatcher.Post(() =>
    {
        var captures = TriggerEngine.Captures;
        var retained = captures.Select(capture => capture.Id).ToHashSet();
        for (var index = TriggerCaptures.Count - 1; index >= 0; index--)
            if (!retained.Contains(TriggerCaptures[index].Id)) TriggerCaptures.RemoveAt(index);
        foreach (var capture in captures.Reverse())
        {
            var index = -1;
            for (var i = 0; i < TriggerCaptures.Count; i++) if (TriggerCaptures[i].Id == capture.Id) { index = i; break; }
            if (index < 0) TriggerCaptures.Insert(0, capture);
            else if (!ReferenceEquals(TriggerCaptures[index], capture)) TriggerCaptures[index] = capture;
        }
        TriggerCaptureStatus = TriggerEngine.Status;
        if (SelectedTriggerCapture is { } selected && !retained.Contains(selected.Id))
        {
            SelectedTriggerCapture = null;
            OnPropertyChanged(nameof(SelectedTriggerCapture));
        }
        if (SelectedTriggerCapture is null && TriggerCaptures.Count > 0) SelectCapture(TriggerCaptures[0].Id);
        NotifyTriggerCapture();
    });

    private void NotifyTriggerCapture()
    {
        OnPropertyChanged(nameof(IsTriggerArmed));
        OnPropertyChanged(nameof(IsTriggerCapturing));
        OnPropertyChanged(nameof(TriggerProgress));
        OnPropertyChanged(nameof(TriggerStatus));
        OnPropertyChanged(nameof(CanArmTrigger));
        OnPropertyChanged(nameof(CanEditTriggerConfiguration));
        CommandManager.InvalidateRequerySuggested();
    }

    internal CaptureRuleSet CurrentCaptureRules => TriggerEngine.Configuration;
    internal IReadOnlyList<TelemetryCapture> CurrentCaptures => TriggerEngine.Captures;
    internal string? TriggerSessionToken => _triggerSessionToken;
    internal void SetTriggerAcquisition(string? token) { _triggerSessionToken = token; NotifyTriggerCapture(); }
    internal void ApiConfigureCapture(CaptureRuleSet rules) => _ = ApiConfigureCaptureAsync(rules, _lifetime.Token);
    internal void ApiArmCapture(string expectedSessionId)
    {
        if (!CanArmTrigger || _triggerSessionToken is not { } token) throw new InvalidOperationException("No live telemetry for trigger capture.");
        var sourceKind = IsSimulated ? "simulation" : "hardware";
        TriggerEngine.Arm(Ring, token, expectedSessionId, sourceKind);
        NotifyTriggerCapture();
    }
    internal void ApiDisarmCapture() { TriggerEngine.Disarm(); NotifyTriggerCapture(); }
    internal TelemetryCapture? LoadCapture(Guid id) => TriggerEngine.Find(id);
    internal Task<string> SaveCaptureFileAsync(Guid id, CancellationToken token) =>
        _saveCaptureAsync(TriggerEngine.Find(id) ?? throw new FileNotFoundException("Capture does not exist."), token);

    public sealed class CaptureConditionEditor : ObservableObject
    {
        private readonly Action _changed;
        private CaptureSignal _signal;
        private CaptureComparison _comparison;
        private double _threshold;
        private double _upperThreshold;
        private string _thresholdText;
        private string _upperThresholdText;
        private int _durationMilliseconds;
        private string _durationMillisecondsText;
        private bool _enabled;

        public CaptureConditionEditor(CaptureCondition condition, Action changed)
        {
            _changed = changed;
            _signal = condition.Signal;
            _comparison = condition.Comparison;
            _threshold = condition.Threshold;
            _upperThreshold = condition.UpperThreshold;
            _thresholdText = FormatThreshold(condition.Threshold);
            _upperThresholdText = FormatThreshold(condition.UpperThreshold);
            _durationMilliseconds = condition.DurationMilliseconds;
            _durationMillisecondsText = condition.DurationMilliseconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
            _enabled = condition.Enabled;
        }

        public CaptureSignal Signal
        {
            get => _signal;
            set
            {
                if (!SetProperty(ref _signal, value)) return;
                OnPropertyChanged(nameof(Unit));
                OnPropertyChanged(nameof(Minimum));
                OnPropertyChanged(nameof(Maximum));
                OnPropertyChanged(nameof(Step));
                OnPropertyChanged(nameof(Decimals));
                OnPropertyChanged(nameof(AllowDuration));
                OnPropertyChanged(nameof(IsValid));
                if (!AllowDuration && !string.Equals(DurationMillisecondsText, "0", StringComparison.Ordinal))
                    DurationMillisecondsText = "0";
                else
                    _changed();
            }
        }

        public CaptureComparison Comparison
        {
            get => _comparison;
            set
            {
                if (!SetProperty(ref _comparison, value)) return;
                OnPropertyChanged(nameof(ShowUpperThreshold));
                OnPropertyChanged(nameof(AllowDuration));
                if (!AllowDuration && !string.Equals(DurationMillisecondsText, "0", StringComparison.Ordinal))
                    DurationMillisecondsText = "0";
                else
                    _changed();
            }
        }

        public double Threshold
        {
            get => _threshold;
            set
            {
                if (!SetProperty(ref _threshold, value)) return;
                _thresholdText = FormatThreshold(value);
                OnPropertyChanged(nameof(ThresholdText));
                OnPropertyChanged(nameof(IsValid));
                _changed();
            }
        }

        public double UpperThreshold
        {
            get => _upperThreshold;
            set
            {
                if (!SetProperty(ref _upperThreshold, value)) return;
                _upperThresholdText = FormatThreshold(value);
                OnPropertyChanged(nameof(UpperThresholdText));
                OnPropertyChanged(nameof(IsValid));
                _changed();
            }
        }

        public string ThresholdText
        {
            get => _thresholdText;
            set
            {
                if (!SetProperty(ref _thresholdText, value ?? string.Empty)) return;
                if (TryParseThreshold(_thresholdText, out var parsed)) SetProperty(ref _threshold, parsed, nameof(Threshold));
                OnPropertyChanged(nameof(IsValid));
                _changed();
            }
        }

        public string UpperThresholdText
        {
            get => _upperThresholdText;
            set
            {
                if (!SetProperty(ref _upperThresholdText, value ?? string.Empty)) return;
                if (TryParseThreshold(_upperThresholdText, out var parsed)) SetProperty(ref _upperThreshold, parsed, nameof(UpperThreshold));
                OnPropertyChanged(nameof(IsValid));
                _changed();
            }
        }

        public int DurationMilliseconds
        {
            get => _durationMilliseconds;
            set
            {
                if (!SetProperty(ref _durationMilliseconds, value)) return;
                _durationMillisecondsText = value.ToString(System.Globalization.CultureInfo.InvariantCulture);
                OnPropertyChanged(nameof(DurationMillisecondsText));
                OnPropertyChanged(nameof(IsValid));
                _changed();
            }
        }
        public string DurationMillisecondsText
        {
            get => _durationMillisecondsText;
            set
            {
                if (!SetProperty(ref _durationMillisecondsText, value ?? string.Empty)) return;
                if (int.TryParse(_durationMillisecondsText, System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var parsed) && parsed is >= 0 and <= 600_000)
                    SetProperty(ref _durationMilliseconds, parsed, nameof(DurationMilliseconds));
                OnPropertyChanged(nameof(IsValid));
                _changed();
            }
        }
        public bool Enabled { get => _enabled; set { if (SetProperty(ref _enabled, value)) _changed(); } }
        public string Unit => Signal switch
        {
            CaptureSignal.Voltage => "V",
            CaptureSignal.Current => "A",
            CaptureSignal.CurrentSlewRate => "A/s",
            CaptureSignal.Power => "W",
            CaptureSignal.Temperature => "°C",
            CaptureSignal.Protection => "code",
            CaptureSignal.OperatingMode => "mode",
            CaptureSignal.Output => "state",
            CaptureSignal.ConnectionLoss => "event",
            CaptureSignal.SampleGap => "ms",
            _ => string.Empty
        };
        public double Minimum => Signal == CaptureSignal.CurrentSlewRate ? -Maximum : 0;
        public double Maximum => Signal switch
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
            _ => 100
        };
        public double Step => Signal switch
        {
            CaptureSignal.Voltage or CaptureSignal.Current => 0.001,
            CaptureSignal.CurrentSlewRate or CaptureSignal.Power or CaptureSignal.Temperature => 0.1,
            CaptureSignal.Protection or CaptureSignal.OperatingMode or CaptureSignal.Output or CaptureSignal.ConnectionLoss => 1,
            CaptureSignal.SampleGap => 1,
            _ => 0.1
        };
        public int Decimals => Signal switch
        {
            CaptureSignal.Voltage or CaptureSignal.Current => 3,
            CaptureSignal.CurrentSlewRate or CaptureSignal.Power or CaptureSignal.Temperature => 1,
            _ => 0
        };
        public bool ShowUpperThreshold => Comparison is CaptureComparison.InsideRange or CaptureComparison.OutsideRange;
        public bool AllowDuration => Signal != CaptureSignal.ConnectionLoss
            && Comparison is not (CaptureComparison.RisingEdge or CaptureComparison.FallingEdge or CaptureComparison.Changed);
        public bool IsValid => TryParseThreshold(ThresholdText, out var threshold) && TryParseThreshold(UpperThresholdText, out var upper)
            && threshold >= Minimum && threshold <= Maximum && upper >= Minimum && upper <= Maximum
            && int.TryParse(DurationMillisecondsText, System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out var duration) && duration is >= 0 and <= 600_000
            && (AllowDuration || duration == 0);
        public CaptureCondition ToModel() => new(Signal, Comparison, Threshold, UpperThreshold, DurationMilliseconds, Enabled);

        private string FormatThreshold(double value) => value.ToString("F" + Decimals, System.Globalization.CultureInfo.InvariantCulture);
        private static bool TryParseThreshold(string text, out double value) =>
            double.TryParse(text, System.Globalization.NumberStyles.AllowLeadingSign | System.Globalization.NumberStyles.AllowDecimalPoint,
                System.Globalization.CultureInfo.InvariantCulture, out value) && double.IsFinite(value);
    }
}
