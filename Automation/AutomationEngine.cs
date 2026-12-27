using System.Collections.Immutable;
using System.Collections.ObjectModel;
using System.Collections.Specialized;
using System.IO;
using System.Text.Json;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Bluetooth;

namespace PowerSupplyStudio.Automation;

public sealed class AutomationBusyException : Exception
{
    public AutomationBusyException(string message) : base(message)
    {
    }
}

public sealed class SequenceProgram : ObservableObject, ISequenceProgram
{
    private const int MaximumGroups = 1_000;
    private const int MaximumAuthoredSteps = 10_000;
    private const int MaximumRepeatCount = 10_000;
    private const long MaximumExpandedSteps = 1_000_000;
    private const int CurrentFileVersion = 2;
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    private readonly Dictionary<OutputSequenceGroup, NotifyCollectionChangedEventHandler> _stepCollectionHandlers = [];
    private bool _loop;
    private int _loopCount = 1;
    private bool _outputOffAtEnd;

    private readonly IUiDispatcherAdapter _dispatcher;

    public SequenceProgram() : this(UiDispatcher.Current) { }

    internal SequenceProgram(IUiDispatcherAdapter dispatcher)
    {
        _dispatcher = dispatcher;
        Groups = [new OutputSequenceGroup()];
        Groups.CollectionChanged += OnGroupsChanged;
        SubscribeToGroupSteps();

        AddGroupCommand = new RelayCommand(() => _dispatcher.Post(() => Groups.Add(new OutputSequenceGroup())));
        RemoveGroupCommand = new RelayCommand(parameter => RemoveGroup(parameter as OutputSequenceGroup));
        MoveGroupUpCommand = new RelayCommand(parameter => MoveGroup(parameter as OutputSequenceGroup, -1));
        MoveGroupDownCommand = new RelayCommand(parameter => MoveGroup(parameter as OutputSequenceGroup, 1));
        DuplicateGroupCommand = new RelayCommand(parameter => DuplicateGroup(parameter as OutputSequenceGroup));
        AddStepCommand = new RelayCommand(parameter => AddStep(parameter as OutputSequenceGroup));
        RemoveStepCommand = new RelayCommand(parameter => RemoveStep(parameter as SequenceStep));
        MoveStepUpCommand = new RelayCommand(parameter => MoveStep(parameter as SequenceStep, -1));
        MoveStepDownCommand = new RelayCommand(parameter => MoveStep(parameter as SequenceStep, 1));
        DuplicateStepCommand = new RelayCommand(parameter => DuplicateStep(parameter as SequenceStep));
        LoadExampleCommand = new RelayCommand(LoadExample);
        SaveCommand = new AsyncRelayCommand(SaveAsync);
        LoadCommand = new AsyncRelayCommand(LoadAsync);
        ((AsyncRelayCommand)SaveCommand).ExecutionFailed += exception => RaiseMessage("ERROR", $"保存序列失败：{exception.Message}");
        ((AsyncRelayCommand)LoadCommand).ExecutionFailed += exception => RaiseMessage("ERROR", $"加载序列失败：{exception.Message}");
    }

    public ObservableCollection<OutputSequenceGroup> Groups { get; }

    public int StepCount => (int)Math.Min(int.MaxValue, Groups.Sum(group => (long)group.Steps.Count));

    public bool Loop
    {
        get => _loop;
        set => SetProperty(ref _loop, value);
    }

    public int LoopCount
    {
        get => _loopCount;
        set => SetProperty(ref _loopCount, Math.Clamp(value, 1, MaximumRepeatCount));
    }

    public bool OutputOffAtEnd
    {
        get => _outputOffAtEnd;
        set => SetProperty(ref _outputOffAtEnd, value);
    }

    public System.Windows.Input.ICommand AddGroupCommand { get; }
    public System.Windows.Input.ICommand RemoveGroupCommand { get; }
    public System.Windows.Input.ICommand MoveGroupUpCommand { get; }
    public System.Windows.Input.ICommand MoveGroupDownCommand { get; }
    public System.Windows.Input.ICommand DuplicateGroupCommand { get; }
    public System.Windows.Input.ICommand AddStepCommand { get; }
    public System.Windows.Input.ICommand RemoveStepCommand { get; }
    public System.Windows.Input.ICommand MoveStepUpCommand { get; }
    public System.Windows.Input.ICommand MoveStepDownCommand { get; }
    public System.Windows.Input.ICommand DuplicateStepCommand { get; }
    public System.Windows.Input.ICommand LoadExampleCommand { get; }
    public System.Windows.Input.ICommand SaveCommand { get; }
    public System.Windows.Input.ICommand LoadCommand { get; }

    internal event Action<string, string>? Message;

    internal async Task<SequenceSnapshot> CreateSnapshotAsync()
    {
        SequenceSnapshot? snapshot = null;
        await _dispatcher.InvokeAsync(() =>
        {
            var groups = Groups.Select(group => group.CreateSnapshot()).ToImmutableArray();
            snapshot = new SequenceSnapshot(groups, Loop, LoopCount, OutputOffAtEnd);
        }).ConfigureAwait(false);

        return snapshot ?? new SequenceSnapshot(ImmutableArray<SequenceGroupSnapshot>.Empty, false, 1, false);
    }

    internal static long ValidateSnapshot(SequenceSnapshot snapshot, bool requireSteps)
    {
        if (snapshot.Groups.Length > MaximumGroups)
            throw new InvalidOperationException($"分组最多 {MaximumGroups} 个。");
        if (snapshot.LoopCount is < 1 or > MaximumRepeatCount)
            throw new InvalidOperationException($"整体循环次数必须在 1..{MaximumRepeatCount} 之间。");

        long authoredSteps = 0;
        long stepsPerWholePass = 0;
        foreach (var group in snapshot.Groups)
        {
            if (group.RepeatCount is < 1 or > MaximumRepeatCount)
                throw new InvalidOperationException($"分组“{group.Name}”的重复次数必须在 1..{MaximumRepeatCount} 之间。");
            authoredSteps = checked(authoredSteps + group.Steps.Length);
            if (authoredSteps > MaximumAuthoredSteps)
                throw new InvalidOperationException($"序列最多包含 {MaximumAuthoredSteps} 个原始步骤。");
            foreach (var step in group.Steps)
            {
                ValidateOptionalSetpoints(step.Voltage, step.Current);
                ValidateDwell(step.DwellSeconds);
            }

            stepsPerWholePass = checked(stepsPerWholePass + checked((long)group.Steps.Length * group.RepeatCount));
        }

        var outerRepetitions = snapshot.Loop ? snapshot.LoopCount : 1;
        var totalSteps = checked(stepsPerWholePass * outerRepetitions);
        if (totalSteps > MaximumExpandedSteps)
            throw new InvalidOperationException($"展开后的总步骤数不能超过 {MaximumExpandedSteps}。");
        if (requireSteps && (snapshot.Groups.IsEmpty || totalSteps == 0))
            throw new InvalidOperationException("序列没有步骤。");
        return totalSteps;
    }

    private static void ValidateOptionalSetpoints(double? voltage, double? current)
    {
        if (voltage is { } v && (!double.IsFinite(v) || v < 0 || v > 30))
            throw new InvalidOperationException("序列电压必须在 0..30 V 范围内。");
        if (current is { } a && (!double.IsFinite(a) || a < 0 || a > 10))
            throw new InvalidOperationException("序列电流必须在 0..10 A 范围内。");
    }

    private static void ValidateDwell(double dwellSeconds)
    {
        if (!double.IsFinite(dwellSeconds) || dwellSeconds < 0 || dwellSeconds > 24 * 60 * 60)
            throw new InvalidOperationException("每步停留时间必须在 0..86400 秒范围内。");
    }

    private void OnGroupsChanged(object? sender, NotifyCollectionChangedEventArgs e)
    {
        SubscribeToGroupSteps();
        OnPropertyChanged(nameof(StepCount));
    }

    private void SubscribeToGroupSteps()
    {
        var currentGroups = Groups.ToHashSet();
        foreach (var pair in _stepCollectionHandlers.Where(pair => !currentGroups.Contains(pair.Key)).ToArray())
        {
            pair.Key.Steps.CollectionChanged -= pair.Value;
            _stepCollectionHandlers.Remove(pair.Key);
        }

        foreach (var group in currentGroups.Where(group => !_stepCollectionHandlers.ContainsKey(group)))
        {
            NotifyCollectionChangedEventHandler handler = (_, _) => OnPropertyChanged(nameof(StepCount));
            group.Steps.CollectionChanged += handler;
            _stepCollectionHandlers.Add(group, handler);
        }
    }

    private void AddStep(OutputSequenceGroup? group)
    {
        _dispatcher.Post(() =>
        {
            if (group is null)
            {
                if (Groups.Count == 0) Groups.Add(new OutputSequenceGroup());
                group = Groups[^1];
            }

            if (Groups.Contains(group)) group.Steps.Add(new SequenceStep());
        });
    }

    private void RemoveGroup(OutputSequenceGroup? group)
    {
        if (group is not null) _dispatcher.Post(() => Groups.Remove(group));
    }

    private void MoveGroup(OutputSequenceGroup? group, int offset)
    {
        if (group is null) return;
        _dispatcher.Post(() =>
        {
            var index = Groups.IndexOf(group);
            var target = index + offset;
            if (index >= 0 && target >= 0 && target < Groups.Count) Groups.Move(index, target);
        });
    }

    private void DuplicateGroup(OutputSequenceGroup? group)
    {
        if (group is null) return;
        _dispatcher.Post(() =>
        {
            var index = Groups.IndexOf(group);
            if (index >= 0) Groups.Insert(index + 1, group.Clone());
        });
    }

    private void RemoveStep(SequenceStep? step)
    {
        if (step is null) return;
        _dispatcher.Post(() => FindGroup(step)?.Steps.Remove(step));
    }

    private void MoveStep(SequenceStep? step, int offset)
    {
        if (step is null) return;
        _dispatcher.Post(() =>
        {
            var group = FindGroup(step);
            if (group is null) return;
            var index = group.Steps.IndexOf(step);
            var target = index + offset;
            if (index >= 0 && target >= 0 && target < group.Steps.Count) group.Steps.Move(index, target);
        });
    }

    private void DuplicateStep(SequenceStep? step)
    {
        if (step is null) return;
        _dispatcher.Post(() =>
        {
            var group = FindGroup(step);
            if (group is null) return;
            var index = group.Steps.IndexOf(step);
            if (index >= 0) group.Steps.Insert(index + 1, step.Clone());
        });
    }

    private OutputSequenceGroup? FindGroup(SequenceStep step) =>
        Groups.FirstOrDefault(group => group.Steps.Contains(step));

    private void LoadExample()
    {
        _dispatcher.Post(() =>
        {
            Groups.Clear();
            var startup = new OutputSequenceGroup { Name = "启动阶段" };
            startup.Steps.Add(new SequenceStep { Name = "低压启动", Voltage = 3.3, Current = 0.5, Output = true, DwellSeconds = 2 });
            var test = new OutputSequenceGroup { Name = "测试与关断" };
            test.Steps.Add(new SequenceStep { Name = "额定测试点", Voltage = 5.0, Current = 1.0, DwellSeconds = 5 });
            test.Steps.Add(new SequenceStep { Name = "关闭输出", Output = false, DwellSeconds = 1 });
            Groups.Add(startup);
            Groups.Add(test);
            Loop = false;
            LoopCount = 1;
            OutputOffAtEnd = true;
        });
    }

    private async Task SaveAsync(object? parameter)
    {
        var snapshot = await CreateSnapshotAsync();
        ValidateSnapshot(snapshot, requireSteps: false);

        var path = ResolveSequencePath(parameter);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var data = new SequenceFileData(CurrentFileVersion, snapshot.Loop, snapshot.LoopCount, snapshot.OutputOffAtEnd,
            snapshot.Groups.Select(group => new SequenceGroupData(group.Name, group.RepeatCount,
                group.Steps.Select(step => new SequenceStepData(step.Name, step.Voltage, step.Current,
                    step.Output, step.DwellSeconds)).ToArray())).ToArray());
        var json = JsonSerializer.Serialize(data, JsonOptions);
        var temporaryPath = path + ".tmp";
        await File.WriteAllTextAsync(temporaryPath, json).ConfigureAwait(false);
        File.Move(temporaryPath, path, true);
        RaiseMessage("INFO", $"序列已保存：{path}");
    }

    private async Task LoadAsync(object? parameter)
    {
        var path = ResolveSequencePath(parameter);
        if (!File.Exists(path))
        {
            throw new FileNotFoundException("找不到序列文件。", path);
        }

        var json = await File.ReadAllTextAsync(path).ConfigureAwait(false);
        var snapshot = DeserializeSequence(json);
        ValidateSnapshot(snapshot, requireSteps: false);
        var groups = snapshot.Groups.Select(group =>
        {
            var result = new OutputSequenceGroup { Name = group.Name, RepeatCount = group.RepeatCount };
            foreach (var step in group.Steps)
            {
                result.Steps.Add(new SequenceStep
                {
                    Name = step.Name,
                    Voltage = step.Voltage,
                    Current = step.Current,
                    Output = step.Output,
                    DwellSeconds = step.DwellSeconds
                });
            }
            return result;
        }).ToArray();

        await _dispatcher.InvokeAsync(() =>
        {
            Groups.Clear();
            foreach (var group in groups) Groups.Add(group);
            Loop = snapshot.Loop;
            LoopCount = snapshot.LoopCount;
            OutputOffAtEnd = snapshot.OutputOffAtEnd;
        }).ConfigureAwait(false);
        RaiseMessage("INFO", $"序列已加载：{path}");
    }

    private static SequenceSnapshot DeserializeSequence(string json)
    {
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("序列文件根节点必须是对象。");

        bool hasVersion = root.TryGetProperty(nameof(SequenceFileData.Version), out var versionElement);
        bool hasSteps = root.TryGetProperty(nameof(LegacySequenceFileData.Steps), out _);
        bool hasGroups = root.TryGetProperty(nameof(SequenceFileData.Groups), out _);
        ImmutableArray<SequenceGroupSnapshot> groups;
        bool loop;
        int loopCount;
        bool outputOffAtEnd;

        if (hasVersion)
        {
            if (!versionElement.TryGetInt32(out var version) || version != CurrentFileVersion)
                throw new InvalidDataException($"不支持的序列文件版本（仅支持版本 {CurrentFileVersion} 和无版本旧格式）。");
            if (!hasGroups || hasSteps)
                throw new InvalidDataException("版本 2 序列文件必须只包含 Groups，不能同时包含旧式 Steps。");

            var data = JsonSerializer.Deserialize<SequenceFileData>(json, JsonOptions)
                ?? throw new InvalidDataException("序列文件为空或格式无效。");
            if (data.Groups is null)
                throw new InvalidDataException("版本 2 序列文件缺少 Groups。");
            if (data.Groups.Length > MaximumGroups)
                throw new InvalidDataException($"序列分组数量超过上限 {MaximumGroups}。");
            loop = data.Loop;
            loopCount = data.LoopCount;
            outputOffAtEnd = data.OutputOffAtEnd;
            long authoredSteps = 0;
            foreach (var group in data.Groups)
            {
                if (group is null || group.Steps is null)
                    throw new InvalidDataException("序列分组或分组步骤列表无效。");
                if (group.RepeatCount is < 1 or > MaximumRepeatCount)
                    throw new InvalidDataException($"分组重复次数必须在 1..{MaximumRepeatCount} 之间。");
                authoredSteps = checked(authoredSteps + group.Steps.Length);
                if (authoredSteps > MaximumAuthoredSteps)
                    throw new InvalidDataException($"序列原始步骤数超过上限 {MaximumAuthoredSteps}。");
            }
            groups = data.Groups.Select(group => new SequenceGroupSnapshot(group.Name ?? "分组",
                group.RepeatCount, group.Steps!.Select(step => step is null
                    ? throw new InvalidDataException("序列步骤无效。")
                    : CreateStepSnapshot(step)).ToImmutableArray())).ToImmutableArray();
        }
        else
        {
            if (!hasSteps || hasGroups)
                throw new InvalidDataException("无版本序列文件必须为旧式扁平 Steps 格式。");
            var data = JsonSerializer.Deserialize<LegacySequenceFileData>(json, JsonOptions)
                ?? throw new InvalidDataException("旧序列文件为空或格式无效。");
            if (data.Steps is null)
                throw new InvalidDataException("旧序列文件缺少 Steps。");
            if (data.Steps.Length > MaximumAuthoredSteps)
                throw new InvalidDataException($"旧序列文件步数超过上限 {MaximumAuthoredSteps}。");
            loop = data.Loop;
            loopCount = data.LoopCount;
            outputOffAtEnd = data.OutputOffAtEnd;
            groups = ImmutableArray.Create(new SequenceGroupSnapshot("分组", 1,
                data.Steps.Select(step => step is null
                    ? throw new InvalidDataException("旧序列步骤无效。")
                    : CreateStepSnapshot(step)).ToImmutableArray()));
        }

        return new SequenceSnapshot(groups, loop, loopCount, outputOffAtEnd);
    }

    private static SequenceStepSnapshot CreateStepSnapshot(SequenceStepData step)
    {
        ValidateOptionalSetpoints(step.Voltage, step.Current);
        ValidateDwell(step.DwellSeconds);
        return new SequenceStepSnapshot(step.Name ?? "步骤", step.Voltage, step.Current, step.Output, step.DwellSeconds);
    }

    private static string ResolveSequencePath(object? parameter)
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PowerSupplyStudio");
        var name = parameter as string;
        if (string.IsNullOrWhiteSpace(name))
        {
            name = "sequence.json";
        }

        var safeName = name!;
        var path = Path.GetFullPath(Path.IsPathRooted(safeName) ? safeName : Path.Combine(root, safeName));
        var normalizedRoot = Path.GetFullPath(root) + Path.DirectorySeparatorChar;
        if (!path.StartsWith(normalizedRoot, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("序列文件必须位于 %LOCALAPPDATA%\\PowerSupplyStudio\\ 目录内。");
        }

        return path;
    }

    private void RaiseMessage(string level, string message)
    {
        var handlers = Message;
        if (handlers is null)
        {
            return;
        }

        foreach (Action<string, string> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(level, message);
            }
            catch
            {
                // Diagnostic observers must not break program persistence.
            }
        }
    }

    private sealed record SequenceFileData(int Version, bool Loop, int LoopCount, bool OutputOffAtEnd, SequenceGroupData[]? Groups);

    private sealed record LegacySequenceFileData(bool Loop, int LoopCount, bool OutputOffAtEnd, SequenceStepData[]? Steps);

    private sealed record SequenceGroupData(string? Name, int RepeatCount, SequenceStepData[]? Steps);

    private sealed record SequenceStepData(string? Name, double? Voltage, double? Current, bool? Output, double DwellSeconds);
}

internal sealed record SequenceStepSnapshot(string Name, double? Voltage, double? Current, bool? Output, double DwellSeconds);

internal sealed record SequenceGroupSnapshot(string Name, int RepeatCount, ImmutableArray<SequenceStepSnapshot> Steps);

internal sealed record SequenceSnapshot(ImmutableArray<SequenceGroupSnapshot> Groups, bool Loop, int LoopCount, bool OutputOffAtEnd);

public sealed class SweepProgram : ObservableObject, ISweepProgram
{
    private SweepTarget _target = SweepTarget.Voltage;
    private double _start;
    private double _stop = 5.0;
    private double _step = 0.5;
    private double _dwellSeconds = 1.0;
    private bool _outputOffAtEnd = true;

    public SweepTarget Target { get => _target; set => SetProperty(ref _target, value); }
    public double Start { get => _start; set => SetProperty(ref _start, value); }
    public double Stop { get => _stop; set => SetProperty(ref _stop, value); }
    public double Step { get => _step; set => SetProperty(ref _step, value); }
    public double DwellSeconds { get => _dwellSeconds; set => SetProperty(ref _dwellSeconds, value); }
    // Kept for persisted/API compatibility; natural completion restores the confirmed startup state.
    public bool OutputOffAtEnd { get => _outputOffAtEnd; set => SetProperty(ref _outputOffAtEnd, value); }

    internal SweepSnapshot CreateSnapshot() => new(Target, Start, Stop, Step, DwellSeconds, OutputOffAtEnd);
}

internal sealed record SweepSnapshot(SweepTarget Target, double Start, double Stop, double Step, double DwellSeconds, bool OutputOffAtEnd);

public sealed class TimerProgram : ObservableObject, ITimerProgram
{
    private double _totalSeconds = 60.0;
    private bool _outputOffAtEnd = true;

    public double TotalSeconds { get => _totalSeconds; set => SetProperty(ref _totalSeconds, value); }
    // Kept for persisted/API compatibility; natural completion restores the confirmed startup state.
    public bool OutputOffAtEnd { get => _outputOffAtEnd; set => SetProperty(ref _outputOffAtEnd, value); }

    internal TimerSnapshot CreateSnapshot() => new(TotalSeconds, OutputOffAtEnd);
}

internal sealed record TimerSnapshot(double TotalSeconds, bool OutputOffAtEnd);

public sealed class AutomationEngine : ObservableObject, IAutomationEngine, IAsyncDisposable
{
    private static readonly TimeSpan DeviceCommandTimeout = TimeSpan.FromSeconds(5);
    // At most 3 s to dispatch, then 3 s each for ACK and meter readback.
    private static readonly TimeSpan AutomationCommandTimeout = TimeSpan.FromSeconds(10);
    private readonly Func<bool> _canStart;
    private bool _emergencyOwnsShutdown;
    private readonly Func<IDeviceSession?> _sessionProvider;
    private readonly SemaphoreSlim _writeGate = new(1, 1);
    private readonly object _cancellationGate = new();
    private readonly IUiDispatcherAdapter _dispatcher;
    private readonly SequenceProgram _sequence;
    private readonly SweepProgram _sweep = new();
    private readonly TimerProgram _timer = new();
    private readonly object _stepUiGate = new();
    private bool _stepUiPosted;
    private int _stepUiGeneration;
    private int _pendingStepUiGeneration;
    private double _pendingStepProgress;
    private string? _pendingStepText;

    private CancellationTokenSource? _runCancellation;
    private TaskCompletionSource? _runCompletion;
    private bool _isRunning;
    private int _runClaimed;
    private int _emergencyRequested;
    private CancellationTokenSource? _manualCancellation;
    private CancellationTokenSource? _settingsCancellation;
    private TaskCompletionSource? _manualCompletion;
    private TaskCompletionSource? _settingsCompletion;
    private TaskCompletionSource? _emergencyCompletion;
    private readonly HashSet<Task> _lateWriteCompletions = [];
    private double _progress;
    private string _statusText = "空闲";
    private string? _currentStepText;
    private int _disposed;

    public AutomationEngine(Func<IDeviceSession?> sessionProvider) : this(sessionProvider, () => true) { }

    internal AutomationEngine(Func<IDeviceSession?> sessionProvider, Func<bool> canStart,
        IUiDispatcherAdapter? dispatcher = null)
    {
        _dispatcher = dispatcher ?? UiDispatcher.Current;
        _sequence = new SequenceProgram(_dispatcher);
        _canStart = canStart;
        _sessionProvider = sessionProvider ?? throw new ArgumentNullException(nameof(sessionProvider));
        _sequence.Message += (level, message) => Publish(new AutomationEvent(DateTimeOffset.UtcNow, level, message));
        RunSequenceCommand = new AsyncRelayCommand(RunSequenceAsync, () => !IsRunning);
        RunSweepCommand = new AsyncRelayCommand(RunSweepAsync, () => !IsRunning);
        RunTimerCommand = new AsyncRelayCommand(RunTimerAsync, () => !IsRunning);
        StopCommand = new RelayCommand(Stop);
    }

    public bool IsRunning
    {
        get => _isRunning;
        private set
        {
            if (SetProperty(ref _isRunning, value))
            {
                System.Windows.Input.CommandManager.InvalidateRequerySuggested();
            }
        }
    }

    public double Progress
    {
        get => _progress;
        private set => SetProperty(ref _progress, Math.Clamp(value, 0, 1));
    }

    public string StatusText
    {
        get => _statusText;
        private set => SetProperty(ref _statusText, value);
    }

    public string? CurrentStepText
    {
        get => _currentStepText;
        private set => SetProperty(ref _currentStepText, value);
    }

    public ISequenceProgram Sequence => _sequence;
    public ISweepProgram Sweep => _sweep;
    public ITimerProgram Timer => _timer;

    public System.Windows.Input.ICommand RunSequenceCommand { get; }
    public System.Windows.Input.ICommand RunSweepCommand { get; }
    public System.Windows.Input.ICommand RunTimerCommand { get; }
    public System.Windows.Input.ICommand StopCommand { get; }

    public event Action<AutomationEvent>? Event;

    public void Stop()
    {
        lock (_cancellationGate)
        {
            _runCancellation?.Cancel();
            _manualCancellation?.Cancel();
            _settingsCancellation?.Cancel();
        }
    }

    public void CancelForEmergency() => Stop();

    public async Task ExecuteManualAsync(
        IDeviceSession session,
        Func<CancellationToken, Task> command,
        bool allowFault = false)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(command);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (!CanUseControl(session) || !allowFault && session.FaultText is not null)
        {
            throw new InvalidOperationException("当前会话已断开、不可控或处于故障状态。");
        }

        var timeout = session is IDp200AutomationChannel ? AutomationCommandTimeout : DeviceCommandTimeout;
        using var timeoutSource = new CancellationTokenSource(timeout);
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_cancellationGate)
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
            if (Volatile.Read(ref _runClaimed) != 0 || Volatile.Read(ref _emergencyRequested) != 0)
            {
                throw new AutomationBusyException("自动化或紧急关断正在运行，已拒绝普通手动控制。");
            }

            if (_manualCompletion is not null || _writeGate.CurrentCount == 0)
            {
                throw new AutomationBusyException("已有手动设备操作正在运行。");
            }

            _manualCancellation = timeoutSource;
            _manualCompletion = completion;
        }

        var releaseGate = false;
        Task? lateWrite = null;
        var alreadyFaulted = session.FaultText is not null;
        void OnSessionStateChanged()
        {
            if (!CanUseControl(session)
                || !allowFault && !alreadyFaulted && session.FaultText is not null)
            {
                ThreadPool.QueueUserWorkItem(static state =>
                {
                    try
                    {
                        ((CancellationTokenSource)state!).Cancel();
                    }
                    catch (ObjectDisposedException)
                    {
                        // The command completed while its state callback was queued.
                    }
                }, timeoutSource);
            }
        }

        session.StateChanged += OnSessionStateChanged;
        try
        {
            if (!await _writeGate.WaitAsync(timeout, timeoutSource.Token).ConfigureAwait(false))
            {
                throw new TimeoutException("等待设备写入通道超时。");
            }

            releaseGate = true;
            if (Volatile.Read(ref _runClaimed) != 0 || Volatile.Read(ref _emergencyRequested) != 0)
            {
                throw new AutomationBusyException("自动化或紧急关断已开始，手动控制请求被拒绝。");
            }

            if (!CanUseControl(session) || !allowFault && session.FaultText is not null)
            {
                throw new InvalidOperationException("当前会话已断开、不可控或处于故障状态。");
            }

            var operation = command(timeoutSource.Token);
            try
            {
                await operation.WaitAsync(timeout, timeoutSource.Token).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                timeoutSource.Cancel();
                if (!operation.IsCompleted)
                {
                    releaseGate = false;
                    lateWrite = TrackLateWrite(operation);
                }

                throw new TimeoutException("手动设备命令超时；为避免重复写入，不会自动重试。");
            }
            catch (OperationCanceledException) when (timeoutSource.IsCancellationRequested)
            {
                if (!operation.IsCompleted)
                {
                    releaseGate = false;
                    lateWrite = TrackLateWrite(operation);
                }

                throw;
            }
        }
        finally
        {
            session.StateChanged -= OnSessionStateChanged;
            if (releaseGate)
            {
                _writeGate.Release();
            }

            if (lateWrite is null)
            {
                lock (_cancellationGate)
                {
                    if (ReferenceEquals(_manualCancellation, timeoutSource))
                    {
                        _manualCancellation = null;
                    }

                    if (ReferenceEquals(_manualCompletion, completion))
                    {
                        _manualCompletion = null;
                    }
                }

                completion.TrySetResult();
            }
            else
            {
                lock (_cancellationGate)
                {
                    if (ReferenceEquals(_manualCancellation, timeoutSource))
                    {
                        _manualCancellation = null;
                    }
                }

                _ = CompleteManualAfterLateWriteAsync(lateWrite, completion);
            }
        }
    }

    // Settings share the transport with ONE output step, never the run claim.
    // Hold the lease through ACK/readback even when the HTTP caller goes away.
    internal async Task<T> ExecuteDeviceSettingsAsync<T>(IDp200Session session,
        Func<CancellationToken, Task<T>> transaction, CancellationToken cancellationToken)
    {
        var acquisition = session.MeasurementIdentity;
        using var dispatch = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_cancellationGate)
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
            if (_settingsCancellation != null || Volatile.Read(ref _emergencyRequested) != 0)
                throw new AutomationBusyException("正在关断或处理另一项设备设置。");
            _settingsCancellation = dispatch;
            _settingsCompletion = completion;
        }
        try
        {
            if (!await _writeGate.WaitAsync(DeviceCommandTimeout, dispatch.Token))
                throw new AutomationBusyException("等待当前设备事务超时，未下发设置。");
            try
            {
                dispatch.Token.ThrowIfCancellationRequested();
                if (Volatile.Read(ref _emergencyRequested) != 0 || Volatile.Read(ref _disposed) != 0 ||
                    !ReferenceEquals(_sessionProvider(), session) || acquisition == null ||
                    !ReferenceEquals(acquisition, session.MeasurementIdentity) || !session.IsConnected || !session.HasTelemetry)
                    throw new AutomationBusyException("正在关断或设备会话已变更，未下发设置。");
                return await transaction(dispatch.Token);
            }
            finally { _writeGate.Release(); }
        }
        finally
        {
            lock (_cancellationGate)
            {
                if (ReferenceEquals(_settingsCancellation, dispatch))
                {
                    _settingsCancellation = null;
                }

                if (ReferenceEquals(_settingsCompletion, completion))
                {
                    _settingsCompletion = null;
                }
            }
            completion.TrySetResult();
        }
    }

    public async Task EmergencyOffAsync(IDeviceSession session)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_cancellationGate)
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
            if (_emergencyRequested != 0)
                throw new AutomationBusyException("正在关断，未重复发送。");
            Volatile.Write(ref _emergencyRequested, 1);
            _emergencyCompletion = completion;
            _emergencyOwnsShutdown = true;
            _runCancellation?.Cancel();
            _manualCancellation?.Cancel();
            _settingsCancellation?.Cancel();
        }
        try
        {
            if (!IsCurrent(session))
            {
                throw new InvalidOperationException("紧急关断失败：当前会话已断开或不可控。");
            }

            if (!await _writeGate.WaitAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false))
            {
                throw new TimeoutException("紧急关断等待设备写入通道超过 3 秒；未确认完成的写入不会被并发覆盖。");
            }

            var releaseGate = true;
            try
            {
                if (!IsCurrent(session))
                {
                    throw new InvalidOperationException("紧急关断失败：当前会话已断开或不可控。");
                }

                using var timeoutSource = new CancellationTokenSource(AutomationCommandTimeout);
                var operation = ApplyEditAsync(session, null, null, false, timeoutSource.Token);
                try
                {
                    await operation.WaitAsync(AutomationCommandTimeout).ConfigureAwait(false);
                }
                catch (Exception exception) when (exception is TimeoutException
                    || exception is OperationCanceledException && timeoutSource.IsCancellationRequested)
                {
                    timeoutSource.Cancel();
                    if (!operation.IsCompleted)
                    {
                        releaseGate = false;
                        _ = TrackLateWrite(operation);
                    }

                    throw new TimeoutException("紧急关断设备命令超时；为避免并发写入，不会重发。", exception);
                }
            }
            finally
            {
                if (releaseGate)
                {
                    _writeGate.Release();
                }
            }
        }
        finally
        {
            lock (_cancellationGate)
            {
                if (ReferenceEquals(_emergencyCompletion, completion))
                {
                    _emergencyCompletion = null;
                }
                Volatile.Write(ref _emergencyRequested, 0);
            }
            completion.TrySetResult();
        }
    }

    public async Task StopAsync()
    {
        Stop();
        Task? runCompletion;
        Task? manualCompletion;
        Task? settingsCompletion;
        Task? emergencyCompletion;
        Task[] lateWriteCompletions;
        lock (_cancellationGate)
        {
            runCompletion = _runCompletion?.Task;
            manualCompletion = _manualCompletion?.Task;
            settingsCompletion = _settingsCompletion?.Task;
            emergencyCompletion = _emergencyCompletion?.Task;
            lateWriteCompletions = _lateWriteCompletions.ToArray();
        }

        if (runCompletion is null && manualCompletion is null && settingsCompletion is null
            && emergencyCompletion is null && lateWriteCompletions.Length == 0)
        {
            return;
        }

        try
        {
            var pending = new[] { runCompletion, manualCompletion, settingsCompletion, emergencyCompletion }
                .Where(task => task is not null).Cast<Task>().Concat(lateWriteCompletions);
            await Task.WhenAll(pending).WaitAsync(AutomationCommandTimeout).ConfigureAwait(false);
        }
        catch (TimeoutException exception)
        {
            const string message = "等待正在执行的设备写操作超过 10 秒；写入通道仍被占用，不能安全释放设备会话。";
            Publish(new AutomationEvent(DateTimeOffset.UtcNow, "WARN", message));
            throw new TimeoutException(message, exception);
        }
    }

    internal async Task StopRunAsync(CancellationToken cancellationToken)
    {
        Task? runCompletion;
        lock (_cancellationGate)
        {
            _runCancellation?.Cancel();
            runCompletion = _runCompletion?.Task;
        }

        if (runCompletion is null) return;
        try { await runCompletion.WaitAsync(AutomationCommandTimeout, cancellationToken).ConfigureAwait(false); }
        catch (TimeoutException exception)
        {
            const string message = "等待自动化安全停止超过 10 秒；请检查设备状态，不会重发任何写操作。";
            Publish(new AutomationEvent(DateTimeOffset.UtcNow, "WARN", message));
            throw new TimeoutException(message, exception);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        lock (_cancellationGate)
        {
            _manualCancellation?.Cancel();
        }

        await StopAsync().ConfigureAwait(false);
        // SemaphoreSlim has no native handle here (AvailableWaitHandle is never used).
        // Keep it valid for late device completions that still own a write lease.
    }

    internal async Task<bool> StartApiRunAsync(string program, CancellationToken cancellationToken)
    {
        Func<IDeviceSession, CancellationToken, Task> action = program switch
        {
            "sequence" => RunSequenceCoreAsync,
            "sweep" => RunSweepCoreAsync,
            "timer" => RunTimerCoreAsync,
            _ => throw new ArgumentOutOfRangeException(nameof(program))
        };
        var accepted = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var run = RunAsync(action, accepted);
        _ = ObserveApiRunAsync(run, accepted);
        return await accepted.Task.WaitAsync(cancellationToken);
    }

    private async Task ObserveApiRunAsync(Task run, TaskCompletionSource<bool> accepted)
    {
        try { await run.ConfigureAwait(false); }
        catch (Exception exception)
        {
            accepted.TrySetResult(false);
            Publish(new AutomationEvent(DateTimeOffset.UtcNow, "ERROR", $"自动化启动异常：{exception.GetType().Name}"));
        }
    }

    private Task RunSequenceAsync() => RunAsync(RunSequenceCoreAsync);
    private Task RunSweepAsync() => RunAsync(RunSweepCoreAsync);
    private Task RunTimerAsync() => RunAsync(RunTimerCoreAsync);

    private async Task RunAsync(Func<IDeviceSession, CancellationToken, Task> action,
        TaskCompletionSource<bool>? accepted = null)
    {
        using var cancellation = new CancellationTokenSource();
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_cancellationGate)
        {
            if (Volatile.Read(ref _disposed) != 0 || Volatile.Read(ref _emergencyRequested) != 0)
            {
                accepted?.TrySetResult(false);
                return;
            }

            if (_runClaimed != 0 || _manualCompletion != null || _writeGate.CurrentCount == 0 || !_canStart())
            {
                accepted?.TrySetResult(false);
                Publish(new AutomationEvent(DateTimeOffset.UtcNow, "WARN", "设备忙或未就绪，未启动程序。"));
                return;
            }
            _emergencyOwnsShutdown = false;
            Volatile.Write(ref _runClaimed, 1);
            _runCancellation = cancellation;
            _runCompletion = completion;
        }

        var session = _sessionProvider();
        if (session is null || !CanUseControl(session) || session.FaultText != null)
        {
            accepted?.TrySetResult(false);
            try
            {
                await SetRunStateAsync("拒绝运行：当前会话不可控", 0, null, false).ConfigureAwait(false);
                Publish(new AutomationEvent(DateTimeOffset.UtcNow, "ERROR", "拒绝运行：当前会话没有已确认的自动化控制通道。"));
            }
            finally
            {
                lock (_cancellationGate)
                {
                    if (ReferenceEquals(_runCancellation, cancellation))
                    {
                        _runCancellation = null;
                    }
                    if (ReferenceEquals(_runCompletion, completion))
                    {
                        _runCompletion = null;
                    }
                    Volatile.Write(ref _runClaimed, 0);
                }
                completion.TrySetResult();
            }
            return;
        }

        void OnSessionStateChanged()
        {
            if (!IsCurrent(session) || session.FaultText != null)
                lock (_cancellationGate)
                    if (ReferenceEquals(_runCancellation, cancellation)) cancellation.Cancel();
        }

        session.StateChanged += OnSessionStateChanged;
        bool completed = false;
        bool close = false;
        string status = "已停止";
        Dp200AutomationTiming? closeTiming = null;
        Dp200AutomationTiming? restoreTiming = null;
        try
        {
            cancellation.Token.ThrowIfCancellationRequested();
            var startupSnapshot = CaptureStartupSnapshot(session);
            cancellation.Token.ThrowIfCancellationRequested();
            await SetRunStateAsync("运行中", 0, "准备中", true).ConfigureAwait(false);
            accepted?.TrySetResult(true);
            await action(session, cancellation.Token).ConfigureAwait(false);
            cancellation.Token.ThrowIfCancellationRequested();
            EnsureSessionHealthy(session);

            await SetRunStateAsync("正在恢复启动状态", Progress, null, true).ConfigureAwait(false);
            await ExecuteSerializedAsync(session, ct => RestoreStartupSnapshotAsync(session, startupSnapshot, ct,
                    value => restoreTiming = value),
                cancellation.Token, AutomationCommandTimeout, retryKnownBusy: false).ConfigureAwait(false);
            cancellation.Token.ThrowIfCancellationRequested();
            EnsureSessionHealthy(session);
            completed = true;
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            close = true;
            status = !IsCurrent(session) ? "连接或读数失效，关断未确认" : session.FaultText ?? "已停止";
            Publish(new AutomationEvent(DateTimeOffset.UtcNow, "WARN", $"自动化中止：{status}"));
        }
        catch (Exception exception)
        {
            // A rejected plan or an ambiguous hardware transaction must not trigger a second write.
            close = session is not IDp200AutomationChannel || session.FaultText != null;
            status = $"失败：{exception.Message}";
            Publish(new AutomationEvent(DateTimeOffset.UtcNow, "ERROR", status));
        }
        finally
        {
            session.StateChanged -= OnSessionStateChanged;
            lock (_cancellationGate)
            {
                if (_emergencyOwnsShutdown) { close = false; completed = false; status = "已停止，紧急关断接管"; }
            }
            if (close)
            {
                try
                {
                    await SetRunStateAsync("正在确认关断", Progress, null, true).ConfigureAwait(false);
                    await ExecuteSerializedAsync(session, ct => ApplyEditAsync(session, null, null, false, ct,
                            diagnosticTiming: value => closeTiming = value),
                        CancellationToken.None, AutomationCommandTimeout, allowFault: true).ConfigureAwait(false);
                    Publish(new AutomationEvent(DateTimeOffset.UtcNow, "INFO",
                        $"已确认关闭输出。{FormatDp200Timing(closeTiming)}"));
                }
                catch (Exception ex)
                {
                    completed = false;
                    status = $"关断未确认，请检查面板：{ex.Message}";
                    Publish(new AutomationEvent(DateTimeOffset.UtcNow, "ERROR",
                        $"{status}{FormatDp200Timing(closeTiming)}"));
                }
            }
            if (completed)
            {
                status = "已完成";
                Publish(new AutomationEvent(DateTimeOffset.UtcNow, "INFO",
                    $"自动化已完成，已恢复启动时确认的输出和设定值。{FormatDp200Timing(restoreTiming)}"));
            }
            try { await SetRunStateAsync(status, completed ? 1 : Progress, null, false).ConfigureAwait(false); }
            finally
            {
                lock (_cancellationGate)
                {
                    _runCancellation = null;
                    if (ReferenceEquals(_runCompletion, completion))
                    {
                        _runCompletion = null;
                    }
                    Volatile.Write(ref _runClaimed, 0);
                }
                completion.TrySetResult();
            }
        }
    }

    private AutomationStartupSnapshot CaptureStartupSnapshot(IDeviceSession session)
    {
        EnsureSessionHealthy(session);
        AutomationStartupSnapshot snapshot;
        if (session is IDp200Session ble)
        {
            var reading = ble.LiveReading;
            if (!ble.CanEditOutput || reading is null || !Dp200Edit.ValidCachedAutomationSnapshot(reading)
                || reading.ProtectionCode != 0)
                throw new InvalidOperationException("无法取得当前 DP200 会话有效且无故障的启动状态读回。");

            var meter = reading.Meter!.Value;
            snapshot = new AutomationStartupSnapshot(meter.OutputOn, reading.SetMillivolts / 1000d,
                reading.SetMilliamps / 1000d, reading.SetMillivolts, reading.SetMilliamps);
        }
        else
        {
            var output = session.OutputEnabled;
            var voltage = session.VoltageSetpoint;
            var current = session.CurrentSetpoint;
            if (!double.IsFinite(voltage) || voltage is < 0 or > 30
                || !double.IsFinite(current) || current is < 0 or > 10)
                throw new InvalidOperationException("无法取得有限且有效的启动设定值。");

            snapshot = new AutomationStartupSnapshot(output, voltage, current, null, null);
            if (session.OutputEnabled != output || session.VoltageSetpoint != voltage
                || session.CurrentSetpoint != current)
                throw new InvalidOperationException("启动状态在读取期间发生变化，未开始自动化。");
        }

        EnsureSessionHealthy(session);
        return snapshot;
    }

    private async Task RestoreStartupSnapshotAsync(IDeviceSession session, AutomationStartupSnapshot snapshot,
        CancellationToken cancellationToken, Action<Dp200AutomationTiming>? timing = null)
    {
        EnsureSessionHealthy(session);
        if (session is IDp200AutomationChannel dp200)
        {
            if (session is not IDp200Session ble || snapshot.Dp200Millivolts is not { } millivolts
                || snapshot.Dp200Milliamps is not { } milliamps)
                throw new InvalidOperationException("DP200 启动快照与当前设备会话不匹配。");

            await dp200.ApplyAutomationEditAsync(snapshot.VoltageVolts, snapshot.CurrentAmps,
                snapshot.OutputEnabled, cancellationToken, timing: timing).ConfigureAwait(false);
            EnsureSessionHealthy(session);
            var reading = ble.LiveReading;
            if (reading is null || !Dp200Edit.ValidCachedAutomationSnapshot(reading)
                || reading.ProtectionCode != 0 || reading.Meter?.OutputOn != snapshot.OutputEnabled
                || reading.SetMillivolts != millivolts || reading.SetMilliamps != milliamps)
                throw new InvalidOperationException("DP200 恢复后的 ACK/读回状态与启动快照不一致；未重试，请检查面板。");
        }
        else
        {
            await ApplyGenericEditAsync(session, snapshot.VoltageVolts, snapshot.CurrentAmps,
                snapshot.OutputEnabled, cancellationToken).ConfigureAwait(false);
            EnsureSessionHealthy(session);
            if (session.OutputEnabled != snapshot.OutputEnabled || session.VoltageSetpoint != snapshot.VoltageVolts
                || session.CurrentSetpoint != snapshot.CurrentAmps)
                throw new InvalidOperationException("恢复后的输出或设定值读回与启动快照不一致；未重试。");
        }

        EnsureSessionHealthy(session);
    }

    private sealed record AutomationStartupSnapshot(bool OutputEnabled, double VoltageVolts, double CurrentAmps,
        int? Dp200Millivolts, int? Dp200Milliamps);

    private async Task RunSequenceCoreAsync(IDeviceSession session, CancellationToken token)
    {
        var snapshot = await _sequence.CreateSnapshotAsync().ConfigureAwait(false);
        var totalSteps = SequenceProgram.ValidateSnapshot(snapshot, requireSteps: true);
        var repetitions = snapshot.Loop ? snapshot.LoopCount : 1;

        if (session is IDp200Session ble)
        {
            var plan = new OutputPlan(ble);
            // Constant-or-hold edits stabilize after one group traversal. Check the first
            // and steady-state traversal without expanding large repeat counts.
            for (int outer = 0; outer < Math.Min(2, repetitions); outer++)
            {
                foreach (var group in snapshot.Groups)
                {
                    for (int repeat = 0; repeat < Math.Min(2, group.RepeatCount); repeat++)
                    {
                        foreach (var step in group.Steps)
                            plan.Check(step.Voltage, step.Current, step.Output);
                    }
                }
            }
        }

        long completed = 0;
        long previousCommandStartedAt = 0;
        for (var outer = 0; outer < repetitions; outer++)
        {
            foreach (var group in snapshot.Groups)
            {
                for (var groupRepeat = 0; groupRepeat < group.RepeatCount; groupRepeat++)
                {
                    for (var index = 0; index < group.Steps.Length; index++)
                    {
                        token.ThrowIfCancellationRequested();
                        EnsureSessionHealthy(session);
                        var step = group.Steps[index];
                        string stepText = $"{outer + 1}/{repetitions} · {group.Name} {groupRepeat + 1}/{group.RepeatCount} · {index + 1}/{group.Steps.Length} · {step.Name}";
                        PostStepState((double)completed / totalSteps, stepText);

                        long stepStartedAt = 0;
                        long commandStartedAt = 0;
                        Dp200AutomationTiming? editTiming = null;
                        if (step.Voltage is not null || step.Current is not null || step.Output is not null)
                        {
                            await ExecuteSerializedAsync(session, ct =>
                            {
                                stepStartedAt = System.Diagnostics.Stopwatch.GetTimestamp();
                                return ApplyEditAsync(session, step.Voltage, step.Current, step.Output, ct,
                                    startedAt => commandStartedAt = startedAt,
                                    value => editTiming = value);
                            }, token, AutomationCommandTimeout).ConfigureAwait(false);
                        }
                        else
                        {
                            stepStartedAt = System.Diagnostics.Stopwatch.GetTimestamp();
                        }

                        var dwell = TimeSpan.FromSeconds(step.DwellSeconds);
                        var intervalStartedAt = commandStartedAt != 0 ? commandStartedAt : stepStartedAt;
                        var deadline = AutomationDwell.GetDeadline(intervalStartedAt, dwell,
                            System.Diagnostics.Stopwatch.Frequency);
                        var transactionCompletedAt = System.Diagnostics.Stopwatch.GetTimestamp();
                        string timing = commandStartedAt != 0
                            ? $" · GATT起始间隔 {(previousCommandStartedAt == 0 ? "--" : ((double)(commandStartedAt - previousCommandStartedAt) / System.Diagnostics.Stopwatch.Frequency).ToString("0.000"))} s · 写出至确认 {(double)(transactionCompletedAt - commandStartedAt) / System.Diagnostics.Stopwatch.Frequency:0.000} s"
                            : session is IDp200AutomationChannel ? " · 本步无 GATT 写出" : " · 发送时刻未采集";
                        timing += FormatDp200Timing(editTiming);
                        ReportPoint(session, $"轮 {outer + 1} · {group.Name} {groupRepeat + 1} · 步 {index + 1}{timing}");
                        if (commandStartedAt != 0)
                        {
                            previousCommandStartedAt = commandStartedAt;
                        }
                        await DelayWithHealthCheckAsync(session, dwell, token, deadline, stepText).ConfigureAwait(false);
                        completed++;
                    }
                }
            }
        }

        return;
    }

    private async Task RunSweepCoreAsync(IDeviceSession session, CancellationToken token)
    {
        var snapshot = _sweep.CreateSnapshot();
        ValidateSweep(snapshot, out var stepCount);
        bool voltage = snapshot.Target == SweepTarget.Voltage;
        if (session is IDp200Session ble)
        {
            var plan = new OutputPlan(ble);
            if (Math.Round(snapshot.Step, 3) != snapshot.Step || Math.Round(snapshot.Stop, 3) != snapshot.Stop)
                throw new InvalidOperationException("扫描参数最多三位小数。");
            plan.Check(voltage ? snapshot.Start : null, voltage ? null : snapshot.Start, null);
            plan.Check(voltage ? snapshot.Stop : null, voltage ? null : snapshot.Stop, null);
        }
        for (var index = 0; index < stepCount; index++)
        {
            token.ThrowIfCancellationRequested();
            EnsureSessionHealthy(session);
            var value = snapshot.Start + index * snapshot.Step;
            if (session is IDp200AutomationChannel) value = Math.Round(value, 3);
            string point = $"扫描 {index + 1}/{stepCount} · {value:0.###} {(voltage ? "V" : "A")}";
            await SetRunStateAsync("运行中", (double)index / stepCount, point, true).ConfigureAwait(false);
            Dp200AutomationTiming? editTiming = null;
            await ExecuteSerializedAsync(session, ct => ApplyEditAsync(session, voltage ? value : null,
                voltage ? null : value, null, ct,
                diagnosticTiming: timing => editTiming = timing), token, AutomationCommandTimeout).ConfigureAwait(false);
            var dwell = TimeSpan.FromSeconds(snapshot.DwellSeconds);
            ReportPoint(session, point + FormatDp200Timing(editTiming));
            await DelayWithHealthCheckAsync(session, dwell, token).ConfigureAwait(false);
            await SetProgressAsync((double)(index + 1) / stepCount).ConfigureAwait(false);
        }

        return;
    }

    private async Task RunTimerCoreAsync(IDeviceSession session, CancellationToken token)
    {
        var snapshot = _timer.CreateSnapshot();
        ValidateTimer(snapshot);

        ReportPoint(session, $"定时 {snapshot.TotalSeconds:0.###} s");
        var stopwatch = System.Diagnostics.Stopwatch.StartNew();
        while (stopwatch.Elapsed.TotalSeconds < snapshot.TotalSeconds)
        {
            token.ThrowIfCancellationRequested();
            EnsureSessionHealthy(session);
            var progress = Math.Clamp(stopwatch.Elapsed.TotalSeconds / snapshot.TotalSeconds, 0, 1);
            await SetRunStateAsync("定时运行中", progress,
                $"剩余 {Math.Max(0, snapshot.TotalSeconds - stopwatch.Elapsed.TotalSeconds):0.0} 秒", true).ConfigureAwait(false);
            var delay = TimeSpan.FromMilliseconds(Math.Min(100, Math.Max(1, (snapshot.TotalSeconds - stopwatch.Elapsed.TotalSeconds) * 1000)));
            await Task.Delay(delay, token).ConfigureAwait(false);
        }

        return;
    }

    private async Task ExecuteSerializedAsync(
        IDeviceSession session,
        Func<CancellationToken, Task> command,
        CancellationToken cancellationToken,
        TimeSpan timeout,
        bool allowFault = false,
        bool retryKnownBusy = true)
    {
        if (!await _writeGate.WaitAsync(timeout, cancellationToken).ConfigureAwait(false))
        {
            throw new TimeoutException($"等待设备写入通道超过 {timeout.TotalSeconds:0.#} 秒。");
        }

        var releaseGate = true;
        try
        {
            const int maximumAttempts = 3;
            for (var attempt = 1; ; attempt++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!allowFault)
                {
                    EnsureSessionHealthy(session);
                }
                else if (!IsCurrent(session))
                {
                    throw new InvalidOperationException("设备已断开或不可控，无法关闭输出。");
                }

                using var timeoutSource = new CancellationTokenSource(timeout);
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutSource.Token);
                Task operation = Task.CompletedTask;
                try
                {
                    operation = command(linked.Token);
                    await operation.WaitAsync(timeout, cancellationToken).ConfigureAwait(false);
                    return;
                }
                catch (AutomationBusyException) when (retryKnownBusy && session is not IDp200AutomationChannel && attempt < maximumAttempts)
                {
                    await Task.Delay(TimeSpan.FromMilliseconds(150 * attempt), cancellationToken).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    timeoutSource.Cancel();
                    if (!operation.IsCompleted)
                    {
                        releaseGate = false;
                        _ = TrackLateWrite(operation);
                    }

                    throw new TimeoutException($"设备命令在 {timeout.TotalSeconds:0.#} 秒内未确认完成；为避免重复下发，不自动重试。", new TimeoutException());
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    timeoutSource.Cancel();
                    if (!operation.IsCompleted)
                    {
                        releaseGate = false;
                        _ = TrackLateWrite(operation);
                    }

                    throw;
                }
                catch (OperationCanceledException) when (timeoutSource.IsCancellationRequested)
                {
                    if (!operation.IsCompleted)
                    {
                        releaseGate = false;
                        _ = TrackLateWrite(operation);
                    }

                    throw new TimeoutException($"设备命令在 {timeout.TotalSeconds:0.#} 秒内未确认完成；为避免重复下发，不自动重试。");
                }
            }
        }
        finally
        {
            if (releaseGate)
            {
                _writeGate.Release();
            }
        }
    }

    private async Task ReleaseGateWhenCompleteAsync(Task operation)
    {
        try
        {
            await operation.ConfigureAwait(false);
        }
        catch
        {
            // Observe a late device failure before releasing the serialization gate.
        }
        finally
        {
            _writeGate.Release();
        }
    }

    private Task TrackLateWrite(Task operation)
    {
        var completion = ReleaseGateWhenCompleteAsync(operation);
        lock (_cancellationGate)
        {
            _lateWriteCompletions.Add(completion);
        }
        _ = RemoveLateWriteCompletionAsync(completion);
        return completion;
    }

    private async Task RemoveLateWriteCompletionAsync(Task completion)
    {
        try
        {
            await completion.ConfigureAwait(false);
        }
        finally
        {
            lock (_cancellationGate)
            {
                _lateWriteCompletions.Remove(completion);
            }
        }
    }

    private async Task CompleteManualAfterLateWriteAsync(Task lateWrite, TaskCompletionSource completion)
    {
        try
        {
            await lateWrite.ConfigureAwait(false);
        }
        finally
        {
            lock (_cancellationGate)
            {
                if (ReferenceEquals(_manualCompletion?.Task, completion.Task))
                {
                    _manualCompletion = null;
                }
            }

            completion.TrySetResult();
        }
    }

    private async Task DelayWithHealthCheckAsync(IDeviceSession session, TimeSpan duration,
        CancellationToken token, long? deadline = null, string? stepLabel = null)
    {
        var frequency = System.Diagnostics.Stopwatch.Frequency;
        var targetDeadline = deadline ?? AutomationDwell.GetDeadline(
            System.Diagnostics.Stopwatch.GetTimestamp(), duration, frequency);
        var label = stepLabel ?? CurrentStepText;
        Func<TimeSpan, CancellationToken, Task>? updateCountdown = duration.TotalSeconds >= 0.2
            ? (remaining, cancellationToken) => _dispatcher.InvokeAsync(() =>
            {
                if (!cancellationToken.IsCancellationRequested)
                {
                    CurrentStepText = $"{label} · 剩余 {remaining.TotalSeconds:0.0} s";
                }
            }, cancellationToken)
            : null;

        await AutomationDwell.WaitUntilAsync(targetDeadline, frequency,
            System.Diagnostics.Stopwatch.GetTimestamp,
            static (delay, cancellationToken) => Task.Delay(delay, cancellationToken),
            () => EnsureSessionHealthy(session), updateCountdown, token).ConfigureAwait(false);
    }

    private void PostStepState(double progress, string stepText)
    {
        ArgumentNullException.ThrowIfNull(stepText);
        int generation;
        bool shouldPost;
        lock (_stepUiGate)
        {
            _pendingStepProgress = progress;
            _pendingStepText = stepText;
            _pendingStepUiGeneration = _stepUiGeneration;
            generation = _stepUiGeneration;
            shouldPost = !_stepUiPosted;
            _stepUiPosted = true;
        }

        if (shouldPost)
        {
            _dispatcher.Post(() => FlushStepState(generation));
        }
    }

    private void FlushStepState(int generation)
    {
        lock (_stepUiGate)
        {
            if (generation != _stepUiGeneration || _pendingStepUiGeneration != generation)
            {
                return;
            }

            Progress = _pendingStepProgress;
            CurrentStepText = _pendingStepText;
            _stepUiPosted = false;
        }
    }

    private void InvalidateStepUi()
    {
        lock (_stepUiGate)
        {
            _stepUiGeneration++;
            _pendingStepText = null;
            _pendingStepUiGeneration = _stepUiGeneration - 1;
            _stepUiPosted = false;
        }
    }

    private static void ValidateOptionalSetpoints(double? voltage, double? current)
    {
        if (voltage is { } v && (!double.IsFinite(v) || v < 0 || v > 30))
        {
            throw new InvalidOperationException("序列电压必须在 0..30 V 范围内。");
        }

        if (current is { } i && (!double.IsFinite(i) || i < 0 || i > 10))
        {
            throw new InvalidOperationException("序列电流必须在 0..10 A 范围内。");
        }
    }

    private static void ValidateDwell(double dwellSeconds)
    {
        if (!double.IsFinite(dwellSeconds) || dwellSeconds < 0 || dwellSeconds > 24 * 60 * 60)
        {
            throw new InvalidOperationException("每步停留时间必须在 0..86400 秒范围内。");
        }
    }

    internal static void ValidateSweep(SweepSnapshot snapshot, out int stepCount)
    {
        if (!double.IsFinite(snapshot.Start) || !double.IsFinite(snapshot.Stop) || !double.IsFinite(snapshot.Step)
            || !double.IsFinite(snapshot.DwellSeconds))
        {
            throw new InvalidOperationException("扫描参数必须是有限数值。");
        }

        var maximum = snapshot.Target == SweepTarget.Voltage ? 30.0 : 10.0;
        if (snapshot.Start < 0 || snapshot.Start > maximum || snapshot.Stop < 0 || snapshot.Stop > maximum)
        {
            throw new InvalidOperationException($"扫描目标范围必须在 0..{maximum:0.##} 内。");
        }

        var difference = snapshot.Stop - snapshot.Start;
        if (Math.Abs(difference) < 1e-12)
        {
            stepCount = 1;
        }
        else
        {
            if (snapshot.Step == 0 || Math.Sign(snapshot.Step) != Math.Sign(difference))
            {
                throw new InvalidOperationException("扫描步长方向必须与起止方向一致，且不能为零。");
            }

            var intervals = Math.Floor(Math.Abs(difference / snapshot.Step) + 1e-10);
            if (!double.IsFinite(intervals) || intervals > 19_999)
            {
                throw new InvalidOperationException("扫描点数过多；单次运行最多 20000 点。");
            }

            stepCount = checked((int)intervals + 1);
        }

        ValidateDwell(snapshot.DwellSeconds);
    }

    internal static void ValidateTimer(TimerSnapshot snapshot)
    {
        if (!double.IsFinite(snapshot.TotalSeconds) || snapshot.TotalSeconds <= 0 || snapshot.TotalSeconds > 7 * 24 * 60 * 60)
            throw new InvalidOperationException("定时总时长必须在 (0, 604800] 秒范围内。");
    }

    private sealed class OutputPlan(IDp200Session session)
    {
        private readonly Dp200Reply _initial = session.LiveReading ?? throw new InvalidOperationException("无有效设定读数。");
        private int? _mv, _ma;
        private bool? _on;

        internal void Check(double? voltage, double? current, bool? output)
        {
            if (voltage is { } v && Math.Round(v, 3) != v || current is { } a && Math.Round(a, 3) != a)
                throw new InvalidOperationException("DP200 设定值最多三位小数。");
            _mv = voltage.HasValue ? (int)Math.Round(voltage.Value * 1000) : _mv ?? _initial.SetMillivolts;
            _ma = current.HasValue ? (int)Math.Round(current.Value * 1000) : _ma ?? _initial.SetMilliamps;
            _on = output ?? _on ?? _initial.Meter!.Value.OutputOn;
            if (_mv > _initial.MaxMillivolts || _on == true && (long)_mv.Value * _ma.Value > 200_000_000)
                throw new InvalidOperationException("程序超过设备电压上限或输出功率 200 W。");
        }
    }

    private static string FormatDp200Timing(Dp200AutomationTiming? timing)
    {
        if (timing is null) return string.Empty;
        var details = new List<string>();
        static string Milliseconds(TimeSpan value) => $"{value.TotalMilliseconds:0.0} ms";

        if (timing.QueueDelay is { } queue)
            details.Add($"排队 {Milliseconds(queue)}");
        if (!string.IsNullOrWhiteSpace(timing.QueueStage))
            details.Add($"排队阶段 {timing.QueueStage}");
        if (timing.CachedStatusHit is { } cacheHit)
        {
            var cache = cacheHit ? "命中" : "未命中";
            if (timing.CachedStatusAge is { } age) cache += $" {Milliseconds(age)}";
            if (timing.CachedStatusExpiredDuringValidation == true) cache += "→过期";
            details.Add($"缓存 {cache}");
        }
        if (timing.FreshPreRead is { } preRead)
            details.Add($"新鲜预读 {Milliseconds(preRead)}");
        if (timing.GattWriteValueAsync is { } write)
            details.Add($"GATT写调用 {Milliseconds(write)}");
        if (timing.NotificationAckWait is { } ack)
        {
            var ackText = Milliseconds(ack);
            if (timing.NotificationAckArrivedDuringWrite == true) ackText += "（写入内到达）";
            details.Add($"ACK等待 {ackText}");
        }
        if (timing.PostWriteMeterRead is { } postRead)
            details.Add($"写后仪表回读 {Milliseconds(postRead)}");
        if (timing.PublishMeasurement?.PreRead is { } prePublish)
            details.Add($"预读发布 {Milliseconds(prePublish)}");
        if (timing.PublishMeasurement?.PostWrite is { } postPublish)
            details.Add($"写后发布 {Milliseconds(postPublish)}");
        if (timing.TotalTransaction is { } total)
            details.Add($"入队至完成 {Milliseconds(total)}");

        return details.Count == 0 ? string.Empty : $" · DP200时序 {string.Join(" · ", details)}";
    }

    private void ReportPoint(IDeviceSession session, string point)
    {
        var reading = (session as IDp200Session)?.LiveReading;
        var v = reading?.SetMillivolts / 1000d ?? session.VoltageSetpoint;
        var a = reading?.SetMilliamps / 1000d ?? session.CurrentSetpoint;
        Publish(new AutomationEvent(DateTimeOffset.UtcNow, "INFO",
            $"{point} · 设定 {v:F3} V / {a:F3} A · 输出{(session.OutputEnabled ? "开" : "关")}"));
    }

    private bool IsCurrent(IDeviceSession session) => ReferenceEquals(_sessionProvider(), session) && CanUseControl(session);

    private static bool CanUseControl(IDeviceSession session) =>
        session.IsConnected && (session.CanControl
            || session is IDp200AutomationChannel { CanEditOutput: true });

    private static Task ApplyEditAsync(IDeviceSession session, double? voltage, double? current,
        bool? output, CancellationToken token, Action<long>? commandStarted = null,
        Action<Dp200AutomationTiming>? diagnosticTiming = null)
    {
        if (session is IDp200AutomationChannel dp200)
            return dp200.ApplyAutomationEditAsync(voltage, current, output, token, commandStarted, diagnosticTiming);

        if (!session.CanControl)
            throw new InvalidOperationException("当前会话没有可用的控制通道。");

        return ApplyGenericEditAsync(session, voltage, current, output, token);
    }

    private static async Task ApplyGenericEditAsync(IDeviceSession session, double? voltage, double? current,
        bool? output, CancellationToken token)
    {
        if (voltage is { } v) await session.SetVoltageAsync(v, token).ConfigureAwait(false);
        token.ThrowIfCancellationRequested();
        if (current is { } a) await session.SetCurrentAsync(a, token).ConfigureAwait(false);
        token.ThrowIfCancellationRequested();
        if (output is { } enabled) await session.SetOutputAsync(enabled, token).ConfigureAwait(false);
    }

    private void EnsureSessionHealthy(IDeviceSession session)
    {
        if (!IsCurrent(session))
        {
            throw new OperationCanceledException("控制会话已断开或失去控制能力。");
        }

        if (session.FaultText is { } fault)
        {
            throw new OperationCanceledException($"设备故障：{fault}");
        }
    }

    private async Task SetRunStateAsync(string status, double progress, string? step, bool running)
    {
        InvalidateStepUi();
        await _dispatcher.InvokeAsync(() =>
        {
            StatusText = status;
            Progress = progress;
            CurrentStepText = step;
            IsRunning = running;
        });
    }

    private Task SetProgressAsync(double progress) =>
        _dispatcher.InvokeAsync(() => Progress = progress);

    private void Publish(AutomationEvent automationEvent)
    {
        var handlers = Event;
        if (handlers is null)
        {
            return;
        }

        foreach (Action<AutomationEvent> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(automationEvent);
            }
            catch
            {
                // A UI observer must not terminate a hardware sequence.
            }
        }
    }

}
