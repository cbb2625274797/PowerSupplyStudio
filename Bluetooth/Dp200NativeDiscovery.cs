namespace PowerSupplyStudio.Bluetooth;

/// <summary>
/// Reserved 48-bit addresses let USB HID devices share the existing device-list
/// and connect API with BLE addresses without colliding with real BLE devices.
/// </summary>
public static class Dp200NativeDiscovery
{
    public const ulong HidAddressPrefix = 0x0F1D00000000UL;
    private const ulong HidAddressMask = 0xFFFF00000000UL;

    public static ulong HidAddress(int index)
    {
        if (index is < 0 or > ushort.MaxValue) throw new ArgumentOutOfRangeException(nameof(index));
        return HidAddressPrefix | (ulong)(uint)index;
    }

    public static bool IsHidAddress(ulong address) => (address & HidAddressMask) == HidAddressPrefix;

    public static string? ResolveHidPath(ulong address, IReadOnlyList<string> paths)
    {
        if (!IsHidAddress(address)) return null;
        var index = (int)(address & 0xFFFF);
        return index >= 0 && index < paths.Count ? paths[index] : null;
    }

    public static IReadOnlyList<string> DiscoverHid()
    {
        if (!AtkDpNativeSdk.IsSupportedPlatform) return Array.Empty<string>();
        try { return AtkDpNativeSdk.DiscoverHid(2000); }
        catch (DllNotFoundException) { return Array.Empty<string>(); }
        catch (BadImageFormatException) { return Array.Empty<string>(); }
    }
}
