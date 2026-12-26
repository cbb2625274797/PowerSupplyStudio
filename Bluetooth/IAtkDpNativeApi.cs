namespace PowerSupplyStudio.Bluetooth;

/// <summary>Native SDK seam used by Dp200NativeSession so offline tests can supply a fake device.</summary>
internal interface IAtkDpNativeApi
{
    string GetSdkVersion();
    IReadOnlyList<string> DiscoverHid(uint timeoutMs);
    ulong OpenHid(string path, uint timeoutMs);
    ulong OpenBle(string deviceId, uint timeoutMs);
    void Close(ulong handle);
    AtkDpInfoData GetInfo(ulong handle, uint timeoutMs);
    AtkDpRealtimeData GetRealtime(ulong handle, uint timeoutMs);
    void SetOutput(ulong handle, bool enabled, uint voltageMv, uint currentMa, bool clearCapacity, uint timeoutMs);
    void DisableOutput(ulong handle, uint timeoutMs);
    AtkDpPresetData GetPreset(ulong handle, uint group, uint timeoutMs);
    void SetPreset(ulong handle, AtkDpPresetData value, bool select, bool save, uint timeoutMs);
    void SelectPreset(ulong handle, uint group, uint timeoutMs);
    AtkDpSystemData GetSystem(ulong handle, uint timeoutMs);
    void SetSystem(ulong handle, AtkDpSystemData settings, uint timeoutMs);
    string GetBluetoothName(ulong handle, uint timeoutMs);
    void SetBluetoothName(ulong handle, string name, uint timeoutMs);
    void MonitorStart(ulong handle, uint intervalMs, bool waveform, uint rate, uint capacity);
    (AtkDpMonitorSample[] Samples, uint Dropped) MonitorRead(ulong handle, AtkDpNativeSdk.AtkDpSampleBuffer buffer);
    void MonitorStop(ulong handle);
}

internal sealed class AtkDpNativeApi : IAtkDpNativeApi
{
    public static AtkDpNativeApi Instance { get; } = new();

    public string GetSdkVersion() => AtkDpNativeSdk.GetSdkVersion();
    public IReadOnlyList<string> DiscoverHid(uint timeoutMs) => AtkDpNativeSdk.DiscoverHid(timeoutMs);
    public ulong OpenHid(string path, uint timeoutMs) => AtkDpNativeSdk.OpenHid(path, timeoutMs);
    public ulong OpenBle(string deviceId, uint timeoutMs) => AtkDpNativeSdk.OpenBle(deviceId, timeoutMs);
    public void Close(ulong handle) => AtkDpNativeSdk.Close(handle);
    public AtkDpInfoData GetInfo(ulong handle, uint timeoutMs) => AtkDpNativeSdk.GetInfo(handle, timeoutMs);
    public AtkDpRealtimeData GetRealtime(ulong handle, uint timeoutMs) => AtkDpNativeSdk.GetRealtime(handle, timeoutMs);
    public void SetOutput(ulong handle, bool enabled, uint voltageMv, uint currentMa, bool clearCapacity, uint timeoutMs) =>
        AtkDpNativeSdk.SetOutput(handle, enabled, voltageMv, currentMa, clearCapacity, timeoutMs);
    public void DisableOutput(ulong handle, uint timeoutMs) => AtkDpNativeSdk.DisableOutput(handle, timeoutMs);
    public AtkDpPresetData GetPreset(ulong handle, uint group, uint timeoutMs) => AtkDpNativeSdk.GetPreset(handle, group, timeoutMs);
    public void SetPreset(ulong handle, AtkDpPresetData value, bool select, bool save, uint timeoutMs) =>
        AtkDpNativeSdk.SetPreset(handle, value, select, save, timeoutMs);
    public void SelectPreset(ulong handle, uint group, uint timeoutMs) => AtkDpNativeSdk.SelectPreset(handle, group, timeoutMs);
    public AtkDpSystemData GetSystem(ulong handle, uint timeoutMs) => AtkDpNativeSdk.GetSystem(handle, timeoutMs);
    public void SetSystem(ulong handle, AtkDpSystemData settings, uint timeoutMs) =>
        AtkDpNativeSdk.SetSystem(handle, settings, timeoutMs);
    public string GetBluetoothName(ulong handle, uint timeoutMs) => AtkDpNativeSdk.GetBluetoothName(handle, timeoutMs);
    public void SetBluetoothName(ulong handle, string name, uint timeoutMs) =>
        AtkDpNativeSdk.SetBluetoothName(handle, name, timeoutMs);
    public void MonitorStart(ulong handle, uint intervalMs, bool waveform, uint rate, uint capacity) =>
        AtkDpNativeSdk.MonitorStart(handle, intervalMs, waveform, rate, capacity);
    public (AtkDpMonitorSample[] Samples, uint Dropped) MonitorRead(ulong handle, AtkDpNativeSdk.AtkDpSampleBuffer buffer) =>
        AtkDpNativeSdk.MonitorRead(handle, buffer);
    public void MonitorStop(ulong handle) => AtkDpNativeSdk.MonitorStop(handle);
}
