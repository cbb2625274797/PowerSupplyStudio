using System.IO;
using System.Net.Http;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using PowerSupplyStudio.Api;

internal static partial class Program
{
    private static async Task SecurityChecks(HttpClient http, ApiHost host)
    {
        using (var unauthenticated = new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false }) { BaseAddress = http.BaseAddress })
        {
            await Error(unauthenticated, "GET", "/api/v1/state", null, 401, "unauthorized");
            await Error(unauthenticated, "GET", "/api/v1/state?token=not-an-authentication-channel", null, 401, "unauthorized");
        }
        await Error(http, "GET", "/api/v1/state", null, 401, "unauthorized",
            request => request.Headers.Add("Authorization", "Basic dTpw"));
        await Error(http, "GET", "/api/v1/state", null, 401, "unauthorized",
            request => request.Headers.Add("Authorization", "Bearer " + new string('0', 64)));
        await Error(http, "GET", "/api/v1/state", null, 403, "invalid_host",
            request => request.Headers.Host = "localhost:" + http.BaseAddress!.Port);
        await Error(http, "GET", "/api/v1/state", null, 403, "invalid_host",
            request => request.Headers.Host = "127.0.0.1:1");
        await Error(http, "GET", "/api/v1/state", null, 405, "method_not_allowed",
            request => request.Method = HttpMethod.Options);
        await Error(http, "GET", "/api/v1/state", null, 403, "cookie_auth_forbidden",
            request => request.Headers.Add("Cookie", "session=wrong"));
        await Error(http, "PUT", "/api/v1/control/output", new { expectedSessionId = "none", enabled = false }, 403, "cross_site_forbidden",
            request => request.Headers.Add("Origin", "https://evil.example"));
        await Error(http, "PUT", "/api/v1/control/output", new { expectedSessionId = "none", enabled = false }, 403, "cross_site_forbidden",
            request => request.Headers.Add("Sec-Fetch-Site", "same-site"));
        await Error(http, "POST", "/api/v1/simulation/start", new { }, 400, "idempotency_key_required",
            key: "short");
        await Error(http, "POST", "/api/v1/simulation/start", new { }, 415, "json_required",
            request => request.Content = new StringContent("{}", System.Text.Encoding.UTF8, "text/plain"));
        await Error(http, "POST", "/api/v1/simulation/start", new { payload = new string('x', 65 * 1024) }, 413, "body_too_large");
        var key = Guid.NewGuid().ToString("N");
        var first = await Send(http, "POST", "/api/v1/simulation/start", new { }, 200, key: key);
        Check(first.GetProperty("outcome").GetString() == "confirmed", "simulation first idempotent request confirmed");
        await Error(http, "POST", "/api/v1/simulation/start", new { }, 409, "duplicate_operation", key: key);
        await Error(http, "POST", "/api/v1/simulation/start", new { changed = true }, 409, "idempotency_conflict", key: key);
        Check(host.IsRunning, "host remains running after refused requests");
        Pass("Bearer authentication, loopback Host policy, Origin/CORS, body method, duplicate/conflicting idempotency key");
    }

    private static async Task ContractCheck(HttpClient http, ApiHost host)
    {
        var document = await Send(http, "GET", "/openapi.json");
        var paths = document.GetProperty("paths");
        var expected = host.RegisteredRoutes.Where(pair => pair.Key != "/openapi.json")
            .ToDictionary(pair => pair.Key.Replace("{index:int}", "{index}"), pair => pair.Value, StringComparer.OrdinalIgnoreCase);
        var contractRoutes = paths.EnumerateObject().Where(property => property.Name != "/openapi.json").ToArray();
        Check(contractRoutes.Sum(route => route.Value.EnumerateObject().Count()) == 44, "OpenAPI exposes exactly 44 API operations");
        foreach (var route in contractRoutes)
        {
            Check(expected.TryGetValue(route.Name, out var methods), $"contract route missing at runtime: {route.Name}");
            Check(methods!.SetEquals(route.Value.EnumerateObject().Select(m => m.Name)), $"contract method mismatch: {route.Name}");
            foreach (var method in route.Value.EnumerateObject().Where(item => item.Name is "post" or "put" or "patch" or "delete"))
                Check(method.Value.GetProperty("parameters").EnumerateArray().Any(parameter =>
                    parameter.TryGetProperty("$ref", out var reference)
                    && reference.GetString() == "#/components/parameters/IdempotencyKey"),
                    $"Idempotency-Key contract missing: {method.Name} {route.Name}");
        }
        Check(!paths.GetProperty("/api/v1/telemetry/samples").GetProperty("get").GetProperty("responses").TryGetProperty("409", out _),
            "sample contract does not promise stale cursor 409");
        Check(document.GetProperty("components").GetProperty("schemas").GetProperty("State").GetProperty("properties")
            .GetProperty("limits").GetProperty("description").GetString()!.Contains("Null for hardware"), "hardware limits nullable contract");
        Check(document.GetProperty("info").GetProperty("version").GetString() == "1.4.0", "API contract version");
        foreach (var path in new[] { DeviceSettingsPath, DevicePresetsPath })
        {
            var route = paths.GetProperty(path);
            var session = route.GetProperty("get").GetProperty("parameters")[0];
            Check(session.GetProperty("name").GetString() == "expectedSessionId" && session.GetProperty("required").GetBoolean(), "session query required");
            var schemaName = route.GetProperty("put").GetProperty("requestBody").GetProperty("content").GetProperty("application/json")
                .GetProperty("schema").GetProperty("$ref").GetString()!.Split('/')[^1];
            var schema = document.GetProperty("components").GetProperty("schemas").GetProperty(schemaName);
            var patch = schema.GetProperty("properties").GetProperty("patch");
            Check(!schema.GetProperty("additionalProperties").GetBoolean() && !patch.GetProperty("additionalProperties").GetBoolean()
                && patch.GetProperty("minProperties").GetInt32() == 1, "closed DP200 patch schema");
        }
        var emergencyStop = paths.GetProperty("/api/v1/control/emergency-stop").GetProperty("post");
        Check(emergencyStop.GetProperty("requestBody").GetProperty("content").GetProperty("application/json")
            .GetProperty("schema").GetProperty("$ref").GetString() == "#/components/schemas/EmergencyStopRequest",
            "emergency stop uses its closed session request contract");
        var bleConnect = document.GetProperty("components").GetProperty("schemas").GetProperty("BleConnectRequest");
        Check(!bleConnect.GetProperty("additionalProperties").GetBoolean()
            && bleConnect.GetProperty("properties").GetProperty("address").GetProperty("pattern").GetString() == "^[0-9A-F]{12}$",
            "BLE connect contract requires a closed canonical address object");
        var bleDisconnect = document.GetProperty("components").GetProperty("schemas").GetProperty("BleDisconnectRequest");
        Check(!bleDisconnect.GetProperty("additionalProperties").GetBoolean()
            && bleDisconnect.GetProperty("properties").GetProperty("expectedSessionId").GetProperty("pattern").GetString() == "^[0-9a-fA-F]{32}$",
            "BLE disconnect contract requires a closed current-session object");
        Pass("OpenAPI routes match runtime methods and mutating operations declare Idempotency-Key");
    }

    private static async Task SimulationChecks(PowerSupplyStudio.ViewModels.MainViewModel vm, HttpClient http, string directory)
    {
        var state = await Send(http, "GET", "/api/v1/state");
        var id = state.GetProperty("sessionId").GetString()!;
        await Error(http, "POST", "/api/v1/ble/disconnect", new { expectedSessionId = id }, 409, "not_ble_session");
        Check(vm.ApiSession is SimulatedSession { IsConnected: true }, "BLE disconnect refuses simulation without changing its session");
        await Error(http, "PUT", "/api/v1/control/setpoints", new { expectedSessionId = id, voltage = 31, current = 1 }, 422, "invalid_request");
        await DeviceRequestChecks(http, id);
        var settings = await Send(http, "GET", "/api/v1/settings");
        Check(settings.GetProperty("presets").GetArrayLength() == 10, "settings preset snapshot");
        var invalidRate = await Send(http, "PUT", "/api/v1/settings/refresh", new { meterIndex = 3, waveIndex = 1 }, 422);
        Check(invalidRate.GetProperty("code").GetString() == "invalid_request", "refresh range rejected");
        await Send(http, "PUT", "/api/v1/settings/refresh", new { meterIndex = 0, waveIndex = 2 });
        await Send(http, "PUT", "/api/v1/settings/presets/0", new { name = "offline", voltage = 7.25, current = 0.5, enabled = true });
        var applied = await Send(http, "POST", "/api/v1/settings/presets/0/apply", new { expectedSessionId = id });
        Check(applied.GetProperty("state").GetProperty("voltageSetpoint").GetDouble() == 7.25
            && applied.GetProperty("state").GetProperty("currentSetpoint").GetDouble() == 0.5, "preset apply simulation readback");
        state = await Send(http, "GET", "/api/v1/state"); id = state.GetProperty("sessionId").GetString()!;
        var set = await Send(http, "PUT", "/api/v1/control/setpoints", new { expectedSessionId = id, voltage = 9.125, current = 0.25 });
        Check(set.GetProperty("outcome").GetString() == "confirmed"
            && set.GetProperty("state").GetProperty("voltageSetpoint").GetDouble() == 9.125
            && set.GetProperty("state").GetProperty("currentSetpoint").GetDouble() == 0.25, "simulation setpoint write/readback");
        var on = await Send(http, "PUT", "/api/v1/control/output", new { expectedSessionId = id, enabled = true });
        Check(on.GetProperty("state").GetProperty("outputOn").GetBoolean(), "simulation output confirmed");
        await Error(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = "malformed" }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = Guid.NewGuid().ToString("N") }, 409, "stale_session");
        Check(vm.ApiSession is { OutputEnabled: true }, "malformed and stale emergency requests do not change output");
        var emergency = await Send(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = id });
        Check(emergency.GetProperty("outcome").GetString() == "confirmed"
            && !emergency.GetProperty("state").GetProperty("outputOn").GetBoolean(), "emergency shutdown cancels the current write path and confirms output off");
        var batch = await Send(http, "GET", "/api/v1/telemetry/samples?limit=32");
        Check(batch.GetProperty("samples").GetArrayLength() <= 32 && batch.GetProperty("sourceKind").GetString() == "simulation", "bounded simulated wave sample read");
        var epoch = batch.GetProperty("epoch").GetString();
        var ahead = await Send(http, "GET", $"/api/v1/telemetry/samples?cursor={long.MaxValue}&limit=1&epoch={epoch}");
        Check(ahead.GetProperty("requestedCursor").GetInt64() == ahead.GetProperty("nextCursor").GetInt64()
            && ahead.GetProperty("samples").GetArrayLength() == 0, "future cursor fields are consistently clamped");
        var changedEpoch = await Send(http, "GET", $"/api/v1/telemetry/samples?cursor=999&limit=1&epoch={Guid.NewGuid()}");
        Check(changedEpoch.GetProperty("requestedCursor").GetInt64() == changedEpoch.GetProperty("oldestCursor").GetInt64()
            && changedEpoch.GetProperty("lostSamples").GetInt64() == 0, "stale epoch resumes at current oldest without 409");
        var latest = await Send(http, "GET", "/api/v1/telemetry/latest");
        Check(latest.GetProperty("sample").ValueKind == JsonValueKind.Object, "simulation latest telemetry");
        var automation = await Send(http, "GET", "/api/v1/automation");
        Check(automation.GetProperty("events").GetArrayLength() <= 100, "bounded automation event snapshot");
        Check((await Send(http, "GET", "/api/v1/ble/devices")).ValueKind == JsonValueKind.Array, "device snapshot without BLE scan");
        Check((await Send(http, "GET", "/api/v1/logs?limit=10")).GetArrayLength() <= 10, "bounded logs");
        var limits = await Send(http, "PUT", "/api/v1/control/limits", new { expectedSessionId = id, ovp = 20d, ocp = 2d, opp = 50d });
        Check(limits.GetProperty("state").GetProperty("limits").GetProperty("ovp").GetDouble() == 20, "simulation protection limits confirmed");
        await Send(http, "PUT", "/api/v1/control/output", new { expectedSessionId = id, enabled = false });
        var clear = await Send(http, "POST", "/api/v1/control/fault/clear", new { expectedSessionId = id });
        Check(!clear.GetProperty("state").GetProperty("outputOn").GetBoolean(), "fault clear doesn't enable output");
        await Send(http, "POST", "/api/v1/settings/save", new { });
        Check(File.Exists(Path.Combine(directory, "settings.json")), "settings persisted only under temporary directory");
        await Send(http, "POST", "/api/v1/recording/start", new { expectedSessionId = id });
        await Task.Delay(100);
        await Send(http, "POST", "/api/v1/recording/stop", new { expectedSessionId = id });
        Check(Directory.Exists(Path.Combine(directory, "recordings")), "recording path confined to temporary injected root");
        await Error(http, "PUT", "/api/v1/control/output", new { expectedSessionId = "stale", enabled = false }, 409, "stale_session");
        await Send(http, "PUT", "/api/v1/control/output", new { expectedSessionId = id, enabled = false });
        Check(vm.ApiSession is not null, "simulation retained for later isolated checks");
        Pass("simulation startup, bounded telemetry, setpoint/output/limits/fault/preset/settings/recording checks");
    }

    private static async Task ScanChecks(PowerSupplyStudio.ViewModels.MainViewModel vm, HttpClient http, Func<FakeDiscovery> discovery)
    {
        await Send(http, "POST", "/api/v1/ble/scan/start", new { });
        Check(discovery().Starts == 1 && vm.IsScanning, "API scan starts injected discovery only");
        var devices = await Send(http, "GET", "/api/v1/ble/devices");
        Check(devices.GetArrayLength() <= 1 && vm.ApiSession is PowerSupplyStudio.Core.SimulatedSession, "scan does not auto-connect or replace simulation");
        discovery().ThrowOnStop = true;
        await Error(http, "POST", "/api/v1/ble/scan/stop", new { }, 409, "operation_unconfirmed");
        Check(vm.IsScanning, "failed scan stop remains marked scanning");
        discovery().ThrowOnStop = false;
        discovery().StayActiveOnStop = true;
        await Error(http, "POST", "/api/v1/ble/scan/stop", new { }, 409, "operation_unconfirmed");
        discovery().StayActiveOnStop = false;
        await Send(http, "POST", "/api/v1/ble/scan/stop", new { });
        Check(!vm.IsScanning, "scan stop only confirms inactive status");
        Pass("scan-only discovery, injected failure/still-active errors and stop confirmation");
    }

    private static async Task BusyChecks(PowerSupplyStudio.ViewModels.MainViewModel vm, HttpClient http)
    {
        var id = (await Send(http, "GET", "/api/v1/state")).GetProperty("sessionId").GetString();
        var before = vm.ApiSession!.VoltageSetpoint;
        vm.ApiAutomationEngine.Timer.TotalSeconds = 60;
        vm.ApiAutomationEngine.RunTimerCommand.Execute(null);
        await Eventually(() => vm.Automation.IsRunning, "simulation timer did not start");
        try
        {
            await Error(http, "POST", "/api/v1/settings/presets/0/apply", new { expectedSessionId = id }, 409, "busy");
            Check(vm.ApiSession.VoltageSetpoint == before, "busy preset did not change setpoints");
        }
        finally { await vm.ApiAutomationEngine.StopAsync(); }

        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var held = vm.ApiExecuteExclusiveAsync(async () => { entered.TrySetResult(); await release.Task; return true; }, CancellationToken.None);
        await entered.Task;
        try
        {
            await Error(http, "POST", "/api/v1/settings/save", new { }, 409, "busy");
            var persistedRules = vm.CurrentCaptureRules;
            var rejectedRules = new CaptureRuleSet(CaptureMatchMode.Any,
                [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 29.9)], 0, 0, true, false);
            await Error(http, "PUT", "/api/v1/trigger/config", rejectedRules, 409, "busy");
            Check(ReferenceEquals(persistedRules, vm.CurrentCaptureRules),
                "trigger configuration busy refusal does not replace the in-memory rules");
        }
        finally { release.TrySetResult(); await held; }
        await Send(http, "POST", "/api/v1/settings/save", new { });

        await Send(http, "PUT", "/api/v1/control/output", new { expectedSessionId = id, enabled = true });
        var emergencyEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var emergencyRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var normalLease = vm.ApiExecuteExclusiveAsync(async () =>
        {
            emergencyEntered.TrySetResult();
            await emergencyRelease.Task;
            return true;
        }, CancellationToken.None);
        await emergencyEntered.Task;
        try
        {
            var emergency = await Send(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = id });
            Check(emergency.GetProperty("outcome").GetString() == "confirmed"
                && !emergency.GetProperty("state").GetProperty("outputOn").GetBoolean(),
                "emergency bypasses a normal UI/API scheduler lease and confirms output off");
        }
        finally
        {
            emergencyRelease.TrySetResult();
            await normalLease;
        }

        await Send(http, "PUT", "/api/v1/control/output", new { expectedSessionId = id, enabled = true });
        var manualEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var manualSession = vm.ApiSession ?? throw new InvalidDataException("simulation session disappeared before manual cancellation check");
        var manual = vm.ApiAutomationEngine.ExecuteManualAsync(manualSession, async token =>
        {
            manualEntered.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
        });
        await manualEntered.Task;
        var manualCancelled = false;
        try
        {
            var emergency = await Send(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = id });
            try { await manual; }
            catch (OperationCanceledException) { manualCancelled = true; }
            Check(emergency.GetProperty("outcome").GetString() == "confirmed"
                && !emergency.GetProperty("state").GetProperty("outputOn").GetBoolean()
                && manualCancelled, "emergency cancels a pending manual transaction before its serialized output-off write");
        }
        finally
        {
            if (!manual.IsCompleted)
            {
                try { await manual; }
                catch (OperationCanceledException) { manualCancelled = true; }
            }
        }

        Pass("preset/automation write-gate and shared UI/API scheduler conflicts return 409 busy without writes; emergency remains out of band");
    }

    private static async Task LogChecks(PowerSupplyStudio.ViewModels.MainViewModel vm, HttpClient http)
    {
        const string privatePath = @"C:\Users\Jane Doe\AppData\Local\PowerSupplyStudio\recordings\telemetry.csv";
        var addressBytes = Enumerable.Range(0, 6).Select(index => (byte)(0xA0 + index)).ToArray();
        var compactAddress = Convert.ToHexString(addressBytes);
        var separatedAddress = string.Join(':', addressBytes.Select(value => value.ToString("X2")));
        Call(vm, "AddLog", "INFO", privatePath);
        Call(vm, "AddLog", "INFO", "BLE compact " + compactAddress + "; separated " + separatedAddress);
        var logs = await Send(http, "GET", "/api/v1/logs?limit=20");
        var text = string.Join("\n", logs.EnumerateArray().Select(item => item.GetProperty("message").GetString()));
        Check(!text.Contains("Jane Doe", StringComparison.Ordinal) && !text.Contains("AppData", StringComparison.Ordinal), "path with spaces fully redacted");
        Check(!text.Contains(compactAddress, StringComparison.Ordinal) && !text.Contains(separatedAddress, StringComparison.Ordinal),
            "compact and separated BLE addresses redacted independently of paths");
        Pass("path-with-spaces and compact BLE address log redaction");
    }

    private static async Task ConcurrencyAndShutdownChecks(MainViewModelApiBackend backend)
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var scheduler = new PowerSupplyStudio.Core.OperationScheduler();
        var active = scheduler.ExecuteAsync(async () => { entered.TrySetResult(); await release.Task; });
        await entered.Task;
        try
        {
            await scheduler.ExecuteAsync(() => Task.CompletedTask);
            throw new InvalidDataException("scheduler should reject overlap");
        }
        catch (PowerSupplyStudio.Core.OperationBusyException) { }
        release.TrySetResult();
        await active;
        await scheduler.DrainAsync();
        Pass("operation scheduler busy conflict is typed and releases only after completion");
    }
}
