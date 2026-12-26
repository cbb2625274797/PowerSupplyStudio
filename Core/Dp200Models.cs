namespace PowerSupplyStudio.Core;

/// <summary>
/// Shared DP200 protection code decoding. The codes are defined by the SDK:
/// 0 normal, 1 OVP, 2 OCP, 3 OPP, 4 OTP, 5 reverse polarity, 6 input under-voltage,
/// 7 reverse current protection. Unknown values must stay unknown, never be
/// folded into a different fault or treated as healthy.
/// </summary>
public static class Dp200Protection
{
    public const int MaximumKnownCode = 7;

    public static bool IsKnown(int code) => code is >= 0 and <= MaximumKnownCode;

    public static string? Describe(int code) => code switch
    {
        0 => null,
        1 => "OVP 过压",
        2 => "OCP 过流",
        3 => "OPP 过功率",
        4 => "OTP 过温",
        5 => "RPP 反接保护",
        6 => "UVP 欠压",
        7 => "RCP 反向电流保护",
        _ => $"未知保护码 {code}"
    };
}

/// <summary>
/// Device identity returned by the native SDK, or the subset available from the
/// BLE identity response. Raw numeric fields stay nullable when a transport does
/// not expose them; callers must not invent zeroes for missing versions.
/// </summary>
public sealed record Dp200DeviceDetails(
    string Model,
    int? DeviceType,
    int? HardwareVersionRaw,
    int? FirmwareVersionRaw,
    int? FirmwareCount,
    int? RunFlag,
    int? Year,
    int? Month,
    int? Day,
    int? BootVersion,
    int? AppVersion,
    string? SerialNumber,
    string Transport,
    string? SdkVersion = null,
    uint? ChannelState = null,
    int? DroppedSamples = null,
    bool FullMetadata = false);
