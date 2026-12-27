using System.Diagnostics;
using System.IO;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Storage;
using Windows.Devices.Bluetooth.Advertisement;
using System.Text.Json;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio;

internal static class ElectronHostBootstrap
{
    private const string ReadyPrefix = "PSS_ELECTRON_BOOTSTRAP ";
    private const string ErrorPrefix = "PSS_ELECTRON_ERROR ";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    internal static async Task<int> RunAsync(bool skipHardwareStartup)
    {
        DirectoryInfo? isolatedData = null;
        MainViewModel? viewModel = null;
        ApiHost? apiHost = null;
        DiagnosticPipe? diagnosticPipe = null;
        var exitCode = 0;

        try
        {
            if (skipHardwareStartup)
                isolatedData = Directory.CreateTempSubdirectory("pss-offline-");
            viewModel = isolatedData is null ? new MainViewModel()
                : new MainViewModel(new SettingsStore(isolatedData.FullName), static () => new OfflineDiscovery());
            apiHost = new ApiHost(new MainViewModelApiBackend(viewModel, !skipHardwareStartup));
            // Start Kestrel off the dispatcher while the VM loads settings and discovers devices.
            // Neither the ready signal nor the runtime registration is published until both finish.
            var initialize = skipHardwareStartup ? viewModel.InitializeAsync() : viewModel.StartStartupScanAsync();
            await Task.WhenAll(initialize, Task.Run(() => apiHost.StartAsync()));
            viewModel.ApiMarkInitialized(true);
            if (apiHost.Endpoint is not { } endpoint)
                throw new InvalidOperationException("API host did not provide an endpoint.");

            using var tools = new DesktopToolWindows(viewModel, hardwareEnabled: !skipHardwareStartup);
            // Declared after tools so the record is removed before tool/host teardown.
            using var runtimeRegistry = await TryRegisterRuntimeAsync(endpoint, skipHardwareStartup);
            diagnosticPipe = new DiagnosticPipe(viewModel);
            PublishReady(endpoint, apiHost.Token, runtimeRegistry?.InstanceId, diagnosticPipe.PipeName);
            // Keep blocking pipe reads off the VM dispatcher. One dispatch at a time
            // also bounds pending work if the parent sends repeated activation lines.
            await Task.Run(() => ElectronToolPipe.Listen(Console.OpenStandardInput(), tools.Open));
        }
        catch (Exception exception)
        {
            PublishFailure(exception.GetType().Name);
            exitCode = 2;
        }
        finally
        {
            try { diagnosticPipe?.Dispose(); } catch { }
            viewModel?.ApiMarkStopping();
            if (apiHost is not null)
            {
                try
                {
                    await apiHost.StopAsync();
                }
                catch (Exception exception)
                {
                    Debug.WriteLine($"关闭本机 API 时清理失败：{exception.GetType().Name}");
                }
            }

            if (viewModel is not null)
            {
                try
                {
                    await viewModel.DisposeAsync();
                }
                catch (Exception exception)
                {
                    Debug.WriteLine($"关闭时清理失败：{exception.Message}");
                }
            }
            try { isolatedData?.Delete(recursive: true); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Debug.WriteLine("无法清理离线测试目录。");
                exitCode = 2;
            }
        }

        return exitCode;
    }

    private static async Task<RuntimeRegistry?> TryRegisterRuntimeAsync(string endpoint, bool skipHardwareStartup)
    {
        try
        {
            // Use the same embedded contract served by /openapi.json, not the app version.
            using var contract = JsonDocument.Parse(OpenApiDocument.Json);
            var apiVersion = contract.RootElement.GetProperty("info").GetProperty("version").GetString()
                ?? throw new InvalidOperationException("API contract did not provide a version.");
            return await RuntimeRegistry.RegisterAsync(new Uri(endpoint, UriKind.Absolute).Port, apiVersion,
                skipHardwareStartup).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            // Discovery is optional; neither its path nor a failure may leak into bootstrap errors.
            Debug.WriteLine($"登记运行时实例失败：{exception.GetType().Name}");
            return null;
        }
    }

    // Avoid creating a Windows BLE watcher even during VM construction or disposal.
    private sealed class OfflineDiscovery : IBleDiscoveryService
    {
        public event Action<BleAdvertisement>? DeviceObserved { add { } remove { } }
        public event Action<BluetoothLEAdvertisementWatcherStatus>? StatusChanged { add { } remove { } }
        public BluetoothLEAdvertisementWatcherStatus Status => BluetoothLEAdvertisementWatcherStatus.Stopped;
        public IReadOnlyList<BleAdvertisement> Snapshot() => [];
        public void Start() => throw new InvalidOperationException("Hardware disabled.");
        public void Stop() { }
        public void Dispose() { }
    }

    internal static void PublishReady(string endpoint, string token, string? instanceId = null, string? diagPipeName = null)
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected)
            throw new InvalidOperationException("Electron host requires redirected standard input and output.");
        if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttp
            || uri.Host != "127.0.0.1" || uri.Port is < 1 or > 65535 || uri.AbsolutePath != "/"
            || uri.Query.Length != 0 || uri.Fragment.Length != 0 || uri.UserInfo.Length != 0)
            throw new InvalidOperationException("API host did not provide a valid loopback endpoint.");
        if (token.Length != 64 || token.Any(character => !Uri.IsHexDigit(character)))
            throw new InvalidOperationException("API host did not provide a valid process token.");

        Console.Out.WriteLine(ReadyPrefix + JsonSerializer.Serialize(
            new BootstrapMessage(endpoint, token, InstanceId: instanceId, DiagPipeName: diagPipeName), JsonOptions));
        Console.Out.Flush();
    }

    internal static void PublishFailure(string code)
    {
        try
        {
            if (!Console.IsOutputRedirected) return;
            Console.Out.WriteLine(ErrorPrefix + JsonSerializer.Serialize(new FailureMessage(code), JsonOptions));
            Console.Out.Flush();
        }
        catch
        {
            // The parent may have closed stdout too. Reporting must not prevent cleanup.
        }
    }

    private sealed record BootstrapMessage(string Endpoint, string Token, bool DesktopTools = true, string? InstanceId = null, string? DiagPipeName = null);
    private sealed record FailureMessage(string Code);
}
