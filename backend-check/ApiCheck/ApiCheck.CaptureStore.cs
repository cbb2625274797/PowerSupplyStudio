using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

internal static partial class Program
{
    private static async Task CaptureStoreChecks(string directory)
    {
        var root = Path.Combine(directory, "capture-store-checks-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var captureDirectory = Path.Combine(root, "captures");
            var store = new TelemetryCaptureStore(captureDirectory);
            var triggeredAt = new DateTimeOffset(2025, 3, 4, 5, 6, 7, TimeSpan.FromHours(5)).AddTicks(1234);
            var samples = new[]
            {
                new TelemetrySample(triggeredAt.AddMilliseconds(-2), 1.25, 0.5, 0.625, 22.5, 0.01, 0.02, true, OperatingMode.Cv),
                new TelemetrySample(triggeredAt, 1.5, 0.5, 0.75, 22.6, 0.011, 0.021, true, OperatingMode.Cv),
                new TelemetrySample(triggeredAt.AddMilliseconds(2), 1.75, 0.5, 0.875, 22.7, 0.012, 0.022, true, OperatingMode.Cv)
            };
            var rules = new CaptureRuleSet(CaptureMatchMode.Any,
                [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThanOrEqual, 1.5)],
                2, 4, false, true);
            var capture = new TelemetryCapture(Guid.NewGuid(), "offline-session", "synthetic trigger", triggeredAt,
                samples[^1].Timestamp)
            {
                TriggerIndex = samples.Length,
                PreTriggerComplete = true,
                PostTriggerComplete = true,
                Samples = samples,
                Configuration = rules,
                SourceKind = "simulation"
            };

            var writers = Enumerable.Range(0, 8)
                .Select(_ => new TelemetryCaptureStore(captureDirectory).SaveAsync(capture));
            var savedNames = await Task.WhenAll(writers);
            Check(savedNames.Distinct(StringComparer.Ordinal).Count() == 1, "concurrent duplicate saves return one filename");
            var csvName = savedNames[0];
            var csvPath = Path.Combine(captureDirectory, csvName);
            var jsonPath = Path.ChangeExtension(csvPath, ".json");
            Check(File.Exists(csvPath) && File.Exists(jsonPath)
                && Directory.EnumerateFiles(captureDirectory, "*.tmp", SearchOption.TopDirectoryOnly).Count() == 0,
                "CSV-first metadata commit leaves a complete pair and no temporary files");
            var originalCsv = await File.ReadAllBytesAsync(csvPath);
            var originalJson = await File.ReadAllTextAsync(jsonPath);
            Check(await store.SaveAsync(capture) == csvName, "same capture save is idempotent");

            var conflicting = capture with
            {
                Reason = "different record with the same ID",
                Samples = [samples[0] with { Voltage = 9.5 }, samples[1], samples[2]]
            };
            var conflictRejected = false;
            try { await store.SaveAsync(conflicting); }
            catch (IOException) { conflictRejected = true; }
            var conflictingCsv = await File.ReadAllBytesAsync(csvPath);
            var conflictingJson = await File.ReadAllTextAsync(jsonPath);
            Check(conflictRejected && originalCsv.SequenceEqual(conflictingCsv)
                && originalJson == conflictingJson,
                "conflicting duplicate cannot overwrite or delete the earlier archive");

            var loaded = await store.LoadAsync(capture.Id);
            Check(loaded is not null && loaded.Samples.SequenceEqual(samples)
                && loaded.TriggeredAt.EqualsExact(triggeredAt)
                && loaded.CompletedAt!.Value.EqualsExact(capture.CompletedAt!.Value)
                && loaded.Samples.Select(sample => sample.Timestamp.ToUniversalTime())
                    .SequenceEqual(samples.Select(sample => sample.Timestamp.ToUniversalTime()))
                && loaded.Configuration is not null
                && JsonSerializer.Serialize(loaded.Configuration) == JsonSerializer.Serialize(rules)
                && loaded.SourceKind == "simulation"
                && loaded.TriggerIndex == samples.Length,
                "metadata, trigger boundary, configuration and sample timestamps round-trip");

            var replayed = new List<TelemetrySample>();
            await using (var player = await CsvTelemetryPlayer.LoadAsync(csvPath))
            {
                player.TelemetryReceived += replayed.Add;
                player.Start();
                await player.Completion.WaitAsync(TimeSpan.FromSeconds(2));
            }
            Check(replayed.SequenceEqual(samples), "saved CSV remains playable by the ordinary replay reader");

            var zeroSample = new TelemetryCapture(Guid.NewGuid(), "offline-session", "single-point event",
                triggeredAt.AddMinutes(1), triggeredAt)
            {
                TriggerIndex = 0,
                PreTriggerComplete = false,
                PostTriggerComplete = false,
                IncompleteReason = "no waveform samples",
                Samples = [],
                Configuration = rules,
                SourceKind = "hardware"
            };
            var eventName = await store.SaveAsync(zeroSample);
            Check(await store.SaveAsync(zeroSample) == eventName, "same metadata-only event save is idempotent");
            var eventJsonPath = Path.Combine(captureDirectory, eventName);
            using (var metadata = JsonDocument.Parse(await File.ReadAllTextAsync(eventJsonPath)))
                Check(Path.GetExtension(eventName) == ".json"
                    && metadata.RootElement.GetProperty("csvFileName").ValueKind == JsonValueKind.Null,
                    "sample-free event is represented by metadata alone");
            var loadedEvent = await store.LoadAsync(zeroSample.Id);
            Check(loadedEvent is not null && loadedEvent.Samples.Length == 0
                && loadedEvent.IncompleteReason == zeroSample.IncompleteReason,
                "metadata-only event loads without inventing samples");

            for (var index = 0; index < 33; index++)
            {
                var eventCapture = new TelemetryCapture(Guid.NewGuid(), "offline-session", "retention boundary",
                    triggeredAt.AddHours(1).AddMinutes(index), null)
                {
                    TriggerIndex = 0,
                    PreTriggerComplete = false,
                    PostTriggerComplete = false,
                    Configuration = rules,
                    SourceKind = "hardware",
                    Samples = []
                };
                await store.SaveAsync(eventCapture);
            }
            var recent = await store.LoadRecentAsync();
            Check(recent.Count == 32 && recent.Sum(item => item.Samples.Length) <= 500_000,
                "recent load caps metadata-only captures at 32 and enforces the sample budget");

            var originalMetadata = await File.ReadAllTextAsync(jsonPath);
            var tampered = JsonNode.Parse(originalMetadata)!;
            tampered["csvFileName"] = "../outside.csv";
            var outsidePath = Path.Combine(root, "outside.csv");
            await File.WriteAllTextAsync(outsidePath, "do-not-read");
            await File.WriteAllTextAsync(jsonPath, tampered.ToJsonString());
            Check(await store.LoadAsync(capture.Id) is null
                && await File.ReadAllTextAsync(outsidePath) == "do-not-read",
                "metadata path traversal is rejected without reading an external file");
            await File.WriteAllTextAsync(jsonPath, originalMetadata);

            await File.WriteAllTextAsync(csvPath, CsvTelemetryRecorder.Header + Environment.NewLine + "corrupt,row");
            Check(await store.LoadAsync(capture.Id) is null
                && !(await store.LoadRecentAsync()).Any(item => item.Id == capture.Id),
                "corrupt CSV is excluded from single and recent loads");
            await File.WriteAllBytesAsync(csvPath, originalCsv);

            await File.WriteAllTextAsync(jsonPath, "{\"broken\":");
            Check(await store.LoadAsync(capture.Id) is null
                && !(await store.LoadRecentAsync()).Any(item => item.Id == capture.Id),
                "corrupt metadata is skipped by single and recent loads");
            await using (var oversizedMetadata = new FileStream(jsonPath, FileMode.Create, FileAccess.Write, FileShare.None))
                oversizedMetadata.SetLength(64 * 1024 + 1);
            Check(await store.LoadAsync(capture.Id) is null, "oversized metadata is rejected without deserialization");
            await File.WriteAllTextAsync(jsonPath, originalMetadata);

            tampered = JsonNode.Parse(originalMetadata)!;
            tampered["id"] = Guid.NewGuid().ToString();
            await File.WriteAllTextAsync(jsonPath, tampered.ToJsonString());
            Check(await store.LoadAsync(capture.Id) is null,
                "metadata ID must match the filename stem");
            await File.WriteAllTextAsync(jsonPath, originalMetadata);

            tampered = JsonNode.Parse(originalMetadata)!;
            tampered.AsObject().Remove("configuration");
            await File.WriteAllTextAsync(jsonPath, tampered.ToJsonString());
            Check(await store.LoadAsync(capture.Id) is null, "capture configuration is required in metadata");
            tampered = JsonNode.Parse(originalMetadata)!;
            tampered.AsObject().Remove("sourceKind");
            await File.WriteAllTextAsync(jsonPath, tampered.ToJsonString());
            Check(await store.LoadAsync(capture.Id) is null, "capture source kind is required in metadata");
            tampered = JsonNode.Parse(originalMetadata)!;
            tampered["sampleCount"] = 500_001;
            await File.WriteAllTextAsync(jsonPath, tampered.ToJsonString());
            Check(await store.LoadAsync(capture.Id) is null,
                "oversized sample-count metadata is rejected before sample allocation");
            await File.WriteAllTextAsync(jsonPath, originalMetadata);

            var isolatedId = Guid.NewGuid();
            var isolatedTime = triggeredAt.AddMinutes(2);
            var isolated = capture with
            {
                Id = isolatedId, TriggeredAt = isolatedTime, TriggerIndex = 1, Samples = [samples[1]]
            };
            var orphanCsv = Path.Combine(captureDirectory,
                $"capture_{isolatedTime.UtcDateTime:yyyyMMdd_HHmmss_fff}_{isolatedId:N}.csv");
            var orphanBytes = System.Text.Encoding.UTF8.GetBytes("pre-existing unrelated data");
            await File.WriteAllBytesAsync(orphanCsv, orphanBytes);
            var orphanRejected = false;
            try { await store.SaveAsync(isolated); }
            catch (IOException) { orphanRejected = true; }
            var orphanCsvContent = await File.ReadAllBytesAsync(orphanCsv);
            Check(orphanRejected && orphanBytes.SequenceEqual(orphanCsvContent),
                "failed save never deletes an existing orphan CSV");

            var invalidTime = capture with { Id = Guid.NewGuid(), TriggeredAt = DateTimeOffset.MinValue };
            var invalidTimeRejected = false;
            try { await store.SaveAsync(invalidTime); }
            catch (InvalidDataException) { invalidTimeRejected = true; }
            Check(invalidTimeRejected, "invalid capture times are rejected before filesystem publication");
            using (var cancelled = new CancellationTokenSource())
            {
                cancelled.Cancel();
                var cancellationObserved = false;
                try { await store.SaveAsync(capture with { Id = Guid.NewGuid() }, cancelled.Token); }
                catch (OperationCanceledException) { cancellationObserved = true; }
                Check(cancellationObserved, "save honors cancellation before starting I/O");
            }

            var zeroTrigger = capture with { Id = Guid.NewGuid(), TriggerIndex = 0, Samples = [samples[1]] };
            var singleSampleName = await store.SaveAsync(zeroTrigger);
            var singleSampleLoaded = await store.LoadAsync(zeroTrigger.Id);
            Check(Path.GetExtension(singleSampleName) == ".csv" && singleSampleLoaded is not null
                && singleSampleLoaded.Samples.Length == 1 && singleSampleLoaded.TriggerIndex == 0
                && singleSampleLoaded.Samples[0].Timestamp.ToUniversalTime()
                    .EqualsExact(samples[1].Timestamp.ToUniversalTime()),
                "one-sample captures and the trigger boundary before the first sample round-trip");
            Pass("capture store concurrent/idempotent saves, preserved data, strict loads, metadata-only events and replay");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }
}
