using PowerSupplyStudio.Api;
using PowerSupplyStudio.Recording;

internal abstract class ApiBackendBase : IApiBackend
{
    protected static Task<T> Unsupported<T>() => Task.FromException<T>(new NotSupportedException());
    public virtual Task<ApiStateResponse> GetStateAsync(CancellationToken token) => Unsupported<ApiStateResponse>();
    public virtual Task<ApiTelemetryResponse> GetLatestTelemetryAsync(CancellationToken token) => Unsupported<ApiTelemetryResponse>();
    public virtual Task<ApiTelemetryBatchResponse> GetTelemetrySamplesAsync(long cursor, int limit, Guid? epoch, CancellationToken token) => Unsupported<ApiTelemetryBatchResponse>();
    public virtual Task<ApiDp200Snapshot> ReadDp200SettingsAsync(string expectedSessionId, CancellationToken token) => Unsupported<ApiDp200Snapshot>();
    public virtual Task<ApiDp200Operation> WriteDp200SettingsAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, ApiDp200Patch patch, CancellationToken token) => Unsupported<ApiDp200Operation>();
    public virtual Task<ApiDp200PresetsSnapshot> ReadDp200PresetsAsync(string expectedSessionId, CancellationToken token) => Unsupported<ApiDp200PresetsSnapshot>();
    public virtual Task<ApiDp200PresetsOperation> WriteDp200PresetAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, int index, ApiDp200PresetPatch patch, CancellationToken token) => Unsupported<ApiDp200PresetsOperation>();
    public virtual Task<ApiDp200PresetsOperation> SelectDp200PresetAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, int index, CancellationToken token) => Unsupported<ApiDp200PresetsOperation>();
    public virtual Task<ApiOperationResponse> ClearDp200StatisticsAsync(Guid operationId, string expectedSessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiDp200DetailsSnapshot> ReadDp200DetailsAsync(string expectedSessionId, CancellationToken token) => Unsupported<ApiDp200DetailsSnapshot>();
    public virtual Task<ApiDp200BluetoothNameSnapshot> ReadDp200BluetoothNameAsync(string expectedSessionId, CancellationToken token) => Unsupported<ApiDp200BluetoothNameSnapshot>();
    public virtual Task<ApiDp200BluetoothNameOperation> WriteDp200BluetoothNameAsync(Guid operationId, string expectedSessionId,
        string expectedRevision, string name, CancellationToken token) => Unsupported<ApiDp200BluetoothNameOperation>();
    public virtual Task<ApiSettingsResponse> GetSettingsAsync(CancellationToken token) => Unsupported<ApiSettingsResponse>();
    public virtual Task<ApiAutomationResponse> GetAutomationAsync(CancellationToken token) => Unsupported<ApiAutomationResponse>();
    public virtual Task<ApiAutomationProgramsResponse> GetAutomationProgramsAsync(CancellationToken token) => Unsupported<ApiAutomationProgramsResponse>();
    public virtual Task<ApiAutomationProgramsResponse> UpdateSequenceProgramAsync(ApiSequenceProgram program, CancellationToken token) => Unsupported<ApiAutomationProgramsResponse>();
    public virtual Task<ApiAutomationProgramsResponse> UpdateSweepProgramAsync(ApiSweepProgram program, CancellationToken token) => Unsupported<ApiAutomationProgramsResponse>();
    public virtual Task<ApiAutomationProgramsResponse> UpdateTimerProgramAsync(ApiTimerProgram program, CancellationToken token) => Unsupported<ApiAutomationProgramsResponse>();
    public virtual Task<IReadOnlyList<ApiDeviceResponse>> GetDevicesAsync(CancellationToken token) => Unsupported<IReadOnlyList<ApiDeviceResponse>>();
    public virtual Task<ApiOperationResponse> ConnectDeviceAsync(Guid operationId, string address, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> DisconnectSessionAsync(Guid operationId, string sessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<IReadOnlyList<ApiLogResponse>> GetLogsAsync(int limit, CancellationToken token) => Unsupported<IReadOnlyList<ApiLogResponse>>();
    public virtual Task<ApiOperationResponse> StartAutomationAsync(Guid operationId, string sessionId, string program, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StopAutomationAsync(Guid operationId, string sessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<IReadOnlyList<ApiReplayFileResponse>> GetReplayFilesAsync(CancellationToken token) => Unsupported<IReadOnlyList<ApiReplayFileResponse>>();
    public virtual Task<ApiOperationResponse> StartReplayAsync(Guid operationId, string fileName, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StopReplayAsync(Guid operationId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StartSimulationAsync(Guid operationId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> SetOutputAsync(Guid operationId, string sessionId, bool enabled, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> EmergencyStopAsync(Guid operationId, string sessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> SetSetpointsAsync(Guid operationId, string sessionId, double voltage, double current, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> SetLimitsAsync(Guid operationId, string sessionId, double ovp, double ocp, double opp, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> ClearFaultAsync(Guid operationId, string sessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StartScanAsync(Guid operationId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StopScanAsync(Guid operationId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StartRecordingAsync(Guid operationId, string sessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> StopRecordingAsync(Guid operationId, string sessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiSettingsResponse> SetRefreshAsync(int meterIndex, int waveIndex, CancellationToken token) => Unsupported<ApiSettingsResponse>();
    public virtual Task<ApiSettingsResponse> UpdatePresetAsync(int index, ApiPresetUpdateRequest request, CancellationToken token) => Unsupported<ApiSettingsResponse>();
    public virtual Task<ApiOperationResponse> ApplyPresetAsync(Guid operationId, string sessionId, int index, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> SaveSettingsAsync(CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<CaptureRuleSet> GetTriggerConfigAsync(CancellationToken token) => Unsupported<CaptureRuleSet>();
    public virtual Task<ApiOperationResponse> ConfigureTriggerAsync(Guid operationId, CaptureRuleSet rules, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiTriggerStatusResponse> GetTriggerStatusAsync(CancellationToken token) => Unsupported<ApiTriggerStatusResponse>();
    public virtual Task<ApiOperationResponse> ArmTriggerAsync(Guid operationId, string expectedSessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<ApiOperationResponse> DisarmTriggerAsync(Guid operationId, string expectedSessionId, CancellationToken token) => Unsupported<ApiOperationResponse>();
    public virtual Task<IReadOnlyList<ApiCaptureMetadataResponse>> GetTriggerCapturesAsync(CancellationToken token) => Unsupported<IReadOnlyList<ApiCaptureMetadataResponse>>();
    public virtual Task<ApiTriggerSamplesResponse> GetTriggerSamplesAsync(Guid captureId, int cursor, int limit, CancellationToken token) => Unsupported<ApiTriggerSamplesResponse>();
    public virtual Task<ApiOperationResponse> SaveTriggerCaptureAsync(Guid operationId, Guid captureId, CancellationToken token) => Unsupported<ApiOperationResponse>();
}

