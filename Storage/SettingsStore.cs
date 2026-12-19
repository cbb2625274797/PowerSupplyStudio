using System.IO;
using System.Text.Json;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

namespace PowerSupplyStudio.Storage;

public sealed record PresetSettings(string Name, double Voltage, double Current, bool Enabled);

public sealed record AppSettings(double VoltageSetpoint, double CurrentSetpoint, List<PresetSettings> Presets)
{
    public int MeterIndex { get; init; } = 1;
    public int WaveIndex { get; init; } = 1;
    public CaptureRuleSet CaptureRules { get; init; } = CaptureRuleSet.CreateDefault();
    public static AppSettings CreateDefault() => new(
        5.0,
        1.0,
        Enumerable.Range(0, 10)
            .Select(index => new PresetSettings($"预设 {index + 1}", 5.0, 1.0, false))
            .ToList());
}

public sealed record SettingsLoadResult(AppSettings Settings, string? Warning);

/// <summary>JSON persistence for user settings and quick presets.</summary>
public sealed class SettingsStore
{
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };
    private readonly SemaphoreSlim _saveGate = new(1, 1);
    private readonly string _directory;
    private readonly string _settingsPath;

    public SettingsStore() : this(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PowerSupplyStudio")) { }

    internal SettingsStore(string directory)
    {
        _directory = Path.GetFullPath(directory);
        _settingsPath = Path.Combine(_directory, "settings.json");
    }

    public string DirectoryPath => _directory;

    public async Task<SettingsLoadResult> LoadAsync(CancellationToken cancellationToken = default)
    {
        if (!File.Exists(_settingsPath))
        {
            return new SettingsLoadResult(AppSettings.CreateDefault(), null);
        }

        try
        {
            var json = await File.ReadAllTextAsync(_settingsPath, cancellationToken);
            var loaded = JsonSerializer.Deserialize<AppSettings>(json);
            if (loaded is null)
            {
                return new SettingsLoadResult(AppSettings.CreateDefault(), "设置文件内容为空，已使用默认值。");
            }

            var defaults = AppSettings.CreateDefault();
            var voltage = double.IsFinite(loaded.VoltageSetpoint) && loaded.VoltageSetpoint is >= 0 and <= 30
                ? loaded.VoltageSetpoint : defaults.VoltageSetpoint;
            var current = double.IsFinite(loaded.CurrentSetpoint) && loaded.CurrentSetpoint is >= 0 and <= 10
                ? loaded.CurrentSetpoint : defaults.CurrentSetpoint;
            var presets = new List<PresetSettings>(10);
            for (var index = 0; index < 10; index++)
            {
                var fallback = defaults.Presets[index];
                var candidate = loaded.Presets is not null && index < loaded.Presets.Count ? loaded.Presets[index] : null;
                presets.Add(candidate is null
                    ? fallback
                    : new PresetSettings(
                        string.IsNullOrWhiteSpace(candidate.Name) ? fallback.Name : candidate.Name,
                        double.IsFinite(candidate.Voltage) && candidate.Voltage is >= 0 and <= 30 ? candidate.Voltage : fallback.Voltage,
                        double.IsFinite(candidate.Current) && candidate.Current is >= 0 and <= 10 ? candidate.Current : fallback.Current,
                        candidate.Enabled));
            }

            CaptureRuleSet captureRules;
            try
            {
                captureRules = loaded.CaptureRules ?? CaptureRuleSet.CreateDefault();
                captureRules.Validate();
                captureRules = captureRules with { Conditions = captureRules.Conditions.ToArray() };
            }
            catch (Exception exception) when (exception is ArgumentException or InvalidOperationException)
            {
                captureRules = CaptureRuleSet.CreateDefault();
            }
            return new SettingsLoadResult(loaded with { VoltageSetpoint = voltage, CurrentSetpoint = current, Presets = presets,
                CaptureRules = captureRules }, null);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception exception)
        {
            return new SettingsLoadResult(AppSettings.CreateDefault(), $"设置读取失败，已回落默认值：{exception.Message}");
        }
    }

    public async Task SaveAsync(AppSettings settings, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(settings);
        await _saveGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            Directory.CreateDirectory(_directory);
            var json = JsonSerializer.Serialize(settings, JsonOptions);
            var temporaryPath = _settingsPath + ".tmp";
            await File.WriteAllTextAsync(temporaryPath, json, cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            File.Move(temporaryPath, _settingsPath, true);
        }
        finally
        {
            _saveGate.Release();
        }
    }
}
