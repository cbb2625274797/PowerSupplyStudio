using System.IO;
using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Windows;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;
using Windows.Devices.Bluetooth.Advertisement;

// Offline integration executable: real Kestrel + shipping MainViewModelApiBackend.
// No MainWindow/App startup, no WinRT discovery watcher, connection or GATT worker.
internal static partial class Program
{
    private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    private static readonly HashSet<string> Visited = [];
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static FieldInfo Field(object target, string name) => target.GetType().GetField(name, Private)
        ?? throw new MissingFieldException(name);
    private static void Put(object target, string name, object? value) => Field(target, name).SetValue(target, value);
    private static object? Call(object target, string name, params object?[] args) => target.GetType().GetMethod(name, Private)!.Invoke(target, args);
    private static void Check(bool value, string message)
    {
        if (!value) throw new InvalidDataException(message);
    }
    private static void Pass(string message) => Console.WriteLine("PASS: " + message);

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--automation-timing-only")
        {
            try
            {
                AutomationTimingChecks().GetAwaiter().GetResult();
                return 0;
            }
            catch (Exception exception)
            {
                Console.Error.WriteLine(exception);
                return 1;
            }
        }

        if (args.Length == 1 && args[0] == "--automation-only")
            return AutomationOnlyMain();

        var application = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        var result = 1;
        application.Dispatcher.InvokeAsync(async () =>
        {
            try { await RunAsync(); result = 0; }
            catch (Exception exception) { Console.Error.WriteLine(exception); }
            finally { application.Shutdown(); }
        });
        application.Run();
        return result;
    }

    private static int AutomationOnlyMain()
    {
        var application = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        var result = 1;
        application.Dispatcher.InvokeAsync(async () =>
        {
            try { await AutomationOnlyRunAsync(); result = 0; }
            catch (Exception exception) { Console.Error.WriteLine(exception); }
            finally { application.Shutdown(); }
        });
        application.Run();
        return result;
    }

    private static async Task AutomationOnlyRunAsync()
    {
        var directory = Directory.CreateTempSubdirectory("pss-automation-offline-");
        FakeDiscovery? discovery = null;
        var vm = new MainViewModel(new SettingsStore(directory.FullName), () => discovery = new FakeDiscovery(),
            scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        var backend = new MainViewModelApiBackend(vm);
        await using var host = new ApiHost(backend);
        using var http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        { Timeout = TimeSpan.FromSeconds(25) };
        try
        {
            await vm.InitializeAsync();
            await host.StartAsync();
            http.BaseAddress = new Uri(host.Endpoint!);
            http.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", host.Token);
            vm.ApiMarkInitialized(true);
            await AutomationTimingChecks();
            await AutomationChecks(vm, http);
            Pass("isolated synthetic DP200 automation and ACK/readback transaction regression; no hardware discovery");
        }
        finally
        {
            await host.StopAsync();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task RunAsync()
    {
        var directory = Directory.CreateTempSubdirectory("pss-api-offline-");
        FakeDiscovery? discovery = null;
        var vm = new MainViewModel(new SettingsStore(directory.FullName), () => discovery = new FakeDiscovery(),
            scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        var backend = new MainViewModelApiBackend(vm);
        await using var host = new ApiHost(backend);
        using var http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        { Timeout = TimeSpan.FromSeconds(25) };
        try
        {
            var captureStore = (TelemetryCaptureStore)Field(vm, "_captureStore").GetValue(vm)!;
            Check(captureStore.DirectoryPath == Path.Combine(directory.FullName, "captures"),
                "capture store is rooted under the injected temporary SettingsStore directory");
            await vm.InitializeAsync();
            await DispatcherChecks(directory.FullName, vm);
            await AutomationTimingChecks();
            TriggerEngineChecks();
            await CaptureStoreChecks(directory.FullName);
            await TriggerLifetimeChecks(directory.FullName);
            await host.StartAsync();
            http.BaseAddress = new Uri(host.Endpoint!);
            http.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", host.Token);
            Check(http.BaseAddress.Host == "127.0.0.1" && http.BaseAddress.Port > 0, "loopback dynamic endpoint");
            await Error(http, "GET", "/api/v1/state", null, 503, "unavailable");
            vm.ApiMarkInitialized(true);
            await NoHardwareChecks(vm);
            await Error(http, "PUT", "/api/v1/control/output", new { expectedSessionId = "none", enabled = true }, 409, "no_device");
            var state = await Send(http, "GET", "/api/v1/state");
            Check(state.GetProperty("sourceKind").GetString() == "none" && state.GetProperty("limits").ValueKind == JsonValueKind.Null, "empty state limits");
            await Error(http, "POST", "/api/v1/ble/connect", new { address = "00000000000a" }, 422, "invalid_request");
            await Error(http, "POST", "/api/v1/ble/connect", new { address = "000000000001" }, 409, "stale_device");
            await Error(http, "POST", "/api/v1/ble/disconnect", new { expectedSessionId = Guid.NewGuid().ToString("N") }, 409, "no_device");
            Check((await Send(http, "GET", "/api/v1/telemetry/latest")).GetProperty("sample").ValueKind == JsonValueKind.Null, "no invented telemetry");
            var noSessionId = Guid.NewGuid().ToString("N");
            await Error(http, "POST", "/api/v1/trigger/arm", new { expectedSessionId = noSessionId }, 409, "no_live_telemetry");
            await Error(http, "POST", "/api/v1/trigger/disarm", new { expectedSessionId = noSessionId }, 409, "no_live_telemetry");
            await SecurityChecks(http, host);
            await ContractCheck(http, host);
            await SimulationChecks(vm, http, directory.FullName);
            await TriggerApiChecks(vm, http, directory.FullName);
            await BodyValidationChecks(vm, http);
            await WorkflowApiChecks(vm, http, directory.FullName);
            await ScanChecks(vm, http, () => discovery!);
            await ScanStopConnectGuardCheck();
            await BleDiscoveryFreshnessCheck();
            await RecordingTransitionGuardCheck();
            await RecordingLostSessionCleanupCheck();
            await ScanAutoStopChecks();
            await ScanCreatedStartChecks();
            await ScanSourceReplacementCheck();
            await BusyChecks(vm, http);
            await LogChecks(vm, http);
            await SyntheticDp200Checks(vm, http);
            await AutomationChecks(vm, http);
            await ConcurrencyAndShutdownChecks(backend);
            await HostCapacityChecks(backend);
            await ChunkedBodyChecks(backend);
            await TimeoutChecks(backend);
            vm.ApiMarkStopping();
            await Error(http, "GET", "/api/v1/state", null, 503, "unavailable");
            await host.StopAsync();
            await host.StopAsync();
            Check(!host.IsRunning && host.Endpoint is null, "idempotent host stop");
            using var released = new System.Net.Sockets.TcpListener(IPAddress.Loopback, http.BaseAddress.Port);
            released.Start(); released.Stop();
            Check(Visited.Count == 43, $"43 operations exercised, got {Visited.Count}");
            Pass("real HTTP 43-operation success coverage plus BLE refusal paths, isolated storage, host stop and released port");
        }
        finally
        {
            await host.StopAsync();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task<JsonElement> Send(HttpClient http, string method, string path, object? body = null,
        int status = 200, Action<HttpRequestMessage>? configure = null, string? key = null)
    {
        using var request = new HttpRequestMessage(new HttpMethod(method), path);
        if (method != "GET" && method != "OPTIONS")
        {
            request.Content = new StringContent(JsonSerializer.Serialize(body ?? new { }, Json), Encoding.UTF8, "application/json");
            request.Headers.Add("Idempotency-Key", key ?? Guid.NewGuid().ToString("N"));
        }
        configure?.Invoke(request);
        using var response = await http.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        Check((int)response.StatusCode == status, $"{method} {path}: expected {status}, got {(int)response.StatusCode}: {text}");
        Check(!response.Headers.Contains("Access-Control-Allow-Origin") && !response.Headers.Contains("Access-Control-Allow-Credentials"), "no CORS headers");
        Check(!text.Contains(http.DefaultRequestHeaders.Authorization?.Parameter ?? "__not_a_token__", StringComparison.Ordinal), "token not in response");
        if (status == 200) Visited.Add(request.Method.Method + " " + System.Text.RegularExpressions.Regex.Replace(path.Split('?')[0], @"/presets/\d+", "/presets/{index}"));
        return text.Length == 0 ? default : JsonDocument.Parse(text).RootElement.Clone();
    }

    private static async Task Error(HttpClient http, string method, string path, object? body, int status, string code,
        Action<HttpRequestMessage>? configure = null, string? key = null)
    {
        var error = await Send(http, method, path, body, status, configure, key);
        Check(error.GetProperty("code").GetString() == code, $"{path}: expected code {code}, got {error}");
        Check(error.TryGetProperty("requestId", out _), "stable error request id");
    }

    private static async Task Eventually(Func<bool> predicate, string message, int milliseconds = 2500)
    {
        using var deadline = new CancellationTokenSource(milliseconds);
        while (!predicate())
        {
            if (deadline.IsCancellationRequested) throw new TimeoutException(message);
            await Task.Delay(10);
        }
    }

    private sealed class FakeDiscovery : IBleDiscoveryService
    {
        public event Action<BleAdvertisement>? DeviceObserved;
        public event Action<BluetoothLEAdvertisementWatcherStatus>? StatusChanged;
        public BluetoothLEAdvertisementWatcherStatus Status { get; private set; } = BluetoothLEAdvertisementWatcherStatus.Created;
        public bool DelayStartCompletion { get; set; }
        public bool ThrowOnStop { get; set; }
        public bool StayActiveOnStop { get; set; }
        public bool DelayStopCompletion { get; set; }
        public bool AbortOnStop { get; set; }
        public int Starts { get; private set; }
        public DateTimeOffset LastSeenUtc { get; set; } = DateTimeOffset.UtcNow;
        public IReadOnlyList<BleAdvertisement> Snapshot() => Starts == 0 ? [] :
            [new(1, "DP200", -50, default, LastSeenUtc)];
        public void Start()
        {
            Starts++;
            if (!DelayStartCompletion) CompleteStart();
        }
        public void CompleteStart()
        {
            Status = BluetoothLEAdvertisementWatcherStatus.Started;
            DeviceObserved?.Invoke(Snapshot()[0]);
            StatusChanged?.Invoke(Status);
        }
        public void Stop()
        {
            if (ThrowOnStop) throw new IOException("offline injected stop failure");
            if (StayActiveOnStop) return;
            if (DelayStopCompletion)
            {
                Status = BluetoothLEAdvertisementWatcherStatus.Stopping;
                return;
            }
            if (AbortOnStop)
            {
                CompleteAbort();
                return;
            }
            CompleteStop();
        }
        public void CompleteStop()
        {
            Status = BluetoothLEAdvertisementWatcherStatus.Stopped;
            StatusChanged?.Invoke(Status);
        }
        public void CompleteAbort()
        {
            Status = BluetoothLEAdvertisementWatcherStatus.Aborted;
            StatusChanged?.Invoke(Status);
        }
        public void Dispose() { }
    }
}
