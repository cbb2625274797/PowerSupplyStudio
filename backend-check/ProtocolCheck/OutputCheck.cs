using System.Buffers.Binary;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

internal static class OutputCheck
{
    private const int StatusLength = 23;
    private const int WavePointCount = 20;

    internal static void Run()
    {
        CheckFrame(Dp200Protocol.WaveformQuery(10), "AF01010A012123", "10 Hz waveform query");
        CheckFrame(Dp200Protocol.WaveformQuery(50), "AF01010A014103", "50 Hz waveform query");
        CheckFrame(Dp200Protocol.WaveformQuery(100), "AF01010A0161E3", "100 Hz waveform query");
        CheckFrame(Dp200Protocol.WaveformQuery(), "AF01010A014103", "default waveform query");
        CheckFrame(Dp200Protocol.MeterQuery(), "AF010104010149", "meter query");
        CheckFrame(Dp200Protocol.BasicOutput(true, 12_345, 6_789),
            "AF0101030601003930851A3D", "enabled output payload");
        CheckFrame(Dp200Protocol.BasicOutput(false, 12_345, 6_789),
            "AF0101030600003930851A3E", "disabled output payload");
        CheckFrame(Dp200Protocol.BasicOutput(false, 0, 0),
            "AF0101030600000000000046", "minimum output values");
        CheckFrame(Dp200Protocol.BasicOutput(false, 0, 0, clearCapacity: true),
            "AF0101030600010000000045", "explicit statistics clear flag");
        CheckFrame(Dp200Protocol.BasicOutput(true, 30_000, 10_000),
            "AF0101030601003075102769", "maximum output values");

        ExpectOutOfRange(() => Dp200Protocol.BasicOutput(true, -1, 0), "negative voltage");
        ExpectOutOfRange(() => Dp200Protocol.BasicOutput(true, 30_001, 0), "voltage above maximum");
        ExpectOutOfRange(() => Dp200Protocol.BasicOutput(true, 0, -1), "negative current");
        ExpectOutOfRange(() => Dp200Protocol.BasicOutput(true, 0, 10_001), "current above maximum");
        ExpectOutOfRange(() => Dp200Protocol.WaveformQuery(25), "unsupported waveform rate");
        ExpectOutOfRange(() => _ = new Dp200Protocol(25), "unsupported decoder rate");

        var successAck = new Dp200Protocol().Feed(BuildReply(0x03, [0x00])).Single();
        Check(successAck.Command == 0x03 && successAck.AckStatus == 0x00 && successAck.Samples.Length == 0,
            "successful ACK");
        var errorAck = new Dp200Protocol().Feed(BuildReply(0x03, [0xA5])).Single();
        Check(errorAck.Command == 0x03 && errorAck.AckStatus == 0xA5 && errorAck.Samples.Length == 0,
            "nonzero ACK preserved");
        var badAckFrame = BuildReply(0x03, [0xA5]);
        badAckFrame[^1] ^= 0x80;
        Check(new Dp200Protocol().Feed(badAckFrame).Count == 0, "bad ACK checksum rejected");
        var ackRecovery = new Dp200Protocol().Feed([.. badAckFrame, .. BuildReply(0x03, [0xA5])]);
        Check(ackRecovery.Count == 1 && ackRecovery[0].AckStatus == 0xA5, "ACK checksum resynchronization");
        Check(new Dp200Protocol().Feed(BuildReply(0x03, [])).Count == 0, "empty ACK rejected");
        Check(new Dp200Protocol().Feed(BuildReply(0x03, [0x00, 0x01])).Count == 0, "multi-byte ACK rejected");

        var waveform = BuildWaveReply(outputOn: true);
        foreach (var (rateHz, expectedMilliseconds) in new[] { (10, 100), (50, 20), (100, 10) })
        {
            var reply = new Dp200Protocol(rateHz).Feed(waveform).Single();
            CheckWaveReply(reply, outputOn: true, rateHz, expectedMilliseconds);
        }

        var offReply = new Dp200Protocol(50).Feed(BuildWaveReply(outputOn: false)).Single();
        CheckWaveReply(offReply, outputOn: false, rateHz: 50, expectedMilliseconds: 20);

        var meter = new Dp200Protocol(50).Feed(BuildReply(0x04, BuildStatus(outputOn: true))).Single();
        Check(meter.Command == 0x04 && meter.Samples.Length == 1 && meter.Samples[0].OutputOn,
            "meter reply is a single point");
        CheckStatusValues(meter);

        // A synthetic 0x04 single point must not change the following 0x0A waveform clock.
        var afterMeter = new Dp200Protocol(50);
        var meterBeforeWave = afterMeter.Feed(BuildReply(0x04, BuildStatus(outputOn: true))).Single();
        Check(meterBeforeWave.Samples.Length == 1, "meter before waveform");
        var waveformAfterMeter = afterMeter.Feed(waveform).Single();
        CheckWaveSpan(waveformAfterMeter, 50, 20);

        Console.WriteLine("PASS: output requests, range rejection, ACK status, on/off status, meter values and waveform rates/timebase");
    }

    private static void CheckWaveReply(Dp200Reply reply, bool outputOn, int rateHz, int expectedMilliseconds)
    {
        Check(reply.Command == 0x0A && reply.Samples.Length == WavePointCount, $"{rateHz} Hz waveform point count");
        Check(reply.Samples.All(sample => sample.OutputOn == outputOn), $"{rateHz} Hz output state");
        Check(reply.AckStatus is null, $"{rateHz} Hz has no ACK status");
        CheckStatusValues(reply);
        CheckWaveSpan(reply, rateHz, expectedMilliseconds);
    }

    private static void CheckStatusValues(Dp200Reply reply)
    {
        Check(reply.SetMillivolts == 12_345, "status set millivolts at offset 3");
        Check(reply.SetMilliamps == 6_789, "status set milliamps at offset 5");
        Check(reply.MaxMillivolts == 30_000, "status max millivolts at offset 1");
    }

    private static void CheckWaveSpan(Dp200Reply reply, int rateHz, int expectedMilliseconds)
    {
        var samples = reply.Samples;
        Check(samples.Length == WavePointCount, $"{rateHz} Hz sample count for timebase");
        var span = (samples[^1].Timestamp - samples[0].Timestamp).TotalMilliseconds;
        var expected = (WavePointCount - 1) * expectedMilliseconds;
        Check(Math.Abs(span - expected) <= 2, $"{rateHz} Hz waveform span: expected {expected} ms, got {span:F3} ms");
        for (var index = 1; index < samples.Length; index++)
        {
            var interval = (samples[index].Timestamp - samples[index - 1].Timestamp).TotalMilliseconds;
            Check(interval > 0 && Math.Abs(interval - expectedMilliseconds) <= 2,
                $"{rateHz} Hz sample interval {index}: got {interval:F3} ms");
        }
    }

    private static byte[] BuildWaveReply(bool outputOn)
    {
        var payload = new byte[WavePointCount * 4 + StatusLength];
        for (var index = 0; index < WavePointCount; index++)
        {
            BinaryPrimitives.WriteUInt16LittleEndian(payload.AsSpan(index * 4), (ushort)(2_500 + index));
            BinaryPrimitives.WriteUInt16LittleEndian(payload.AsSpan(index * 4 + 2), (ushort)(100 + index));
        }

        BuildStatus(outputOn).CopyTo(payload, WavePointCount * 4);
        return BuildReply(0x0A, payload);
    }

    private static byte[] BuildStatus(bool outputOn)
    {
        var status = new byte[StatusLength];
        BinaryPrimitives.WriteUInt16LittleEndian(status.AsSpan(1), 30_000);
        BinaryPrimitives.WriteUInt16LittleEndian(status.AsSpan(3), 12_345);
        BinaryPrimitives.WriteUInt16LittleEndian(status.AsSpan(5), 6_789);
        status[0] = outputOn ? (byte)1 : (byte)0;
        BinaryPrimitives.WriteUInt16LittleEndian(status.AsSpan(7), 5_000);
        BinaryPrimitives.WriteUInt16LittleEndian(status.AsSpan(9), 250);
        BinaryPrimitives.WriteInt16LittleEndian(status.AsSpan(20), -5);
        status[22] = outputOn ? (byte)0x10 : (byte)0;
        return status;
    }

    // Build independently from the production encoder: DF 01 01, command, one-byte
    // payload length, payload, and the two's-complement additive checksum.
    private static byte[] BuildReply(byte command, ReadOnlySpan<byte> payload)
    {
        var frame = new byte[payload.Length + 6];
        frame[0] = 0xDF;
        frame[1] = 0x01;
        frame[2] = 0x01;
        frame[3] = command;
        frame[4] = checked((byte)payload.Length);
        payload.CopyTo(frame.AsSpan(5));
        var sum = 0;
        foreach (var value in frame.AsSpan(0, frame.Length - 1)) sum += value;
        frame[^1] = unchecked((byte)-sum);
        return frame;
    }

    private static void CheckFrame(byte[] actual, string expectedHex, string name) =>
        Check(Convert.ToHexString(actual) == expectedHex, $"{name}: expected {expectedHex}, got {Convert.ToHexString(actual)}");

    private static void ExpectOutOfRange(Action action, string name)
    {
        try
        {
            action();
        }
        catch (ArgumentOutOfRangeException)
        {
            return;
        }

        throw new InvalidDataException($"{name}: expected ArgumentOutOfRangeException");
    }

    private static void Check(bool condition, string name)
    {
        if (!condition) throw new InvalidDataException(name);
    }
}
