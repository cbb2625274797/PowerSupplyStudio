using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio;

// Private loopback-free IPC between the Electron main process and its child host.
// Not an HTTP route and never reachable by other Windows users (CurrentUserOnly).
internal sealed class DiagnosticPipe : IDisposable
{
    internal const string Prefix = "PowerSupplyStudio.Diag.";
    private const int MaxRequestBytes = 16 * 1024;
    private const int MaxFrameBatch = 300;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly MainViewModel _viewModel;
    private readonly string _pipeName = Prefix + Environment.ProcessId.ToString();
    private readonly CancellationTokenSource _lifetime = new();
    private readonly SemaphoreSlim _commandGate = new(1, 1);
    private readonly Task _listener;
    private int _disposed;

    internal DiagnosticPipe(MainViewModel viewModel)
    {
        _viewModel = viewModel;
        _listener = Task.Run(ListenAsync);
    }

    internal string PipeName => _pipeName;

    private async Task ListenAsync()
    {
        while (!_lifetime.IsCancellationRequested)
        {
            NamedPipeServerStream? pipe = null;
            try
            {
                pipe = new NamedPipeServerStream(_pipeName, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly, 8192, 65536);
                await pipe.WaitForConnectionAsync(_lifetime.Token).ConfigureAwait(false);
                _ = Task.Run(() => ServeConnectionAsync(pipe, _lifetime.Token));
                pipe = null; // Ownership moved to ServeConnectionAsync.
            }
            catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
            {
                pipe?.Dispose();
                return;
            }
            catch (Exception exception) when (exception is IOException or ObjectDisposedException or UnauthorizedAccessException)
            {
                pipe?.Dispose();
                Debug.WriteLine($"诊断管道监听异常：{exception.GetType().Name}");
                try { await Task.Delay(200, _lifetime.Token).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
            }
            finally
            {
                pipe?.Dispose();
            }
        }
    }

    private async Task ServeConnectionAsync(NamedPipeServerStream pipe, CancellationToken token)
    {
        using (pipe)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            try
            {
                using var buffer = new MemoryStream();
                var chunk = new byte[2048];
                var lineRead = false;
                while (buffer.Length <= MaxRequestBytes)
                {
                    var read = await pipe.ReadAsync(chunk, timeout.Token).ConfigureAwait(false);
                    if (read == 0) return;
                    var newline = Array.IndexOf(chunk, (byte)'\n', 0, read);
                    if (newline >= 0)
                    {
                        buffer.Write(chunk, 0, newline);
                        lineRead = true;
                        break;
                    }
                    buffer.Write(chunk, 0, read);
                }
                if (!lineRead || buffer.Length > MaxRequestBytes) return;
                using var request = JsonDocument.Parse(buffer.ToArray());
                if (request.RootElement.ValueKind != JsonValueKind.Object) return;
                var id = request.RootElement.TryGetProperty("id", out var idElement) && idElement.ValueKind == JsonValueKind.String
                    ? idElement.GetString() : null;
                var command = request.RootElement.TryGetProperty("command", out var cmdElement) && cmdElement.ValueKind == JsonValueKind.String
                    ? cmdElement.GetString() : null;
                if (id is null || id.Length > 64 || command is null) return;

                PipeReply reply;
                try
                {
                    var snapshot = await DispatchAsync(command, timeout.Token).ConfigureAwait(false);
                    reply = new PipeReply(id, true, snapshot, null);
                }
                catch (Exception exception)
                {
                    // Never echo exception text that might contain BLE addresses or raw bytes.
                    Debug.WriteLine($"诊断命令失败：{command} -> {exception.GetType().Name}");
                    reply = new PipeReply(id, false, null, CommandErrorMessage(command, exception));
                }
                var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(reply, JsonOptions) + "\n");
                await pipe.WriteAsync(bytes, timeout.Token).ConfigureAwait(false);
                await pipe.FlushAsync(timeout.Token).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is IOException or OperationCanceledException or ObjectDisposedException or JsonException)
            {
                Debug.WriteLine($"诊断连接中断：{exception.GetType().Name}");
            }
        }
    }

    private static string CommandErrorMessage(string command, Exception exception) => exception switch
    {
        TimeoutException or TaskCanceledException or OperationCanceledException => "操作超时或已取消，请核对设备当前状态后手动重试。",
        DiagnosticCommandException specific => specific.Message,
        _ when command == "stop-measure" => "未能确认停止采集，请查看连接状态。",
        _ when command == "resume-measure" => "未能恢复采集监控，请检查蓝牙连接和遥测状态（录制或自动化中不可恢复）。",
        _ => "读取设备诊断信息未完成，请稍后重试。",
    };

    private async Task<DiagnosticSnapshot> DispatchAsync(string command, CancellationToken token)
    {
        switch (command)
        {
            case "snapshot": return await SnapshotAsync(includeGatt: false).ConfigureAwait(false);
            case "gatt":
                await _commandGate.WaitAsync(token).ConfigureAwait(false);
                try { return await RefreshGattAsync(token).ConfigureAwait(false); }
                finally { _commandGate.Release(); }
            case "stop-measure":
                await _commandGate.WaitAsync(token).ConfigureAwait(false);
                try { await StopMeasurementAsync(token).ConfigureAwait(false); }
                catch (Exception ex) when (ex is InvalidOperationException or TimeoutException) { throw new DiagnosticCommandException(ex.Message); }
                finally { _commandGate.Release(); }
                return await SnapshotAsync(includeGatt: false).ConfigureAwait(false);
            case "resume-measure":
                await _commandGate.WaitAsync(token).ConfigureAwait(false);
                try { await ResumeMeasurementAsync(token).ConfigureAwait(false); }
                catch (Exception ex) when (ex is InvalidOperationException or TimeoutException) { throw new DiagnosticCommandException(ex.Message); }
                finally { _commandGate.Release(); }
                return await SnapshotAsync(includeGatt: false).ConfigureAwait(false);
            default:
                throw new InvalidOperationException("Unknown diagnostic command.");
        }
    }

    private static async Task OnUiAsync(Action action)
    {
        var dispatcher = System.Windows.Application.Current?.Dispatcher;
        if (dispatcher is null || dispatcher.CheckAccess()) { action(); return; }
        await dispatcher.InvokeAsync(action, System.Windows.Threading.DispatcherPriority.DataBind).Task.ConfigureAwait(false);
    }

    private static async Task<T> OnUiAsync<T>(Func<T> action)
    {
        var dispatcher = System.Windows.Application.Current?.Dispatcher;
        if (dispatcher is null || dispatcher.CheckAccess()) return action();
        return await dispatcher.InvokeAsync(action, System.Windows.Threading.DispatcherPriority.DataBind).Task.ConfigureAwait(false);
    }

    private Task<DiagnosticSnapshot> SnapshotAsync(bool includeGatt) => OnUiAsync(() => BuildSnapshot(includeGatt));


    private async Task<DiagnosticSnapshot> RefreshGattAsync(CancellationToken token)
    {
        BleSession? session = null;
        await OnUiAsync(() =>
        {
            if (_viewModel.ApiIsStopping || _viewModel.IsRecording || _viewModel.Automation.IsRunning)
                throw new InvalidOperationException("busy");
            if (_viewModel.ApiSession is BleSession ble && ble.IsConnected) session = ble;
        }).ConfigureAwait(false);

        if (session is null) return await SnapshotAsync(includeGatt: true).ConfigureAwait(false);

        // Enumerate directly through WinRT without touching BleSession's manual
        // subscription cache (which ClearCharacteristics would unsubscribe).
        var services = new List<DiagnosticService>();
        foreach (var nativeService in session.GetNativeServicesSnapshot())
        {
            token.ThrowIfCancellationRequested();
            var result = await nativeService.GetCharacteristicsAsync(Windows.Devices.Bluetooth.BluetoothCacheMode.Uncached)
                .AsTask(token).ConfigureAwait(false);
            var characteristics = new List<DiagnosticCharacteristic>();
            if (result.Status == Windows.Devices.Bluetooth.GenericAttributeProfile.GattCommunicationStatus.Success)
            {
                foreach (var c in result.Characteristics)
                {
                    var p = c.CharacteristicProperties;
                    var props = new List<string>();
                    if (p.HasFlag(Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties.Read)) props.Add("读");
                    if (p.HasFlag(Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties.Write) ||
                        p.HasFlag(Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties.WriteWithoutResponse)) props.Add("写");
                    if (p.HasFlag(Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties.Notify) ||
                        p.HasFlag(Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties.Indicate)) props.Add("通知");
                    characteristics.Add(new DiagnosticCharacteristic(c.Uuid.ToString(), c.AttributeHandle, string.Join(" · ", props)));
                }
            }
            services.Add(new DiagnosticService(NativeServiceName(nativeService.Uuid), nativeService.Uuid.ToString(),
                nativeService.AttributeHandle, characteristics));
        }
        lock (_gattCacheGate) _gattCache = services;
        return await SnapshotAsync(includeGatt: true).ConfigureAwait(false);
    }

    private readonly object _gattCacheGate = new();
    private List<DiagnosticService> _gattCache = [];

    private static string NativeServiceName(Guid uuid)
    {
        var hex = uuid.ToString()[..8];
        return hex is "00001800" or "00001801" or "0000180a" or "0000180f" or "0000ffe0" or "0000fff0"
            ? $"标准/常见服务 ({hex})" : "GATT 服务";
    }

    private async Task StopMeasurementAsync(CancellationToken token)
    {
        await OnUiAsync(() =>
        {
            if (_viewModel.ApiSession is not BleSession session || !session.IsConnected)
                throw new InvalidOperationException("未连接蓝牙设备。");
            if (_viewModel.IsRecording) throw new InvalidOperationException("录制进行中，请先停止录制。");
            if (_viewModel.Automation.IsRunning) throw new InvalidOperationException("自动化运行中，不能停止采集。");
            _viewModel.TriggerEngine.Disarm("用户在诊断窗口停止采集");
            // RawWriteUnlocked setter cancels the measurement worker and revokes latch.
            session.RawWriteUnlocked = false;
            _viewModel.RawWriteUnlocked = false;
        }).ConfigureAwait(false);

        // Allow the measurement loop's finally block to clear IsMeasuring.
        for (var i = 0; i < 40; i++)
        {
            token.ThrowIfCancellationRequested();
            var measuring = await OnUiAsync(() => (_viewModel.ApiSession as BleSession)?.IsMeasuring == true).ConfigureAwait(false);
            if (!measuring) return;
            await Task.Delay(50, token).ConfigureAwait(false);
        }
        throw new TimeoutException("Measurement did not stop.");
    }

    private async Task ResumeMeasurementAsync(CancellationToken token)
    {
        await _viewModel.ResumeMonitorFromDiagnosticsAsync(token).ConfigureAwait(false);
    }

    private DiagnosticSnapshot BuildSnapshot(bool includeGatt)
    {
        var ble = _viewModel.ApiSession as BleSession;
        var connected = ble?.IsConnected == true;
        if (!connected) lock (_gattCacheGate) { _gattCache.Clear(); }
        var measuring = connected && ble!.IsMeasuring;
        var info = connected ? ble!.Info : null;
        var serial = info?.Serial;
        var maskedSerial = string.IsNullOrWhiteSpace(serial) || serial == "--" ? null
            : serial.Length <= 4 ? "****" : new string('*', Math.Min(8, serial.Length - 4)) + serial[^4..];
        var canManage = connected && !ble!.IsSimulated && !_viewModel.IsReplaying
            && !_viewModel.IsRecording && !_viewModel.Automation.IsRunning && !_viewModel.IsBusy && !_viewModel.ApiIsStopping;
        List<DiagnosticService> services;
        lock (_gattCacheGate) services = _gattCache.ToList();

        var frames = _viewModel.Frames.Reverse().Take(MaxFrameBatch).Reverse()
            .Select(f => new DiagnosticFrame(f.Timestamp.ToUnixTimeMilliseconds(), f.Outbound ? "TX" : "RX",
                f.Endpoint, f.Hex, f.Note))
            .ToArray();
        return new DiagnosticSnapshot(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), connected, measuring,
            _viewModel.HasTelemetry, _viewModel.IsSimulated, _viewModel.IsReplaying, _viewModel.IsRecording,
            _viewModel.Automation.IsRunning, canManage, _viewModel.StatusText ?? "",
            new DiagnosticDevice(info?.Model ?? "--", info?.Firmware ?? "--", info?.Hardware ?? "--",
                maskedSerial, info?.Transport ?? "--"),
            services, frames);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _lifetime.Cancel();
        try { _listener.Wait(TimeSpan.FromSeconds(2)); } catch { }
        // Wake any pending WaitForConnectionAsync so the stream is released.
        try
        {
            using var wake = new NamedPipeClientStream(".", _pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
            wake.Connect(300);
        }
        catch { }
        _commandGate.Dispose();
        _lifetime.Dispose();
    }

    private sealed class DiagnosticCommandException(string message) : Exception(message);
    private sealed record PipeReply(string Id, bool Ok, DiagnosticSnapshot? Snapshot, string? Message);
    private sealed record DiagnosticSnapshot(long Timestamp, bool Connected, bool Measuring, bool HasTelemetry,
        bool IsSimulated, bool IsReplaying, bool IsRecording, bool IsAutomationRunning, bool CanManage,
        string StatusText, DiagnosticDevice Device, List<DiagnosticService> Services, DiagnosticFrame[] Frames);
    private sealed record DiagnosticDevice(string Model, string Firmware, string Hardware, string? Serial, string Transport);
    private sealed record DiagnosticService(string Name, string Uuid, ushort Handle, List<DiagnosticCharacteristic> Characteristics);
    private sealed record DiagnosticCharacteristic(string Uuid, ushort Handle, string Properties);
    private sealed record DiagnosticFrame(long Timestamp, string Direction, string Endpoint, string Hex, string? Note);
}
