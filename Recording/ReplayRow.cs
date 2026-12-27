using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Recording;

// Only for replaying Studio's own fixed-column output. Anything else goes through
// the normal CSV reader. Capture archives keep their independent strict validator.
internal static class ReplayRow
{
    private const int TimestampLength = 33; // UTC DateTimeOffset in round-trip format

    [StructLayout(LayoutKind.Sequential)]
    private struct Fields
    {
        public double Voltage, Current, Power, Temperature, Energy, Capacity;
        public int Output, Mode;
    }

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate int DecodeFields(in ushort first, nuint length, out Fields fields);

    private static readonly Lazy<DecodeFields?> Native = new(LoadDecoder);
    internal static bool NativeAvailable => Native.Value is not null;

    private static DecodeFields? LoadDecoder()
    {
        if (!AppContext.TryGetSwitch("PowerSupplyStudio.RustReplay", out var enabled) || !enabled
            || !OperatingSystem.IsWindows() || RuntimeInformation.ProcessArchitecture != Architecture.X64
            || Environment.GetEnvironmentVariable("PSS_REPLAY_MANAGED") == "1") return null;
        // Never search the current directory or PATH for the optional module.
        var path = Path.Combine(AppContext.BaseDirectory, "pss_replay.dll");
        if (!NativeLibrary.TryLoad(path, out var library)) return null;
        if (NativeLibrary.TryGetExport(library, "pss_replay_fields_v1", out var function))
            return Marshal.GetDelegateForFunctionPointer<DecodeFields>(function);
        NativeLibrary.Free(library);
        return null;
    }

    internal static bool TryParse(ReadOnlySpan<char> line, bool useNative, out TelemetrySample sample)
    {
        sample = default;
        if (line.Length <= TimestampLength + 1 || line[TimestampLength] != ','
            || !line[..TimestampLength].EndsWith("+00:00", StringComparison.Ordinal)
            || !DateTimeOffset.TryParseExact(line[..TimestampLength], "O", CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var timestamp)) return false;

        var tail = line[(TimestampLength + 1)..];
        Fields fields;
        if (useNative && Native.Value is { } decode)
        {
            // A blittable by-ref pins the first UTF-16 unit for this synchronous call.
            var units = MemoryMarshal.Cast<char, ushort>(tail);
            if (decode(in MemoryMarshal.GetReference(units), (nuint)units.Length, out fields) != 1) return false;
        }
        else if (!TryParseManaged(tail, out fields)) return false;

        sample = new TelemetrySample(timestamp, fields.Voltage, fields.Current, fields.Power,
            fields.Temperature, fields.Energy, fields.Capacity, fields.Output != 0, (OperatingMode)fields.Mode);
        return true;
    }

    private static bool TryParseManaged(ReadOnlySpan<char> text, out Fields fields)
    {
        fields = default;
        Span<Range> cells = stackalloc Range[9];
        if (text.Split(cells, ',') != 8) return false;
        fields.Output = text[cells[6]] switch { "true" => 1, "false" => 0, _ => -1 };
        fields.Mode = text[cells[7]] switch { "Off" => 0, "Cv" => 1, "Cc" => 2, "Fault" => 3, _ => -1 };
        return fields.Output >= 0 && fields.Mode >= 0
            && Number(text[cells[0]], out fields.Voltage) && Number(text[cells[1]], out fields.Current)
            && Number(text[cells[2]], out fields.Power) && Number(text[cells[3]], out fields.Temperature)
            && Number(text[cells[4]], out fields.Energy) && Number(text[cells[5]], out fields.Capacity);
    }

    private static bool Number(ReadOnlySpan<char> text, out double value) =>
        double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value) && double.IsFinite(value);
}
