using System.Reflection;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

internal static class StateCheck
{
    private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    private static FieldInfo Field(object obj, string name) => obj.GetType().GetField(name, Private) ?? throw new MissingFieldException(name);
    private static void Call(object obj, string name, params object?[] args) =>
        (obj.GetType().GetMethod(name, Private) ?? throw new MissingMethodException(name)).Invoke(obj, args);
    private static void Check(bool ok, string name)
    {
        if (!ok) throw new InvalidDataException(name);
    }

    private static void CheckAutoConnect(MainViewModel vm)
    {
        var target = new BleDeviceItem(1, "DP200", -60, DateTimeOffset.UtcNow);
        var other = target with { Address = 2, Name = "DP200-Pro" };
        var choose = vm.GetType().GetMethod("CheckAutoConnect", Private)!;
        BleDeviceItem? Tick(long ms) => (BleDeviceItem?)choose.Invoke(vm, [ms]);
        void Arm()
        {
            vm.SelectedDevice = null;
            vm.Devices.Clear();
            Field(vm, "_isScanning").SetValue(vm, true);
            Field(vm, "_autoConnectAfter").SetValue(vm, null);
            Field(vm, "_autoConnectPending").SetValue(vm, true);
        }
        Arm();
        vm.Devices.Add(other);
        Check(Tick(0) is null && Tick(3000) is null, "no partial name match");
        vm.Devices.Add(target);
        Check(Tick(3100) is null && Tick(4599) is null && Tick(4600) == target && Tick(5000) is null, "unique target once");
        Arm();
        vm.Devices.Add(target);
        Tick(0);
        vm.Devices.Add(target with { Address = 3 });
        Check(Tick(1600) is null && vm.StatusText.Contains("多台"), "duplicate names");
        Arm();
        vm.Devices.Add(target);
        Tick(0);
        vm.SelectedDevice = other;
        vm.SelectedDevice = null;
        Check(Tick(2000) is null, "manual selection cancels");
        Arm();
        vm.Devices.Add(target);
        Tick(0);
        Call(vm, "CancelAutomaticConnection");
        Check(Tick(2000) is null, "stop cancels pending auto-connect");

        // Exercise the UI refresh path with an injected scan result and a command spy.
        Arm();
        var discovery = Field(vm, "_discovery").GetValue(vm)!;
        var results = (IDictionary<ulong, BleAdvertisement>)Field(discovery, "_devices").GetValue(discovery)!;
        var command = Field(vm, "<ConnectCommand>k__BackingField");
        var original = command.GetValue(vm);
        var requests = new List<object?>();
        try
        {
            command.SetValue(vm, new RelayCommand(parameter => requests.Add(parameter)));
            results[1] = new BleAdvertisement(1, "DP200", -60, default, DateTimeOffset.UtcNow);
            void Refresh()
            {
                Field(vm, "_lastDeviceCollectionRefresh").SetValue(vm, DateTimeOffset.MinValue);
                Call(vm, "OnUiTimerTick", null, EventArgs.Empty);
            }
            Refresh();
            Check(requests.Count == 0, "wait for nearby names");
            Field(vm, "_autoConnectAfter").SetValue(vm, 0L);
            Refresh();
            Refresh();
            Check(requests is ["MonitorDp200"] && vm.SelectedDevice?.Address == 1 && !vm.RawWriteUnlocked, "auto monitoring command");
        }
        finally
        {
            command.SetValue(vm, original);
            results.Clear();
            Call(vm, "CancelAutomaticConnection");
            Call(vm, "CancelScanAutoStop");
            Field(vm, "_isScanning").SetValue(vm, false);
            vm.Devices.Clear();
            vm.SelectedDevice = null;
        }
        Console.WriteLine("PASS: exact name, grace period, duplicates, manual selection, stop, single MonitorDp200 command");
    }

    // Inject decoded replies without opening a Bluetooth device or executing a write command.
    internal static async Task RunAsync(Dp200Reply identity, Dp200Reply wave)
    {
        var vm = new MainViewModel();
        await vm.InitializeAsync();
        var store = Field(vm, "_settingsStore").GetValue(vm)!;
        var dir = Directory.CreateTempSubdirectory("pss-state-");
        Field(store, "_directory").SetValue(store, dir.FullName);
        Field(store, "_settingsPath").SetValue(store, Path.Combine(dir.FullName, "settings.json"));
        try
        {
            Check(!vm.StartDp200Command.CanExecute(null), "disconnected");
            CheckAutoConnect(vm);
            var ble = new BleSession(0);
            Field(ble, "_isConnected").SetValue(ble, true);
            Call(vm, "AttachSession", ble);
            Check(!vm.StartDp200Command.CanExecute(null) && !vm.HasTelemetry && double.IsNaN(vm.Voltage), "locked");
            vm.RawWriteUnlocked = true;
            Check(vm.StartDp200Command.CanExecute(null) && !vm.CanControl, "monitoring only");
            Field(ble, "_info").SetValue(ble, identity.Info);
            Call(ble, "RaiseStateChanged");
            Check(vm.DeviceInfo.Model == "DP200" && !vm.HasTelemetry, "identity without samples");
            Field(ble, "_latestReply").SetValue(ble, wave);
            Field(ble, "_hasTelemetry").SetValue(ble, true);
            Call(ble, "RaiseStateChanged");
            var receive = (Action<TelemetrySample>)Field(ble, "TelemetryReceived").GetValue(ble)!;
            foreach (var point in wave.Samples) receive(point);
            Call(vm, "OnUiTimerTick", null, EventArgs.Empty);
            Check(vm.HasTelemetry && vm.Ring.Count == 20 && vm.Ring.Latest?.Voltage == 0.275 && vm.Voltage == 5, "wave vs meter");
            Check(Math.Abs(vm.SampleRateHz - 50) < 0.01, "20 samples delivered together must report 50 Hz");
            vm.RawWriteUnlocked = false;
            Call(ble, "RaiseStateChanged");
            Check(!vm.StartDp200Command.CanExecute(null) && !vm.HasTelemetry && vm.Ring.Count == 0 &&
                new[] {vm.Voltage, vm.Current, vm.Power, vm.Temperature, vm.EnergyWh, vm.CapacityAh}.All(double.IsNaN), "relock and clear");
        }
        finally
        {
            await vm.DisposeAsync();
            dir.Delete(true);
        }
        Console.WriteLine("PASS: offline command gating, identity, 20 points vs meter, relock, reset, async disposal");
    }
}
