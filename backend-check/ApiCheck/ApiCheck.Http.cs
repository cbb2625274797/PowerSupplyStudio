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
        Check(contractRoutes.Sum(route => route.Value.EnumerateObject().Count()) == 49, "OpenAPI exposes exactly 49 API operations");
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

    // A 50 ms UI tick can still be displaying the preceding 20 ms simulation
    // sample after a successful manual change. Reproduce that skew without a
    // real device, a wall-clock race or another write to the session.
    private static async Task SimulationOutputSnapshot(PowerSupplyStudio.ViewModels.MainViewModel vm, bool enabled)
    {
        Check(vm.ApiSession is SimulatedSession sim && sim.OutputEnabled == enabled && !vm.IsReplaying,
            "test requires a confirmed live simulation output");
        var displayed = vm.OutputOn;
        try
        {
            Put(vm, "_outputOn", !enabled);
            var state = await new MainViewModelApiBackend(vm, hardwareEnabled: false).GetStateAsync(CancellationToken.None);
            Check(state.OutputOn == enabled && vm.OutputOn != enabled,
                "simulation readback must use the actual session switch, not an older display sample");
        }
        finally { Put(vm, "_outputOn", displayed); }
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
        await SimulationOutputSnapshot(vm, true);
        await Error(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = "malformed" }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = Guid.NewGuid().ToString("N") }, 409, "stale_session");
        Check(vm.ApiSession is { OutputEnabled: true }, "malformed and stale emergency requests do not change output");
        var emergency = await Send(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = id });
        Check(emergency.GetProperty("outcome").GetString() == "confirmed"
            && !emergency.GetProperty("state").GetProperty("outputOn").GetBoolean(), "emergency shutdown cancels the current write path and confirms output off");
        await SimulationOutputSnapshot(vm, false);
        Pass("simulation ON/OFF snapshots ignore a stale UI timer sample after manual and emergency changes");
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
        discovery().DelayStopCompletion = true;
        var stopping = Send(http, "POST", "/api/v1/ble/scan/stop", new { });
        await Eventually(() => discovery().Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping,
            "fake scan did not enter Stopping");
        Check(!stopping.IsCompleted && vm.IsScanning, "scan remains active while stop confirmation is pending");
        discovery().CompleteStop();
        await stopping;
        Check(!vm.IsScanning, "scan stop waits for the terminal Stopped notification");
        Pass("scan-only discovery, injected stop failures, asynchronous stop confirmation and terminal state");
    }

    private static async Task ScanStopConnectGuardCheck()
    {
        var directory = Directory.CreateTempSubdirectory("pss-scan-connect-offline-");
        FakeDiscovery? discovery = null;
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName), () => discovery = new FakeDiscovery(),
            scanAutoStopTimeout: TimeSpan.FromSeconds(20), scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        try
        {
            await vm.ApiStartScanOnlyAsync(CancellationToken.None);
            discovery!.DelayStopCompletion = true;
            var stop = vm.ApiStopScanOnlyAsync(CancellationToken.None);
            await Eventually(() => discovery.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping,
                "fake scan did not remain in Stopping");
            try
            {
                await stop;
                throw new InvalidDataException("stop should remain unconfirmed while the watcher is Stopping");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "operation_unconfirmed", "asynchronous stop timeout is reported as unconfirmed");
            }

            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("connection must not start while scan stop is unconfirmed");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "operation_unconfirmed", "connect waits for confirmed scan stop");
            }
            Check(vm.ApiSession is null && discovery.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping,
                "unconfirmed scan stop never constructs a BLE session");
            discovery.CompleteStop();
            await Eventually(() => !vm.IsScanning, "terminal fake stop did not clear scanning state");
            Pass("stop-then-connect gate refuses to construct a BLE session until Stopped is confirmed");
        }
        finally
        {
            if (discovery?.Status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
                discovery.CompleteStop();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task BleDiscoveryFreshnessCheck()
    {
        var directory = Directory.CreateTempSubdirectory("pss-discovery-freshness-offline-");
        FakeDiscovery? discovery = null;
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName), () => discovery = new FakeDiscovery(),
            scanAutoStopTimeout: TimeSpan.FromSeconds(20), scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        try
        {
            await vm.ApiStartScanOnlyAsync(CancellationToken.None);
            var source = discovery ?? throw new InvalidDataException("Freshness fixture did not create a discovery service.");
            source.LastSeenUtc = DateTimeOffset.UtcNow.AddMinutes(-1);
            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("an expired discovery entry must not connect");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "stale_device", "expired discovery timestamp reports stale_device");
            }

            source.LastSeenUtc = DateTimeOffset.UtcNow.AddSeconds(1);
            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("a future discovery timestamp must not connect");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "stale_device", "future discovery timestamp reports stale_device");
            }

            source.LastSeenUtc = DateTimeOffset.UtcNow.AddSeconds(-14);
            source.StayActiveOnStop = true;
            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("a discovery entry inside the 15-second window should reach the guarded scan stop");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "operation_unconfirmed", "discovery timestamp inside the 15-second window is accepted");
            }

            source.LastSeenUtc = DateTimeOffset.UtcNow.AddSeconds(-16);
            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("a discovery entry beyond the 15-second window must not connect");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "stale_device", "discovery timestamp beyond the 15-second window is rejected");
            }

            source.LastSeenUtc = DateTimeOffset.UtcNow;
            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("a fresh device should pass freshness validation then reach the guarded scan stop");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "operation_unconfirmed", "fresh discovery timestamp passes freshness validation");
            }
            Check(vm.ApiSession is null, "freshness refusal path never constructs a BLE session");
            source.StayActiveOnStop = false;
            source.CompleteStop();
            await Eventually(() => !vm.IsScanning, "freshness fake scan did not clear after stop");
            Pass("BLE connect rejects expired/future discovery timestamps and accepts a fresh timestamp without reaching hardware");
        }
        finally
        {
            if (discovery?.Status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
                discovery.CompleteStop();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task RecordingTransitionGuardCheck()
    {
        var directory = Directory.CreateTempSubdirectory("pss-recording-transition-offline-");
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName), () => new FakeDiscovery());
        var gate = (SemaphoreSlim)Field(vm, "_sessionGate").GetValue(vm)!;
        var replayFileName = "recording-transition.csv";
        var replayPath = Path.Combine(directory.FullName, "recordings", replayFileName);
        Directory.CreateDirectory(Path.GetDirectoryName(replayPath)!);
        await File.WriteAllTextAsync(replayPath,
            "timestamp_utc,voltage_V,current_A,power_W,temperature_C,energy_Wh,capacity_Ah,output_on,mode\n"
            + "2026-01-01T00:00:00.0000000+00:00,1,0,0,20,0,0,False,Off\n"
            + "2026-01-01T00:01:00.0000000+00:00,1,0,0,20,0,0,False,Off\n");
        try
        {
            await vm.ApiStartSimulationAsync(CancellationToken.None);
            var session = vm.ApiSession;
            var telemetry = vm.TelemetrySource;
            Check(session is not null && telemetry is not null, "simulation fixture provides a live telemetry source");

            await gate.WaitAsync();
            var recordingStart = vm.ApiStartRecordingAsync(CancellationToken.None);
            var uiSimulationDuringStart = (Task)Call(vm, "StartSimulationAsync", (object?)null)!;
            var connectDuringStart = (Task)Call(vm, "ConnectCoreAsync",
                new PowerSupplyStudio.Bluetooth.BleDeviceItem(1, "DP200", -50, DateTimeOffset.UtcNow),
                false, CancellationToken.None)!;
            var disconnectDuringStart = (Task)Call(vm, "DisconnectCoreAsync", session, CancellationToken.None)!;
            await Task.Delay(25);
            Check(!recordingStart.IsCompleted && !uiSimulationDuringStart.IsCompleted
                && !connectDuringStart.IsCompleted && !disconnectDuringStart.IsCompleted,
                "recording, simulation, connect, and disconnect are queued behind the held session gate");
            gate.Release();

            await recordingStart;
            await uiSimulationDuringStart;
            Check(vm.IsRecording && ReferenceEquals(vm.ApiSession, session) && ReferenceEquals(vm.TelemetrySource, telemetry),
                "UI simulation rechecks recording under the gate without replacing the active source");
            try
            {
                await connectDuringStart;
                throw new InvalidDataException("ConnectCoreAsync must recheck recording after acquiring the session gate");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "recording_active", "connect rechecks recording under the session gate");
            }
            try
            {
                await disconnectDuringStart;
                throw new InvalidDataException("DisconnectCoreAsync must recheck recording after acquiring the session gate");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "recording_active", "disconnect rechecks recording under the session gate");
            }
            Check(vm.IsRecording && ReferenceEquals(vm.ApiSession, session) && ReferenceEquals(vm.TelemetrySource, telemetry),
                "recording start wins the gate without losing the active session or telemetry source");
            try
            {
                await vm.ApiConnectDeviceAsync("000000000001", CancellationToken.None);
                throw new InvalidDataException("API BLE connect must not replace a session while recording");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "recording_active", "API BLE connect refuses an active recording");
            }
            await vm.ApiStopRecordingAsync(CancellationToken.None);

            await gate.WaitAsync();
            var recordingDuringApiLoad = vm.ApiStartRecordingAsync(CancellationToken.None);
            var apiReplayDuringStart = vm.ApiStartReplayAsync(replayFileName, CancellationToken.None);
            gate.Release();
            await recordingDuringApiLoad;
            try
            {
                await apiReplayDuringStart;
                throw new InvalidDataException("API replay must recheck recording after loading the CSV");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "recording_active", "API replay refuses a recording that starts during CSV loading");
            }
            Check(vm.IsRecording && !vm.IsReplaying && ReferenceEquals(vm.TelemetrySource, telemetry),
                "API replay load race leaves the recording telemetry source intact");
            await vm.ApiStopRecordingAsync(CancellationToken.None);

            await gate.WaitAsync();
            var recordingDuringUiLoad = vm.ApiStartRecordingAsync(CancellationToken.None);
            var uiReplayDuringStart = (Task)Call(vm, "LoadCsvAsync", replayPath)!;
            gate.Release();
            await recordingDuringUiLoad;
            await uiReplayDuringStart;
            Check(vm.IsRecording && !vm.IsReplaying && ReferenceEquals(vm.ApiSession, session)
                && ReferenceEquals(vm.TelemetrySource, telemetry),
                "UI replay rechecks recording after loading and does not swap the telemetry source");
            await vm.ApiStopRecordingAsync(CancellationToken.None);

            await vm.ApiStartReplayAsync(replayFileName, CancellationToken.None);
            Check(vm.IsReplaying, "API replay installs under the session gate");
            try
            {
                await vm.ApiStartRecordingAsync(CancellationToken.None);
                throw new InvalidDataException("recording start must reject replay after acquiring the session gate");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "no_live_telemetry", "recording start rejects an active replay under the session gate");
            }
            Check(vm.IsReplaying && !vm.IsRecording, "failed recording start leaves replay active and unmodified");
            await vm.ApiStopReplayAsync();
            Pass("session-gated recording, BLE connect/disconnect, and UI/API replay transitions preserve the active telemetry source");
        }
        finally
        {
            if (vm.IsRecording) await vm.ApiStopRecordingAsync(CancellationToken.None);
            if (vm.IsReplaying) await vm.ApiStopReplayAsync();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task RecordingLostSessionCleanupCheck()
    {
        var directory = Directory.CreateTempSubdirectory("pss-recording-lost-session-offline-");
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName), () => new FakeDiscovery());
        try
        {
            await vm.ApiStartSimulationAsync(CancellationToken.None);
            var session = vm.ApiSession as PowerSupplyStudio.Core.SimulatedSession
                ?? throw new InvalidDataException("recording loss fixture did not create a simulated session");
            await session.DisconnectAsync();
            try
            {
                await vm.ApiStartRecordingAsync(CancellationToken.None);
                throw new InvalidDataException("recording must not start from a disconnected telemetry source");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "no_live_telemetry", "recording rejects a disconnected source before UI cleanup runs");
            }
            await Eventually(() => vm.ApiSession is null && !vm.IsRecording,
                "lost-session cleanup did not detach the stale source");

            await vm.ApiStartSimulationAsync(CancellationToken.None);
            var activeSession = vm.ApiSession as PowerSupplyStudio.Core.SimulatedSession
                ?? throw new InvalidDataException("recording cleanup fixture did not restart simulation");
            await vm.ApiStartRecordingAsync(CancellationToken.None);
            Check(vm.IsRecording, "recording cleanup fixture started an active recording");
            await activeSession.DisconnectAsync();
            await Eventually(() => vm.ApiSession is null && !vm.IsRecording,
                "active recording was not stopped after the live session was lost");
            Check(vm.RecordingPath is null, "lost-session cleanup clears the recording path");
            Pass("recording requires a live source and automatically flushes when the session is lost");
        }
        finally
        {
            if (vm.IsRecording) await vm.ApiStopRecordingAsync(CancellationToken.None);
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task ScanAutoStopChecks()
    {
        var directory = Directory.CreateTempSubdirectory("pss-scan-timeout-offline-");
        FakeDiscovery? discovery = null;
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName), () => discovery = new FakeDiscovery(),
            scanAutoStopTimeout: TimeSpan.FromMilliseconds(80), scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task? held = null;
        try
        {
            await vm.ApiStartScanOnlyAsync(CancellationToken.None);
            held = vm.ApiExecuteExclusiveAsync(async () => { entered.TrySetResult(); await release.Task; }, CancellationToken.None);
            await entered.Task;
            await Task.Delay(150);
            Check(vm.IsScanning && discovery?.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started,
                "auto-stop waits for an active UI/API scheduler lease");
            release.TrySetResult();
            await held;
            await Eventually(() => !vm.IsScanning
                && discovery?.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopped,
                "fake BLE scan did not auto-stop after its configured deadline");
            Pass("BLE scans auto-stop after the configured deadline and serialize behind UI/API operations");
        }
        finally
        {
            release.TrySetResult();
            if (held is not null) await held;
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task ScanCreatedStartChecks()
    {
        var directory = Directory.CreateTempSubdirectory("pss-scan-created-offline-");
        FakeDiscovery? discovery = null;
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName),
            () => discovery = new FakeDiscovery { DelayStartCompletion = true },
            scanAutoStopTimeout: TimeSpan.FromMilliseconds(80), scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        try
        {
            try
            {
                await vm.ApiExecuteExclusiveAsync(
                    () => vm.ApiStartScanOnlyAsync(CancellationToken.None), CancellationToken.None);
                throw new InvalidDataException("API scan start must not confirm an unresolved Created watcher");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "operation_unconfirmed", "Created scan start reports an unconfirmed state");
            }
            var createdDiscovery = discovery ?? throw new InvalidDataException("Created scan fixture did not create a discovery service.");
            Check(vm.IsScanning && createdDiscovery.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Created,
                "Created watcher remains guarded after API start times out");
            await Task.Delay(350);
            createdDiscovery.CompleteStart();
            await Eventually(() => !vm.IsScanning
                && createdDiscovery.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopped,
                "late Started transition was not caught by the retained auto-stop task");
            Pass("Created scan start stays unconfirmed and a late Started watcher is eventually auto-stopped");
        }
        finally
        {
            if (discovery?.Status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
                discovery.CompleteStop();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
    }

    private static async Task ScanSourceReplacementCheck()
    {
        var directory = Directory.CreateTempSubdirectory("pss-scan-source-offline-");
        FakeDiscovery? discovery = null;
        var vm = new PowerSupplyStudio.ViewModels.MainViewModel(
            new PowerSupplyStudio.Storage.SettingsStore(directory.FullName), () => discovery = new FakeDiscovery(),
            scanAutoStopTimeout: TimeSpan.FromSeconds(20), scanStopConfirmationTimeout: TimeSpan.FromMilliseconds(100));
        try
        {
            await vm.ApiExecuteExclusiveAsync(
                () => vm.ApiStartScanOnlyAsync(CancellationToken.None), CancellationToken.None);
            var staleSource = discovery!;
            staleSource.DelayStopCompletion = true;
            var stopping = vm.ApiExecuteExclusiveAsync(
                () => vm.ApiStopScanOnlyAsync(CancellationToken.None), CancellationToken.None);
            await Eventually(() => staleSource.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping,
                "stale-source fake scan did not enter Stopping");

            Call(vm, "CancelScanAutoStop");
            Call(vm, "ReplaceDiscoveryService");
            var currentSource = discovery!;
            currentSource.Start();
            Call(vm, "ScheduleScanAutoStop");
            staleSource.CompleteStop();
            try
            {
                await stopping;
                throw new InvalidDataException("stale stop completion must not report the replacement scan stopped");
            }
            catch (ApiRequestException exception)
            {
                Check(exception.Code == "operation_unconfirmed", "stale source completion is not accepted for the current scan");
            }
            Check(vm.IsScanning && currentSource.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started,
                "late completion of source A does not clear source B scanning state");

            currentSource.AbortOnStop = true;
            await vm.ApiExecuteExclusiveAsync(
                () => vm.ApiStopScanOnlyAsync(CancellationToken.None), CancellationToken.None);
            Check(!vm.IsScanning && currentSource.Status == Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Aborted,
                "Aborted is a confirmed terminal inactive state");
            Pass("stale stop completion cannot clear a replacement scan; Aborted is terminal and idempotent");
        }
        finally
        {
            if (discovery?.Status is Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Started
                or Windows.Devices.Bluetooth.Advertisement.BluetoothLEAdvertisementWatcherStatus.Stopping)
                discovery.CompleteStop();
            await vm.DisposeAsync();
            directory.Delete(true);
        }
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
