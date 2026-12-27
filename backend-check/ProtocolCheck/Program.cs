using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

static void Check(bool ok, string test)
{
    if (!ok) throw new InvalidDataException(test);
}
static byte[] FixSum(byte[] frame)
{
    frame[^1] = unchecked((byte)(-frame[..^1].Sum(v => (int)v)));
    return frame;
}

if (args.Contains("--bench-replay"))
{
    await ReplayCheck.RunAsync(args.Contains("--require-rust"), benchmark: true);
    return;
}

if (args.Contains("--startup-only"))
{
    await StartupScanCheck.RunAsync();
    return;
}

// Synthetic vectors, NOT captured device replies. No BLE access in this test.
var info = Convert.FromHexString("DF0101101501010C1801A0000102030405060708090A0B190309CC");
var realtime = Convert.FromHexString("DF01010417018813E803E02E8813FA00010203010203040506FBFF10B5");
Check(Convert.ToHexString(Dp200Protocol.DeviceQuery()) == "AF010110003F", "device query");
Check(Convert.ToHexString(Dp200Protocol.WaveformQuery()) == "AF01010A014103", "wave query");
var d = new Dp200Protocol();
var device = d.Feed(info).Single();
Check(device.Info is { Model: "DP200", Serial: "000102030405060708090A0B" } && !device.IsBootloader, "identity");
Check(device.Details is { DeviceType: 0x0101, HardwareVersionRaw: 0x0C, FirmwareVersionRaw: 0x18, FirmwareCount: 1,
    RunFlag: 0xA0, Year: 0x19, Month: 3, Day: 9, Transport: "BLE" }, "identity details");
Check(Dp200Protection.Describe(7) == "RCP 反向电流保护" && Dp200Protection.IsKnown(7) && !Dp200Protection.IsKnown(8),
    "RCP protection code mapping");
// Real hardware uses length 0x16. Keep the serial synthetic and checksum the extra byte.
var extendedInfo = FixSum([.. info[..4], 22, .. info[5..^1], 0xFF, 0]);
for (int split = 0; split < extendedInfo.Length; ++split)
{
    var protocol = new Dp200Protocol();
    Check(protocol.Feed(extendedInfo.AsSpan(0, split)).Count == 0, "premature extended identity");
    var reply = protocol.Feed(extendedInfo.AsSpan(split)).Single();
    Check(reply.Info == device.Info && !reply.IsBootloader, "extended identity split " + split);
}
var brokenInfo = extendedInfo.ToArray(); brokenInfo[^2] ^= 1;
Check(d.Feed(brokenInfo).Count == 0, "extended identity checksum");
Check(d.Feed(FixSum([.. info[..4], 23, .. info[5..^1], 1, 2, 0])).Count == 0, "unknown identity length");
Console.WriteLine("PASS: 21/22 byte identities, 28 extended splits, bad extension and invalid length");
var boot = info.ToArray(); boot[10] = 0xBA;
Check(d.Feed(FixSum(boot)).Single().IsBootloader, "BOOT");
var realtimeReply = d.Feed(realtime).Single();
var meter = realtimeReply.Samples.Single();
Check(meter is { Voltage: 5, Current: 0.25, Power: 1.25, Temperature: -0.5, OutputOn: true, Mode: OperatingMode.Cc, WorkSeconds: 3723 }
    && meter.CapacityAh == 197.121 && meter.EnergyWh == 394.5, "real-time units");
// Real hardware captures report a capability maximum above 30 V (32.110 V); commands stay capped at 30 V.
var validHighMax = realtimeReply with { MaxMillivolts = 32110, SetMilliamps = 1000 };
Check(Dp200Edit.ValidCachedAutomationSnapshot(validHighMax)
    && !Dp200Edit.ValidCachedAutomationSnapshot(validHighMax with { ProtectionCode = 8 }),
    "capability max above 30 V remains valid while unknown protection stays rejected");
var wave = FixSum([0xDF, 1, 1, 0x0A, 103, .. Enumerable.Range(0, 20).SelectMany(i => new byte[]{ (byte)i, 1, 0xFA, 0 }), .. realtime[5..^1], 0]);
for (int split = 0; split < wave.Length; split++)
{
    var protocol = new Dp200Protocol();
    Check(protocol.Feed(wave.AsSpan(0, split)).Count == 0, "premature reply");
    var reply = protocol.Feed(wave.AsSpan(split)).Single();
    Check(reply.Samples.Length == 20 && reply.Samples[0].Voltage == 0.256 && reply.Samples[19].Voltage == 0.275
        && reply.Samples[19].Current == 0.25 && reply.Meter is { Voltage: 5 }
        && reply.Samples[19].Timestamp - reply.Samples[0].Timestamp == TimeSpan.FromMilliseconds(380), "waveform split " + split);
}
foreach (var i in new[] {0, 1, 2, 3, 4, 5, 6})
{
    var wrong = info.ToArray(); wrong[i] ^= 0x20;
    Check(d.Feed(FixSum(wrong)).Count == 0, "invalid type/length " + i);
}
var damaged = wave.ToArray(); damaged[30] ^= 0x01;
Check(d.Feed([0xDF, 0xFF, .. damaged, .. info, .. realtime]).Select(x => x.Command).SequenceEqual(new byte[] { 0x10, 4 }), "resync + concatenated");
Check(d.Feed(Dp200Protocol.DeviceQuery()).Count == 0, "echo");
Console.WriteLine("PASS: synthetic identity, BOOT, meter, 109 splits, echo, invalid type/length/checksum, resync and coalescing");

TelemetryRingCheck.Run();
await ReplayCheck.RunAsync(args.Contains("--require-rust"), benchmark: false);
OutputCheck.Run();
await DeviceSettingsCheck.RunAsync(device);
await NativeSessionCheck.RunAsync();
await BleFeatureCheck.RunAsync();
await StartupScanCheck.RunAsync();
if (args.Contains("--protocol-only")) return;
await StateCheck.RunAsync(device, new Dp200Protocol().Feed(wave).Single());
