using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Text.Json;

var projectRoot = FindProjectRoot(AppContext.BaseDirectory);
var packaged = args.Contains("--packaged", StringComparer.Ordinal);
var staged = args.Contains("--staged", StringComparer.Ordinal);
if (staged && !packaged) throw new ArgumentException("--staged requires --packaged");
var hostDirectory = packaged
    ? Path.Combine(projectRoot, "electron", staged ? "artifacts/stage-net10" : "release", "win-unpacked", "resources", "backend")
    : Path.Combine(projectRoot, "bin", "Release", "net10.0-windows10.0.19041.0");
var hostPath = Path.Combine(hostDirectory, "PowerSupplyStudio.exe");
if (!File.Exists(hostPath)) throw new FileNotFoundException("Release backend executable was not built.", hostPath);

var assemblyPath = Path.ChangeExtension(hostPath, ".dll");
using (var stream = File.OpenRead(assemblyPath))
using (var pe = new System.Reflection.PortableExecutable.PEReader(stream))
{
    var metadata = System.Reflection.Metadata.PEReaderExtensions.GetMetadataReader(pe);
    // Inspect the actual DLL being exercised, not the test project's reference assembly.
    var ring = metadata.TypeDefinitions.Select(h => metadata.GetTypeDefinition(h)).Single(type =>
        metadata.GetString(type.Namespace) == "PowerSupplyStudio.Core" && metadata.GetString(type.Name) == "TelemetryRing");
    var parameter = ring.GetMethods().Select(h => metadata.GetMethodDefinition(h))
        .Where(m => metadata.GetString(m.Name) == ".ctor").SelectMany(m => m.GetParameters())
        .Select(h => metadata.GetParameter(h)).Single(p => metadata.GetString(p.Name) == "capacity");
    var capacity = metadata.GetBlobReader(metadata.GetConstant(parameter.GetDefaultValue()).Value).ReadInt32();
    if (capacity != 400_000) throw new InvalidDataException($"Unexpected host telemetry capacity: {capacity}.");
    Console.WriteLine($"PASS: checked host DLL telemetry capacity: {capacity}.");

    foreach (var handle in metadata.TypeDefinitions)
    {
        var type = metadata.GetTypeDefinition(handle);
        var ns = metadata.GetString(type.Namespace);
        var name = metadata.GetString(type.Name);
        if (ns == "PowerSupplyStudio.Views"
            || ns == "PowerSupplyStudio.Controls"
            || ns == "PowerSupplyStudio.ViewModels" && name == "ApiControlViewModel"
            || ns == "PowerSupplyStudio" && name == "MainWindow")
            throw new InvalidDataException($"Unexpected desktop UI type: {ns}.{name}");
    }
}
Console.WriteLine("PASS: Release host excludes legacy UI types.");

// This is the registry directory itself, not a parent of the production runtime directory.
// Only the test children receive this override; never discover an interactive desktop host.
var runtimeDirectory = Directory.CreateTempSubdirectory("pss-electron-host-check-");
try
{
    var runtimePath = Path.GetFullPath(runtimeDirectory.FullName);
    await using var host = await OfflineHost.StartAsync(hostPath, projectRoot, runtimePath);
    var credentials = new List<string> { host.Token };
    CheckRuntimeFiles(runtimePath, credentials, host);
    Console.WriteLine("PASS: isolated runtime registration has the exact schema, process identity and no credentials.");

    var visibleTopLevelWindows = FindVisibleTopLevelWindows(host.Process.Id);
    if (visibleTopLevelWindows.Count != 0)
        throw new InvalidDataException($"Electron host created {visibleTopLevelWindows.Count} visible top-level window(s).");
    Console.WriteLine("PASS: Electron host creates no visible top-level WPF window.");
    await CheckDiagnosticSnapshotsAsync(host);

    using var client = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
    {
        BaseAddress = host.Endpoint,
        Timeout = TimeSpan.FromSeconds(5)
    };
    using var denied = await client.GetAsync("/api/v1/state");
    if (denied.StatusCode != HttpStatusCode.Unauthorized)
        throw new InvalidDataException("Local API did not reject a request without the per-process bearer token.");
    using var request = new HttpRequestMessage(HttpMethod.Get, "/api/v1/state");
    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", host.Token);
    using var response = await client.SendAsync(request);
    response.EnsureSuccessStatusCode();
    using var state = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
    if (state.RootElement.GetProperty("sourceKind").GetString() != "none"
        || state.RootElement.GetProperty("isConnected").GetBoolean())
        throw new InvalidDataException("No-hardware host unexpectedly created a device session.");

    client.DefaultRequestHeaders.Authorization = request.Headers.Authorization;
    using var recordings = JsonDocument.Parse(await client.GetStringAsync("/api/v1/replay/files"));
    if (recordings.RootElement.GetArrayLength() != 0)
        throw new InvalidDataException("Offline host did not start with a clean recordings folder.");
    Console.WriteLine("PASS: desktop tools advertised; offline recording directory empty.");

    string? bundledClientPath = null;
    if (packaged)
    {
        bundledClientPath = FindBundledClient(hostDirectory);
        await CheckBundledDiscoveryAsync(bundledClientPath, hostPath, projectRoot, runtimePath, host, credentials);
    }

    using var scanRequest = new HttpRequestMessage(HttpMethod.Post, "/api/v1/ble/scan/start")
    {
        Content = new StringContent("{}", System.Text.Encoding.UTF8, "application/json")
    };
    scanRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", host.Token);
    scanRequest.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString("N"));
    using var scanResponse = await client.SendAsync(scanRequest);
    if (scanResponse.StatusCode != HttpStatusCode.Conflict)
        throw new InvalidDataException("No-hardware host did not refuse BLE scanning.");
    using var scanError = JsonDocument.Parse(await scanResponse.Content.ReadAsStringAsync());
    if (scanError.RootElement.GetProperty("code").GetString() != "hardware_disabled")
        throw new InvalidDataException("No-hardware BLE refusal returned an unexpected error.");
    Console.WriteLine("PASS: child host bootstraps a dynamic loopback API; bearer auth gates state; no-hardware mode rejects BLE scanning.");

    await host.StopAsync();
    CheckRuntimeFiles(runtimePath, credentials);
    Console.WriteLine("PASS: parent pipe EOF triggers graceful host teardown without logging the token; runtime registration removed.");
    if (bundledClientPath is not null)
    {
        await CheckDiscoveryFailureAsync(bundledClientPath, runtimePath, null, credentials, "no instances", "inspect");
        await CheckDiscoveryFailureAsync(bundledClientPath, runtimePath, null, credentials, "exited instance selector",
            "--instance", host.InstanceId, "inspect");
        await CheckDiscoveryFailureAsync(bundledClientPath, runtimePath, host.Token, credentials, "exited URL selector",
            "--base-url", host.Endpoint.AbsoluteUri, "inspect");
    }
}
finally
{
    runtimeDirectory.Delete(recursive: true);
}

static async Task CheckDiagnosticSnapshotsAsync(OfflineHost host)
{
    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
    for (var index = 0; index < 8; index++)
    {
        // Use only this test child's pipe, with a fresh connection for each read like Electron.
        using var pipe = new System.IO.Pipes.NamedPipeClientStream(".", host.DiagnosticPipeName,
            System.IO.Pipes.PipeDirection.InOut, System.IO.Pipes.PipeOptions.Asynchronous);
        await pipe.ConnectAsync(timeout.Token);
        var id = $"snapshot-{index}";
        var request = JsonSerializer.Serialize(new { id, command = "snapshot" }) + "\n";
        await pipe.WriteAsync(System.Text.Encoding.UTF8.GetBytes(request), timeout.Token);
        using var reader = new StreamReader(pipe);
        var line = await reader.ReadLineAsync(timeout.Token) ?? throw new InvalidDataException("Missing diagnostic snapshot.");
        OfflineHost.CheckNoCredentials(line, [host.Token]);
        using var reply = JsonDocument.Parse(line);
        var root = reply.RootElement;
        if (root.GetProperty("id").GetString() != id || !root.GetProperty("ok").GetBoolean()
            || root.GetProperty("snapshot").GetProperty("connected").GetBoolean()
            || root.GetProperty("snapshot").GetProperty("canManage").GetBoolean())
            throw new InvalidDataException("Unexpected offline diagnostic response.");
    }
    Console.WriteLine("PASS: repeated read-only diagnostic snapshots from the isolated child, disconnected and read-only.");
}

static string FindBundledClient(string hostDirectory)
{
    var skill = Path.Combine(hostDirectory, "skills", "dp200-studio");
    var clientPath = Path.Combine(skill, "bin", "dp200.exe");
    if (!File.Exists(Path.Combine(skill, "SKILL.md"))
        || !File.Exists(Path.Combine(skill, "references", "guide.md")) || !File.Exists(clientPath))
        throw new InvalidDataException("Packaged DP200 skill requires SKILL.md, references/guide.md and bin/dp200.exe.");
    return clientPath;
}

static async Task CheckBundledDiscoveryAsync(string clientPath, string hostPath, string projectRoot,
    string runtimePath, OfflineHost host, List<string> credentials)
{
    await CheckBundledInspectAsync(clientPath, runtimePath, host.Token, credentials, "inspect");
    // Preserve the explicit-base-url inspect check as well as automatic single-instance discovery.
    await CheckBundledInspectAsync(clientPath, runtimePath, host.Token, credentials,
        "--base-url", host.Endpoint.AbsoluteUri, "inspect");

    await using (var second = await OfflineHost.StartAsync(hostPath, projectRoot, runtimePath))
    {
        credentials.Add(second.Token);
        if (second.InstanceId == host.InstanceId || second.Endpoint == host.Endpoint || second.Token == host.Token)
            throw new InvalidDataException("Offline hosts did not receive independent identities, ports and credentials.");
        CheckRuntimeFiles(runtimePath, credentials, host, second);
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "multiple instances", "inspect");
        foreach (var selected in new[] { host, second })
        {
            await CheckBundledInspectAsync(clientPath, runtimePath, selected.Token, credentials,
                "--instance", selected.InstanceId, "inspect");
            await CheckBundledInspectAsync(clientPath, runtimePath, selected.Token, credentials,
                "--base-url", selected.Endpoint.AbsoluteUri, "inspect");
        }
        var missingId = Guid.NewGuid().ToString("N");
        while (missingId == host.InstanceId || missingId == second.InstanceId) missingId = Guid.NewGuid().ToString("N");
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "unknown instance selector",
            "--instance", missingId, "inspect");

        // Both ports belong to our own live offline children; never probe an unrelated application.
        await WithRegistrationOverridesAsync(host, new Dictionary<string, object?> { ["port"] = second.Endpoint.Port }, async () =>
        {
            await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "port owned by another process",
                "--instance", host.InstanceId, "inspect");
            await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "mismatched registered port",
                "--base-url", host.Endpoint.AbsoluteUri, "inspect");
        });

        await second.StopAsync();
        CheckRuntimeFiles(runtimePath, credentials, host);
        Console.WriteLine("PASS: stopping one offline host removes only its own registration.");
        try
        {
            // Recreate an orphan left by an older run, without relying on PID allocation or port reuse.
            await File.WriteAllTextAsync(second.RegistrationPath, second.RegistrationJson);
            await CheckDiscoveryFailureAsync(clientPath, runtimePath, second.Token, credentials, "stale exited process",
                "--instance", second.InstanceId, "inspect");
            await CheckDiscoveryFailureAsync(clientPath, runtimePath, second.Token, credentials, "stale exited URL",
                "--base-url", second.Endpoint.AbsoluteUri, "inspect");

            await using var restarted = await OfflineHost.StartAsync(hostPath, projectRoot, runtimePath);
            credentials.Add(restarted.Token);
            if (restarted.InstanceId == second.InstanceId || restarted.InstanceId == host.InstanceId
                || restarted.StartedFileTime == second.StartedFileTime
                || restarted.Token == second.Token || restarted.Token == host.Token)
                throw new InvalidDataException("Restarted offline host reused an earlier process identity or credential.");
            try
            {
                await File.WriteAllTextAsync(second.RegistrationPath, second.RegistrationJson);
                await CheckDiscoveryFailureAsync(clientPath, runtimePath, restarted.Token, credentials, "old identity after restart",
                    "--instance", second.InstanceId, "inspect");
                // Model PID reuse deterministically: a live replacement PID/port with the old creation time.
                await WithRegistrationOverridesAsync(second, new Dictionary<string, object?>
                {
                    ["pid"] = restarted.Process.Id,
                    ["port"] = restarted.Endpoint.Port
                }, async () =>
                {
                    await CheckDiscoveryFailureAsync(clientPath, runtimePath, restarted.Token, credentials, "reused PID with stale start time",
                        "--instance", second.InstanceId, "inspect");
                });
                await CheckBundledInspectAsync(clientPath, runtimePath, restarted.Token, credentials,
                    "--instance", restarted.InstanceId, "inspect");

                await restarted.StopAsync();
                await File.WriteAllTextAsync(restarted.RegistrationPath, restarted.RegistrationJson);
                await CheckDiscoveryFailureAsync(clientPath, runtimePath, restarted.Token, credentials, "orphaned exited registration",
                    "--instance", restarted.InstanceId, "inspect");
            }
            finally
            {
                File.Delete(restarted.RegistrationPath);
            }
        }
        finally
        {
            File.Delete(second.RegistrationPath);
        }
    }

    CheckRuntimeFiles(runtimePath, credentials, host);
    await WithRegistrationOverridesAsync(host, new Dictionary<string, object?>
    {
        ["startedFileTime"] = (host.StartedFileTime - 1).ToString(CultureInfo.InvariantCulture)
    }, async () =>
    {
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "forged process start time", "inspect");
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "forged start time with instance selector",
            "--instance", host.InstanceId, "inspect");
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "forged start time with URL selector",
            "--base-url", host.Endpoint.AbsoluteUri, "inspect");
    });
    foreach (var invalid in new Dictionary<string, object?>
    {
        ["schemaVersion"] = 2,
        ["product"] = "NotPowerSupplyStudio"
    })
    {
        await WithRegistrationOverridesAsync(host, new Dictionary<string, object?> { [invalid.Key] = invalid.Value }, async () =>
        {
            await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "invalid registration " + invalid.Key,
                "--instance", host.InstanceId, "inspect");
        });
    }

    File.Delete(host.RegistrationPath);
    try
    {
        // A live API and a valid test credential must not bypass missing discovery metadata.
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, null, credentials, "empty registry before authentication", "inspect");
        await CheckDiscoveryFailureAsync(clientPath, runtimePath, host.Token, credentials, "explicit URL without registration",
            "--base-url", host.Endpoint.AbsoluteUri, "inspect");
    }
    finally
    {
        await File.WriteAllTextAsync(host.RegistrationPath, host.RegistrationJson);
    }
    CheckRuntimeFiles(runtimePath, credentials, host);
    await CheckBundledInspectAsync(clientPath, runtimePath, host.Token, credentials, "inspect");
    Console.WriteLine("PASS: standalone packaged CLI discovers only isolated offline hosts with system-only PATH and invalid PYTHONHOME.");
}

static async Task WithRegistrationOverridesAsync(OfflineHost host, IReadOnlyDictionary<string, object?> overrides, Func<Task> check)
{
    var fields = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(host.RegistrationJson)
        ?? throw new InvalidDataException("Missing registration fixture.");
    foreach (var field in overrides) fields[field.Key] = JsonSerializer.SerializeToElement(field.Value);
    try
    {
        await File.WriteAllTextAsync(host.RegistrationPath, JsonSerializer.Serialize(fields));
        await check();
    }
    finally
    {
        await File.WriteAllTextAsync(host.RegistrationPath, host.RegistrationJson);
    }
}

static async Task CheckBundledInspectAsync(string clientPath, string runtimePath, string credential,
    IReadOnlyCollection<string> credentials, params string[] arguments)
{
    var result = await RunBundledClientAsync(clientPath, runtimePath, credential, credentials, arguments);
    if (result.ExitCode != 0)
        throw new InvalidDataException($"Packaged inspect failed with exit code {result.ExitCode}.");
    using var document = JsonDocument.Parse(result.Output);
    var snapshot = document.RootElement;
    if (snapshot.EnumerateObject().Count() != 5 || snapshot.GetProperty("apiVersion").GetString() != "1.4.0"
        || snapshot.GetProperty("sourceKind").GetString() != "none" || snapshot.GetProperty("isConnected").GetBoolean()
        || snapshot.GetProperty("hasTelemetry").GetBoolean() || snapshot.GetProperty("outputOn").ValueKind != JsonValueKind.Null)
        throw new InvalidDataException("Unexpected no-hardware inspect result.");
    Console.WriteLine("PASS: packaged inspect verifies API 1.4.0, disconnected, no telemetry, output unknown.");
}

static async Task CheckDiscoveryFailureAsync(string clientPath, string runtimePath, string? credential,
    IReadOnlyCollection<string> credentials, string scenario, params string[] arguments)
{
    var result = await RunBundledClientAsync(clientPath, runtimePath, credential, credentials, arguments);
    if (result.ExitCode != 2 || !result.Errors.Contains("discovery", StringComparison.OrdinalIgnoreCase))
        throw new InvalidDataException($"Packaged {scenario} must fail discovery with exit 2 (actual exit {result.ExitCode}).");
    Console.WriteLine($"PASS: {scenario} is rejected with discovery exit 2.");
}

static async Task<(int ExitCode, string Output, string Errors)> RunBundledClientAsync(string clientPath,
    string runtimePath, string? credential, IReadOnlyCollection<string> credentials, params string[] arguments)
{
    var start = new ProcessStartInfo(clientPath)
    {
        WorkingDirectory = runtimePath,
        UseShellExecute = false,
        RedirectStandardInput = true,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        CreateNoWindow = true
    };
    foreach (var argument in arguments) start.ArgumentList.Add(argument);
    start.Environment["PSS_OFFLINE_RUNTIME_DIR"] = runtimePath;
    start.Environment["PATH"] = string.Join(Path.PathSeparator,
        new[] { Environment.SystemDirectory, Environment.GetFolderPath(Environment.SpecialFolder.Windows) });
    start.Environment["PYTHONHOME"] = Path.Combine(runtimePath, "missing-python-home");
    start.Environment.Remove("PYTHONPATH");
    // Never inherit a real desktop credential or pass a test credential in argv, files or logs.
    start.Environment.Remove("DP200_API_TOKEN");
    if (credential is not null) start.Environment["DP200_API_TOKEN"] = credential;
    using var inspect = new Process { StartInfo = start };
    try
    {
        if (!inspect.Start()) throw new InvalidOperationException("Could not launch packaged inspect.");
    }
    finally
    {
        start.Environment.Remove("DP200_API_TOKEN");
    }
    inspect.StandardInput.Close();
    var output = inspect.StandardOutput.ReadToEndAsync();
    var errors = inspect.StandardError.ReadToEndAsync();
    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
    try { await inspect.WaitForExitAsync(deadline.Token); }
    finally
    {
        if (!inspect.HasExited)
        {
            inspect.Kill(entireProcessTree: true);
            await inspect.WaitForExitAsync();
        }
    }
    var json = await output;
    var diagnostics = await errors;
    OfflineHost.CheckNoCredentials(json, credentials);
    OfflineHost.CheckNoCredentials(diagnostics, credentials);
    // Do not include captured child output in exceptions, even when a check fails.
    return (inspect.ExitCode, json, diagnostics);
}

static void CheckRuntimeFiles(string runtimePath, IReadOnlyCollection<string> credentials, params OfflineHost[] hosts)
{
    var files = Directory.GetFiles(runtimePath, "*.json", SearchOption.TopDirectoryOnly);
    var expected = hosts.Select(host => Path.GetFileName(host.RegistrationPath)).OrderBy(name => name, StringComparer.Ordinal);
    if (!files.Select(Path.GetFileName).OrderBy(name => name, StringComparer.Ordinal).SequenceEqual(expected))
        throw new InvalidDataException("Isolated runtime directory contains unexpected or missing registrations.");
    foreach (var host in hosts)
    {
        var json = File.ReadAllText(host.RegistrationPath);
        OfflineHost.CheckNoCredentials(json, credentials);
        if (json != host.RegistrationJson)
            throw new InvalidDataException("An offline host changed another instance's runtime registration.");
    }
}

static string FindProjectRoot(string path)
{
    for (var current = new DirectoryInfo(path); current is not null; current = current.Parent)
        if (File.Exists(Path.Combine(current.FullName, "PowerSupplyStudio.csproj"))) return current.FullName;
    throw new DirectoryNotFoundException("Could not locate PowerSupplyStudio.csproj from test output directory.");
}

static IReadOnlyList<nint> FindVisibleTopLevelWindows(int processId)
{
    var windows = new List<nint>();
    NativeMethods.EnumWindows((handle, _) =>
    {
        NativeMethods.GetWindowThreadProcessId(handle, out var ownerProcessId);
        if (ownerProcessId == (uint)processId && NativeMethods.IsWindowVisible(handle))
            windows.Add(handle);
        return true;
    }, nint.Zero);
    return windows;
}

sealed class OfflineHost(Process process, Uri endpoint, string token, string instanceId, long startedFileTime,
    string registrationPath, string registrationJson, Task<string> standardOutput, Task<string> standardError) : IAsyncDisposable
{
    internal Process Process { get; } = process;
    internal string DiagnosticPipeName => $"PowerSupplyStudio.Diag.{Process.Id}";
    internal Uri Endpoint { get; } = endpoint;
    internal string Token { get; private set; } = token;
    internal string InstanceId { get; } = instanceId;
    internal long StartedFileTime { get; } = startedFileTime;
    internal string RegistrationPath { get; } = registrationPath;
    internal string RegistrationJson { get; } = registrationJson;

    internal static async Task<OfflineHost> StartAsync(string hostPath, string projectRoot, string runtimePath)
    {
        if (!Path.IsPathFullyQualified(runtimePath))
            throw new InvalidDataException("Offline runtime override must be an absolute directory.");
        var start = new ProcessStartInfo(hostPath)
        {
            ArgumentList = { "--electron-host", "--no-hardware" },
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = projectRoot
        };
        start.Environment["PSS_OFFLINE_RUNTIME_DIR"] = runtimePath;
        start.Environment.Remove("DP200_API_TOKEN");
        var process = new Process { StartInfo = start };
        var started = false;
        Task<string>? output = null;
        Task<string>? errors = null;
        try
        {
            if (!process.Start()) throw new InvalidOperationException("Could not start the hidden .NET host.");
            started = true;
            errors = process.StandardError.ReadToEndAsync();
            using var startupTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            while (true)
            {
                var line = await process.StandardOutput.ReadLineAsync(startupTimeout.Token);
                if (line is null) throw new InvalidDataException("Host closed stdout before bootstrap.");
                if (line.StartsWith("PSS_ELECTRON_ERROR ", StringComparison.Ordinal))
                    throw new InvalidOperationException("Host startup failed before bootstrap.");
                if (!line.StartsWith("PSS_ELECTRON_BOOTSTRAP ", StringComparison.Ordinal)) continue;
                using var bootstrap = JsonDocument.Parse(line["PSS_ELECTRON_BOOTSTRAP ".Length..]);
                var root = bootstrap.RootElement;
                if (!root.GetProperty("desktopTools").GetBoolean())
                    throw new InvalidDataException("Desktop tool capability missing.");
                var endpoint = root.GetProperty("endpoint").GetString() ?? throw new InvalidDataException("Missing endpoint.");
                var token = root.GetProperty("token").GetString() ?? throw new InvalidDataException("Missing token.");
                var instanceId = root.GetProperty("instanceId").GetString();
                if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttp
                    || uri.Host != "127.0.0.1" || uri.Port is < 1 or > 65535 || uri.AbsolutePath != "/"
                    || uri.Query.Length != 0 || uri.Fragment.Length != 0 || uri.UserInfo.Length != 0
                    || token.Length != 64 || token.Any(character => !Uri.IsHexDigit(character)) || !IsInstanceId(instanceId))
                    throw new InvalidDataException("Host returned an invalid bootstrap payload or instance ID.");

                var registrationPath = Path.Combine(runtimePath, instanceId + ".json");
                if (!File.Exists(registrationPath))
                    throw new InvalidDataException("No runtime registration for the bootstrapped offline instance.");
                var registrationJson = await File.ReadAllTextAsync(registrationPath, startupTimeout.Token);
                output = process.StandardOutput.ReadToEndAsync();
                var host = new OfflineHost(process, uri, token, instanceId!, process.StartTime.ToUniversalTime().ToFileTimeUtc(),
                    registrationPath, registrationJson, output, errors);
                if (root.GetProperty("diagPipeName").GetString() != host.DiagnosticPipeName)
                    throw new InvalidDataException("Diagnostic pipe does not belong to the offline child.");
                host.ValidateRegistration();
                return host;
            }
        }
        catch
        {
            try
            {
                if (started && !process.HasExited)
                {
                    process.Kill(entireProcessTree: true);
                    await process.WaitForExitAsync();
                }
                if (output is not null) await output;
                if (errors is not null) await errors;
            }
            finally
            {
                process.Dispose();
            }
            throw;
        }
    }

    private static bool IsInstanceId(string? value) => value is { Length: 32 }
        && value.All(character => character is >= '0' and <= '9' or >= 'a' and <= 'f');

    private void ValidateRegistration()
    {
        CheckNoCredentials(RegistrationJson, new[] { Token });
        using var document = JsonDocument.Parse(RegistrationJson);
        var record = document.RootElement;
        var expected = new[] { "schemaVersion", "product", "appVersion", "apiVersion", "instanceId", "pid", "startedFileTime", "port" };
        if (record.ValueKind != JsonValueKind.Object || record.EnumerateObject().Count() != expected.Length
            || !record.EnumerateObject().Select(property => property.Name).ToHashSet(StringComparer.Ordinal).SetEquals(expected))
            throw new InvalidDataException("Runtime registration must contain exactly the eight public metadata fields.");
        if (!record.GetProperty("schemaVersion").TryGetInt32(out var schemaVersion) || schemaVersion != 1
            || record.GetProperty("product").GetString() != "PowerSupplyStudio"
            || record.GetProperty("appVersion").ValueKind != JsonValueKind.String
            || record.GetProperty("apiVersion").GetString() != "1.4.0"
            || record.GetProperty("instanceId").GetString() != InstanceId
            || !record.GetProperty("pid").TryGetInt32(out var pid) || pid != Process.Id
            || record.GetProperty("startedFileTime").ValueKind != JsonValueKind.String
            || record.GetProperty("startedFileTime").GetString() != StartedFileTime.ToString(CultureInfo.InvariantCulture)
            || !record.GetProperty("port").TryGetInt32(out var port) || port != Endpoint.Port)
            throw new InvalidDataException("Runtime registration does not match API 1.4.0, bootstrap and live process creation time.");
    }

    internal static void CheckNoCredentials(string text, IEnumerable<string> credentials)
    {
        if (credentials.Any(credential => !string.IsNullOrEmpty(credential) && text.Contains(credential, StringComparison.Ordinal)))
            throw new InvalidDataException("A child process exposed a test credential outside its bootstrap pipe.");
    }

    private async Task CheckOutputAsync()
    {
        CheckNoCredentials(await standardOutput, new[] { Token });
        CheckNoCredentials(await standardError, new[] { Token });
    }

    internal async Task StopAsync()
    {
        Process.StandardInput.Close();
        using var stopTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await Process.WaitForExitAsync(stopTimeout.Token);
        await CheckOutputAsync();
        if (Process.ExitCode != 0)
            throw new InvalidOperationException($"Host shutdown returned {Process.ExitCode}.");
        if (File.Exists(RegistrationPath))
            throw new InvalidDataException("Graceful offline host exit left its runtime registration behind.");
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            if (!Process.HasExited)
            {
                Process.Kill(entireProcessTree: true);
                await Process.WaitForExitAsync();
            }
            await CheckOutputAsync();
        }
        finally
        {
            Token = string.Empty;
            Process.Dispose();
        }
    }
}

static class NativeMethods
{
    internal delegate bool EnumWindowsCallback(nint handle, nint parameter);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool EnumWindows(EnumWindowsCallback callback, nint parameter);

    [DllImport("user32.dll")]
    internal static extern uint GetWindowThreadProcessId(nint handle, out uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool IsWindowVisible(nint handle);
}
