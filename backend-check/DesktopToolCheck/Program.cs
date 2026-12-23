using System.Globalization;
using System.IO;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

namespace PowerSupplyStudio;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        CheckPipe();
        CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        var vm = new MainViewModel();
        using (var tools = new DesktopToolWindows(vm, hardwareEnabled: true))
        {
            Check(app.Windows.Count == 0, "windowless startup");
            var device = tools.GetOrCreate(DesktopTool.Device);
            Check(device.Content is DeviceView && device.DataContext == vm, "compiled DeviceView with existing VM");
            Check(tools.GetOrCreate(DesktopTool.Device) == device, "single instance");
            device.Close();
            Check(tools.GetOrCreate(DesktopTool.Device) != device && !app.Dispatcher.HasShutdownStarted, "reopen after close");
            Check(app.Resources.MergedDictionaries.Count == 2, "no duplicate resources");
            var log = tools.GetOrCreate(DesktopTool.Log);
            var panel = (DockPanel)log.Content;
            var grid = (DataGrid)panel.Children[1];
            for (int i = 0; i < 1000; i++) vm.Logs.Add(new("00:00", "INFO", $"sample {i}"));
            Check(panel.Children.Count == 2 && grid.Items.Count == 1000 && grid.Columns.Count == 3 && grid.IsReadOnly, "logs only");
            ((Button)panel.Children[0]).Command.Execute(null);
            Check(vm.Logs.Count == 0, "clear native logs");
            CheckSimulation(tools, vm);
            Check(app.Windows.Cast<Window>().All(window => !window.IsVisible), "isolated checks never show a window");
        }
        Check(app.Windows.Count == 0, "cleanup");
        using (var disabled = new DesktopToolWindows(vm, hardwareEnabled: false))
            Check(disabled.GetOrCreate(DesktopTool.Device).Content is TextBlock, "no hardware command surface");
        Console.WriteLine("PASS: hidden test windows, compiled resources, single instance, VM isolation, logs and simulation guards.");
    }

    private static void CheckSimulation(DesktopToolWindows tools, MainViewModel vm)
    {
        vm.ApiSession = vm.TelemetrySource = new object();
        var inactive = tools.GetOrCreate(DesktopTool.Simulation);
        Check(!((StackPanel)inactive.Content).Children.OfType<ComboBox>().Single().IsEnabled, "non-simulation rejected");
        inactive.Close();
        var sim = new SimulatedSession();
        vm.ApiSession = vm.TelemetrySource = sim;
        var window = tools.GetOrCreate(DesktopTool.Simulation);
        var panel = (StackPanel)window.Content;
        var profile = panel.Children.OfType<ComboBox>().Single();
        var ohms = panel.Children.OfType<TextBox>().Single();
        var buttons = panel.Children.OfType<StackPanel>().Single().Children.OfType<Button>().ToArray();
        void Click(int index) => buttons[index].RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        foreach (var invalid in new[] { "NaN", "Infinity", "0.19", "100001", "" })
        {
            ohms.Text = invalid;
            Click(0);
        }
        Check(vm.Applies == 0 && vm.Stops == 0, "no implicit operation or invalid input");
        ohms.Text = "0.2";
        Click(0);
        Check(sim.LoadOhms == 0.2, "resistance");
        profile.SelectedIndex = 2;
        Check(sim.LoadProfile == 0, "selection is draft only");
        Click(0);
        Check(sim.LoadProfile == 2 && vm.Applies == 2, "explicit load change");
        vm.IsRunning = true;
        Click(1);
        vm.IsRunning = false;
        vm.IsRecording = true;
        Click(1);
        vm.IsRecording = false;
        vm.IsReplaying = true;
        Click(1);
        vm.IsReplaying = false;
        Click(1); // reload after replay without applying the pending action
        vm.ApiSession = vm.TelemetrySource = new SimulatedSession();
        Click(1);
        Check(vm.Stops == 0, "automation, recording, replay, session drift");
        Click(1);
        Check(vm.Stops == 1 && !vm.IsBusy && !vm.Exclusive, "explicit stop using existing guarded disconnect");
    }

    private static void CheckPipe()
    {
        static void Expect(string text, params DesktopTool[] expected)
        {
            foreach (var size in new[] { 1, 5, 256 })
            {
                using var stream = new ChunkedStream(Encoding.UTF8.GetBytes(text), size);
                var actual = new List<DesktopTool>();
                ElectronToolPipe.Listen(stream, actual.Add);
                Check(actual.SequenceEqual(expected), "strict LF protocol");
            }
        }
        Expect("");
        Expect("open-device-tools");
        Expect("open-device-tools\nopen-simulation-tools\nopen-log-tools\nopen-log-tools\n", DesktopTool.Device, DesktopTool.Simulation, DesktopTool.Log, DesktopTool.Log);
        Expect("open-log-tools\n\nopen-device-tools\n", DesktopTool.Log);
        Expect("\uFEFFopen-device-tools\nopen-device-tools\r\n OPEN-LOG-TOOLS\nopen-log-tools \nopen-log-tools\0\nopen-simulation-tools 1\nopen-log-tools\n", DesktopTool.Log);
        Expect(new string('x', 65536) + "open-device-tools\nopen-simulation-tools\n", DesktopTool.Simulation);
        using var broken = new BrokenStream();
        ElectronToolPipe.Listen(broken, _ => throw new InvalidOperationException());
        Console.WriteLine("PASS: fixed ASCII/LF commands, split/coalesced reads, invalid input, oversize, empty line, broken pipe and EOF.");
    }

    private static void Check(bool success, string name)
    {
        if (!success) throw new InvalidOperationException(name);
    }

    private sealed class ChunkedStream(byte[] bytes, int size) : MemoryStream(bytes)
    {
        public override int Read(Span<byte> buffer) => base.Read(buffer[..Math.Min(size, buffer.Length)]);
    }
    private sealed class BrokenStream : MemoryStream
    {
        public override int Read(Span<byte> buffer) => throw new IOException();
    }
}
