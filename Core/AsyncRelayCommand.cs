namespace PowerSupplyStudio.Core;

/// <summary>An ICommand adapter that observes and reports asynchronous failures.</summary>
public sealed class AsyncRelayCommand : System.Windows.Input.ICommand
{
    private readonly Func<object?, Task> _execute;
    private readonly Func<object?, bool>? _canExecute;
    private int _isExecuting;

    public AsyncRelayCommand(Func<Task> execute, Func<bool>? canExecute = null)
        : this(_ => execute(), canExecute is null ? null : _ => canExecute())
    {
    }

    public AsyncRelayCommand(Func<object?, Task> execute, Func<object?, bool>? canExecute = null)
    {
        _execute = execute ?? throw new ArgumentNullException(nameof(execute));
        _canExecute = canExecute;
    }

    public event EventHandler? CanExecuteChanged
    {
        add => System.Windows.Input.CommandManager.RequerySuggested += value;
        remove => System.Windows.Input.CommandManager.RequerySuggested -= value;
    }

    public event Action<Exception>? ExecutionFailed;

    public bool IsExecuting => Volatile.Read(ref _isExecuting) != 0;

    public bool CanExecute(object? parameter) =>
        !IsExecuting && (_canExecute?.Invoke(parameter) ?? true);

    public void Execute(object? parameter)
    {
        if (_canExecute?.Invoke(parameter) == false
            || Interlocked.CompareExchange(ref _isExecuting, 1, 0) != 0)
        {
            return;
        }

        _ = ExecuteSafelyAsync(parameter);
    }

    private async Task ExecuteSafelyAsync(object? parameter)
    {
        try
        {
            await _execute(parameter);
        }
        catch (Exception exception)
        {
            var handlers = ExecutionFailed;
            if (handlers is null)
            {
                return;
            }

            foreach (Action<Exception> handler in handlers.GetInvocationList())
            {
                try
                {
                    handler(exception);
                }
                catch
                {
                    // A command error observer must not create an unobserved task failure.
                }
            }
        }
        finally
        {
            Interlocked.Exchange(ref _isExecuting, 0);
            System.Windows.Input.CommandManager.InvalidateRequerySuggested();
        }
    }
}
