using System.Reflection;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;
using Windows.Devices.Bluetooth.Advertisement;

internal static class StartupScanCheck
{
    private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;

    private sealed record Fixture(MainViewModel ViewModel, List<FakeDiscovery> Discoveries, DirectoryInfo Directory);

    private sealed class FakeDiscovery : IBleDiscoveryService
    {
        private readonly Dictionary<ulong, BleAdvertisement> _devices = [];
        public event Action<BleAdvertisement>? DeviceObserved;
        public event Action<BluetoothLEAdvertisementWatcherStatus>? StatusChanged;
        public BluetoothLEAdvertisementWatcherStatus Status { get; private set; } = BluetoothLEAdvertisementWatcherStatus.Created;
        public int Starts { get; private set; }
        public int Stops { get; private set; }
        public bool IsDisposed { get; private set; }

        public IReadOnlyList<BleAdvertisement> Snapshot() => _devices.Values.ToArray();

        public void Add(ulong address, string name)
        {
            var device = new BleAdvertisement(address, name, -50, default, DateTimeOffset.UtcNow);
            _devices[address] = device;
            DeviceObserved?.Invoke(device);
        }

        public void Start()
        {
            ObjectDisposedException.ThrowIf(IsDisposed, this);
            Starts++;
            Status = BluetoothLEAdvertisementWatcherStatus.Started;
            StatusChanged?.Invoke(Status);
        }

        public void Stop()
        {
            if (IsDisposed || Status != BluetoothLEAdvertisementWatcherStatus.Started) return;
            Stops++;
            Status = BluetoothLEAdvertisementWatcherStatus.Stopped;
            StatusChanged?.Invoke(Status);
        }

        public void Dispose()
        {
            if (IsDisposed) return;
            Stop();
            IsDisposed = true;
            DeviceObserved = null;
            StatusChanged = null;
        }
    }

    private static FieldInfo Field(object target, string name) =>
        target.GetType().GetField(name, Private) ?? throw new MissingFieldException(name);

    private static object? StaticField(Type target, string name) =>
        target.GetField(name, BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public)?.GetValue(null)
        ?? throw new MissingFieldException(target.FullName, name);

    private static object? Call(object target, string name, params object?[] args) =>
        (target.GetType().GetMethod(name, Private) ?? throw new MissingMethodException(name)).Invoke(target, args);

    private static void Check(bool condition, string description)
    {
        if (!condition) throw new InvalidDataException(description);
    }

    private static Fixture CreateFixture()
    {
        var directory = Directory.CreateTempSubdirectory("pss-startup-scan-");
        var discoveries = new List<FakeDiscovery>();
        var storeConstructor = typeof(SettingsStore).GetConstructor(Private, null, [typeof(string)], null)
            ?? throw new MissingMethodException("SettingsStore(string)");
        var store = (SettingsStore)storeConstructor.Invoke([directory.FullName]);
        Func<IBleDiscoveryService> factory = () =>
        {
            var service = new FakeDiscovery();
            discoveries.Add(service);
            return service;
        };
        var viewModelConstructor = typeof(MainViewModel).GetConstructor(Private, null,
            [typeof(SettingsStore), typeof(Func<IBleDiscoveryService>)], null)
            ?? throw new MissingMethodException("MainViewModel(SettingsStore, discoveryFactory)");
        var viewModel = (MainViewModel)viewModelConstructor.Invoke([store, factory]);
        return new Fixture(viewModel, discoveries, directory);
    }

    private static FakeDiscovery Current(Fixture fixture) => fixture.Discoveries[^1];

    private static int TotalStarts(Fixture fixture) => fixture.Discoveries.Sum(service => service.Starts);

    private static void Tick(MainViewModel viewModel)
    {
        Field(viewModel, "_lastDeviceCollectionRefresh").SetValue(viewModel, DateTimeOffset.MinValue);
        Call(viewModel, "OnUiTimerTick", null, EventArgs.Empty);
    }

    private static void InstallConnectSpy(MainViewModel viewModel, List<object?> requests, out FieldInfo field, out object? original)
    {
        field = Field(viewModel, "<ConnectCommand>k__BackingField");
        original = field.GetValue(viewModel);
        field.SetValue(viewModel, new RelayCommand(parameter => requests.Add(parameter)));
    }

    private static async Task DisposeFixtureAsync(Fixture fixture)
    {
        try { await fixture.ViewModel.DisposeAsync(); }
        finally { fixture.Directory.Delete(true); }
    }

    internal static async Task RunAsync()
    {
        await VerifyDeferredOneShotStartAsync();
        await VerifyManualCancellationAsync();
        await VerifyUniqueExactCandidateAsync();
        await VerifyAmbiguousAndNonDp200Async();
        await VerifyExistingSessionAndBusySchedulerAsync();
        await VerifyApiScanOnlyAsync();
        await VerifyMonitorReadyTimeoutAsync();
        await VerifyDisposeSafetyAsync();
        Console.WriteLine("PASS: deferred one-shot startup scan, fake discovery cancellation/selection, exact unique DP200 dispatch, ambiguity/session/busy guards, API scan-only, disposal");
    }

    private static async Task VerifyDeferredOneShotStartAsync()
    {
        var fixture = CreateFixture();
        try
        {
            await fixture.ViewModel.InitializeAsync();
            Check(TotalStarts(fixture) == 0 && fixture.Discoveries.All(service => service.Starts == 0),
                "construction and InitializeAsync do not start discovery");
            var first = fixture.ViewModel.StartStartupScanAsync();
            var second = fixture.ViewModel.StartStartupScanAsync();
            await Task.WhenAll(first, second);
            Check(ReferenceEquals(first, second) && TotalStarts(fixture) == 1 && Current(fixture).Starts == 1,
                "awaitable startup entry runs exactly once");
        }
        finally { await DisposeFixtureAsync(fixture); }
    }

    private static async Task VerifyManualCancellationAsync()
    {
        foreach (var selectDevice in new[] { false, true })
        {
            var fixture = CreateFixture();
            var requests = new List<object?>();
            InstallConnectSpy(fixture.ViewModel, requests, out var field, out var original);
            try
            {
                await fixture.ViewModel.StartStartupScanAsync();
                var discovery = Current(fixture);
                discovery.Add(1, "DP200");
                Tick(fixture.ViewModel);
                if (selectDevice)
                    fixture.ViewModel.SelectedDevice = new BleDeviceItem(99, "Other", -60, DateTimeOffset.UtcNow);
                else
                    fixture.ViewModel.StopScanCommand.Execute(null);
                Field(fixture.ViewModel, "_autoConnectAfter").SetValue(fixture.ViewModel, 0L);
                Tick(fixture.ViewModel);
                Tick(fixture.ViewModel);
                Check(requests.Count == 0, selectDevice ? "manual selection cancels pending auto-connect" : "manual stop cancels pending auto-connect");
                await fixture.ViewModel.StartStartupScanAsync();
                Check(TotalStarts(fixture) == 1, "manual cancel does not rearm startup scan");
            }
            finally
            {
                field.SetValue(fixture.ViewModel, original);
                await DisposeFixtureAsync(fixture);
            }
        }
    }

    private static async Task VerifyUniqueExactCandidateAsync()
    {
        var fixture = CreateFixture();
        var requests = new List<object?>();
        InstallConnectSpy(fixture.ViewModel, requests, out var field, out var original);
        try
        {
            await fixture.ViewModel.StartStartupScanAsync();
            Current(fixture).Add(42, "DP200");
            Tick(fixture.ViewModel);
            Check(requests.Count == 0, "unique candidate waits for existing grace period");
            Field(fixture.ViewModel, "_autoConnectAfter").SetValue(fixture.ViewModel, 0L);
            Tick(fixture.ViewModel);
            Tick(fixture.ViewModel);
            Check(requests.SequenceEqual(new object?[] { "MonitorDp200" }) && fixture.ViewModel.SelectedDevice?.Address == 42,
                "unique exact DP200 dispatches MonitorDp200 once");
        }
        finally
        {
            field.SetValue(fixture.ViewModel, original);
            await DisposeFixtureAsync(fixture);
        }
    }

    private static async Task VerifyAmbiguousAndNonDp200Async()
    {
        foreach (var duplicate in new[] { false, true })
        {
            var fixture = CreateFixture();
            var requests = new List<object?>();
            InstallConnectSpy(fixture.ViewModel, requests, out var field, out var original);
            try
            {
                await fixture.ViewModel.StartStartupScanAsync();
                var discovery = Current(fixture);
                discovery.Add(1, duplicate ? "DP200" : "DP200-Pro");
                Tick(fixture.ViewModel);
                if (duplicate)
                {
                    discovery.Add(2, "DP200");
                    Tick(fixture.ViewModel);
                    Check(fixture.ViewModel.StatusText.Contains("多台", StringComparison.Ordinal), "multiple exact candidates require user choice");
                }
                Field(fixture.ViewModel, "_autoConnectAfter").SetValue(fixture.ViewModel, 0L);
                Tick(fixture.ViewModel);
                Check(requests.Count == 0, duplicate ? "ambiguous candidates never connect" : "non-exact DP200 name never connects");
            }
            finally
            {
                field.SetValue(fixture.ViewModel, original);
                await DisposeFixtureAsync(fixture);
            }
        }
    }

    private static async Task VerifyExistingSessionAndBusySchedulerAsync()
    {
        var withSession = CreateFixture();
        try
        {
            Field(withSession.ViewModel, "_session").SetValue(withSession.ViewModel, new SimulatedSession());
            await withSession.ViewModel.StartStartupScanAsync();
            Check(TotalStarts(withSession) == 0, "existing session is not displaced by startup");
        }
        finally { await DisposeFixtureAsync(withSession); }

        var busy = CreateFixture();
        var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var entered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        Task? lease = null;
        try
        {
            var scheduler = (OperationScheduler)Field(busy.ViewModel, "_apiUiOperationScheduler").GetValue(busy.ViewModel)!;
            lease = scheduler.ExecuteAsync(async () =>
            {
                entered.TrySetResult(true);
                await release.Task;
            });
            await entered.Task;
            await busy.ViewModel.StartStartupScanAsync();
            Check(TotalStarts(busy) == 0, "busy UI/API scheduler is respected without queuing a later scan");
        }
        finally
        {
            release.TrySetResult(true);
            if (lease is not null) await lease;
            await DisposeFixtureAsync(busy);
        }
    }

    private static async Task VerifyApiScanOnlyAsync()
    {
        var fixture = CreateFixture();
        var requests = new List<object?>();
        InstallConnectSpy(fixture.ViewModel, requests, out var field, out var original);
        try
        {
            await fixture.ViewModel.InitializeAsync();
            await ((Task)Call(fixture.ViewModel, "ApiStartScanOnlyAsync", CancellationToken.None)!);
            var discovery = Current(fixture);
            Check(discovery.Starts == 1, "API starts its isolated scan-only discovery path");
            discovery.Add(8, "DP200");
            Tick(fixture.ViewModel);
            Field(fixture.ViewModel, "_autoConnectAfter").SetValue(fixture.ViewModel, 0L);
            Tick(fixture.ViewModel);
            Check(requests.Count == 0 && fixture.ViewModel.SelectedDevice is null,
                "API scan-only remains unable to select/connect a discovered DP200");
        }
        finally
        {
            field.SetValue(fixture.ViewModel, original);
            await DisposeFixtureAsync(fixture);
        }
    }

    private static async Task VerifyMonitorReadyTimeoutAsync()
    {
        var configuredTimeout = StaticField(typeof(BleSession), "MonitorReadyTimeout") is TimeSpan timeout
            ? timeout : throw new InvalidDataException("MonitorReadyTimeout must be a TimeSpan");
        Check(configuredTimeout == TimeSpan.FromSeconds(15), "monitor handshake has a 15-second bound");
        var waitMethod = typeof(BleSession).GetMethod("WaitForMonitorReadyAsync",
            BindingFlags.Static | BindingFlags.NonPublic) ?? throw new MissingMethodException("WaitForMonitorReadyAsync");

        var pending = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            var wait = (Task)waitMethod.Invoke(null,
                [pending.Task, CancellationToken.None, TimeSpan.FromMilliseconds(20)])!;
            await wait;
            throw new InvalidDataException("monitor readiness timeout was not raised");
        }
        catch (TimeoutException)
        {
            Check(started.Elapsed < TimeSpan.FromSeconds(2), "monitor readiness timeout is bounded offline");
        }
        Check(!pending.Task.IsCompleted, "timeout helper does not fabricate readiness or telemetry");

        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();
        var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            var wait = (Task)waitMethod.Invoke(null,
                [cancelled.Task, cancellation.Token, TimeSpan.FromSeconds(15)])!;
            await wait;
            throw new InvalidDataException("caller cancellation was not preserved");
        }
        catch (OperationCanceledException)
        {
            Check(!cancelled.Task.IsCompleted, "caller cancellation does not fabricate readiness");
        }
    }

    private static async Task VerifyDisposeSafetyAsync()
    {
        var fixture = CreateFixture();
        await fixture.ViewModel.StartStartupScanAsync();
        var active = Current(fixture);
        await fixture.ViewModel.DisposeAsync();
        await fixture.ViewModel.StartStartupScanAsync();
        Check(active.IsDisposed && active.Status == BluetoothLEAdvertisementWatcherStatus.Stopped
            && active.Starts == 1 && TotalStarts(fixture) == 1,
            "dispose stops and releases fake discovery; repeated startup call is harmless");
        fixture.Directory.Delete(true);
    }
}
