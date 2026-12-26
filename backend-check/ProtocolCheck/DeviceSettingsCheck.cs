using System.Reflection;
using PowerSupplyStudio.Bluetooth;

// Synthetic frames only. Drive the same queue/worker as MeasureAsync, replacing
// both GATT and meter callbacks. No discovery, API host, UI or hardware access.
internal static class DeviceSettingsCheck
{
    private static void Check(bool ok, string name)
    {
        if (!ok) throw new InvalidDataException(name);
    }

    private static async Task Reject(Func<Task> action, string name)
    {
        try { await action(); }
        catch (Exception e) when (e is InvalidOperationException or ArgumentException or TimeoutException or OperationCanceledException) { return; }
        throw new InvalidDataException("Expected rejection: " + name);
    }

    private static byte[] Frame(byte command, params byte[] payload)
    {
        byte[] data = [0xDF, 1, 1, command, (byte)payload.Length, .. payload, 0];
        data[^1] = unchecked((byte)-data.Sum(x => x));
        return data;
    }

    private static Dp200Reply Reply(byte command, params byte[] payload) => new Dp200Protocol().Feed(Frame(command, payload)).Single();

    private static Dp200Reply Meter(bool on = false, bool fault = false)
    {
        var payload = new byte[23];
        payload[0] = (byte)(on ? 1 : 0);
        Convert.FromHexString("30758813E803").CopyTo(payload, 1);
        payload[^1] = (byte)(fault ? 0x20 : 0);
        return Reply(4, payload);
    }

    private static byte[] Page(int? active = 2)
    {
        byte[] groups = [.. Enumerable.Repeat(Convert.FromHexString("8813E8037017D007"), 5).SelectMany(x => x)];
        return active.HasValue ? [(byte)active, .. groups] : groups;
    }

    private delegate Task<Dp200DeviceSettings> SettingsWriter(Dp200DeviceSettings settings, Dp200SettingsPatch patch, CancellationToken token = default);
    private delegate Task<Dp200DevicePresets> PresetWriter(Dp200DevicePresets presets, int index, int? mv, int? ma, int? ovp, int? ocp, CancellationToken token = default);
    private delegate Task Worker(Func<byte[], CancellationToken, Task<Dp200Reply>> exchange, Func<Task<Dp200Reply>> meter, CancellationToken token);

    private sealed class Rig : IDisposable
    {
        private const BindingFlags Private = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;
        private readonly BleSession _ble = new(0);
        private readonly CancellationTokenSource _lifetime = new();
        internal readonly SettingsWriter Write;
        internal readonly PresetWriter WriteGroup;
        private readonly Worker _process;
        private readonly Func<CancellationToken, Task<Dp200DeviceSettings>> _read;
        private readonly Func<CancellationToken, Task<Dp200DevicePresets>> _readGroups;
        internal readonly List<byte[]> Sent = [];

        internal Rig(Dp200Reply identity)
        {
            void Set(string field, object value) => typeof(BleSession).GetField(field, Private)!.SetValue(_ble, value);
            T Bind<T>(string name) where T : Delegate => typeof(BleSession).GetMethod(name, Private)!.CreateDelegate<T>(_ble);
            Set("_info", identity.Info!);
            Set("_isConnected", true);
            Set("_measurement", _lifetime);
            Set("_hasTelemetry", true);
            Set("_rawWriteUnlocked", true);
            Set("_latestReply", Meter());
            _read = Bind<Func<CancellationToken, Task<Dp200DeviceSettings>>>("ReadDeviceSettingsAsync");
            _readGroups = Bind<Func<CancellationToken, Task<Dp200DevicePresets>>>("ReadDevicePresetsAsync");
            Write = Bind<SettingsWriter>("WriteDeviceSettingsAsync");
            WriteGroup = Bind<PresetWriter>("WriteDevicePresetAsync");
            _process = Bind<Worker>("ProcessDeviceRequestAsync");
        }

        internal BleSession Session => _ble;
        internal Task<Dp200DeviceSettings> Read() => _read(default);
        internal Task<Dp200DevicePresets> ReadGroups() => _readGroups(default);
        internal void Verify(params string[] frames) => Check(Sent.Select(f => Convert.ToHexString(f)).SequenceEqual(frames),
            "Unexpected exchange: " + string.Join(",", Sent.Select(f => Convert.ToHexString(f))));

        internal async Task<T> Run<T>(Task<T> queued, params Dp200Reply[] replies)
        {
            Sent.Clear();
            int pos = 0;
            Task<Dp200Reply> Exchange(byte[] bytes, CancellationToken ct)
            {
                ct.ThrowIfCancellationRequested();
                Check(bytes[3] is 4 or 6 or 7 or 0x10 or 0x20 or 0x21, "no output, capacity clear or unrelated command");
                Sent.Add(bytes);
                Check(pos < replies.Length, "no retry/extra query");
                return Task.FromResult(replies[pos++]);
            }
            Check(!queued.IsCompleted, "request must be queued");
            await _process(Exchange, () => Exchange(Dp200Protocol.MeterQuery(), default), _lifetime.Token);
            Check(pos == replies.Length, "missing exchange");
            return await queued.WaitAsync(TimeSpan.FromSeconds(1));
        }

        public void Dispose() => _lifetime.Dispose();
    }

    private const string SystemRead = "AF010120002F", MeterRead = "AF010104010149";
    private const string Low = "AF010106021F0028", High = "AF01010602E00364";

    internal static async Task RunAsync(Dp200Reply identity)
    {
        foreach (var frame in new[] { Frame(0x20, 0xD0, 7, 70, 0x34, 0xED), Frame(6, Page()), Frame(6, Page(null)), Frame(7, 0), Frame(0x21, 0) })
        {
            for (int split = 0; split < frame.Length; split++)
            {
                var decoder = new Dp200Protocol();
                Check(decoder.Feed(frame[..split]).Count == 0 && decoder.Feed(frame[split..]).Single().Command == frame[3], "split");
            }
            frame[^1] ^= 1;
            Check(new Dp200Protocol().Feed(frame).Count == 0, "checksum");
        }
        foreach (var bad in new[] { Frame(7), Frame(7, 0, 0), Frame(0x21), Frame(0x21, 0, 1), Frame(0x20, new byte[6]), Frame(6, new byte[39]), Frame(6, new byte[42]) })
            Check(new Dp200Protocol().Feed(bad).Count == 0, "invalid length");

        using var rig = new Rig(identity);
        int[] seconds = [0, 30, 60, 300, 600, 1800, 3600];
        for (int i = 0; i < seconds.Length; i++)
        {
            var s = await rig.Run(rig.Read(), Reply(0x20, 100, 0, 50, (byte)(2 | i << 5), 0));
            Check(s.ScreenOffSeconds == seconds[i], "screen timeout");
        }
        var initial = Reply(0x20, 0xD0, 7, 70, 0x34, 0xEB);
        var fresh = Reply(0x20, 0xD0, 7, 70, 0x34, 0xED);
        var changed = Reply(0x20, 0xD0, 7, 70, 0x34, 0xF1);
        var read = rig.Read();
        await Reject(() => rig.ReadGroups(), "single outstanding operation");
        var shown = await rig.Run(read, initial);
        rig.Verify(SystemRead);
        var groupsBeforeInfo = await rig.Run(rig.ReadGroups(), Reply(6, Page()), Reply(6, Page()));
        var infoRead = rig.Session.ReadDeviceDetailsAsync();
        await Reject(() => rig.Read(), "identity shares the device slot");
        var original = await rig.Run(infoRead, identity);
        rig.Verify("AF010110003F");
        var newIdentity = identity with { Details = original with { FirmwareCount = 42 } };
        var refreshed = await rig.Run(rig.Session.ReadDeviceDetailsAsync(), newIdentity);
        rig.Verify("AF010110003F");
        Check(refreshed.FirmwareCount == 42 && rig.Session.DeviceDetails == refreshed,
            "identity refresh uses a new reply, not the handshake cache");
        await Reject(() => rig.Run(rig.Session.ReadDeviceDetailsAsync(), identity with { IsBootloader = true }), "BOOT reply");
        await Reject(() => rig.Run(rig.Session.ReadDeviceDetailsAsync(), identity with { Info = identity.Info! with { Serial = "other" } }), "foreign identity");
        await Reject(() => rig.Run(rig.Session.ReadDeviceDetailsAsync(), Meter()), "wrong identity command");
        Check(rig.Session.DeviceDetails == refreshed && rig.Session.IsCurrentSnapshot(shown)
            && rig.Session.IsCurrentSnapshot(groupsBeforeInfo), "identity queries preserve both editing baselines");
        Check(shown is { OverpowerDeciwatts: 2000, OverheatCelsius: 70, ReverseProtectionEnabled: true, PanelLocked: true,
            AutoOutputEnabled: true, BacklightLevel: 20, ScreenOffLevel: 1, VolumeLevel: 1, WirelessSignalStrength: 3 }, "decode settings");
        foreach (var patch in new Dp200SettingsPatch[] { new(), new(99), new(2151), new(OverheatCelsius: 49), new(OverheatCelsius: 81),
            new(BacklightLevel: 1), new(BacklightLevel: 21), new(ScreenOffLevel: -1), new(ScreenOffLevel: 7), new(VolumeLevel: -1), new(VolumeLevel: 4) })
            await Reject(() => rig.Write(shown, patch), "out of range or empty");
        var updated = await rig.Run(rig.Write(shown, new(VolumeLevel: 2)), fresh, Meter(true), Reply(0x21, 0), changed, Meter(true));
        Check(updated is { VolumeLevel: 2, WirelessSignalStrength: 1 }, "dynamic signal not mistaken for setting");
        rig.Verify(SystemRead, MeterRead, "AF01012105D0074634F5E3", SystemRead, MeterRead);
        await Reject(() => rig.Write(shown, new(VolumeLevel: 2)), "stale snapshot");
        var same = await rig.Run(rig.Write(updated, new(VolumeLevel: 2)), changed, Meter());
        rig.Verify(SystemRead, MeterRead);
        var off = Reply(0x20, 0x66, 8, 80, 0xC2, 1);
        var max = await rig.Run(rig.Write(same, new(2150, 80, false, 2, 6, 0, false, false)), changed, Meter(), Reply(0x21, 0), off, Meter());
        Check(max is { PanelLocked: false, AutoOutputEnabled: false, ReverseProtectionEnabled: false } &&
            rig.Sent[2][5..^1].SequenceEqual(new byte[] { 0x66, 8, 80, 0xC2, 1 }), "explicit false and endpoints");
        foreach (var patch in new Dp200SettingsPatch[] { new(1100), new(OverheatCelsius: 60), new(ReverseProtectionEnabled: false),
            new(AutoOutputEnabled: false), new(PanelLocked: false) })
        {
            var s = await rig.Run(rig.Read(), initial);
            await Reject(() => rig.Run(rig.Write(s, patch), initial, Meter(true)), "requires output off");
            rig.Verify(SystemRead, MeterRead);
        }
        foreach (var ack in new[] { Reply(0x21, 1), Reply(7, 0), Reply(3, 0) })
        {
            var s = await rig.Run(rig.Read(), initial);
            await Reject(() => rig.Run(rig.Write(s, new(VolumeLevel: 2)), initial, Meter(), ack), "wrong ACK");
            await Reject(() => rig.Write(s, new(VolumeLevel: 2)), "failed snapshot invalidated");
        }
        var baseline = await rig.Run(rig.Read(), initial);
        await Reject(() => rig.Run(rig.Write(baseline, new(VolumeLevel: 2)), changed), "panel drift");
        baseline = await rig.Run(rig.Read(), initial);
        await Reject(() => rig.Run(rig.Write(baseline, new(VolumeLevel: 2)), initial, Meter(fault: true)), "fault during display write");
        baseline = await rig.Run(rig.Read(), initial);
        await Reject(() => rig.Run(rig.Write(baseline, new(VolumeLevel: 2)), initial, Meter(), Reply(0x21, 0), initial, Meter()), "ACK alone insufficient");
        baseline = await rig.Run(rig.Read(), initial);
        await Reject(() => rig.Run(rig.Write(baseline, new(VolumeLevel: 2)), initial, Meter(), Reply(0x21, 0), changed, Meter(true)), "output drift");
        await Reject(() => rig.Run(rig.Read(), Reply(0x20, 0xD0, 7, 70, 0xE2, 0)), "unsupported timeout level");
        Console.WriteLine("PASS: device settings vectors, fields, ranges, stale/busy, fault/off guards, ACK, signal preservation, readback");

        var capturedLow = new Dp200Protocol().Feed(Convert.FromHexString(
            "DF0101062900E803F40124778A1BD007E80324778A1BB80BDC0524778A1BA00FD00724778A1B8813C40924778A1B7C")).Single();
        var capturedHigh = new Dp200Protocol().Feed(Convert.FromHexString(
            "DF01010629007017B80B24778A1B581BAC0D24778A1B401FA00F24778A1B2823941124778A1B1027881324778A1B6A")).Single();
        var actual = await rig.Run(rig.ReadGroups(), capturedLow, capturedHigh);
        Check(actual.ActiveIndex == 0 && actual.Groups.Count == 10 && actual.Groups.All(g =>
            g.OvpMillivolts == 30500 && g.OcpMilliamps == 7050 && g.SetMillivolts == (g.Index + 1) * 1000), "DP200 captured OVP readback");
        await Reject(() => rig.WriteGroup(actual, 1, null, null, 30500, null), "readback does not extend OVP write range");
        var edited = Convert.FromHexString("00E803F40124778A1BD007E8032477581BB80BDC0524778A1BA00FD00724778A1B8813C40924778A1B");
        await rig.Run(rig.WriteGroup(actual, 1, null, null, null, 7000), capturedLow, capturedHigh, Meter(), Reply(7, 0), Reply(6, edited), capturedHigh, Meter());
        Check(rig.Sent[3][5..^1].SequenceEqual(Convert.FromHexString("0200D007E8032477581B")), "OCP-only edit preserves 30.500 V OVP");
        var page = Reply(6, Page());
        var noIndex = Reply(6, Page(null));
        await Reject(() => rig.Run(rig.ReadGroups(), page, noIndex), "mixed pages");
        await Reject(() => rig.Run(rig.ReadGroups(), page, Reply(6, Page(5))), "active group changed");
        var unknown = await rig.Run(rig.ReadGroups(), noIndex, noIndex);
        await Reject(() => rig.WriteGroup(unknown, 0, 5, null, null, null), "unknown active group");
        var groups = await rig.Run(rig.ReadGroups(), page, page);
        rig.Verify(Low, High);
        Check(groups.ActiveIndex == 2 && groups.Groups.Count == 10 && groups.Groups[9] is { Index: 9, SetMillivolts: 5000,
            SetMilliamps: 1000, OvpMillivolts: 6000, OcpMilliamps: 2000 }, "groups decode");
        await Reject(() => rig.WriteGroup(groups, 2, null, 1, null, null), "active V/I edit");
        await Reject(() => rig.WriteGroup(groups, 10, null, null, 1, null), "invalid group");
        await Reject(() => rig.WriteGroup(groups, 0, null, null, null, null), "empty group");
        await Reject(() => rig.WriteGroup(groups, 0, 30001, null, null, null), "V too high");
        await Reject(() => rig.WriteGroup(groups, 0, null, -1, null, null), "I negative");
        await Reject(() => rig.WriteGroup(groups, 0, null, null, -1, null), "OVP negative");
        await Reject(() => rig.WriteGroup(groups, 0, null, null, null, 10001), "OCP too high");
        var last = Page();
        Convert.FromHexString("30751027").CopyTo(last, 37);
        var highChanged = Reply(6, last);
        var result = await rig.Run(rig.WriteGroup(groups, 9, null, null, 30000, 10000), page, page, Meter(), Reply(7, 0), page, highChanged, Meter());
        rig.Verify(Low, High, MeterRead, "AF0101070A00028813E80330751027DA", Low, High, MeterRead);
        var first = Page();
        Convert.FromHexString("10270000").CopyTo(first, 1);
        var lowChanged = Reply(6, first);
        result = await rig.Run(rig.WriteGroup(result, 0, 10000, 0, null, null), page, highChanged, Meter(), Reply(7, 0), lowChanged, highChanged, Meter());
        Check(rig.Sent[3][5..^1].SequenceEqual(Convert.FromHexString("0100102700007017D007")), "one group, no activation, preserve thresholds");
        await Reject(() => rig.Run(rig.WriteGroup(result, 0, 5000, 1000, null, null), lowChanged, highChanged, Meter(), Reply(7, 0), page, page, Meter()), "unrelated preset drift");
        groups = await rig.Run(rig.ReadGroups(), page, page);
        await Reject(() => rig.Run(rig.WriteGroup(groups, 1, null, null, 1, 2), page, page, Meter(true)), "presets require output off");
        Console.WriteLine("PASS: preset pages, bounds, active/unknown guards, non-activating writes, full readback, unchanged output");
    }
}
