using System.IO;
using System.Windows.Threading;
using PowerSupplyStudio.Api;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    private static async Task DispatcherChecks(string root, MainViewModel vm)
    {
        var owner = Environment.CurrentManagedThreadId;
        var dispatched = await Task.Run(() => vm.Dispatcher.InvokeRequiredAsync(async () =>
        {
            Check(Environment.CurrentManagedThreadId == owner, "dispatch from worker reaches the VM owner");
            await Task.Yield();
            return Environment.CurrentManagedThreadId;
        }, CancellationToken.None));
        Check(dispatched == owner, "dispatch waits for the inner task on the VM owner");

        var executed = false;
        Task<bool> MarkExecuted()
        {
            executed = true;
            return Task.FromResult(true);
        }
        async Task MustCancel(IUiDispatcherAdapter dispatcher, CancellationToken token)
        {
            try { await dispatcher.InvokeRequiredAsync(MarkExecuted, token); }
            catch (OperationCanceledException) when (!executed) { return; }
            throw new InvalidDataException("cancelled request ran or returned a result");
        }
        await MustCancel(vm.Dispatcher, new CancellationToken(canceled: true));
        var stopped = await Task.Factory.StartNew(() =>
        {
            var worker = Dispatcher.CurrentDispatcher;
            worker.InvokeShutdown();
            return new WpfUiDispatcherAdapter(() => worker);
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        Check(!stopped.IsAvailable, "stopped dispatcher cannot accept API operations");
        await MustCancel(stopped, CancellationToken.None);

        var absent = new WpfUiDispatcherAdapter(static () => null);
        await MustCancel(absent, CancellationToken.None);
        await using var fixture = new MainViewModel(new SettingsStore(Path.Combine(root, "dispatcher")),
            static () => new FakeDiscovery(), dispatcher: absent);
        await fixture.InitializeAsync();
        fixture.ApiMarkInitialized(true);
        var backend = new MainViewModelApiBackend(fixture, hardwareEnabled: false);
        var refused = false;
        try { await backend.GetStateAsync(CancellationToken.None); }
        catch (ApiRequestException error) when (error.StatusCode == 503 && error.Code == "unavailable") { refused = true; }
        Check(refused && Field(fixture, "_uiTimer").GetValue(fixture) is null && vm.Dispatcher.IsAvailable,
            "an injected offline VM has no timer and cannot use the other VM's dispatcher");
        Pass("VM owner affinity, asynchronous completion, cancellation, shutdown and unavailable-dispatcher isolation");
    }
}
