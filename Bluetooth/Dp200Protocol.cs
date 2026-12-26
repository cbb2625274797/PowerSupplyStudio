using System.Buffers.Binary;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Bluetooth;

public sealed record Dp200Reply(byte Command, DeviceInfo? Info, TelemetrySample[] Samples, bool IsBootloader)
{
    // The 20 high-rate points and the independent meter reading are distinct.
    public TelemetrySample? Meter { get; init; }
    public byte ProtectionCode { get; init; }
    internal Dp200DeviceSettings? DeviceSettings { get; init; }
    internal byte[]? PresetPage { get; init; }
    public byte? AckStatus { get; init; }
    public int SetMillivolts { get; init; }
    public int SetMilliamps { get; init; }
    public int MaxMillivolts { get; init; }
    public uint? ChannelState { get; init; }
    public Dp200DeviceDetails? Details { get; init; }
}

/// <summary>
/// One decoder per notification endpoint. Recovered from atk_dp200 1.0.6:
/// BuildFrame RVA 753920, ComputeChecksum 753F40, ProbeCandidate 75D49E,
/// ParseDeviceInfo 7570F0, ParseBleRealtimeAndWaveformData 757870.
/// Basic output: BuildBasicOutputPayload 756850, SendRequiredAsync at 752BAA.
/// </summary>
public sealed partial class Dp200Protocol
{
    private const ushort Model = 0x0101;
    private const int WaveCount = 20;
    private const int WaveBytes = WaveCount * 4;
    private const int StatusBytes = 23;
    private int _sampleMs;
    public Dp200Protocol(int rateHz = 50) => SetWaveRate(rateHz);
    public void SetWaveRate(int rateHz) => _sampleMs = rateHz is 10 or 50 or 100
        ? 1000 / rateHz : throw new ArgumentOutOfRangeException(nameof(rateHz));
    private readonly byte[] _buffer = new byte[6 + WaveBytes + StatusBytes];
    private int _count;
    private DateTimeOffset _lastSample;

    public static byte[] DeviceQuery() => Query(0x10, []);
    public static byte[] MeterQuery() => Query(0x04, [1]);
    public static byte[] WaveformQuery(int rateHz = 50) => Query(0x0A, [rateHz switch
    {
        10 => 0x21, 50 => 0x41, 100 => 0x61, _ => throw new ArgumentOutOfRangeException(nameof(rateHz))
    }]);

    public static byte[] BasicOutput(bool enabled, int millivolts, int milliamps, bool clearCapacity = false)
    {
        if (millivolts is < 0 or > 30000) throw new ArgumentOutOfRangeException(nameof(millivolts));
        if (milliamps is < 0 or > 10000) throw new ArgumentOutOfRangeException(nameof(milliamps));
        Span<byte> payload = stackalloc byte[6];
        payload[0] = enabled ? (byte)1 : (byte)0;
        payload[1] = clearCapacity ? (byte)1 : (byte)0; // Only an explicit statistics clear may set this bit.
        BinaryPrimitives.WriteUInt16LittleEndian(payload[2..], (ushort)millivolts);
        BinaryPrimitives.WriteUInt16LittleEndian(payload[4..], (ushort)milliamps);
        return Query(0x03, payload);
    }

    private static byte[] Query(byte command, ReadOnlySpan<byte> payload)
    {
        var frame = new byte[6 + payload.Length];
        frame[0] = 0xAF;
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(1), Model);
        frame[3] = command;
        frame[4] = (byte)payload.Length;
        payload.CopyTo(frame.AsSpan(5));
        frame[^1] = Checksum(frame.AsSpan(0, frame.Length - 1));
        return frame;
    }

    private static byte Checksum(ReadOnlySpan<byte> data)
    {
        int sum = 0;
        foreach (byte b in data) sum += b;
        return unchecked((byte)-sum);
    }

    public IReadOnlyList<Dp200Reply> Feed(ReadOnlySpan<byte> data)
    {
        List<Dp200Reply>? replies = null;
        lock (_buffer)
        {
            foreach (byte b in data)
            {
                if (_count == 0 && b != 0xDF) continue;
                _buffer[_count++] = b;
                while (_count >= 5)
                {
                    int length = _buffer[3] switch
                    {
                        // The physical DP200 returns one extra byte after the 21-byte identity.
                        // Count it in the checksum; never change offsets in the common prefix.
                        0x10 when _buffer[4] is 21 or 22 => _buffer[4],
                        0x03 or 0x07 or 0x21 => 1,
                        0x06 when _buffer[4] is 40 or 41 => _buffer[4],
                        0x20 => 5,
                        0x04 => StatusBytes,
                        0x0A => WaveBytes + StatusBytes,
                        _ => -1
                    };
                    if (_buffer[0] != 0xDF || U16(_buffer, 1) != Model || length != _buffer[4])
                    {
                        Consume(1);
                        continue;
                    }
                    if (_count < length + 6) break;
                    if (Checksum(_buffer.AsSpan(0, length + 6)) != 0)
                    {
                        Consume(1);
                        continue;
                    }
                    var reply = Parse(_buffer[3], _buffer.AsSpan(5, length));
                    if (reply is not null) (replies ??= []).Add(reply);
                    Consume(length + 6);
                }
            }
        }
        return replies is null ? Array.Empty<Dp200Reply>() : replies;
    }

    private void Consume(int consumed)
    {
        while (consumed < _count && _buffer[consumed] != 0xDF) consumed++;
        _count -= consumed;
        if (_count != 0) _buffer.AsSpan(consumed, _count).CopyTo(_buffer);
    }

    private Dp200Reply? Parse(byte command, ReadOnlySpan<byte> payload)
    {
        if (command is 0x03 or 0x07 or 0x21) return new(command, null, [], false) { AckStatus = payload[0] };
        if (command == 0x06) return new(command, null, [], false) { PresetPage = payload.ToArray() };
        if (command == 0x20) return new(command, null, [], false) { DeviceSettings = new(payload) };
        if (command == 0x10)
        {
            if (U16(payload, 0) != Model) return null;
            // Keep version bytes raw: the version-string query (02) is separate.
            var info = new DeviceInfo("DP200", $"0x{payload[3]:X2}", $"0x{payload[2]:X2}",
                Convert.ToHexString(payload.Slice(6, 12)), "BLE");
            var details = new Dp200DeviceDetails("DP200", U16(payload, 0), payload[2], payload[3],
                payload[4], payload[5],
                payload.Length >= 21 ? payload[18] : null,
                payload.Length >= 21 ? payload[19] : null,
                payload.Length >= 21 ? payload[20] : null,
                null, null, info.Serial, "BLE");
            return new(command, info, [], (payload[5] & 0xF0) == 0xB0) { Details = details };
        }

        // ParseRealtimeData (7572A0) consumes the flags byte BEFORE its LE words.
        var status = payload[^StatusBytes..];
        bool on = (status[0] & 1) != 0;
        byte protection = (byte)(status[22] >> 5);
        var mode = protection != 0 ? OperatingMode.Fault : !on ? OperatingMode.Off :
            (status[22] & 0x10) != 0 ? OperatingMode.Cc : OperatingMode.Cv;
        int count = command == 0x0A ? WaveCount : 1;
        var now = DateTimeOffset.UtcNow;
        var start = now.AddMilliseconds(-(count - 1) * _sampleMs);
        if (command == 0x0A && start <= _lastSample) start = _lastSample.AddMilliseconds(_sampleMs);
        // SDK 1.1.0: elapsed H/M/S bytes, unlike the adjacent little-endian U24 counters.
        uint workSeconds = status[11] * 3600u + status[12] * 60u + status[13];
        var meter = new TelemetrySample(now, U16(status, 7) / 1000d, U16(status, 9) / 1000d,
            U16(status, 7) * (double)U16(status, 9) / 1_000_000d,
            BinaryPrimitives.ReadInt16LittleEndian(status[20..]) / 10d,
            U24(status, 17) / 1000d, U24(status, 14) / 1000d, on, mode, workSeconds);
        var samples = new TelemetrySample[count];
        if (command == 0x04) samples[0] = meter;
        else
        {
            // A burst of BLE notifications must not compress the sampled time base.
            long step = TimeSpan.TicksPerMillisecond * _sampleMs;
            for (int i = 0; i < count; ++i)
            {
                double voltage = U16(payload, 4 * i) / 1000d;
                double current = U16(payload, 4 * i + 2) / 1000d;
                samples[i] = meter with { Timestamp = start.AddTicks(step * i), Voltage = voltage,
                    Current = current, Power = voltage * current };
            }
        }
        if (command == 0x0A) _lastSample = samples[^1].Timestamp;
        return new(command, null, samples, false)
        {
            Meter = meter, ProtectionCode = protection, MaxMillivolts = U16(status, 1),
            SetMillivolts = U16(status, 3), SetMilliamps = U16(status, 5)
        };
    }

    private static ushort U16(ReadOnlySpan<byte> data, int offset) =>
        BinaryPrimitives.ReadUInt16LittleEndian(data[offset..]);
    private static int U24(ReadOnlySpan<byte> data, int offset) => U16(data, offset) | data[offset + 2] << 16;
}
