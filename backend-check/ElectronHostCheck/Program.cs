using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

var projectRoot = FindProjectRoot(AppContext.BaseDirectory);
var hostPath = Path.Combine(projectRoot, "bin", "Release", "net9.0-windows10.0.19041.0", "PowerSupplyStudio.exe");
if (!File.Exists(hostPath)) throw new FileNotFoundException("Release backend executable was not built.", hostPath);

using var process = new Process
{
    StartInfo = new ProcessStartInfo
    {
        FileName = hostPath,
        Arguments = "--electron-host --no-hardware",
        UseShellExecute = false,
        RedirectStandardInput = true,
        RedirectStandardOutput = true,
        RedirectStandardError = true,
        CreateNoWindow = true,
        WorkingDirectory = projectRoot
    }
};

string? token = null;
bool started = false;
try
{
    if (!process.Start()) throw new InvalidOperationException("Could not start the hidden .NET host.");
    started = true;
    var stderrTask = process.StandardError.ReadToEndAsync();
    using var startupTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
    while (true)
    {
        var line = await process.StandardOutput.ReadLineAsync(startupTimeout.Token);
        if (line is null) throw new InvalidDataException("Host closed stdout before bootstrap.");
        if (line.StartsWith("PSS_ELECTRON_ERROR ", StringComparison.Ordinal))
            throw new InvalidOperationException("Host startup failed: " + line["PSS_ELECTRON_ERROR ".Length..]);
        if (!line.StartsWith("PSS_ELECTRON_BOOTSTRAP ", StringComparison.Ordinal)) continue;
        using var bootstrap = JsonDocument.Parse(line["PSS_ELECTRON_BOOTSTRAP ".Length..]);
        var root = bootstrap.RootElement;
        var endpoint = root.GetProperty("endpoint").GetString() ?? throw new InvalidDataException("Missing endpoint.");
        token = root.GetProperty("token").GetString() ?? throw new InvalidDataException("Missing token.");
        if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttp
            || uri.Host != "127.0.0.1" || uri.Port is < 1 or > 65535 || token.Length != 64)
            throw new InvalidDataException("Host returned an invalid bootstrap payload.");

        using var client = new HttpClient { BaseAddress = uri, Timeout = TimeSpan.FromSeconds(5) };
        using var denied = await client.GetAsync("/api/v1/state");
        if (denied.StatusCode != HttpStatusCode.Unauthorized)
            throw new InvalidDataException("Local API did not reject a request without the per-process bearer token.");
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/v1/state");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        using var response = await client.SendAsync(request);
        response.EnsureSuccessStatusCode();
        using var state = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        if (state.RootElement.GetProperty("sourceKind").GetString() != "none"
            || state.RootElement.GetProperty("isConnected").GetBoolean())
            throw new InvalidDataException("No-hardware host unexpectedly created a device session.");

        using var scanRequest = new HttpRequestMessage(HttpMethod.Post, "/api/v1/ble/scan/start")
        {
            Content = new StringContent("{}", System.Text.Encoding.UTF8, "application/json")
        };
        scanRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        scanRequest.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString("N"));
        using var scanResponse = await client.SendAsync(scanRequest);
        if (scanResponse.StatusCode != HttpStatusCode.Conflict)
            throw new InvalidDataException("No-hardware host did not refuse BLE scanning.");
        using var scanError = JsonDocument.Parse(await scanResponse.Content.ReadAsStringAsync());
        if (scanError.RootElement.GetProperty("code").GetString() != "hardware_disabled")
            throw new InvalidDataException("No-hardware BLE refusal returned an unexpected error.");

        Console.WriteLine("PASS: child host bootstraps a dynamic loopback API; bearer auth gates state; no-hardware mode rejects BLE scanning.");
        break;
    }

    await process.StandardInput.WriteLineAsync("shutdown");
    process.StandardInput.Close();
    using var stopTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
    await process.WaitForExitAsync(stopTimeout.Token);
    if (process.ExitCode != 0)
        throw new InvalidOperationException($"Host shutdown returned {process.ExitCode}: {await stderrTask}");
    var stderr = await stderrTask;
    if (!string.IsNullOrWhiteSpace(token) && stderr.Contains(token, StringComparison.Ordinal))
        throw new InvalidDataException("Host leaked its bootstrap token to stderr.");
    Console.WriteLine("PASS: parent pipe closure triggers graceful host teardown without logging the token.");
}
finally
{
    token = null;
    if (started && !process.HasExited)
    {
        process.Kill(entireProcessTree: true);
        await process.WaitForExitAsync();
    }
}

static string FindProjectRoot(string path)
{
    for (var current = new DirectoryInfo(path); current is not null; current = current.Parent)
        if (File.Exists(Path.Combine(current.FullName, "PowerSupplyStudio.csproj"))) return current.FullName;
    throw new DirectoryNotFoundException("Could not locate PowerSupplyStudio.csproj from test output directory.");
}
