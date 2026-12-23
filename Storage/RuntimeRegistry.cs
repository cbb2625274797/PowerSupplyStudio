using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace PowerSupplyStudio.Storage;

internal sealed class RuntimeRegistry : IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        NumberHandling = JsonNumberHandling.Strict,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true
    };
    private readonly object _gate = new();
    private readonly string _recordPath;
    private bool _published;
    private bool _disposed;

    internal string InstanceId { get; }

    private RuntimeRegistry(string directory, string instanceId)
    {
        InstanceId = instanceId;
        _recordPath = Path.Combine(directory, instanceId + ".json");
        AppDomain.CurrentDomain.ProcessExit += OnProcessExit;
        AppDomain.CurrentDomain.UnhandledException += OnUnhandledException;
    }

    internal static async Task<RuntimeRegistry> RegisterAsync(int port, string apiVersion,
        bool skipHardwareStartup, CancellationToken cancellationToken = default)
    {
        if (port is < 1 or > 65535) throw new ArgumentOutOfRangeException(nameof(port));
        ArgumentException.ThrowIfNullOrWhiteSpace(apiVersion);
        cancellationToken.ThrowIfCancellationRequested();

        // Offline VM settings are temporary, but discovery still uses the normal
        // SettingsStore root unless an explicit, absolute offline override is set.
        var overrideDirectory = skipHardwareStartup
            ? Environment.GetEnvironmentVariable("PSS_OFFLINE_RUNTIME_DIR") : null;
        var directory = Path.Combine(new SettingsStore().DirectoryPath, "runtime");
        if (!string.IsNullOrEmpty(overrideDirectory))
        {
            if (!Path.IsPathFullyQualified(overrideDirectory))
                throw new InvalidOperationException("Offline runtime directory must be absolute.");
            directory = Path.GetFullPath(overrideDirectory);
        }

        Directory.CreateDirectory(directory);
        await RemoveStaleRecordsAsync(directory, cancellationToken).ConfigureAwait(false);

        using var process = Process.GetCurrentProcess();
        var assembly = typeof(RuntimeRegistry).Assembly;
        var instanceId = Guid.NewGuid().ToString("N");
        var record = new RuntimeRecord(1, "PowerSupplyStudio",
            assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
                ?? assembly.GetName().Version?.ToString() ?? string.Empty,
            apiVersion, instanceId, process.Id,
            process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(CultureInfo.InvariantCulture), port);
        var registry = new RuntimeRegistry(directory, instanceId);
        var temporaryPath = Path.Combine(directory, instanceId + ".tmp");
        var ownsTemporaryFile = false;
        try
        {
            await using (var stream = new FileStream(temporaryPath, FileMode.CreateNew, FileAccess.Write,
                FileShare.None, 4096, FileOptions.Asynchronous))
            {
                ownsTemporaryFile = true;
                await JsonSerializer.SerializeAsync(stream, record, JsonOptions, cancellationToken).ConfigureAwait(false);
                await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
            }

            lock (registry._gate)
            {
                ObjectDisposedException.ThrowIf(registry._disposed, registry);
                cancellationToken.ThrowIfCancellationRequested();
                // The complete file is renamed within its directory, without
                // overwriting another instance or exposing a partial JSON record.
                File.Move(temporaryPath, registry._recordPath);
                registry._published = true;
                ownsTemporaryFile = false;
            }
            return registry;
        }
        catch
        {
            registry.Dispose();
            throw;
        }
        finally
        {
            if (ownsTemporaryFile) TryDelete(temporaryPath);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            // Retain the exit hooks on failure so process teardown can retry.
            if (_published && !TryDelete(_recordPath)) return;
            _published = false;
            _disposed = true;
            AppDomain.CurrentDomain.ProcessExit -= OnProcessExit;
            AppDomain.CurrentDomain.UnhandledException -= OnUnhandledException;
        }
    }

    private void OnProcessExit(object? sender, EventArgs e) => Dispose();

    private void OnUnhandledException(object sender, UnhandledExceptionEventArgs e)
    {
        if (e.IsTerminating) Dispose();
    }

    private static bool TryDelete(string path)
    {
        try
        {
            File.Delete(path);
            return true;
        }
        catch (Exception exception)
        {
            Debug.WriteLine($"清理运行时登记失败：{exception.GetType().Name}");
            return false;
        }
    }

    private static async Task RemoveStaleRecordsAsync(string directory, CancellationToken cancellationToken)
    {
        // Kill/FailFast cannot run exit hooks. Bound startup work and remove only
        // recognized records whose PID/creation-time pair is demonstrably stale.
        // Do not hold DeleteOnClose handles: ordinary JSON readers must work.
        try
        {
            var buffer = new byte[4097];
            foreach (var path in Directory.EnumerateFiles(directory, "*.json").Take(64))
            {
                cancellationToken.ThrowIfCancellationRequested();
                try
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) continue;
                    await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read,
                        FileShare.Read | FileShare.Delete, 4096, FileOptions.Asynchronous | FileOptions.SequentialScan);
                    var count = await stream.ReadAtLeastAsync(buffer, buffer.Length,
                        throwOnEndOfStream: false, cancellationToken: cancellationToken).ConfigureAwait(false);
                    if (count == buffer.Length) continue;
                    using var document = JsonDocument.Parse(buffer.AsMemory(0, count));
                    if (document.RootElement.ValueKind != JsonValueKind.Object
                        || document.RootElement.EnumerateObject().Count() != 8) continue;
                    var record = document.RootElement.Deserialize<RuntimeRecord>(JsonOptions);
                    if (record is null || record.SchemaVersion != 1 || record.Product != "PowerSupplyStudio"
                        || record.AppVersion is null || record.ApiVersion is null
                        || record.Pid <= 0 || record.Port is < 1 or > 65535
                        || record.InstanceId is not { Length: 32 }
                        || !record.InstanceId.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f')
                        || Path.GetFileName(path) != record.InstanceId + ".json"
                        || !long.TryParse(record.StartedFileTime, NumberStyles.None, CultureInfo.InvariantCulture,
                            out var startedFileTime) || startedFileTime <= 0) continue;

                    if (IsStale(record.Pid, startedFileTime)) TryDelete(path);
                }
                catch (OperationCanceledException) { throw; }
                catch (Exception)
                {
                    // Malformed, foreign, locked or inaccessible files are not ours to remove.
                }
            }
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception exception)
        {
            Debug.WriteLine($"检查运行时登记残留失败：{exception.GetType().Name}");
        }
    }

    private static bool IsStale(int pid, long startedFileTime)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            return process.HasExited || process.StartTime.ToUniversalTime().ToFileTimeUtc() != startedFileTime;
        }
        catch (ArgumentException) { return true; }
        catch (InvalidOperationException) { return true; }
        catch (Exception)
        {
            // In particular, access denied is not evidence that a process exited.
            return false;
        }
    }

    private sealed record RuntimeRecord(int SchemaVersion, string Product, string AppVersion, string ApiVersion,
        string InstanceId, int Pid, string StartedFileTime, int Port);
}
