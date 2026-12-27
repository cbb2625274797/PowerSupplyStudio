using System.IO;
using System.Reflection;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;
using Windows.Devices.Bluetooth.Advertisement;

internal static partial class Program
{
    private sealed class IsolatedPanelFixture : IAsyncDisposable
    {
        public DirectoryInfo Directory { get; }
        public MainViewModel ViewModel { get; }
        private BleSession? _sequenceSession;
        private CancellationTokenSource? _sequenceLifetime;

        private IsolatedPanelFixture(DirectoryInfo directory, MainViewModel viewModel)
        {
            Directory = directory;
            ViewModel = viewModel;
        }

        public static async Task<IsolatedPanelFixture> CreateAsync(string prefix)
        {
            var directory = System.IO.Directory.CreateTempSubdirectory(prefix);
            try
            {
                var settingsConstructor = typeof(SettingsStore).GetConstructor(
                    BindingFlags.Instance | BindingFlags.NonPublic, null, [typeof(string)], null)
                    ?? throw new MissingMethodException(typeof(SettingsStore).FullName, ".ctor(string)");
                var settings = (SettingsStore)settingsConstructor.Invoke([directory.FullName]);
                var viewModelConstructor = typeof(MainViewModel).GetConstructor(
                    BindingFlags.Instance | BindingFlags.NonPublic, null,
                    [typeof(SettingsStore), typeof(Func<IBleDiscoveryService>)], null)
                    ?? throw new MissingMethodException(typeof(MainViewModel).FullName, ".ctor(SettingsStore, Func<IBleDiscoveryService>)");
                var discoveryFactory = (Func<IBleDiscoveryService>)(static () => new OfflineDiscovery());
                var viewModel = (MainViewModel)viewModelConstructor.Invoke([settings, discoveryFactory]);
                await viewModel.InitializeAsync();
                return new IsolatedPanelFixture(directory, viewModel);
            }
            catch
            {
                directory.Delete(true);
                throw;
            }
        }

        public static async Task<IsolatedPanelFixture> CreateSequenceAsync()
        {
            var fixture = await CreateAsync("pss-sequence-panel-");
            try
            {
                // Only seed in-memory DP200 state for the editor's run gating.
                // No ConnectAsync, BLE device, scan or measurement loop is started.
                var session = fixture._sequenceSession = new BleSession(0);
                var lifetime = fixture._sequenceLifetime = new CancellationTokenSource();
                var meter = new TelemetrySample(DateTimeOffset.UtcNow, 0, 0, 0, 25, 0, 0, false, OperatingMode.Off);
                var reading = new Dp200Reply(0x04, null, [meter], false)
                {
                    Meter = meter,
                    SetMillivolts = 24000,
                    SetMilliamps = 500,
                    MaxMillivolts = 30000
                };
                Put(session, "_info", new DeviceInfo("DP200", "synthetic", "synthetic", "PANEL-SEQUENCE", "BLE"));
                Put(session, "_isConnected", true);
                Put(session, "_rawWriteUnlocked", true);
                Put(session, "_measurement", lifetime);
                Put(session, "_latestReply", reading);
                Put(session, "_hasTelemetry", true);
                typeof(MainViewModel).GetMethod("AttachSession", Private)!.Invoke(fixture.ViewModel, [session]);
                return fixture;
            }
            catch
            {
                await fixture.DisposeAsync();
                throw;
            }
        }

        public async ValueTask DisposeAsync()
        {
            try
            {
                if (_sequenceSession is { } session) Put(session, "_measurement", null);
                await ViewModel.DisposeAsync();
            }
            finally
            {
                _sequenceLifetime?.Dispose();
                if (Directory.Exists) Directory.Delete(true);
            }
        }
    }

    private sealed class OfflineDiscovery : IBleDiscoveryService
    {
        // This fixture never starts a watcher or publishes discovery callbacks.
        public event Action<BleAdvertisement>? DeviceObserved { add { } remove { } }
        public event Action<BluetoothLEAdvertisementWatcherStatus>? StatusChanged { add { } remove { } }

        public BluetoothLEAdvertisementWatcherStatus Status => BluetoothLEAdvertisementWatcherStatus.Stopped;
        public IReadOnlyList<BleAdvertisement> Snapshot() => [];
        public void Start() { }
        public void Stop() { }
        public void Dispose() { }
    }
}
