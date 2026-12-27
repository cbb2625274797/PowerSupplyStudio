using System.Globalization;
using System.IO;
using System.Runtime.CompilerServices;
using System.Text;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Recording;

/// <summary>Buffered, bounded CSV writer for telemetry samples.</summary>
public sealed class CsvTelemetryRecorder : IAsyncDisposable
{
    internal const string Header = "timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode";
    private const int MaximumQueuedSamples = 8192;
    private readonly object _gate = new();
    private readonly Queue<TelemetrySample> _queue = new();
    private readonly SemaphoreSlim _signal = new(0, 1);
    private readonly SemaphoreSlim _lifecycle = new(1, 1);

    private Task? _worker;
    private string? _recordingPath;
    private bool _accepting;
    private bool _starting;
    private bool _stopRequested;
    private long _droppedSamples;
    private Exception? _workerError;
    private int _disposed;

    public string? RecordingPath
    {
        get
        {
            lock (_gate)
            {
                return _recordingPath;
            }
        }
    }

    public bool IsRecording
    {
        get
        {
            lock (_gate)
            {
                return _accepting;
            }
        }
    }

    public Task Completion
    {
        get
        {
            lock (_gate)
            {
                return _worker ?? Task.CompletedTask;
            }
        }
    }

    public long DroppedSamples => Interlocked.Read(ref _droppedSamples);

    public event Action<string>? Error;

    public async Task<string> StartAsync(string? path = null, CancellationToken cancellationToken = default)
    {
        await _lifecycle.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            return await StartCoreAsync(path, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    private async Task<string> StartCoreAsync(string? path, CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        lock (_gate)
        {
            if (_accepting || _starting || _worker is not null)
            {
                throw new InvalidOperationException("录制已在运行或正在启动。");
            }

            _starting = true;
        }

        StreamWriter? writer = null;
        try
        {
            var destination = string.IsNullOrWhiteSpace(path) ? CreateDefaultPath() : Path.GetFullPath(path);
            var directory = Path.GetDirectoryName(destination);
            if (!string.IsNullOrWhiteSpace(directory))
            {
                Directory.CreateDirectory(directory);
            }

            var stream = new FileStream(destination, FileMode.Create, FileAccess.Write, FileShare.Read,
                16 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
            try
            {
                writer = new StreamWriter(stream, new UTF8Encoding(false), 16 * 1024, leaveOpen: false);
                await writer.WriteLineAsync(Header);
                await writer.FlushAsync(cancellationToken);
                cancellationToken.ThrowIfCancellationRequested();
            }
            catch
            {
                if (writer is not null)
                {
                    await writer.DisposeAsync();
                }
                else
                {
                    await stream.DisposeAsync();
                }

                throw;
            }

            lock (_gate)
            {
                _recordingPath = destination;
                _accepting = true;
                _starting = false;
                _stopRequested = false;
                _workerError = null;
                _queue.Clear();
                Interlocked.Exchange(ref _droppedSamples, 0);
                _worker = Task.Run(() => WriteLoopAsync(writer));
            }

            return destination;
        }
        catch
        {
            lock (_gate)
            {
                _starting = false;
            }

            throw;
        }
    }

    /// <summary>Queues a sample without blocking its telemetry callback.</summary>
    public bool TryRecord(in TelemetrySample sample)
    {
        lock (_gate)
        {
            if (!_accepting)
            {
                return false;
            }

            if (_queue.Count == MaximumQueuedSamples)
            {
                _queue.Dequeue();
                Interlocked.Increment(ref _droppedSamples);
            }

            _queue.Enqueue(sample);
            SignalWorker();
            return true;
        }
    }

    public async Task StopAsync()
    {
        await _lifecycle.WaitAsync().ConfigureAwait(false);
        try
        {
            await StopCoreAsync().ConfigureAwait(false);
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    private async Task StopCoreAsync()
    {
        Task? worker;
        lock (_gate)
        {
            if (_worker is null)
            {
                _accepting = false;
                return;
            }

            _accepting = false;
            _stopRequested = true;
            worker = _worker;
            SignalWorker();
        }

        Exception? taskError = null;
        try
        {
            await worker;
        }
        catch (Exception exception)
        {
            taskError = exception;
        }

        Exception? error;
        lock (_gate)
        {
            error = _workerError ?? taskError;
            _worker = null;
            _recordingPath = null;
        }

        if (error is not null)
        {
            throw new IOException("遥测 CSV 写入失败。", error);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        try
        {
            await StopAsync().ConfigureAwait(false);
        }
        finally
        {
            _signal.Dispose();
        }
    }

    private async Task WriteLoopAsync(StreamWriter writer)
    {
        var lastFlush = System.Diagnostics.Stopwatch.StartNew();
        var batchCount = 0;
        try
        {
            while (true)
            {
                await _signal.WaitAsync(TimeSpan.FromSeconds(1));
                while (TryDequeue(out var sample))
                {
                    await writer.WriteLineAsync(FormatSample(sample));
                    batchCount++;
                    if (batchCount >= 64 || lastFlush.Elapsed >= TimeSpan.FromSeconds(1))
                    {
                        await writer.FlushAsync();
                        batchCount = 0;
                        lastFlush.Restart();
                    }
                }

                bool shouldStop;
                lock (_gate)
                {
                    shouldStop = _stopRequested && _queue.Count == 0;
                }

                if (shouldStop)
                {
                    break;
                }

                if (lastFlush.Elapsed >= TimeSpan.FromSeconds(1))
                {
                    await writer.FlushAsync();
                    lastFlush.Restart();
                }
            }

            await writer.FlushAsync();
        }
        catch (Exception exception)
        {
            lock (_gate)
            {
                _workerError = exception;
                _accepting = false;
                _stopRequested = true;
            }

            RaiseError(exception.Message);
            throw;
        }
        finally
        {
            await writer.DisposeAsync();
        }
    }

    private bool TryDequeue(out TelemetrySample sample)
    {
        lock (_gate)
        {
            if (_queue.Count > 0)
            {
                sample = _queue.Dequeue();
                return true;
            }
        }

        sample = default;
        return false;
    }

    private void SignalWorker()
    {
        try
        {
            _signal.Release();
        }
        catch (SemaphoreFullException)
        {
            // One pending signal is sufficient; the worker drains the full queue.
        }
        catch (ObjectDisposedException)
        {
            // Dispose raced with a callback after recording had already stopped.
        }
    }

    internal static string FormatSample(TelemetrySample sample) => string.Join(',',
        sample.Timestamp.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture),
        sample.Voltage.ToString("R", CultureInfo.InvariantCulture),
        sample.Current.ToString("R", CultureInfo.InvariantCulture),
        sample.Power.ToString("R", CultureInfo.InvariantCulture),
        sample.Temperature.ToString("R", CultureInfo.InvariantCulture),
        sample.EnergyWh.ToString("R", CultureInfo.InvariantCulture),
        sample.CapacityAh.ToString("R", CultureInfo.InvariantCulture),
        sample.OutputOn ? "true" : "false",
        sample.Mode.ToString());

    private static string CreateDefaultPath()
    {
        var directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "PowerSupplyStudio", "recordings");
        return Path.Combine(directory, $"telemetry_{DateTimeOffset.UtcNow:yyyyMMdd_HHmmss_fff}.csv");
    }

    private void RaiseError(string message)
    {
        var handlers = Error;
        if (handlers is null)
        {
            return;
        }

        foreach (Action<string> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(message);
            }
            catch
            {
                // Error observers must not interfere with the writer's cleanup.
            }
        }
    }
}

/// <summary>Reads recordings and replays their samples at the recorded cadence.</summary>
public sealed class CsvTelemetryPlayer : ITelemetrySource, IAsyncDisposable
{
    private const int MaximumCsvFileBytes = 256 * 1024 * 1024;
    private const int MaximumReplaySamples = 1_000_000;
    private static readonly IReadOnlyDictionary<string, int> CaptureColumns = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase)
    {
        ["timestamp_utc"] = 0, ["voltage_V"] = 1, ["current_A"] = 2,
        ["power_W"] = 3, ["temperature_C"] = 4, ["energy_Wh"] = 5,
        ["capacity_Ah"] = 6, ["output_on"] = 7, ["mode"] = 8
    };
    private readonly TelemetrySample[] _samples;
    private readonly object _playGate = new();
    private CancellationTokenSource? _cancellation;
    private Task? _playTask;
    private double _speed = 1.0;
    private int _disposed;

    private CsvTelemetryPlayer(string fileName, TelemetrySample[] samples, int skippedRows)
    {
        FileName = fileName;
        _samples = samples;
        SkippedRows = skippedRows;
    }

    public string FileName { get; }

    public int SampleCount => _samples.Length;

    internal TelemetrySample[] CopySamples() => _samples.ToArray();

    public int SkippedRows { get; }

    public double Speed
    {
        get => Volatile.Read(ref _speed);
        set => Volatile.Write(ref _speed, double.IsFinite(value) ? Math.Clamp(value, 0.1, 100.0) : 1.0);
    }

    public bool IsPlaying
    {
        get { lock (_playGate) { return _playTask is { IsCompleted: false }; } }
    }

    public Task Completion
    {
        get { lock (_playGate) { return _playTask ?? Task.CompletedTask; } }
    }

    public event Action<TelemetrySample>? TelemetryReceived;

    public event Action<string>? Error;

    public static async Task<CsvTelemetryPlayer> LoadAsync(string path, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var fullPath = Path.GetFullPath(path);
        return await Task.Run(() => LoadCoreAsync(fullPath, cancellationToken), cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Reads a capture archive without skipping malformed rows and within the caller's remaining sample budget.</summary>
    internal static async Task<TelemetrySample[]> LoadCaptureSamplesAsync(string path, int expectedSampleCount,
        int maximumSamples, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        if (expectedSampleCount is < 1 or > TelemetryTriggerEngine.MaximumRetainedSamples
            || maximumSamples < expectedSampleCount
            || maximumSamples > TelemetryTriggerEngine.MaximumRetainedSamples)
            throw new ArgumentOutOfRangeException(nameof(expectedSampleCount));

        var fullPath = Path.GetFullPath(path);
        var info = new FileInfo(fullPath);
        if (!info.Exists || (File.GetAttributes(fullPath) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidDataException("捕获 CSV 不存在或不是普通文件。");
        if (info.Length is <= 0 or > MaximumCsvFileBytes)
            throw new InvalidDataException("捕获 CSV 为空或超过文件大小上限。");

        await using var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read,
            64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        if (stream.Length is <= 0 or > MaximumCsvFileBytes)
            throw new InvalidDataException("捕获 CSV 为空或超过文件大小上限。");
        using var reader = new StreamReader(stream, new UTF8Encoding(false, throwOnInvalidBytes: true),
            detectEncodingFromByteOrderMarks: false, 64 * 1024, leaveOpen: true);
        TelemetrySample[]? samples = null;
        var count = 0;
        await foreach (var line in ReadCaptureLinesAsync(reader, cancellationToken).ConfigureAwait(false))
        {
            if (samples is null)
            {
                if (!StringComparer.Ordinal.Equals(line, CsvTelemetryRecorder.Header))
                    throw new InvalidDataException("捕获 CSV 表头无效。");
                samples = new TelemetrySample[expectedSampleCount];
                continue;
            }
            if (line.Length == 0 || line.Contains('"') || count >= samples.Length)
                throw new InvalidDataException("捕获 CSV 行无效或样本数超出元数据记录。");
            var cells = line.Split(',');
            if (cells.Length != 9 || !TryParseSample(cells, CaptureColumns, out var sample)
                || !StringComparer.Ordinal.Equals(CsvTelemetryRecorder.FormatSample(sample), line))
                throw new InvalidDataException("捕获 CSV 包含损坏或非规范样本。");
            samples[count++] = sample;
        }

        if (samples is null || count != samples.Length)
            throw new InvalidDataException("捕获 CSV 样本数与元数据不一致。");
        return samples;
    }

    private static async IAsyncEnumerable<string> ReadCaptureLinesAsync(StreamReader reader,
        [EnumeratorCancellation] CancellationToken cancellationToken)
    {
        var buffer = new char[4096];
        var line = new StringBuilder(256);
        int count;
        while ((count = await reader.ReadAsync(buffer.AsMemory(), cancellationToken).ConfigureAwait(false)) > 0)
        {
            for (var index = 0; index < count; index++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var character = buffer[index];
                if (character == '\n')
                {
                    if (line.Length > 0 && line[^1] == '\r') line.Length--;
                    yield return line.ToString();
                    line.Clear();
                }
                else
                {
                    if (line.Length >= 1024) throw new InvalidDataException("捕获 CSV 行超出长度上限。");
                    line.Append(character);
                }
            }
        }
        if (line.Length > 0) yield return line.ToString();
    }

    private static async Task<CsvTelemetryPlayer> LoadCoreAsync(string fullPath, CancellationToken cancellationToken)
    {
        var fileInfo = new FileInfo(fullPath);
        if (!fileInfo.Exists)
        {
            throw new FileNotFoundException("找不到 CSV 文件。", fullPath);
        }

        if (fileInfo.Length > MaximumCsvFileBytes)
        {
            throw new InvalidDataException($"CSV 文件为 {fileInfo.Length:N0} 字节，超过 {MaximumCsvFileBytes:N0} 字节上限。");
        }

        await using var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read,
            64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true, 64 * 1024, leaveOpen: true);
        var headerLine = await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false);
        if (string.IsNullOrWhiteSpace(headerLine))
        {
            throw new InvalidDataException("CSV 文件为空。");
        }

        var header = ParseCsvLine(headerLine).Select(name => name.Trim()).ToArray();
        var columns = header.Select((name, index) => (name, index))
            .ToDictionary(pair => pair.name, pair => pair.index, StringComparer.OrdinalIgnoreCase);
        var required = new[] { "timestamp_utc", "voltage_V", "current_A", "power_W", "temperature_C", "energy_Wh", "capacity_Ah", "output_on", "mode" };
        var missing = required.Where(name => !columns.ContainsKey(name)).ToArray();
        if (missing.Length > 0)
        {
            throw new InvalidDataException($"CSV 缺少必要列：{string.Join(", ", missing)}。");
        }

        var standard = headerLine == CsvTelemetryRecorder.Header;
        var useNative = standard && ReplayRow.NativeAvailable;
        var samples = new List<TelemetrySample>();
        var skipped = 0;
        var dataRows = 0;
        while (await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false) is { } line)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (string.IsNullOrWhiteSpace(line))
            {
                continue;
            }

            if (++dataRows > MaximumReplaySamples)
            {
                throw new InvalidDataException($"CSV 数据行数超过 {MaximumReplaySamples:N0} 行上限。");
            }

            if ((!standard || !ReplayRow.TryParse(line, useNative, out var sample))
                && !TryParseSample(ParseCsvLine(line), columns, out sample))
            {
                skipped++;
                continue;
            }

            samples.Add(sample);
        }

        if (samples.Count == 0)
        {
            throw new InvalidDataException("CSV 中没有可回放的有效遥测行。");
        }

        return new CsvTelemetryPlayer(Path.GetFileName(fullPath), samples.ToArray(), skipped);
    }

    public void Start()
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        lock (_playGate)
        {
            if (_playTask is { IsCompleted: false })
            {
                throw new InvalidOperationException("回放已经在运行。");
            }

            _cancellation?.Dispose();
            var cancellation = new CancellationTokenSource();
            _cancellation = cancellation;
            var token = cancellation.Token;
            _playTask = Task.Run(() => PlayAsync(token));
        }
    }

    public async Task StopAsync()
    {
        Task? playTask;
        CancellationTokenSource? cancellation;
        lock (_playGate)
        {
            cancellation = _cancellation;
            playTask = _playTask;
            cancellation?.Cancel();
        }

        if (playTask is not null)
        {
            try
            {
                await playTask.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // Expected when the user stops playback.
            }
        }

        lock (_playGate)
        {
            if (ReferenceEquals(_cancellation, cancellation))
            {
                _cancellation = null;
                _playTask = null;
                cancellation?.Dispose();
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        await StopAsync();
    }

    private async Task PlayAsync(CancellationToken cancellationToken)
    {
        try
        {
            for (var index = 0; index < _samples.Length; index++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (index > 0)
                {
                    var interval = _samples[index].Timestamp - _samples[index - 1].Timestamp;
                    if (interval > TimeSpan.Zero)
                    {
                        await DelayScaledAsync(interval, cancellationToken);
                    }
                }

                RaiseSample(_samples[index]);
            }
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception exception)
        {
            RaiseError(exception.Message);
            throw;
        }
    }

    private async Task DelayScaledAsync(TimeSpan originalInterval, CancellationToken cancellationToken)
    {
        var remainingTicks = originalInterval.Ticks;
        while (remainingTicks > 0)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var currentSpeed = Speed;
            var chunkTicks = Math.Min(remainingTicks, TimeSpan.FromHours(1).Ticks);
            var scaledTicks = Math.Max(1, (long)(chunkTicks / currentSpeed));
            var delay = TimeSpan.FromTicks(Math.Min(scaledTicks, TimeSpan.FromHours(1).Ticks));
            var stopwatch = System.Diagnostics.Stopwatch.StartNew();
            await Task.Delay(delay, cancellationToken);
            var elapsedOriginalTicks = (long)(stopwatch.Elapsed.Ticks * currentSpeed);
            remainingTicks = Math.Max(0, remainingTicks - Math.Max(1, elapsedOriginalTicks));
        }
    }

    private static string[] ParseCsvLine(string line)
    {
        var cells = new List<string>();
        var value = new StringBuilder();
        var inQuotes = false;
        for (var index = 0; index < line.Length; index++)
        {
            var character = line[index];
            if (character == '"')
            {
                if (inQuotes && index + 1 < line.Length && line[index + 1] == '"')
                {
                    value.Append('"');
                    index++;
                }
                else
                {
                    inQuotes = !inQuotes;
                }
            }
            else if (character == ',' && !inQuotes)
            {
                cells.Add(value.ToString());
                value.Clear();
            }
            else
            {
                value.Append(character);
            }
        }

        cells.Add(value.ToString());
        return cells.ToArray();
    }

    private static bool TryParseSample(string[] cells, IReadOnlyDictionary<string, int> columns, out TelemetrySample sample)
    {
        sample = default;
        if (!TryGet(columns, cells, "timestamp_utc", out var timestampText)
            || !DateTimeOffset.TryParse(timestampText, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var timestamp)
            || !TryDouble(columns, cells, "voltage_V", out var voltage)
            || !TryDouble(columns, cells, "current_A", out var current)
            || !TryDouble(columns, cells, "power_W", out var power)
            || !TryDouble(columns, cells, "temperature_C", out var temperature)
            || !TryDouble(columns, cells, "energy_Wh", out var energy)
            || !TryDouble(columns, cells, "capacity_Ah", out var capacity)
            || !TryGet(columns, cells, "output_on", out var outputText)
            || !bool.TryParse(outputText, out var output)
            || !TryGet(columns, cells, "mode", out var modeText)
            || !Enum.TryParse(modeText, ignoreCase: true, out OperatingMode mode)
            || !Enum.IsDefined(mode))
        {
            return false;
        }

        sample = new TelemetrySample(timestamp, voltage, current, power, temperature, energy, capacity, output, mode);
        return true;
    }

    private static bool TryDouble(IReadOnlyDictionary<string, int> columns, string[] cells, string name, out double value)
    {
        value = double.NaN;
        return TryGet(columns, cells, name, out var text)
            && double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value)
            && double.IsFinite(value);
    }

    private static bool TryGet(IReadOnlyDictionary<string, int> columns, string[] cells, string name, out string value)
    {
        value = string.Empty;
        return columns.TryGetValue(name, out var index) && index >= 0 && index < cells.Length
            && (value = cells[index]).Length > 0;
    }

    private void RaiseSample(TelemetrySample sample)
    {
        var handlers = TelemetryReceived;
        if (handlers is null)
        {
            return;
        }

        foreach (Action<TelemetrySample> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(sample);
            }
            catch (Exception exception)
            {
                RaiseError($"遥测订阅方异常：{exception.Message}");
            }
        }
    }

    private void RaiseError(string message)
    {
        var handlers = Error;
        if (handlers is null)
        {
            return;
        }

        foreach (Action<string> handler in handlers.GetInvocationList())
        {
            try
            {
                handler(message);
            }
            catch
            {
                // Error observers must not break replay cleanup.
            }
        }
    }
}
