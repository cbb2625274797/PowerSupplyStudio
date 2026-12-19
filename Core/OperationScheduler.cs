namespace PowerSupplyStudio.Core;

/// <summary>
/// Shared by the UI command adapters and the local API. The lease spans awaits;
/// cancellation never releases it before the underlying operation actually exits.
/// Callers must not recursively acquire it. Emergency cancellation remains out of band.
/// </summary>
public sealed class OperationBusyException : InvalidOperationException
{
    public OperationBusyException() : base("Another UI/API operation is in progress.") { }
}

public sealed class OperationScheduler
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private int _busy;
    public bool IsBusy => Volatile.Read(ref _busy) != 0;

    public async Task<T> ExecuteAsync<T>(Func<Task<T>> operation, CancellationToken cancellationToken = default)
    {
        if (!await _gate.WaitAsync(0, cancellationToken))
            throw new OperationBusyException();
        Volatile.Write(ref _busy, 1);
        try { return await operation(); }
        finally { Volatile.Write(ref _busy, 0); _gate.Release(); }
    }

    public Task ExecuteAsync(Func<Task> operation, CancellationToken cancellationToken = default) =>
        ExecuteAsync(async () => { await operation(); return true; }, cancellationToken);

    public async Task DrainAsync()
    {
        await _gate.WaitAsync();
        _gate.Release();
    }
}
