using PowerSupplyStudio.Bluetooth;

internal static class BleFeatureCheck
{
    private static void Check(bool ok, string name)
    {
        if (!ok) throw new InvalidDataException(name);
    }

    private static byte[] Frame(byte command, params byte[] payload)
    {
        byte[] data = [0xDF, 1, 1, command, (byte)payload.Length, .. payload, 0];
        data[^1] = unchecked((byte)-data.Sum(x => x));
        return data;
    }

    private static Dp200Reply Reply(byte command, params byte[] payload) => new Dp200Protocol().Feed(Frame(command, payload)).Single();

    private static Dp200Reply Meter(bool on, uint work = 100, uint capacity = 200, uint energy = 300, byte protection = 0)
    {
        var payload = new byte[23];
        payload[0] = (byte)(on ? 1 : 0);
        Convert.FromHexString("30758813E803").CopyTo(payload, 1);
        payload[11] = checked((byte)(work / 3600));
        payload[12] = (byte)(work / 60 % 60);
        payload[13] = (byte)(work % 60);
        payload[14] = (byte)(capacity & 255); payload[15] = (byte)(capacity >> 8);
        payload[17] = (byte)(energy & 255); payload[18] = (byte)(energy >> 8);
        payload[22] = protection;
        return Reply(4, payload);
    }

    private static async Task Reject(Func<Task> action, string name)
    {
        try { await action(); }
        catch (Exception ex) when (ex is InvalidOperationException or ArgumentException or TimeoutException or OperationCanceledException) { return; }
        throw new InvalidDataException("Expected rejection: " + name);
    }

    internal static async Task RunAsync()
    {
        // Fixed wire bytes, not encoded from the expected seconds by the test helper.
        foreach (var (hms, seconds) in new (string, uint)[] {
            ("000000", 0), ("000001", 1), ("00003B", 59), ("000100", 60),
            ("003B3B", 3599), ("010000", 3600), ("281E0E", 145814),
            ("952316", 538522), ("952317", 538523), ("FF3B3B", 921599) })
        {
            var status = new byte[23];
            Convert.FromHexString(hms).CopyTo(status, 11);
            Convert.FromHexString("8C11009FA301").CopyTo(status, 14);
            var single = Reply(4, status);
            var wave = Reply(0x0A, [.. new byte[80], .. status]);
            Check(single.Meter?.WorkSeconds == seconds && wave.Meter?.WorkSeconds == seconds
                && wave.Samples.Length == 20 && wave.Samples.All(point => point.WorkSeconds == seconds
                    && point.CapacityAh == 4.492 && point.EnergyWh == 107.423), "H/M/S time and U24 capacity/energy agree on meter and wave");
        }
        Console.WriteLine("PASS: BLE H/M/S time including minute/hour rollovers, captured status and both reply types");
        var baseline = Meter(false);
        var after = Meter(false, 0, 0, 0);
        var sent = new List<byte[]>();
        int reads = 0, writes = 0;
        Task<Dp200Reply> Exchange(byte[] frame)
        {
            writes++;
            sent.Add(frame);
            Check(frame[3] == 3 && frame[5] == 0 && frame[6] == 1, "clear statistics frame keeps output off and sets ClearCapacity");
            return Task.FromResult(Reply(3, 0));
        }
        Task<Dp200Reply> Read() => Task.FromResult(++reads == 1 ? baseline : after);
        var edit = new Dp200Edit(baseline, false, baseline.SetMillivolts, baseline.SetMilliamps,
            CancellationToken.None, allowCombined: false, clearCapacity: true);
        var cleared = await edit.ApplyAsync(Exchange, Read, CancellationToken.None);
        Check(reads == 2 && writes == 1 && cleared.Meter is { WorkSeconds: 0, CapacityAh: 0, EnergyWh: 0 }
            && cleared.Meter.Value.OutputOn == false && cleared.SetMillivolts == baseline.SetMillivolts
            && cleared.SetMilliamps == baseline.SetMilliamps, "clear statistics transaction and zero readback");

        var onBaseline = Meter(true);
        var onEdit = new Dp200Edit(onBaseline, false, onBaseline.SetMillivolts, onBaseline.SetMilliamps,
            CancellationToken.None, allowCombined: false, clearCapacity: true);
        int onWrites = 0;
        Task<Dp200Reply> OnRead() => Task.FromResult(onBaseline);
        await Reject(() => onEdit.ApplyAsync(_ => { onWrites++; return Task.FromResult(Reply(3, 0)); }, OnRead, CancellationToken.None),
            "clear statistics refuses output-on pre-read");
        Check(onWrites == 0, "clear statistics sends nothing while output is on");

        var regressed = Meter(false, 200, 300, 400);
        var badEdit = new Dp200Edit(baseline, false, baseline.SetMillivolts, baseline.SetMilliamps,
            CancellationToken.None, allowCombined: false, clearCapacity: true);
        int badReads = 0;
        Task<Dp200Reply> BadRead() => Task.FromResult(++badReads == 1 ? baseline : regressed);
        await Reject(() => badEdit.ApplyAsync(_ => Task.FromResult(Reply(3, 0)), BadRead, CancellationToken.None),
            "clear statistics rejects a readback whose statistics increased");
        Check(badReads == 2, "clear statistics readback checked");
        Console.WriteLine("PASS: BLE statistics clear transaction, output-off gate, ClearCapacity bit and readback verification");
    }
}
