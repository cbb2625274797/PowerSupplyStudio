using System.Collections.Immutable;
using System.Collections.ObjectModel;
using System.IO;
using System.Text.RegularExpressions;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio.Api;

/// <summary>Dispatches requests to the view model's owner; never returns mutable UI objects.</summary>
public sealed class MainViewModelApiBackend(MainViewModel viewModel, bool hardwareEnabled = true) : IApiBackend
{
    private object? _lastSession;
    private string? _sessionId;
    private readonly MainViewModel _vm = viewModel ?? throw new ArgumentNullException(nameof(viewModel));
    private readonly bool _hardwareEnabled = hardwareEnabled;
    private readonly SemaphoreSlim _triggerConfigurationGate = new(1, 1);

    public Task<ApiStateResponse> GetStateAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(CreateState, cancellationToken);

    public Task<ApiTelemetryResponse> GetLatestTelemetryAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(() =>
        {
            // Standalone meter replies update live statistics without adding a waveform point.
            var meter = (_vm.TelemetrySource as IDp200Session)?.LiveReading?.Meter;
            return new ApiTelemetryResponse(SourceKind(), _vm.HasTelemetry ? meter ?? _vm.Ring.Latest : null);
        }, cancellationToken);

    public Task<ApiTelemetryBatchResponse> GetTelemetrySamplesAsync(long cursor, int limit, Guid? epoch, CancellationToken cancellationToken) =>
        ExecuteReadAsync(() =>
        {
            var batch = _vm.Ring.SnapshotSince(epoch, cursor, limit);
            return new ApiTelemetryBatchResponse(SourceKind(), batch.Epoch, batch.RequestedCursor,
                batch.NextCursor, batch.OldestCursor, batch.LostSamples, batch.Samples);
        }, cancellationToken);

    // Accessed only on the dispatcher under the existing UI/API operation lease. Keep the actual
    // device snapshots (including opaque fields) on the server, not client-supplied baselines.
    private (string Session, string Revision, Dp200DeviceSettings Value)? _settingsBaseline;
    private (string Session, string Revision, Dp200DevicePresets Value)? _presetsBaseline;
    private (string Session, string Revision, string Name)? _bluetoothNameBaseline;

    private static ApiDp200Settings SettingsOf(Dp200DeviceSettings s) => new(s.OverpowerDeciwatts,
        s.OverheatCelsius, s.ReverseProtectionEnabled, s.BacklightLevel, s.ScreenOffLevel, s.VolumeLevel, s.AutoOutputEnabled, s.PanelLocked);

    private static ApiDp200Group[] GroupsOf(Dp200DevicePresets p) => p.Groups.Select(g => new ApiDp200Group(
        g.Index, g.SetMillivolts, g.SetMilliamps, g.OvpMillivolts, g.OcpMilliamps)).ToArray();

    public Task<ApiDp200Snapshot> ReadDp200SettingsAsync(string expectedSessionId, CancellationToken token) =>
        ExecuteDeviceOperationAsync(async () =>
        {
            var ble = RequireDp200(expectedSessionId);
            _settingsBaseline = null;
            var value = await Dp200TransactionAsync(ble, expectedSessionId, ble.ReadDeviceSettingsAsync, token);
            var revision = Guid.NewGuid().ToString("N");
            _settingsBaseline = (expectedSessionId, revision, value);
            return new ApiDp200Snapshot(expectedSessionId, revision, SettingsOf(value));
        }, token);

    public Task<ApiDp200PresetsSnapshot> ReadDp200PresetsAsync(string expectedSessionId, CancellationToken token) =>
        ExecuteDeviceOperationAsync(async () =>
        {
            var ble = RequireDp200(expectedSessionId);
            _presetsBaseline = null;
            var value = await Dp200TransactionAsync(ble, expectedSessionId, ble.ReadDevicePresetsAsync, token);
            var revision = Guid.NewGuid().ToString("N");
            _presetsBaseline = (expectedSessionId, revision, value);
            return new ApiDp200PresetsSnapshot(expectedSessionId, revision, value.ActiveIndex, GroupsOf(value));
        }, token);

    public Task<ApiDp200Operation> WriteDp200SettingsAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, ApiDp200Patch patch, CancellationToken token) => ExecuteDeviceOperationAsync(async () =>
        {
            patch.Validate();
            var changes = new Dp200SettingsPatch(patch.OverpowerDeciwatts, patch.OverheatCelsius, patch.ReverseProtectionEnabled,
                patch.BacklightLevel, patch.ScreenOffLevel, patch.VolumeLevel, patch.AutoOutputEnabled, patch.PanelLocked);
            var ble = RequireDp200(expectedSessionId, changes.RequiresOff);
            if (_settingsBaseline is not { } snapshot || snapshot.Session != expectedSessionId ||
                snapshot.Revision != expectedRevision || !ble.IsCurrentSnapshot(snapshot.Value))
                throw StaleSettings();
            var target = snapshot.Value.Apply(changes);
            if (target.Matches(snapshot.Value)) throw ApiRequestException.Invalid("No DP200 setting would change.");
            _settingsBaseline = null; // Never reuse even on timeout, negative ACK or mismatched readback.
            var after = await Dp200TransactionAsync(ble, expectedSessionId,
                ct => ble.WriteDeviceSettingsAsync(snapshot.Value, changes, ct), token);
            if (!after.Matches(target)) throw UnconfirmedDp200();
            _vm.AcceptDeviceSettings(ble, after);
            return new ApiDp200Operation(operationId, expectedSessionId, "confirmed", CreateState(), SettingsOf(after));
        }, token);

    public Task<ApiDp200PresetsOperation> WriteDp200PresetAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, int index, ApiDp200PresetPatch patch, CancellationToken token) => ExecuteDeviceOperationAsync(async () =>
        {
            patch.Validate(index);
            var ble = RequireDp200(expectedSessionId, true);
            if (_presetsBaseline is not { } snapshot || snapshot.Session != expectedSessionId ||
                snapshot.Revision != expectedRevision || !ble.IsCurrentSnapshot(snapshot.Value))
                throw StaleSettings();
            if ((patch.SetMillivolts.HasValue || patch.SetMilliamps.HasValue)
                && (snapshot.Value.ActiveIndex is null || snapshot.Value.ActiveIndex == index))
                throw ApiRequestException.Conflict("preset_not_inactive", "Setpoints require a known inactive preset group.");
            var target = snapshot.Value.Apply(index, patch.SetMillivolts, patch.SetMilliamps, patch.OvpMillivolts, patch.OcpMilliamps);
            if (target.Matches(snapshot.Value)) throw ApiRequestException.Invalid("No DP200 preset field would change.");
            _presetsBaseline = null;
            var after = await Dp200TransactionAsync(ble, expectedSessionId, ct => ble.WriteDevicePresetAsync(
                snapshot.Value, index, patch.SetMillivolts, patch.SetMilliamps, patch.OvpMillivolts, patch.OcpMilliamps, ct), token);
            if (!after.Matches(target)) throw UnconfirmedDp200();
            _vm.AcceptDevicePresets(ble, after);
            return new ApiDp200PresetsOperation(operationId, expectedSessionId, "confirmed", CreateState(), after.ActiveIndex, GroupsOf(after));
        }, token);

    public Task<ApiDp200PresetsOperation> SelectDp200PresetAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, int index, CancellationToken token) => ExecuteDeviceOperationAsync(async () =>
        {
            if (index is < 0 or > 9) throw ApiRequestException.Invalid("Preset group must be between 0 and 9.");
            var ble = RequireDp200(expectedSessionId, true);
            if (!ble.SupportsPresetSelection)
                throw ApiRequestException.Conflict("unsupported_feature", "This session does not support selecting device presets.");
            if (_presetsBaseline is not { } snapshot || snapshot.Session != expectedSessionId ||
                snapshot.Revision != expectedRevision || !ble.IsCurrentSnapshot(snapshot.Value))
                throw StaleSettings();
            if (snapshot.Value.ActiveIndex == index)
                throw ApiRequestException.Invalid("That preset group is already active.");
            _presetsBaseline = null;
            var after = await Dp200TransactionAsync(ble, expectedSessionId,
                ct => ble.SelectDevicePresetAsync(snapshot.Value, index, ct), token);
            if (after.ActiveIndex != index) throw UnconfirmedDp200();
            _vm.AcceptDevicePresets(ble, after);
            return new ApiDp200PresetsOperation(operationId, expectedSessionId, "confirmed", CreateState(), after.ActiveIndex, GroupsOf(after));
        }, token);

    public Task<ApiOperationResponse> ClearDp200StatisticsAsync(Guid operationId, string expectedSessionId,
        CancellationToken token) => ExecuteDeviceOperationAsync(async () =>
        {
            var ble = RequireDp200(expectedSessionId, true);
            if (!ble.SupportsStatisticsClear)
                throw ApiRequestException.Conflict("unsupported_feature", "This session does not support clearing statistics.");
            await Dp200TransactionAsync(ble, expectedSessionId, ble.ClearStatisticsAsync, token);
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", CreateState());
        }, token);

    public Task<ApiDp200DetailsSnapshot> ReadDp200DetailsAsync(string expectedSessionId, CancellationToken token) =>
        ExecuteDeviceOperationAsync(async () =>
        {
            var ble = RequireDp200(expectedSessionId);
            var details = await Dp200TransactionAsync(ble, expectedSessionId, ble.ReadDeviceDetailsAsync, token);
            return new ApiDp200DetailsSnapshot(expectedSessionId, DetailsOf(ble, details));
        }, token);

    public Task<ApiDp200BluetoothNameSnapshot> ReadDp200BluetoothNameAsync(string expectedSessionId, CancellationToken token) =>
        ExecuteDeviceOperationAsync(async () =>
        {
            var ble = RequireDp200(expectedSessionId);
            if (!ble.SupportsBluetoothName)
                throw ApiRequestException.Conflict("unsupported_feature", "This session does not support Bluetooth name changes.");
            var name = await Dp200TransactionAsync(ble, expectedSessionId, ble.ReadBluetoothNameAsync, token);
            var revision = Guid.NewGuid().ToString("N");
            _bluetoothNameBaseline = (expectedSessionId, revision, name);
            return new ApiDp200BluetoothNameSnapshot(expectedSessionId, revision, name);
        }, token);

    public Task<ApiDp200BluetoothNameOperation> WriteDp200BluetoothNameAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, string name, CancellationToken token) => ExecuteDeviceOperationAsync(async () =>
        {
            if (string.IsNullOrWhiteSpace(name) || name.Length > 19 || name.Any(character => character is < ' ' or > '~'))
                throw ApiRequestException.Invalid("Bluetooth name must be 1-19 printable ASCII characters.");
            var ble = RequireDp200(expectedSessionId, false);
            if (!ble.SupportsBluetoothName)
                throw ApiRequestException.Conflict("unsupported_feature", "This session does not support Bluetooth name changes.");
            if (_bluetoothNameBaseline is not { } snapshot || snapshot.Session != expectedSessionId ||
                snapshot.Revision != expectedRevision)
                throw StaleSettings();
            if (StringComparer.Ordinal.Equals(snapshot.Name, name))
                throw ApiRequestException.Invalid("No Bluetooth name change would be made.");
            _bluetoothNameBaseline = null;
            var readback = await Dp200TransactionAsync(ble, expectedSessionId, async ct =>
            {
                await ble.WriteBluetoothNameAsync(name, ct);
                return await ble.ReadBluetoothNameAsync(ct);
            }, token);
            if (!StringComparer.Ordinal.Equals(readback, name)) throw UnconfirmedDp200();
            var revision = Guid.NewGuid().ToString("N");
            _bluetoothNameBaseline = (expectedSessionId, revision, readback);
            return new ApiDp200BluetoothNameOperation(operationId, expectedSessionId, "confirmed", CreateState(), readback);
        }, token);

    private static ApiDp200Details DetailsOf(IDp200Session session, Dp200DeviceDetails details) => new(
        details.Model, details.DeviceType, details.HardwareVersionRaw, details.FirmwareVersionRaw,
        details.FirmwareCount, details.RunFlag, details.Year, details.Month, details.Day,
        details.BootVersion, details.AppVersion, MaskSerial(details.SerialNumber), details.Transport,
        details.SdkVersion, details.ChannelState, details.DroppedSamples, details.FullMetadata,
        session.SupportsPresetSelection, session.SupportsBluetoothName, session.SupportsStatisticsClear,
        session.SupportsFullDeviceDetails, session.SupportsChannelState, session.SupportsDroppedSamples);

    private static string? MaskSerial(string? serial) =>
        string.IsNullOrWhiteSpace(serial) || serial == "--" ? null : serial.Length <= 4 ? "****" : new string('*', Math.Min(8, serial.Length - 4)) + serial[^4..];

    // A GET also enters the serialized transaction queue: it is a real device read, not the UI draft.
    private IDp200Session RequireDp200(string sessionId, bool? requiresOff = null)
    {
        if (RequireSession(sessionId) is not IDp200Session { IsMeasuring: true, HasTelemetry: true, Info.Model: "DP200" } ble
            || !ReferenceEquals(_vm.TelemetrySource, ble) || ble.LiveReading is not { Meter: { } meter } live)
            throw ApiRequestException.Conflict("not_controllable", "A verified live DP200 measurement channel is required.");
        if (requiresOff.HasValue && (live.ProtectionCode != 0 || ble.FaultText != null))
            throw ApiRequestException.Conflict("fault_latched", "DP200 settings cannot be changed during a fault.");
        if (requiresOff == true && (meter.OutputOn || ble.OutputEnabled))
            throw ApiRequestException.Conflict("output_active", "This change requires output already off.");
        return ble;
    }

    private async Task<T> Dp200TransactionAsync<T>(IDp200Session source, string sessionId,
        Func<CancellationToken, Task<T>> transaction, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        T result;
        try { result = await _vm.ApiAutomationEngine.ExecuteDeviceSettingsAsync(source, transaction, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception ex) when (ex is InvalidOperationException or ArgumentException or System.IO.IOException or OperationCanceledException)
        { throw UnconfirmedDp200(); }
        token.ThrowIfCancellationRequested();
        EnsureAvailable();
        if (!ReferenceEquals(source, _vm.ApiSession) || GetSessionId(source) != sessionId || _vm.IsReplaying
            || !source.IsConnected || !source.IsMeasuring || !source.HasTelemetry) throw UnconfirmedDp200();
        return result;
    }

    private static ApiRequestException StaleSettings() => ApiRequestException.Conflict("stale_revision",
        "Read the current DP200 snapshot for this session and resource before making any change.");
    private static ApiRequestException UnconfirmedDp200() => ApiRequestException.Conflict("operation_unconfirmed",
        "DP200 transaction was refused or could not be confirmed. Inspect the device; do not retry automatically.");

    public Task<ApiSettingsResponse> GetSettingsAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(() => new ApiSettingsResponse(_vm.VoltageSetpoint, _vm.CurrentSetpoint,
            _vm.MeterIndex, _vm.WaveIndex, _vm.Presets.Select((preset, index) => new ApiPresetResponse(
                index, preset.Name, preset.Voltage, preset.Current, preset.Enabled)).ToArray()), cancellationToken);

    public Task<ApiAutomationResponse> GetAutomationAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(() => new ApiAutomationResponse(_vm.Automation.IsRunning, _vm.Automation.Progress,
            _vm.Automation.StatusText, _vm.Automation.CurrentStepText,
            _vm.AutomationEvents.TakeLast(100).ToArray()), cancellationToken);

    public Task<ApiAutomationProgramsResponse> GetAutomationProgramsAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(SnapshotAutomationPrograms, cancellationToken);

    public Task<ApiAutomationProgramsResponse> UpdateSequenceProgramAsync(ApiSequenceProgram program, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(() =>
        {
            if (_vm.ApiAutomationEngine.IsRunning)
                throw ApiRequestException.Conflict("busy", "Stop automation before editing its programs.");
            var snapshot = SequenceSnapshotOf(program);
            try { SequenceProgram.ValidateSnapshot(snapshot, requireSteps: false); }
            catch (Exception exception) when (exception is InvalidOperationException or OverflowException)
            { throw ApiRequestException.Invalid("Sequence program exceeds the supported ranges or size limits."); }

            var sequence = _vm.ApiAutomationEngine.Sequence;
            sequence.Groups.Clear();
            foreach (var group in program.Groups)
            {
                var target = new OutputSequenceGroup { Name = group.Name, RepeatCount = group.RepeatCount };
                foreach (var step in group.Steps)
                    target.Steps.Add(new SequenceStep
                    {
                        Name = step.Name, Voltage = step.Voltage, Current = step.Current,
                        Output = step.Output, DwellSeconds = step.DwellSeconds
                    });
                sequence.Groups.Add(target);
            }
            sequence.Loop = program.Loop;
            sequence.LoopCount = program.LoopCount;
            sequence.OutputOffAtEnd = program.OutputOffAtEnd;
            return Task.FromResult(SnapshotAutomationPrograms());
        }, cancellationToken);

    public Task<ApiAutomationProgramsResponse> UpdateSweepProgramAsync(ApiSweepProgram program, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(() =>
        {
            if (_vm.ApiAutomationEngine.IsRunning)
                throw ApiRequestException.Conflict("busy", "Stop automation before editing its programs.");
            if (program.Target is not ("Voltage" or "Current")
                || !Enum.TryParse<SweepTarget>(program.Target, ignoreCase: false, out var target))
                throw ApiRequestException.Invalid("Sweep target must be 'Voltage' or 'Current'.");
            try { AutomationEngine.ValidateSweep(new SweepSnapshot(target, program.Start, program.Stop, program.Step,
                program.DwellSeconds, program.OutputOffAtEnd), out _); }
            catch (InvalidOperationException)
            { throw ApiRequestException.Invalid("Sweep program contains an unsupported value or direction."); }

            var sweep = _vm.ApiAutomationEngine.Sweep;
            sweep.Target = target;
            sweep.Start = program.Start;
            sweep.Stop = program.Stop;
            sweep.Step = program.Step;
            sweep.DwellSeconds = program.DwellSeconds;
            sweep.OutputOffAtEnd = program.OutputOffAtEnd;
            return Task.FromResult(SnapshotAutomationPrograms());
        }, cancellationToken);

    public Task<ApiAutomationProgramsResponse> UpdateTimerProgramAsync(ApiTimerProgram program, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(() =>
        {
            if (_vm.ApiAutomationEngine.IsRunning)
                throw ApiRequestException.Conflict("busy", "Stop automation before editing its programs.");
            try { AutomationEngine.ValidateTimer(new TimerSnapshot(program.TotalSeconds, program.OutputOffAtEnd)); }
            catch (InvalidOperationException)
            { throw ApiRequestException.Invalid("Timer duration must be finite and within (0, 604800] seconds."); }

            var timer = _vm.ApiAutomationEngine.Timer;
            timer.TotalSeconds = program.TotalSeconds;
            timer.OutputOffAtEnd = program.OutputOffAtEnd;
            return Task.FromResult(SnapshotAutomationPrograms());
        }, cancellationToken);

    public Task<IReadOnlyList<ApiDeviceResponse>> GetDevicesAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync<IReadOnlyList<ApiDeviceResponse>>(() => _vm.Devices
            .Select(device => new ApiDeviceResponse(device.AddressText, device.DisplayName, device.Rssi, device.LastSeenUtc)).ToArray(), cancellationToken);

    private void EnsureHardwareEnabled()
    {
        if (!_hardwareEnabled)
            throw ApiRequestException.Conflict("hardware_disabled", "BLE scan and connection are disabled for this no-hardware host.");
    }

    public Task<ApiOperationResponse> ConnectDeviceAsync(Guid operationId, string address, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            EnsureHardwareEnabled();
            try
            {
                await _vm.ApiConnectDeviceAsync(address, cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
            catch (ApiRequestException) { throw; }
            catch (Exception)
            {
                throw ApiRequestException.Conflict("operation_unconfirmed",
                    "BLE connection did not reach a confirmed state. Inspect current state before attempting another connection.");
            }

            var state = await SnapshotStateAsync();
            if (!state.IsConnected || state.SessionId is null or "none")
                throw ApiRequestException.Conflict("operation_unconfirmed", "BLE connection did not produce a connected session.");
            return new ApiOperationResponse(operationId, state.SessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> DisconnectSessionAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            EnsureHardwareEnabled();
            if (_vm.IsRecording)
                throw ApiRequestException.Conflict("recording_active", "Stop the active recording before disconnecting the BLE session.");
            if (_vm.IsScanning)
                throw ApiRequestException.Conflict("busy", "Stop BLE scanning before disconnecting the BLE session.");
            var session = RequireSession(expectedSessionId);
            if (session is not IDp200Session)
                throw ApiRequestException.Conflict("not_ble_session", "BLE disconnect requires a connected BLE session.");
            await _vm.ApiDisconnectSessionAsync(session, cancellationToken);
            var state = await SnapshotStateAsync();
            if (state.IsConnected || state.SessionId is not null and not "none")
                throw ApiRequestException.Conflict("operation_unconfirmed", "Session disconnect did not reach a confirmed state.");
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<IReadOnlyList<ApiLogResponse>> GetLogsAsync(int limit, CancellationToken cancellationToken) =>
        ExecuteReadAsync<IReadOnlyList<ApiLogResponse>>(() => _vm.Logs.TakeLast(limit)
            .Select(log => new ApiLogResponse(log.Timestamp, log.Level, SanitizeLog(log.Message))).ToArray(), cancellationToken);

    public Task<ApiOperationResponse> StartSimulationAsync(Guid operationId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            await _vm.ApiStartSimulationAsync(cancellationToken);
            var state = await SnapshotStateAsync();
            if (!state.IsSimulated || !state.IsConnected)
                throw ApiRequestException.Conflict("operation_unconfirmed", "Simulation did not reach a connected state.");
            return new ApiOperationResponse(operationId, state.SessionId!, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> SetOutputAsync(Guid operationId, string expectedSessionId, bool enabled, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            var session = RequireSession(expectedSessionId);
            if (session is SimulatedSession simulated)
            {
                EnsureSimulationControl(simulated);
                await _vm.ApiAutomationEngine.ExecuteManualAsync(simulated,
                    token => simulated.SetOutputAsync(enabled, token), allowFault: false);
                if (simulated.OutputEnabled != enabled) throw ApiRequestException.Conflict("operation_unconfirmed", "Output state was not confirmed by the session.");
            }
            else if (session is IDp200Session ble)
            {
                if (!ble.IsMeasuring || !ble.CanEditOutput)
                    throw ApiRequestException.Conflict("not_controllable", "DP200 dedicated measurement/edit channel is not ready.");
                var confirmed = await _vm.ApiEditDp200Async(enabled, null, null, cancellationToken);
                if (!confirmed) throw ApiRequestException.Conflict("operation_unconfirmed", "DP200 output edit was not confirmed by ACK and readback.");
            }
            else throw ApiRequestException.Conflict("not_controllable", "No safe output control surface is available.");
            var state = await SnapshotStateAsync();
            if (state.SessionId != expectedSessionId || state.OutputOn != enabled)
                throw ApiRequestException.Conflict("operation_unconfirmed", "Output state did not match the requested state after the operation.");
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> EmergencyStopAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken) =>
        ExecuteEmergencyMutationAsync(async () =>
        {
            var session = RequireSession(expectedSessionId, allowDuringReplay: true);
            try
            {
                // EmergencyOffAsync deliberately owns its cancellation and write lease after
                // dispatch. A client disconnect or the HTTP deadline must not release the
                // safety transaction while a normal write may still be in flight.
                await _vm.ApiEmergencyOffAsync(session, CancellationToken.None);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
            catch (TimeoutException) { throw; }
            catch (ApiRequestException) { throw; }
            catch (AutomationBusyException exception)
            {
                throw ApiRequestException.Conflict("busy", exception.Message);
            }
            catch (Exception)
            {
                throw ApiRequestException.Conflict("operation_unconfirmed", "Emergency output shutdown was not confirmed. Inspect device state; no retry was sent.");
            }

            var state = await SnapshotStateAsync();
            if (state.SessionId != expectedSessionId || state.OutputOn != false)
                throw ApiRequestException.Conflict("operation_unconfirmed", "Emergency shutdown did not reach a confirmed output-off state.");
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> SetSetpointsAsync(Guid operationId, string expectedSessionId, double voltage, double current, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            if (!double.IsFinite(voltage) || voltage is < 0 or > 30 || Math.Round(voltage, 3) != voltage
                || !double.IsFinite(current) || current is < 0 or > 10 || Math.Round(current, 3) != current)
                throw ApiRequestException.Invalid("Setpoints must be finite, use at most three decimals, and stay within voltage 0..30 V/current 0..10 A.");
            var session = RequireSession(expectedSessionId);
            if (session is SimulatedSession simulated)
            {
                EnsureSimulationControl(simulated);
                await _vm.ApiAutomationEngine.ExecuteManualAsync(simulated, async token =>
                {
                    await simulated.SetVoltageAsync(voltage, token);
                    await simulated.SetCurrentAsync(current, token);
                }, allowFault: false);
                if (Math.Abs(simulated.VoltageSetpoint - voltage) > 0.0005 || Math.Abs(simulated.CurrentSetpoint - current) > 0.0005)
                    throw ApiRequestException.Conflict("operation_unconfirmed", "Simulation did not retain the requested setpoints.");
            }
            else if (session is IDp200Session ble)
            {
                if (!ble.IsMeasuring || !ble.CanEditOutput)
                    throw ApiRequestException.Conflict("not_controllable", "DP200 dedicated measurement/edit channel is not ready.");
                var confirmed = await _vm.ApiEditDp200Async(null, checked((int)Math.Round(voltage * 1000)),
                    checked((int)Math.Round(current * 1000)), cancellationToken);
                if (!confirmed) throw ApiRequestException.Conflict("operation_unconfirmed", "DP200 setpoints were not confirmed by ACK and readback.");
            }
            else throw ApiRequestException.Conflict("not_controllable", "No safe setpoint control surface is available.");
            var state = await SnapshotStateAsync();
            if (state.SessionId != expectedSessionId) throw ApiRequestException.Conflict("stale_session", "Session changed while applying setpoints.");
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> SetLimitsAsync(Guid operationId, string expectedSessionId, double ovp, double ocp, double opp, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            if (!double.IsFinite(ovp) || ovp <= 0 || !double.IsFinite(ocp) || ocp <= 0 || !double.IsFinite(opp) || opp <= 0)
                throw ApiRequestException.Invalid("Protection limits must be finite positive numbers.");
            var session = RequireSession(expectedSessionId);
            if (session is not SimulatedSession simulated) throw ApiRequestException.Conflict("not_controllable", "Generic protection-limit control is only exposed for simulation.");
            EnsureSimulationControl(simulated);
            await _vm.ApiAutomationEngine.ExecuteManualAsync(simulated,
                token => simulated.SetLimitsAsync(new ProtectionLimits(ovp, ocp, opp), token), allowFault: false);
            var state = await SnapshotStateAsync();
            if (state.SessionId != expectedSessionId || state.Limits is null || state.Limits.Ovp != ovp || state.Limits.Ocp != ocp || state.Limits.Opp != opp)
                throw ApiRequestException.Conflict("operation_unconfirmed", "Simulation protection limits were not confirmed.");
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> ClearFaultAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            var session = RequireSession(expectedSessionId);
            if (session is not SimulatedSession simulated) throw ApiRequestException.Conflict("not_controllable", "Fault clearing is only supported by the simulation model.");
            if (!simulated.IsConnected || !simulated.CanControl || _vm.IsReplaying)
                throw ApiRequestException.Conflict("not_controllable", "Simulation is not in a controllable state.");
            await _vm.ApiAutomationEngine.ExecuteManualAsync(simulated, _ =>
            {
                simulated.ClearFault();
                return Task.CompletedTask;
            }, allowFault: true);
            _vm.ApiRefreshSessionState();
            if (simulated.FaultText is not null) throw ApiRequestException.Conflict("operation_unconfirmed", "Simulation fault clear was not confirmed.");
            var state = await SnapshotStateAsync();
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> StartScanAsync(Guid operationId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            EnsureHardwareEnabled();
            await _vm.ApiStartScanOnlyAsync(cancellationToken);
            var state = await SnapshotStateAsync();
            if (!state.IsScanning) throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan did not start.");
            return new ApiOperationResponse(operationId, state.SessionId ?? "none", "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> StopScanAsync(Guid operationId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            EnsureHardwareEnabled();
            await _vm.ApiStopScanOnlyAsync(cancellationToken);
            var state = await SnapshotStateAsync();
            if (state.IsScanning)
                throw ApiRequestException.Conflict("operation_unconfirmed", "BLE scan still reports active; stop operation was not confirmed.");
            return new ApiOperationResponse(operationId, state.SessionId ?? "none", "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> StartAutomationAsync(Guid operationId, string expectedSessionId,
        string program, CancellationToken cancellationToken) => ExecuteAutomationStartAsync(async () =>
    {
        var session = RequireSession(expectedSessionId);
        if (!(session.CanControl || session is IDp200AutomationChannel { CanEditOutput: true })
            || !_vm.HasTelemetry || !ReferenceEquals(_vm.TelemetrySource, session)
            || session.FaultText is not null || session is IDp200Session { IsMeasuring: false })
            throw ApiRequestException.Conflict("not_controllable", "A healthy live control session is required to run automation.");

        try
        {
            switch (program)
            {
                case "sequence":
                    var sequence = (SequenceProgram)_vm.ApiAutomationEngine.Sequence;
                    SequenceProgram.ValidateSnapshot(await sequence.CreateSnapshotAsync(), requireSteps: true);
                    break;
                case "sweep":
                    var sweep = _vm.ApiAutomationEngine.Sweep;
                    AutomationEngine.ValidateSweep(new SweepSnapshot(sweep.Target, sweep.Start, sweep.Stop,
                        sweep.Step, sweep.DwellSeconds, sweep.OutputOffAtEnd), out _);
                    break;
                case "timer":
                    var timer = _vm.ApiAutomationEngine.Timer;
                    AutomationEngine.ValidateTimer(new TimerSnapshot(timer.TotalSeconds, timer.OutputOffAtEnd));
                    break;
                default:
                    throw ApiRequestException.Invalid("program must be 'sequence', 'sweep' or 'timer'.");
            }
        }
        catch (ApiRequestException) { throw; }
        catch (InvalidOperationException)
        { throw ApiRequestException.Invalid("The selected automation program is invalid and was not started."); }

        if (!await _vm.ApiAutomationEngine.StartApiRunAsync(program, cancellationToken))
            throw ApiRequestException.Conflict("busy", "Automation was not started because the device is busy or no longer ready.");
        var state = await SnapshotStateAsync();
        return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
    }, cancellationToken);

    public Task<ApiOperationResponse> StopAutomationAsync(Guid operationId, string expectedSessionId,
        CancellationToken cancellationToken) => ExecuteMutationAsync(async () =>
    {
        RequireSession(expectedSessionId);
        try { await _vm.ApiAutomationEngine.StopRunAsync(cancellationToken); }
        catch (TimeoutException)
        { throw ApiRequestException.Conflict("operation_unconfirmed", "Automation stop or its existing safety shutdown did not finish; inspect device state."); }
        var state = await SnapshotStateAsync();
        if (state.IsAutomationRunning)
            throw ApiRequestException.Conflict("operation_unconfirmed", "Automation is still active after the stop request.");
        return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
    }, cancellationToken);

    public Task<IReadOnlyList<ApiReplayFileResponse>> GetReplayFilesAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(_vm.ApiGetReplayFiles, cancellationToken);

    public Task<ApiOperationResponse> StartReplayAsync(Guid operationId, string fileName, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            if (_vm.IsRecording)
                throw ApiRequestException.Conflict("recording_active", "Stop the active recording before starting replay.");
            try { await _vm.ApiStartReplayAsync(fileName, cancellationToken); }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
            catch (ApiRequestException) { throw; }
            catch (Exception)
            { throw ApiRequestException.Conflict("replay_load_failed", "CSV replay could not be loaded from the application recordings directory."); }
            var state = await SnapshotStateAsync();
            if (!state.IsReplaying || !state.HasTelemetry)
                throw ApiRequestException.Conflict("operation_unconfirmed", "CSV replay did not produce a telemetry source.");
            return new ApiOperationResponse(operationId, state.SessionId ?? "none", "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> StopReplayAsync(Guid operationId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            await _vm.ApiStopReplayAsync();
            var state = await SnapshotStateAsync();
            if (state.IsReplaying)
                throw ApiRequestException.Conflict("operation_unconfirmed", "CSV replay is still active after the stop request.");
            return new ApiOperationResponse(operationId, state.SessionId ?? "none", "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> StartRecordingAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            RequireSession(expectedSessionId);
            if (_vm.IsScanning)
                throw ApiRequestException.Conflict("busy", "Stop BLE scanning before starting a recording.");
            if (_vm.IsReplaying || !_vm.HasTelemetry) throw ApiRequestException.Conflict("no_live_telemetry", "Recording requires current live simulation or hardware telemetry; replay is not recordable through this API.");
            if (_vm.IsRecording) throw ApiRequestException.Conflict("already_recording", "A recording is already active.");
            await _vm.ApiStartRecordingAsync(cancellationToken);
            if (!_vm.IsRecording) throw ApiRequestException.Conflict("operation_unconfirmed", "Recording did not start.");
            var state = await SnapshotStateAsync();
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiOperationResponse> StopRecordingAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            RequireSession(expectedSessionId);
            if (!_vm.IsRecording) throw ApiRequestException.Conflict("not_recording", "No recording is active.");
            await _vm.ApiStopRecordingAsync(cancellationToken);
            if (_vm.IsRecording) throw ApiRequestException.Conflict("operation_unconfirmed", "Recording did not finish flushing.");
            var state = await SnapshotStateAsync();
            return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
        }, cancellationToken);

    public Task<ApiSettingsResponse> SetRefreshAsync(int meterIndex, int waveIndex, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            if (meterIndex is < 0 or > 2 || waveIndex is < 0 or > 2)
                throw ApiRequestException.Invalid("meterIndex and waveIndex must be 0, 1, or 2.");
            _vm.MeterIndex = meterIndex;
            _vm.WaveIndex = waveIndex;
            await _vm.ApiSaveSettingsAsync(cancellationToken);
            return new ApiSettingsResponse(_vm.VoltageSetpoint, _vm.CurrentSetpoint, _vm.MeterIndex, _vm.WaveIndex,
                _vm.Presets.Select((preset, index) => new ApiPresetResponse(index, preset.Name, preset.Voltage, preset.Current, preset.Enabled)).ToArray());
        }, cancellationToken);

    public Task<ApiSettingsResponse> UpdatePresetAsync(int index, ApiPresetUpdateRequest request, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            if (index is < 0 or > 9 || string.IsNullOrWhiteSpace(request.Name) || request.Name.Length > 64
                || !double.IsFinite(request.Voltage) || request.Voltage is < 0 or > 30
                || !double.IsFinite(request.Current) || request.Current is < 0 or > 10)
                throw ApiRequestException.Invalid("Preset index/name/range is invalid.");
            var preset = _vm.Presets[index];
            preset.Name = request.Name.Trim(); preset.Voltage = request.Voltage; preset.Current = request.Current; preset.Enabled = request.Enabled;
            await _vm.ApiSaveSettingsAsync(cancellationToken);
            return new ApiSettingsResponse(_vm.VoltageSetpoint, _vm.CurrentSetpoint, _vm.MeterIndex, _vm.WaveIndex,
                _vm.Presets.Select((item, i) => new ApiPresetResponse(i, item.Name, item.Voltage, item.Current, item.Enabled)).ToArray());
        }, cancellationToken);

    public Task<ApiOperationResponse> ApplyPresetAsync(Guid operationId, string expectedSessionId, int index, CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            if (index is < 0 or > 9) throw ApiRequestException.Invalid("Preset index must be between 0 and 9.");
            var preset = _vm.Presets[index];
            if (!preset.Enabled) throw ApiRequestException.Conflict("preset_disabled", "Preset is disabled.");
            return await SetSetpointsCoreAsync(operationId, expectedSessionId, preset.Voltage, preset.Current, cancellationToken);
        }, cancellationToken);

    public Task<ApiOperationResponse> SaveSettingsAsync(CancellationToken cancellationToken) =>
        ExecuteMutationAsync(async () =>
        {
            await _vm.ApiSaveSettingsAsync(cancellationToken);
            var state = await SnapshotStateAsync();
            return new ApiOperationResponse(Guid.NewGuid(), state.SessionId ?? "none", "confirmed", state);
        }, cancellationToken);

    public Task<CaptureRuleSet> GetTriggerConfigAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(() => _vm.CurrentCaptureRules, cancellationToken);

    public async Task<ApiOperationResponse> ConfigureTriggerAsync(Guid operationId, CaptureRuleSet rules,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(rules);
        try { rules.Validate(); }
        catch (Exception exception) when (exception is ArgumentException or InvalidOperationException)
        { throw ApiRequestException.Invalid("CaptureRuleSet contains an invalid value."); }
        cancellationToken.ThrowIfCancellationRequested();
        if (!await _triggerConfigurationGate.WaitAsync(0, cancellationToken))
            throw ApiRequestException.Conflict("busy", "Another trigger configuration update is in progress.");
        try
        {
            try
            {
                return await OnDispatcherAsync(() => _vm.ApiExecuteExclusiveAsync(async () =>
                {
                    EnsureAvailable();
                    if (_vm.TriggerEngine.IsArmed)
                        throw ApiRequestException.Conflict("trigger_armed", "Disarm trigger monitoring before changing its configuration.");
                    try { await _vm.ApiConfigureCaptureAsync(rules, cancellationToken); }
                    catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
                    catch (InvalidOperationException) when (_vm.TriggerEngine.IsArmed)
                    { throw ApiRequestException.Conflict("trigger_armed", "Trigger monitoring became armed before configuration was persisted."); }
                    catch (Exception exception) when (exception is not ApiRequestException)
                    { throw ApiRequestException.Conflict("save_failed", "Trigger configuration could not be persisted."); }
                    var state = CreateState();
                    return new ApiOperationResponse(operationId, state.SessionId ?? "none", "confirmed", state);
                }, cancellationToken), cancellationToken);
            }
            catch (OperationBusyException exception)
            { throw ApiRequestException.Conflict("busy", exception.Message); }
        }
        finally { _triggerConfigurationGate.Release(); }
    }

    public Task<ApiTriggerStatusResponse> GetTriggerStatusAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync(() => new ApiTriggerStatusResponse(
            _vm.TriggerEngine.IsArmed,
            _vm.TriggerEngine.IsCapturing,
            _vm.TriggerEngine.Progress,
            _vm.TriggerEngine.Status,
            _vm.TriggerEngine.ActiveCaptureId,
            _vm.CanArmTrigger,
            _vm.TriggerSaveError), cancellationToken);

    public async Task<ApiOperationResponse> ArmTriggerAsync(Guid operationId, string expectedSessionId,
        CancellationToken cancellationToken)
    {
        await _triggerConfigurationGate.WaitAsync(cancellationToken);
        try
        {
            return await OnDispatcherAsync(() =>
            {
                EnsureAvailable();
                if (_vm.TriggerEngine.IsArmed)
                    throw ApiRequestException.Conflict("trigger_armed", "Trigger monitoring is already armed.");
                RequireLiveTriggerSession(expectedSessionId);
                try { _vm.ApiArmCapture(expectedSessionId); }
                catch (InvalidOperationException) when (!_vm.CanArmTrigger)
                { throw ApiRequestException.Conflict("no_live_telemetry", "A current live non-replay telemetry session is required."); }
                var state = CreateState();
                return Task.FromResult(new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state));
            }, cancellationToken);
        }
        finally { _triggerConfigurationGate.Release(); }
    }

    public async Task<ApiOperationResponse> DisarmTriggerAsync(Guid operationId, string expectedSessionId,
        CancellationToken cancellationToken)
    {
        await _triggerConfigurationGate.WaitAsync(cancellationToken);
        try
        {
            return await OnDispatcherAsync(() =>
            {
                EnsureAvailable();
                RequireLiveTriggerSession(expectedSessionId);
                if (!_vm.TriggerEngine.IsArmed)
                    throw ApiRequestException.Conflict("trigger_not_armed", "Trigger monitoring is not armed.");
                _vm.ApiDisarmCapture();
                var state = CreateState();
                return Task.FromResult(new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state));
            }, cancellationToken);
        }
        finally { _triggerConfigurationGate.Release(); }
    }

    public Task<IReadOnlyList<ApiCaptureMetadataResponse>> GetTriggerCapturesAsync(CancellationToken cancellationToken) =>
        ExecuteReadAsync<IReadOnlyList<ApiCaptureMetadataResponse>>(() => _vm.CurrentCaptures.Select(capture =>
            new ApiCaptureMetadataResponse(capture.Id, capture.SessionId, capture.SourceKind, capture.Reason,
                capture.TriggeredAt, capture.CompletedAt, capture.TriggerIndex, capture.PreTriggerComplete,
                capture.PostTriggerComplete, capture.IsComplete, capture.IncompleteReason, capture.CsvFileName,
                capture.Samples.Length, capture.Configuration)).ToArray(), cancellationToken);

    public Task<ApiTriggerSamplesResponse> GetTriggerSamplesAsync(Guid captureId, int cursor, int limit,
        CancellationToken cancellationToken) => ExecuteReadAsync(() =>
    {
        if (captureId == Guid.Empty) throw ApiRequestException.Invalid("captureId must be a non-empty GUID.");
        if (cursor < 0 || limit is < 1 or > 2000)
            throw ApiRequestException.Invalid("cursor must be non-negative and limit must be between 1 and 2000.");
        var capture = _vm.LoadCapture(captureId);
        if (capture is null) throw ApiRequestException.Conflict("capture_not_found", "Capture does not exist.");
        var total = capture.Samples.Length;
        if (cursor > total) throw ApiRequestException.Invalid("cursor must be in the range 0..total.");
        var count = Math.Min(limit, total - cursor);
        var samples = capture.Samples.Skip(cursor).Take(count).ToArray();
        return new ApiTriggerSamplesResponse(captureId, cursor + count, total, samples);
    }, cancellationToken);

    public async Task<ApiOperationResponse> SaveTriggerCaptureAsync(Guid operationId, Guid captureId,
        CancellationToken cancellationToken)
    {
        if (captureId == Guid.Empty) throw ApiRequestException.Invalid("captureId must be a non-empty GUID.");
        var capture = await ExecuteReadAsync(() => _vm.LoadCapture(captureId), cancellationToken);
        if (capture is null) throw ApiRequestException.Conflict("capture_not_found", "Capture does not exist.");
        string fileName;
        try { fileName = await _vm.SaveCaptureFileAsync(captureId, cancellationToken); }
        catch (FileNotFoundException)
        { throw ApiRequestException.Conflict("capture_not_found", "Capture no longer exists."); }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (Exception)
        { throw ApiRequestException.Conflict("save_failed", "Capture could not be safely persisted."); }
        var state = await OnDispatcherAsync(() =>
        {
            EnsureAvailable();
            _vm.TriggerEngine.UpdateSavedFile(captureId, fileName);
            return Task.FromResult(CreateState());
        }, cancellationToken);
        return new ApiOperationResponse(operationId, capture.SessionId, "confirmed", state);
    }

    private IDeviceSession RequireLiveTriggerSession(string expectedSessionId)
    {
        if (_vm.IsReplaying || !_vm.HasTelemetry || _vm.TelemetrySource is null)
            throw ApiRequestException.Conflict("no_live_telemetry", "A current live non-replay telemetry session is required.");
        IDeviceSession session;
        try { session = RequireSession(expectedSessionId); }
        catch (ApiRequestException exception) when (exception.Code == "no_device")
        { throw ApiRequestException.Conflict("no_live_telemetry", "A current live non-replay telemetry session is required."); }
        if (!ReferenceEquals(_vm.TelemetrySource, session)
            || session is IDp200Session { IsMeasuring: false }
            || session is IDp200Session { HasTelemetry: false })
            throw ApiRequestException.Conflict("no_live_telemetry", "A current live non-replay telemetry session is required.");
        return session;
    }

    private async Task<ApiOperationResponse> SetSetpointsCoreAsync(Guid operationId, string expectedSessionId, double voltage, double current, CancellationToken cancellationToken)
    {
        var session = RequireSession(expectedSessionId);
        if (session is not SimulatedSession simulated) throw ApiRequestException.Conflict("not_controllable", "Preset application through the API is simulation-only.");
        EnsureSimulationControl(simulated);
        await _vm.ApiAutomationEngine.ExecuteManualAsync(simulated, async token =>
        {
            await simulated.SetVoltageAsync(voltage, token);
            await simulated.SetCurrentAsync(current, token);
        }, allowFault: false);
        if (Math.Abs(simulated.VoltageSetpoint - voltage) > 0.0005 || Math.Abs(simulated.CurrentSetpoint - current) > 0.0005)
            throw ApiRequestException.Conflict("operation_unconfirmed", "Simulation did not retain the preset setpoints.");
        var state = await SnapshotStateAsync();
        return new ApiOperationResponse(operationId, expectedSessionId, "confirmed", state);
    }

    private Task<ApiStateResponse> SnapshotStateAsync() => Task.FromResult(CreateState());

    private ApiAutomationProgramsResponse SnapshotAutomationPrograms()
    {
        var sequence = _vm.ApiAutomationEngine.Sequence;
        var groups = sequence.Groups.Select(group => new ApiSequenceGroup(group.Name, group.RepeatCount,
            group.Steps.Select(step => new ApiSequenceStep(step.Name, step.Voltage, step.Current,
                step.Output, step.DwellSeconds)).ToArray())).ToArray();
        var sweep = _vm.ApiAutomationEngine.Sweep;
        var timer = _vm.ApiAutomationEngine.Timer;
        return new ApiAutomationProgramsResponse(
            new ApiSequenceProgram(sequence.Loop, sequence.LoopCount, sequence.OutputOffAtEnd, groups),
            new ApiSweepProgram(sweep.Target.ToString(), sweep.Start, sweep.Stop, sweep.Step,
                sweep.DwellSeconds, sweep.OutputOffAtEnd),
            new ApiTimerProgram(timer.TotalSeconds, timer.OutputOffAtEnd));
    }

    private static SequenceSnapshot SequenceSnapshotOf(ApiSequenceProgram program)
    {
        if (program.Groups is null || program.Groups.Count > 1_000)
            throw ApiRequestException.Invalid("Sequence groups must be a list of at most 1000 groups.");
        var groups = ImmutableArray.CreateBuilder<SequenceGroupSnapshot>(program.Groups.Count);
        foreach (var group in program.Groups)
        {
            if (group is null || string.IsNullOrWhiteSpace(group.Name) || group.Name.Length > 64
                || group.Steps is null || group.Steps.Count > 10_000)
                throw ApiRequestException.Invalid("Sequence group name or steps are invalid.");
            var steps = ImmutableArray.CreateBuilder<SequenceStepSnapshot>(group.Steps.Count);
            foreach (var step in group.Steps)
            {
                if (step is null || string.IsNullOrWhiteSpace(step.Name) || step.Name.Length > 64)
                    throw ApiRequestException.Invalid("Sequence step name is invalid.");
                steps.Add(new SequenceStepSnapshot(step.Name, step.Voltage, step.Current, step.Output, step.DwellSeconds));
            }
            groups.Add(new SequenceGroupSnapshot(group.Name, group.RepeatCount, steps.MoveToImmutable()));
        }
        return new SequenceSnapshot(groups.MoveToImmutable(), program.Loop, program.LoopCount, program.OutputOffAtEnd);
    }

    private ApiStateResponse CreateState()
    {
        var session = _vm.ApiSession;
        var sessionId = GetSessionId(session);
        var sourceKind = _vm.IsReplaying ? "replay" : _vm.IsSimulated ? "simulation" : session?.IsConnected == true ? "hardware" : "none";
        var dedicated = session is IDp200Session { IsConnected: true, IsMeasuring: true };
        var masked = MaskSerial(session?.Info.Serial);
        var live = session is IDp200Session { HasTelemetry: true } ble ? ble.LiveReading : null;
        // The 50 ms display tick may still replay a pre-command simulation sample.
        // Read the simulator's synchronized switch just like its setpoints. Keep
        // measurement/replay and hardware confirmation semantics unchanged.
        bool? output = null;
        if (session?.IsConnected == true && _vm.HasTelemetry)
            output = session is SimulatedSession && !_vm.IsReplaying ? session.OutputEnabled : _vm.OutputOn;
        return new ApiStateResponse(sessionId, sourceKind, _vm.IsReplaying ? "none" : dedicated ? "dp200-dedicated-edit" : _vm.CanControl ? "simulation-generic" : "none",
            _vm.IsConnected, _vm.IsSimulated, _vm.IsReplaying, _vm.CanControl && !_vm.IsReplaying, _vm.HasTelemetry,
            _vm.IsScanning, _vm.IsBusy, _vm.IsRecording, _vm.Automation.IsRunning,
            session?.IsConnected == true ? session.Info.Model : null, session?.IsConnected == true ? session.Info.Transport : null,
            masked, _vm.FaultText, output,
            session is SimulatedSession ? session.VoltageSetpoint : live?.SetMillivolts / 1000d,
            session is SimulatedSession ? session.CurrentSetpoint : live?.SetMilliamps / 1000d,
            !_vm.IsReplaying && session is SimulatedSession { IsConnected: true }
                ? new ProtectionLimits(session.Limits.Ovp, session.Limits.Ocp, session.Limits.Opp) : null,
            _vm.SampleRateHz, _vm.Automation.StatusText, _vm.Automation.IsRunning ? _vm.Automation.Progress : null,
            _vm.IsRecording ? Path.GetFileName(_vm.RecordingPath) : null,
            _vm.IsReplaying ? Path.GetFileName(_vm.ReplayFileName) : null);
    }

    private async Task<T> ExecuteReadAsync<T>(Func<T> action, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return await OnDispatcherAsync(() =>
        {
            EnsureAvailable();
            return Task.FromResult(action());
        }, cancellationToken);
    }

    private Task<T> ExecuteDeviceOperationAsync<T>(Func<Task<T>> action, CancellationToken token) =>
        ExecuteMutationAsync(action, token, hardware: true);

    private async Task<T> ExecuteAutomationStartAsync<T>(Func<Task<T>> action, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            return await OnDispatcherAsync(async () =>
            {
                EnsureAvailable();
                return await _vm.ApiExecuteExclusiveAsync(async () =>
                {
                    if (_vm.IsBusy) throw ApiRequestException.Conflict("busy", "A UI operation is in progress.");
                    _vm.ApiSetAutomationStartLease(true);
                    try { return await action(); }
                    finally { _vm.ApiSetAutomationStartLease(false); }
                }, cancellationToken);
            }, cancellationToken);
        }
        catch (OperationBusyException exception)
        { throw ApiRequestException.Conflict("busy", exception.Message); }
        catch (AutomationBusyException exception)
        { throw ApiRequestException.Conflict("busy", exception.Message); }
    }

    private async Task<T> ExecuteEmergencyMutationAsync<T>(Func<Task<T>> action, CancellationToken cancellationToken)
    {
        // Use the request token only to avoid starting a request that was already
        // cancelled. Once dispatched, the emergency transaction must retain the
        // AutomationEngine cancellation and write leases until it is safe to report.
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            return await OnDispatcherAsync(async () =>
            {
                EnsureAvailable();
                return await action();
            }, CancellationToken.None);
        }
        catch (AutomationBusyException exception)
        {
            // A second emergency is a real conflict; ordinary UI/API scheduler
            // occupancy is intentionally not observed by this path.
            throw ApiRequestException.Conflict("busy", exception.Message);
        }
    }

    private async Task<T> ExecuteMutationAsync<T>(Func<Task<T>> action, CancellationToken cancellationToken, bool hardware = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            return await OnDispatcherAsync(async () =>
            {
                EnsureAvailable();
                return await _vm.ApiExecuteExclusiveAsync(async () =>
                {
                    if (_vm.IsBusy) throw ApiRequestException.Conflict("busy", "A UI operation is in progress.");
                    if (hardware) return await _vm.RunHardwareOperationAsync(action);
                    _vm.ApiSetBusy(true);
                    try { return await action(); }
                    finally { _vm.ApiSetBusy(false); }
                }, cancellationToken);
            }, cancellationToken);
        }
        catch (OperationBusyException exception)
        {
            throw ApiRequestException.Conflict("busy", exception.Message);
        }
        catch (AutomationBusyException exception)
        {
            throw ApiRequestException.Conflict("busy", exception.Message);
        }
    }

    private Task<T> OnDispatcherAsync<T>(Func<Task<T>> action, CancellationToken cancellationToken)
    {
        var dispatcher = _vm.Dispatcher;
        if (!dispatcher.IsAvailable)
            throw ApiRequestException.Unavailable("Application dispatcher is unavailable or shutting down.");
        return dispatcher.InvokeRequiredAsync(action, cancellationToken);
    }

    private void EnsureAvailable()
    {
        if (_vm.ApiIsStopping) throw ApiRequestException.Unavailable("Application is stopping.");
        if (!_vm.ApiIsInitialized) throw ApiRequestException.Unavailable("Application is not initialized.");
    }

    private IDeviceSession RequireSession(string expectedSessionId, bool allowDuringReplay = false)
    {
        var session = _vm.ApiSession;
        if (session is null || !session.IsConnected) throw ApiRequestException.Conflict("no_device", "No connected device or simulation session.");
        if (!StringComparer.Ordinal.Equals(GetSessionId(session), expectedSessionId))
            throw ApiRequestException.Conflict("stale_session", "Session identifier is stale; read state and retry with the current session id.");
        if (_vm.IsReplaying && !allowDuringReplay) throw ApiRequestException.Conflict("replay_read_only", "Control is disabled while replaying.");
        return session;
    }

    private void EnsureSimulationControl(SimulatedSession session)
    {
        if (!session.IsConnected || !session.CanControl || _vm.IsReplaying)
            throw ApiRequestException.Conflict("not_controllable", "Simulation is not in a controllable state.");
        if (session.FaultText is not null)
            throw ApiRequestException.Conflict("fault_latched", "Simulation fault is latched; clear it before changing output or setpoints.");
    }

    private string GetSessionId(IDeviceSession? session)
    {
        // Restarting measurement on the same BLE connection is a new acquisition.
        var identity = (session as IDp200Session)?.MeasurementIdentity ?? session;
        if (!ReferenceEquals(_lastSession, identity))
        {
            _lastSession = identity;
            _sessionId = session == null ? null : Guid.NewGuid().ToString("N");
            _settingsBaseline = null;
            _presetsBaseline = null;
            _bluetoothNameBaseline = null;
        }
        return _sessionId ?? "none";
    }

    private string SourceKind() => _vm.IsReplaying ? "replay" : _vm.IsSimulated ? "simulation" : _vm.HasTelemetry ? "hardware" : "none";

    private static string SanitizeLog(string message)
    {
        var value = Regex.Replace(message, @"(?i)(?<![0-9a-f])(?:[0-9a-f]{12}|(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2})(?![0-9a-f])", "[address]");
        // Paths can contain spaces. Conservatively redact the remainder of the line:
        // the diagnostic message is less important than leaking a user's directory.
        value = Regex.Replace(value, @"(?i)(?:\b[A-Z]:[\\/]|\\\\|(?<![\w:])/(?:[^/\r\n]+/))[^\r\n]*", "[path]");
        return value.Length > 512 ? value[..512] : value;
    }
}
