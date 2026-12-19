namespace PowerSupplyStudio.Automation;

internal static class AutomationDwell
{
    internal static long GetDeadline(long startedAt, TimeSpan duration, long frequency) =>
        checked(startedAt + (long)(duration.TotalSeconds * frequency));

    internal static Task WaitFromNowAsync(
        TimeSpan duration,
        long frequency,
        Func<long> getTimestamp,
        Func<TimeSpan, CancellationToken, Task> delayAsync,
        Action checkHealth,
        Func<TimeSpan, CancellationToken, Task>? updateCountdown,
        CancellationToken cancellationToken) =>
        WaitUntilAsync(GetDeadline(getTimestamp(), duration, frequency), frequency, getTimestamp,
            delayAsync, checkHealth, updateCountdown, cancellationToken);

    internal static async Task WaitUntilAsync(
        long deadline,
        long frequency,
        Func<long> getTimestamp,
        Func<TimeSpan, CancellationToken, Task> delayAsync,
        Action checkHealth,
        Func<TimeSpan, CancellationToken, Task>? updateCountdown,
        CancellationToken cancellationToken)
    {
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            checkHealth();

            var remainingTicks = deadline - getTimestamp();
            if (remainingTicks <= 0)
            {
                return;
            }

            var remaining = TimeSpan.FromSeconds((double)remainingTicks / frequency);
            if (updateCountdown is not null)
            {
                await updateCountdown(remaining, cancellationToken).ConfigureAwait(false);
                cancellationToken.ThrowIfCancellationRequested();
                checkHealth();

                // UI dispatch can take time. Recheck the monotonic deadline before
                // sleeping so dispatcher latency is not followed by a stale delay.
                remainingTicks = deadline - getTimestamp();
                if (remainingTicks <= 0)
                {
                    return;
                }

                remaining = TimeSpan.FromSeconds((double)remainingTicks / frequency);
            }

            await delayAsync(remaining > TimeSpan.FromMilliseconds(100)
                ? TimeSpan.FromMilliseconds(100)
                : remaining, cancellationToken).ConfigureAwait(false);
        }
    }
}
