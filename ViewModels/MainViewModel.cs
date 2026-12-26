using System.Collections.Concurrent;
using System.Collections.ObjectModel;
using Microsoft.Win32;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;
using System.Windows;
using System.Windows.Threading;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel : ObservableObject, IMainViewModel, IDisposable, IAsyncDisposable
{
    private static readonly ProtectionLimits DefaultLimits = new(31.0, 10.5, 205.0);
    private const int MaximumFrames = 2_000;
    private const int MaximumLogs = 1_000;
    private const int MaximumAutomationEvents = 500;
    private static readonly TimeSpan DefaultScanAutoStopTimeout = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan DefaultScanStopConfirmationTimeout = TimeSpan.FromSeconds(3);

    private IBleDiscoveryService _discovery;
    private readonly Func<IBleDiscoveryService> _discoveryFactory;
    private readonly TimeSpan _scanAutoStopTimeout;
    private readonly TimeSpan _scanStopConfirmationTimeout;
    private int _scanGeneration;
    private bool _scanAutoStopPending;
    private readonly SettingsStore _settingsStore;
    private readonly Func<CancellationToken, Task<SettingsLoadResult>> _loadSettingsAsync;
    private int _settingsApplied;
    private int _settingsSaveRequested;
    private readonly AutomationEngine _automation;
    private readonly SemaphoreSlim _sessionGate = new(1, 1);
    private readonly SemaphoreSlim _recordingGate = new(1, 1);
    private readonly object _sampleRateGate = new();
    private readonly Queue<DateTimeOffset> _sampleArrivals = new();
    private readonly object _initializeGate = new();
    private readonly object _pendingQueueGate = new();
    private bool _autoConnectPending;
    private long? _autoConnectAfter;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly ConcurrentQueue<RawFrameRecord> _pendingFrames = new();
    private readonly ConcurrentQueue<LogEntry> _pendingLogs = new();
    private readonly ConcurrentQueue<AutomationEvent> _pendingAutomationEvents = new();
    private int _pendingFrameCount;
    private int _pendingLogCount;
    private int _pendingAutomationEventCount;

    private DispatcherTimer? _uiTimer;
    private Task? _initializeTask;
    private Task? _startupScanTask;
    private int _startupScanSuppressed;
    private Task? _disposeTask;
    private IDeviceSession? _session;
    private Action<string, string>? _sessionLogHandler;
    private Action? _sessionStateHandler;
    private Action<TelemetrySample, int>? _sessionStatusSampleHandler;
    private Action<RawFrameRecord>? _sessionRawFrameHandler;
    private ITelemetrySource? _telemetrySource;
    private Action<TelemetrySample>? _telemetryHandler;
    private CsvTelemetryRecorder? _recorder;
    private CsvTelemetryPlayer? _player;
    private BleDeviceItem? _selectedDevice;
    private GattServiceItem? _selectedService;
    private string _rawHexInput = string.Empty;
    private ProtectionLimits _limits = new(DefaultLimits.Ovp, DefaultLimits.Ocp, DefaultLimits.Opp);
    private DeviceInfo _deviceInfo = DeviceInfo.Unknown("未连接");
    private string _statusText = "未连接";
    private string _connectionStateText = "未连接";
    private string _modeText = "未连接";
    private string? _faultText;
    private double _voltage = double.NaN;
    private double _current = double.NaN;
    private double _power = double.NaN;
    private double _temperature = double.NaN;
    private double _energyWh = double.NaN;
    private double _capacityAh = double.NaN;
    private double _sampleRateHz;
    private double _voltageSetpoint = 5.0;
    private double _currentSetpoint = 1.0;
    private bool _outputOn;
    private bool _isScanning;
    private bool _isBusy;
    private bool _isConnected;
    private bool _isSimulated;
    private bool _canControl;
    private bool _hasTelemetry;
    private bool _rawWriteUnlocked;
    private bool _isRecording;
    private string? _recordingPath;
    private bool _isReplaying;
    private string? _replayFileName;
    private DateTimeOffset _lastDeviceCollectionRefresh;
    private int _deviceCollectionDirty = 1;
    private int _disposed;
    private readonly Func<IReadOnlyList<string>> _hidDiscovery;
    private IReadOnlyList<string> _hidPaths = Array.Empty<string>();
    private DateTimeOffset _hidDiscoveredAt = DateTimeOffset.MinValue;

    public MainViewModel() : this(new SettingsStore(), static () => new BleDiscoveryService(),
        hidDiscovery: static () => Dp200NativeDiscovery.DiscoverHid()) { }

    // Explicit composition for isolated offline checks: inject storage and discovery
    // before initialization, so a test cannot touch real settings or a BLE watcher.
    internal MainViewModel(SettingsStore settingsStore, Func<IBleDiscoveryService> discoveryFactory,
        Func<TelemetryCapture, CancellationToken, Task<string>>? saveCaptureAsync = null,
        Func<CancellationToken, Task<SettingsLoadResult>>? loadSettingsAsync = null,
        TimeSpan? scanAutoStopTimeout = null, TimeSpan? scanStopConfirmationTimeout = null,
        Func<IReadOnlyList<string>>? hidDiscovery = null)
    {
        _settingsStore = settingsStore ?? throw new ArgumentNullException(nameof(settingsStore));
        _loadSettingsAsync = loadSettingsAsync ?? _settingsStore.LoadAsync;
        _scanAutoStopTimeout = scanAutoStopTimeout ?? DefaultScanAutoStopTimeout;
        _scanStopConfirmationTimeout = scanStopConfirmationTimeout ?? DefaultScanStopConfirmationTimeout;
        if (_scanAutoStopTimeout < TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(scanAutoStopTimeout));
        if (_scanStopConfirmationTimeout <= TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(scanStopConfirmationTimeout));
        _captureStore = new TelemetryCaptureStore(System.IO.Path.Combine(_settingsStore.DirectoryPath, "captures"));
        _saveCaptureAsync = saveCaptureAsync ?? _captureStore.SaveAsync;
        _discoveryFactory = discoveryFactory ?? throw new ArgumentNullException(nameof(discoveryFactory));
        _hidDiscovery = hidDiscovery ?? (static () => Array.Empty<string>());
        Devices = [];
        Services = [];
        Characteristics = [];
        Frames = [];
        Logs = [];
        AutomationEvents = [];
        Presets = CreateDefaultPresets();
        Ring = new TelemetryRing();
        _discovery = CreateDiscoveryService();
        _automation = new AutomationEngine(() => IsReplaying ? null : Volatile.Read(ref _session),
            () => !IsBusy && !_sending && (!_apiUiOperationScheduler.IsBusy || _apiAutomationStartLease) && !IsReplaying &&
                ReferenceEquals(TelemetrySource, _session) && Volatile.Read(ref _disposed) == 0);
        _automation.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(AutomationEngine.IsRunning)) SyncOutputPanel();
        };
        _automation.Event += OnAutomationEvent;

        StartScanCommand = CreateAsyncCommand(StartScanAsync, () => !IsBusy && !IsScanning);
        StopScanCommand = CreateAsyncCommand(StopScanAsync, () => IsScanning);
        ConnectCommand = CreateAsyncCommand(ConnectAsync, parameter => !IsBusy && (parameter is BleDeviceItem || SelectedDevice is not null));
        DisconnectCommand = CreateAsyncCommand(DisconnectAsync, () => !IsBusy && (_session is not null || IsConnected));
        StartSimulationCommand = CreateAsyncCommand(StartSimulationAsync, () => !IsBusy);
        SetOutputCommand = CreateAsyncCommand(SetOutputAsync, parameter => parameter is bool);
        ApplySetpointsCommand = CreateAsyncCommand(ApplyDraftAsync);
        ApplyLimitsCommand = CreateAsyncCommand(ApplyLimitsAsync);
        ClearFaultCommand = CreateAsyncCommand(ClearFaultAsync);
        EmergencyOffCommand = new AsyncRelayCommand(EmergencyOffAsync, _ => CanStopOutput);
        StartDp200Command = CreateAsyncCommand(StartDp200Async, CanStartDp200);
        StopDp200Command = new RelayCommand(() =>
        {
            if (_session is not BleSession { IsMeasuring: true } ble) return;
            TriggerEngine.Disarm("用户手动停止采集");
            ble.RawWriteUnlocked = false;
            RawWriteUnlocked = false;
        }, () => Monitoring);
        RefreshServicesCommand = CreateAsyncCommand(RefreshServicesAsync, () => ManualBleAvailable);
        ReadCharacteristicCommand = CreateAsyncCommand(ReadCharacteristicAsync, parameter => ManualBleAvailable && parameter is GattCharacteristicItem { CanRead: true });
        WriteCharacteristicCommand = CreateAsyncCommand(WriteCharacteristicAsync, parameter => ManualBleAvailable && RawWriteUnlocked && parameter is GattCharacteristicItem { CanWrite: true });
        ToggleSubscribeCommand = CreateAsyncCommand(ToggleSubscribeAsync, parameter => ManualBleAvailable && RawWriteUnlocked && parameter is GattCharacteristicItem { CanNotify: true });
        SendRawCommand = CreateAsyncCommand(SendRawAsync, () => ManualBleAvailable && RawWriteUnlocked);
        ClearFramesCommand = new RelayCommand(() => UiDispatcher.Post(Frames.Clear));
        ClearLogsCommand = new RelayCommand(() => UiDispatcher.Post(Logs.Clear));
        ApplyPresetCommand = CreateAsyncCommand(ApplyPresetAsync, parameter => parameter is PresetGroup);
        SavePresetsCommand = CreateAsyncCommand(SavePresetsAsync);
        StartRecordingCommand = CreateAsyncCommand(StartRecordingAsync, () => HasTelemetry && !IsRecording);
        StopRecordingCommand = CreateAsyncCommand(StopRecordingAsync, () => IsRecording);
        LoadCsvCommand = CreateAsyncCommand(LoadCsvAsync, () => !IsBusy);
        StopReplayCommand = CreateAsyncCommand(StopReplayAsync, () => IsReplaying);

        InitHardwareCommands();
        InitializeTriggerCapture();
        ObserveCommandFailures();
        _ = InitializeAsync();
    }

    internal MainViewModel(SettingsStore settingsStore, Func<IBleDiscoveryService> discoveryFactory)
        : this(settingsStore, discoveryFactory, null, null)
    {
    }

    public ObservableCollection<BleDeviceItem> Devices { get; }

    public BleDeviceItem? SelectedDevice
    {
        get => _selectedDevice;
        set
        {
            if (!SetUiProperty(ref _selectedDevice, value)) return;
            OnPropertyChanged(nameof(ConnectLabel));
            if (value is not null)
            {
                var wasPending = _autoConnectPending;
                CancelAutomaticConnection();
                if (wasPending) StatusText = "已手动选择设备 · 点击连接或重新扫描";
            }
        }
    }

    public string ConnectLabel => SelectedDevice is { } device && BleSession.IsDp200Name(device.Name)
        ? "连接并采集 DP200" : "连接所选设备";
    public bool Monitoring => _session is IDp200Session { IsMeasuring: true };
    public bool ManualBleAvailable => _session is BleSession { IsConnected: true, IsMeasuring: false } && !IsBusy;

    public bool IsScanning { get => _isScanning; private set => SetUiProperty(ref _isScanning, value); }
    public string RunningBuild { get; } = $"运行版本 · {typeof(MainViewModel).Module.ModuleVersionId.ToString("N")[..12].ToUpperInvariant()}";
    public bool IsBusy { get => _isBusy; private set => SetUiProperty(ref _isBusy, value); }
    public bool IsConnected { get => _isConnected; private set => SetUiProperty(ref _isConnected, value); }
    public bool IsSimulated { get => _isSimulated; private set => SetUiProperty(ref _isSimulated, value); }
    public bool CanControl { get => _canControl; private set => SetUiProperty(ref _canControl, value); }
    public bool HasTelemetry { get => _hasTelemetry; private set => SetUiProperty(ref _hasTelemetry, value); }
    public string StatusText { get => _statusText; private set => SetUiProperty(ref _statusText, value); }
    public string ConnectionStateText { get => _connectionStateText; private set => SetUiProperty(ref _connectionStateText, value); }
    public DeviceInfo DeviceInfo { get => _deviceInfo; private set => SetUiProperty(ref _deviceInfo, value); }

    public System.Windows.Input.ICommand StartScanCommand { get; }
    public System.Windows.Input.ICommand StopScanCommand { get; }
    public System.Windows.Input.ICommand ConnectCommand { get; }
    public System.Windows.Input.ICommand DisconnectCommand { get; }
    public System.Windows.Input.ICommand StartSimulationCommand { get; }

    public double Voltage { get => _voltage; private set => SetUiProperty(ref _voltage, value); }
    public double Current { get => _current; private set => SetUiProperty(ref _current, value); }
    public double Power { get => _power; private set => SetUiProperty(ref _power, value); }
    public double Temperature { get => _temperature; private set => SetUiProperty(ref _temperature, value); }
    public double EnergyWh { get => _energyWh; private set => SetUiProperty(ref _energyWh, value); }
    public double CapacityAh { get => _capacityAh; private set => SetUiProperty(ref _capacityAh, value); }
    public bool OutputOn { get => _outputOn; private set => SetUiProperty(ref _outputOn, value); }
    public string ModeText { get => _modeText; private set => SetUiProperty(ref _modeText, value); }
    public string? FaultText { get => _faultText; private set => SetUiProperty(ref _faultText, value); }
    public double SampleRateHz { get => _sampleRateHz; private set => SetUiProperty(ref _sampleRateHz, value); }

    public TelemetryRing Ring { get; }

    public ITelemetrySource? TelemetrySource => Volatile.Read(ref _telemetrySource);

    public double VoltageSetpoint
    {
        get => _voltageSetpoint;
        set => SetUiProperty(ref _voltageSetpoint, value);
    }

    public double CurrentSetpoint
    {
        get => _currentSetpoint;
        set => SetUiProperty(ref _currentSetpoint, value);
    }

    public ProtectionLimits Limits
    {
        get => _limits;
        set => SetUiProperty(ref _limits, value ?? new ProtectionLimits(DefaultLimits.Ovp, DefaultLimits.Ocp, DefaultLimits.Opp));
    }

    public System.Windows.Input.ICommand SetOutputCommand { get; }
    public System.Windows.Input.ICommand ApplySetpointsCommand { get; }
    public System.Windows.Input.ICommand ApplyLimitsCommand { get; }
    public System.Windows.Input.ICommand ClearFaultCommand { get; }
    public System.Windows.Input.ICommand EmergencyOffCommand { get; }

    public ObservableCollection<GattServiceItem> Services { get; }
    public ObservableCollection<GattCharacteristicItem> Characteristics { get; }

    public GattServiceItem? SelectedService
    {
        get => _selectedService;
        set
        {
            var dispatcher = Application.Current?.Dispatcher;
            if (dispatcher is not null && !dispatcher.CheckAccess())
            {
                UiDispatcher.Post(() => SelectedService = value);
                return;
            }

            if (!SetUiProperty(ref _selectedService, value))
            {
                return;
            }

            Characteristics.Clear();
            if (value is not null)
            {
                _ = LoadCharacteristicsSafelyAsync(value);
            }
        }
    }

    public string RawHexInput { get => _rawHexInput; set => SetUiProperty(ref _rawHexInput, value ?? string.Empty); }
    public System.Windows.Input.ICommand StartDp200Command { get; }
    public System.Windows.Input.ICommand StopDp200Command { get; }
    public System.Windows.Input.ICommand RefreshServicesCommand { get; }
    public System.Windows.Input.ICommand ReadCharacteristicCommand { get; }
    public System.Windows.Input.ICommand WriteCharacteristicCommand { get; }
    public System.Windows.Input.ICommand ToggleSubscribeCommand { get; }
    public System.Windows.Input.ICommand SendRawCommand { get; }

    public bool RawWriteUnlocked
    {
        get => _rawWriteUnlocked;
        set
        {
            if (SetUiProperty(ref _rawWriteUnlocked, value))
            {
                if (_session is BleSession bleSession)
                {
                    bleSession.RawWriteUnlocked = value;
                }

                AddLog(value ? "WARN" : "INFO", value
                    ? "原始写入已由 UI 显式解锁；请仅对已确认的 GATT 端点操作。"
                    : "原始写入已锁定。");
            }
        }
    }

    public System.Windows.Input.ICommand ClearFramesCommand { get; }
    public ObservableCollection<RawFrameRecord> Frames { get; }
    public ObservableCollection<LogEntry> Logs { get; }
    public System.Windows.Input.ICommand ClearLogsCommand { get; }

    public IAutomationEngine Automation => _automation;
    public ObservableCollection<AutomationEvent> AutomationEvents { get; }
    public ObservableCollection<PresetGroup> Presets { get; }
    public System.Windows.Input.ICommand ApplyPresetCommand { get; }
    public System.Windows.Input.ICommand SavePresetsCommand { get; }

    public bool IsRecording { get => _isRecording; private set => SetUiProperty(ref _isRecording, value); }
    public string? RecordingPath { get => _recordingPath; private set => SetUiProperty(ref _recordingPath, value); }
    public bool IsReplaying { get => _isReplaying; private set => SetUiProperty(ref _isReplaying, value); }
    public string? ReplayFileName { get => _replayFileName; private set => SetUiProperty(ref _replayFileName, value); }
    public System.Windows.Input.ICommand StartRecordingCommand { get; }
    public System.Windows.Input.ICommand StopRecordingCommand { get; }
    public System.Windows.Input.ICommand LoadCsvCommand { get; }
    public System.Windows.Input.ICommand StopReplayCommand { get; }

    public Task InitializeAsync()
    {
        lock (_initializeGate)
        {
            return _initializeTask ??= InitializeCoreAsync();
        }
    }

    /// <summary>
    /// Window-only, one-shot startup action. Construction/initialization and API
    /// fixtures never start discovery; a skipped or cancelled startup is not retried.
    /// </summary>
    public Task StartStartupScanAsync()
    {
        lock (_initializeGate)
        {
            return _startupScanTask ??= StartStartupScanCoreAsync();
        }
    }

    private async Task StartStartupScanCoreAsync()
    {
        try
        {
            await InitializeAsync().ConfigureAwait(false);
            await UiDispatcher.InvokeAsync(async () =>
            {
                if (!CanStartStartupScan) return;
                await _apiUiOperationScheduler.ExecuteAsync(async () =>
                {
                    // Recheck inside the same lease used by UI commands and API calls.
                    if (CanStartStartupScan) await StartScanAsync(null);
                }, _lifetime.Token);
            }).ConfigureAwait(false);
        }
        catch (OperationBusyException)
        {
            // A user/API operation wins. Do not queue a later surprise scan.
        }
        catch (OperationCanceledException) when (Volatile.Read(ref _disposed) != 0 || _lifetime.IsCancellationRequested)
        {
        }
        catch (Exception exception)
        {
            try
            {
                await UiDispatcher.InvokeAsync(() =>
                {
                    if (Volatile.Read(ref _disposed) != 0 || _apiStopping) return;
                    StatusText = $"启动 BLE 扫描失败：{exception.Message}";
                    AddLog("ERROR", StatusText);
                }).ConfigureAwait(false);
            }
            catch (Exception reportingException)
            {
                System.Diagnostics.Debug.WriteLine($"启动扫描失败且无法记录：{exception.GetType().Name}/{reportingException.GetType().Name}");
            }
        }
    }

    private bool CanStartStartupScan => Volatile.Read(ref _disposed) == 0 && !_apiStopping
        && Volatile.Read(ref _startupScanSuppressed) == 0
        && !_automation.IsRunning
        && !IsScanning && _discovery.Status is not (
            Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started or
            Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
        && CanAutoConnect;

    private void CancelAutomaticConnection()
    {
        Interlocked.Exchange(ref _startupScanSuppressed, 1);
        _autoConnectPending = false;
        _autoConnectAfter = null;
    }

    public void Dispose() => _ = DisposeSafelyAsync();

    public ValueTask DisposeAsync()
    {
        lock (_initializeGate)
        {
            _disposeTask ??= DisposeCoreAsync();
            return new ValueTask(_disposeTask);
        }
    }

    private async Task InitializeCoreAsync()
    {
        try
        {
            var result = await _loadSettingsAsync(_lifetime.Token).ConfigureAwait(false);
            await UiDispatcher.InvokeAsync(() =>
            {
                if (Volatile.Read(ref _disposed) != 0)
                {
                    return;
                }

                WaveIndex = result.Settings.WaveIndex;
                MeterIndex = result.Settings.MeterIndex;
                RestoreTriggerConfiguration(result.Settings.CaptureRules);
                VoltageSetpoint = result.Settings.VoltageSetpoint;
                CurrentSetpoint = result.Settings.CurrentSetpoint;
                for (var index = 0; index < Presets.Count; index++)
                {
                    var saved = result.Settings.Presets[index];
                    Presets[index].Name = saved.Name;
                    Presets[index].Voltage = saved.Voltage;
                    Presets[index].Current = saved.Current;
                    Presets[index].Enabled = saved.Enabled;
                }

                EnsureUiTimer();
                RefreshHidDevices();
                if (result.Warning is not null)
                {
                    AddLog("WARN", result.Warning);
                }
                // Displaying fallback defaults must not authorize overwriting a failed settings file.
                Volatile.Write(ref _settingsApplied, result.Warning is null ? 1 : 0);
            });
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
        {
            // Closing cancels state loading without surfacing a startup failure.
        }
        catch (Exception exception)
        {
            await UiDispatcher.InvokeAsync(() =>
            {
                if (Volatile.Read(ref _disposed) != 0) return;
                EnsureUiTimer();
                AddLog("ERROR", $"初始化用户状态失败，使用默认值：{exception.Message}");
            });
        }
    }

    private async Task StartScanAsync(object? _)
    {
        EnsureNotDisposed();
        CancelAutomaticConnection();
        CancelScanAutoStop();
        try
        {
            await UiDispatcher.InvokeAsync(() =>
            {
                if (Volatile.Read(ref _disposed) != 0 || _apiStopping) return;
                // A new watcher per scan keeps late callbacks and previously cached
                // device names out of the decision to open a hardware connection.
                ReplaceDiscoveryService();
                RefreshHidDevices();
                _autoConnectPending = false;
                _autoConnectAfter = null;
                SelectedDevice = null;
                Devices.Clear();
                Interlocked.Exchange(ref _deviceCollectionDirty, 1);
                _discovery.Start();
                // WinRT may still return Created just after Start(). The watcher reports
                // failures through Stopped; keep the stop command available while starting.
                var scanStatus = _discovery.Status;
                IsScanning = scanStatus is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                    or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
                    or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping;
                _autoConnectPending = IsScanning && CanAutoConnect;
                if (IsScanning) ScheduleScanAutoStop();
                StatusText = !IsScanning ? $"扫描未启动：{scanStatus}"
                    : _autoConnectPending ? "正在扫描 · 发现唯一 DP200 后自动连接并采集（超时自动停止）" : "正在扫描 BLE 设备（超时自动停止）";
                ConnectionStateText = IsConnected ? ConnectionStateText : "未连接";
                AddLog(IsScanning ? "INFO" : "ERROR", StatusText);
            });
        }
        catch (Exception exception)
        {
            IsScanning = false;
            StatusText = $"BLE 扫描启动失败：{exception.Message}";
            AddLog("ERROR", StatusText);
        }
    }

    private IBleDiscoveryService CreateDiscoveryService()
    {
        var service = _discoveryFactory();
        service.DeviceObserved += OnDeviceObserved;
        service.StatusChanged += status => OnDiscoveryStatusChanged(service, status);
        return service;
    }

    private void ScheduleScanAutoStop()
    {
        var generation = Interlocked.Increment(ref _scanGeneration);
        _scanAutoStopPending = false;
        _ = StopScanAfterTimeoutAsync(generation);
    }

    private async Task StopScanAfterTimeoutAsync(int generation)
    {
        var warningLogged = false;
        try
        {
            await Task.Delay(_scanAutoStopTimeout, _lifetime.Token).ConfigureAwait(false);
            while (Volatile.Read(ref _disposed) == 0
                && generation == Volatile.Read(ref _scanGeneration)
                && IsScanning)
            {
                try
                {
                    await UiDispatcher.InvokeAsync(async () =>
                    {
                        await _apiUiOperationScheduler.ExecuteAsync(async () =>
                        {
                            if (Volatile.Read(ref _disposed) != 0
                                || generation != Volatile.Read(ref _scanGeneration)
                                || !IsScanning)
                                return;

                            var source = _discovery;
                            _scanAutoStopPending = true;
                            if (!await StopScanAndWaitAsync(_lifetime.Token, automatic: true, expectedSource: source)
                                && !warningLogged)
                            {
                                AddLog("WARN", "BLE 扫描自动停止尚未确认，将继续守护并重试停止。");
                                warningLogged = true;
                            }
                        }, _lifetime.Token);
                    }).ConfigureAwait(false);
                }
                catch (OperationBusyException)
                {
                    // A UI/API operation owns the shared lease; retry after it completes.
                }

                if (Volatile.Read(ref _disposed) != 0
                    || generation != Volatile.Read(ref _scanGeneration)
                    || !IsScanning)
                    return;

                await Task.Delay(TimeSpan.FromMilliseconds(250), _lifetime.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested) { }
        catch (Exception exception)
        {
            try { await UiDispatcher.InvokeAsync(() => AddLog("ERROR", $"BLE 扫描自动停止失败：{exception.Message}")).ConfigureAwait(false); }
            catch (Exception) { }
        }
    }

    private void ReplaceDiscoveryService()
    {
        var oldService = _discovery;
        oldService.DeviceObserved -= OnDeviceObserved;
        oldService.Dispose();
        _discovery = CreateDiscoveryService();
    }

    private async Task StopScanAsync(object? _)
    {
        await StopScanAndWaitAsync(_lifetime.Token);
    }

    private void CancelScanAutoStop()
    {
        Interlocked.Increment(ref _scanGeneration);
        _scanAutoStopPending = false;
    }

    private async Task<bool> StopScanAndWaitAsync(CancellationToken token, bool automatic = false,
        IBleDiscoveryService? expectedSource = null)
    {
        CancelAutomaticConnection();
        var source = expectedSource ?? _discovery;
        if (!ReferenceEquals(source, _discovery)) return false;
        var stopped = new TaskCompletionSource<Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        void OnStatusChanged(Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus status)
        {
            if (status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopped
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Aborted)
                stopped.TrySetResult(status);
        }
        static bool IsActiveStatus(Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus status) =>
            status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping;

        source.StatusChanged += OnStatusChanged;
        try
        {
            var status = source.Status;
            OnStatusChanged(status);
            if (status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created && !IsScanning)
                return true;
            var createdDeadline = DateTimeOffset.UtcNow + _scanStopConfirmationTimeout;
            while (status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
                && DateTimeOffset.UtcNow < createdDeadline)
            {
                await Task.Delay(TimeSpan.FromMilliseconds(25), token);
                if (!ReferenceEquals(source, _discovery)) return false;
                status = source.Status;
            }

            if (status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started)
                source.Stop();
            status = source.Status;
            if (status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
            {
                status = await stopped.Task.WaitAsync(_scanStopConfirmationTimeout, token);
                if (!ReferenceEquals(source, _discovery)) return false;
            }

            if (!ReferenceEquals(source, _discovery)) return false;
            if (status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopped
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Aborted)
            {
                IsScanning = false;
                if (_session is null)
                {
                    StatusText = status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Aborted
                        ? "BLE 扫描已中止"
                        : automatic ? "BLE 扫描已自动停止" : "未连接";
                }
                _scanAutoStopPending = false;
                AddLog("INFO", status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Aborted
                    ? "BLE 扫描已结束（watcher aborted）。"
                    : automatic ? "BLE 扫描已按时限自动停止。" : "BLE 扫描已停止。");
                return true;
            }

            IsScanning = IsActiveStatus(status);
            _scanAutoStopPending = false;
            if (!automatic) AddLog("WARN", "BLE 扫描停止尚未确认。");
            return false;
        }
        catch (TimeoutException)
        {
            if (!ReferenceEquals(source, _discovery)) return false;
            IsScanning = IsActiveStatus(source.Status);
            _scanAutoStopPending = false;
            if (!automatic) AddLog("WARN", "BLE 扫描停止尚未确认。");
            return false;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            if (!ReferenceEquals(source, _discovery)) return false;
            IsScanning = IsActiveStatus(source.Status);
            _scanAutoStopPending = false;
            if (!automatic) AddLog("ERROR", $"停止 BLE 扫描失败：{exception.Message}");
            return false;
        }
        finally
        {
            source.StatusChanged -= OnStatusChanged;
        }
    }

    private async Task ConnectAsync(object? parameter)
    {
        var selected = parameter as BleDeviceItem ?? SelectedDevice;
        if (selected is null)
        {
            AddLog("WARN", "请先选择一个 BLE 设备。");
            return;
        }

        await RunBusyAsync(async () =>
        {
            try
            {
                await ConnectCoreAsync(selected, parameter is "MonitorDp200", _lifetime.Token);
            }
            catch
            {
                // ConnectCoreAsync has already recorded the connection failure in the UI state.
            }
        });
    }

    private async Task ConnectCoreAsync(BleDeviceItem selected, bool monitorDp200, CancellationToken cancellationToken)
    {
        if (IsRecording)
            throw ApiRequestException.Conflict("recording_active", "Stop the active recording before replacing the telemetry session.");
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _lifetime.Token);
        var token = linked.Token;
        await _sessionGate.WaitAsync(token);
        try
        {
            if (IsRecording)
                throw ApiRequestException.Conflict("recording_active", "Stop the active recording before replacing the telemetry session.");
            await _automation.StopAsync();
            if (!await StopScanAndWaitAsync(token))
                throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan could not be confirmed stopped before connecting.");

            await StopPlayerCoreAsync(clearSource: true);
            await RemoveCurrentSessionAsync();
            RawWriteUnlocked = false;
            var hidPath = Dp200NativeDiscovery.ResolveHidPath(selected.Address, _hidPaths);
            if (hidPath is not null)
            {
                var native = new Dp200NativeSession(Dp200NativeTransport.UsbHid, hidPath);
                AttachSession(native);
                await native.ConnectAsync(token);
                await UiDispatcher.InvokeAsync(() =>
                {
                    Services.Clear();
                    Characteristics.Clear();
                    SelectedService = null;
                    UpdateSessionState(native);
                    AddLog("INFO", native.StatusText);
                });
                return;
            }
            var session = new BleSession(selected.Address, BleSession.Dp200ThroughputExperimentEnabled);
            AttachSession(session);
            await session.ConnectAsync(token);
            await UiDispatcher.InvokeAsync(() =>
            {
                var availableServices = session.Services;
                Services.Clear();
                foreach (var service in availableServices)
                {
                    Services.Add(service);
                }

                SelectedService = Services.FirstOrDefault();
                UpdateSessionState(session);
                AddLog("INFO", session.StatusText);
            });
            if (monitorDp200 && BleSession.IsDp200Name(selected.Name))
            {
                await session.ConnectMonitorAsync(token);
                await UiDispatcher.InvokeAsync(() => UpdateSessionState(session));
            }
        }
        catch (ApiRequestException exception) when (exception.Code == "recording_active")
        {
            throw;
        }
        catch (Exception exception)
        {
            await RemoveCurrentSessionAsync();
            await UiDispatcher.InvokeAsync(() =>
            {
                ResetDisconnectedState();
                StatusText = $"连接失败：{exception.Message}";
                AddLog("ERROR", StatusText);
            });
            throw;
        }
        finally
        {
            _sessionGate.Release();
        }
    }

    private async Task DisconnectAsync(object? _)
    {
        await RunBusyAsync(() => DisconnectCoreAsync(expectedSession: null, _lifetime.Token));
    }

    private async Task DisconnectCoreAsync(IDeviceSession? expectedSession, CancellationToken cancellationToken)
    {
        if (IsRecording)
            throw ApiRequestException.Conflict("recording_active", "Stop the active recording before disconnecting the device.");
        await _sessionGate.WaitAsync(cancellationToken);
        try
        {
            if (IsRecording)
                throw ApiRequestException.Conflict("recording_active", "Stop the active recording before disconnecting the device.");
            if (expectedSession is not null && !ReferenceEquals(_session, expectedSession))
                throw ApiRequestException.Conflict("stale_session", "Session changed before disconnect could begin.");
            TriggerEngine.Disarm("用户主动断开设备");
            await _automation.StopAsync();
            await RemoveCurrentSessionAsync();
            await UiDispatcher.InvokeAsync(() =>
            {
                ResetDisconnectedState();
                StatusText = "未连接";
                AddLog("INFO", "设备会话已断开。");
            });
        }
        finally
        {
            _sessionGate.Release();
        }
    }

    private async Task StartSimulationAsync(object? _)
    {
        var requestedVoltage = VoltageSetpoint;
        var requestedCurrent = CurrentSetpoint;
        var requestedLimits = new ProtectionLimits(Limits.Ovp, Limits.Ocp, Limits.Opp);
        await RunBusyAsync(async () =>
        {
            await _sessionGate.WaitAsync();
            try
            {
                if (IsRecording)
                    throw ApiRequestException.Conflict("recording_active", "Stop the active recording before replacing the telemetry session.");
                await _automation.StopAsync();
                await StopPlayerCoreAsync(clearSource: true);
                await RemoveCurrentSessionAsync();
                var session = new SimulatedSession();
                AttachSession(session);
                await session.ConnectAsync(_lifetime.Token);
                await session.SetVoltageAsync(requestedVoltage);
                await session.SetCurrentAsync(requestedCurrent);
                await session.SetLimitsAsync(requestedLimits);
                await UiDispatcher.InvokeAsync(() =>
                {
                    UpdateSessionState(session);
                    AddLog("INFO", "已启动内置仿真会话；数值明确标记为仿真数据。");
                });
            }
            catch (ApiRequestException exception) when (exception.Code == "recording_active")
            {
                throw;
            }
            catch (Exception exception)
            {
                await RemoveCurrentSessionAsync();
                await UiDispatcher.InvokeAsync(() =>
                {
                    ResetDisconnectedState();
                    StatusText = $"仿真启动失败：{exception.Message}";
                    AddLog("ERROR", StatusText);
                });
            }
            finally
            {
                _sessionGate.Release();
            }
        });
    }

    private bool CanStartDp200() => !IsBusy && !IsReplaying && RawWriteUnlocked
        && _session is BleSession { IsConnected: true, IsMeasuring: false, RawWriteUnlocked: true };

    private async Task StartDp200Async(object? _)
    {
        if (!CanStartDp200() || _session is not BleSession session) return;
        await RunBusyAsync(async () =>
        {
            try
            {
                await session.StartDp200Async(_lifetime.Token);
            }
            catch (Exception ex)
            {
                if (ReferenceEquals(_session, session)) StatusText = ex.Message;
                throw;
            }
        });
    }

    private async Task RefreshServicesAsync(object? _)
    {
        if (_session is not BleSession session || !session.IsConnected)
        {
            AddLog("WARN", "当前没有已连接的 BLE 会话。");
            return;
        }

        try
        {
            var services = await session.RefreshServicesAsync();
            await UiDispatcher.InvokeAsync(() =>
            {
                SelectedService = null;
                Services.Clear();
                foreach (var service in services)
                {
                    Services.Add(service);
                }

                SelectedService = Services.FirstOrDefault();
                AddLog("INFO", $"已刷新 GATT 服务：{Services.Count} 项。");
            });
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"刷新 GATT 服务失败：{exception.Message}");
        }
    }

    private async Task LoadCharacteristicsSafelyAsync(GattServiceItem service)
    {
        if (_session is not BleSession session || !session.IsConnected)
        {
            return;
        }

        try
        {
            var values = await session.GetCharacteristicsAsync(service);
            await UiDispatcher.InvokeAsync(() =>
            {
                if (!ReferenceEquals(SelectedService, service))
                {
                    return;
                }

                Characteristics.Clear();
                foreach (var characteristic in values)
                {
                    Characteristics.Add(characteristic);
                }
            });
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"读取特征列表失败：{exception.Message}");
        }
    }

    private async Task ReadCharacteristicAsync(object? parameter)
    {
        if (parameter is not GattCharacteristicItem item || _session is not BleSession session)
        {
            return;
        }

        try
        {
            var value = await session.ReadCharacteristicAsync(item);
            AddLog("INFO", $"读取 {item.UuidText}：{value}");
        }
        catch (Exception exception)
        {
            AddLog("ERROR", exception.Message);
        }
    }

    private async Task WriteCharacteristicAsync(object? parameter)
    {
        if (parameter is not GattCharacteristicItem item || _session is not BleSession session)
        {
            return;
        }

        if (!RawWriteUnlocked)
        {
            AddLog("WARN", "原始写入未解锁：特征写入已拒绝。");
            return;
        }

        if (!TryParseHex(item.WriteHex, out var bytes, out var error))
        {
            AddLog("ERROR", $"特征写入十六进制无效：{error}");
            return;
        }

        try
        {
            await session.WriteCharacteristicAsync(item, bytes);
        }
        catch (Exception exception)
        {
            AddLog("ERROR", exception.Message);
        }
    }

    private async Task ToggleSubscribeAsync(object? parameter)
    {
        if (parameter is not GattCharacteristicItem item || _session is not BleSession session)
        {
            return;
        }

        var subscribe = !item.IsSubscribed;
        if (subscribe && !RawWriteUnlocked)
        {
            AddLog("WARN", "原始写入未解锁：启用通知需要向设备写入 CCCD，已拒绝。");
            return;
        }

        try
        {
            await session.ToggleNotificationsAsync(item, subscribe);
        }
        catch (Exception exception)
        {
            AddLog("ERROR", exception.Message);
        }
    }

    private async Task SendRawAsync(object? _)
    {
        if (_session is not BleSession session)
        {
            AddLog("WARN", "原始帧通道仅适用于已连接的 BLE 会话。");
            return;
        }

        if (!RawWriteUnlocked)
        {
            AddLog("WARN", "原始写入未解锁：原始帧发送已拒绝。");
            return;
        }

        if (!TryParseHex(RawHexInput, out var bytes, out var error))
        {
            AddLog("ERROR", $"原始帧十六进制无效：{error}");
            return;
        }

        try
        {
            await session.SendRawAsync(bytes);
        }
        catch (Exception exception)
        {
            AddLog("ERROR", exception.Message);
        }
    }

    private async Task SetOutputAsync(object? parameter)
    {
        try
        {
            if (parameter is not bool enabled)
            {
                AddLog("WARN", "输出命令参数必须为 bool。");
                return;
            }

            if (!CanSwitchOutput || IsReplaying) return;
            if (_session is IDp200Session ble)
            {
                await SendEditAsync(ble, enabled);
                return;
            }
            await ExecuteControlAsync(enabled ? "开启输出" : "关闭输出",
                (session, token) => session.SetOutputAsync(enabled, token), allowFault: !enabled);
        }
        finally
        {
            // The XAML toggle is OneWay and must snap back even when control is refused.
            await UiDispatcher.InvokeAsync(() => OnPropertyChanged(nameof(OutputOn)));
        }
    }

    private async Task ApplySetpointsAsync(object? _)
    {
        if (!double.IsFinite(VoltageSetpoint) || VoltageSetpoint is < 0 or > 30
            || !double.IsFinite(CurrentSetpoint) || CurrentSetpoint is < 0 or > 10)
        {
            AddLog("ERROR", "设定值范围无效：电压 0..30 V、电流 0..10 A。");
            return;
        }

        var voltage = VoltageSetpoint;
        var current = CurrentSetpoint;
        await ExecuteControlAsync("应用设定值", async (session, token) =>
        {
            await session.SetVoltageAsync(voltage, token);
            token.ThrowIfCancellationRequested();
            await session.SetCurrentAsync(current, token);
        });
        await SaveCurrentSettingsSafelyAsync();
    }

    private async Task ApplyLimitsAsync(object? _)
    {
        var limits = new ProtectionLimits(Limits.Ovp, Limits.Ocp, Limits.Opp);
        if (!double.IsFinite(limits.Ovp) || limits.Ovp <= 0
            || !double.IsFinite(limits.Ocp) || limits.Ocp <= 0
            || !double.IsFinite(limits.Opp) || limits.Opp <= 0)
        {
            AddLog("ERROR", "保护限值必须为有限正数。");
            return;
        }

        await ExecuteControlAsync("应用保护限值", (session, token) => session.SetLimitsAsync(limits, token));
    }

    private async Task ClearFaultAsync(object? _)
    {
        await ExecuteControlAsync("清除故障", (session, token) =>
        {
            token.ThrowIfCancellationRequested();
            if (session is SimulatedSession simulated)
            {
                simulated.ClearFault();
                return Task.CompletedTask;
            }

            return Task.FromException(new NotSupportedException("当前会话未提供已确认的故障清除协议。"));
        }, allowFault: true);
    }

    private async Task EmergencyOffAsync(object? _)
    {
        AddLog("WARN", "紧急关断请求：已取消自动化并优先请求关闭输出。");
        var session = Volatile.Read(ref _session);
        if (session is null || IsReplaying || !ReferenceEquals(TelemetrySource, session) || !CanStopOutput)
        {
            AddLog("WARN", "紧急关断未发送：当前会话不可控或未连接。");
            return;
        }

        try
        {
            await _automation.EmergencyOffAsync(session);
            OutputMessage = "已确认关闭输出";
        }
        catch (Exception exception)
        {
            OutputMessage = $"关断未确认，请检查面板：{exception.Message}";
            AddLog("ERROR", OutputMessage);
        }
    }

    private async Task ExecuteControlAsync(
        string operation,
        Func<IDeviceSession, CancellationToken, Task> action,
        bool allowFault = false)
    {
        var session = Volatile.Read(ref _session);
        if (session is null || !session.IsConnected || !session.CanControl)
        {
            AddLog("WARN", $"已拒绝{operation}：当前会话 CanControl=false。");
            return;
        }

        if (!allowFault && session.FaultText is not null)
        {
            AddLog("WARN", $"已拒绝{operation}：设备处于故障状态，请先关闭输出或清除故障。");
            return;
        }

        if (_automation.IsRunning)
        {
            AddLog("WARN", $"已拒绝{operation}：自动化运行期间不接受普通手动控制；紧急关断除外。");
            return;
        }

        try
        {
            await _automation.ExecuteManualAsync(session, token => action(session, token), allowFault);
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"{operation}失败：{exception.Message}");
        }
    }

    private async Task ApplyPresetAsync(object? parameter)
    {
        void Report(string level, string message)
        {
            OutputMessage = message;
            AddLog(level, message);
            OnAutomationEvent(new AutomationEvent(DateTimeOffset.UtcNow, level, message));
        }
        if (parameter is not PresetGroup preset || !preset.Enabled)
        {
            Report("WARN", "请先勾选启用该本地预设。");
            return;
        }
        if (IsReplaying || !CanSetOutput || _automation.IsRunning || !ReferenceEquals(TelemetrySource, _session))
        {
            Report("WARN", "当前不可应用预设，请检查连接、保护和自动化状态。");
            return;
        }
        double v = preset.Voltage, a = preset.Current;
        if (!double.IsFinite(v) || v is < 0 or > 30 || Math.Round(v, 3) != v ||
            !double.IsFinite(a) || a is < 0 or > 10 || Math.Round(a, 3) != a)
        {
            Report("ERROR", "预设需为 0–30 V、0–10 A，最多三位小数。");
            return;
        }
        if (_session is IDp200Session ble)
        {
            _draftBase = ble.LiveReading;
            if (!await SendEditAsync(ble, null, (int)Math.Round(v * 1000), (int)Math.Round(a * 1000)))
            {
                Report("ERROR", $"预设未确认：{OutputMessage}");
                return;
            }
            ResetDraft();
        }
        else if (_session is SimulatedSession sim)
        {
            await _automation.ExecuteManualAsync(sim, async ct =>
            {
                await sim.SetVoltageAsync(v, ct);
                ct.ThrowIfCancellationRequested();
                await sim.SetCurrentAsync(a, ct);
            });
            UpdateSessionState(sim);
            ResetDraft();
            await SaveCurrentSettingsSafelyAsync();
        }
        else return;
        Report("INFO", $"预设已确认：{v:F3} V / {a:F3} A，输出开关保持不变。");
    }

    private Task SavePresetsAsync(object? _) => SaveCurrentSettingsSafelyAsync();

    private async Task StartRecordingAsync(object? parameter)
    {
        if (IsReplaying || IsScanning)
        {
            AddLog("WARN", "回放或 BLE 扫描进行中，无法开始录制。先停止当前状态。");
            return;
        }
        if (TelemetrySource is null)
        {
            AddLog("WARN", "当前没有实时遥测或回放源，无法开始录制。");
            return;
        }

        var recorder = new CsvTelemetryRecorder();
        recorder.Error += message => AddLog("ERROR", $"遥测录制失败：{message}");
        try
        {
            var result = await StartRecordingCoreAsync(recorder, parameter as string, _lifetime.Token);
            AddLog("INFO", $"开始录制遥测：{result}");
        }
        catch (Exception exception)
        {
            try
            {
                await recorder.DisposeAsync();
            }
            catch (Exception disposeException)
            {
                AddLog("WARN", $"释放未启动的录制器失败：{disposeException.Message}");
            }

            AddLog("ERROR", $"开始录制失败：{exception.Message}");
        }
    }

    private async Task MonitorRecorderAsync(CsvTelemetryRecorder recorder)
    {
        try
        {
            await recorder.Completion.ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"遥测 CSV 写入线程已停止：{exception.Message}");
            await UiDispatcher.InvokeAsync(async () =>
            {
                if (!ReferenceEquals(Volatile.Read(ref _recorder), recorder))
                {
                    return;
                }

                Volatile.Write(ref _recorder, null);
                RecordingPath = null;
                IsRecording = false;
                try
                {
                    await recorder.DisposeAsync();
                }
                catch (Exception disposeException)
                {
                    AddLog("WARN", $"释放失败的录制器时出现错误：{disposeException.Message}");
                }
            }).ConfigureAwait(false);
        }
    }

    private async Task StopRecordingAsync(object? _)
    {
        await _recordingGate.WaitAsync();
        try
        {
            var recorder = Volatile.Read(ref _recorder);
            if (recorder is null)
            {
                await UiDispatcher.InvokeAsync(() => IsRecording = false);
                return;
            }

            try
            {
                await recorder.StopAsync();
                if (recorder.DroppedSamples > 0)
                {
                    AddLog("WARN", $"录制队列满时丢弃了 {recorder.DroppedSamples} 个较旧样本。");
                }

                AddLog("INFO", "遥测录制已完成并刷新到磁盘。");
            }
            catch (Exception exception)
            {
                AddLog("ERROR", $"停止录制时写盘失败：{exception.Message}");
            }
            finally
            {
                await UiDispatcher.InvokeAsync(() =>
                {
                    Volatile.Write(ref _recorder, null);
                    RecordingPath = null;
                    IsRecording = false;
                });
                try
                {
                    await recorder.DisposeAsync();
                }
                catch (Exception exception)
                {
                    AddLog("WARN", $"释放 CSV 录制器失败：{exception.Message}");
                }
            }
        }
        finally
        {
            _recordingGate.Release();
        }
    }

    private async Task LoadCsvAsync(object? parameter)
    {
        if (IsRecording)
        {
            AddLog("WARN", "当前正在录制，无法切换到 CSV 回放。请先停止录制。");
            return;
        }

        _autoConnectPending = false;
        var path = parameter as string;
        if (string.IsNullOrWhiteSpace(path))
        {
            var dialog = new OpenFileDialog
            {
                Title = "选择遥测 CSV",
                Filter = "CSV 文件 (*.csv)|*.csv|所有文件 (*.*)|*.*",
                CheckFileExists = true,
                Multiselect = false
            };
            if (dialog.ShowDialog(Application.Current?.MainWindow) != true)
            {
                return;
            }

            path = dialog.FileName;
        }

        CsvTelemetryPlayer? player = null;
        var installed = false;
        try
        {
            player = await CsvTelemetryPlayer.LoadAsync(path, _lifetime.Token);
            _lifetime.Token.ThrowIfCancellationRequested();
            if (Volatile.Read(ref _disposed) != 0)
                return;

            await _sessionGate.WaitAsync(_lifetime.Token);
            try
            {
                _lifetime.Token.ThrowIfCancellationRequested();
                if (_sending || _automation.IsRunning)
                {
                    AddLog("WARN", "请等待输出操作或自动化结束再回放。");
                    return;
                }
                if (IsRecording)
                {
                    AddLog("WARN", "加载期间开始了遥测录制；未切换到 CSV 回放。");
                    return;
                }

                TriggerEngine.Disarm("切换到 CSV 回放");
                await StopPlayerCoreAsync(clearSource: true);
                if (IsRecording)
                {
                    AddLog("WARN", "当前正在录制，未切换到 CSV 回放。");
                    return;
                }

                player.Error += message => AddLog("ERROR", $"回放失败：{message}");
                if (player.SkippedRows > 0)
                    AddLog("WARN", $"CSV 有 {player.SkippedRows} 行格式无效，已跳过。");
                _player = player;
                SetTelemetrySource(player, clearRing: true);
                IsReplaying = true;
                SyncOutputPanel(true);
                ReplayFileName = player.FileName;
                player.Start();
                AddLog("INFO", $"开始回放 {player.FileName}（{player.SampleCount} 个样本，原始时间间隔，1×）。");
                _ = MonitorReplayAsync(player);
                installed = true;
            }
            finally
            {
                _sessionGate.Release();
            }
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"加载 CSV 回放失败：{exception.Message}");
        }
        finally
        {
            if (player is not null && !installed)
            {
                try
                {
                    await player.DisposeAsync();
                }
                catch (Exception exception)
                {
                    AddLog("WARN", $"释放未安装的 CSV 回放器失败：{exception.Message}");
                }
            }
        }
    }

    private async Task StopReplayAsync(object? _)
    {
        await _sessionGate.WaitAsync(_lifetime.Token);
        try
        {
            await StopPlayerCoreAsync(clearSource: true);
            AddLog("INFO", "CSV 回放已停止。");
        }
        finally
        {
            _sessionGate.Release();
        }
    }

    private async Task MonitorReplayAsync(CsvTelemetryPlayer player)
    {
        try
        {
            await player.Completion;
        }
        catch (OperationCanceledException)
        {
            return;
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"CSV 回放异常：{exception.Message}");
        }

        try
        {
            await _sessionGate.WaitAsync(_lifetime.Token);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        try
        {
            await UiDispatcher.InvokeAsync(async () =>
            {
                if (!ReferenceEquals(_player, player))
                {
                    return;
                }

                _player = null;
                IsReplaying = false;
                ReplayFileName = null;
                await player.DisposeAsync();
                SetTelemetrySource(_session is { IsConnected: true, HasTelemetry: true } ? _session : null, clearRing: true);
                RefreshSessionTelemetryState();
                AddLog("INFO", "CSV 回放已结束。");
            });
        }
        finally
        {
            _sessionGate.Release();
        }
    }

    private async Task StopPlayerCoreAsync(bool clearSource)
    {
        var player = _player;
        _player = null;
        if (player is not null)
        {
            await player.StopAsync();
            await player.DisposeAsync();
        }

        await UiDispatcher.InvokeAsync(() =>
        {
            IsReplaying = false;
            ReplayFileName = null;
            if (clearSource && ReferenceEquals(TelemetrySource, player))
            {
                SetTelemetrySource(_session is { IsConnected: true, HasTelemetry: true } ? _session : null, clearRing: true);
                RefreshSessionTelemetryState();
            }
        });
    }

    private async Task SaveCurrentSettingsSafelyAsync(bool explicitSave = true)
    {
        if (explicitSave) Volatile.Write(ref _settingsSaveRequested, 1);
        if (Volatile.Read(ref _settingsApplied) == 0 && Volatile.Read(ref _settingsSaveRequested) == 0) return;
        try
        {
            AppSettings? snapshot = null;
            await UiDispatcher.InvokeAsync(() =>
            {
                snapshot = new AppSettings(
                    VoltageSetpoint,
                    CurrentSetpoint,
                    Presets.Select(preset => new PresetSettings(preset.Name, preset.Voltage, preset.Current, preset.Enabled)).ToList())
                    { WaveIndex = WaveIndex, MeterIndex = MeterIndex, CaptureRules = CurrentCaptureRules };
            });
            if (snapshot is not null)
            {
                await _settingsStore.SaveAsync(snapshot);
            }
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"保存用户设置失败：{exception.Message}");
        }
    }

    private void AttachSession(IDeviceSession session)
    {
        Volatile.Write(ref _session, session);
        UpdateRefresh();
        _sessionLogHandler = (level, message) => AddLog(level, message);
        _sessionStateHandler = () => OnSessionStateChanged(session);
        _sessionRawFrameHandler = frame => AddFrame(frame);
        session.LogMessage += _sessionLogHandler;
        session.StateChanged += _sessionStateHandler;
        session.RawFrame += _sessionRawFrameHandler;
        if (session is IDp200Session ble)
        {
            _sessionStatusSampleHandler = (sample, protectionCode) =>
            {
                if (ReferenceEquals(_session, ble))
                    ObserveTriggerStatus(sample, protectionCode, ble.IsConnected && ble.HasTelemetry);
            };
            ble.StatusSampleReceived += _sessionStatusSampleHandler;
        }
        SetTelemetrySource(session.HasTelemetry ? session : null, clearRing: true);
        UpdateSessionState(session);
    }

    private async Task RemoveCurrentSessionAsync()
    {
        var session = Volatile.Read(ref _session);
        if (session is null)
        {
            await UiDispatcher.InvokeAsync(() =>
            {
                Services.Clear();
                Characteristics.Clear();
                SelectedService = null;
            });
            return;
        }

        await UiDispatcher.InvokeAsync(() => DetachSession(session, clearRing: true));
        try
        {
            await session.DisconnectAsync();
        }
        catch (Exception exception)
        {
            AddLog("WARN", $"断开设备会话时出现错误：{exception.Message}");
        }

        try
        {
            await session.DisposeAsync();
        }
        catch (Exception exception)
        {
            AddLog("WARN", $"释放设备会话时出现错误：{exception.Message}");
        }
    }

    private void DetachSession(IDeviceSession session, bool clearRing)
    {
        if (!ReferenceEquals(_session, session))
        {
            return;
        }

        if (_sessionLogHandler is not null) session.LogMessage -= _sessionLogHandler;
        if (_sessionStateHandler is not null) session.StateChanged -= _sessionStateHandler;
        if (_sessionRawFrameHandler is not null) session.RawFrame -= _sessionRawFrameHandler;
        if (session is IDp200Session ble && _sessionStatusSampleHandler is not null)
            ble.StatusSampleReceived -= _sessionStatusSampleHandler;
        _sessionLogHandler = null;
        _sessionStateHandler = null;
        _sessionStatusSampleHandler = null;
        _sessionRawFrameHandler = null;
        Volatile.Write(ref _session, null);
        if (ReferenceEquals(TelemetrySource, session))
        {
            DetachTelemetrySource(clearRing);
        }

        Services.Clear();
        Characteristics.Clear();
        SelectedService = null;
        ResetDisconnectedState();
    }

    private void DetachTelemetrySource(bool clearRing) => SetTelemetrySource(null, clearRing);

    private void SetTelemetrySource(ITelemetrySource? source, bool clearRing)
    {
        ITelemetrySource? oldSource;
        Action<TelemetrySample>? oldHandler;
        Action<TelemetrySample>? nextHandler = null;
        lock (_sampleRateGate)
        {
            oldSource = _telemetrySource;
            if (ReferenceEquals(oldSource, source) && !clearRing)
            {
                HasTelemetry = source is not null;
                return;
            }

            SyncTriggerAcquisition(source, force: clearRing);
            oldHandler = _telemetryHandler;
            Volatile.Write(ref _telemetrySource, source);
            if (source is not null)
            {
                nextHandler = sample => OnTelemetryReceived(source, sample);
            }

            _telemetryHandler = nextHandler;
            if (clearRing)
            {
                Ring.Clear();
                _sampleArrivals.Clear();
            }
        }

        if (oldSource is not null && oldHandler is not null)
        {
            oldSource.TelemetryReceived -= oldHandler;
        }

        if (source is not null && nextHandler is not null)
        {
            source.TelemetryReceived += nextHandler;
        }

        OnPropertyChanged(nameof(TelemetrySource));
        HasTelemetry = source is not null;
        if (clearRing)
        {
            ResetTelemetryValues();
        }

        EnsureUiTimer();
        NotifyTriggerCapture();
    }

    private void OnTelemetryReceived(ITelemetrySource source, TelemetrySample sample)
    {
        lock (_sampleRateGate)
        {
            if (!ReferenceEquals(_telemetrySource, source) || Volatile.Read(ref _disposed) != 0)
            {
                return;
            }

            Ring.Add(sample);
            Volatile.Read(ref _recorder)?.TryRecord(sample);
            ObserveTriggerSample(sample, source is IDp200Session ble ? ble.LiveReading?.ProtectionCode ?? 0 : 0,
                observeStatus: source is not IDp200Session);
            // BLE delivers 20 time-spaced points in one notification, not 20
            // independent arrivals within a few microseconds.
            var arrival = source is IDp200Session ? sample.Timestamp : DateTimeOffset.UtcNow;
            _sampleArrivals.Enqueue(arrival);
            while (_sampleArrivals.Count > 1 && arrival - _sampleArrivals.Peek() > TimeSpan.FromSeconds(5))
            {
                _sampleArrivals.Dequeue();
            }
        }
    }

    private void OnSessionStateChanged(IDeviceSession session)
    {
        UiDispatcher.Post(() =>
        {
            if (!ReferenceEquals(_session, session))
            {
                return;
            }

            var wasConnected = IsConnected;
            UpdateSessionState(session);
            if (wasConnected && !session.IsConnected)
            {
                _ = HandleLostSessionAsync(session);
            }
        });
    }

    private async Task HandleLostSessionAsync(IDeviceSession session)
    {
        try
        {
            await _sessionGate.WaitAsync();
            try
            {
                if (!ReferenceEquals(_session, session))
                {
                    return;
                }

                await UiDispatcher.InvokeAsync(() =>
                {
                    DetachSession(session, clearRing: true);
                    StatusText = "设备连接已断开";
                    ConnectionStateText = "未连接";
                    AddLog("ERROR", "检测到设备断开，已回落到未连接状态。");
                });

                if (Volatile.Read(ref _recorder) is not null)
                {
                    await StopRecordingAsync(null);
                    AddLog("WARN", "设备连接已断开，活动录制已自动停止并刷新到磁盘。");
                }

                await _automation.StopAsync();
                await session.DisposeAsync();
            }
            finally
            {
                _sessionGate.Release();
            }
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"清理已断开的设备失败：{exception.Message}");
        }
    }

    private void UpdateSessionState(IDeviceSession session)
    {
        if (!ReferenceEquals(_session, session))
        {
            return;
        }

        IsConnected = session.IsConnected;
        OnPropertyChanged(nameof(Monitoring));
        OnPropertyChanged(nameof(ManualBleAvailable));
        IsSimulated = session.IsSimulated;
        CanControl = session.IsConnected && session.CanControl;
        DeviceInfo = session.IsConnected ? session.Info : PowerSupplyStudio.Core.DeviceInfo.Unknown("未连接");
        StatusText = session.StatusText;
        ConnectionStateText = !session.IsConnected ? "未连接"
            : session.IsSimulated ? "仿真已连接"
            : session is IDp200Session { IsMeasuring: true } || session.Info.Model == "DP200" ? session.StatusText
            : "蓝牙已连接";
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
        if (session.IsSimulated)
        {
            VoltageSetpoint = session.VoltageSetpoint;
            CurrentSetpoint = session.CurrentSetpoint;
            Limits = new ProtectionLimits(session.Limits.Ovp, session.Limits.Ocp, session.Limits.Opp);
        }

        if (session.IsConnected && session.HasTelemetry && !IsReplaying
            && (!ReferenceEquals(TelemetrySource, session)
                || session is IDp200Session measuring && !ReferenceEquals(_triggerAcquisitionIdentity, measuring.MeasurementIdentity)))
        {
            SetTelemetrySource(session, clearRing: true);
        }
        else if ((!session.IsConnected || !session.HasTelemetry) && ReferenceEquals(TelemetrySource, session))
        {
            DetachTelemetrySource(clearRing: true);
        }

        SyncOutputPanel();
        FaultText = session.FaultText;
        if (!session.HasTelemetry && !session.IsSimulated)
        {
            ModeText = session.IsConnected ? "暂无测量" : "未连接";
            OutputOn = false;
        }
        else
        {
            OutputOn = session.OutputEnabled;
            ModeText = ModeToText(session.Mode);
        }
    }

    private void RefreshSessionTelemetryState()
    {
        if (_session is { } session)
        {
            UpdateSessionState(session);
        }
        else if (TelemetrySource is null)
        {
            ResetTelemetryValues();
        }
    }

    private void OnDeviceObserved(BleAdvertisement advertisement) =>
        Interlocked.Exchange(ref _deviceCollectionDirty, 1);

    private void OnDiscoveryStatusChanged(IBleDiscoveryService source,
        Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus status)
    {
        UiDispatcher.Post(() =>
        {
            if (!ReferenceEquals(source, _discovery) || !IsScanning || Volatile.Read(ref _disposed) != 0) return;
            IsScanning = status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping;
            if (IsScanning) return;
            var automaticStop = _scanAutoStopPending && status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopped;
            CancelScanAutoStop();
            _autoConnectPending = false;
            if (_session is null)
            {
                StatusText = status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Aborted
                    ? "BLE 扫描已中止"
                    : automaticStop ? "BLE 扫描已自动停止" : "未连接";
            }
        });
    }

    private void OnAutomationEvent(AutomationEvent automationEvent)
    {
        if (Application.Current?.Dispatcher is { } dispatcher && !dispatcher.CheckAccess())
        {
            EnqueueBounded(_pendingAutomationEvents, automationEvent, ref _pendingAutomationEventCount, MaximumAutomationEvents);
            return;
        }

        AddBounded(AutomationEvents, automationEvent, MaximumAutomationEvents);
    }

    private void AddFrame(RawFrameRecord frame)
    {
        if (Application.Current?.Dispatcher is { } dispatcher && !dispatcher.CheckAccess())
        {
            EnqueueBounded(_pendingFrames, frame, ref _pendingFrameCount, MaximumFrames);
            return;
        }

        AddBounded(Frames, frame, MaximumFrames);
    }

    private void AddLog(string level, string message)
    {
        var entry = new LogEntry(DateTimeOffset.UtcNow, level, message);
        if (Application.Current?.Dispatcher is { } dispatcher && !dispatcher.CheckAccess())
        {
            EnqueueBounded(_pendingLogs, entry, ref _pendingLogCount, MaximumLogs);
            return;
        }

        AddBounded(Logs, entry, MaximumLogs);
    }

    private void EnqueueBounded<T>(ConcurrentQueue<T> queue, T item, ref int count, int limit)
    {
        lock (_pendingQueueGate)
        {
            queue.Enqueue(item);
            count++;
            while (count > limit && queue.TryDequeue(out _))
            {
                count--;
            }
        }
    }

    private void DrainPending<T>(ConcurrentQueue<T> queue, ObservableCollection<T> collection, ref int count, int limit)
    {
        lock (_pendingQueueGate)
        {
            var remaining = limit;
            while (remaining-- > 0 && queue.TryDequeue(out var item))
            {
                count--;
                AddBounded(collection, item, limit);
            }
        }
    }

    private void EnsureUiTimer()
    {
        if (Volatile.Read(ref _disposed) != 0) return;
        var dispatcher = Application.Current?.Dispatcher;
        if (dispatcher is null || dispatcher.HasShutdownStarted || dispatcher.HasShutdownFinished)
        {
            return;
        }

        if (!dispatcher.CheckAccess())
        {
            _ = dispatcher.BeginInvoke(EnsureUiTimer, DispatcherPriority.DataBind);
            return;
        }

        if (_uiTimer is not null)
        {
            return;
        }

        _uiTimer = new DispatcherTimer(DispatcherPriority.Background, dispatcher)
        {
            Interval = TimeSpan.FromMilliseconds(50)
        };
        _uiTimer.Tick += OnUiTimerTick;
        _uiTimer.Start();
    }

    private void OnUiTimerTick(object? sender, EventArgs e)
    {
        if (Volatile.Read(ref _disposed) != 0)
        {
            return;
        }

        DrainPending(_pendingFrames, Frames, ref _pendingFrameCount, MaximumFrames);
        DrainPending(_pendingLogs, Logs, ref _pendingLogCount, MaximumLogs);
        DrainPending(_pendingAutomationEvents, AutomationEvents, ref _pendingAutomationEventCount, MaximumAutomationEvents);
        var now = DateTimeOffset.UtcNow;
        if (now - _lastDeviceCollectionRefresh >= TimeSpan.FromMilliseconds(250)
            && (Interlocked.Exchange(ref _deviceCollectionDirty, 0) != 0
                || (_autoConnectPending && _autoConnectAfter is not null)))
        {
            _lastDeviceCollectionRefresh = now;
            RefreshDevicesOnUiThread();
            if (_autoConnectPending && CheckAutoConnect(Environment.TickCount64) is { } target)
            {
                SelectedDevice = target;
                AddLog("INFO", "本轮扫描发现唯一 DP200，自动连接并验证型号。");
                ConnectCommand.Execute("MonitorDp200");
            }
        }

        SyncOutputPanel();
        TryInitialHardwareRead();
        if (TriggerEngine.IsArmed && HasTelemetry && !IsReplaying)
            TriggerEngine.ObserveSilence(Ring, now);
        var latest = TelemetrySource is IDp200Session ble ? ble.LiveReading?.Meter ?? Ring.Latest : Ring.Latest;
        if (HasTelemetry && latest is { } sample)
        {
            Voltage = sample.Voltage;
            Current = sample.Current;
            Power = sample.Power;
            Temperature = sample.Temperature;
            EnergyWh = sample.EnergyWh;
            CapacityAh = sample.CapacityAh;
            OutputOn = sample.OutputOn;
            ModeText = ModeToText(sample.Mode);
            if (_session is not null)
            {
                FaultText = _session.FaultText;
            }
        }
        else if (!HasTelemetry)
        {
            ResetTelemetryValues();
        }

        SampleRateHz = CalculateSampleRate(now);
    }

    internal void RefreshHidDevices()
    {
        try
        {
            var paths = _hidDiscovery();
            _hidPaths = paths.Where(path => !string.IsNullOrWhiteSpace(path)).ToArray();
        }
        catch (Exception exception)
        {
            _hidPaths = Array.Empty<string>();
            AddLog("WARN", $"USB HID 枚举失败：{exception.Message}");
        }
        _hidDiscoveredAt = DateTimeOffset.UtcNow;
        Interlocked.Exchange(ref _deviceCollectionDirty, 1);
    }

    private void RefreshDevicesOnUiThread()
    {
        var selectedAddress = SelectedDevice?.Address;
        var snapshots = _discovery.Snapshot()
            .Select(item => new BleDeviceItem(item.Address, item.Name, item.Rssi, item.LastSeenUtc))
            .Concat(_hidPaths.Select((_, index) => new BleDeviceItem(Dp200NativeDiscovery.HidAddress(index),
                "DP200 · USB HID", 0, _hidDiscoveredAt)))
            .OrderByDescending(item => BleSession.IsDp200Name(item.Name))
            .ThenBy(item => Dp200NativeDiscovery.IsHidAddress(item.Address) ? 0 : 1)
            .ToArray();
        var desired = snapshots.ToDictionary(item => item.Address);
        for (var index = Devices.Count - 1; index >= 0; index--)
        {
            if (!desired.ContainsKey(Devices[index].Address))
            {
                Devices.RemoveAt(index);
            }
        }

        for (var desiredIndex = 0; desiredIndex < snapshots.Length; desiredIndex++)
        {
            var snapshot = snapshots[desiredIndex];
            var currentIndex = IndexOfDevice(snapshot.Address);
            if (currentIndex < 0)
            {
                Devices.Insert(Math.Min(desiredIndex, Devices.Count), snapshot);
            }
            else
            {
                if (!Equals(Devices[currentIndex], snapshot))
                {
                    Devices[currentIndex] = snapshot;
                }

                if (currentIndex != desiredIndex)
                {
                    Devices.Move(currentIndex, Math.Min(desiredIndex, Devices.Count - 1));
                }
            }
        }

        // Replacing a ListBox item clears its two-way selection synchronously.
        // Restore it by address, even if RSSI or ordering changed during the scan.
        if (selectedAddress is { } address)
            SelectedDevice = Devices.FirstOrDefault(item => item.Address == address);
    }

    private bool CanAutoConnect => _session is null && !IsConnected && !IsBusy && !IsReplaying && !IsRecording
        && SelectedDevice is null && Volatile.Read(ref _disposed) == 0;

    // Called on the UI thread after refreshing the address-deduplicated scan list.
    // Give nearby names a chance to arrive before choosing; consume the request once.
    private BleDeviceItem? CheckAutoConnect(long nowMs)
    {
        if (!_autoConnectPending || !IsScanning || !CanAutoConnect)
        {
            _autoConnectPending = false;
            return null;
        }

        BleDeviceItem? candidate = null;
        foreach (var device in Devices)
        {
            if (!string.Equals(device.Name, "DP200", StringComparison.OrdinalIgnoreCase)) continue;
            if (candidate is not null)
            {
                _autoConnectPending = false;
                StatusText = "发现多台 DP200 · 请按蓝牙地址手动选择并连接";
                AddLog("INFO", StatusText);
                return null;
            }
            candidate = device;
        }

        if (candidate is null)
        {
            _autoConnectAfter = null;
            return null;
        }
        if (_autoConnectAfter is null)
        {
            _autoConnectAfter = nowMs + 1500;
            StatusText = "已发现 DP200 · 正在检查同名设备";
        }
        if (nowMs < _autoConnectAfter) return null;
        _autoConnectPending = false;
        return candidate;
    }

    private int IndexOfDevice(ulong address)
    {
        for (var index = 0; index < Devices.Count; index++)
        {
            if (Devices[index].Address == address)
            {
                return index;
            }
        }

        return -1;
    }

    private double CalculateSampleRate(DateTimeOffset now)
    {
        lock (_sampleRateGate)
        {
            while (_sampleArrivals.Count > 1 && now - _sampleArrivals.Peek() > TimeSpan.FromSeconds(5))
            {
                _sampleArrivals.Dequeue();
            }

            if (_sampleArrivals.Count < 2)
            {
                return 0;
            }

            var elapsed = (_sampleArrivals.Last() - _sampleArrivals.Peek()).TotalSeconds;
            return elapsed > 0 ? (_sampleArrivals.Count - 1) / elapsed : 0;
        }
    }

    private void ResetTelemetryValues()
    {
        Voltage = double.NaN;
        Current = double.NaN;
        Power = double.NaN;
        Temperature = double.NaN;
        EnergyWh = double.NaN;
        CapacityAh = double.NaN;
        OutputOn = false;
        SampleRateHz = 0;
        if (_session is null)
        {
            ModeText = "未连接";
            FaultText = null;
        }
    }

    private void ResetDisconnectedState()
    {
        RawWriteUnlocked = false;
        IsConnected = false;
        IsSimulated = false;
        CanControl = false;
        SyncOutputPanel(true);
        if (TelemetrySource is null)
        {
            HasTelemetry = false;
        }

        DeviceInfo = PowerSupplyStudio.Core.DeviceInfo.Unknown("未连接");
        ConnectionStateText = "未连接";
        ModeText = "未连接";
        FaultText = null;
        OutputOn = false;
        Limits = new ProtectionLimits(DefaultLimits.Ovp, DefaultLimits.Ocp, DefaultLimits.Opp);
        ResetTelemetryValues();
    }

    private async Task RunBusyAsync(Func<Task> action)
    {
        if (IsBusy)
        {
            return;
        }

        CancelAutomaticConnection();
        IsBusy = true;
        try
        {
            await action();
        }
        catch (Exception exception)
        {
            AddLog("ERROR", exception.Message);
        }
        finally
        {
            IsBusy = false;
            System.Windows.Input.CommandManager.InvalidateRequerySuggested();
        }
    }

    private AsyncRelayCommand CreateAsyncCommand(Func<object?, Task> execute, Func<bool>? canExecute = null) =>
        new(parameter => UiDispatcher.InvokeAsync(() => _apiUiOperationScheduler.ExecuteAsync(
                () => execute(parameter), _lifetime.Token)),
            _ => Volatile.Read(ref _disposed) == 0 && (canExecute?.Invoke() ?? true));

    private AsyncRelayCommand CreateAsyncCommand(Func<object?, Task> execute, Func<object?, bool> canExecute) =>
        new(parameter => UiDispatcher.InvokeAsync(() => _apiUiOperationScheduler.ExecuteAsync(
                () => execute(parameter), _lifetime.Token)),
            parameter => Volatile.Read(ref _disposed) == 0 && canExecute(parameter));

    private void ObserveCommandFailures()
    {
        foreach (var command in new[]
        {
            ReadHardwareCommand, SaveHardwareCommand,
            StartScanCommand, StopScanCommand, ConnectCommand, DisconnectCommand, StartSimulationCommand, SetOutputCommand,
            ApplySetpointsCommand, ApplyLimitsCommand, ClearFaultCommand, EmergencyOffCommand, StartDp200Command, RefreshServicesCommand,
            ReadCharacteristicCommand, WriteCharacteristicCommand, ToggleSubscribeCommand, SendRawCommand,
            ApplyPresetCommand, SavePresetsCommand, StartRecordingCommand, StopRecordingCommand, LoadCsvCommand, StopReplayCommand
        })
        {
            if (command is AsyncRelayCommand asyncCommand)
            {
                asyncCommand.ExecutionFailed += exception => AddLog("ERROR", $"命令执行失败：{exception.Message}");
            }
        }
    }

    private bool SetUiProperty<T>(ref T field, T value, [System.Runtime.CompilerServices.CallerMemberName] string? propertyName = null)
    {
        var changed = SetProperty(ref field, value, propertyName);
        if (changed && propertyName is nameof(IsBusy) or nameof(OutputOn) or nameof(FaultText)) NotifyHardware();
        if (changed && propertyName is nameof(IsBusy) or nameof(IsConnected))
        {
            OnPropertyChanged(nameof(ManualBleAvailable));
            OnPropertyChanged(nameof(Monitoring));
        }
        if (changed && propertyName is nameof(SelectedDevice) or nameof(IsBusy) or nameof(IsScanning)
            or nameof(RawWriteUnlocked) or nameof(IsConnected) or nameof(HasTelemetry) or nameof(IsRecording) or nameof(IsReplaying))
        {
            System.Windows.Input.CommandManager.InvalidateRequerySuggested();
        }

        return changed;
    }

    private static bool TryParseHex(string? input, out byte[] bytes, out string error)
    {
        bytes = [];
        error = string.Empty;
        if (string.IsNullOrWhiteSpace(input))
        {
            error = "内容不能为空。";
            return false;
        }

        var compact = new string(input.Where(character => !char.IsWhiteSpace(character)
            && character is not ':' and not '-' and not ',' and not '_').ToArray());
        compact = compact.Replace("0x", string.Empty, StringComparison.OrdinalIgnoreCase);
        if (compact.Length == 0 || compact.Length % 2 != 0)
        {
            error = "每个字节必须由两位十六进制字符组成。";
            return false;
        }

        try
        {
            bytes = Convert.FromHexString(compact);
            return true;
        }
        catch (FormatException)
        {
            error = "包含非十六进制字符。";
            return false;
        }
    }

    private static ObservableCollection<PresetGroup> CreateDefaultPresets()
    {
        var presets = new ObservableCollection<PresetGroup>();
        for (var index = 0; index < 10; index++)
        {
            presets.Add(new PresetGroup
            {
                Index = index,
                Name = $"预设 {index + 1}",
                Voltage = 5.0,
                Current = 1.0,
                Enabled = false
            });
        }

        return presets;
    }

    private static string ModeToText(OperatingMode mode) => mode switch
    {
        OperatingMode.Off => "关闭",
        OperatingMode.Cv => "CV",
        OperatingMode.Cc => "CC",
        OperatingMode.Fault => "故障",
        _ => "未知"
    };

    private static void AddBounded<T>(ObservableCollection<T> collection, T item, int limit)
    {
        collection.Add(item);
        while (collection.Count > limit)
        {
            collection.RemoveAt(0);
        }
    }

    private void EnsureNotDisposed() =>
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

    private async Task DisposeSafelyAsync()
    {
        try
        {
            await DisposeAsync();
        }
        catch (Exception exception)
        {
            AddLog("ERROR", $"关闭后端时出现错误：{exception.Message}");
        }
    }

    private async Task DisposeCoreAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        _lifetime.Cancel();
        lock (_sampleRateGate)
        {
            // Disarm can publish a new partial capture; include it before closing the writer.
            TriggerEngine.Disarm("应用正在关闭");
            CompleteCaptureSaveQueue();
        }
        _discovery.DeviceObserved -= OnDeviceObserved;
        try
        {
            _discovery.Stop();
        }
        catch (Exception exception)
        {
            AddLog("WARN", $"停止 BLE 扫描失败：{exception.Message}");
        }

        try
        {
            await UiDispatcher.InvokeAsync(() =>
            {
                IsScanning = false;
                if (_uiTimer is not null)
                {
                    _uiTimer.Stop();
                    _uiTimer.Tick -= OnUiTimerTick;
                    _uiTimer = null;
                }
            });
        }
        catch (Exception exception)
        {
            AddLog("WARN", $"关闭扫描器时出现错误：{exception.Message}");
        }

        await Task.Run(static () => { }).ConfigureAwait(false);
        Task? initializeTask;
        lock (_initializeGate)
        {
            initializeTask = _initializeTask;
        }

        if (initializeTask is not null)
        {
            try
            {
                await initializeTask.ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                AddLog("WARN", $"等待设置初始化结束时出现错误：{exception.Message}");
            }
        }

        await _automation.StopAsync().ConfigureAwait(false);
        await StopRecordingAsync(null).ConfigureAwait(false);
        await StopPlayerCoreAsync(clearSource: true).ConfigureAwait(false);
        await _automation.DisposeAsync().ConfigureAwait(false);
        await _sessionGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await RemoveCurrentSessionAsync().ConfigureAwait(false);
        }
        finally
        {
            _sessionGate.Release();
        }

        if (_captureRulesSaveTask is { } settingsSave) await settingsSave.ConfigureAwait(false);
        if (_captureSaveWorker is { } captureSave) await captureSave.ConfigureAwait(false);
        await SaveCurrentSettingsSafelyAsync(explicitSave: false).ConfigureAwait(false);
        _discovery.Dispose();
        _lifetime.Dispose();
        _recordingGate.Dispose();
        _sessionGate.Dispose();
    }
}
