using System.Windows;

namespace PowerSupplyStudio;

public partial class App : Application
{
    public bool IsElectronHost { get; private set; }
    public bool SkipHardwareStartup { get; private set; }

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);

        IsElectronHost = e.Args.Contains("--electron-host", StringComparer.Ordinal);
        SkipHardwareStartup = e.Args.Contains("--no-hardware", StringComparer.Ordinal);

        ShutdownMode = ShutdownMode.OnExplicitShutdown;
        // The product UI is Electron. A direct launch must never open a second UI
        // or start hardware discovery without the parent process and its pipes.
        if (!IsElectronHost || !Console.IsInputRedirected || !Console.IsOutputRedirected)
        {
            Shutdown(2);
            return;
        }

        _ = RunElectronHostAsync();
    }

    private async Task RunElectronHostAsync()
    {
        var exitCode = 2;
        try
        {
            exitCode = await ElectronHostBootstrap.RunAsync(SkipHardwareStartup);
        }
        catch (Exception exception)
        {
            ElectronHostBootstrap.PublishFailure(exception.GetType().Name);
        }

        Shutdown(exitCode);
    }
}

