using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

namespace PowerSupplyStudio.Api;

public sealed record ApiStateResponse(
    string? SessionId,
    string SourceKind,
    string ControlSurface,
    bool IsConnected,
    bool IsSimulated,
    bool IsReplaying,
    bool CanControl,
    bool HasTelemetry,
    bool IsScanning,
    bool IsBusy,
    bool IsRecording,
    bool IsAutomationRunning,
    string? Model,
    string? Transport,
    string? MaskedSerial,
    string? Fault,
    bool? OutputOn,
    double? VoltageSetpoint,
    double? CurrentSetpoint,
    ProtectionLimits? Limits,
    double SampleRateHz,
    string? AutomationStatus,
    double? AutomationProgress,
    string? RecordingFileName,
    string? ReplayFileName);

public sealed record ApiTelemetryResponse(string SourceKind, TelemetrySample? Sample);

public sealed record ApiTelemetryBatchResponse(
    string SourceKind,
    Guid Epoch,
    long RequestedCursor,
    long NextCursor,
    long OldestCursor,
    long LostSamples,
    IReadOnlyList<TelemetrySample> Samples);

public sealed record ApiPresetResponse(int Index, string Name, double Voltage, double Current, bool Enabled);

public sealed record ApiSettingsResponse(
    double VoltageSetpoint,
    double CurrentSetpoint,
    int MeterIndex,
    int WaveIndex,
    IReadOnlyList<ApiPresetResponse> Presets);

// Do not serialize the protocol snapshot: it also carries fields the API must not expose.
public sealed record ApiDp200Settings(int OverpowerDeciwatts, int OverheatCelsius, bool ReverseProtectionEnabled,
    int BacklightLevel, int ScreenOffLevel, int VolumeLevel, bool AutoOutputEnabled, bool PanelLocked);

public sealed record ApiDp200Patch(int? OverpowerDeciwatts = null, int? OverheatCelsius = null,
    bool? ReverseProtectionEnabled = null, int? BacklightLevel = null, int? ScreenOffLevel = null, int? VolumeLevel = null,
    bool? AutoOutputEnabled = null, bool? PanelLocked = null)
{
    internal void Validate()
    {
        if (AutoOutputEnabled.HasValue || PanelLocked.HasValue)
        {
            if (AutoOutputEnabled.HasValue && PanelLocked.HasValue || this != new ApiDp200Patch(
                AutoOutputEnabled: AutoOutputEnabled, PanelLocked: PanelLocked))
                throw ApiRequestException.Invalid("Power-on behavior and panel lock each require a separate request.");
            return;
        }
        if (OverpowerDeciwatts is null && OverheatCelsius is null && ReverseProtectionEnabled is null
            && BacklightLevel is null && ScreenOffLevel is null && VolumeLevel is null)
            throw ApiRequestException.Invalid("At least one DP200 setting is required.");
        if (OverpowerDeciwatts is < 100 or > 2150 || OverheatCelsius is < 50 or > 80
            || BacklightLevel is < 2 or > 20 || ScreenOffLevel is < 0 or > 6 || VolumeLevel is < 0 or > 3)
            throw ApiRequestException.Invalid("DP200 setting is outside the supported range.");
    }
}

public sealed record ApiDp200Snapshot(string SessionId, string Revision, ApiDp200Settings Settings);
public sealed record ApiDp200Operation(Guid OperationId, string SessionId, string Outcome, ApiStateResponse State,
    ApiDp200Settings Settings);

public sealed record ApiDp200Group(int Index, int SetMillivolts, int SetMilliamps, int OvpMillivolts, int OcpMilliamps);
public sealed record ApiDp200PresetsSnapshot(string SessionId, string Revision, int? ActiveIndex, IReadOnlyList<ApiDp200Group> Groups);
public sealed record ApiDp200PresetsOperation(Guid OperationId, string SessionId, string Outcome, ApiStateResponse State,
    int? ActiveIndex, IReadOnlyList<ApiDp200Group> Groups);
public sealed record ApiDp200PresetPatch(int? SetMillivolts, int? SetMilliamps, int? OvpMillivolts, int? OcpMilliamps)
{
    internal void Validate(int index)
    {
        if (index is < 0 or > 9 || (SetMillivolts is null && SetMilliamps is null && OvpMillivolts is null && OcpMilliamps is null)
            || SetMillivolts is < 0 or > 30000 || SetMilliamps is < 0 or > 10000
            || OvpMillivolts is < 0 or > 30000 || OcpMilliamps is < 0 or > 10000)
            throw ApiRequestException.Invalid("Specify group 0..9 and at least one in-range preset field (mV or mA).");
    }
}

public sealed record ApiDp200Details(string Model, int? DeviceType, int? HardwareVersionRaw, int? FirmwareVersionRaw,
    int? FirmwareCount, int? RunFlag, int? Year, int? Month, int? Day, int? BootVersion, int? AppVersion,
    string? SerialNumber, string Transport, string? SdkVersion, uint? ChannelState, int? DroppedSamples,
    bool FullMetadata, bool SupportsPresetSelection, bool SupportsBluetoothName, bool SupportsStatisticsClear,
    bool SupportsFullDeviceDetails, bool SupportsChannelState, bool SupportsDroppedSamples);

public sealed record ApiDp200DetailsSnapshot(string SessionId, ApiDp200Details Details);

public sealed record ApiDp200BluetoothNameSnapshot(string SessionId, string Revision, string Name);

public sealed record ApiDp200BluetoothNameOperation(Guid OperationId, string SessionId, string Outcome,
    ApiStateResponse State, string Name);

public sealed record ApiOperationResponse(
    Guid OperationId,
    string SessionId,
    string Outcome,
    ApiStateResponse State);

public sealed record ApiErrorResponse(string Code, string Message, string RequestId);
public sealed record ApiDeviceResponse(string Address, string Name, short Rssi, DateTimeOffset LastSeenUtc);
public sealed record ApiLogResponse(DateTimeOffset Timestamp, string Level, string Message);
public sealed record ApiAutomationResponse(bool IsRunning, double Progress, string Status, string? CurrentStep,
    IReadOnlyList<PowerSupplyStudio.Automation.AutomationEvent> Events);
public sealed record ApiAutomationProgramsResponse(ApiSequenceProgram Sequence, ApiSweepProgram Sweep, ApiTimerProgram Timer);
public sealed record ApiSequenceProgram(bool Loop, int LoopCount, bool OutputOffAtEnd, IReadOnlyList<ApiSequenceGroup> Groups);
public sealed record ApiSequenceGroup(string Name, int RepeatCount, IReadOnlyList<ApiSequenceStep> Steps);
public sealed record ApiSequenceStep(string Name, double? Voltage, double? Current, bool? Output, double DwellSeconds);
public sealed record ApiSweepProgram(string Target, double Start, double Stop, double Step, double DwellSeconds, bool OutputOffAtEnd);
public sealed record ApiTimerProgram(double TotalSeconds, bool OutputOffAtEnd);
public sealed record ApiReplayFileResponse(string FileName, long SizeBytes, DateTimeOffset LastWriteUtc);
public sealed record ApiPresetUpdateRequest(string Name, double Voltage, double Current, bool Enabled);
public sealed record ApiRefreshRequest(int MeterIndex, int WaveIndex);

public sealed record ApiTriggerStatusResponse(bool IsArmed, bool IsCapturing, double Progress, string Status,
    Guid? ActiveCaptureId, bool CanArm, string? SaveError);

public sealed record ApiCaptureMetadataResponse(Guid Id, string SessionId, string SourceKind, string Reason,
    DateTimeOffset TriggeredAt, DateTimeOffset? CompletedAt, int TriggerIndex, bool PreTriggerComplete,
    bool PostTriggerComplete, bool IsComplete, string? IncompleteReason, string? CsvFileName, int SampleCount,
    CaptureRuleSet Configuration);

public sealed record ApiTriggerSamplesResponse(Guid CaptureId, int NextCursor, int Total,
    IReadOnlyList<TelemetrySample> Samples);

public sealed record ApiSimulationStartRequest;

public sealed record ApiSessionRequest(string ExpectedSessionId);

public sealed record ApiOutputRequest(string ExpectedSessionId, bool Enabled);

public sealed record ApiSetpointsRequest(string ExpectedSessionId, double Voltage, double Current);

public sealed record ApiLimitsRequest(string ExpectedSessionId, double Ovp, double Ocp, double Opp);

public sealed class ApiRequestException(int statusCode, string code, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
    public string Code { get; } = code;

    public static ApiRequestException Invalid(string message) => new(422, "invalid_request", message);
    public static ApiRequestException Conflict(string code, string message) => new(409, code, message);
    public static ApiRequestException Unavailable(string message) => new(503, "unavailable", message);
}

public interface IApiBackend
{
    Task<ApiStateResponse> GetStateAsync(CancellationToken cancellationToken);
    Task<ApiTelemetryResponse> GetLatestTelemetryAsync(CancellationToken cancellationToken);
    Task<ApiTelemetryBatchResponse> GetTelemetrySamplesAsync(long cursor, int limit, Guid? epoch, CancellationToken cancellationToken);
    Task<ApiDp200Snapshot> ReadDp200SettingsAsync(string expectedSessionId, CancellationToken token);
    Task<ApiDp200Operation> WriteDp200SettingsAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, ApiDp200Patch patch, CancellationToken token);
    Task<ApiDp200PresetsSnapshot> ReadDp200PresetsAsync(string expectedSessionId, CancellationToken token);
    Task<ApiDp200PresetsOperation> WriteDp200PresetAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, int index, ApiDp200PresetPatch patch, CancellationToken token);
    Task<ApiDp200PresetsOperation> SelectDp200PresetAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, int index, CancellationToken token);
    Task<ApiOperationResponse> ClearDp200StatisticsAsync(Guid operationId, string expectedSessionId, CancellationToken token);
    Task<ApiDp200DetailsSnapshot> ReadDp200DetailsAsync(string expectedSessionId, CancellationToken token);
    Task<ApiDp200BluetoothNameSnapshot> ReadDp200BluetoothNameAsync(string expectedSessionId, CancellationToken token);
    Task<ApiDp200BluetoothNameOperation> WriteDp200BluetoothNameAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, string name, CancellationToken token);
    Task<ApiSettingsResponse> GetSettingsAsync(CancellationToken cancellationToken);
    Task<ApiAutomationResponse> GetAutomationAsync(CancellationToken cancellationToken);
    Task<ApiAutomationProgramsResponse> GetAutomationProgramsAsync(CancellationToken cancellationToken);
    Task<ApiAutomationProgramsResponse> UpdateSequenceProgramAsync(ApiSequenceProgram program, CancellationToken cancellationToken);
    Task<ApiAutomationProgramsResponse> UpdateSweepProgramAsync(ApiSweepProgram program, CancellationToken cancellationToken);
    Task<ApiAutomationProgramsResponse> UpdateTimerProgramAsync(ApiTimerProgram program, CancellationToken cancellationToken);
    Task<IReadOnlyList<ApiDeviceResponse>> GetDevicesAsync(CancellationToken cancellationToken);
    Task<ApiOperationResponse> ConnectDeviceAsync(Guid operationId, string address, CancellationToken cancellationToken);
    Task<ApiOperationResponse> DisconnectSessionAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<IReadOnlyList<ApiLogResponse>> GetLogsAsync(int limit, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StartAutomationAsync(Guid operationId, string expectedSessionId, string program, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StopAutomationAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<IReadOnlyList<ApiReplayFileResponse>> GetReplayFilesAsync(CancellationToken cancellationToken);
    Task<ApiOperationResponse> StartReplayAsync(Guid operationId, string fileName, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StopReplayAsync(Guid operationId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StartSimulationAsync(Guid operationId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> SetOutputAsync(Guid operationId, string expectedSessionId, bool enabled, CancellationToken cancellationToken);
    Task<ApiOperationResponse> EmergencyStopAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> SetSetpointsAsync(Guid operationId, string expectedSessionId, double voltage, double current, CancellationToken cancellationToken);
    Task<ApiOperationResponse> SetLimitsAsync(Guid operationId, string expectedSessionId, double ovp, double ocp, double opp, CancellationToken cancellationToken);
    Task<ApiOperationResponse> ClearFaultAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StartScanAsync(Guid operationId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StopScanAsync(Guid operationId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StartRecordingAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> StopRecordingAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<ApiSettingsResponse> SetRefreshAsync(int meterIndex, int waveIndex, CancellationToken cancellationToken);
    Task<ApiSettingsResponse> UpdatePresetAsync(int index, ApiPresetUpdateRequest request, CancellationToken cancellationToken);
    Task<ApiOperationResponse> ApplyPresetAsync(Guid operationId, string expectedSessionId, int index, CancellationToken cancellationToken);
    Task<ApiOperationResponse> SaveSettingsAsync(CancellationToken cancellationToken);
    Task<CaptureRuleSet> GetTriggerConfigAsync(CancellationToken cancellationToken);
    Task<ApiOperationResponse> ConfigureTriggerAsync(Guid operationId, CaptureRuleSet rules, CancellationToken cancellationToken);
    Task<ApiTriggerStatusResponse> GetTriggerStatusAsync(CancellationToken cancellationToken);
    Task<ApiOperationResponse> ArmTriggerAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<ApiOperationResponse> DisarmTriggerAsync(Guid operationId, string expectedSessionId, CancellationToken cancellationToken);
    Task<IReadOnlyList<ApiCaptureMetadataResponse>> GetTriggerCapturesAsync(CancellationToken cancellationToken);
    Task<ApiTriggerSamplesResponse> GetTriggerSamplesAsync(Guid captureId, int cursor, int limit, CancellationToken cancellationToken);
    Task<ApiOperationResponse> SaveTriggerCaptureAsync(Guid operationId, Guid captureId, CancellationToken cancellationToken);
}
