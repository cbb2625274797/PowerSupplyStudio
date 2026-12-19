#if PSS_WINDOWS11_BLE_CONNECTION_PARAMS
using System.Runtime.Versioning;
using Windows.Devices.Bluetooth;
using Windows.Foundation.Metadata;

#pragma warning disable CA1416 // All Windows 11 BLE calls below are guarded at runtime.

namespace PowerSupplyStudio.Bluetooth;

public sealed partial class BleSession
{
    private const string ThroughputOptimizationEnvironmentVariable = "PSS_DP200_THROUGHPUT_OPTIMIZED";
    private const int Windows11Build = 22000;

    private readonly bool _requestDp200ThroughputOptimized;
    private readonly object _connectionParametersGate = new();
    private BluetoothLEPreferredConnectionParametersRequest? _dp200ConnectionParametersRequest;
    private bool _connectionParametersChangedSubscribed;

    private bool HasConnectionParametersCleanup
    {
        get
        {
            lock (_connectionParametersGate)
            {
                return _dp200ConnectionParametersRequest is not null || _connectionParametersChangedSubscribed;
            }
        }
    }

    private Task CleanupDp200ConnectionParametersAsync(BluetoothLEDevice? device)
    {
        if (!HasConnectionParametersCleanup)
        {
            return Task.CompletedTask;
        }

        // RequestPreferredConnectionParameters is a synchronous WinRT call. Keep
        // teardown off the WPF dispatcher while the connection gate still owns the
        // session, then dispose the request and device in a deterministic order.
        return Task.Run(() => CleanupDp200ConnectionParameters(device));
    }

    /// <summary>
    /// Explicit opt-in for the DP200 connection-parameter experiment. The shipping
    /// default is off; the application passes this value when it creates a session.
    /// </summary>
    internal static bool Dp200ThroughputExperimentEnabled =>
        string.Equals(Environment.GetEnvironmentVariable(ThroughputOptimizationEnvironmentVariable), "1",
            StringComparison.Ordinal);

    private readonly record struct ConnectionParametersApiAvailability(
        bool Request, bool Get, bool ChangedEvent, string Reason)
    {
        internal bool CanObserve => Get || ChangedEvent;
    }

    private static ConnectionParametersApiAvailability GetConnectionParametersApiAvailability()
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, Windows11Build))
        {
            return new(false, false, false, "需要 Windows 11 build 22000 或更高版本");
        }

        try
        {
            if (!ApiInformation.IsApiContractPresent("Windows.Foundation.UniversalApiContract", 14))
            {
                return new(false, false, false, "UniversalApiContract v14 不可用");
            }

            var preferredType = ApiInformation.IsTypePresent(
                "Windows.Devices.Bluetooth.BluetoothLEPreferredConnectionParameters");
            var requestType = ApiInformation.IsTypePresent(
                "Windows.Devices.Bluetooth.BluetoothLEPreferredConnectionParametersRequest");
            var connectionType = ApiInformation.IsTypePresent(
                "Windows.Devices.Bluetooth.BluetoothLEConnectionParameters");
            var requestMethod = ApiInformation.IsMethodPresent(
                "Windows.Devices.Bluetooth.BluetoothLEDevice", "RequestPreferredConnectionParameters");
            var getMethod = ApiInformation.IsMethodPresent(
                "Windows.Devices.Bluetooth.BluetoothLEDevice", "GetConnectionParameters");
            var changedEvent = ApiInformation.IsEventPresent(
                "Windows.Devices.Bluetooth.BluetoothLEDevice", "ConnectionParametersChanged");

            var canRequest = preferredType && requestType && requestMethod;
            var canGet = connectionType && getMethod;
            if (!canRequest)
            {
                return new(false, canGet, changedEvent, "当前 Windows Runtime 未提供请求 API");
            }

            return new(true, canGet, changedEvent, canGet || changedEvent
                ? string.Empty
                : "当前 Windows Runtime 未提供实际参数观察 API");
        }
        catch (Exception exception)
        {
            return new(false, false, false, $"检查 Windows Runtime API 失败：{exception.Message}");
        }
    }

    private bool IsCurrentDp200Device(BluetoothLEDevice device) =>
        ReferenceEquals(Volatile.Read(ref _device), device) && _isConnected && _info.Model == "DP200";

    private async Task ApplyDp200ThroughputPreferenceAsync(CancellationToken cancellationToken)
    {
        if (!_requestDp200ThroughputOptimized)
        {
            Log("INFO", "DP200 BLE 吞吐偏好试验未启用（默认关闭），未请求连接参数。");
            return;
        }

        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, Windows11Build))
        {
            Log("INFO", "DP200 BLE 吞吐偏好试验 no-op：当前不是 Windows 11 build 22000+。");
            return;
        }

        var availability = GetConnectionParametersApiAvailability();
        if (!availability.Request || !availability.CanObserve)
        {
            Log("INFO", $"DP200 BLE 吞吐偏好试验 no-op：Windows Runtime API 不可用或没有实际参数观察路径（{availability.Reason}）。");
            return;
        }

        cancellationToken.ThrowIfCancellationRequested();
        bool acquired = false;
        try
        {
            await _connectionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            acquired = true;
            cancellationToken.ThrowIfCancellationRequested();

            BluetoothLEDevice? device;
            lock (_stateGate)
            {
                device = _device;
                if (device is null || !_isConnected || _info.Model != "DP200")
                {
                    return;
                }
            }

            lock (_connectionParametersGate)
            {
                if (!IsCurrentDp200Device(device))
                {
                    return;
                }

                if (_dp200ConnectionParametersRequest is not null)
                {
                    LogActualConnectionParameters(device, "已有吞吐请求");
                    return;
                }

                if (availability.ChangedEvent)
                {
                    try
                    {
                        device.ConnectionParametersChanged += OnConnectionParametersChanged;
                        _connectionParametersChangedSubscribed = true;
                    }
                    catch (Exception exception)
                    {
                        Log("WARN", $"DP200 BLE 实际连接参数事件订阅失败：{exception.Message}；仍尝试读取 GetConnectionParameters。");
                    }
                }

                if (availability.Get)
                {
                    LogActualConnectionParameters(device, "请求前 GetConnectionParameters");
                }

                var preferred = BluetoothLEPreferredConnectionParameters.ThroughputOptimized;
                Log("INFO", $"DP200 BLE 请求连接参数：profile=ThroughputOptimized；{FormatPreferredConnectionParameters(preferred)}。");

                BluetoothLEPreferredConnectionParametersRequest? request = null;
                try
                {
                    request = device.RequestPreferredConnectionParameters(preferred);
                    var status = request.Status;
                    Log("INFO", $"DP200 BLE 请求结果：profile=ThroughputOptimized；status={status}；系统接受不等于已协商，等待 ConnectionParametersChanged 或后续 GetConnectionParameters 观察。");
                    if (status == BluetoothLEPreferredConnectionParametersRequestStatus.Success)
                    {
                        _dp200ConnectionParametersRequest = request;
                        request = null;
                        LogActualConnectionParameters(device, "请求后立即 GetConnectionParameters");
                    }
                    else
                    {
                        DetachConnectionParametersChanged(device);
                    }
                }
                finally
                {
                    request?.Dispose();
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception exception)
        {
            // The experiment must never prevent the verified DP200 protocol from
            // continuing when the OS, radio, or projection rejects the request.
            Log("WARN", $"DP200 BLE 吞吐偏好试验未完成，已继续原有采集：{exception.Message}。");
        }
        finally
        {
            if (acquired)
            {
                _connectionGate.Release();
            }
        }
    }

    private void OnConnectionParametersChanged(BluetoothLEDevice sender, object args)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, Windows11Build))
        {
            return;
        }

        BluetoothLEDevice? current;
        lock (_stateGate)
        {
            current = _device;
            if (!ReferenceEquals(sender, current) || !_isConnected || _info.Model != "DP200")
            {
                return;
            }
        }

        lock (_connectionParametersGate)
        {
            if (!IsCurrentDp200Device(sender))
            {
                return;
            }

            if (!ApiInformation.IsMethodPresent("Windows.Devices.Bluetooth.BluetoothLEDevice", "GetConnectionParameters"))
            {
                Log("WARN", "DP200 BLE 收到 ConnectionParametersChanged，但 GetConnectionParameters 不可用，未猜测实际数值。");
                return;
            }

            LogActualConnectionParameters(sender, "ConnectionParametersChanged");
        }
    }

    private void LogActualConnectionParameters(BluetoothLEDevice device, string source)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, Windows11Build)
            || !ApiInformation.IsMethodPresent("Windows.Devices.Bluetooth.BluetoothLEDevice", "GetConnectionParameters"))
        {
            return;
        }

        try
        {
            var actual = device.GetConnectionParameters();
            Log("INFO", $"DP200 BLE 实际连接参数：source={source}；{FormatConnectionParameters(actual)}。");
        }
        catch (Exception exception)
        {
            Log("WARN", $"DP200 BLE 实际连接参数读取失败：source={source}；{exception.Message}。");
        }
    }

    private static string FormatPreferredConnectionParameters(BluetoothLEPreferredConnectionParameters value) =>
        $"minIntervalUnits={value.MinConnectionInterval}, maxIntervalUnits={value.MaxConnectionInterval}, "
        + $"latencyEvents={value.ConnectionLatency}, supervisionTimeoutUnits={value.LinkTimeout}";

    private static string FormatConnectionParameters(BluetoothLEConnectionParameters value)
    {
        var interval = value.ConnectionInterval;
        var latency = value.ConnectionLatency;
        var timeout = value.LinkTimeout;
        var valid = interval != 0 || latency != 0 || timeout != 0;
        return $"intervalUnits={interval} ({interval * 1.25:0.###} ms), latencyEvents={latency}, "
            + $"supervisionTimeoutUnits={timeout} ({timeout * 10:0.###} ms), valid={valid}";
    }

    private void DetachConnectionParametersChanged(BluetoothLEDevice device)
    {
        if (!_connectionParametersChangedSubscribed)
        {
            return;
        }

        try
        {
            device.ConnectionParametersChanged -= OnConnectionParametersChanged;
        }
        catch (Exception exception)
        {
            Log("WARN", $"DP200 BLE 实际连接参数事件解除失败：{exception.Message}。");
        }
        finally
        {
            _connectionParametersChangedSubscribed = false;
        }
    }

    private void CleanupDp200ConnectionParameters(BluetoothLEDevice? device)
    {
        lock (_connectionParametersGate)
        {
            var request = _dp200ConnectionParametersRequest;
            _dp200ConnectionParametersRequest = null;
            if (request is null && !_connectionParametersChangedSubscribed)
            {
                return;
            }

            try
            {
                if (request is not null && device is not null
                    && OperatingSystem.IsWindowsVersionAtLeast(10, 0, Windows11Build))
                {
                    var availability = GetConnectionParametersApiAvailability();
                    if (availability.Request)
                    {
                        BluetoothLEPreferredConnectionParametersRequest? balancedRequest = null;
                        try
                        {
                            var balanced = BluetoothLEPreferredConnectionParameters.Balanced;
                            Log("INFO", $"DP200 BLE 清理连接参数：请求 profile=Balanced；{FormatPreferredConnectionParameters(balanced)}。");
                            balancedRequest = device.RequestPreferredConnectionParameters(balanced);
                            var status = balancedRequest.Status;
                            Log("INFO", $"DP200 BLE 清理请求结果：profile=Balanced；status={status}；系统接受不等于已协商。");
                            LogActualConnectionParameters(device, "Balanced 请求后立即 GetConnectionParameters");
                        }
                        catch (Exception exception)
                        {
                            Log("WARN", $"DP200 BLE Balanced 清理请求失败，将依靠清理请求和 BluetoothLEDevice 释放恢复默认：{exception.Message}。");
                        }
                        finally
                        {
                            balancedRequest?.Dispose();
                        }
                    }
                    else
                    {
                        Log("WARN", $"DP200 BLE 清理请求 API 不可用，将仅释放吞吐请求和 BluetoothLEDevice（{availability.Reason}）。");
                    }
                }
                else if (request is not null)
                {
                    Log("INFO", "DP200 BLE 清理请求：未能请求 Balanced，将释放偏好请求并依靠 BluetoothLEDevice 释放恢复默认。");
                }
            }
            finally
            {
                if (device is not null)
                {
                    DetachConnectionParametersChanged(device);
                }

                try
                {
                    request?.Dispose();
                }
                catch (Exception exception)
                {
                    Log("WARN", $"DP200 BLE 吞吐偏好请求释放失败：{exception.Message}。");
                }
            }
        }
    }
}

#pragma warning restore CA1416
#else
using Windows.Devices.Bluetooth;

namespace PowerSupplyStudio.Bluetooth;

public sealed partial class BleSession
{
    private const string ThroughputOptimizationEnvironmentVariable = "PSS_DP200_THROUGHPUT_OPTIMIZED";
    private readonly bool _requestDp200ThroughputOptimized;

    internal static bool Dp200ThroughputExperimentEnabled =>
        string.Equals(Environment.GetEnvironmentVariable(ThroughputOptimizationEnvironmentVariable), "1",
            StringComparison.Ordinal);

    private Task ApplyDp200ThroughputPreferenceAsync(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return Task.CompletedTask;
    }

    private void CleanupDp200ConnectionParameters(BluetoothLEDevice? device)
    {
    }

    private Task CleanupDp200ConnectionParametersAsync(BluetoothLEDevice? device) => Task.CompletedTask;
}
#endif
