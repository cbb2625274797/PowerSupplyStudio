using System.IO;
using System.Net.Http;
using System.Text.Json;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    private static async Task WorkflowApiChecks(MainViewModel vm, HttpClient http, string directory)
    {
        var state = await Send(http, "GET", "/api/v1/state");
        var id = state.GetProperty("sessionId").GetString()!;
        var programs = await Send(http, "GET", "/api/v1/automation/programs");
        Check(!programs.GetProperty("sequence").GetProperty("outputOffAtEnd").GetBoolean(),
            "API sequence defaults preserve output at normal completion");

        var sequence = new ApiSequenceProgram(false, 1, false,
            [new ApiSequenceGroup("offline", 1,
                [new ApiSequenceStep("hold", null, null, null, 0.03)])]);
        programs = await Send(http, "PUT", "/api/v1/automation/programs/sequence", sequence);
        Check(programs.GetProperty("sequence").GetProperty("groups")[0].GetProperty("steps")[0]
            .GetProperty("voltage").ValueKind == JsonValueKind.Null, "sequence nullable hold fields survive API round-trip");
        await Error(http, "PUT", "/api/v1/automation/programs/sequence",
            sequence with { LoopCount = 0 }, 422, "invalid_request");
        Check(vm.Automation.Sequence.LoopCount == 1, "invalid sequence does not partially replace the draft");
        await Error(http, "PUT", "/api/v1/automation/programs/sequence", new
        {
            loop = false, loopCount = 1, outputOffAtEnd = false,
            groups = new[] { new { name = "x", repeatCount = 1, steps = new[] { new { name = "missing nullable fields", dwellSeconds = 1 } } } }
        }, 422, "invalid_request");
        await Error(http, "PUT", "/api/v1/automation/programs/timer", new { totalSeconds = 1 }, 422, "invalid_request");
        await Error(http, "PUT", "/api/v1/automation/programs/timer",
            new { totalSeconds = 1, outputOffAtEnd = false, extra = true }, 422, "invalid_request");
        await Error(http, "PUT", "/api/v1/automation/programs/sweep",
            new ApiSweepProgram("0", 0, 1, 0.1, 0, false), 422, "invalid_request");
        await Error(http, "PUT", "/api/v1/automation/programs/sweep",
            new ApiSweepProgram("Voltage", 0, 1, -0.1, 0, false), 422, "invalid_request");

        await Send(http, "PUT", "/api/v1/automation/programs/timer", new ApiTimerProgram(60, false));
        await Error(http, "POST", "/api/v1/automation/run",
            new { expectedSessionId = Guid.NewGuid().ToString("N"), program = "timer" }, 409, "stale_session");
        await Error(http, "POST", "/api/v1/automation/run",
            new { expectedSessionId = id, program = "other" }, 422, "invalid_request");
        var runKey = Guid.NewGuid().ToString("N");
        await Send(http, "POST", "/api/v1/automation/run", new { expectedSessionId = id, program = "timer" }, key: runKey);
        await Eventually(() => vm.Automation.IsRunning, "API timer failed to enter run state");
        await Error(http, "POST", "/api/v1/automation/run",
            new { expectedSessionId = id, program = "timer" }, 409, "duplicate_operation", key: runKey);
        await Error(http, "PUT", "/api/v1/automation/programs/timer", new ApiTimerProgram(1, true), 409, "busy");
        await Error(http, "PUT", "/api/v1/control/output",
            new { expectedSessionId = id, enabled = true }, 409, "busy");
        await Send(http, "POST", "/api/v1/automation/stop", new { expectedSessionId = id });
        Check(!vm.Automation.IsRunning && vm.ApiSession?.OutputEnabled == false,
            "API stop waits for existing automation safety shutdown");

        await Send(http, "POST", "/api/v1/automation/run", new { expectedSessionId = id, program = "sequence" });
        await Eventually(() => !vm.Automation.IsRunning, "API sequence did not complete");
        Check(vm.Automation.StatusText == "已完成", "API sequence runs through the shipping engine");
        var session = vm.ApiSession ?? throw new InvalidDataException("Missing simulation session");
        var startup = (session.VoltageSetpoint, session.CurrentSetpoint, session.OutputEnabled);
        Check(startup.VoltageSetpoint != 2, "sweep target differs from startup voltage");
        await Send(http, "PUT", "/api/v1/automation/programs/sweep", new ApiSweepProgram("Voltage", 2, 2, 0, 0.5, false));
        await Send(http, "POST", "/api/v1/automation/run", new { expectedSessionId = id, program = "sweep" });
        await Eventually(() => vm.Automation.IsRunning && session.VoltageSetpoint == 2,
            "API sweep did not apply the validated simulation working point");
        await Eventually(() => !vm.Automation.IsRunning, "API sweep did not complete");
        Check(vm.Automation.StatusText == "已完成" && ReferenceEquals(vm.ApiSession, session)
            && (session.VoltageSetpoint, session.CurrentSetpoint, session.OutputEnabled) == startup,
            "API sweep restores the confirmed startup setpoints and output on natural completion");

        var recordings = Path.Combine(directory, "recordings");
        Directory.CreateDirectory(recordings);
        var replayPath = Path.Combine(recordings, "offline-replay.csv");
        var now = DateTimeOffset.UtcNow;
        var sample = new TelemetrySample(now, 3, 0.2, 0.6, 25, 0, 0, false, OperatingMode.Off);
        await File.WriteAllLinesAsync(replayPath,
            [CsvTelemetryRecorder.Header, CsvTelemetryRecorder.FormatSample(sample),
                CsvTelemetryRecorder.FormatSample(sample with { Timestamp = now.AddMinutes(1) })]);
        var files = await Send(http, "GET", "/api/v1/replay/files");
        Check(files.EnumerateArray().Any(item => item.GetProperty("fileName").GetString() == "offline-replay.csv"),
            "replay lists recording filenames without exposing directories");
        await Send(http, "POST", "/api/v1/recording/start", new { expectedSessionId = id });
        var recordingState = await Send(http, "GET", "/api/v1/state");
        Check(recordingState.GetProperty("recordingFileName").GetString() == Path.GetFileName(vm.RecordingPath)
            && !string.IsNullOrEmpty(vm.RecordingPath), "recording state exposes only the CSV basename");
        Check(vm.IsRecording, "live API recording starts before replay transition guard checks");
        await Error(http, "POST", "/api/v1/ble/connect", new { address = "000000000001" },
            409, "recording_active");
        await Error(http, "POST", "/api/v1/replay/start", new { fileName = "offline-replay.csv" },
            409, "recording_active");
        await Error(http, "POST", "/api/v1/ble/disconnect", new { expectedSessionId = id },
            409, "recording_active");
        Check(vm.IsRecording && !vm.IsReplaying && ReferenceEquals(vm.TelemetrySource, vm.ApiSession),
            "recording prevents BLE connect/disconnect and replay source replacement");
        await Send(http, "POST", "/api/v1/recording/stop", new { expectedSessionId = id });
        Check(!vm.IsRecording, "recording can be stopped normally after transition refusal");
        await Error(http, "POST", "/api/v1/replay/start", new { fileName = "../offline-replay.csv" }, 422, "invalid_request");
        await Error(http, "POST", "/api/v1/replay/start", new { fileName = "missing.csv" }, 409, "replay_not_found");
        await Send(http, "POST", "/api/v1/replay/start", new { fileName = "offline-replay.csv" });
        var replayState = await Send(http, "GET", "/api/v1/state");
        Check(replayState.GetProperty("replayFileName").GetString() == "offline-replay.csv"
            && replayState.GetProperty("recordingFileName").GetString() is null, "replay state shows only the active filename");
        Check(vm.IsReplaying, "API replay starts the existing CSV player");
        await Error(http, "POST", "/api/v1/automation/run",
            new { expectedSessionId = id, program = "timer" }, 409, "replay_read_only");
        await Error(http, "PUT", "/api/v1/control/output",
            new { expectedSessionId = id, enabled = true }, 409, "replay_read_only");
        var replayEmergency = await Send(http, "POST", "/api/v1/control/emergency-stop", new { expectedSessionId = id });
        Check(replayEmergency.GetProperty("outcome").GetString() == "confirmed"
            && replayEmergency.GetProperty("state").GetProperty("outputOn").GetBoolean() == false
            && !replayEmergency.GetProperty("state").GetProperty("isReplaying").GetBoolean(),
            "emergency shutdown stops replay before confirming output-off on the underlying live session");
        await Error(http, "POST", "/api/v1/replay/stop", new { }, 409, "not_replaying");
        Check(!vm.IsReplaying && ReferenceEquals(vm.TelemetrySource, vm.ApiSession),
            "emergency shutdown exits replay and restores the underlying live telemetry source");
        await Send(http, "POST", "/api/v1/replay/start", new { fileName = "offline-replay.csv" });
        await Send(http, "POST", "/api/v1/replay/stop", new { });
        Check(!vm.IsReplaying && ReferenceEquals(vm.TelemetrySource, vm.ApiSession),
            "normal replay stop restores the prior live telemetry source");
        await Error(http, "POST", "/api/v1/replay/stop", new { }, 409, "not_replaying");
        Pass("automation authoring/run/stop, strict bodies, busy/stale/replay guards and directory-confined CSV playback");
    }
}
