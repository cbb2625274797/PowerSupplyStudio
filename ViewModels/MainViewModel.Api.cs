using System.IO;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel
{
    private static readonly TimeSpan BleDiscoveryFreshnessWindow = TimeSpan.FromSeconds(15);
    private readonly OperationScheduler _apiUiOperationScheduler = new();
    private bool _apiInitialized;
    private bool _apiStopping;
    private bool _apiAutomationStartLease;

#if LEGACY_PANEL_CHECK
    public ApiControlViewModel ApiControl { get; } = new();
#endif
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
    internal Task ApiExecuteExclusiveAsync(Func<Task> operation, CancellationToken token) =>
        _apiUiOperationScheduler.ExecuteAsync(operation, token);
    internal void ApiRefreshSessionState()
    {
        if (_session is { } session) UpdateSessionState(session);
    }

    internal async Task ApiStartScanOnlyAsync(CancellationToken cancellationToken)
    {
        EnsureNotDisposed();
        if (IsScanning || _discovery.Status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
            or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
            throw ApiRequestException.Conflict("busy", "A BLE scan is already active or stopping.");

        CancelAutomaticConnection();
        CancelScanAutoStop();
        ReplaceDiscoveryService();
        RefreshHidDevices();
        _autoConnectPending = false;
        _autoConnectAfter = null;
        SelectedDevice = null;
        Devices.Clear();
        Services.Clear();
        Characteristics.Clear();
        Interlocked.Exchange(ref _deviceCollectionDirty, 1);
        var source = _discovery;
        source.Start();
        var status = source.Status;
        IsScanning = status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
            or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
            or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping;
        if (IsScanning) ScheduleScanAutoStop();
        StatusText = status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
            ? "API 正在启动 BLE 扫描 · 等待宿主确认（到时自动停止，不会自动连接）"
            : IsScanning ? "API 正在扫描 BLE 设备（到时自动停止，不会自动连接）" : $"扫描未启动：{status}";
        AddLog(IsScanning ? "INFO" : "ERROR", StatusText);

        var startDeadline = DateTimeOffset.UtcNow + _scanStopConfirmationTimeout;
        while (status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
            && DateTimeOffset.UtcNow < startDeadline)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(25), cancellationToken);
            if (!ReferenceEquals(source, _discovery))
                throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan source changed before start was confirmed.");
            status = source.Status;
        }

        if (!ReferenceEquals(source, _discovery))
            throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan source changed before start was confirmed.");
        if (status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started)
        {
            IsScanning = true;
            StatusText = "API 正在扫描 BLE 设备（到时自动停止，不会自动连接）";
            return;
        }

        IsScanning = status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created
            or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping;
        if (!IsScanning) CancelScanAutoStop();
        StatusText = IsScanning ? "API 扫描启动尚未确认；宿主将继续守护并尝试自动停止" : $"扫描未启动：{status}";
        AddLog("WARN", StatusText);
        throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan start was not confirmed; cleanup remains guarded.");
    }
    internal async Task ApiStopScanOnlyAsync(CancellationToken cancellationToken)
    {
        if (!await StopScanAndWaitAsync(cancellationToken))
            throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan stop failed or is still in progress.");
    }

    internal async Task ApiConnectDeviceAsync(string address, CancellationToken cancellationToken)
    {
        if (!Dispatcher.IsAvailable || !Dispatcher.CheckAccess())
            throw new InvalidOperationException("BLE connection must run on the application dispatcher.");
        if (IsRecording)
            throw ApiRequestException.Conflict("recording_active", "Stop the active recording before replacing the telemetry session.");
        if (_session is { IsConnected: true })
            throw ApiRequestException.Conflict("session_exists", "Disconnect the current session before connecting another device.");

        var parsedAddress = Convert.ToUInt64(address, 16);
        if (Dp200NativeDiscovery.IsHidAddress(parsedAddress))
        {
            if (Dp200NativeDiscovery.ResolveHidPath(parsedAddress, _hidPaths) is null)
                RefreshHidDevices();
            if (Dp200NativeDiscovery.ResolveHidPath(parsedAddress, _hidPaths) is null)
                throw ApiRequestException.Conflict("stale_device", "USB HID device is not present in the current snapshot; scan again.");
            if (DateTimeOffset.UtcNow - _hidDiscoveredAt > BleDiscoveryFreshnessWindow)
            {
                RefreshHidDevices();
                if (Dp200NativeDiscovery.ResolveHidPath(parsedAddress, _hidPaths) is null)
                    throw ApiRequestException.Conflict("stale_device", "USB HID device discovery is stale; scan again.");
            }
            var hid = new BleDeviceItem(parsedAddress, "DP200 · USB HID", 0, _hidDiscoveredAt);
            SelectedDevice = hid;
            await ConnectCoreAsync(hid, true, cancellationToken);
            return;
        }

        var discovered = _discovery.Snapshot().FirstOrDefault(item =>
            StringComparer.Ordinal.Equals(item.Address.ToString("X12"), address));
        if (discovered is null)
            throw ApiRequestException.Conflict("stale_device", "Device is not present in the current BLE discovery snapshot; scan again.");
        var age = DateTimeOffset.UtcNow - discovered.LastSeenUtc;
        if (age < TimeSpan.Zero || age > BleDiscoveryFreshnessWindow)
            throw ApiRequestException.Conflict("stale_device", "Device discovery is stale or has an invalid timestamp; scan again.");

        var selected = new BleDeviceItem(discovered.Address, discovered.Name, discovered.Rssi, discovered.LastSeenUtc);
        SelectedDevice = selected;
        await ConnectCoreAsync(selected, BleSession.IsDp200Name(selected.Name), cancellationToken);
    }

    internal async Task ApiDisconnectSessionAsync(IDeviceSession expectedSession, CancellationToken cancellationToken)
    {
        if (!Dispatcher.IsAvailable || !Dispatcher.CheckAccess())
            throw new InvalidOperationException("Session disconnect must run on the application dispatcher.");
        await DisconnectCoreAsync(expectedSession, cancellationToken);
    }

    internal async Task ApiEmergencyOffAsync(IDeviceSession expectedSession, CancellationToken cancellationToken)
    {
        if (!Dispatcher.IsAvailable || !Dispatcher.CheckAccess())
            throw new InvalidOperationException("Emergency shutdown must run on the application dispatcher.");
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
        if (!Dispatcher.IsAvailable || !Dispatcher.CheckAccess())
            throw new InvalidOperationException("Simulation start must run on the application dispatcher.");
        if (_session is { IsConnected: true }) throw ApiRequestException.Conflict("session_exists", "Disconnect the current session before starting simulation.");
        if (IsRecording) throw ApiRequestException.Conflict("recording_active", "Stop the active recording before replacing the telemetry session.");
        await _sessionGate.WaitAsync(cancellationToken);
        try
        {
            if (IsRecording)
                throw ApiRequestException.Conflict("recording_active", "Stop the active recording before replacing the telemetry session.");
            await _automation.StopAsync();
            if (!await StopScanAndWaitAsync(cancellationToken))
                throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan could not be confirmed stopped before starting simulation.");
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

    private async Task<string> StartRecordingCoreAsync(CsvTelemetryRecorder recorder, string? path,
        CancellationToken cancellationToken)
    {
        await _sessionGate.WaitAsync(cancellationToken);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (IsRecording)
                throw ApiRequestException.Conflict("already_recording", "A recording is already active.");
            if (TelemetrySource is not IDeviceSession liveSession
                || !ReferenceEquals(liveSession, _session)
                || !liveSession.IsConnected
                || !liveSession.HasTelemetry
                || IsReplaying)
                throw ApiRequestException.Conflict("no_live_telemetry", "Recording requires a connected live simulation or hardware telemetry source; replay is not recordable.");
            if (IsScanning)
                throw ApiRequestException.Conflict("busy", "Stop BLE scanning before starting a recording.");

            await _recordingGate.WaitAsync(cancellationToken);
            try
            {
                if (IsRecording)
                    throw ApiRequestException.Conflict("already_recording", "A recording is already active.");
                if (TelemetrySource is not IDeviceSession liveSource
                    || !ReferenceEquals(liveSource, _session)
                    || !liveSource.IsConnected
                    || !liveSource.HasTelemetry
                    || IsReplaying)
                    throw ApiRequestException.Conflict("no_live_telemetry", "Recording requires a connected live simulation or hardware telemetry source; replay is not recordable.");

                var result = await recorder.StartAsync(path, cancellationToken);
                if (Volatile.Read(ref _disposed) != 0)
                    throw ApiRequestException.Unavailable("Application is stopping.");
                if (TelemetrySource is not IDeviceSession readySource
                    || !ReferenceEquals(readySource, _session)
                    || !readySource.IsConnected
                    || !readySource.HasTelemetry
                    || IsReplaying)
                    throw ApiRequestException.Conflict("no_live_telemetry", "The live telemetry source was lost before recording could start.");
                Volatile.Write(ref _recorder, recorder);
                RecordingPath = result;
                IsRecording = true;
                _ = MonitorRecorderAsync(recorder);
                return result;
            }
            finally
            {
                _recordingGate.Release();
            }
        }
        finally
        {
            _sessionGate.Release();
        }
    }

    internal async Task ApiStartRecordingAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var recorder = new CsvTelemetryRecorder();
        recorder.Error += message => AddLog("ERROR", $"遥测录制失败：{message}");
        try
        {
            var directory = System.IO.Path.Combine(_settingsStore.DirectoryPath, "recordings");
            var path = System.IO.Path.Combine(directory, $"telemetry_{DateTime.UtcNow:yyyyMMdd_HHmmss}_{Guid.NewGuid():N}.csv");
            await StartRecordingCoreAsync(recorder, path, cancellationToken);
            AddLog("INFO", "本机 API 已开始录制遥测到应用默认目录。");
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
        await _recordingGate.WaitAsync(cancellationToken);
        try
        {
            var recorder = Volatile.Read(ref _recorder);
            if (recorder is null) throw ApiRequestException.Conflict("not_recording", "No active recording exists.");
            await recorder.StopAsync();
            Volatile.Write(ref _recorder, null);
            RecordingPath = null;
            IsRecording = false;
            await recorder.DisposeAsync();
            AddLog("INFO", "本机 API 录制已刷新并停止。");
        }
        finally
        {
            _recordingGate.Release();
        }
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
        if (!Dispatcher.IsAvailable || !Dispatcher.CheckAccess())
            throw new InvalidOperationException("CSV replay must run on the application dispatcher.");
        if (_sending || _automation.IsRunning)
            throw ApiRequestException.Conflict("busy", "Wait for the current output operation or automation before replaying.");
        if (IsRecording)
            throw ApiRequestException.Conflict("recording_active", "Stop the active recording before starting replay.");

        var path = ResolveApiReplayPath(fileName);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _lifetime.Token);
        var player = await CsvTelemetryPlayer.LoadAsync(path, linked.Token);
        bool installed = false;
        try
        {
            await _sessionGate.WaitAsync(linked.Token);
            try
            {
                linked.Token.ThrowIfCancellationRequested();
                if (_sending || _automation.IsRunning)
                    throw ApiRequestException.Conflict("busy", "An output operation or automation started while the CSV was loading.");
                if (IsRecording)
                    throw ApiRequestException.Conflict("recording_active", "A recording started while the CSV was loading; replay was not installed.");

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
                _sessionGate.Release();
            }
        }
        finally
        {
            if (!installed) await player.DisposeAsync();
        }
    }

    internal async Task ApiStopReplayAsync()
    {
        await _sessionGate.WaitAsync(_lifetime.Token);
        try
        {
            if (!IsReplaying) throw ApiRequestException.Conflict("not_replaying", "No CSV replay is active.");
            await StopPlayerCoreAsync(clearSource: true);
            AddLog("INFO", "本机 API 已停止 CSV 回放。");
        }
        finally
        {
            _sessionGate.Release();
        }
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
        if (_session is not IDp200Session ble || !ble.IsConnected || !ble.IsMeasuring || !ble.CanEditOutput || IsReplaying)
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
