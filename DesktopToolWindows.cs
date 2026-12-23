using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Data;
using System.Windows.Media;
using System.Windows.Threading;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio;

// Owned by the existing host; constructing this object creates no WPF windows.
internal sealed class DesktopToolWindows : IDisposable
{
    private readonly MainViewModel viewModel;

    internal DesktopToolWindows(MainViewModel viewModel, bool hardwareEnabled)
    {
        this.viewModel = viewModel;
        _ = hardwareEnabled; // Kept for existing call sites; diagnostics moved to Electron.
    }

    private readonly Dispatcher _dispatcher = Application.Current.Dispatcher;
    private readonly Dictionary<DesktopTool, Window> _windows = [];

    internal void Open(DesktopTool tool)
    {
        try
        {
            _dispatcher.Invoke(() =>
            {
                if (viewModel.ApiIsStopping) return;
                var window = GetOrCreate(tool);
                if (!window.IsVisible) window.Show();
                if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
                window.Activate();
            }, DispatcherPriority.Normal);
        }
        catch (Exception exception)
        {
            // A tool failure must not end the parent lifetime or write to the bootstrap channel.
            Debug.WriteLine($"无法打开原生工具：{exception.GetType().Name}");
        }
    }

    internal Window GetOrCreate(DesktopTool tool)
    {
        _dispatcher.VerifyAccess();
        if (_windows.TryGetValue(tool, out var existing)) return existing;

        var window = tool switch
        {
            DesktopTool.Simulation => new SimulationToolWindow(viewModel),
            DesktopTool.Log => LogWindow(),
            _ => throw new ArgumentOutOfRangeException(nameof(tool))
        };
        window.WindowStartupLocation = WindowStartupLocation.CenterScreen;
        window.Closed += (_, _) => _windows.Remove(tool);
        _windows.Add(tool, window);
        return window;
    }

    private Window LogWindow()
    {
        // Bind only the bounded native collection and its existing clear command.
        var panel = new DockPanel { Margin = new Thickness(14) };
        var clear = new Button
        {
            Content = "清空日志", Command = viewModel.ClearLogsCommand,
            HorizontalAlignment = HorizontalAlignment.Right,
            Padding = new Thickness(14, 5, 14, 5), Margin = new Thickness(0, 0, 0, 10)
        };
        DockPanel.SetDock(clear, Dock.Top);
        panel.Children.Add(clear);
        var grid = new DataGrid
        {
            ItemsSource = viewModel.Logs, IsReadOnly = true, AutoGenerateColumns = false,
            HeadersVisibility = DataGridHeadersVisibility.Column, CanUserSortColumns = false,
            ClipboardCopyMode = DataGridClipboardCopyMode.None, EnableRowVirtualization = true
        };
        grid.Columns.Add(new DataGridTextColumn { Header = "时间", Binding = new Binding(nameof(LogEntry.TimeText)), Width = 110 });
        grid.Columns.Add(new DataGridTextColumn { Header = "级别", Binding = new Binding(nameof(LogEntry.Level)), Width = 80 });
        grid.Columns.Add(new DataGridTextColumn
        {
            Header = "消息", Binding = new Binding(nameof(LogEntry.Message)), Width = new DataGridLength(1, DataGridLengthUnitType.Star),
            ElementStyle = new Style(typeof(TextBlock)) { Setters = { new Setter(TextBlock.TextWrappingProperty, TextWrapping.Wrap) } }
        });
        panel.Children.Add(grid);
        return new Window
        {
            Title = "运行日志 · 最近 1000 条（最新在末尾）", Width = 940, Height = 600,
            MinWidth = 480, MinHeight = 300, Content = panel
        };
    }

    public void Dispose()
    {
        _dispatcher.VerifyAccess();
        foreach (var window in _windows.Values.ToArray()) window.Close();
    }
}
