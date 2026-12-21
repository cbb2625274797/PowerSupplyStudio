using System.ComponentModel;
using System.Diagnostics;
using System.Windows;
using System.Windows.Media;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio;

public partial class MainWindow : Window
{
    private readonly MainViewModel _viewModel = new();
    private readonly Api.ApiHost _apiHost;
    private readonly bool _electronHost;
    private bool _closing;

    public MainWindow(bool electronHost = false)
    {
        _electronHost = electronHost;
        InitializeComponent();
        var hardwareEnabled = Application.Current is not App { SkipHardwareStartup: true };
        _apiHost = new Api.ApiHost(new Api.MainViewModelApiBackend(_viewModel, hardwareEnabled));
        DataContext = _viewModel;
        ScopeChannels = BuildChannels();
        Loaded += OnLoaded;
        Closing += OnClosing;
        SourceInitialized += (_, _) =>
        {
            if (!_electronHost) ApplyWorkAreaSize();
        };
    }

    /// <summary>
    /// The scope channel list lives on the window rather than the view model:
    /// it is presentation state (which traces are shown, their colours), and the
    /// scope controls bind to it directly.
    /// </summary>
    public IReadOnlyList<ScopeChannel> ScopeChannels { get; }

    private static SolidColorBrush TraceBrush(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
    }

    private static IReadOnlyList<ScopeChannel> BuildChannels() =>
    [
        new ScopeChannel
        {
            Key = "V", Label = "电压", Unit = "V",
            Stroke = TraceBrush(Color.FromRgb(0x8B, 0x7C, 0xFF)),
            Selector = s => s.Voltage
        },
        new ScopeChannel
        {
            Key = "I", Label = "电流", Unit = "A",
            Stroke = TraceBrush(Color.FromRgb(0x3D, 0xDC, 0x97)),
            Selector = s => s.Current
        },
        new ScopeChannel
        {
            Key = "P", Label = "功率", Unit = "W",
            Stroke = TraceBrush(Color.FromRgb(0xFF, 0xC8, 0x57)),
            Selector = s => s.Power
        },
        new ScopeChannel
        {
            Key = "T", Label = "温度", Unit = "°C",
            Stroke = TraceBrush(Color.FromRgb(0xFF, 0x6F, 0xAE)),
            Selector = s => s.Temperature
        },
        new ScopeChannel
        {
            Key = "E", Label = "能量", Unit = "Wh",
            Stroke = TraceBrush(Color.FromRgb(0x5A, 0xC8, 0xFA)),
            Selector = s => s.EnergyWh,
            Visible = false
        },
        new ScopeChannel
        {
            Key = "Q", Label = "容量", Unit = "Ah",
            Stroke = TraceBrush(Color.FromRgb(0xA3, 0xA3, 0xB2)),
            Selector = s => s.CapacityAh,
            Visible = false
        }
    ];

    /// <summary>
    /// The window carries no fixed size: fill the work area minus a small margin so
    /// the layout never runs off the right edge at 125-150% DPI scaling.
    /// </summary>
    private void ApplyWorkAreaSize()
    {
        var work = SystemParameters.WorkArea;
        if (work.Width <= 0 || work.Height <= 0)
        {
            return;
        }

        Left = work.Left + 24;
        Top = work.Top + 24;
        Width = Math.Max(MinWidth, work.Width - 48);
        Height = Math.Max(MinHeight, work.Height - 48);
    }

    private async void OnLoaded(object sender, RoutedEventArgs e)
    {
        try
        {
            await _viewModel.InitializeAsync();
            if (_closing) return;
            if (Application.Current is not App { SkipHardwareStartup: true })
                await _viewModel.StartStartupScanAsync();
            if (_closing) return;
            _viewModel.ApiMarkInitialized(true);
            await _apiHost.StartAsync();
            if (_closing || _apiHost.Endpoint is not { } endpoint) return;

            if (_electronHost)
            {
                ElectronHostBootstrap.PublishReady(endpoint, _apiHost.Token);
                _ = Task.Run(() => ElectronHostBootstrap.WaitForParentShutdownAsync(this));
            }
            else
            {
                _viewModel.ApiControl.SetStarted(endpoint, _apiHost.Token);
            }
        }
        catch (Exception ex)
        {
            if (_electronHost)
            {
                ElectronHostBootstrap.PublishFailure(ex.GetType().Name);
                try { await _apiHost.StopAsync(); } catch { }
                try { await _viewModel.DisposeAsync(); } catch { }
                Application.Current?.Shutdown(2);
                return;
            }

            // never let start-up state loading take the window down
            MessageBox.Show(this, $"初始化失败：{ex.Message}", "Power Supply Studio",
                MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    /// <summary>
    /// Closing the window must let the view model finish tearing down: stop the
    /// scan, cancel automation, flush a recording in progress and release the device
    /// session. A synchronous Dispose() only starts that work and returns, so the
    /// window is closed once the asynchronous cleanup has actually completed.
    /// </summary>
    private async void OnClosing(object? sender, CancelEventArgs e)
    {
        if (_closing)
        {
            return;
        }

        e.Cancel = true;
        _closing = true;

        try
        {
            _viewModel.ApiMarkStopping();
            _viewModel.ApiControl.SetStopping();
            try
            {
                await _apiHost.StopAsync();
                _viewModel.ApiControl.SetStopped();
            }
            catch (Exception apiException)
            {
                _viewModel.ApiControl.SetStopped(apiException.GetType().Name);
                Debug.WriteLine($"关闭本机 API 时清理失败：{apiException.GetType().Name}");
            }

            await _viewModel.DisposeAsync().ConfigureAwait(true);
        }
        catch (Exception ex)
        {
            // a failed teardown must not keep the window open
            Debug.WriteLine($"关闭时清理失败：{ex.Message}");
        }

        Application.Current?.Shutdown();
    }

    private void OnMinimizeClick(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;

    private void OnMaximizeClick(object sender, RoutedEventArgs e) =>
        WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;

    private void OnCloseClick(object sender, RoutedEventArgs e) => Close();
}
