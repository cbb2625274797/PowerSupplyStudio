using System.IO;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Data;
using System.Windows.Threading;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

// In-memory component tests. Scope checks may host synthetic WPF windows;
// scope-only mode creates no view model, Bluetooth connection, scan or API host.
// Sequence-only mode uses isolated storage/discovery and a seeded, never-connected DP200 session.
// Trigger-only mode persists only inside its temporary fixture and uses fake telemetry / fake BLE state.
internal static partial class Program
{
    const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
    static FieldInfo Field(object o, string name) => o.GetType().GetField(name, Private)!;
    static void Put(object o, string name, object? value) => Field(o, name).SetValue(o, value);
    static void Check(bool ok, string what) { if (!ok) throw new InvalidDataException(what); }
    static IEnumerable<T> Find<T>(DependencyObject parent) where T : DependencyObject
    {
        foreach (var child in LogicalTreeHelper.GetChildren(parent).OfType<DependencyObject>())
        {
            if (child is T match) yield return match;
            foreach (var item in Find<T>(child)) yield return item;
        }
    }

    static T Bound<T>(DependencyObject parent, DependencyProperty property, string path)
        where T : DependencyObject => Find<T>(parent).Single(control =>
            BindingOperations.GetBindingExpressionBase(control, property) is BindingExpression binding &&
            binding.ParentBinding.Path?.Path == path);

    [STAThread]
    static int Main()
    {
        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        foreach (var name in new[] { "Hud", "Converters" })
            app.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri($"/PowerSupplyStudio;component/Theme/{name}.xaml", UriKind.Relative) });
        int result = 1;
        app.Dispatcher.InvokeAsync(async () =>
        {
            try
            {
                if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "hardware", StringComparison.OrdinalIgnoreCase))
                    await Run(testProgramEditor: false);
                else if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "api", StringComparison.OrdinalIgnoreCase))
                    await TestApiControl();
                else if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "composition", StringComparison.OrdinalIgnoreCase))
                    await TestComposition();
                else if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "scope", StringComparison.OrdinalIgnoreCase))
                    await TestScope();
                else if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "trigger", StringComparison.OrdinalIgnoreCase))
                    await TriggerCapturePanelCheck();
                else if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "sequence", StringComparison.OrdinalIgnoreCase))
                {
                    await using var fixture = await IsolatedPanelFixture.CreateSequenceAsync();
                    await CheckProgramEditor(fixture.ViewModel);
                }
                else if (string.Equals(Environment.GetEnvironmentVariable("PSS_PANEL_CHECK"), "settings", StringComparison.OrdinalIgnoreCase))
                    await CheckCompactSettingsAsync();
                else
                {
                    await Run();
                    await TestProtection();
                    await TestApiControl();
                    TestTelemetryHistory();
                    await TestScope();
                }
                result = 0;
            }
            catch (Exception ex) { Console.Error.WriteLine(ex); }
            finally { app.Shutdown(); }
        });
        app.Run();
        return result;
    }

    static async Task Run(bool testProgramEditor = true)
    {
        await using var fixture = await IsolatedPanelFixture.CreateAsync("pss-panel-");
        var vm = fixture.ViewModel;
        using var lifetime = new CancellationTokenSource();
        var ble = new BleSession(0);
        try
        {
            var panel = new DashboardView { DataContext = vm };
            var power = Find<OutputToggle>(panel).Single();
            var apply = Find<Button>(panel).Single(b => b.Content as string == "下发设定值");
            var inputs = Find<TextBox>(panel).Take(2).ToArray();
            var rates = Find<ComboBox>(panel).Where(b => b.GetBindingExpression(ComboBox.SelectedIndexProperty)?.ParentBinding.Path.Path is "MeterIndex" or "WaveIndex").ToArray();
            var settingsPanel = Find<DeviceSettingsView>(panel).Single();
            var hardwareGroup = Bound<ComboBox>(settingsPanel, ComboBox.SelectedIndexProperty, "HardwareGroup");
            var brightness = Bound<Slider>(settingsPanel, Slider.ValueProperty, "BrightnessIndex");
            var screenOff = Bound<ListBox>(settingsPanel, ListBox.SelectedIndexProperty, "ScreenOffIndex");
            var volume = Bound<ListBox>(settingsPanel, ListBox.SelectedIndexProperty, "VolumeIndex");
            Check(Find<ParameterEditor>(settingsPanel).Any() &&
                Find<ParameterEditor>(settingsPanel).All(editor => editor.IsCompact) &&
                screenOff.Items.Count == 7 && volume.Items.Count == 4 &&
                ReferenceEquals(screenOff.ItemContainerStyle, Application.Current.FindResource("ListBoxItem.TimeOption")) &&
                ReferenceEquals(volume.ItemContainerStyle, Application.Current.FindResource("ListBoxItem.TimeOption")) &&
                !vm.ReadHardwareCommand.CanExecute(null), "compact hardware editors and matching discrete display selectors, read locked offline");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!power.IsEnabled && !apply.IsEnabled && inputs.All(t => t.Text == ""), "must be locked and blank before device reading");
            Check(!hardwareGroup.IsEnabled && !brightness.IsEnabled && !screenOff.IsEnabled && !volume.IsEnabled && vm.BrightnessIndex == -1,
                "hardware group, brightness track and both display selectors disabled before reading");
            const string captured = "DF01010A67BF5D7700BF5D7700C05D7700BF5D7600C05D7600BF5D7700BF5D7600BF5D7500BF5D7400BE5D7300BE5D7200BE5D7100BE5D7300BD5D7500BD5D7600BD5D7600BE5D7600BE5D7500BE5D7400BE5D7300016E7DC05DF401BE5D7200281E0E8C11009FA30142010065";
            var wave = new Dp200Protocol().Feed(Convert.FromHexString(captured)).Single();
            Check(wave.Meter is { Voltage: 23.998, Current: 0.114, OutputOn: true }, "captured meter");
            Put(ble, "_info", new DeviceInfo("DP200", "", "", "", "BLE"));
            Put(ble, "_isConnected", true);
            Put(ble, "_rawWriteUnlocked", true);
            Put(ble, "_measurement", lifetime);
            Put(ble, "_latestReply", wave);
            Put(ble, "_output", true);
            Put(ble, "_hasTelemetry", true);
            typeof(MainViewModel).GetMethod("AttachSession", Private)!.Invoke(vm, [ble]);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(power.IsEnabled && power.IsChecked == true && power.CommandParameter is false && apply.IsEnabled, "power and apply bindings");
            Check(inputs[0].Text == "24.000" && inputs[1].Text == "0.500" && inputs.All(t => t.IsEnabled), "actual settings, not measured values");
            Check(!vm.CanControl && !vm.RawWriteUnlocked && !vm.SendRawCommand.CanExecute(null), "no generic or raw control");
            if (testProgramEditor) await CheckProgramEditor(vm);
            foreach (var rate in rates) rate.SetCurrentValue(ComboBox.SelectedIndexProperty, 2);
            Check(rates.Length == 2 && (int)Field(ble,"_waveHz").GetValue(ble)! == 100 && (int)Field(ble,"_meterInterval").GetValue(ble)! == 100, "live rate change");
            inputs[0].SetCurrentValue(TextBox.TextProperty, "31");
            apply.Command.Execute(null);
            Check(Field(ble, "_edit").GetValue(ble) == null && vm.OutputMessage.Contains("0–30"), "reject invalid draft");
            vm.ResetDraft();
            var off = wave with { Meter = wave.Meter!.Value with { OutputOn = false } };
            var changed = wave with { SetMillivolts = 12000, SetMilliamps = 300 };
            async Task Transaction(bool toggle, Dp200Reply first, Dp200Reply final, byte ack, int writes, bool ok)
            {
                vm.ResetDraft();
                vm.DraftVoltage = "12.000"; vm.DraftCurrent = "0.300";
                var cmd = (AsyncRelayCommand)(toggle ? power.Command : apply.Command);
                cmd.Execute(toggle ? power.CommandParameter : null);
                object edit = Field(ble, "_edit").GetValue(ble) ?? throw new InvalidDataException(vm.OutputMessage);
                Check(!vm.CanSwitchOutput && !vm.CanSetOutput, "no overlapping edits");
                int sent = 0, reads = 0;
                Task<Dp200Reply> Send(byte[] frame)
                {
                    sent++;
                    Check(frame.SequenceEqual(toggle ? Dp200Protocol.BasicOutput(false, 24000, 500) : Dp200Protocol.BasicOutput(true, 12000, 300)), "switch preserves setpoints; edit preserves output");
                    return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = ack });
                }
                Task<Dp200Reply> Read() => Task.FromResult(reads++ == 0 ? first : final);
                var tcs = (TaskCompletionSource<Dp200Reply>)edit.GetType().GetProperty("Completion", Private)!.GetValue(edit)!;
                try
                {
                    var task = (Task<Dp200Reply>)edit.GetType().GetMethod("ApplyAsync", Private)!.Invoke(edit,
                        [(Func<byte[],Task<Dp200Reply>>)Send, (Func<Task<Dp200Reply>>)Read, lifetime.Token])!;
                    var value = await task;
                    Check(ok && reads == 2, "missing rejection or readback");
                    tcs.SetResult(value);
                }
                catch (InvalidOperationException ex) when (!ok) { tcs.SetException(ex); }
                Put(ble, "_edit", null);
                await Dispatcher.Yield(DispatcherPriority.ContextIdle);
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                while (cmd.IsExecuting && !timeout.IsCancellationRequested) await Task.Delay(10);
                Console.WriteLine($"toggle={toggle}, writes={sent}/{writes}, reads={reads}, busy={cmd.IsExecuting}, result={vm.OutputMessage}");
                Check(sent == writes && !cmd.IsExecuting, "wrong write count or unfinished command");
            }
            await Transaction(false, changed, changed, 0, 0, false);
            await Transaction(false, wave with { ProtectionCode = 1 }, changed, 0, 0, false);
            await Transaction(false, wave, changed, 1, 1, false);
            await Transaction(false, wave, wave, 0, 1, false);
            await Transaction(false, wave, changed, 0, 1, true);
            await Transaction(true, wave, off, 0, 1, true);
            // Exercise the actual receive path with synthesized status bits, not hardware writes.
            var publish = typeof(BleSession).GetMethod("PublishMeasurementAsync", Private)!;
            var decoder = new Dp200Protocol();
            async Task Inject(byte code, bool on, bool single)
            {
                byte[] bytes = Convert.FromHexString(captured);
                if (single) bytes = [0xDF, 1, 1, 4, 23, ..bytes[^24..]];
                bytes[^24] = on ? (byte)1 : (byte)0;
                if (!on) Array.Clear(bytes, bytes.Length - 17, 4);
                bytes[^2] = (byte)(code << 5);
                bytes[^1] = unchecked((byte)-bytes[..^1].Sum(x => (int)x));
                var decoded = decoder.Feed(bytes).Single();
                await (Task)publish.Invoke(ble, [decoded, lifetime.Token, null, 0L])!;
                await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            }
            foreach (var (code, label) in new[] { (1, "OVP 过压"), (2, "OCP 过流") })
            {
                long oldCount = vm.Ring.Count;
                await Inject((byte)code, false, true);
                Check(vm.Ring.Count == oldCount && vm.FaultText == label && !vm.OutputOn && !power.IsEnabled && !apply.IsEnabled,
                    "single-point alarm without fake waveform points");
                Check(Find<TextBlock>(panel).Any(t => t.Text == label), "alarm label binding");
                await Inject((byte)code, false, false);
                Check(vm.Ring.Count == oldCount + 20 && vm.Ring.Latest?.Mode == OperatingMode.Fault, "waveform alarm");
                await Inject((byte)code, true, true);
                Check(power.IsEnabled && power.CommandParameter is false && !apply.IsEnabled, "only shutdown permitted while faulted and still on");
                await Inject(0, false, true);
                Check(!vm.OutputOn && vm.FaultText == null && vm.CanSetOutput, "clear without restart");
                await Task.Delay(180);
                Check(vm.Logs.Count(x => x.Level == "ERROR" && x.Message.Contains(label)) == 1, "one log per trip");
                Console.WriteLine($"PASS: synthetic DP200 {label} via 04 + 0A, output bit, lock, recovery, log deduplication");
            }
            await CheckHardwarePanel(vm, ble, panel, settingsPanel, Inject, lifetime.Token);
            ble.RawWriteUnlocked = false;
            typeof(BleSession).GetMethod("RaiseStateChanged", Private)!.Invoke(ble, null);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!vm.GroupsRead && !vm.SettingsRead && vm.HardwareGroup == -1 && vm.HardwareOpp == "" &&
                vm.HardwareOvp == "" && vm.BrightnessIndex == -1 && !vm.ReadHardwareCommand.CanExecute(null),
                "ending acquisition clears device drafts and snapshots");
            Check(!brightness.IsEnabled && !screenOff.IsEnabled && hardwareGroup.SelectedIndex == -1,
                "ending acquisition disables display controls without coercing the -1 device indices");
            Check(!power.IsEnabled && !apply.IsEnabled && inputs.All(t => t.Text == ""), "relock and clear");
            Console.WriteLine("PASS: WPF bindings, captured DP200 24.000 V / 0.500 A, independent refresh, draft limits, stale panel, protection, ACK, mismatch, switch, relock");
        }
        finally
        {
            Put(ble, "_measurement", null);
        }
    }
}
