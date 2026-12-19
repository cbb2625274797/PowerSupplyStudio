namespace PowerSupplyStudio.Core;

/// <summary>Optional PublishMeasurementAsync duration split by edit-read phase.</summary>
public sealed class Dp200PublishMeasurementTiming
{
    internal Dp200PublishMeasurementTiming(TimeSpan? preRead, TimeSpan? postWrite)
    {
        PreRead = preRead;
        PostWrite = postWrite;
    }

    public TimeSpan? PreRead { get; }
    public TimeSpan? PostWrite { get; }
}

/// <summary>
/// Optional timing evidence for one DP200 automation edit. All durations are derived
/// from monotonic Stopwatch timestamps; unavailable stages remain null.
/// </summary>
public sealed class Dp200AutomationTiming
{
    internal Dp200AutomationTiming(
        TimeSpan? queueDelay,
        string? queueStage,
        bool? cachedStatusHit,
        TimeSpan? cachedStatusAge,
        bool? cachedStatusExpiredDuringValidation,
        TimeSpan? freshPreRead,
        TimeSpan? gattWriteValueAsync,
        TimeSpan? notificationAckWait,
        bool? notificationAckArrivedDuringWrite,
        TimeSpan? postWriteMeterRead,
        Dp200PublishMeasurementTiming? publishMeasurement,
        TimeSpan? totalTransaction)
    {
        QueueDelay = queueDelay;
        QueueStage = queueStage;
        CachedStatusHit = cachedStatusHit;
        CachedStatusAge = cachedStatusAge;
        CachedStatusExpiredDuringValidation = cachedStatusExpiredDuringValidation;
        FreshPreRead = freshPreRead;
        GattWriteValueAsync = gattWriteValueAsync;
        NotificationAckWait = notificationAckWait;
        NotificationAckArrivedDuringWrite = notificationAckArrivedDuringWrite;
        PostWriteMeterRead = postWriteMeterRead;
        PublishMeasurement = publishMeasurement;
        TotalTransaction = totalTransaction;
    }

    public TimeSpan? QueueDelay { get; }
    public string? QueueStage { get; }
    public bool? CachedStatusHit { get; }
    public TimeSpan? CachedStatusAge { get; }
    public bool? CachedStatusExpiredDuringValidation { get; }
    public TimeSpan? FreshPreRead { get; }
    public TimeSpan? GattWriteValueAsync { get; }
    public TimeSpan? NotificationAckWait { get; }
    public bool? NotificationAckArrivedDuringWrite { get; }
    public TimeSpan? PostWriteMeterRead { get; }
    public Dp200PublishMeasurementTiming? PublishMeasurement { get; }
    public TimeSpan? TotalTransaction { get; }
}

/// <summary>
/// Optional verified control surface for hardware with a dedicated edit protocol.
/// This capability is intentionally separate from <see cref="IDeviceSession.CanControl"/>:
/// generic commands remain unavailable when only the dedicated channel is safe.
/// </summary>
public interface IDp200AutomationChannel
{
    bool CanEditOutput { get; }

    /// <summary>
    /// Applies one atomic output edit. Null values preserve the device value.
    /// Completion means the device ACK and readback have both been confirmed.
    /// </summary>
    Task ApplyAutomationEditAsync(
        double? voltageVolts,
        double? currentAmps,
        bool? outputEnabled,
        CancellationToken cancellationToken = default,
        Action<long>? commandStarted = null,
        Action<Dp200AutomationTiming>? timing = null);
}
