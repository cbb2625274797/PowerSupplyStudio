using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    // Exercise the actual dashboard bindings and measurement worker, without a GATT device.
    private static async Task CheckHardwarePanel(MainViewModel vm, BleSession ble, DashboardView panel,
        DeviceSettingsView settings, Func<byte, bool, bool, Task> inject, CancellationToken lifetime)
    {
        var host = new Window { Content = panel, ShowActivated = false, ShowInTaskbar = false,
            Left = -20000, Top = -20000, Width = 1440, Height = 1080, Opacity = 0 };
        var read = (AsyncRelayCommand)vm.ReadHardwareCommand;
        var save = (AsyncRelayCommand)vm.SaveHardwareCommand;
        var buttons = Find<Button>(settings).Where(b => b.Command == save).ToDictionary(b => (string)b.CommandParameter);
        var group = Bound<ComboBox>(settings, ComboBox.SelectedIndexProperty, "HardwareGroup");
        var brightness = Bound<Slider>(settings, Slider.ValueProperty, "BrightnessIndex");
        var screenOff = Bound<ListBox>(settings, ListBox.SelectedIndexProperty, "ScreenOffIndex");
        var volume = Bound<ListBox>(settings, ListBox.SelectedIndexProperty, "VolumeIndex");
        var ovp = Bound<ParameterEditor>(settings, ParameterEditor.TextProperty, "HardwareOvp");
        var opp = Bound<ParameterEditor>(settings, ParameterEditor.TextProperty, "HardwareOpp");
        var ovpSlider = Find<Slider>(ovp).Single();
        var oppInput = Find<TextBox>(opp).Single();
        var frames = new List<byte>();
        byte[] system = [0x66, 8, 80, 0x6C, 0x93];
        byte[] low = Convert.FromHexString("00E803F40124778A1BD007E80324778A1BB80BDC0524778A1BA00FD00724778A1B8813C40924778A1B");
        byte[] high = Convert.FromHexString("007017B80B24778A1B581BAC0D24778A1B401FA00F24778A1B2823941124778A1B1027881324778A1B");
        bool failPresets = false;
        bool Pending() => Field(ble, "_deviceRequest").GetValue(ble) != null;
        async Task Until(Func<bool> done, string label)
        {
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(4));
            while (!done() && !limit.IsCancellationRequested) await Task.Delay(5);
            Check(done(), label + ": " + vm.SettingsStatus);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        }
        Task<Dp200Reply> Exchange(byte[] frame, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            frames.Add(frame[3]);
            byte[] payload;
            switch (frame[3])
            {
                case 0x20: payload = system; break;
                case 6:
                    if (failPresets) throw new InvalidOperationException("synthetic preset refusal");
                    payload = frame[5] == 0x1F ? low : high;
                    break;
                case 0x21: system = frame[5..10]; payload = [0]; break;
                case 7:
                    Check(frame[5] == 2 && frame[6] == 0, "save captured M1, never activate a group");
                    frame.AsSpan(7, 8).CopyTo(low.AsSpan(9));
                    payload = [0];
                    break;
                default: throw new InvalidOperationException("Unexpected output command in settings panel");
            }
            byte[] data = [0xDF, 1, 1, frame[3], (byte)payload.Length, .. payload, 0];
            data[^1] = unchecked((byte)-data.Sum(x => (int)x));
            return Task.FromResult(new Dp200Protocol().Feed(data).Single());
        }
        async Task Pump()
        {
            await Until(Pending, "no device request");
            Check(!vm.IsBusy && vm.CanStopOutput && !read.CanExecute(null) && !save.CanExecute("display") &&
                Field(ble, "_edit").GetValue(ble) == null, "only one settings operation; emergency remains available");
            await (Task)typeof(BleSession).GetMethod("ProcessDeviceRequestAsync", Private)!.Invoke(ble,
                [(Func<byte[], CancellationToken, Task<Dp200Reply>>)Exchange,
                 (Func<Task<Dp200Reply>>)(() => Task.FromResult(ble.LiveReading!)), lifetime])!;
        }
        async Task FinishRead()
        {
            await Pump();
            await Pump();
            await Until(() => !read.IsExecuting, "reading did not finish");
        }
        async Task Save(string section, Action? during = null)
        {
            Check(vm.Automation.IsRunning && buttons[section].IsEnabled && save.CanExecute(section), "save enabled: " + section);
            int start = frames.Count;
            save.Execute(section);
            during?.Invoke();
            await Pump();
            await Until(() => !save.IsExecuting, "save did not finish");
            Check(vm.SettingsStatus.Contains("回读确认") && frames.Skip(start).SequenceEqual(section == "group"
                ? new byte[] { 6, 6, 7, 6, 6 } : new byte[] { 0x20, 0x21, 0x20 }), "one write and full readback: " + section);
        }

        try
        {
            await inject(0, true, true);
            vm.Automation.Timer.TotalSeconds = 2;
            vm.Automation.Timer.OutputOffAtEnd = false;
            vm.Automation.RunTimerCommand.Execute(null);
            await Until(() => vm.Automation.IsRunning, "panel test timer did not start");
            Check(!Pending() && read.CanExecute(null), "hidden panel does not poll during automation");
            host.Show();
            await FinishRead();
            Check(settings.IsVisible && frames.SequenceEqual(new byte[] { 0x20, 6, 6 }) && vm.HardwareGroup == 0 &&
                vm.HardwareOvp == "30.500" && !vm.CanEditGroupValues && vm.VolumeIndex == 2 && vm.BrightnessIndex == 10 &&
                volume.Items.Count == 4 && volume.SelectedIndex == vm.VolumeIndex,
                "visible hardware panel automatically reads settings and aligned screen-off/volume choices once");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(opp.ActualHeight < 80 && Find<TextBox>(opp).Single().Height == 32d &&
                Find<Slider>(opp).Single().Visibility == Visibility.Collapsed,
                "compact protection editor keeps the numeric draft and fine-step controls without a reserved slider row");
            var volumeOption = volume.ItemContainerGenerator.ContainerFromIndex(0) as ListBoxItem;
            Check(volumeOption is not null && volumeOption.IsEnabled &&
                ReferenceEquals(volume.ItemContainerStyle, Application.Current.FindResource("ListBoxItem.TimeOption")),
                "volume uses the shared dark segmented option style while editable");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(ovp.Text == "30.500" && ovpSlider.Value == 30d && vm.HardwareOvp == "30.500" &&
                ovp.HasDraftWarning, "legacy 30.500 V readout stays exact while the slider only shows the 30 V boundary");
            ovpSlider.SetCurrentValue(Slider.ValueProperty, 29.5d);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(vm.HardwareOvp == "30.500" && ovp.Text == "30.500",
                "programmatic slider read/value changes never write a clamped draft");

            var originalOpp = vm.HardwareOpp;
            oppInput.SetCurrentValue(TextBox.TextProperty, ".");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(vm.HardwareOpp == "." && opp.Text == "." && !opp.IsDraftValid && !Find<Slider>(opp).Single().IsEnabled &&
                Find<TextBlock>(opp).Any(text => text.Visibility == Visibility.Visible && text.Text.Contains("原草稿保留")),
                "invalid compact numeric draft stays visible, warns without sliding or silent repair");
            oppInput.SetCurrentValue(TextBox.TextProperty, originalOpp);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            var decrease = Find<Button>(opp).Single(b => AutomationProperties.GetName(b) == "减小一步");
            decimal oppBeforeStep = decimal.Parse(vm.HardwareOpp, System.Globalization.CultureInfo.InvariantCulture);
            decrease.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Check(vm.HardwareOpp == (oppBeforeStep - 0.1m).ToString("F1", System.Globalization.CultureInfo.InvariantCulture),
                $"fine step button edits valid numeric drafts by the configured increment (before={oppBeforeStep}, after={vm.HardwareOpp}, enabled={decrease.IsEnabled}, valid={opp.IsDraftValid})");
            oppInput.SetCurrentValue(TextBox.TextProperty, originalOpp);

            double ovpBeforeGesture = ovpSlider.Value;
            ovp.RaiseEvent(new MouseButtonEventArgs(Mouse.PrimaryDevice, 0, MouseButton.Left)
                { RoutedEvent = UIElement.PreviewMouseLeftButtonDownEvent, Source = ovpSlider });
            ovpSlider.SetCurrentValue(Slider.ValueProperty, ovpBeforeGesture - 0.250d);
            ovp.RaiseEvent(new MouseButtonEventArgs(Mouse.PrimaryDevice, 0, MouseButton.Left)
                { RoutedEvent = UIElement.PreviewMouseLeftButtonUpEvent, Source = ovpSlider });
            Check(vm.HardwareOvp == (ovpBeforeGesture - 0.250d).ToString("F3", System.Globalization.CultureInfo.InvariantCulture) &&
                ovp.Text == vm.HardwareOvp, "explicit pointer gesture is the only slider action that creates a new OVP draft");
            oppInput.SetCurrentValue(TextBox.TextProperty, originalOpp);
            Find<TextBox>(ovp).Single().SetCurrentValue(TextBox.TextProperty, "30.500");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(vm.HardwareOvp == "30.500", "restore legacy OVP draft before device-write frame checks");

            int originalBrightness = vm.BrightnessIndex;
            int originalScreenOff = vm.ScreenOffIndex;
            int originalVolume = vm.VolumeIndex;
            Check(brightness.Value == 10d && Find<TextBlock>(settings).Any(t => t.Text == "60%") &&
                screenOff.Items.Count == 7 && volume.Items.Count == 4,
                "brightness percent display and compact screen-off/volume choices");
            brightness.SetCurrentValue(Slider.ValueProperty, 2d);
            screenOff.SetCurrentValue(ListBox.SelectedIndexProperty, 5);
            volume.SetCurrentValue(ListBox.SelectedIndexProperty, 3);
            Check(vm.BrightnessIndex == 2 && vm.ScreenOffIndex == 5 && vm.VolumeIndex == 3,
                "brightness track and both discrete selectors update their bound device indices");
            brightness.SetCurrentValue(Slider.ValueProperty, (double)originalBrightness);
            screenOff.SetCurrentValue(ListBox.SelectedIndexProperty, originalScreenOff);
            volume.SetCurrentValue(ListBox.SelectedIndexProperty, originalVolume);

            group.SetCurrentValue(ComboBox.SelectedIndexProperty, 1);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(vm.OutputOn && vm.HardwareGroup == 1 && buttons.Count == 5 && buttons["display"].IsEnabled &&
                buttons.Where(p => p.Key != "display").All(p => !p.Value.IsEnabled) && !vm.CanSetOutput &&
                Find<TextBox>(settings).All(x => x.IsEnabled) && Find<ComboBox>(settings).All(x => x.IsEnabled) &&
                Find<CheckBox>(settings).All(x => x.IsEnabled) && Find<ParameterEditor>(settings).All(x => x.IsEnabled) &&
                brightness.IsEnabled && screenOff.IsEnabled,
                "live output locks non-display writes while parameter editors, brightness and timeline remain enabled");
            vm.HardwareOcp = "7.000";
            vm.GroupVoltage = "2.125";
            vm.HardwareOpp = "185.0";
            vm.AutoOutput = vm.LockPanel = true;
            vm.VolumeIndex = 1;
            vm.HardwareGroup = 9;
            vm.GroupCurrent = "1.230";
            vm.HardwareGroup = 1;
            Check(vm.HardwareOcp == "7.000" && vm.GroupVoltage == "2.125" && !Pending(), "per-group draft retention without writes");
            await Save("display", () => vm.VolumeIndex = 3);
            Check(system[4] == 0x8B && vm.VolumeIndex == 3 && vm.HardwareOpp == "185.0" && vm.AutoOutput && vm.LockPanel,
                "display save preserves other drafts and edits typed while in flight");
            await inject(0, false, true);
            await Until(() => buttons.Values.All(b => b.IsEnabled), "all five saves available during timer with output off");
            await Save("group", () => { vm.HardwareGroup = 9; vm.HardwareOcp = "6.123"; });
            Check(vm.HardwareGroup == 9 && vm.GroupCurrent == "1.230" && vm.HardwareOcp == "6.123" &&
                low.AsSpan(9, 8).SequenceEqual(Convert.FromHexString("4D08E8032477581B")), "M1 save preserves device OVP and M9 draft");
            await Save("protection");
            Check(system[4] == 0x8B && system[0] == 0x3A && system[1] == 7, "protection does not change startup, lock or pending volume");
            await Save("startup");
            Check(system[4] == 0xAB, "startup saves its own bit only");
            await Save("panel");
            Check(system[4] == 0xEB, "panel lock saves its own bit only");
            vm.HardwareOtp = "71";
            failPresets = true;
            read.Execute(null);
            await FinishRead();
            Check(vm.SettingsStatus.Contains("预设读取失败") && vm.HardwareOtp == "71" && vm.GroupCurrent == "1.230" &&
                vm.CanEditGroupValues && !save.CanExecute("group") && save.CanExecute("protection"), "failed preset read retains drafts but invalidates only group saves");
            failPresets = false;
            read.Execute(null);
            await FinishRead();
            Check(vm.GroupCurrent == "1.230" && vm.VolumeIndex == 3 && save.CanExecute("group"), "explicit reread retains unsaved fields");
            vm.ResetHardwareDraftCommand.Execute(null);
            Check(vm.HardwareOtp == "80" && vm.VolumeIndex == 1 && vm.GroupCurrent == "5.000" && !Pending(), "restore draft is local only");
            int count = frames.Count;
            host.Hide(); host.Show();
            await Until(() => !vm.Automation.IsRunning, "settings timer did not finish");
            Check(vm.Automation.StatusText == "已完成" && frames.Count == count && !Pending() && Field(ble, "_edit").GetValue(ble) == null,
                "returning to the dashboard does not reload or change output");
            await inject(1, false, true);
            Check(read.CanExecute(null) && vm.CanEditHardware && buttons.Keys.All(k => !save.CanExecute(k)) &&
                brightness.IsEnabled && screenOff.IsEnabled && Find<ParameterEditor>(settings).All(e => e.IsEnabled),
                "fault blocks writes but leaves online parameter, brightness and timeline editors enabled");
            await inject(0, false, true);
            Console.WriteLine("PASS: WPF automation settings, auto-read once, all five saves, per-group and in-flight drafts, partial failure, fault and recovery");
        }
        finally { host.Content = null; host.Close(); }
    }
}
