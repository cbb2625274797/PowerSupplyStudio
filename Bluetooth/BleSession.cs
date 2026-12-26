using System.Diagnostics;
using PowerSupplyStudio.Core;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.GenericAttributeProfile;
using Windows.Foundation;
using Windows.Storage.Streams;

namespace PowerSupplyStudio.Bluetooth;

/// <summary>
/// GATT browser with DP200 telemetry. Manual edits use the verified measurement channel only.
/// </summary>
public sealed partial class BleSession : IDeviceSession, IDp200Session
{
    private static readonly ProtectionLimits DefaultLimits = new(31.0, 10.5, 205.0);
    private static readonly IReadOnlyDictionary<ushort, string> ServiceNames = new Dictionary<ushort, string>
    {
        [0x1800] = "通用访问",
        [0x1801] = "通用属性",
        [0x180A] = "设备信息",
        [0x180F] = "电池服务"
    };

    private static readonly IReadOnlyDictionary<ushort, string> CharacteristicNames = new Dictionary<ushort, string>
    {
        [0x2A00] = "设备名称",
        [0x2A01] = "外观",
        [0x2A19] = "电池电量",
        [0x2A23] = "系统识别码",
        [0x2A24] = "型号编号",
        [0x2A25] = "序列号",
        [0x2A26] = "固件版本",
        [0x2A27] = "硬件版本",
        [0x2A28] = "软件版本",
        [0x2A29] = "制造商名称"
    };

    private readonly ulong _address;
    private readonly SemaphoreSlim _connectionGate = new(1, 1);
    private readonly object _stateGate = new();
    private readonly List<GattDeviceService> _gattServices = [];
    private readonly Dictionary<GattServiceItem, GattDeviceService> _serviceMap = [];
    private readonly Dictionary<GattCharacteristicItem, GattCharacteristic> _characteristicMap = [];
    private readonly Dictionary<GattCharacteristic, (GattCharacteristicItem Item, TypedEventHandler<GattCharacteristic, GattValueChangedEventArgs> Handler)> _subscriptions = [];
    private readonly List<GattCharacteristicItem> _loadedCharacteristics = [];

    private BluetoothLEDevice? _device;
    private volatile bool _isConnected;
    private volatile bool _isConnecting;
    private volatile bool _rawWriteUnlocked;
    private volatile string _statusText = "未连接";
    private int _disposed;

    public BleSession(ulong address, bool requestDp200ThroughputOptimized = false)
    {
        _address = address;
        _requestDp200ThroughputOptimized = requestDp200ThroughputOptimized;
    }

    public string DisplayName => $"BLE {_address:X12}";

    public DeviceInfo Info => _info;

    public bool IsSimulated => false;

    public bool IsConnected => _isConnected;

    public bool CanControl => false;

    public bool HasTelemetry => _hasTelemetry && _isConnected && _rawWriteUnlocked;

    public bool OutputEnabled => HasTelemetry && _output;

    public double VoltageSetpoint => double.NaN;

    public double CurrentSetpoint => double.NaN;

    public ProtectionLimits Limits => new(DefaultLimits.Ovp, DefaultLimits.Ocp, DefaultLimits.Opp);

    public OperatingMode Mode => HasTelemetry ? _mode : OperatingMode.Off;

    public string? FaultText => HasTelemetry ? _fault : null;

    public string StatusText => _statusText;

    public bool RawWriteUnlocked
    {
        get => _rawWriteUnlocked;
        set
        {
            _rawWriteUnlocked = value;
            if (!value) CancelMeasurement();
        }
    }

    public IReadOnlyList<GattServiceItem> Services { get; private set; } = Array.Empty<GattServiceItem>();

    // Read-only native service handles for the Electron diagnostic window; never mutates
    // manual subscription caches used by the legacy GATT tool.
    internal IReadOnlyList<GattDeviceService> GetNativeServicesSnapshot()
    {
        lock (_stateGate) return _gattServices.ToArray();
    }

    internal bool MatchesDp200Service() => MatchesDp200();

    public event Action<TelemetrySample>? TelemetryReceived;

    public event Action<string, string>? LogMessage;

    public event Action? StateChanged;

    /// <summary>One reply-time status sample per 0x04/0x0A response, dispatched on the UI thread after any waveform history.</summary>
    public event Action<TelemetrySample, int>? StatusSampleReceived;

    public event Action<RawFrameRecord>? RawFrame;

    public async Task ConnectAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            await DisconnectCoreAsync("正在连接 BLE 设备…");
            lock (_stateGate)
            {
                _isConnecting = true;
                _statusText = "正在连接 BLE 设备…";
            }

            RaiseStateChanged();
            cancellationToken.ThrowIfCancellationRequested();

            BluetoothLEDevice? device;
            try
            {
                device = await BluetoothLEDevice.FromBluetoothAddressAsync(_address).AsTask(cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                throw new InvalidOperationException($"无法打开 BLE 设备 {_address:X12}：{exception.Message}", exception);
            }

            if (device is not null)
            {
                lock (_stateGate)
                {
                    _device = device;
                }
            }

            cancellationToken.ThrowIfCancellationRequested();
            if (device is null)
            {
                throw new InvalidOperationException($"未找到 BLE 设备 {_address:X12}，设备可能已离线或访问被系统拒绝。");
            }

            lock (_stateGate)
            {
                _device = device;
            }

            device.ConnectionStatusChanged += OnConnectionStatusChanged;
            await RefreshServicesCoreAsync(cancellationToken).ConfigureAwait(false);
            lock (_stateGate)
            {
                _isConnected = true;
                _isConnecting = false;
                if (device.ConnectionStatus != BluetoothConnectionStatus.Connected)
                {
                    _isConnected = false;
                    throw new InvalidOperationException("服务枚举后 BLE 设备已断开，连接失败。");
                }

                _statusText = ServiceSummary();
            }

            Log("INFO", $"已连接 {DisplayName}，发现 {_gattServices.Count} 个 GATT 服务；未进行协议解码。");
            RaiseStateChanged();
        }
        catch (Exception exception)
        {
            var message = exception is OperationCanceledException
                ? "BLE 连接已取消。"
                : exception.Message;
            await DisconnectCoreAsync("未连接");
            _statusText = message;
            Log("ERROR", message);
            RaiseStateChanged();
            throw new InvalidOperationException(message, exception);
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task DisconnectAsync()
    {
        if (Volatile.Read(ref _disposed) != 0 && _device is null)
        {
            return;
        }

        await _connectionGate.WaitAsync();
        try
        {
            await DisconnectCoreAsync("未连接");
            Log("INFO", "BLE 会话已断开。");
            RaiseStateChanged();
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task<IReadOnlyList<GattServiceItem>> RefreshServicesAsync(CancellationToken cancellationToken = default)
    {
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            EnsureConnectedDevice();
            await RefreshServicesCoreAsync(cancellationToken);
            _statusText = ServiceSummary();
            RaiseStateChanged();
            return Services;
        }
        catch (Exception exception)
        {
            Log("ERROR", $"枚举 GATT 服务失败：{exception.Message}");
            throw;
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task<IReadOnlyList<GattCharacteristicItem>> GetCharacteristicsAsync(
        GattServiceItem serviceItem,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(serviceItem);
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            EnsureConnectedDevice();
            ClearCharacteristics();
            if (!_serviceMap.TryGetValue(serviceItem, out var service))
            {
                throw new InvalidOperationException("所选 GATT 服务已失效，请先刷新服务列表。");
            }

            var result = await service.GetCharacteristicsAsync(BluetoothCacheMode.Uncached)
                .AsTask(cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            if (result.Status != GattCommunicationStatus.Success)
            {
                throw new InvalidOperationException(FormatGattFailure("枚举 GATT 特征", result.Status));
            }

            foreach (var characteristic in result.Characteristics)
            {
                var properties = characteristic.CharacteristicProperties;
                var item = new GattCharacteristicItem
                {
                    Uuid = characteristic.Uuid,
                    Handle = unchecked((ushort)characteristic.AttributeHandle),
                    Name = ResolveName(characteristic.Uuid, CharacteristicNames),
                    PropertiesText = FormatProperties(properties),
                    CanRead = properties.HasFlag(GattCharacteristicProperties.Read),
                    CanWrite = properties.HasFlag(GattCharacteristicProperties.Write)
                        || properties.HasFlag(GattCharacteristicProperties.WriteWithoutResponse),
                    CanNotify = properties.HasFlag(GattCharacteristicProperties.Notify)
                        || properties.HasFlag(GattCharacteristicProperties.Indicate)
                };

                _characteristicMap.Add(item, characteristic);
                _loadedCharacteristics.Add(item);
            }

            return _loadedCharacteristics.ToArray();
        }
        catch (Exception exception)
        {
            Log("ERROR", $"枚举 GATT 特征失败：{exception.Message}");
            throw;
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task<string> ReadCharacteristicAsync(
        GattCharacteristicItem item,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(item);
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            EnsureConnectedDevice();
            if (!item.CanRead || !_characteristicMap.TryGetValue(item, out var characteristic))
            {
                throw new InvalidOperationException("该特征不可读，或已不属于当前服务。");
            }

            var result = await characteristic.ReadValueAsync(BluetoothCacheMode.Uncached)
                .AsTask(cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            if (result.Status != GattCommunicationStatus.Success)
            {
                throw new InvalidOperationException(FormatGattFailure("读取 GATT 特征", result.Status));
            }

            var bytes = ReadBytes(result.Value);
            var hex = Convert.ToHexString(bytes);
            UpdateLastValue(item, hex);
            RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, false, EndpointName(item), bytes));
            return hex;
        }
        catch (Exception exception)
        {
            Log("ERROR", $"读取特征 {item.UuidText} 失败：{exception.Message}");
            throw;
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task WriteCharacteristicAsync(
        GattCharacteristicItem item,
        ReadOnlyMemory<byte> data,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(item);
        EnsureRawWriteUnlocked();
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            EnsureRawWriteUnlocked();
            EnsureManualChannel();
            EnsureConnectedDevice();
            if (!item.CanWrite || !_characteristicMap.TryGetValue(item, out var characteristic))
            {
                throw new InvalidOperationException("该特征不可写，或已不属于当前服务。");
            }

            if (data.IsEmpty)
            {
                throw new ArgumentException("原始写入内容不能为空。", nameof(data));
            }

            await WriteCharacteristicCoreAsync(characteristic, item, data, cancellationToken);
        }
        catch (Exception exception)
        {
            Log("ERROR", $"写入特征 {item.UuidText} 失败：{exception.Message}");
            throw;
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async Task ToggleNotificationsAsync(
        GattCharacteristicItem item,
        bool subscribe,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(item);
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            EnsureManualChannel();
            EnsureConnectedDevice();
            if (!_characteristicMap.TryGetValue(item, out var characteristic) || !item.CanNotify)
            {
                throw new InvalidOperationException("该特征不支持通知/指示，或已不属于当前服务。");
            }

            if (subscribe)
            {
                EnsureRawWriteUnlocked();
                if (_subscriptions.ContainsKey(characteristic))
                {
                    return;
                }

                TypedEventHandler<GattCharacteristic, GattValueChangedEventArgs> handler =
                    (_, args) => OnCharacteristicValueChanged(item, args);
                _subscriptions.Add(characteristic, (item, handler));
                try
                {
                    characteristic.ValueChanged += handler;
                    var descriptor = characteristic.CharacteristicProperties.HasFlag(GattCharacteristicProperties.Notify)
                        ? GattClientCharacteristicConfigurationDescriptorValue.Notify
                        : GattClientCharacteristicConfigurationDescriptorValue.Indicate;
                    EnsureRawWriteUnlocked();
                    var descriptorBytes = descriptor == GattClientCharacteristicConfigurationDescriptorValue.Notify
                        ? new byte[] { 0x01, 0x00 }
                        : new byte[] { 0x02, 0x00 };
                    GattCommunicationStatus status;
                    try
                    {
                        status = await characteristic.WriteClientCharacteristicConfigurationDescriptorAsync(descriptor)
                            .AsTask(cancellationToken).ConfigureAwait(false);
                    }
                    catch (Exception exception)
                    {
                        RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true,
                            $"{EndpointName(item)} / CCCD", descriptorBytes,
                            $"启用通知的写入结果未确认：{exception.Message}"));
                        throw;
                    }

                    RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true,
                        $"{EndpointName(item)} / CCCD", descriptorBytes,
                        status == GattCommunicationStatus.Success ? null : $"写入结果：{status}，未确认成功。"));
                    if (status != GattCommunicationStatus.Success)
                    {
                        throw new InvalidOperationException(FormatGattFailure("启用 GATT 通知", status));
                    }

                    UpdateSubscribed(item, true);
                    Log("INFO", $"已订阅原始通知：{EndpointName(item)}。");
                    return;
                }
                catch
                {
                    characteristic.ValueChanged -= handler;
                    _subscriptions.Remove(characteristic);
                    UpdateSubscribed(item, false);
                    throw;
                }
            }

            if (_subscriptions.TryGetValue(characteristic, out var subscription))
            {
                characteristic.ValueChanged -= subscription.Handler;
                _subscriptions.Remove(characteristic);
            }

            UpdateSubscribed(item, false);
            if (_rawWriteUnlocked)
            {
                EnsureRawWriteUnlocked();
                var descriptorBytes = new byte[] { 0x00, 0x00 };
                GattCommunicationStatus status;
                try
                {
                    status = await characteristic.WriteClientCharacteristicConfigurationDescriptorAsync(
                        GattClientCharacteristicConfigurationDescriptorValue.None).AsTask(cancellationToken)
                        .ConfigureAwait(false);
                }
                catch (Exception exception)
                {
                    RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true,
                        $"{EndpointName(item)} / CCCD", descriptorBytes,
                        $"关闭通知的写入结果未确认：{exception.Message}"));
                    throw;
                }

                RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true,
                    $"{EndpointName(item)} / CCCD", descriptorBytes,
                    status == GattCommunicationStatus.Success ? null : $"写入结果：{status}，未确认成功。"));
                if (status != GattCommunicationStatus.Success)
                {
                    Log("WARN", FormatGattFailure("关闭 GATT 通知", status));
                }
            }
            else
            {
                Log("WARN", "原始写入未解锁：只在本机取消通知处理器，未向设备写入 CCCD；远端配置可能保持到断开连接。");
            }

            Log("INFO", $"已取消本地通知处理：{EndpointName(item)}。");
        }
        catch (Exception exception)
        {
            Log("ERROR", $"切换特征通知失败：{exception.Message}");
            throw;
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public Task SetOutputAsync(bool enabled, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("输出控制");

    public Task SetVoltageAsync(double volts, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("电压设定");

    public Task SetCurrentAsync(double amps, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("电流设定");

    public Task SetLimitsAsync(ProtectionLimits limits, CancellationToken cancellationToken = default) =>
        RefuseControlAsync("保护限值设定");

    public async Task SendRawAsync(ReadOnlyMemory<byte> frame, CancellationToken cancellationToken = default)
    {
        EnsureRawWriteUnlocked();
        await _connectionGate.WaitAsync(cancellationToken);
        try
        {
            EnsureRawWriteUnlocked();
            EnsureManualChannel();
            EnsureConnectedDevice();
            var writable = _loadedCharacteristics
                .Where(item => item.CanWrite && _characteristicMap.ContainsKey(item))
                .ToArray();
            if (writable.Length != 1)
            {
                throw new InvalidOperationException(writable.Length == 0
                    ? "当前服务没有可写特征。"
                    : "当前服务存在多个可写特征；为避免猜测目标端点，请使用特征写入命令选择明确目标。");
            }

            if (frame.IsEmpty)
            {
                throw new ArgumentException("原始帧内容不能为空。", nameof(frame));
            }

            var item = writable[0];
            await WriteCharacteristicCoreAsync(_characteristicMap[item], item, frame, cancellationToken);
        }
        catch (Exception exception)
        {
            Log("ERROR", $"发送原始帧失败：{exception.Message}");
            throw;
        }
        finally
        {
            _connectionGate.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        await _connectionGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await DisconnectCoreAsync("未连接").ConfigureAwait(false);
        }
        finally
        {
            // Waiters may already be queued; leave this managed semaphore usable
            // so they can acquire it, observe disposal, and exit safely.
            _connectionGate.Release();
        }
    }

    private async Task RefreshServicesCoreAsync(CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (_device is null || (!_isConnected && !_isConnecting))
        {
            throw new InvalidOperationException("BLE 设备未连接或连接已断开。");
        }

        ClearGattObjects();
        var result = await _device.GetGattServicesAsync(BluetoothCacheMode.Uncached)
            .AsTask(cancellationToken).ConfigureAwait(false);
        if (cancellationToken.IsCancellationRequested || result.Status != GattCommunicationStatus.Success)
        {
            foreach (var service in result.Services)
            {
                service.Dispose();
            }

            cancellationToken.ThrowIfCancellationRequested();
            throw new InvalidOperationException(FormatGattFailure("枚举 GATT 服务", result.Status));
        }

        var items = new List<GattServiceItem>(result.Services.Count);
        foreach (var service in result.Services)
        {
            _gattServices.Add(service);
            var item = new GattServiceItem
            {
                Uuid = service.Uuid,
                Handle = unchecked((ushort)service.AttributeHandle),
                Name = ResolveName(service.Uuid, ServiceNames)
            };
            _serviceMap.Add(item, service);
            items.Add(item);
        }

        Services = items;
    }

    private async Task DisconnectCoreAsync(string status)
    {
        BluetoothLEDevice? device;
        lock (_stateGate)
        {
            _isConnected = false;
            _isConnecting = false;
            _rawWriteUnlocked = false;
            _statusText = status;
            device = _device;
            _device = null;
            if (device is not null)
            {
                device.ConnectionStatusChanged -= OnConnectionStatusChanged;
            }
        }

        ClearGattObjects();
        await CleanupDp200ConnectionParametersAsync(device).ConfigureAwait(false);
        device?.Dispose();
        await Task.CompletedTask;
    }

    private void ClearCharacteristics()
    {
        foreach (var pair in _subscriptions.ToArray())
        {
            pair.Key.ValueChanged -= pair.Value.Handler;
            UpdateSubscribed(pair.Value.Item, false);
        }

        _subscriptions.Clear();
        // GattCharacteristic is not IDisposable in the Windows projection. Detach
        // delegates and drop all references so the WinRT runtime object can release.
        _characteristicMap.Clear();
        _loadedCharacteristics.Clear();
    }

    private void ClearGattObjects()
    {
        CancelMeasurement();
        _info = DeviceInfo.Unknown("BLE");
        ClearCharacteristics();
        foreach (var service in _gattServices)
        {
            service.Dispose();
        }

        _gattServices.Clear();
        _serviceMap.Clear();
        Services = Array.Empty<GattServiceItem>();
    }

    private async Task WriteCharacteristicCoreAsync(
        GattCharacteristic characteristic,
        GattCharacteristicItem item,
        ReadOnlyMemory<byte> data,
        CancellationToken cancellationToken,
        Action? beforeDispatch = null,
        Action<long>? commandStarted = null,
        Action<long, long>? writeValueTiming = null,
        object? dispatchGate = null)
    {
        EnsureRawWriteUnlocked();
        cancellationToken.ThrowIfCancellationRequested();
        using var writer = new DataWriter();
        writer.WriteBytes(data.ToArray());
        var buffer = writer.DetachBuffer();
        var writeOption = characteristic.CharacteristicProperties.HasFlag(GattCharacteristicProperties.Write)
            ? GattWriteOption.WriteWithResponse
            : GattWriteOption.WriteWithoutResponse;
        var bytes = data.ToArray();
        long writeStartedAt = 0;
        IAsyncOperation<GattCommunicationStatus> StartWriteOperation()
        {
            try
            {
                if (commandStarted is not null) commandStarted(Stopwatch.GetTimestamp());
                writeStartedAt = writeValueTiming is null ? 0 : Stopwatch.GetTimestamp();
                return characteristic.WriteValueAsync(buffer, writeOption);
            }
            catch (Exception exception)
            {
                var note = exception is OperationCanceledException
                    ? "写入等待已取消；设备是否已接收未知，禁止自动重发。"
                    : $"写入调用异常；设备是否已接收未知：{exception.Message}";
                RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true, EndpointName(item), bytes, note));
                throw;
            }
        }

        EnsureRawWriteUnlocked();
        cancellationToken.ThrowIfCancellationRequested();
        GattCommunicationStatus status;
        IAsyncOperation<GattCommunicationStatus> operation;
        if (dispatchGate is null)
        {
            beforeDispatch?.Invoke();
            cancellationToken.ThrowIfCancellationRequested();
            EnsureRawWriteUnlocked();
            operation = StartWriteOperation();
        }
        else
        {
            lock (dispatchGate)
            {
                beforeDispatch?.Invoke();
                cancellationToken.ThrowIfCancellationRequested();
                EnsureRawWriteUnlocked();
                operation = StartWriteOperation();
            }
        }

        try
        {
            status = await operation.AsTask(cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            var note = exception is OperationCanceledException
                ? "写入等待已取消；设备是否已接收未知，禁止自动重发。"
                : $"写入调用异常；设备是否已接收未知：{exception.Message}";
            RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true, EndpointName(item), bytes, note));
            throw;
        }
        finally
        {
            if (writeStartedAt != 0 && writeValueTiming is not null)
            {
                try { writeValueTiming(writeStartedAt, Stopwatch.GetTimestamp()); }
                catch { }
            }
        }

        RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, true, EndpointName(item), bytes,
            status == GattCommunicationStatus.Success ? null : $"写入结果：{status}，未确认成功。"));
        if (status != GattCommunicationStatus.Success)
        {
            throw new InvalidOperationException(FormatGattFailure("写入 GATT 特征", status));
        }

        UpdateLastValue(item, Convert.ToHexString(bytes));
        if (_measurement is null) Log("INFO", $"已写入原始数据：{EndpointName(item)}（{bytes.Length} 字节）。");
    }

    private void OnCharacteristicValueChanged(GattCharacteristicItem item, GattValueChangedEventArgs args)
    {
        try
        {
            var bytes = ReadBytes(args.CharacteristicValue);
            var hex = Convert.ToHexString(bytes);
            UpdateLastValue(item, hex);
            RaiseRawFrame(new RawFrameRecord(DateTimeOffset.UtcNow, false, EndpointName(item), bytes));
        }
        catch (Exception exception)
        {
            Log("ERROR", $"读取通知载荷失败：{exception.Message}");
        }
    }

    private void OnConnectionStatusChanged(BluetoothLEDevice sender, object args)
    {
        lock (_stateGate)
        {
            if (!ReferenceEquals(sender, _device) || _isConnecting
                || sender.ConnectionStatus == BluetoothConnectionStatus.Connected)
            {
                return;
            }

            _isConnected = false;
            _statusText = "设备连接已丢失";
        }

        CancelMeasurement();
        Log("ERROR", "BLE 设备连接已丢失。");
        RaiseStateChanged();
        _ = CleanupAfterDeviceLossAsync();
    }

    private async Task CleanupAfterDeviceLossAsync()
    {
        try
        {
            await DisconnectAsync();
        }
        catch (Exception exception)
        {
            Log("ERROR", $"清理已断开的 BLE 会话失败：{exception.Message}");
        }
    }

    private void EnsureConnectedDevice()
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (_device is null || !_isConnected)
        {
            throw new InvalidOperationException("BLE 设备未连接或连接已断开。");
        }
    }

    private void EnsureRawWriteUnlocked()
    {
        if (!_rawWriteUnlocked)
        {
            const string message = "原始写入未解锁：设备写操作已拒绝。";
            Log("WARN", message);
            throw new InvalidOperationException(message);
        }
    }

    private Task RefuseControlAsync(string operation)
    {
        var message = $"已拒绝{operation}：BLE 会话仅支持测量，不支持输出控制。";
        Log("WARN", message);
        return Task.FromException(new NotSupportedException(message));
    }

    private static byte[] ReadBytes(IBuffer buffer)
    {
        using var reader = DataReader.FromBuffer(buffer);
        var bytes = new byte[checked((int)buffer.Length)];
        reader.ReadBytes(bytes);
        return bytes;
    }

    private static string EndpointName(GattCharacteristicItem item) =>
        string.IsNullOrWhiteSpace(item.Name) ? item.UuidText : $"{item.Name} [{item.UuidText}]";

    private static string? ResolveName(Guid uuid, IReadOnlyDictionary<ushort, string> names)
    {
        var shortUuid = GetShortUuid(uuid);
        return shortUuid is not null && names.TryGetValue(shortUuid.Value, out var name) ? name : null;
    }

    private static ushort? GetShortUuid(Guid uuid)
    {
        var text = uuid.ToString("N");
        if (text.StartsWith("0000", StringComparison.OrdinalIgnoreCase)
            && text.EndsWith("00001000800000805f9b34fb", StringComparison.OrdinalIgnoreCase)
            && ushort.TryParse(text.AsSpan(4, 4), System.Globalization.NumberStyles.HexNumber,
                System.Globalization.CultureInfo.InvariantCulture, out var value))
        {
            return value;
        }

        return null;
    }

    private static string FormatProperties(GattCharacteristicProperties properties)
    {
        var values = new List<string>();
        if (properties.HasFlag(GattCharacteristicProperties.Read)) values.Add("读");
        if (properties.HasFlag(GattCharacteristicProperties.Write)) values.Add("写");
        if (properties.HasFlag(GattCharacteristicProperties.WriteWithoutResponse)) values.Add("无响应写");
        if (properties.HasFlag(GattCharacteristicProperties.Notify)) values.Add("通知");
        if (properties.HasFlag(GattCharacteristicProperties.Indicate)) values.Add("指示");
        if (properties.HasFlag(GattCharacteristicProperties.AuthenticatedSignedWrites)) values.Add("签名写");
        if (properties.HasFlag(GattCharacteristicProperties.ReliableWrites)) values.Add("可靠写");
        if (properties.HasFlag(GattCharacteristicProperties.WritableAuxiliaries)) values.Add("辅助写");
        return values.Count == 0 ? "无" : string.Join(" / ", values);
    }

    private static string FormatGattFailure(string operation, GattCommunicationStatus status) => status switch
    {
        GattCommunicationStatus.AccessDenied => $"{operation}失败：系统拒绝访问，请检查 BLE 权限或配对状态。",
        GattCommunicationStatus.Unreachable => $"{operation}失败：设备不可达，可能已关机或离开范围。",
        GattCommunicationStatus.ProtocolError => $"{operation}失败：GATT 协议错误。",
        _ => $"{operation}失败：GATT 状态 {status}。"
    };

    private static void UpdateLastValue(GattCharacteristicItem item, string hex) =>
        UiDispatcher.Post(() => item.LastValueHex = hex);

    private static void UpdateSubscribed(GattCharacteristicItem item, bool subscribed) =>
        UiDispatcher.Post(() => item.IsSubscribed = subscribed);

    private void RaiseStateChanged() => InvokeHandlers(StateChanged);

    private void RaiseRawFrame(RawFrameRecord record)
    {
        var handlers = RawFrame;
        if (handlers is null)
        {
            return;
        }

        foreach (Action<RawFrameRecord> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(record);
            }
            catch (Exception exception)
            {
                Log("ERROR", $"原始帧接收方异常：{exception.Message}");
            }
        }
    }

    private void Log(string level, string message)
    {
        var handlers = LogMessage;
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
                // Logging must never break a WinRT callback.
            }
        }
    }

    private static void InvokeHandlers(Action? handlers)
    {
        if (handlers is null)
        {
            return;
        }

        foreach (Action handler in handlers.GetInvocationList())
        {
            try
            {
                handler();
            }
            catch
            {
                // State observers must not interrupt resource cleanup.
            }
        }
    }
}
