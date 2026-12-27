using System.Windows;
using System.Windows.Threading;

namespace PowerSupplyStudio.Core;

internal interface IUiDispatcherAdapter
{
    bool IsAvailable { get; }
    bool CheckAccess();
    Task InvokeAsync(Action action, CancellationToken cancellationToken = default);
    Task InvokeAsync(Func<Task> action);
    Task<T> InvokeRequiredAsync<T>(Func<Task<T>> action, CancellationToken cancellationToken);
    void Post(Action action);
    IDisposable? StartPeriodicTimer(TimeSpan interval, EventHandler tick);
}

internal sealed class WpfUiDispatcherAdapter(Func<Dispatcher?> getDispatcher) : IUiDispatcherAdapter
{
    public bool IsAvailable => getDispatcher() is { HasShutdownStarted: false, HasShutdownFinished: false };

    // A non-UI fixture may run ordinary notifications inline. Device/API operations
    // also require IsAvailable: absence of an owner does not grant exclusive access.
    public bool CheckAccess() => getDispatcher()?.CheckAccess() ?? true;

    public Task InvokeAsync(Action action, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(action);
        cancellationToken.ThrowIfCancellationRequested();
        var dispatcher = getDispatcher();
        if (dispatcher is null || dispatcher.CheckAccess())
        {
            action();
            return Task.CompletedTask;
        }
        if (dispatcher.HasShutdownStarted || dispatcher.HasShutdownFinished) return Task.CompletedTask;
        return dispatcher.InvokeAsync(action, DispatcherPriority.DataBind, cancellationToken).Task;
    }

    public async Task InvokeAsync(Func<Task> action)
    {
        ArgumentNullException.ThrowIfNull(action);
        var dispatcher = getDispatcher();
        if (dispatcher is null || dispatcher.CheckAccess())
        {
            await action();
            return;
        }
        if (dispatcher.HasShutdownStarted || dispatcher.HasShutdownFinished) return;
        await dispatcher.InvokeAsync(action, DispatcherPriority.DataBind).Task.Unwrap();
    }

    // Unlike a notification, a request must never appear to succeed if shutdown
    // starts between the caller's availability check and enqueueing the operation.
    public Task<T> InvokeRequiredAsync<T>(Func<Task<T>> action, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(action);
        cancellationToken.ThrowIfCancellationRequested();
        var dispatcher = getDispatcher();
        if (dispatcher is null || dispatcher.HasShutdownStarted || dispatcher.HasShutdownFinished)
            return Task.FromCanceled<T>(new CancellationToken(canceled: true));
        if (dispatcher.CheckAccess()) return action();
        return dispatcher.InvokeAsync(action, DispatcherPriority.DataBind, cancellationToken).Task.Unwrap();
    }

    public void Post(Action action)
    {
        ArgumentNullException.ThrowIfNull(action);
        var dispatcher = getDispatcher();
        if (dispatcher is null || dispatcher.CheckAccess()) action();
        else if (!dispatcher.HasShutdownStarted && !dispatcher.HasShutdownFinished)
            _ = dispatcher.BeginInvoke(action, DispatcherPriority.DataBind);
    }

    public IDisposable? StartPeriodicTimer(TimeSpan interval, EventHandler tick)
    {
        ArgumentNullException.ThrowIfNull(tick);
        var dispatcher = getDispatcher();
        if (dispatcher is null || dispatcher.HasShutdownStarted || dispatcher.HasShutdownFinished || !dispatcher.CheckAccess())
            return null;
        var timer = new DispatcherTimer(DispatcherPriority.Background, dispatcher) { Interval = interval };
        timer.Tick += tick;
        timer.Start();
        return new TimerLease(timer, tick);
    }

    private sealed class TimerLease(DispatcherTimer timer, EventHandler tick) : IDisposable
    {
        public void Dispose()
        {
            timer.Stop();
            timer.Tick -= tick;
        }
    }
}

// Standalone session notifications use the application owner without creating a
// dispatcher on a worker thread. A test VM can inject its own owner independently.
internal static class UiDispatcher
{
    internal static IUiDispatcherAdapter Current { get; } = new WpfUiDispatcherAdapter(static () => Application.Current?.Dispatcher);
    internal static Task InvokeAsync(Action action) => Current.InvokeAsync(action);
    internal static void Post(Action action) => Current.Post(action);
}
