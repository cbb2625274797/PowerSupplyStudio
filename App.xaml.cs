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

        var window = new MainWindow(IsElectronHost)
        {
            ShowInTaskbar = !IsElectronHost,
            ShowActivated = !IsElectronHost
        };
        MainWindow = window;

        if (IsElectronHost)
        {
            ShutdownMode = ShutdownMode.OnExplicitShutdown;
            window.Opacity = 0;
            window.Left = -32000;
            window.Top = -32000;
            window.MinWidth = 0;
            window.MinHeight = 0;
            window.Width = 1;
            window.Height = 1;
            // Keep the WPF dispatcher alive for the Electron host without leaving any
            // visible, taskbar or Alt-Tab window behind.
            window.Loaded += (_, _) => window.Hide();
        }

        window.Show();
    }
}

