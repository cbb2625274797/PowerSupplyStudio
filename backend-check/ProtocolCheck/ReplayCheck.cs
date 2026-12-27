using System.Diagnostics;
using System.Text;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

internal static class ReplayCheck
{
    private static TelemetrySample Sample(int index)
    {
        var v = index % 30001 / 1000d;
        var i = index % 10001 / 1000d;
        return new TelemetrySample(DateTimeOffset.UnixEpoch.AddTicks(index * 100_001L), v, i, v * i,
            -3.4, index / 3.6e9, index / 1e8, (index & 1) != 0, (OperatingMode)(index % 4));
    }

    internal static async Task RunAsync(bool requireRust, bool benchmark)
    {
        var native = ReplayRow.NativeAvailable;
        if (requireRust && !native) throw new InvalidDataException("Rust decoder required but not loaded");
        var dir = Directory.CreateTempSubdirectory("pss-replay-check-");
        try
        {
            for (var i = 0; i < 4096; i++)
            {
                var point = Sample(i);
                var line = CsvTelemetryRecorder.FormatSample(point);
                if (!ReplayRow.TryParse(line, false, out var managed) || managed != point
                    || !ReplayRow.TryParse(line, native, out var selected) || selected != managed)
                    throw new InvalidDataException($"CSV fast path mismatch at sample {i}");
            }
            var extremes = Sample(7) with { Voltage = double.Epsilon, Current = -0.0, Power = double.MaxValue,
                Temperature = -1.25e-300, EnergyWh = 1.2345678901234567, CapacityAh = 1e100 };
            if (!ReplayRow.TryParse(CsvTelemetryRecorder.FormatSample(extremes), native, out var extremeResult)
                || extremeResult != extremes || !double.IsNegative(extremeResult.Current))
                throw new InvalidDataException("CSV signed zero, exponents and subnormal values");
            var path = Path.Combine(dir.FullName, "recording.csv");
            var canonical = CsvTelemetryRecorder.FormatSample(Sample(1));
            var quoted = canonical.Replace(",true,Cv", ",\"true\",\"Cv\"");
            var invalid = canonical.Replace(",0.001,", ",NaN,");
            await File.WriteAllLinesAsync(path, [CsvTelemetryRecorder.Header, canonical, quoted, invalid,
                "", "bad,row", CsvTelemetryRecorder.FormatSample(Sample(2))], Encoding.UTF8);
            await using var player = await CsvTelemetryPlayer.LoadAsync(path);
            if (player.SkippedRows != 2 || !player.CopySamples().SequenceEqual([Sample(1), Sample(1), Sample(2)]))
                throw new InvalidDataException("CSV compatibility fallback changed row order or invalid row handling");
            var reordered = Path.Combine(dir.FullName, "reordered.csv");
            var header = CsvTelemetryRecorder.Header.Replace("voltage_V,current_A", "current_A,voltage_V");
            var lineWithSwappedLabels = CsvTelemetryRecorder.FormatSample(Sample(10001));
            await File.WriteAllLinesAsync(reordered, [header, lineWithSwappedLabels], Encoding.Unicode);
            await using var compatibility = await CsvTelemetryPlayer.LoadAsync(reordered);
            var swapped = compatibility.CopySamples().Single();
            if (swapped.Voltage != 0 || swapped.Current != 10.001) throw new InvalidDataException("Reordered UTF-16 CSV");
            using var cancel = new CancellationTokenSource();
            cancel.Cancel();
            try
            {
                await CsvTelemetryPlayer.LoadAsync(path, cancel.Token);
                throw new InvalidDataException("Ignored cancellation");
            }
            catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
            Console.WriteLine($"PASS: CSV round-trip, quoted rows, bad rows, cancellation; Rust={native}");
            if (benchmark) await MeasureAsync(path);
        }
        finally { dir.Delete(true); }
    }

    private static async Task MeasureAsync(string path)
    {
        const int rows = 100_000;
        var legacy = Path.ChangeExtension(path, ".quoted.csv");
        using (var a = new StreamWriter(path))
        using (var b = new StreamWriter(legacy))
        {
            a.WriteLine(CsvTelemetryRecorder.Header);
            // Quoting only the header forces the compatibility path for exactly the same data.
            b.WriteLine(CsvTelemetryRecorder.Header.Replace("timestamp_utc", "\"timestamp_utc\""));
            for (var i = 0; i < rows; i++)
            {
                var line = CsvTelemetryRecorder.FormatSample(Sample(i));
                a.WriteLine(line);
                b.WriteLine(line);
            }
        }
        var timings = new[] { new List<double>(), new List<double>() };
        for (var pass = 0; pass < 7; pass++)
        {
            for (var i = 0; i < 2; i++)
            {
                var variant = (i + pass) % 2;
                var start = Stopwatch.GetTimestamp();
                await using var result = await CsvTelemetryPlayer.LoadAsync(variant == 0 ? legacy : path);
                var elapsed = Stopwatch.GetElapsedTime(start);
                if (result.SampleCount != rows || result.SkippedRows != 0) throw new InvalidDataException("Benchmark data loss");
                if (pass >= 2) timings[variant].Add(elapsed.TotalMilliseconds);
            }
        }
        Console.WriteLine($"CSV {rows} rows, median of 5 loads: compatibility {timings[0].Order().ElementAt(2):F1} ms, " +
            $"{(ReplayRow.NativeAvailable ? "Rust" : "managed")} {timings[1].Order().ElementAt(2):F1} ms");
    }
}
