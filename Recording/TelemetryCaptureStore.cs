using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Recording;

/// <summary>Stores triggered sample windows in the app's fixed captures directory.</summary>
public sealed class TelemetryCaptureStore
{
    private const int MaximumMetadataBytes = 64 * 1024;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = true,
        RespectRequiredConstructorParameters = true
    };
    // Also serializes separate store instances. FileMode.CreateNew / non-overwriting moves
    // remain the final protection against another process or an existing orphan archive.
    private static readonly SemaphoreSlim SaveGate = new(1, 1);
    private readonly string _directory;

    public TelemetryCaptureStore() : this(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PowerSupplyStudio", "captures")) { }

    internal TelemetryCaptureStore(string directory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(directory);
        _directory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
    }

    public string DirectoryPath => _directory;

    /// <returns>The CSV filename, or the JSON filename for a sample-free event.</returns>
    public Task<string> SaveAsync(TelemetryCapture capture, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(capture);
        return Task.Run(() => SaveCoreAsync(capture, cancellationToken), cancellationToken);
    }

    private async Task<string> SaveCoreAsync(TelemetryCapture capture, CancellationToken cancellationToken)
    {
        await SaveGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ValidateCapture(capture, cancellationToken);
            // Freeze the caller-owned collections before writing or comparing an existing archive.
            capture = capture with
            {
                Samples = capture.Samples.ToArray(),
                Configuration = capture.Configuration with { Conditions = capture.Configuration.Conditions.ToArray() }
            };
            ValidateCapture(capture, cancellationToken);
            EnsureDirectorySafe();
            Directory.CreateDirectory(_directory);
            EnsureDirectorySafe();

            var stem = CreateStem(capture.TriggeredAt, capture.Id);
            var csvName = capture.Samples.Length == 0 ? null : stem + ".csv";
            var jsonName = stem + ".json";
            var csvPath = Path.Combine(_directory, stem + ".csv");
            var jsonPath = Path.Combine(_directory, jsonName);
            if (capture.CsvFileName is not null
                && !StringComparer.Ordinal.Equals(capture.CsvFileName, csvName ?? jsonName))
                throw new InvalidDataException("捕获保存文件名无效，不接受外部路径。");

            foreach (var existing in Directory.EnumerateFiles(_directory, $"capture_*_{capture.Id:N}.*"))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!StringComparer.Ordinal.Equals(existing, csvPath) && !StringComparer.Ordinal.Equals(existing, jsonPath)
                    && Path.GetExtension(existing) is ".csv" or ".json")
                    throw new IOException("该捕获 ID 已有不同时间的归档，未创建重复记录。");
            }

            if (File.Exists(jsonPath) || File.Exists(csvPath) || Directory.Exists(jsonPath) || Directory.Exists(csvPath))
            {
                var existing = await TryLoadCoreAsync(jsonPath, TelemetryTriggerEngine.MaximumRetainedSamples,
                    cancellationToken).ConfigureAwait(false);
                if (existing is not null && CapturesEqual(existing, capture)) return csvName ?? jsonName;
                throw new IOException("捕获文件已存在且内容不同或不完整，未覆盖现有数据。");
            }

            var suffix = Guid.NewGuid().ToString("N");
            var csvTemporary = Path.Combine(_directory, $".{stem}.{suffix}.csv.tmp");
            var jsonTemporary = Path.Combine(_directory, $".{stem}.{suffix}.json.tmp");
            var csvTemporaryOwned = false;
            var jsonTemporaryOwned = false;
            var csvPublished = false;
            try
            {
                if (csvName is not null)
                {
                    await using var stream = new FileStream(csvTemporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                        32 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
                    csvTemporaryOwned = true;
                    await using var writer = new StreamWriter(stream, new UTF8Encoding(false), 32 * 1024, leaveOpen: true);
                    await writer.WriteLineAsync(CsvTelemetryRecorder.Header.AsMemory(), cancellationToken).ConfigureAwait(false);
                    foreach (var sample in capture.Samples)
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        await writer.WriteLineAsync(CsvTelemetryRecorder.FormatSample(sample).AsMemory(), cancellationToken)
                            .ConfigureAwait(false);
                    }
                    await writer.FlushAsync(cancellationToken).ConfigureAwait(false);
                    stream.Flush(flushToDisk: true);
                }

                var metadata = CaptureMetadata.From(capture, csvName);
                var json = JsonSerializer.SerializeToUtf8Bytes(metadata, JsonOptions);
                if (json.Length > MaximumMetadataBytes) throw new InvalidDataException("捕获元数据超出大小上限。");
                await using (var stream = new FileStream(jsonTemporary, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                    16 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan))
                {
                    jsonTemporaryOwned = true;
                    await stream.WriteAsync(json, cancellationToken).ConfigureAwait(false);
                    await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
                    stream.Flush(flushToDisk: true);
                }

                cancellationToken.ThrowIfCancellationRequested();
                if (csvName is not null)
                {
                    File.Move(csvTemporary, csvPath, overwrite: false);
                    csvTemporaryOwned = false;
                    csvPublished = true;
                }
                cancellationToken.ThrowIfCancellationRequested();
                // Metadata is the only visibility marker, and is always committed last.
                File.Move(jsonTemporary, jsonPath, overwrite: false);
                jsonTemporaryOwned = false;
                return csvName ?? jsonName;
            }
            catch
            {
                if (csvTemporaryOwned) TryDelete(csvTemporary);
                if (jsonTemporaryOwned) TryDelete(jsonTemporary);
                // Never delete a pre-existing CSV or one now referenced by a committed marker.
                if (csvPublished && !File.Exists(jsonPath)) TryDelete(csvPath);
                throw;
            }
        }
        finally { SaveGate.Release(); }
    }

    public Task<IReadOnlyList<TelemetryCapture>> LoadRecentAsync(int limit = 32,
        CancellationToken cancellationToken = default)
    {
        if (limit is < 1 or > TelemetryTriggerEngine.MaximumRetainedCaptures)
            throw new ArgumentOutOfRangeException(nameof(limit));
        return Task.Run<IReadOnlyList<TelemetryCapture>>(async () =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            EnsureDirectorySafe();
            if (!Directory.Exists(_directory)) return [];
            var results = new List<TelemetryCapture>(limit);
            var remainingSamples = TelemetryTriggerEngine.MaximumRetainedSamples;
            foreach (var path in RecentMetadataPaths(limit, cancellationToken))
            {
                var capture = await TryLoadCoreAsync(path, remainingSamples, cancellationToken).ConfigureAwait(false);
                if (capture is null) continue;
                results.Add(capture);
                remainingSamples -= capture.Samples.Length;
            }
            return results;
        }, cancellationToken);
    }

    public Task<TelemetryCapture?> LoadAsync(Guid id, CancellationToken cancellationToken = default) => Task.Run(async () =>
    {
        cancellationToken.ThrowIfCancellationRequested();
        EnsureDirectorySafe();
        if (id == Guid.Empty || !Directory.Exists(_directory)) return null;
        foreach (var path in Directory.EnumerateFiles(_directory, $"capture_*_{id:N}.json"))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var capture = await TryLoadCoreAsync(path, TelemetryTriggerEngine.MaximumRetainedSamples,
                cancellationToken).ConfigureAwait(false);
            if (capture?.Id == id) return capture;
        }
        return null;
    }, cancellationToken);

    // Keep only the newest requested candidates rather than sorting every filename in memory.
    private IEnumerable<string> RecentMetadataPaths(int limit, CancellationToken cancellationToken)
    {
        var candidates = new List<(string Path, DateTime Modified)>(limit);
        foreach (var path in Directory.EnumerateFiles(_directory, "capture_*.json"))
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                var modified = File.GetLastWriteTimeUtc(path);
                var index = candidates.FindIndex(item => item.Modified < modified
                    || item.Modified == modified && StringComparer.Ordinal.Compare(item.Path, path) < 0);
                if (index < 0) index = candidates.Count;
                if (index >= limit) continue;
                candidates.Insert(index, (path, modified));
                if (candidates.Count > limit) candidates.RemoveAt(limit);
            }
            catch (IOException) { /* A disappearing file is not a candidate. */ }
            catch (UnauthorizedAccessException) { }
        }
        return candidates.Select(item => item.Path);
    }

    private async Task<TelemetryCapture?> TryLoadCoreAsync(string path, int maximumSamples, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            if (!IsRegularFile(path)) return null;
            await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read,
                16 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
            if (stream.Length is <= 0 or > MaximumMetadataBytes) return null;
            var metadata = await JsonSerializer.DeserializeAsync<CaptureMetadata>(stream, JsonOptions, cancellationToken)
                .ConfigureAwait(false);
            if (metadata is null || metadata.SampleCount < 0 || metadata.SampleCount > maximumSamples
                || !StringComparer.Ordinal.Equals(Path.GetFileName(path), CreateStem(metadata.TriggeredAt, metadata.Id) + ".json"))
                return null;
            var csvName = metadata.SampleCount == 0 ? null : Path.GetFileNameWithoutExtension(path) + ".csv";
            if (!StringComparer.Ordinal.Equals(metadata.CsvFileName, csvName)) return null;
            // Reject invalid rules, source and metadata timestamps before allocating a sample array.
            ValidateCapture(metadata.ToCapture([]) with { TriggerIndex = 0 }, cancellationToken);
            if (metadata.TriggerIndex < 0 || metadata.TriggerIndex > metadata.SampleCount) return null;

            TelemetrySample[] samples = csvName is null ? [] : await CsvTelemetryPlayer.LoadCaptureSamplesAsync(
                Path.Combine(_directory, csvName), metadata.SampleCount, maximumSamples, cancellationToken).ConfigureAwait(false);
            var capture = metadata.ToCapture(samples);
            ValidateCapture(capture, cancellationToken);
            return capture;
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception exception) when (exception is IOException or InvalidDataException or UnauthorizedAccessException
            or JsonException or ArgumentException or InvalidOperationException)
        {
            return null;
        }
    }

    private void EnsureDirectorySafe()
    {
        for (var directory = new DirectoryInfo(_directory); directory is not null; directory = directory.Parent)
        {
            if (directory.Exists && (directory.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("捕获目录不能经过符号链接或目录联接。");
        }
    }

    private static void ValidateCapture(TelemetryCapture capture, CancellationToken cancellationToken)
    {
        if (capture.Id == Guid.Empty || string.IsNullOrWhiteSpace(capture.SessionId) || capture.SessionId.Length > 512
            || string.IsNullOrWhiteSpace(capture.Reason) || capture.Reason.Length > 4096
            || capture.IncompleteReason?.Length > 4096
            || capture.Samples is null || capture.Samples.Length > TelemetryTriggerEngine.MaximumRetainedSamples
            || capture.TriggerIndex < 0 || capture.TriggerIndex > capture.Samples.Length
            || capture.SourceKind is not ("hardware" or "simulation" or "replay") || capture.Configuration is null
            || !IsValidTime(capture.TriggeredAt)
            || capture.CompletedAt is { } completed && !IsValidTime(completed))
            throw new InvalidDataException("捕获元数据、时间或样本数量无效。");
        try { capture.Configuration.Validate(); }
        catch (ArgumentException exception) { throw new InvalidDataException("捕获配置无效。", exception); }
        DateTimeOffset? previous = null;
        foreach (var sample in capture.Samples)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!IsValidTime(sample.Timestamp) || previous.HasValue && sample.Timestamp < previous.Value
                || capture.CompletedAt.HasValue && sample.Timestamp > capture.CompletedAt.Value
                || !double.IsFinite(sample.Voltage) || !double.IsFinite(sample.Current) || !double.IsFinite(sample.Power)
                || !double.IsFinite(sample.Temperature) || !double.IsFinite(sample.EnergyWh) || !double.IsFinite(sample.CapacityAh)
                || !Enum.IsDefined(sample.Mode))
                throw new InvalidDataException("捕获包含无效时间、乱序时间或无效遥测值。");
            previous = sample.Timestamp;
        }
    }

    private static bool IsValidTime(DateTimeOffset timestamp) =>
        timestamp > DateTimeOffset.MinValue && timestamp < DateTimeOffset.MaxValue;

    private static string CreateStem(DateTimeOffset triggeredAt, Guid id) =>
        "capture_" + triggeredAt.UtcDateTime.ToString("yyyyMMdd_HHmmss_fff", CultureInfo.InvariantCulture) + "_" + id.ToString("N");

    private static bool CapturesEqual(TelemetryCapture left, TelemetryCapture right) =>
        left.Id == right.Id && left.SessionId == right.SessionId && left.Reason == right.Reason
        && left.TriggeredAt.EqualsExact(right.TriggeredAt)
        && left.CompletedAt.HasValue == right.CompletedAt.HasValue
        && (!left.CompletedAt.HasValue || left.CompletedAt.Value.EqualsExact(right.CompletedAt!.Value))
        && left.TriggerIndex == right.TriggerIndex && left.PreTriggerComplete == right.PreTriggerComplete
        && left.PostTriggerComplete == right.PostTriggerComplete && left.IncompleteReason == right.IncompleteReason
        && left.SourceKind == right.SourceKind && left.Samples.SequenceEqual(right.Samples)
        && JsonSerializer.Serialize(left.Configuration, JsonOptions) == JsonSerializer.Serialize(right.Configuration, JsonOptions);

    private static bool IsRegularFile(string path) =>
        File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0;

    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    private sealed record CaptureMetadata(Guid Id, string SessionId, string Reason, DateTimeOffset TriggeredAt,
        DateTimeOffset? CompletedAt, int TriggerIndex, bool PreTriggerComplete, bool PostTriggerComplete,
        string? IncompleteReason, string? CsvFileName, int SampleCount, CaptureRuleSet Configuration, string SourceKind)
    {
        internal static CaptureMetadata From(TelemetryCapture capture, string? csvFileName) =>
            new(capture.Id, capture.SessionId, capture.Reason, capture.TriggeredAt, capture.CompletedAt,
                capture.TriggerIndex, capture.PreTriggerComplete, capture.PostTriggerComplete, capture.IncompleteReason,
                csvFileName, capture.Samples.Length, capture.Configuration, capture.SourceKind);

        internal TelemetryCapture ToCapture(TelemetrySample[] samples) =>
            new(Id, SessionId, Reason, TriggeredAt, CompletedAt)
            {
                TriggerIndex = TriggerIndex,
                PreTriggerComplete = PreTriggerComplete,
                PostTriggerComplete = PostTriggerComplete,
                IncompleteReason = IncompleteReason,
                CsvFileName = CsvFileName,
                Samples = samples,
                Configuration = Configuration,
                SourceKind = SourceKind
            };
    }
}
