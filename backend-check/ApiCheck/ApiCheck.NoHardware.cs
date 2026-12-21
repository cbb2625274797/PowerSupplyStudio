using System.IO;
using System.Net.Http;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;
using Windows.Devices.Bluetooth.Advertisement;

internal static partial class Program
{
    private static async Task NoHardwareChecks(MainViewModel normalViewModel)
    {
        var directory = Directory.CreateTempSubdirectory("pss-no-hardware-");
        FakeDiscovery? discovery = null;
        var viewModel = new MainViewModel(new SettingsStore(directory.FullName), () => discovery = new FakeDiscovery());
        var backend = new MainViewModelApiBackend(viewModel, hardwareEnabled: false);
        await using var host = new ApiHost(backend);
        using var http = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false });
        try
        {
            await viewModel.InitializeAsync();
            await host.StartAsync();
            http.BaseAddress = new Uri(host.Endpoint!);
            http.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", host.Token);
            viewModel.ApiMarkInitialized(true);

            await Error(http, "POST", "/api/v1/ble/scan/start", new { }, 409, "hardware_disabled");
            await Error(http, "POST", "/api/v1/ble/connect", new { address = "000000000001" }, 409, "hardware_disabled");
            await Error(http, "POST", "/api/v1/ble/disconnect", new { expectedSessionId = Guid.NewGuid().ToString("N") }, 409, "hardware_disabled");
            Check(discovery?.Starts == 0 && !viewModel.IsScanning && viewModel.ApiSession is null,
                "no-hardware host rejects BLE operations before discovery or session changes");
            Check(normalViewModel.ApiSession is null, "no-hardware host isolation does not affect the regular synthetic test host");
            Pass("no-hardware host mode rejects BLE scan/connect/disconnect at the backend");
        }
        finally
        {
            await host.StopAsync();
            await viewModel.DisposeAsync();
            directory.Delete(true);
        }
    }
}
