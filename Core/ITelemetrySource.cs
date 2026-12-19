namespace PowerSupplyStudio.Core;

/// <summary>
/// Anything that can push decoded telemetry: a real device session, the bench
/// simulator, or a replay of a recorded CSV. The scope subscribes to this and
/// nothing else, so it never needs to know where samples come from.
/// </summary>
public interface ITelemetrySource
{
    /// <summary>
    /// Raised on a background thread at the device's native rate. Subscribers on
    /// the UI thread must marshal themselves and must not block here.
    /// </summary>
    event Action<TelemetrySample>? TelemetryReceived;
}
