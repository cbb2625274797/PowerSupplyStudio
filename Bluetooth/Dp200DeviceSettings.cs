using System.Buffers.Binary;

namespace PowerSupplyStudio.Bluetooth;

// DP200, not DP300. atk_dp200 1.0.6: ParseSystemParameters RVA 757430,
// BuildSystemParametersPayload 757030, BuildMiscParameters 757950.
public sealed record Dp200DeviceSettings
{
    public int OverpowerDeciwatts { get; }
    public int OverheatCelsius { get; }
    public bool ReverseProtectionEnabled { get; }
    public int BacklightLevel { get; } // 2..20, 5% per level (89B83C)
    public int ScreenOffLevel { get; } // 89BDD0 / 89BE50
    public int VolumeLevel { get; } // buzzer: off, low, medium, high
    public int ScreenOffSeconds => ScreenOffLevel switch
    {
        0 => 0, 1 => 30, 2 => 60, 3 => 300, 4 => 600, 5 => 1800, 6 => 3600,
        _ => throw new InvalidOperationException("未知暗屏档位。")
    };

    // 755610 (PrintMembers) identifies bit 6 as PanelLocked, not an OVP/OCP
    // enable. Signal strength is telemetry, not a writable preference.
    public bool PanelLocked { get; }
    public bool AutoOutputEnabled { get; }
    public int WirelessSignalStrength { get; }

    internal Dp200DeviceSettings(ReadOnlySpan<byte> payload)
    {
        OverpowerDeciwatts = BinaryPrimitives.ReadUInt16LittleEndian(payload);
        OverheatCelsius = payload[2];
        BacklightLevel = payload[3] & 31;
        ScreenOffLevel = payload[3] >> 5;
        ReverseProtectionEnabled = (payload[4] & 0x80) != 0;
        VolumeLevel = (payload[4] >> 3) & 3;
        PanelLocked = (payload[4] & 0x40) != 0;
        AutoOutputEnabled = (payload[4] & 0x20) != 0;
        WirelessSignalStrength = payload[4] & 7;
    }

    internal static Dp200DeviceSettings FromSdkValues(int overpowerDeciwatts, int overheatCelsius,
        bool reverseProtectionEnabled, int backlightLevel, int screenOffLevel, int volumeLevel,
        bool panelLocked, bool autoOutputEnabled, int wirelessSignalStrength)
    {
        var value = new Dp200DeviceSettings([
            (byte)(overpowerDeciwatts & 255), (byte)(overpowerDeciwatts >> 8), (byte)overheatCelsius,
            (byte)((screenOffLevel << 5) | backlightLevel),
            (byte)((wirelessSignalStrength & 7) | (autoOutputEnabled ? 0x20 : 0) | (panelLocked ? 0x40 : 0) |
                (reverseProtectionEnabled ? 0x80 : 0) | (volumeLevel << 3))
        ]);
        if (!value.Valid) throw new InvalidOperationException("设备返回的系统参数超出已知范围。");
        return value;
    }

    internal bool Matches(Dp200DeviceSettings other) => OverpowerDeciwatts == other.OverpowerDeciwatts &&
        OverheatCelsius == other.OverheatCelsius && BacklightLevel == other.BacklightLevel && ScreenOffLevel == other.ScreenOffLevel &&
        VolumeLevel == other.VolumeLevel && ReverseProtectionEnabled == other.ReverseProtectionEnabled &&
        PanelLocked == other.PanelLocked && AutoOutputEnabled == other.AutoOutputEnabled;

    internal bool Valid => OverpowerDeciwatts is >= 100 and <= 2150 && OverheatCelsius is >= 50 and <= 80
        && BacklightLevel is >= 2 and <= 20 && ScreenOffLevel <= 6;

    internal Dp200DeviceSettings Apply(Dp200SettingsPatch patch)
    {
        if (patch == new Dp200SettingsPatch()) throw new ArgumentException("必须明确指定至少一项设备设置。", nameof(patch));
        if (patch.OverpowerDeciwatts is < 100 or > 2150 || patch.OverheatCelsius is < 50 or > 80 ||
            patch.BacklightLevel is < 2 or > 20 || patch.ScreenOffLevel is < 0 or > 6 || patch.VolumeLevel is < 0 or > 3)
            throw new ArgumentOutOfRangeException(nameof(patch), "DP200 设置超出允许范围。");
        var payload = Encode();
        if (patch.OverpowerDeciwatts is int power) BinaryPrimitives.WriteUInt16LittleEndian(payload, (ushort)power);
        if (patch.OverheatCelsius is int heat) payload[2] = (byte)heat;
        if (patch.BacklightLevel is int light) payload[3] = (byte)((payload[3] & 0xE0) | light);
        if (patch.ScreenOffLevel is int screen) payload[3] = (byte)((payload[3] & 31) | (screen << 5));
        if (patch.VolumeLevel is int volume) payload[4] = (byte)((payload[4] & 0xE7) | (volume << 3));
        if (patch.ReverseProtectionEnabled is bool reverse) payload[4] = (byte)((payload[4] & 0x7F) | (reverse ? 0x80 : 0));
        if (patch.AutoOutputEnabled is bool auto) payload[4] = (byte)((payload[4] & 0xDF) | (auto ? 0x20 : 0));
        if (patch.PanelLocked is bool locked) payload[4] = (byte)((payload[4] & 0xBF) | (locked ? 0x40 : 0));
        return new(payload);
    }

    internal byte[] Encode() =>
    [
        (byte)(OverpowerDeciwatts & 255), (byte)(OverpowerDeciwatts >> 8), (byte)OverheatCelsius,
        (byte)((ScreenOffLevel << 5) | BacklightLevel),
        (byte)(WirelessSignalStrength | (AutoOutputEnabled ? 0x20 : 0) | (PanelLocked ? 0x40 : 0) |
            (ReverseProtectionEnabled ? 0x80 : 0) | (VolumeLevel << 3))
    ];
}

public sealed record Dp200SettingsPatch(int? OverpowerDeciwatts = null, int? OverheatCelsius = null,
    bool? ReverseProtectionEnabled = null, int? BacklightLevel = null, int? ScreenOffLevel = null, int? VolumeLevel = null,
    bool? AutoOutputEnabled = null, bool? PanelLocked = null)
{
    internal bool RequiresOff => OverpowerDeciwatts.HasValue || OverheatCelsius.HasValue || ReverseProtectionEnabled.HasValue
        || AutoOutputEnabled.HasValue || PanelLocked.HasValue;
}

public sealed record Dp200DevicePreset(int Index, int SetMillivolts, int SetMilliamps, int OvpMillivolts, int OcpMilliamps);

public sealed class Dp200DevicePresets
{
    public int? ActiveIndex { get; }
    public IReadOnlyList<Dp200DevicePreset> Groups { get; }

    private Dp200DevicePresets(int? activeIndex, Dp200DevicePreset[] groups)
    {
        ActiveIndex = activeIndex;
        Groups = Array.AsReadOnly(groups);
    }

    internal static Dp200DevicePresets FromGroups(int? activeIndex, Dp200DevicePreset[] groups)
    {
        if (groups.Length != 10 || groups.Select((group, index) => group.Index == index).Any(valid => !valid))
            throw new InvalidOperationException("设备预设组数量或索引无效。");
        foreach (var group in groups)
        {
            if (group.SetMillivolts is < 0 or > 30000 || group.SetMilliamps is < 0 or > 10000
                || group.OvpMillivolts is < 0 or > 30500 || group.OcpMilliamps is < 0 or > 10000)
                throw new InvalidOperationException("设备返回的预设组数值超出已知范围。");
        }
        return new(activeIndex is >= 0 and <= 9 ? activeIndex : null, groups);
    }

    // 751C90 requests two masks; 757520 accepts an optional leading active index.
    // Never clamp an unrecognised response or fill missing groups with zeros.
    internal static Dp200DevicePresets Decode(ReadOnlySpan<byte> first, ReadOnlySpan<byte> second)
    {
        if (first.Length is not (40 or 41) || first.Length != second.Length ||
            (first.Length == 41 && (first[0] > 9 || first[0] != second[0])))
            throw new InvalidOperationException("预设组回读长度或活动组不一致。");
        var groups = new Dp200DevicePreset[10];
        for (int i = 0; i < groups.Length; i++)
        {
            var row = (i < 5 ? first : second)[^40..].Slice((i % 5) * 8, 8);
            var group = new Dp200DevicePreset(i, BinaryPrimitives.ReadUInt16LittleEndian(row),
                BinaryPrimitives.ReadUInt16LittleEndian(row[2..]), BinaryPrimitives.ReadUInt16LittleEndian(row[4..]),
                BinaryPrimitives.ReadUInt16LittleEndian(row[6..]));
            // DP200 can report 30.500 V OVP even though VSET stops at 30 V.
            // Apply() still limits newly requested thresholds to 30 V.
            if (group.SetMillivolts > 30000 || group.SetMilliamps > 10000 || group.OvpMillivolts > 30500 || group.OcpMilliamps > 10000)
                throw new InvalidOperationException("设备返回的预设组数值超出已知范围。");
            groups[i] = group;
        }
        return new(first.Length == 41 ? first[0] : null, groups);
    }

    internal bool Matches(Dp200DevicePresets other) => ActiveIndex == other.ActiveIndex && Groups.SequenceEqual(other.Groups);

    internal Dp200DevicePresets Apply(int index, int? setMillivolts, int? setMilliamps, int? ovpMillivolts, int? ocpMilliamps)
    {
        if (index is < 0 or > 9) throw new ArgumentOutOfRangeException(nameof(index));
        if (setMillivolts == null && setMilliamps == null && ovpMillivolts == null && ocpMilliamps == null)
            throw new ArgumentException("必须指定至少一项预设值。");
        if (setMillivolts is < 0 or > 30000) throw new ArgumentOutOfRangeException(nameof(setMillivolts));
        if (setMilliamps is < 0 or > 10000) throw new ArgumentOutOfRangeException(nameof(setMilliamps));
        if (ovpMillivolts is < 0 or > 30000) throw new ArgumentOutOfRangeException(nameof(ovpMillivolts));
        if (ocpMilliamps is < 0 or > 10000) throw new ArgumentOutOfRangeException(nameof(ocpMilliamps));
        if ((setMillivolts.HasValue || setMilliamps.HasValue) && (ActiveIndex == null || ActiveIndex == index))
            throw new InvalidOperationException("活动组或未识别活动组时，禁止修改预设电压电流。");
        var groups = Groups.ToArray();
        var row = groups[index];
        groups[index] = row with
        {
            SetMillivolts = setMillivolts ?? row.SetMillivolts, SetMilliamps = setMilliamps ?? row.SetMilliamps,
            OvpMillivolts = ovpMillivolts ?? row.OvpMillivolts, OcpMilliamps = ocpMilliamps ?? row.OcpMilliamps
        };
        return new(ActiveIndex, groups);
    }
}

public sealed partial class Dp200Protocol
{
    // 75247F/7533D5 and 751E24/751ED1/75309E. No BasicOutput (0x03).
    internal static byte[] SettingsQuery() => Query(0x20, []);
    internal static byte[] SettingsWrite(Dp200DeviceSettings target) => Query(0x21, target.Encode());
    internal static byte[] PresetsQuery(bool second) => Query(0x06, second ? [0xE0, 0x03] : [0x1F, 0]);

    internal static byte[] PresetWrite(Dp200DevicePresets target, int index)
    {
        // 756C30 / 756CC0 / 757A40: exactly one group bit. No 0x0400 or
        // high-nibble group selection. VSET/ISET edits require a known inactive group.
        var row = target.Groups[index];
        Span<byte> payload = stackalloc byte[10];
        BinaryPrimitives.WriteUInt16LittleEndian(payload, (ushort)(1 << index));
        BinaryPrimitives.WriteUInt16LittleEndian(payload[2..], (ushort)row.SetMillivolts);
        BinaryPrimitives.WriteUInt16LittleEndian(payload[4..], (ushort)row.SetMilliamps);
        BinaryPrimitives.WriteUInt16LittleEndian(payload[6..], (ushort)row.OvpMillivolts);
        BinaryPrimitives.WriteUInt16LittleEndian(payload[8..], (ushort)row.OcpMilliamps);
        return Query(0x07, payload);
    }
}
