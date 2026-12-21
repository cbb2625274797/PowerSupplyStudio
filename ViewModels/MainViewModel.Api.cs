using System.IO;
using System.Windows;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel
{
    private readonly OperationScheduler _apiUiOperationScheduler = new();
    private bool _apiInitialized;
    private bool _apiStopping;
    private bool _apiAutomationStartLease;

    public ApiControlViewModel ApiControl { get; } = new();
    internal IDeviceSession? ApiSession => Volatile.Read(ref _session);
    internal AutomationEngine ApiAutomationEngine => _automation;
    internal bool ApiIsInitialized => _apiInitialized;
    internal bool ApiIsStopping => _apiStopping || Volatile.Read(ref _disposed) != 0;

    internal void ApiMarkInitialized(bool initialized) => _apiInitialized = initialized;
    internal void ApiMarkStopping()
    {
        _apiStopping = true;
        CancelAutomaticConnection();
    }
    internal void ApiSetBusy(bool value)
    {
        IsBusy = value;
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
    }
    internal void ApiSetAutomationStartLease(bool value) => _apiAutomationStartLease = value;
    internal Task<T> ApiExecuteExclusiveAsync<T>(Func<Task<T>> operation, CancellationToken token) =>
        _apiUiOperationScheduler.ExecuteAsync(operation, token);
    internal void ApiRefreshSessionState()
    {
        if (_session is { } session) UpdateSessionState(session);
    }

    internal void ApiStartScanOnly()
    {
        EnsureNotDisposed();
        CancelAutomaticConnection();
        ReplaceDiscoveryService();
        _autoConnectPending = false;
        _autoConnectAfter = null;
        SelectedDevice = null;
        Devices.Clear();
        Services.Clear();
        Characteristics.Clear();
        Interlocked.Exchange(ref _deviceCollectionDirty, 1);
        _discovery.Start();
        var status = _discovery.Status;
        IsScanning = status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
            or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created;
        StatusText = IsScanning ? "API 正在扫描 BLE 设备（不会自动连接）" : $"扫描未启动：{status}";
        AddLog(IsScanning ? "INFO" : "ERROR", StatusText);
    }

    internal void ApiStopScanOnly()
    {
        if (!TryStopScan())
            throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan stop failed or is still in progress.");
    }

    internal async Task ApiConnectDeviceAsync(string address, CancellationToken cancellationToken)
    {
        if (Application.Current?.Dispatcher.CheckAccess() != true)
            throw new InvalidOperationException("BLE connection must run on the WPF dispatcher.");
        if (_session is { IsConnected: true })
            throw ApiRequestException.Conflict("session_exists", "Disconnect the current session before connecting another device.");

        var discovered = _discovery.Snapshot().FirstOrDefault(item =>
            StringComparer.Ordinal.Equals(item.Address.ToString("X12"), address));
        if (discovered is null)
            throw ApiRequestException.Conflict("stale_device", "Device is not present in the current BLE discovery snapshot; scan again.");

        var selected = new BleDeviceItem(discovered.Address, discovered.Name, discovered.Rssi, discovered.LastSeenUtc);
        SelectedDevice = selected;
        await ConnectCoreAsync(selected, BleSession.IsDp200Name(selected.Name), cancellationToken, requireScanStopped: true);
    }

    internal async Task ApiDisconnectSessionAsync(IDeviceSession expectedSession, CancellationToken cancellationToken)
    {
        if (Application.Current?.Dispatcher.CheckAccess() != true)
            throw new InvalidOperationException("Session disconnect must run on the WPF dispatcher.");
        await DisconnectCoreAsync(expectedSession, cancellationToken);
    }

    internal async Task ApiEmergencyOffAsync(IDeviceSession expectedSession, CancellationToken cancellationToken)
    {
        if (Application.Current?.Dispatcher.CheckAccess() != true)
            throw new InvalidOperationException("Emergency shutdown must run on the WPF dispatcher.");
        cancellationToken.ThrowIfCancellationRequested();
        if (!ReferenceEquals(_session, expectedSession) || !expectedSession.IsConnected)
            throw ApiRequestException.Conflict("stale_session", "The active session changed before emergency shutdown could begin.");
        if (IsReplaying)
            await ApiStopReplayAsync();
        if (!ReferenceEquals(_session, expectedSession) || !expectedSession.IsConnected)
            throw ApiRequestException.Conflict("stale_session", "The active session changed before emergency shutdown could begin.");
        // Once the dispatcher/state checks pass, AutomationEngine owns cancellation
        // of ordinary work and the serialized output-off transaction. Do not pass a
        // request deadline into that safety-critical operation.
        await _automation.EmergencyOffAsync(expectedSession);
    }

    internal async Task ApiStartSimulationAsync(CancellationToken cancellationToken)
    {
        if (Application.Current?.Dispatcher.CheckAccess() != true)
            throw new InvalidOperationException("Simulation start must run on the WPF dispatcher.");
        if (_session is { IsConnected: true }) throw ApiRequestException.Conflict("session_exists", "Disconnect the current session before starting simulation.");
        await _automation.StopAsync();
        StopScan();
        await _sessionGate.WaitAsync(cancellationToken);
        try
        {
            await StopPlayerCoreAsync(clearSource: true);
            await RemoveCurrentSessionAsync();
            var session = new SimulatedSession();
            AttachSession(session);
            await session.ConnectAsync(cancellationToken);
            await session.SetVoltageAsync(VoltageSetpoint, cancellationToken);
            await session.SetCurrentAsync(CurrentSetpoint, cancellationToken);
            await session.SetLimitsAsync(new ProtectionLimits(Limits.Ovp, Limits.Ocp, Limits.Opp), cancellationToken);
            UpdateSessionState(session);
            AddLog("INFO", "已通过本机 API 启动内置仿真会话；数值明确标记为仿真数据。");
        }
        finally { _sessionGate.Release(); }
    }

    internal async Task ApiStartRecordingAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (TelemetrySource is null || IsReplaying) throw ApiRequestException.Conflict("no_live_telemetry", "No live telemetry source is available.");
        var recorder = new CsvTelemetryRecorder();
        recorder.Error += message => AddLog("ERROR", $"遥测录制失败：{message}");
        try
        {
            var directory = System.IO.Path.Combine(_settingsStore.DirectoryPath, "recordings");
            var path = System.IO.Path.Combine(directory, $"telemetry_{DateTime.UtcNow:yyyyMMdd_HHmmss}_{Guid.NewGuid():N}.csv");
            var result = await recorder.StartAsync(path, cancellationToken);
            if (Volatile.Read(ref _disposed) != 0) { await recorder.DisposeAsync(); throw ApiRequestException.Unavailable("Application is stopping."); }
            Volatile.Write(ref _recorder, recorder);
            RecordingPath = result;
            IsRecording = true;
            AddLog("INFO", "本机 API 已开始录制遥测到应用默认目录。");
            _ = MonitorRecorderAsync(recorder);
        }
        catch
        {
            await recorder.DisposeAsync();
            throw;
        }
    }

    internal async Task ApiStopRecordingAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var recorder = Volatile.Read(ref _recorder);
        if (recorder is null) throw ApiRequestException.Conflict("not_recording", "No active recording exists.");
        await recorder.StopAsync();
        Volatile.Write(ref _recorder, null);
        RecordingPath = null;
        IsRecording = false;
        await recorder.DisposeAsync();
        AddLog("INFO", "本机 API 录制已刷新并停止。");
    }

    internal IReadOnlyList<ApiReplayFileResponse> ApiGetReplayFiles()
    {
        var directory = System.IO.Path.Combine(_settingsStore.DirectoryPath, "recordings");
        if (!System.IO.Directory.Exists(directory)) return [];

        return System.IO.Directory.EnumerateFiles(directory, "*.csv", SearchOption.TopDirectoryOnly)
            .Select(path => (Path: path, Name: System.IO.Path.GetFileName(path)))
            .Where(item => IsSafeReplayFileName(item.Name))
            .Where(item => (System.IO.File.GetAttributes(item.Path) & FileAttributes.ReparsePoint) == 0)
            .Select(item =>
            {
                var info = new System.IO.FileInfo(item.Path);
                return new ApiReplayFileResponse(item.Name, info.Length, info.LastWriteTimeUtc);
            })
            .OrderByDescending(item => item.LastWriteUtc)
            .Take(200)
            .ToArray();
    }

    internal async Task ApiStartReplayAsync(string fileName, CancellationToken cancellationToken)
    {
        if (Application.Current?.Dispatcher.CheckAccess() != true)
            throw new InvalidOperationException("CSV replay must run on the WPF dispatcher.");
        if (_sending || _automation.IsRunning)
            throw ApiRequestException.Conflict("busy", "Wait for the current output operation or automation before replaying.");

        var path = ResolveApiReplayPath(fileName);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _lifetime.Token);
        var player = await CsvTelemetryPlayer.LoadAsync(path, linked.Token);
        bool installed = false;
        try
        {
            linked.Token.ThrowIfCancellationRequested();
            if (_sending || _automation.IsRunning)
                throw ApiRequestException.Conflict("busy", "An output operation or automation started while the CSV was loading.");
            TriggerEngine.Disarm("切换到 CSV 回放");
            await StopPlayerCoreAsync(clearSource: true);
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
            if (!installed) await player.DisposeAsync();
        }
    }

    internal async Task ApiStopReplayAsync()
    {
        if (!IsReplaying) throw ApiRequestException.Conflict("not_replaying", "No CSV replay is active.");
        await StopPlayerCoreAsync(clearSource: true);
        AddLog("INFO", "本机 API 已停止 CSV 回放。");
    }

    private string ResolveApiReplayPath(string fileName)
    {
        if (!IsSafeReplayFileName(fileName))
            throw ApiRequestException.Invalid("fileName must be a CSV file name returned by GET /api/v1/replay/files.");
        var directory = System.IO.Path.GetFullPath(System.IO.Path.Combine(_settingsStore.DirectoryPath, "recordings"));
        var path = System.IO.Path.GetFullPath(System.IO.Path.Combine(directory, fileName));
        if (!path.StartsWith(directory + System.IO.Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || !System.IO.File.Exists(path))
            throw ApiRequestException.Conflict("replay_not_found", "CSV file is not available in the application recordings directory.");
        var attributes = System.IO.File.GetAttributes(path);
        if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            throw ApiRequestException.Conflict("replay_not_found", "CSV file is not a regular application recording.");
        return path;
    }

    private static bool IsSafeReplayFileName(string? fileName) =>
        !string.IsNullOrWhiteSpace(fileName) && fileName.Length <= 128
        && fileName.EndsWith(".csv", StringComparison.OrdinalIgnoreCase)
        && fileName is not ".csv" and not "..csv"
        && fileName.All(character => char.IsAsciiLetterOrDigit(character) || character is '.' or '_' or '-');

    internal async Task ApiSaveSettingsAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var snapshot = new AppSettings(VoltageSetpoint, CurrentSetpoint,
            Presets.Select(preset => new PresetSettings(preset.Name, preset.Voltage, preset.Current, preset.Enabled)).ToList())
        { WaveIndex = WaveIndex, MeterIndex = MeterIndex, CaptureRules = CurrentCaptureRules };
        await _settingsStore.SaveAsync(snapshot, cancellationToken);
    }

    internal async Task<bool> ApiEditDp200Async(bool? enabled, int? millivolts, int? milliamps, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (_session is not BleSession ble || !ble.IsConnected || !ble.IsMeasuring || !ble.CanEditOutput || IsReplaying)
            throw ApiRequestException.Conflict("not_controllable", "Verified DP200 measurement/edit channel is not ready.");
        if (_automation.IsRunning) throw ApiRequestException.Conflict("busy", "Automation is active.");
        if (enabled is null)
        {
            if (millivolts is null || milliamps is null) throw ApiRequestException.Invalid("Both DP200 setpoints are required.");
            DraftVoltage = (millivolts.Value / 1000d).ToString("F3", System.Globalization.CultureInfo.InvariantCulture);
            DraftCurrent = (milliamps.Value / 1000d).ToString("F3", System.Globalization.CultureInfo.InvariantCulture);
        }
        var displayed = ble.LiveReading;
        if (displayed is null) throw ApiRequestException.Conflict("no_telemetry", "No current DP200 reading is available.");
        _displayed = displayed;
        if (enabled is null) { _draftBase = displayed; _editing = true; }
        try
        {
            return await SendEditAsync(ble, enabled, millivolts, milliamps, throwOnError: true, allowBusy: true, cancellationToken);
        }
        catch (Exception ex) when (ex is InvalidOperationException or TimeoutException ||
            ex is OperationCanceledException && !cancellationToken.IsCancellationRequested)
        {
            // Protocol/baseline/ACK/readback refusal is not an internal HTTP fault.
            // Do not expose transport details or retry an unconfirmed device edit.
            throw ApiRequestException.Conflict("operation_unconfirmed", "DP200 edit was rejected or not confirmed; inspect current device state. No retry was sent.");
        }
    }
}
