using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Text.Json;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Recording;

internal static partial class Program
{
    private const string DeviceSettingsPath = "/api/v1/dp200/settings";
    private const string DevicePresetsPath = "/api/v1/dp200/presets";

    private static async Task DeviceRequestChecks(HttpClient http, string id)
    {
        var revision = Guid.NewGuid().ToString("N");
        foreach (var path in new[] { DeviceSettingsPath, DevicePresetsPath })
        {
            foreach (var query in new[] { "", "?expectedSessionId=none", $"?expectedSessionId={id}&expectedSessionId={id}",
                $"?expectedSessionId={id}&raw=true" })
                await Error(http, "GET", path + query, null, 422, "invalid_request");
            await Error(http, "GET", path + "?expectedSessionId=" + id, null, 409, "not_controllable");
            await Error(http, "GET", path + "?expectedSessionId=" + revision, null, 409, "stale_session");
            var body = new Dictionary<string, object?> { ["expectedSessionId"] = id, ["expectedRevision"] = revision };
            bool presets = path == DevicePresetsPath;
            if (presets) body["index"] = 0;
            object[] invalid = presets
                ? [new { ovpMillivolts = 30001 }, new { ocpMilliamps = -1 }, new { setMillivolts = 30001 }, new { setMilliamps = -1 }, new { activeIndex = 2 }, new { ocpMilliamps = "1" }]
                : [new { volumeLevel = 4 }, new { backlightLevel = 1 }, new { screenOffLevel = 7 }, new { overheatCelsius = 49 },
                    new { overpowerDeciwatts = 2151 }, new { reverseProtectionEnabled = 1 }, new { volumeLevel = 1.1 },
                    new { overheatCelsius = (int?)null }, new Dictionary<string, object> { ["VolumeLevel"] = 1 }, new { preservedFlags = 0 },
                    new { panelLocked = false, volumeLevel = 2 }, new { autoOutputEnabled = true, panelLocked = false },
                    new { autoOutputEnabled = "true" }, new { panelLocked = 0 }, new { wirelessSignalStrength = 7 }];
            foreach (var patch in invalid.Concat(new object[] { new { }, new { clearCapacity = true }, new { enabled = true }, new { raw = "00" }, 1 }))
            {
                body["patch"] = patch;
                await Error(http, "PUT", path, body, 422, "invalid_request");
            }
            body["patch"] = presets ? new { ovpMillivolts = 0, ocpMilliamps = 10000 } : new { screenOffLevel = 0, volumeLevel = 0, reverseProtectionEnabled = false };
            await Error(http, "PUT", path, body, 409, "not_controllable");
            foreach (var key in body.Keys.ToArray())
            {
                var missing = new Dictionary<string, object?>(body);
                missing.Remove(key);
                await Error(http, "PUT", path, missing, 422, "invalid_request");
            }
            if (presets)
                await Error(http, "PUT", path, new Dictionary<string, object?>(body) { ["index"] = 10 }, 422, "invalid_request");
            var raw = System.Text.Json.JsonSerializer.Serialize(body);
            var name = presets ? "ovpMillivolts" : "volumeLevel";
            foreach (var duplicate in new[] { raw.Replace($"\"{name}\":0", $"\"{name}\":1,\"{name}\":0"),
                raw.Insert(1, $"\"expectedSessionId\":\"{id}\","), raw.Insert(1, "\"output\":false,") })
                await Error(http, "PUT", path, body, 422, "invalid_request", request => request.Content =
                    new StringContent(duplicate, System.Text.Encoding.UTF8, "application/json"));
        }
        Pass("DP200 requests: session, closed schemas, duplicate keys, invalid ranges/types, simulation refusal");
    }

    private static async Task DeviceTransactionChecks(MainViewModel vm, HttpClient http, BleSession ble, string id,
        Func<Dp200Reply> off, Func<Dp200Reply> on, Func<Dp200Reply> fault, Func<Dp200Reply, Task> publish, CancellationToken token)
    {
        // Run the shipping worker against an isolated protocol responder. Only four device
        // settings opcodes are accepted; no GATT, output request or retry is possible here.
        byte[] settings = [0xE8, 3, 65, 10, 0xEF]; // 100.0 W, reserved flags and reverse protection set
        byte[] page = new byte[40];
        byte[] row = [0x88, 0x13, 100, 0, 0x70, 0x17, 0xF4, 1];
        for (int i = 0; i < 5; ++i) row.CopyTo(page, i * 8);
        var upper = page.ToArray();
        var meter = off;
        var writes = 0;
        var reads = 0;
        byte ack = 0;
        bool mismatch = false;
        byte? active = null;
        int permittedFlags = 0;
        bool editInactive = false;
        Task<Dp200Reply> Exchange(byte[] frame, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            byte command = frame[3];
            var reply = new Dp200Reply(command, null, [], false);
            switch (command)
            {
                case 0x20:
                    reads++;
                    return Task.FromResult(reply with { DeviceSettings = new Dp200DeviceSettings(settings) });
                case 6:
                    reads++;
                    var data = frame[5] == 0x1F ? page : upper;
                    return Task.FromResult(reply with { PresetPage = active.HasValue ? [active.Value, .. data] : data.ToArray() });
                case 0x21:
                    writes++;
                    Check(frame[4] == 5 && ((frame[9] ^ settings[4]) & 0x67) == permittedFlags, "only authorized settings flags change");
                    if (ack == 0 && !mismatch) settings = frame[5..10];
                    break;
                case 7:
                    writes++;
                    Check(frame[4] == 10 && frame[5] == 0 && frame[6] == 2, "M9 only, no group selection");
                    if (editInactive)
                        Check(active == 0 && frame.AsSpan(11, 4).SequenceEqual(upper.AsSpan(36, 4)), "inactive V/I preserves protection");
                    else Check(frame.AsSpan(7, 6).SequenceEqual(row.AsSpan(0, 6)), "OCP preserves V/I and OVP");
                    if (ack == 0 && !mismatch) frame.AsSpan(7, 8).CopyTo(upper.AsSpan(32));
                    break;
                default: throw new InvalidDataException("Unexpected command in DP200 settings transaction");
            }
            return Task.FromResult(reply with { AckStatus = ack });
        }
        async Task<System.Text.Json.JsonElement> Process(string path, object? body = null, int expectedWrites = 0,
            bool rejected = false, bool checkBusy = false)
        {
            reads = writes = 0;
            var pending = body == null ? Send(http, "GET", path + "?expectedSessionId=" + id)
                : Send(http, "PUT", path, body, rejected ? 409 : 200);
            await Eventually(() => pending.IsCompleted || Field(ble, "_deviceRequest").GetValue(ble) != null, "missing dedicated request");
            if (pending.IsCompleted) { await pending; throw new InvalidDataException("No device request queued"); }
            Check(Field(ble, "_edit").GetValue(ble) == null, "settings never enqueue output");
            if (checkBusy) await Error(http, "GET", path + "?expectedSessionId=" + id, null, 409, "busy");
            await (Task)Call(ble, "ProcessDeviceRequestAsync", (Func<byte[], CancellationToken, Task<Dp200Reply>>)Exchange,
                (Func<Task<Dp200Reply>>)(() => Task.FromResult(meter())), token)!;
            var response = await pending;
            Check(writes == expectedWrites, "single dedicated write or zero on refusal");
            if (rejected) Check(response.GetProperty("code").GetString() == "operation_unconfirmed", "refused hardware operation");
            else
            {
                Check(response.GetProperty("sessionId").GetString() == id, "same device session");
                Check(reads == (path == DeviceSettingsPath ? 1 : 2) * (body == null ? 1 : 2), "fresh snapshot and full readback");
                if (body != null) Check(response.GetProperty("outcome").GetString() == "confirmed", "ACK and readback confirmed");
            }
            return response;
        }
        async Task<string> ReadRevision(string path) => (await Process(path)).GetProperty("revision").GetString()!;
        object Update(string revision, object patch) => new { expectedSessionId = id, expectedRevision = revision, patch };
        object Group(string revision) => new { expectedSessionId = id, expectedRevision = revision, index = 9, patch = new { ocpMilliamps = 800 } };
        await publish(off());
        vm.HardwareOpp = "unsaved";
        var first = await Process(DeviceSettingsPath, checkBusy: true);
        Check(first.GetProperty("settings").EnumerateObject().Count() == 8 && vm.HardwareOpp == "unsaved", "GET excludes opaque flags and preserves UI draft");
        var old = first.GetProperty("revision").GetString()!;
        var revision = await ReadRevision(DeviceSettingsPath);
        var groupRevision = await ReadRevision(DevicePresetsPath);
        var volume = new { volumeLevel = 0 };
        await Error(http, "PUT", DeviceSettingsPath, Update(old, volume), 409, "stale_revision");
        await Error(http, "PUT", DeviceSettingsPath, Update(groupRevision, volume), 409, "stale_revision");
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, new { backlightLevel = 10 }), 422, "invalid_request");
        await publish(fault());
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, volume), 409, "fault_latched");
        await publish(on());
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, new { reverseProtectionEnabled = false }), 409, "output_active");
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, new { overpowerDeciwatts = 1100 }), 409, "output_active");
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, new { overheatCelsius = 70 }), 409, "output_active");
        await Error(http, "PUT", DevicePresetsPath, Group(groupRevision), 409, "output_active");
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, new { panelLocked = false }), 409, "output_active");
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, new { autoOutputEnabled = false }), 409, "output_active");
        meter = on;
        var changed = await Process(DeviceSettingsPath, Update(revision, volume), 1);
        Check(changed.GetProperty("settings").GetProperty("volumeLevel").GetInt32() == 0 && vm.VolumeIndex == 0 && ble.OutputEnabled,
            "volume change while on, UI accepts only confirmed readback");
        await Error(http, "PUT", DeviceSettingsPath, Update(revision, volume), 409, "stale_revision");
        revision = await ReadRevision(DeviceSettingsPath);
        var brightness = await Process(DeviceSettingsPath, Update(revision, new { backlightLevel = 11 }), 1);
        Check(brightness.GetProperty("settings").GetProperty("backlightLevel").GetInt32() == 11 && ble.OutputEnabled,
            "display brightness remains writable with output on");
        revision = await ReadRevision(DeviceSettingsPath);
        var screenOff = await Process(DeviceSettingsPath, Update(revision, new { screenOffLevel = 1 }), 1);
        Check(screenOff.GetProperty("settings").GetProperty("screenOffLevel").GetInt32() == 1 && ble.OutputEnabled,
            "display timeout remains writable with output on");
        await publish(off());
        await Process(DevicePresetsPath, Group(groupRevision), rejected: true); // Fresh meter still reports output on.
        meter = off;
        foreach (var path in new[] { DeviceSettingsPath, DevicePresetsPath })
        {
            object Body(string rev) => path == DevicePresetsPath ? Group(rev) : Update(rev, new { overheatCelsius = 70 });
            revision = await ReadRevision(path);
            if (path == DeviceSettingsPath) settings[3]++; else page[0]++;
            await Process(path, Body(revision), rejected: true); // panel changed
            ack = 1;
            revision = await ReadRevision(path);
            await Process(path, Body(revision), 1, true);
            await Error(http, "PUT", path, Body(revision), 409, "stale_revision");
            ack = 0; mismatch = true;
            await Process(path, Body(await ReadRevision(path)), 1, true);
            mismatch = false;
            var result = await Process(path, Body(await ReadRevision(path)), 1);
            if (path == DeviceSettingsPath) Check(vm.HardwareOtp == "70", "confirmed protection synced to UI");
            else Check(vm.GroupsRead && result.GetProperty("groups")[9].GetProperty("ocpMilliamps").GetInt32() == 800,
                "confirmed group protection and UI snapshot");
        }
        permittedFlags = 0x20;
        var power = await Process(DeviceSettingsPath, Update(await ReadRevision(DeviceSettingsPath), new { autoOutputEnabled = false }), 1);
        Check(!power.GetProperty("settings").GetProperty("autoOutputEnabled").GetBoolean() && !ble.OutputEnabled, "power-on policy only");
        permittedFlags = 0x40;
        var panel = await Process(DeviceSettingsPath, Update(await ReadRevision(DeviceSettingsPath), new { panelLocked = false }), 1);
        Check(!panel.GetProperty("settings").GetProperty("panelLocked").GetBoolean() && !ble.OutputEnabled, "panel lock only");
        object Inactive(string rev) => new { expectedSessionId = id, expectedRevision = rev, index = 9,
            patch = new { setMillivolts = 6000, setMilliamps = 150 } };
        foreach (var selected in new byte?[] { null, 9 })
        {
            active = selected;
            await Error(http, "PUT", DevicePresetsPath, Inactive(await ReadRevision(DevicePresetsPath)), 409, "preset_not_inactive");
        }
        active = 0;
        editInactive = true;
        var inactive = await Process(DevicePresetsPath, Inactive(await ReadRevision(DevicePresetsPath)), 1);
        Check(inactive.GetProperty("activeIndex").GetInt32() == 0 && !ble.OutputEnabled &&
            inactive.GetProperty("groups")[9].GetProperty("setMillivolts").GetInt32() == 6000, "inactive V/I edit, no application");
        Pass("DP200 settings and groups: stale snapshot, output/fault gates, lock/startup, inactive V/I, ACK, full readback, no retry or output, UI sync");
    }

    private static async Task Dp200ConnectionParametersLifetimeChecks()
    {
        // No BluetoothLEDevice, request or subscription is created. Exercise the
        // shipping cleanup entry's gate/cancellation behavior with an empty session.
        using var stopped = new CancellationTokenSource();
        await using var ble = new BleSession(0);
        stopped.Cancel();
        Put(ble, "_measurement", stopped);
        Check(!(bool)Field(ble, "_requestDp200ThroughputOptimized").GetValue(ble)!,
            "throughput preference remains off for a default session");
        var connectionGate = (SemaphoreSlim)Field(ble, "_connectionGate").GetValue(ble)!;
        var stateGate = Field(ble, "_stateGate").GetValue(ble)!;
        Task Cleanup() => (Task)Call(ble, "CleanupDp200MeasurementConnectionParametersAsync")!;
        Task cleanup, disconnect;
        await connectionGate.WaitAsync();
        try
        {
            cleanup = Cleanup();
            disconnect = ble.DisconnectAsync();
            Check(!cleanup.IsCompleted && !disconnect.IsCompleted,
                "measurement teardown and disconnect wait for the shared connection gate");
            await Task.Run(() => { lock (stateGate) { } }).WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally { connectionGate.Release(); }
        await Task.WhenAll(cleanup, disconnect).WaitAsync(TimeSpan.FromSeconds(2));
        await Task.WhenAll(Cleanup(), Cleanup()).WaitAsync(TimeSpan.FromSeconds(2));
        Check(connectionGate.CurrentCount == 1
            && Field(ble, "_dp200ConnectionParametersRequest").GetValue(ble) is null
            && !(bool)Field(ble, "_connectionParametersChangedSubscribed").GetValue(ble)!,
            "cancelled/repeated teardown releases the gate and leaves no preference or subscription");
        Put(ble, "_measurement", null);
        Pass("DP200 throughput cleanup: default off, cancelled measurement, connection-gate/disconnect serialization, state-lock availability and repeat no-op (no hardware)");
    }

    private static async Task SyntheticDp200Checks(MainViewModel vm, HttpClient http)
    {
        await Dp200ConnectionParametersLifetimeChecks();
        // BleSession has no BluetoothLEDevice, service, characteristic or worker.
        // Only synthetic protocol transactions are consumed below, as in PanelCheck.
        await (Task)Call(vm, "RemoveCurrentSessionAsync")!;
        var ble = new BleSession(0);
        using var firstMeasurement = new CancellationTokenSource();
        using var secondMeasurement = new CancellationTokenSource();
        var lifetime = firstMeasurement;
        Put(ble, "_isConnected", true);
        Put(ble, "_rawWriteUnlocked", true);
        Put(ble, "_measurement", lifetime);
        Put(ble, "_info", new DeviceInfo("DP200", "synthetic", "synthetic", "SERIAL-123456", "BLE"));
        Dp200Reply Reading(int mv = 5000, int ma = 200, bool on = false, byte protection = 0, int maximum = 30000)
        {
            var sample = new TelemetrySample(DateTimeOffset.UtcNow, on ? mv / 1000d : 0,
                on ? 0.1 : 0, 0.5, 25, 0, 0, on, protection != 0 ? OperatingMode.Fault : on ? OperatingMode.Cv : OperatingMode.Off);
            return new Dp200Reply(4, null, [sample], false)
            { Meter = sample, SetMillivolts = mv, SetMilliamps = ma, MaxMillivolts = maximum, ProtectionCode = protection };
        }
        async Task Publish(Dp200Reply value)
        {
            await (Task)Call(ble, "PublishMeasurementAsync", value, lifetime.Token, null, 0L)!;
        }
        try
        {
            Put(ble, "_hasTelemetry", true);
            Put(ble, "_latestReply", Reading());
            Call(vm, "AttachSession", ble);
            var state = await Send(http, "GET", "/api/v1/state");
            Check(state.GetProperty("limits").ValueKind == System.Text.Json.JsonValueKind.Null, "hardware limits are unknown, not defaults");
            Check(!state.GetProperty("canControl").GetBoolean() && state.GetProperty("controlSurface").GetString() == "dp200-dedicated-edit", "dedicated DP200 capability only");
            var id = state.GetProperty("sessionId").GetString()!;
            var meterOnly = Reading();
            Put(ble, "_latestReply", meterOnly with { Meter = meterOnly.Meter!.Value with { WorkSeconds = 1450901 } });
            var meterResponse = await Send(http, "GET", "/api/v1/telemetry/latest");
            Check(meterResponse.GetProperty("sample").GetProperty("workSeconds").GetUInt32() == 1450901,
                "DP200 latest uses standalone meter, even without a waveform point");
            Put(ble, "_latestReply", meterOnly);
            var noBleTransaction = () => Field(ble, "_edit").GetValue(ble) is null
                && Field(ble, "_deviceRequest").GetValue(ble) is null;
            bool PeriodicDispatchDeferred()
            {
                try
                {
                    Call(ble, "EnsurePeriodicQueryCanDispatch");
                    return false;
                }
                catch (TargetInvocationException exception) when (exception.InnerException?.GetType().Name == "PeriodicQueryDeferredException")
                {
                    return true;
                }
            }
            void CheckPeriodicFence(string pendingName, Action setPending, Action clearPending)
            {
                int loopTurns = 0, waveDispatches = 0, meterDispatches = 0;
                setPending();
                try
                {
                    using var cancelledHandoff = new CancellationTokenSource();
                    cancelledHandoff.Cancel();
                    var skippedHandoff = (Task)Call(ble, "WaitForAutomationEditHandoffAsync", cancelledHandoff.Token)!;
                    Check(skippedHandoff.IsCompletedSuccessfully,
                        $"pending {pendingName} skips the handoff delay without observing cancellation");
                    for (int i = 0; i < 2; i++)
                    {
                        loopTurns++;
                        if (!PeriodicDispatchDeferred()) waveDispatches++;
                        if (!PeriodicDispatchDeferred()) meterDispatches++;
                    }
                    Check(loopTurns == 2 && waveDispatches == 0 && meterDispatches == 0,
                        $"pending {pendingName} defers wave/meter dispatch while the loop continues");
                }
                finally { clearPending(); }
            }
            var pendingEdit = new Dp200Edit(Reading(), null, 5000, 200, lifetime.Token);
            CheckPeriodicFence("edit", () => Put(ble, "_edit", pendingEdit),
                () =>
                {
                    Put(ble, "_edit", null);
                    pendingEdit.Completion.TrySetCanceled();
                });
            var pendingDeviceRead = ble.ReadDeviceSettingsAsync(lifetime.Token);
            await Eventually(() => Field(ble, "_deviceRequest").GetValue(ble) is not null,
                "synthetic device request did not become pending");
            CheckPeriodicFence("device request", () => { }, () => { });
            var deviceRequest = Field(ble, "_deviceRequest").GetValue(ble)!;
            var deviceCompletion = (TaskCompletionSource<object>)Field(deviceRequest, "Completion").GetValue(deviceRequest)!;
            deviceCompletion.TrySetResult(new Dp200DeviceSettings([0xE8, 3, 65, 10, 0xEF]));
            Put(ble, "_deviceRequest", null);
            await pendingDeviceRead;
            using (var cancelledHandoff = new CancellationTokenSource())
            {
                cancelledHandoff.Cancel();
                bool cancellationObserved = false;
                try { await (Task)Call(ble, "WaitForAutomationEditHandoffAsync", cancelledHandoff.Token)!; }
                catch (OperationCanceledException) when (cancelledHandoff.IsCancellationRequested)
                { cancellationObserved = true; }
                Check(cancellationObserved, "handoff delay observes measurement cancellation when no request is pending");
            }
            var stateGate = Field(ble, "_stateGate").GetValue(ble)!;
            var connectionGate = (SemaphoreSlim)Field(ble, "_connectionGate").GetValue(ble)!;
            Task handoff;
            lock (stateGate)
            {
                Check(connectionGate.Wait(0), "connection gate available for lock-free handoff check");
                try
                {
                    var invocation = Task.Run<Task>(() =>
                        (Task)Call(ble, "WaitForAutomationEditHandoffAsync", CancellationToken.None)!);
                    handoff = invocation.WaitAsync(TimeSpan.FromSeconds(2)).GetAwaiter().GetResult();
                }
                finally { connectionGate.Release(); }
            }
            await handoff.WaitAsync(TimeSpan.FromSeconds(2));
            Pass("DP200 automation handoff: pending edits skip delay, cancellation propagates, empty-slot delay starts without either gate (no hardware)");
            Pass("DP200 periodic dispatch fence: pending edit/device request defers wave and meter without ending the synthetic loop");
            var triggerRules = new CaptureRuleSet(CaptureMatchMode.Any,
                [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 30)],
                0, 0, true, false);
            var triggerConfig = await Send(http, "PUT", "/api/v1/trigger/config", triggerRules);
            Check(triggerConfig.GetProperty("outcome").GetString() == "confirmed" && noBleTransaction(),
                "synthetic DP200 trigger rules persist without queuing a BLE transaction");
            var triggerArm = await Send(http, "POST", "/api/v1/trigger/arm", new { expectedSessionId = id });
            Check(triggerArm.GetProperty("outcome").GetString() == "confirmed" && noBleTransaction()
                && (await Send(http, "GET", "/api/v1/trigger/status")).GetProperty("isArmed").GetBoolean(),
                "synthetic DP200 trigger arm/status do not queue an edit or device settings transaction");
            var triggerDisarm = await Send(http, "POST", "/api/v1/trigger/disarm", new { expectedSessionId = id });
            Check(triggerDisarm.GetProperty("outcome").GetString() == "confirmed" && noBleTransaction()
                && !(await Send(http, "GET", "/api/v1/trigger/status")).GetProperty("isArmed").GetBoolean(),
                "synthetic DP200 trigger disarm is local-only with zero BLE transactions");
            await Error(http, "PUT", "/api/v1/control/limits", new { expectedSessionId = id, ovp = 20, ocp = 2, opp = 50 }, 409, "not_controllable");

            async Task Transaction(Dp200Reply baseline, Dp200Reply before, Dp200Reply after,
                byte ack, int expectedWrites, bool success, bool? output = null, double volts = 12, double amps = 0.3)
            {
                await Publish(baseline);
                vm.ResetDraft();
                var path = output.HasValue ? "/api/v1/control/output" : "/api/v1/control/setpoints";
                object body = output.HasValue ? new { expectedSessionId = id, enabled = output.Value }
                    : new { expectedSessionId = id, voltage = volts, current = amps };
                var request = success ? Send(http, "PUT", path, body) : ExpectRejected();
                async Task<System.Text.Json.JsonElement> ExpectRejected()
                {
                    await Error(http, "PUT", path, body, 409, "operation_unconfirmed");
                    return default;
                }
                await Eventually(() => Field(ble, "_edit").GetValue(ble) is not null, "DP200 API did not enqueue its dedicated transaction");
                var edit = Field(ble, "_edit").GetValue(ble)!;
                var completion = (TaskCompletionSource<Dp200Reply>)edit.GetType().GetProperty("Completion", Private)!.GetValue(edit)!;
                int writes = 0, reads = 0;
                Task<Dp200Reply> Exchange(byte[] frame)
                {
                    writes++;
                    Check(frame[3] == 3 && frame[6] == 0, "output command must keep ClearCapacity=0");
                    return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = ack });
                }
                Task<Dp200Reply> Read() => Task.FromResult(reads++ == 0 ? before : after);
                try
                {
                    var operation = (Task<Dp200Reply>)edit.GetType().GetMethod("ApplyAsync", Private)!.Invoke(edit,
                        [(Func<byte[], Task<Dp200Reply>>)Exchange, (Func<Task<Dp200Reply>>)Read, lifetime.Token])!;
                    var reply = await operation;
                    Check(success && reads == 2, "DP200 API success requires readback");
                    await Publish(reply);
                    completion.TrySetResult(reply);
                }
                catch (InvalidOperationException exception) when (!success) { completion.TrySetException(exception); }
                finally { Put(ble, "_edit", null); }
                var response = await request;
                Check(writes == expectedWrites, "DP200 write count; no automatic retries");
                if (success)
                {
                    Check(response.GetProperty("outcome").GetString() == "confirmed", "DP200 outcome confirmed after ACK and readback only");
                    Check(response.GetProperty("sessionId").GetString() == id, "DP200 result correlated to current session");
                    if (!output.HasValue) Check(response.GetProperty("state").GetProperty("voltageSetpoint").GetDouble() == volts, "DP200 API setpoint readback");
                }
            }

            async Task AutomatedSettingsChecks()
            {
                Task<Dp200Reply> ReadMeter() => Task.FromResult(Reading());
                byte[] deviceSettings = [0xE8, 3, 65, 10, 0xEF];
                byte[] presetPage = new byte[80];
                byte[] presetRow = [0x88, 0x13, 100, 0, 0x70, 0x17, 0xF4, 1];
                for (int i = 0; i < 10; ++i) presetRow.CopyTo(presetPage, i * 8);
                const byte activeIndex = 0;
                int deviceReads = 0;
                var deviceWrites = new List<(byte Command, byte[] Frame)>();

                Task<Dp200Reply> ExchangeDevice(byte[] frame, CancellationToken ct)
                {
                    ct.ThrowIfCancellationRequested();
                    byte command = frame[3];
                    var reply = new Dp200Reply(command, null, [], false);
                    switch (command)
                    {
                        case 0x20:
                            deviceReads++;
                            return Task.FromResult(reply with { DeviceSettings = new Dp200DeviceSettings(deviceSettings) });
                        case 6:
                            deviceReads++;
                            Check(frame[4] == 2 && frame[5] is (0x1F or 0xE0), "DP200 reads one requested preset partition");
                            var page = frame[5] == 0x1F ? presetPage[..40] : presetPage[40..];
                            return Task.FromResult(reply with { PresetPage = [activeIndex, .. page] });
                        case 0x21:
                            Check(frame[4] == 5, "DP200 settings write has the exact payload size");
                            deviceWrites.Add((command, frame.ToArray()));
                            deviceSettings = frame.AsSpan(5, 5).ToArray();
                            return Task.FromResult(reply with { AckStatus = 0 });
                        case 7:
                            Check(frame[4] == 10, "DP200 preset write has the exact payload size");
                            int mask = frame[5] | frame[6] << 8;
                            int index = -1;
                            for (int i = 0; i < 10; ++i)
                                if (mask == 1 << i) index = i;
                            Check(index == 9 && activeIndex == 0, "only inactive preset M9 is edited during automation");
                            deviceWrites.Add((command, frame.ToArray()));
                            frame.AsSpan(7, 8).CopyTo(presetPage.AsSpan(index * 8, 8));
                            return Task.FromResult(reply with { AckStatus = 0 });
                        default:
                            throw new InvalidDataException($"Unexpected DP200 settings command 0x{command:X2}");
                    }
                }

                async Task<JsonElement> ProcessDeviceRequest(string path, object? body, int expectedReads, int expectedWrites)
                {
                    int beforeReads = deviceReads, beforeWrites = deviceWrites.Count;
                    var pending = body is null ? Send(http, "GET", path) : Send(http, "PUT", path, body);
                    await Eventually(() => pending.IsCompleted || Field(ble, "_deviceRequest").GetValue(ble) is not null,
                        "DP200 automation request was neither completed nor queued");
                    if (pending.IsCompleted && Field(ble, "_deviceRequest").GetValue(ble) is null)
                        return await pending;
                    Check(vm.Automation.IsRunning, "dedicated settings transaction runs inside the active automation timer");
                    Check(Field(ble, "_edit").GetValue(ble) is null, "settings transaction never queues an output edit");
                    await (Task)Call(ble, "ProcessDeviceRequestAsync",
                        (Func<byte[], CancellationToken, Task<Dp200Reply>>)ExchangeDevice,
                        (Func<Task<Dp200Reply>>)ReadMeter, lifetime.Token)!;
                    var response = await pending;
                    Check(deviceReads - beforeReads == expectedReads, "settings GET/PUT performs complete device snapshot readback");
                    Check(deviceWrites.Count - beforeWrites == expectedWrites, "settings GET/PUT sends only its one dedicated write");
                    Check(Field(ble, "_edit").GetValue(ble) is null, "settings PUT does not enqueue basic output control");
                    return response;
                }

                async Task<string> ReadSettingsRevision()
                {
                    var snapshot = await ProcessDeviceRequest(DeviceSettingsPath + "?expectedSessionId=" + id, null, 1, 0);
                    Check(snapshot.GetProperty("sessionId").GetString() == id
                        && snapshot.GetProperty("settings").EnumerateObject().Count() == 8,
                        "DP200 settings GET returns the current session and complete public baseline");
                    return snapshot.GetProperty("revision").GetString()!;
                }

                async Task UpdateSetting(object patch, string property, int expected)
                {
                    var revision = await ReadSettingsRevision();
                    var response = await ProcessDeviceRequest(DeviceSettingsPath,
                        new { expectedSessionId = id, expectedRevision = revision, patch }, 2, 1);
                    Check(response.GetProperty("outcome").GetString() == "confirmed"
                        && response.GetProperty("settings").GetProperty(property).GetInt32() == expected,
                        $"automated DP200 setting {property} is ACKed and read back");
                }

                async Task UpdateBooleanSetting(object patch, string property, bool expected)
                {
                    var revision = await ReadSettingsRevision();
                    var response = await ProcessDeviceRequest(DeviceSettingsPath,
                        new { expectedSessionId = id, expectedRevision = revision, patch }, 2, 1);
                    Check(response.GetProperty("outcome").GetString() == "confirmed"
                        && response.GetProperty("settings").GetProperty(property).GetBoolean() == expected,
                        $"automated DP200 setting {property} is ACKed and read back");
                }

                async Task<string> ReadPresetsRevision()
                {
                    var snapshot = await ProcessDeviceRequest(DevicePresetsPath + "?expectedSessionId=" + id, null, 2, 0);
                    Check(snapshot.GetProperty("sessionId").GetString() == id
                        && snapshot.GetProperty("activeIndex").GetInt32() == activeIndex
                        && snapshot.GetProperty("groups").GetArrayLength() == 10,
                        "DP200 presets GET returns the active group and all ten groups");
                    return snapshot.GetProperty("revision").GetString()!;
                }

                async Task<JsonElement> UpdatePreset(object patch)
                {
                    var revision = await ReadPresetsRevision();
                    return await ProcessDeviceRequest(DevicePresetsPath,
                        new { expectedSessionId = id, expectedRevision = revision, index = 9, patch }, 4, 1);
                }

                async Task RunPanelCommand(AsyncRelayCommand command, string? section = null)
                {
                    Check(vm.Automation.IsRunning && command.CanExecute(section), "panel command available during timer: " + section);
                    command.Execute(section);
                    await PumpPanelCommand(command, lifetime.Token, section);
                }

                async Task PumpPanelCommand(AsyncRelayCommand command, CancellationToken token, string? section = null)
                {
                    int start = deviceWrites.Count, reads = deviceReads;
                    // A panel read requests system settings and then the two preset pages.
                    for (int i = 0; i < (section == null ? 2 : 1); i++)
                    {
                        await Eventually(() => Field(ble, "_deviceRequest").GetValue(ble) != null, "missing panel request: " + vm.SettingsStatus);
                        Check(Field(ble, "_edit").GetValue(ble) == null, "panel request does not queue an output edit");
                        await (Task)Call(ble, "ProcessDeviceRequestAsync",
                            (Func<byte[], CancellationToken, Task<Dp200Reply>>)ExchangeDevice,
                            (Func<Task<Dp200Reply>>)ReadMeter, token)!;
                    }
                    await Eventually(() => !command.IsExecuting, "panel request did not finish");
                    Check(deviceWrites.Count == start + (section == null ? 0 : 1), "only explicit panel saves write once");
                    Check(deviceReads - reads == (section switch { null => 3, "group" => 4, _ => 2 }), "panel reads each expected page once per snapshot");
                }

                async Task CrossReadChecks()
                {
                    var read = (AsyncRelayCommand)vm.ReadHardwareCommand;
                    var save = (AsyncRelayCommand)vm.SaveHardwareCommand;
                    var settingsRevision = await ReadSettingsRevision();
                    var presetsRevision = await ReadPresetsRevision();
                    deviceSettings[4] ^= 1; // A change in signal strength is not a configuration edit.
                    await RunPanelCommand(read);
                    Check(vm.HardwareOpp == "unsaved-protection-after-preset" && vm.ReverseProtection,
                        "refresh preserves user edits, including a pending boolean");
                    await ProcessDeviceRequest(DeviceSettingsPath, new { expectedSessionId = id,
                        expectedRevision = settingsRevision, patch = new { volumeLevel = 1 } }, 2, 1);
                    Check((deviceSettings[4] & 7) == 6, "write preserves fresh signal bits after shared read");
                    await ProcessDeviceRequest(DevicePresetsPath, new { expectedSessionId = id,
                        expectedRevision = presetsRevision, index = 9, patch = new { ocpMilliamps = 720 } }, 4, 1);

                    vm.HardwareGroup = 9;
                    vm.HardwareOcp = "0.730";
                    vm.VolumeIndex = 3;
                    settingsRevision = await ReadSettingsRevision();
                    presetsRevision = await ReadPresetsRevision();
                    Check(vm.HardwareOcp == "0.730" && vm.VolumeIndex == 3, "API reads never populate panel fields");
                    await RunPanelCommand(save, "display");
                    Check(((deviceSettings[4] >> 3) & 3) == 3 && save.CanExecute("group"), "UI save leaves the preset baseline intact");
                    await RunPanelCommand(save, "group");
                    Check(BitConverter.ToUInt16(presetPage, 78) == 730, "UI submitted the captured M9 draft");
                    await Error(http, "PUT", DeviceSettingsPath, new { expectedSessionId = id,
                        expectedRevision = settingsRevision, patch = new { volumeLevel = 0 } }, 409, "stale_revision");
                    await Error(http, "PUT", DevicePresetsPath, new { expectedSessionId = id,
                        expectedRevision = presetsRevision, index = 9, patch = new { ocpMilliamps = 750 } }, 409, "stale_revision");

                    vm.HardwareOcp = "0.760";
                    presetPage[78]++; // Simulated panel edit; no change to the system resource.
                    await ReadPresetsRevision();
                    Check(!save.CanExecute("group") && save.CanExecute("display") && vm.HardwareOcp == "0.760" &&
                        vm.ProtectionHint.Contains("重新读取"), "changed API reading invalidates only the affected UI baseline");
                    await RunPanelCommand(read);
                    Check(save.CanExecute("group") && vm.HardwareOcp == "0.760" && vm.Automation.IsRunning,
                        "explicit reread recovers permission without applying or losing the draft");
                    Pass("DP200 UI/API alternating reads, unchanged baseline reuse, stale revisions, signal bits and per-resource recovery");
                }

                async Task RestartMeasurementChecks(string settingsRevision, string presetsRevision)
                {
                    var read = (AsyncRelayCommand)vm.ReadHardwareCommand;
                    var save = (AsyncRelayCommand)vm.SaveHardwareCommand;
                    var previousId = id;
                    int reads = deviceReads, writes = deviceWrites.Count;
                    vm.HardwareGroup = 1;
                    vm.GroupVoltage = "4.125";
                    vm.HardwareGroup = 9;
                    vm.HardwareOcp = "0.812";
                    vm.HardwareOpp = "132.0";
                    vm.VolumeIndex = 0;
                    Check(save.CanExecute("display") && save.CanExecute("group"), "both old baselines are usable before restart");

                    // Keep the save behind a device step. Restart on the same BLE object
                    // without an intervening API read or UI refresh of the stopped state.
                    var gate = (SemaphoreSlim)Field(vm.ApiAutomationEngine, "_writeGate").GetValue(vm.ApiAutomationEngine)!;
                    Check(await gate.WaitAsync(0), "timer released the device channel");
                    try
                    {
                        save.Execute("display");
                        await Eventually(() => save.IsExecuting && Field(vm.ApiAutomationEngine, "_settingsCancellation")
                            .GetValue(vm.ApiAutomationEngine) != null, "save did not wait for the device channel");
                        Check(Field(ble, "_deviceRequest").GetValue(ble) == null, "queued save has not reached BLE");
                        ble.RawWriteUnlocked = false;
                        Check(firstMeasurement.IsCancellationRequested && !ble.HasTelemetry, "first measurement stopped");
                        // This fixture has no GATT worker to clear the snapshots in MeasureAsync.finally.
                        Put(ble, "_settingsSnapshot", null);
                        Put(ble, "_presetsSnapshot", null);
                        Put(ble, "_latestReply", null);
                        lifetime = secondMeasurement;
                        Put(ble, "_measurement", lifetime);
                        ble.RawWriteUnlocked = true;
                        await Publish(Reading());
                    }
                    finally { gate.Release(); }
                    await Eventually(() => !save.IsExecuting, "old save did not release the UI scheduler");
                    var current = await Send(http, "GET", "/api/v1/state");
                    id = current.GetProperty("sessionId").GetString()!;
                    Check(ReferenceEquals(vm.ApiSession, ble) && current.GetProperty("hasTelemetry").GetBoolean() &&
                        id != "none" && id != previousId, "new measurement on the same connection rotates the API session");
                    Check(!vm.SettingsRead && !vm.GroupsRead && vm.HardwareGroup == -1 && vm.HardwareOpp == "" &&
                        vm.HardwareOcp == "" && vm.VolumeIndex == -1 && !save.CanExecute("display") && !save.CanExecute("group") &&
                        read.CanExecute(null), "new acquisition clears old editors and write permissions");
                    foreach (var path in new[] { DeviceSettingsPath, DevicePresetsPath })
                    {
                        object Change(string session) => path == DeviceSettingsPath
                            ? new { expectedSessionId = session, expectedRevision = settingsRevision, patch = new { volumeLevel = 0 } }
                            : new { expectedSessionId = session, expectedRevision = presetsRevision, index = 9, patch = new { ocpMilliamps = 812 } };
                        await Error(http, "GET", path + "?expectedSessionId=" + previousId, null, 409, "stale_session");
                        await Error(http, "PUT", path, Change(previousId), 409, "stale_session");
                        await Error(http, "PUT", path, Change(id), 409, "stale_revision");
                    }
                    Check(Field(ble, "_deviceRequest").GetValue(ble) == null && Field(ble, "_edit").GetValue(ble) == null &&
                        deviceReads == reads && deviceWrites.Count == writes, "old requests cannot reach the new worker");

                    deviceSettings[2] = 63;
                    vm.HardwarePanelVisible = true;
                    try
                    {
                        await Eventually(() => read.IsExecuting, "new acquisition did not trigger the first panel read");
                        await PumpPanelCommand(read, lifetime.Token);
                        Check(vm.HardwareGroup == activeIndex && vm.HardwareOtp == "63" && vm.HardwareOpp == "110.0" &&
                            vm.VolumeIndex == 3 && save.CanExecute("display"), "new panel uses only fresh system values");
                        vm.HardwareGroup = 1;
                        Check(vm.GroupVoltage == "5.000", "inactive group draft did not cross acquisitions");
                        vm.HardwareGroup = 9;
                        Check(vm.HardwareOcp == "0.731" && save.CanExecute("group"), "new M9 baseline replaces the old draft");
                        Call(vm, "OnUiTimerTick", null, EventArgs.Empty);
                        Check(!read.IsExecuting && Field(ble, "_deviceRequest").GetValue(ble) == null &&
                            deviceReads == reads + 3 && deviceWrites.Count == writes, "restart triggers only one read, no writes");
                    }
                    finally { vm.HardwarePanelVisible = false; }
                    Pass("DP200 same-connection restart: queued save discarded, stale session/revisions refused, drafts cleared, auto-read once");
                }

                // This fixture has no measurement worker. Service the final restore through
                // the real edit path; an unchanged startup state must be a read-only no-op.
                async Task SampleUntilFinished()
                {
                    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(12));
                    int restoreReads = 0;
                    while (vm.Automation.IsRunning)
                    {
                        if (Field(ble, "_edit").GetValue(ble) is Dp200Edit edit)
                        {
                            try
                            {
                                Check(edit.AllowCombined && vm.Automation.StatusText == "正在恢复启动状态",
                                    "only the final timer restore may request an output edit");
                                var current = await edit.ApplyAsync(
                                    _ => throw new InvalidDataException("Unchanged timer state must not send a device command"),
                                    () => { restoreReads++; return Task.FromResult(Reading()); }, lifetime.Token);
                                await Publish(current);
                                Put(ble, "_edit", null);
                                edit.Completion.TrySetResult(current);
                            }
                            catch (Exception failure)
                            {
                                Put(ble, "_edit", null);
                                edit.Completion.TrySetException(failure);
                                throw;
                            }
                        }
                        else await Publish(Reading());
                        await Task.Delay(100, deadline.Token);
                    }
                    Check(restoreReads == 1, "timer restore confirms the unchanged state with one fresh read");
                }

                await Publish(Reading());
                var timer = vm.ApiAutomationEngine.Timer;
                timer.TotalSeconds = 8;
                timer.OutputOffAtEnd = false;
                Check(vm.Automation.RunTimerCommand.CanExecute(null), "dedicated API checks can start an automation timer");
                vm.Automation.RunTimerCommand.Execute(null);
                await Eventually(() => vm.Automation.IsRunning, "DP200 API timer did not enter its running state");
                var sampling = SampleUntilFinished();
                string settingsBeforeRestart, presetsBeforeRestart;
                try
                {
                    var activeState = await Send(http, "GET", "/api/v1/state");
                    Check(activeState.GetProperty("isAutomationRunning").GetBoolean(), "API state confirms the real automation runtime is active");
                    int triggerWrites = deviceWrites.Count;
                    var automationArm = await Send(http, "POST", "/api/v1/trigger/arm", new { expectedSessionId = id });
                    Check(automationArm.GetProperty("outcome").GetString() == "confirmed" && vm.Automation.IsRunning
                        && noBleTransaction() && deviceWrites.Count == triggerWrites,
                        "trigger arm remains available during automation with no DP200 transaction");
                    var automationDisarm = await Send(http, "POST", "/api/v1/trigger/disarm", new { expectedSessionId = id });
                    Check(automationDisarm.GetProperty("outcome").GetString() == "confirmed" && vm.Automation.IsRunning
                        && noBleTransaction() && deviceWrites.Count == triggerWrites,
                        "trigger disarm remains available during automation with no DP200 transaction");

                    vm.HardwareOpp = "unsaved-protection";
                    vm.HardwareOtp = "unsaved-temperature";
                    vm.ReverseProtection = false;
                    var firstSettings = await ProcessDeviceRequest(DeviceSettingsPath + "?expectedSessionId=" + id, null, 1, 0);
                    Check(firstSettings.GetProperty("settings").GetProperty("overheatCelsius").GetInt32() == 65
                        && vm.HardwareOpp == "unsaved-protection" && vm.HardwareOtp == "unsaved-temperature"
                        && !vm.ReverseProtection, "DP200 API GET coexists with the unsaved UI settings baseline");

                    await UpdateSetting(new { overpowerDeciwatts = 1100 }, "overpowerDeciwatts", 1100);
                    await UpdateSetting(new { overheatCelsius = 70 }, "overheatCelsius", 70);
                    await UpdateBooleanSetting(new { reverseProtectionEnabled = false }, "reverseProtectionEnabled", false);
                    await UpdateSetting(new { backlightLevel = 11 }, "backlightLevel", 11);
                    await UpdateSetting(new { screenOffLevel = 1 }, "screenOffLevel", 1);
                    await UpdateSetting(new { volumeLevel = 2 }, "volumeLevel", 2);
                    await UpdateBooleanSetting(new { autoOutputEnabled = false }, "autoOutputEnabled", false);
                    await UpdateBooleanSetting(new { panelLocked = false }, "panelLocked", false);

                    var initialGroups = await ProcessDeviceRequest(DevicePresetsPath + "?expectedSessionId=" + id, null, 2, 0);
                    Check(initialGroups.GetProperty("groups")[9].GetProperty("setMillivolts").GetInt32() == 5000,
                        "inactive preset M9 begins with its own device values");
                    var setpoints = await UpdatePreset(new { setMillivolts = 6500, setMilliamps = 250 });
                    Check(setpoints.GetProperty("outcome").GetString() == "confirmed"
                        && setpoints.GetProperty("groups")[9].GetProperty("setMillivolts").GetInt32() == 6500
                        && setpoints.GetProperty("groups")[9].GetProperty("setMilliamps").GetInt32() == 250,
                        "automated API saves inactive preset M9 V/I without applying it");
                    vm.HardwareOpp = "unsaved-protection-before-preset";
                    var ovp = await UpdatePreset(new { ovpMillivolts = 9000 });
                    Check(ovp.GetProperty("groups")[9].GetProperty("ovpMillivolts").GetInt32() == 9000
                        && vm.HardwareOpp == "unsaved-protection-before-preset",
                        "automated API saves inactive preset OVP independently and preserves a settings draft");
                    var ocp = await UpdatePreset(new { ocpMilliamps = 700 });
                    Check(ocp.GetProperty("groups")[9].GetProperty("ocpMilliamps").GetInt32() == 700,
                        "automated API saves inactive preset OCP independently");

                    vm.HardwareOpp = "unsaved-protection-after-preset";
                    vm.HardwareOtp = "unsaved-temperature-after-preset";
                    vm.ReverseProtection = true;
                    await UpdateBooleanSetting(new { panelLocked = true }, "panelLocked", true);
                    Check(vm.HardwareOpp == "unsaved-protection-after-preset"
                        && vm.HardwareOtp == "unsaved-temperature-after-preset" && vm.ReverseProtection,
                        "DP200 API PUT preserves unrelated unsaved UI drafts");

                    await CrossReadChecks();
                    settingsBeforeRestart = await ReadSettingsRevision();
                    presetsBeforeRestart = await ReadPresetsRevision();
                    int beforeManualOutput = deviceWrites.Count;
                    await Error(http, "PUT", "/api/v1/control/output",
                        new { expectedSessionId = id, enabled = true }, 409, "busy");
                    Check(Field(ble, "_edit").GetValue(ble) is null && deviceWrites.Count == beforeManualOutput,
                        "ordinary manual output remains rejected during automation without a write");
                }
                finally
                {
                    await sampling;
                    Check(vm.Automation.StatusText == "已完成" && !ble.OutputEnabled
                        && Field(ble, "_edit").GetValue(ble) is null,
                        "OutputOffAtEnd=false timer ends normally without a simulated output-off edit");
                }
                Check(deviceWrites.All(write => write.Command is 0x21 or 7),
                    "automated DP200 settings and presets never send basic output commands");
                Pass("DP200 API settings/presets: real timer access, independent fields, inactive M9, draft preservation, manual output busy refusal");
                await RestartMeasurementChecks(settingsBeforeRestart, presetsBeforeRestart);
            }

            await DeviceTransactionChecks(vm, http, ble, id, () => Reading(), () => Reading(on: true),
                    () => Reading(protection: 1), Publish, lifetime.Token);
                await AutomatedSettingsChecks();
                var baseline = Reading(); var changed = Reading(12000, 300);
                await Transaction(baseline, changed, changed, 0, 0, false); // stale panel
                await Transaction(baseline, Reading(protection: 1), changed, 0, 0, false);
                await Transaction(baseline, Reading(maximum: 10000), changed, 0, 0, false);
                var on = Reading(on: true);
                await Transaction(on, on, on, 0, 0, false, volts: 30, amps: 10); // 200 W bound
                await Transaction(baseline, baseline, changed, 1, 1, false); // negative ACK
                await Transaction(baseline, baseline, baseline, 0, 1, false); // mismatch
                await Transaction(baseline, baseline, changed, 0, 1, true);
                var protectedOn = Reading(12000, 300, true, 1);
                await Transaction(protectedOn, protectedOn, Reading(12000, 300, false, 1), 0, 1, true, output: false);
                Pass("real DP200 API: synthetic stale/protection/device-voltage/200W/ACK/readback checks, ClearCapacity=0 and no retry");
            }
            finally
            {
                lifetime.Cancel();
                Put(ble, "_measurement", null);
                Put(ble, "_edit", null);
                await (Task)Call(vm, "RemoveCurrentSessionAsync")!;
            }
    }
}
