namespace PowerSupplyStudio.Core;

/// <summary>
/// A device session. Implementations either drive real hardware or an explicit
/// simulation; <see cref="CanControl"/> and <see cref="HasTelemetry"/> tell the
/// UI what it is allowed to show and send, so a session that cannot decode a
/// protocol never produces fake readings and never sends guessed commands.
/// </summary>
public interface IDeviceSession : IAsyncDisposable, ITelemetrySource
{
    string DisplayName { get; }

    DeviceInfo Info { get; }

    bool IsSimulated { get; }

    bool IsConnected { get; }

    /// <summary>True only when the command set of the device is known and safe to send.</summary>
    bool CanControl { get; }

    /// <summary>True when the session produces decoded telemetry.</summary>
    bool HasTelemetry { get; }

    bool OutputEnabled { get; }

    double VoltageSetpoint { get; }

    double CurrentSetpoint { get; }

    ProtectionLimits Limits { get; }

    OperatingMode Mode { get; }

    string? FaultText { get; }

    string StatusText { get; }

    event Action<string, string>? LogMessage;

    event Action? StateChanged;

    event Action<RawFrameRecord>? RawFrame;

    Task ConnectAsync(CancellationToken cancellationToken = default);

    Task DisconnectAsync();

    Task SetOutputAsync(bool enabled, CancellationToken cancellationToken = default);

    Task SetVoltageAsync(double volts, CancellationToken cancellationToken = default);

    Task SetCurrentAsync(double amps, CancellationToken cancellationToken = default);

    Task SetLimitsAsync(ProtectionLimits limits, CancellationToken cancellationToken = default);

    Task SendRawAsync(ReadOnlyMemory<byte> frame, CancellationToken cancellationToken = default);
}
