using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    private static async Task TriggerApiChecks(MainViewModel vm, HttpClient http, string directory)
    {
        var initialState = await Send(http, "GET", "/api/v1/state");
        Check(initialState.GetProperty("sourceKind").GetString() == "simulation"
            && initialState.GetProperty("isSimulated").GetBoolean(),
            "trigger API end-to-end workflow is confined to the existing simulation");
        var sessionId = initialState.GetProperty("sessionId").GetString()!;

        var status = await Send(http, "GET", "/api/v1/trigger/status");
        await Error(http, "GET", "/api/v1/trigger/status?unexpected=1", null, 422, "invalid_request");
        await Error(http, "GET", "/api/v1/trigger/captures?unexpected=1", null, 422, "invalid_request");
        foreach (var property in new[] { "isArmed", "isCapturing", "progress", "status", "activeCaptureId", "canArm", "saveError" })
            Check(status.TryGetProperty(property, out _), "trigger status includes " + property);
        Check(status.GetProperty("canArm").GetBoolean(), "simulation is a valid live trigger source");

        var safeRules = new CaptureRuleSet(CaptureMatchMode.Any,
            [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 29.9)],
            0, 0, true, false);
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request");
        await Error(http, "PUT", "/api/v1/trigger/config", safeRules with
        {
            Conditions = [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 30.1)]
        }, 422, "invalid_request");
        var serializedSafeRules = JsonSerializer.Serialize(safeRules, Json);
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"matchMode\":\"Any\"", "\"matchMode\":\"any\"", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"upperThreshold\":0,", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"durationMilliseconds\":0,", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace(",\"enabled\":true", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace(",\"autoSave\":false", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"preTriggerSeconds\":0,", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"postTriggerSeconds\":0,", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"singleShot\":true,", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"matchMode\":\"Any\",", "", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"matchMode\":\"Any\"", "\"matchMode\":1", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"matchMode\":\"Any\"", "\"matchMode\":\"Any\",\"matchMode\":\"All\"", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "PUT", "/api/v1/trigger/config", new { }, 422, "invalid_request",
            request => request.Content = new StringContent(
                serializedSafeRules.Replace("\"enabled\":true", "\"enabled\":true,\"extra\":1", StringComparison.Ordinal),
                Encoding.UTF8, "application/json"));
        await Error(http, "GET", "/api/v1/trigger/config?unexpected=1", null, 422, "invalid_request");
        await Error(http, "PUT", "/api/v1/trigger/config?unexpected=1", safeRules, 422, "invalid_request");

        var configured = await Send(http, "PUT", "/api/v1/trigger/config", safeRules);
        Check(configured.GetProperty("outcome").GetString() == "confirmed"
            && configured.GetProperty("sessionId").GetString() == sessionId
            && !vm.IsBusy, "trigger configuration persists with confirmed response outside IsBusy");
        var currentRules = await Send(http, "GET", "/api/v1/trigger/config");
        Check(currentRules.GetProperty("matchMode").GetString() == "Any"
            && currentRules.GetProperty("conditions")[0].GetProperty("threshold").GetDouble() == 29.9
            && !currentRules.GetProperty("autoSave").GetBoolean(), "trigger configuration round-trips using camelCase enum strings");
        using (var savedSettings = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(directory, "settings.json"))))
            Check(savedSettings.RootElement.GetProperty("CaptureRules").GetProperty("Conditions")[0]
                .GetProperty("Threshold").GetDouble() == 29.9,
                "trigger configuration is durably persisted under the temporary settings directory");

        await Error(http, "POST", "/api/v1/trigger/arm", new { }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/arm", new { expectedSessionId = sessionId, extra = true }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/arm?unexpected=1", new { expectedSessionId = sessionId }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/disarm", new { }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/disarm?unexpected=1", new { expectedSessionId = sessionId }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/disarm", new { expectedSessionId = "00000000000000000000000000000000" }, 409, "stale_session");
        var armed = await Send(http, "POST", "/api/v1/trigger/arm", new { expectedSessionId = sessionId });
        Check(armed.GetProperty("outcome").GetString() == "confirmed", "local trigger arm confirms without a device command");
        await Error(http, "PUT", "/api/v1/trigger/config", safeRules, 409, "trigger_armed");
        Check((await Send(http, "GET", "/api/v1/trigger/status")).GetProperty("isArmed").GetBoolean(),
            "arm state is reflected by status");
        var disarmed = await Send(http, "POST", "/api/v1/trigger/disarm", new { expectedSessionId = sessionId });
        Check(disarmed.GetProperty("outcome").GetString() == "confirmed"
            && !(await Send(http, "GET", "/api/v1/trigger/status")).GetProperty("isArmed").GetBoolean(),
            "local trigger disarm confirms and clears monitoring status");
        await Error(http, "POST", "/api/v1/trigger/disarm", new { expectedSessionId = sessionId }, 409, "trigger_not_armed");

        var firingRules = new CaptureRuleSet(CaptureMatchMode.Any,
            [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 8)],
            0, 0.1, true, false);
        var firingConfig = await Send(http, "PUT", "/api/v1/trigger/config", firingRules);
        Check(firingConfig.GetProperty("outcome").GetString() == "confirmed", "non-controlling simulation threshold is configured");
        await Send(http, "PUT", "/api/v1/control/setpoints", new { expectedSessionId = sessionId, voltage = 9.125, current = 1.0 });
        await Send(http, "PUT", "/api/v1/control/output", new { expectedSessionId = sessionId, enabled = true });
        await Eventually(() => vm.Ring.Latest is { Voltage: > 8 }, "simulation did not publish voltage above the trigger threshold");
        var rearmed = await Send(http, "POST", "/api/v1/trigger/arm", new { expectedSessionId = sessionId });
        Check(rearmed.GetProperty("outcome").GetString() == "confirmed", "trigger re-arms on the same live simulation session");
        JsonElement captures = default;
        using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5)))
        {
            do
            {
                captures = await Send(http, "GET", "/api/v1/trigger/captures");
                if (captures.GetArrayLength() > 0) break;
                await Task.Delay(20, deadline.Token);
            } while (!deadline.IsCancellationRequested);
        }
        Check(captures.ValueKind == JsonValueKind.Array && captures.GetArrayLength() > 0,
            "capture metadata list is available after a simulated trigger");
        var capture = captures[0];
        var captureId = capture.GetProperty("id").GetGuid();
        Check(capture.GetProperty("sessionId").GetString() == sessionId
            && capture.GetProperty("sourceKind").GetString() == "simulation"
            && capture.GetProperty("configuration").GetProperty("conditions")[0]
                .GetProperty("threshold").GetDouble() == 8,
            "metadata freezes the trigger-time session, source kind and rule configuration");
        foreach (var property in new[] { "reason", "triggeredAt", "completedAt", "triggerIndex", "preTriggerComplete",
                     "postTriggerComplete", "isComplete", "incompleteReason", "csvFileName", "sampleCount" })
            Check(capture.TryGetProperty(property, out _), "capture metadata includes " + property);

        var samplesPath = $"/api/v1/trigger/samples?captureId={captureId:D}&limit=1";
        var firstPage = await Send(http, "GET", samplesPath);
        var total = firstPage.GetProperty("total").GetInt32();
        var cursor = firstPage.GetProperty("nextCursor").GetInt32();
        Check(firstPage.GetProperty("captureId").GetGuid() == captureId && total > 0
            && firstPage.GetProperty("samples").GetArrayLength() <= 1 && cursor <= total,
            "sample pagination returns bounded samples and the next cursor");
        var defaultPage = await Send(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}");
        Check(defaultPage.GetProperty("samples").GetArrayLength() == Math.Min(200, total)
            && defaultPage.GetProperty("nextCursor").GetInt32() == Math.Min(200, total),
            "sample pagination defaults to cursor zero and limit 200");
        var nextPage = await Send(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&cursor={cursor}&limit=2000");
        Check(nextPage.GetProperty("nextCursor").GetInt32() == total,
            "sample pagination reaches the capture total");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&cursor={total + 1}", null, 422, "invalid_request");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&cursor=-1", null, 422, "invalid_request");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&limit=0", null, 422, "invalid_request");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&limit=2001", null, 422, "invalid_request");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&captureId={captureId:D}", null, 422, "invalid_request");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={Guid.NewGuid():D}", null, 409, "capture_not_found");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&cursor=", null, 422, "invalid_request");
        await Error(http, "GET", $"/api/v1/trigger/samples?captureId={captureId:D}&extra=1", null, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/save", new { }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/save", new { captureId, path = "C:/outside.csv" }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/trigger/save?path=outside", new { captureId }, 422, "invalid_request");

        var save = await Send(http, "POST", "/api/v1/trigger/save", new { captureId });
        Check(save.GetProperty("outcome").GetString() == "confirmed"
            && save.GetProperty("sessionId").GetString() == sessionId,
            "capture save returns the existing confirmed operation response");
        var csvName = (await Send(http, "GET", "/api/v1/trigger/captures"))[0].GetProperty("csvFileName").GetString()!;
        Check(Path.GetFileName(csvName) == csvName && !Path.IsPathRooted(csvName), "saved capture exposes only a filename");
        var csvPath = Path.Combine(directory, "captures", csvName);
        Check(File.Exists(csvPath), "capture CSV remains inside the temporary capture directory");
        var originalCsv = await File.ReadAllBytesAsync(csvPath);
        var savedAgain = await Send(http, "POST", "/api/v1/trigger/save", new { captureId });
        var savedCsvContent = await File.ReadAllBytesAsync(csvPath);
        Check(savedAgain.GetProperty("outcome").GetString() == "confirmed"
            && originalCsv.SequenceEqual(savedCsvContent),
            "saving an existing capture is idempotent and cannot alter its existing CSV");
        Check(!(await Send(http, "GET", "/api/v1/trigger/status")).GetProperty("isArmed").GetBoolean(),
            "single-shot simulated capture completes by disarming the monitor");
        var outputOff = await Send(http, "PUT", "/api/v1/control/output",
            new { expectedSessionId = sessionId, enabled = false });
        Check(!outputOff.GetProperty("state").GetProperty("outputOn").GetBoolean(),
            "simulation output is restored to off after capture verification");
        Pass("trigger API: strict config validation, isolated persistence, arm/disarm/status, frozen captures, paging and idempotent save");
    }
}
