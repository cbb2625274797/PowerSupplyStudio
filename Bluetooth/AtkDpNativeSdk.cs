using System.Runtime.InteropServices;
using System.Text;

namespace PowerSupplyStudio.Bluetooth;

public sealed class AtkDpNativeException : InvalidOperationException
{
    public int Status { get; }
    public string Operation { get; }

    internal AtkDpNativeException(int status, string operation, string detail)
        : base(string.IsNullOrWhiteSpace(detail) ? $"{operation}失败（{status}）" : $"{operation}失败（{status}）：{detail}")
    {
        Status = status;
        Operation = operation;
    }
}

internal readonly record struct AtkDpBleDeviceInfo(string DeviceId, string Name, int RssiDbm);

internal readonly record struct AtkDpInfoData(uint DeviceType, uint HardwareVersion, uint FirmwareVersion,
    uint FirmwareCount, uint RunFlag, uint Year, uint Month, uint Day, uint BootVersion, uint AppVersion,
    string SerialNumber);

internal readonly record struct AtkDpRealtimeData(uint MaxVoltageMv, uint SetVoltageMv, uint SetCurrentMa,
    uint VoltageMv, uint CurrentMa, uint WorkSeconds, uint CapacityMah, uint EnergyMwh,
    int TemperatureDecicelsius, uint Group, uint OutputMode, uint ProtectionState, uint ChannelState,
    long TimestampUnixMs);

internal readonly record struct AtkDpPresetData(uint Group, uint VoltageMv, uint CurrentMa,
    uint OvpMv, uint OcpMa, uint Enabled);

internal readonly record struct AtkDpSystemData(uint OverPowerDeciwatts, uint OverheatCelsius,
    uint ReverseProtection, uint Backlight, uint ScreenOffTime, uint Volume, uint AutoOutput,
    int BodyTemperatureDecicelsius, uint PanelLocked, uint WirelessSignalStrength);

internal readonly record struct AtkDpMonitorSample(uint Kind, AtkDpRealtimeData Realtime,
    uint VoltageMv, uint CurrentMa, uint IntervalMs);

/// <summary>
/// P/Invoke wrapper around the vendor-provided AtkDpNative.dll (SDK 1.1.0, ABI 1).
/// Every failed call reads the thread-local error text immediately; writes are
/// never retried here.
/// </summary>
internal static class AtkDpNativeSdk
{
    public const uint AbiVersion = 1;
    private const string Library = "AtkDpNative";
    private const int MaxTimeoutMs = 300000;

    public static bool IsSupportedPlatform =>
        OperatingSystem.IsWindows() && Environment.Is64BitProcess;

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern uint atk_dp_abi_version();

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_sdk_version(IntPtr buffer, uint capacity, out uint required);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_last_error(IntPtr buffer, uint capacity, out uint required);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_discover(uint index, IntPtr path, uint capacity, out uint required,
        out uint count, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_open(IntPtr path, out ulong handle, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_close(ulong handle);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_ble_scan(IntPtr prefix, uint scanMs, out ulong scan, out uint count);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_ble_scan_get(ulong scan, uint index, ref AtkDpBleDevice device);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_ble_scan_close(ulong scan);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_ble_open(IntPtr deviceId, out ulong handle, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_get_info(ulong handle, ref AtkDpInfo info, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_get_realtime(ulong handle, ref AtkDpRealtime data, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_set_output(ulong handle, uint enabled, uint voltageMv, uint currentMa,
        uint clearCapacity, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_disable_output(ulong handle, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_get_preset(ulong handle, uint group, ref AtkDpPreset preset, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_set_preset(ulong handle, ref AtkDpPreset preset, uint select, uint save,
        uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_select_preset(ulong handle, uint group, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_get_system(ulong handle, ref AtkDpSystem settings, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_set_system(ulong handle, ref AtkDpSystem settings, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_get_bluetooth_name(ulong handle, IntPtr buffer, uint capacity,
        out uint required, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_set_bluetooth_name(ulong handle, IntPtr name, uint timeoutMs);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_monitor_start(ulong handle, uint intervalMs, uint waveform, uint rate,
        uint capacity);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_monitor_read(ulong handle, [Out] AtkDpSample[] samples, uint capacity,
        out uint count, out uint dropped);

    [DllImport(Library, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int atk_dp_monitor_stop(ulong handle);

    [StructLayout(LayoutKind.Sequential)]
    internal struct AtkDpBleDevice
    {
        public uint Size;
        public int RssiDbm;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 128)] public byte[] DeviceId;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)] public byte[] Name;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AtkDpRealtime
    {
        public uint Size, MaxVoltageMv, SetVoltageMv, SetCurrentMa, VoltageMv, CurrentMa;
        public uint WorkSeconds, CapacityMah, EnergyMwh;
        public int TemperatureDecicelsius;
        public uint Group, OutputMode, ProtectionState, ChannelState;
        public long TimestampUnixMs;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AtkDpInfo
    {
        public uint Size, DeviceType, HardwareVersion, FirmwareVersion, FirmwareCount, RunFlag;
        public uint Year, Month, Day, BootVersion, AppVersion;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 128)] public byte[] SerialNumber;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AtkDpPreset
    {
        public uint Size, Group, VoltageMv, CurrentMa, OvpMv, OcpMa, Enabled;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AtkDpSystem
    {
        public uint Size, OverPowerDeciwatts, OverheatCelsius, ReverseProtection, Backlight;
        public uint ScreenOffTime, Volume, AutoOutput;
        public int BodyTemperatureDecicelsius;
        public uint PanelLocked, WirelessSignalStrength;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct AtkDpSample
    {
        public uint Size, Kind;
        public AtkDpRealtime Realtime;
        public uint VoltageMv, CurrentMa, IntervalMs;
    }

    private static readonly object LayoutGate = new();
    private static bool _layoutChecked;

    public static void EnsureSupported()
    {
        if (!IsSupportedPlatform)
            throw new PlatformNotSupportedException("AtkDpNative 仅支持 Windows x64。");
        if (_layoutChecked) return;
        lock (LayoutGate)
        {
            if (_layoutChecked) return;
            if (Marshal.SizeOf<AtkDpInfo>() != 172 || Marshal.SizeOf<AtkDpRealtime>() != 64
                || Marshal.SizeOf<AtkDpPreset>() != 28 || Marshal.SizeOf<AtkDpSystem>() != 44
                || Marshal.SizeOf<AtkDpSample>() != 88 || Marshal.SizeOf<AtkDpBleDevice>() != 392)
                throw new InvalidOperationException("AtkDpNative 结构体布局与 SDK ABI 1 不一致。");
            _layoutChecked = true;
        }
    }

    public static string GetSdkVersion()
    {
        EnsureSupported();
        var status = atk_dp_sdk_version(IntPtr.Zero, 0, out uint required);
        if (status != -6 && status != 0) Throw(status, "读取 SDK 版本");
        var size = Math.Max(required, 64u);
        var buffer = Marshal.AllocHGlobal((int)size);
        try
        {
            status = atk_dp_sdk_version(buffer, size, out required);
            if (status != 0) Throw(status, "读取 SDK 版本");
            return Marshal.PtrToStringUTF8(buffer) ?? string.Empty;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public static IReadOnlyList<string> DiscoverHid(uint timeoutMs = 10000)
    {
        EnsureSupported();
        ValidateTimeout(timeoutMs);
        var paths = new List<string>();
        var status = atk_dp_discover(0, IntPtr.Zero, 0, out uint required, out uint count, timeoutMs);
        if (status == -2 && count == 0) return paths;
        if (status != 0 && status != -6) Throw(status, "枚举 USB HID");
        var size = Math.Max(required, 4096u);
        var buffer = Marshal.AllocHGlobal((int)size);
        try
        {
            for (uint index = 0; index < count; index++)
            {
                status = atk_dp_discover(index, buffer, size, out required, out count, timeoutMs);
                if (status == -2 && index >= count) break;
                if (status == -6)
                {
                    Marshal.FreeHGlobal(buffer);
                    size = Math.Max(required, size * 2);
                    buffer = Marshal.AllocHGlobal((int)size);
                    status = atk_dp_discover(index, buffer, size, out required, out count, timeoutMs);
                }
                if (status == -2) break;
                if (status != 0) Throw(status, "枚举 USB HID");
                var path = Marshal.PtrToStringUTF8(buffer);
                if (!string.IsNullOrWhiteSpace(path) && !paths.Contains(path, StringComparer.Ordinal))
                    paths.Add(path);
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
        return paths;
    }

    public static ulong OpenHid(string path, uint timeoutMs = 10000)
    {
        EnsureSupported();
        ValidateTimeout(timeoutMs);
        var pointer = AllocUtf8(path);
        try
        {
            var status = atk_dp_open(pointer, out var handle, timeoutMs);
            if (status != 0) Throw(status, "打开 USB HID");
            return handle;
        }
        finally { Marshal.FreeHGlobal(pointer); }
    }

    public static IReadOnlyList<AtkDpBleDeviceInfo> ScanBle(string? namePrefix, uint scanMs = 10000)
    {
        EnsureSupported();
        if (scanMs is < 100 or > 60000) throw new ArgumentOutOfRangeException(nameof(scanMs));
        IntPtr prefix = IntPtr.Zero;
        try
        {
            if (namePrefix is not null) prefix = AllocUtf8(namePrefix);
            var status = atk_dp_ble_scan(prefix, scanMs, out var scan, out var count);
            if (status != 0) Throw(status, "扫描 BLE");
            try
            {
                var result = new List<AtkDpBleDeviceInfo>((int)count);
                for (uint index = 0; index < count; index++)
                {
                    var item = new AtkDpBleDevice { Size = (uint)Marshal.SizeOf<AtkDpBleDevice>(), DeviceId = new byte[128], Name = new byte[256] };
                    status = atk_dp_ble_scan_get(scan, index, ref item);
                    if (status != 0) Throw(status, "读取 BLE 扫描结果");
                    result.Add(new AtkDpBleDeviceInfo(DecodeCString(item.DeviceId), DecodeCString(item.Name), item.RssiDbm));
                }
                return result;
            }
            finally { atk_dp_ble_scan_close(scan); }
        }
        finally { if (prefix != IntPtr.Zero) Marshal.FreeHGlobal(prefix); }
    }

    public static ulong OpenBle(string deviceId, uint timeoutMs = 10000)
    {
        EnsureSupported();
        ValidateTimeout(timeoutMs);
        var pointer = AllocUtf8(deviceId);
        try
        {
            var status = atk_dp_ble_open(pointer, out var handle, timeoutMs);
            if (status != 0) Throw(status, "打开 BLE 设备");
            return handle;
        }
        finally { Marshal.FreeHGlobal(pointer); }
    }

    public static void Close(ulong handle)
    {
        var status = atk_dp_close(handle);
        if (status != 0 && status != -4) Throw(status, "关闭设备");
    }

    public static AtkDpInfoData GetInfo(ulong handle, uint timeoutMs = 10000)
    {
        var info = new AtkDpInfo { Size = (uint)Marshal.SizeOf<AtkDpInfo>(), SerialNumber = new byte[128] };
        var status = atk_dp_get_info(handle, ref info, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "读取设备信息");
        return new AtkDpInfoData(info.DeviceType, info.HardwareVersion, info.FirmwareVersion, info.FirmwareCount,
            info.RunFlag, info.Year, info.Month, info.Day, info.BootVersion, info.AppVersion,
            DecodeCString(info.SerialNumber));
    }

    public static AtkDpRealtimeData GetRealtime(ulong handle, uint timeoutMs = 10000)
    {
        var data = new AtkDpRealtime { Size = (uint)Marshal.SizeOf<AtkDpRealtime>() };
        var status = atk_dp_get_realtime(handle, ref data, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "读取实时数据");
        return ToManaged(data);
    }

    public static void SetOutput(ulong handle, bool enabled, uint voltageMv, uint currentMa,
        bool clearCapacity, uint timeoutMs = 10000)
    {
        if (voltageMv > 30000 || currentMa > 10000) throw new ArgumentOutOfRangeException(nameof(voltageMv));
        var status = atk_dp_set_output(handle, enabled ? 1u : 0u, voltageMv, currentMa,
            clearCapacity ? 1u : 0u, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "设置输出");
    }

    public static void DisableOutput(ulong handle, uint timeoutMs = 10000)
    {
        var status = atk_dp_disable_output(handle, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "关闭输出");
    }

    public static AtkDpPresetData GetPreset(ulong handle, uint group, uint timeoutMs = 10000)
    {
        if (group > 9) throw new ArgumentOutOfRangeException(nameof(group));
        var preset = new AtkDpPreset { Size = (uint)Marshal.SizeOf<AtkDpPreset>(), Group = group };
        var status = atk_dp_get_preset(handle, group, ref preset, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "读取预设组");
        return new AtkDpPresetData(preset.Group, preset.VoltageMv, preset.CurrentMa, preset.OvpMv, preset.OcpMa, preset.Enabled);
    }

    public static void SetPreset(ulong handle, AtkDpPresetData value, bool select, bool save, uint timeoutMs = 10000)
    {
        if (value.Group > 9 || value.VoltageMv > 30000 || value.CurrentMa > 10000 || value.OvpMv > 30000 || value.OcpMa > 10000)
            throw new ArgumentOutOfRangeException(nameof(value));
        var preset = new AtkDpPreset
        {
            Size = (uint)Marshal.SizeOf<AtkDpPreset>(), Group = value.Group, VoltageMv = value.VoltageMv,
            CurrentMa = value.CurrentMa, OvpMv = value.OvpMv, OcpMa = value.OcpMa, Enabled = value.Enabled
        };
        var status = atk_dp_set_preset(handle, ref preset, select ? 1u : 0u, save ? 1u : 0u, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "写入预设组");
    }

    public static void SelectPreset(ulong handle, uint group, uint timeoutMs = 10000)
    {
        if (group > 9) throw new ArgumentOutOfRangeException(nameof(group));
        var status = atk_dp_select_preset(handle, group, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "选择预设组");
    }

    public static AtkDpSystemData GetSystem(ulong handle, uint timeoutMs = 10000)
    {
        var settings = new AtkDpSystem { Size = (uint)Marshal.SizeOf<AtkDpSystem>() };
        var status = atk_dp_get_system(handle, ref settings, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "读取系统设置");
        return new AtkDpSystemData(settings.OverPowerDeciwatts, settings.OverheatCelsius, settings.ReverseProtection,
            settings.Backlight, settings.ScreenOffTime, settings.Volume, settings.AutoOutput,
            settings.BodyTemperatureDecicelsius, settings.PanelLocked, settings.WirelessSignalStrength);
    }

    public static void SetSystem(ulong handle, AtkDpSystemData settings, uint timeoutMs = 10000)
    {
        if (settings.OverPowerDeciwatts is < 100 or > 2150 || settings.OverheatCelsius is < 50 or > 80
            || settings.Backlight is < 2 or > 20 || settings.ScreenOffTime > 6 || settings.Volume > 3
            || settings.ReverseProtection > 1 || settings.AutoOutput > 1 || settings.PanelLocked > 1)
            throw new ArgumentOutOfRangeException(nameof(settings));
        var raw = new AtkDpSystem
        {
            Size = (uint)Marshal.SizeOf<AtkDpSystem>(), OverPowerDeciwatts = settings.OverPowerDeciwatts,
            OverheatCelsius = settings.OverheatCelsius, ReverseProtection = settings.ReverseProtection,
            Backlight = settings.Backlight, ScreenOffTime = settings.ScreenOffTime, Volume = settings.Volume,
            AutoOutput = settings.AutoOutput, BodyTemperatureDecicelsius = settings.BodyTemperatureDecicelsius,
            PanelLocked = settings.PanelLocked, WirelessSignalStrength = settings.WirelessSignalStrength
        };
        var status = atk_dp_set_system(handle, ref raw, ClampTimeout(timeoutMs));
        if (status != 0) Throw(status, "写入系统设置");
    }

    public static string GetBluetoothName(ulong handle, uint timeoutMs = 10000)
    {
        var buffer = Marshal.AllocHGlobal(256);
        try
        {
            var status = atk_dp_get_bluetooth_name(handle, buffer, 256, out uint required, ClampTimeout(timeoutMs));
            if (status == -6 && required > 256)
            {
                Marshal.FreeHGlobal(buffer);
                buffer = Marshal.AllocHGlobal((int)required);
                status = atk_dp_get_bluetooth_name(handle, buffer, required, out required, ClampTimeout(timeoutMs));
            }
            if (status != 0) Throw(status, "读取蓝牙名称");
            return Marshal.PtrToStringUTF8(buffer) ?? string.Empty;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public static void SetBluetoothName(ulong handle, string name, uint timeoutMs = 10000)
    {
        var pointer = AllocUtf8(name);
        try
        {
            var status = atk_dp_set_bluetooth_name(handle, pointer, ClampTimeout(timeoutMs));
            if (status != 0) Throw(status, "写入蓝牙名称");
        }
        finally { Marshal.FreeHGlobal(pointer); }
    }

    public static void MonitorStart(ulong handle, uint intervalMs, bool waveform, uint rate, uint capacity)
    {
        if (intervalMs is < 20 or > 300000 || rate is < 1 or > 1000 || capacity is < 1 or > 100000)
            throw new ArgumentOutOfRangeException(nameof(intervalMs));
        var status = atk_dp_monitor_start(handle, intervalMs, waveform ? 1u : 0u, rate, capacity);
        if (status != 0) Throw(status, "启动后台监控");
    }

    public static (AtkDpMonitorSample[] Samples, uint Dropped) MonitorRead(ulong handle, AtkDpSampleBuffer buffer)
    {
        var status = atk_dp_monitor_read(handle, buffer.Raw, (uint)buffer.Raw.Length, out uint count, out uint dropped);
        if (status != 0) Throw(status, "读取后台监控");
        var result = new AtkDpMonitorSample[count];
        for (int i = 0; i < count; i++)
        {
            var sample = buffer.Raw[i];
            result[i] = new AtkDpMonitorSample(sample.Kind, ToManaged(sample.Realtime), sample.VoltageMv,
                sample.CurrentMa, sample.IntervalMs);
        }
        return (result, dropped);
    }

    public static void MonitorStop(ulong handle)
    {
        var status = atk_dp_monitor_stop(handle);
        if (status != 0) Throw(status, "停止后台监控");
    }

    internal sealed class AtkDpSampleBuffer
    {
        internal AtkDpSample[] Raw { get; }

        public AtkDpSampleBuffer(int capacity)
        {
            if (capacity is < 1 or > 100000) throw new ArgumentOutOfRangeException(nameof(capacity));
            Raw = new AtkDpSample[capacity];
            var size = (uint)Marshal.SizeOf<AtkDpSample>();
            for (int i = 0; i < Raw.Length; i++) Raw[i].Size = size;
        }
    }

    private static AtkDpRealtimeData ToManaged(AtkDpRealtime data) => new(data.MaxVoltageMv, data.SetVoltageMv,
        data.SetCurrentMa, data.VoltageMv, data.CurrentMa, data.WorkSeconds, data.CapacityMah, data.EnergyMwh,
        data.TemperatureDecicelsius, data.Group, data.OutputMode, data.ProtectionState, data.ChannelState,
        data.TimestampUnixMs);

    private static IntPtr AllocUtf8(string value)
    {
        var bytes = Encoding.UTF8.GetBytes(value + "\0");
        var pointer = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, pointer, bytes.Length);
        return pointer;
    }

    private static string DecodeCString(byte[] bytes)
    {
        int end = Array.IndexOf(bytes, (byte)0);
        return Encoding.UTF8.GetString(bytes, 0, end < 0 ? bytes.Length : end);
    }

    private static uint ClampTimeout(uint value)
    {
        if (value == 0) throw new ArgumentOutOfRangeException(nameof(value));
        return Math.Clamp(value, 1u, (uint)MaxTimeoutMs);
    }

    private static void ValidateTimeout(uint value)
    {
        if (value is < 1 or > MaxTimeoutMs) throw new ArgumentOutOfRangeException(nameof(value));
    }

    private static void Throw(int status, string operation)
    {
        var message = string.Empty;
        try
        {
            var statusVersion = atk_dp_last_error(IntPtr.Zero, 0, out uint required);
            if (statusVersion == -6 || statusVersion == 0)
            {
                var size = Math.Max(required, 64u);
                var buffer = Marshal.AllocHGlobal((int)size);
                try
                {
                    if (atk_dp_last_error(buffer, size, out _) == 0)
                        message = Marshal.PtrToStringUTF8(buffer) ?? string.Empty;
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
        }
        catch { /* Preserve the original native status if diagnostics fail. */ }
        throw new AtkDpNativeException(status, operation, message.Trim());
    }
}
