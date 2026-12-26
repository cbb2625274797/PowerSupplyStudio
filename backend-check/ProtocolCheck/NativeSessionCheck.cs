using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

internal static class NativeSessionCheck
{
    private static void Check(bool ok, string name)
    {
        if (!ok) throw new InvalidDataException(name);
    }

    private static async Task WaitUntil(Func<bool> condition, string name)
    {
        for (int attempt = 0; attempt < 100; attempt++)
        {
            if (condition()) return;
            await Task.Delay(10);
        }
        throw new InvalidDataException("Timed out waiting for: " + name);
    }

    private static async Task Reject(Func<Task> action, string name)
    {
        try { await action(); }
        catch (Exception ex) when (ex is InvalidOperationException or ArgumentException or NotSupportedException) { return; }
        throw new InvalidDataException("Expected rejection: " + name);
    }

    private sealed class FakeNative : IAtkDpNativeApi
    {
        private readonly object _gate = new();
        private readonly Queue<AtkDpMonitorSample> _samples = new();
        private uint _dropped;
        internal readonly List<string> Calls = [];
        internal AtkDpInfoData Info = new(0x0101, 0x0C, 0x18, 1, 0xA0, 0x19, 3, 9, 1, 2, "SN123456");
        internal AtkDpRealtimeData Realtime = new(30000, 5000, 1000, 0, 0, 197121, 197121, 394500, 250, 1, 0, 0, 7,
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        internal AtkDpSystemData System = new(2000, 70, 1, 15, 2, 1, 0, 0, 0, 3);
        internal readonly Dp200DevicePreset[] Presets = Enumerable.Range(0, 10)
            .Select(index => new Dp200DevicePreset(index, 5000 + index, 1000, 30500, 7050)).ToArray();
        internal int ActivePreset = 1;
        internal string BluetoothName = "DP200";
        internal int SystemReads;
        internal readonly HashSet<int> SystemReadThreads = [];

        internal void Push(AtkDpMonitorSample sample)
        {
            lock (_gate) _samples.Enqueue(sample);
        }

        internal void SetDropped(uint dropped)
        {
            lock (_gate) _dropped = dropped;
        }

        public string GetSdkVersion() => "1.1.0-offline";
        public IReadOnlyList<string> DiscoverHid(uint timeoutMs) => ["fake-hid"];
        public ulong OpenHid(string path, uint timeoutMs) { Calls.Add("open-hid:" + path); return 1; }
        public ulong OpenBle(string deviceId, uint timeoutMs) { Calls.Add("open-ble:" + deviceId); return 1; }
        public void Close(ulong handle) => Calls.Add("close");
        public AtkDpInfoData GetInfo(ulong handle, uint timeoutMs) => Info;

        public AtkDpRealtimeData GetRealtime(ulong handle, uint timeoutMs)
        {
            lock (_gate) return Realtime;
        }

        public void SetOutput(ulong handle, bool enabled, uint voltageMv, uint currentMa, bool clearCapacity, uint timeoutMs)
        {
            Calls.Add($"set-output:{enabled}:{voltageMv}:{currentMa}:{clearCapacity}");
            lock (_gate)
            {
                Realtime = Realtime with
                {
                    SetVoltageMv = voltageMv, SetCurrentMa = currentMa, OutputMode = enabled ? 1u : 0u,
                    VoltageMv = enabled ? voltageMv : 0, CurrentMa = enabled ? Math.Min(currentMa, 500u) : 0,
                    ProtectionState = 0, WorkSeconds = clearCapacity ? 0 : Realtime.WorkSeconds,
                    CapacityMah = clearCapacity ? 0 : Realtime.CapacityMah,
                    EnergyMwh = clearCapacity ? 0 : Realtime.EnergyMwh,
                    TimestampUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                };
            }
        }

        public void DisableOutput(ulong handle, uint timeoutMs) => Calls.Add("disable-output");

        public AtkDpPresetData GetPreset(ulong handle, uint group, uint timeoutMs)
        {
            var row = Presets[group];
            return new AtkDpPresetData(group, (uint)row.SetMillivolts, (uint)row.SetMilliamps,
                (uint)row.OvpMillivolts, (uint)row.OcpMilliamps, group == (uint)ActivePreset ? 1u : 0u);
        }

        public void SetPreset(ulong handle, AtkDpPresetData value, bool select, bool save, uint timeoutMs)
        {
            Calls.Add($"set-preset:{value.Group}:{value.VoltageMv}:{value.CurrentMa}:{value.OvpMv}:{value.OcpMa}:{select}:{save}");
            if (select) ActivePreset = (int)value.Group;
            Presets[value.Group] = new Dp200DevicePreset((int)value.Group, (int)value.VoltageMv, (int)value.CurrentMa,
                (int)value.OvpMv, (int)value.OcpMa);
        }

        public void SelectPreset(ulong handle, uint group, uint timeoutMs)
        {
            Calls.Add("select-preset:" + group);
            ActivePreset = (int)group;
        }

        public AtkDpSystemData GetSystem(ulong handle, uint timeoutMs)
        {
            lock (_gate)
            {
                SystemReads++;
                SystemReadThreads.Add(Environment.CurrentManagedThreadId);
            }
            return System;
        }
        public void SetSystem(ulong handle, AtkDpSystemData settings, uint timeoutMs)
        {
            Calls.Add("set-system");
            System = settings;
        }

        public string GetBluetoothName(ulong handle, uint timeoutMs) => BluetoothName;
        public void SetBluetoothName(ulong handle, string name, uint timeoutMs)
        {
            Calls.Add("set-name:" + name);
            BluetoothName = name;
        }

        public void MonitorStart(ulong handle, uint intervalMs, bool waveform, uint rate, uint capacity) =>
            Calls.Add($"monitor-start:{intervalMs}:{waveform}:{rate}:{capacity}");

        public (AtkDpMonitorSample[] Samples, uint Dropped) MonitorRead(ulong handle, AtkDpNativeSdk.AtkDpSampleBuffer buffer)
        {
            lock (_gate)
            {
                var dropped = _dropped;
                _dropped = 0;
                var samples = _samples.ToArray();
                _samples.Clear();
                return (samples, dropped);
            }
        }

        public void MonitorStop(ulong handle) => Calls.Add("monitor-stop");
    }

    internal static async Task RunAsync()
    {
        var fake = new FakeNative();
        await using var session = new Dp200NativeSession(Dp200NativeTransport.UsbHid, "fake-hid", fake);
        await session.ConnectAsync();
        Check(session is { IsConnected: true, IsMeasuring: true, HasTelemetry: true }
            && session.Info is { Model: "DP200", Transport: "USB HID" } && session.CanEditOutput, "native connect/telemetry");
        Check(session.LiveReading?.Meter?.WorkSeconds == 197121 && session.DeviceDetails is
            { FullMetadata: true, DeviceType: 0x0101, HardwareVersionRaw: 0x0C, FirmwareVersionRaw: 0x18,
              FirmwareCount: 1, RunFlag: 0xA0, Year: 0x19, Month: 3, Day: 9, BootVersion: 1, AppVersion: 2,
              SerialNumber: "SN123456", SdkVersion: "1.1.0-offline", ChannelState: 7 },
            "native identity, details, work seconds and channel state");
        Check(session.SupportsPresetSelection && session.SupportsBluetoothName && session.SupportsStatisticsClear
            && session.SupportsFullDeviceDetails && session.SupportsChannelState && session.SupportsDroppedSamples,
            "native feature capability flags");

        fake.Push(new AtkDpMonitorSample(1, fake.Realtime with { ProtectionState = 7, OutputMode = 0 }, 0, 0, 0));
        await WaitUntil(() => session.FaultText?.Contains("RCP", StringComparison.Ordinal) == true, "RCP monitor fault");
        Check(session.LiveReading?.ProtectionCode == 7, "RCP code from native monitor");
        fake.Push(new AtkDpMonitorSample(1, fake.Realtime with { ProtectionState = 0, OutputMode = 0 }, 0, 0, 0));
        await WaitUntil(() => session.FaultText is null, "protection recovery");

        var details = await session.ReadDeviceDetailsAsync();
        Check(details is { FullMetadata: true, SerialNumber: "SN123456" }, "details read");

        var settings = await session.ReadDeviceSettingsAsync();
        Check(settings is { VolumeLevel: 1, BacklightLevel: 15, OverpowerDeciwatts: 2000, ReverseProtectionEnabled: true },
            "system settings read");
        var updated = await session.WriteDeviceSettingsAsync(settings, new Dp200SettingsPatch(VolumeLevel: 2));
        Check(updated is { VolumeLevel: 2 } && fake.System.Volume == 2, "system settings write");

        var callerThread = Environment.CurrentManagedThreadId;
        fake.SystemReads = 0;
        fake.SystemReadThreads.Clear();
        var previousContext = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(new SynchronizationContext());
        try
        {
            var uiContextSettings = await session.ReadDeviceSettingsAsync().ConfigureAwait(false);
            var uiContextUpdated = await session.WriteDeviceSettingsAsync(uiContextSettings,
                new Dp200SettingsPatch(VolumeLevel: 1)).ConfigureAwait(false);
            Check(uiContextUpdated.VolumeLevel == 1, "settings write from UI synchronization context");
        }
        finally { SynchronizationContext.SetSynchronizationContext(previousContext); }
        Check(fake.SystemReads == 3 && fake.SystemReadThreads.All(thread => thread != callerThread),
            "native SDK reads run off the caller UI thread without a duplicate GetSystem");

        var presets = await session.ReadDevicePresetsAsync();
        Check(presets.ActiveIndex == 1 && presets.Groups.Count == 10, "preset read");
        var selected = await session.SelectDevicePresetAsync(presets, 3);
        Check(selected.ActiveIndex == 3 && fake.ActivePreset == 3, "preset select");
        var presetSnapshot = await session.ReadDevicePresetsAsync();
        var written = await session.WriteDevicePresetAsync(presetSnapshot, 0, null, null, 30000, null);
        Check(written.Groups[0].OvpMillivolts == 30000, "preset write");

        Check(await session.ReadBluetoothNameAsync() == "DP200", "bluetooth name read");
        await session.WriteBluetoothNameAsync("DP200A");
        Check(await session.ReadBluetoothNameAsync() == "DP200A", "bluetooth name write");
        await Reject(() => session.WriteBluetoothNameAsync("中文"), "reject non-ASCII bluetooth name");

        lock (fake)
        {
            fake.Realtime = fake.Realtime with { OutputMode = 0, CapacityMah = 100, EnergyMwh = 200, WorkSeconds = 300 };
        }
        var cleared = await session.ClearStatisticsAsync();
        Check(cleared.Meter is { CapacityAh: 0, EnergyWh: 0, WorkSeconds: 0 }
            && fake.Calls.Contains("set-output:False:5000:1000:True"), "statistics clear while output off");
        lock (fake)
        {
            fake.Realtime = fake.Realtime with { OutputMode = 1 };
        }
        await Reject(() => session.ClearStatisticsAsync(), "reject statistics clear while output on");
        var onReading = await session.ReadDevicePresetsAsync();
        await Reject(() => session.SelectDevicePresetAsync(onReading, 2), "reject preset select while output on");

        AtkDpMonitorSample offSample;
        lock (fake)
        {
            fake.Realtime = fake.Realtime with { OutputMode = 0 };
            offSample = new AtkDpMonitorSample(1, fake.Realtime, 0, 0, 0);
        }
        fake.SetDropped(5);
        fake.Push(offSample);
        await WaitUntil(() => session.DroppedSamples >= 5, "dropped sample count");

        var live = session.LiveReading!;
        var edited = await session.EditOutputAsync(live, null, 6000, 1000);
        Check(edited.SetMillivolts == 6000 && edited.SetMilliamps == 1000 && session.OutputEnabled == false,
            "native manual edit confirmation");

        await session.DisconnectAsync();
        Check(!session.IsConnected && !session.IsMeasuring && !session.HasTelemetry && fake.Calls.Contains("close"),
            "native disconnect and close");
        Console.WriteLine("PASS: native SDK session connect/telemetry/RCP/details/settings/presets/bluetooth/statistics/edit/disconnect");
    }
}
