using System.Globalization;
using System.IO;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    private static IEnumerable<T> Visuals<T>(DependencyObject root) where T : DependencyObject
    {
        for (int i = 0; i < VisualTreeHelper.GetChildrenCount(root); ++i)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is T match) yield return match;
            foreach (var descendant in Visuals<T>(child)) yield return descendant;
        }
    }

    private static async Task CheckRunningEditor(MainViewModel vm)
    {
        Check(vm.IsSimulated && vm.TelemetrySource is SimulatedSession { OutputEnabled: false }, "offline sweep only");
        var engine = vm.Automation;
        engine.Sequence.Groups.Clear();
        var group = new OutputSequenceGroup { Name = "DP200 sequence", RepeatCount = 1 };
        group.Steps.Add(new SequenceStep { Name = "DP200 保持 B" });
        group.Steps.Add(new SequenceStep { Name = "DP200 保持 A" });
        engine.Sequence.Groups.Add(group);
        engine.Sweep.Target = SweepTarget.Voltage;
        engine.Sweep.Start = 20;
        engine.Sweep.Stop = 24;
        engine.Sweep.Step = 0.01;
        engine.Sweep.DwellSeconds = 0.1;
        engine.Sweep.OutputOffAtEnd = true;
        var editor = new AutomationView { DataContext = vm, Background = (Brush)Application.Current.FindResource("Brush.Bg") };
        var host = new Window { Content = editor, ShowActivated = false, ShowInTaskbar = false,
            Left = -20000, Top = -20000, Width = 1480, Height = 1060, Opacity = 0 };
        try
        {
            host.Show();
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            var lists = Find<ListBox>(editor).ToArray();
            var events = lists.Single(list => list.ItemsSource == vm.AutomationEvents);
            var sweep = Find<Button>(editor).Single(b => b.Command == engine.RunSweepCommand);
            var stop = Find<Button>(editor).Single(b => b.Command == engine.StopCommand);
            var emergency = Find<Button>(editor).Single(b => b.Command == vm.EmergencyOffCommand);
            Check(lists.Length == 3 && sweep.IsEnabled && !stop.IsEnabled, "idle sweep controls");
            CheckEditorColors(editor, lists, "idle");
            sweep.Command.Execute(null);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while (vm.AutomationEvents.Count < 9 && engine.IsRunning) await Task.Delay(10, deadline.Token);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            editor.UpdateLayout();
            Check(engine.IsRunning && engine.CurrentStepText?.Contains("/401") == true && events.Items.Count >= 9,
                "simulated 401-point sweep is updating the visible event list");
            CheckEditorColors(editor, lists, "scanning");
            Check(lists.All(l => l.IsEnabled) && Visuals<ScrollViewer>(events).Any(v => v.IsEnabled && v.ScrollableHeight > 0),
                "event history must stay scrollable during a sweep");
            Check(Visuals<TextBox>(editor).All(t => t.IsReadOnly || !t.IsEnabled) &&
                Visuals<CheckBox>(editor).All(c => !c.IsEnabled) && Visuals<ComboBox>(editor).All(c => !c.IsEnabled),
                "no editable fields during a sweep");
            Check(stop.IsEnabled && emergency.IsEnabled && Visuals<Button>(editor).Where(b => b.Command != null &&
                b != stop && b != emergency).All(b => !b.IsEnabled), "only stop and emergency commands remain enabled");
            stop.Command.Execute(null);
            while (engine.IsRunning || ((AsyncRelayCommand)sweep.Command).IsExecuting) await Task.Delay(10, deadline.Token);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            CheckEditorColors(editor, lists, "stopped");
            Check(sweep.IsEnabled && !stop.IsEnabled && Visuals<TextBox>(editor).All(t => !t.IsReadOnly && t.IsEnabled),
                "editing must recover after stopping");
            Console.WriteLine("PASS: dark automation lists, live event scrolling, edit lock, stop and emergency controls, recovery");
        }
        finally
        {
            if (engine.IsRunning) engine.StopCommand.Execute(null);
            host.Close();
            editor.DataContext = null;
        }
    }

    private static void CheckEditorColors(AutomationView editor, ListBox[] lists, string phase)
    {
        editor.UpdateLayout();
        var shot = new RenderTargetBitmap((int)editor.ActualWidth, (int)editor.ActualHeight, 96, 96, PixelFormats.Pbgra32);
        shot.Render(editor);
        if (Environment.GetEnvironmentVariable("PSS_EDITOR_SHOTS") is { Length: > 0 } directory)
        {
            var png = new PngBitmapEncoder();
            png.Frames.Add(BitmapFrame.Create(shot));
            using var file = File.Open(Path.Combine(directory, $"{phase}.png"), FileMode.CreateNew);
            png.Save(file);
        }
        // A disabled system ListBox can paint a light template border even with Background=Transparent.
        var light = lists.Select(list =>
        {
            var origin = list.TranslatePoint(new Point(), editor);
            int x = (int)Math.Ceiling(origin.X), y = (int)Math.Ceiling(origin.Y);
            int w = Math.Min((int)list.ActualWidth, shot.PixelWidth - x);
            int h = Math.Min((int)list.ActualHeight, shot.PixelHeight - y);
            Check(w > 0 && h > 0, $"{phase}: list must be visible");
            var pixels = new byte[w * h * 4];
            shot.CopyPixels(new Int32Rect(x, y, w, h), pixels, w * 4, 0);
            int count = 0;
            for (int i = 0; i < pixels.Length; i += 4)
                if (pixels[i] > 150 && pixels[i + 1] > 150 && pixels[i + 2] > 150) count++;
            return count * 100 / (w * h);
        }).ToArray();
        Console.WriteLine($"{phase}: bright area (%) in steps / events / presets = {string.Join(" / ", light)}");
        Check(light.All(percent => percent < 20), $"{phase}: automation lists must stay dark");
    }

    private static async Task RefreshDp200RunFixtureAsync(MainViewModel vm)
    {
        var session = Field(vm, "_session").GetValue(vm) as BleSession
            ?? throw new InvalidDataException("DP200 run fixture must attach its synthetic BLE session");
        var reply = Field(session, "_latestReply").GetValue(session) as Dp200Reply
            ?? throw new InvalidDataException("DP200 run fixture must provide a decoded meter reply");
        var meter = reply.Meter
            ?? throw new InvalidDataException("DP200 run fixture must provide decoded meter telemetry");
        var refreshed = reply with { Meter = meter with { Timestamp = DateTimeOffset.UtcNow } };
        Put(session, "_latestReply", refreshed);
        typeof(BleSession).GetMethod("RaiseStateChanged", Private)!.Invoke(session, null);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        // Recalculate the output/run gates synchronously after refreshing the synthetic meter sample;
        // the BLE state event itself is intentionally posted through the UI dispatcher.
        typeof(MainViewModel).GetMethod("RefreshSessionTelemetryState", Private)!.Invoke(vm, null);
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        Check(session.CanEditOutput && session.LiveReading?.Meter?.Timestamp == refreshed.Meter?.Timestamp,
            "synthetic DP200 reading must be fresh and valid before checking run controls");
    }

    private static async Task CheckProgramEditor(MainViewModel vm)
    {
        var sequence = vm.Automation.Sequence;
        sequence.Groups.Clear();
        var step = new SequenceStep { Name = "step", Voltage = 1.25 };
        var group = new OutputSequenceGroup { Name = "test group", RepeatCount = 1 };
        group.Steps.Add(step);
        for (int index = 0; index < 8; index++)
            group.Steps.Add(new SequenceStep { Name = $"additional {index}", DwellSeconds = 0 });
        sequence.Groups.Add(group);
        var editor = new AutomationView { DataContext = vm, Background = (Brush)Application.Current.FindResource("Brush.Bg") };
        var host = new Window { Content = editor, ShowActivated = false, ShowInTaskbar = false,
            Left = -20000, Top = -20000, Width = 1240, Height = 800, Opacity = 0 };
        try
        {
            host.Show();
            editor.UpdateLayout();
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(Visuals<TextBlock>(editor).Any(text => text.Text == "自然完成恢复运行前状态") &&
                  !Visuals<CheckBox>(editor).Any(checkBox =>
                      checkBox.GetBindingExpression(CheckBox.IsCheckedProperty)?.ParentBinding.Path.Path == "Automation.Sequence.OutputOffAtEnd"),
                "sequence editor describes startup-state restoration instead of offering the legacy output option");
            var lists = Visuals<ListBox>(editor).ToArray();
            var groupList = lists.Single(list => list.ItemsSource == sequence.Groups);
            var stepItems = Visuals<ItemsControl>(editor).Single(items => items.ItemsSource == group.Steps);
            var renderedStepNames = Visuals<TextBox>(editor).Where(t => t.DataContext is SequenceStep &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "Name").ToArray();
            Check(lists.Length == 3 && groupList.Items.Count == sequence.Groups.Count &&
                stepItems.GetType() == typeof(ItemsControl) && stepItems.Items.Count == group.Steps.Count &&
                renderedStepNames.Length == group.Steps.Count && group.Steps.All(candidate =>
                    renderedStepNames.Any(name => ReferenceEquals(name.DataContext, candidate))) &&
                lists.Any(list => list.ItemsSource == vm.AutomationEvents) &&
                lists.Any(list => list.ItemsSource == vm.Presets), "all group steps render without virtualization; events and preset lists remain loaded");
            var groupContainer = groupList.ItemContainerGenerator.ContainerFromIndex(0) as ListBoxItem;
            Check(groupContainer?.Margin.Bottom == 24 &&
                Visuals<Border>(editor).Any(border => ReferenceEquals(border.Style, editor.FindResource("SequenceGroupCard"))) &&
                Visuals<Border>(editor).Any(border => ReferenceEquals(border.Style, editor.FindResource("SequenceStepSurface"))),
                "group spacing is doubled and the group/step surfaces use dedicated visual styles");

            var run = Visuals<Button>(editor).Where(b => b.Command == vm.Automation.RunSequenceCommand ||
                b.Command == vm.Automation.RunTimerCommand || b.Command == vm.Automation.RunSweepCommand).ToArray();
            await RefreshDp200RunFixtureAsync(vm);
            editor.UpdateLayout();
            Check(vm.CanRunAutomation && editor.InputsValid && !vm.Automation.IsRunning,
                $"DP200 run fixture must have a fresh editable reading, valid editor inputs and an idle automation engine (CanRunAutomation={vm.CanRunAutomation}, InputsValid={editor.InputsValid}, IsRunning={vm.Automation.IsRunning})");
            var runStates = string.Join("; ", run.Select(button =>
                $"{button.Content}: enabled={button.IsEnabled}, command={button.Command?.CanExecute(null)}, binding={button.GetBindingExpression(UIElement.IsEnabledProperty)?.ParentBinding.Path?.Path}"));
            Check(run.Length == 3 && run.All(button =>
                    button.GetBindingExpression(UIElement.IsEnabledProperty)?.ParentBinding.Path?.Path == nameof(MainViewModel.CanRunAutomation) &&
                    button.IsEnabled && button.Command?.CanExecute(null) == true),
                $"DP200 run controls must reflect the fresh DP200 gate and idle command state (count={run.Length}, {runStates})");
            var groupName = Visuals<TextBox>(editor).Single(t => ReferenceEquals(t.DataContext, group) &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "Name");
            var groupRepeat = Visuals<TextBox>(editor).Single(t => ReferenceEquals(t.DataContext, group) &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "RepeatCountText");
            var stepName = Visuals<TextBox>(editor).Single(t => ReferenceEquals(t.DataContext, step) &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "Name");
            var voltage = Visuals<TextBox>(editor).Single(t => ReferenceEquals(t.DataContext, step) &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "VoltageText");
            var current = Visuals<TextBox>(editor).Single(t => ReferenceEquals(t.DataContext, step) &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "CurrentText");
            var dwell = Visuals<TextBox>(editor).Single(t => ReferenceEquals(t.DataContext, step) &&
                t.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "DwellSecondsText");
            var output = Visuals<ComboBox>(editor).Single(c => ReferenceEquals(c.DataContext, step));
            Check(groupName.Width == 76 && groupRepeat.Text == "1" && output.SelectedIndex == 0 && step.Output is null,
                "group name stays compact, repeat count is bound, and output starts in hold state");
            FrameworkElement[] important = [voltage, current, output, dwell];
            Check(important.All(control => control.ActualWidth > groupName.ActualWidth &&
                    control.ActualHeight >= 44 && control.ActualWidth > stepName.ActualWidth) &&
                important.OfType<TextBox>().All(control => control.MinHeight >= 44) && stepName.FontSize >= 12 && stepName.ActualWidth >= 80,
                "step name is readable while the four prominent value controls remain wider and taller");

            var collapse = Visuals<Button>(editor).Single(button => ReferenceEquals(button.DataContext, step) &&
                button.ToolTip as string == "展开/收起步骤");
            collapse.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            editor.UpdateLayout();
            var summary = Visuals<TextBlock>(editor).Single(text => ReferenceEquals(text.DataContext, step) &&
                text.GetBindingExpression(TextBlock.TextProperty)?.ParentBinding.Path.Path == "SummaryText");
            Check(!step.IsExpanded && group.Steps.Where(candidate => !ReferenceEquals(candidate, step)).All(candidate => candidate.IsExpanded) &&
                voltage.Visibility == Visibility.Collapsed && current.Visibility == Visibility.Collapsed &&
                output.Visibility == Visibility.Collapsed && dwell.Visibility == Visibility.Collapsed &&
                summary.Visibility == Visibility.Visible && summary.Text.Contains("V 1.25"),
                "a collapsed step keeps its name and concise value summary while hiding editable fields");
            collapse.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            editor.UpdateLayout();
            Check(step.IsExpanded && voltage.Visibility == Visibility.Visible && current.Visibility == Visibility.Visible &&
                output.Visibility == Visibility.Visible && dwell.Visibility == Visibility.Visible,
                "an individual step can be expanded again");

            bool IsIconAction(Button button) => button.ToolTip is string && button.Command != null &&
                button.Content is System.Windows.Shapes.Path { Stroke: not null, Data: not null, ActualWidth: >= 16 } &&
                button.ActualWidth >= 32 && button.ActualHeight >= 36;
            var groupCommandSet = new[] { sequence.DuplicateGroupCommand, sequence.MoveGroupUpCommand,
                sequence.MoveGroupDownCommand, sequence.RemoveGroupCommand };
            var stepCommandSet = new[] { sequence.DuplicateStepCommand, sequence.MoveStepUpCommand,
                sequence.MoveStepDownCommand, sequence.RemoveStepCommand };
            var stepActions = Visuals<Button>(editor).Where(b => ReferenceEquals(b.CommandParameter, step)).ToArray();
            var groupActions = Visuals<Button>(editor).Where(b => ReferenceEquals(b.CommandParameter, group) &&
                groupCommandSet.Any(command => b.Command == command)).ToArray();
            var addStepTargetsGroup = Visuals<Button>(editor).Any(b => b.Command == sequence.AddStepCommand &&
                ReferenceEquals(b.CommandParameter, group));
            Check(stepActions.Length == 4 && stepActions.All(IsIconAction) &&
                stepCommandSet.All(command => stepActions.Any(button => button.Command == command)) &&
                groupActions.Length == 4 && groupActions.All(IsIconAction) &&
                groupCommandSet.All(command => groupActions.Any(button => button.Command == command)) &&
                addStepTargetsGroup && Visuals<Button>(editor).Any(b => b.Command == sequence.AddGroupCommand),
                "step and group rows bind copy, up, down, delete and add actions to their owners");

            foreach (int index in new[] { 1, 2, 0 })
            {
                output.SetCurrentValue(ComboBox.SelectedIndexProperty, index);
                editor.UpdateLayout();
                Check(step.OutputIndex == index, "output selection");
                var text = Visuals<TextBlock>(output).Single(t => t.Text == (string)output.SelectedItem);
                var probe = new TextBlock { Text = text.Text, FontFamily = text.FontFamily, FontSize = text.FontSize,
                    FontWeight = text.FontWeight };
                probe.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                Check(text.ActualWidth + 1 >= probe.DesiredSize.Width &&
                    text.TranslatePoint(new Point(text.ActualWidth, 0), output).X <= output.ActualWidth - 22,
                    $"output label {index} must fit before the dropdown arrow");
            }

            var originalCulture = CultureInfo.CurrentCulture;
            var originalUiCulture = CultureInfo.CurrentUICulture;
            try
            {
                foreach (var culture in new[] { originalCulture, CultureInfo.InvariantCulture })
                {
                    CultureInfo.CurrentCulture = culture;
                    CultureInfo.CurrentUICulture = culture;
                    var separator = culture.NumberFormat.NumberDecimalSeparator;
                    var localSequence = new[] { "1", "0", $"0{separator}", $"0{separator}01" };
                    var invariantSequence = new[] { "1", "0", "0.", "0.01" };
                    foreach (var (path, box) in new[]
                    {
                        ("VoltageText", voltage), ("CurrentText", current), ("DwellSecondsText", dwell)
                    })
                    {
                        foreach (var text in localSequence.Concat(invariantSequence))
                        {
                            box.SetCurrentValue(TextBox.TextProperty, text);
                            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
                            var buffer = path switch
                            {
                                "VoltageText" => step.VoltageText,
                                "CurrentText" => step.CurrentText,
                                _ => step.DwellSecondsText
                            };
                            Check(box.Text == text && buffer == text,
                                $"{path} must preserve each typed buffer ({text}) in {culture.Name}");
                        }
                    }
                    Check(Math.Abs(step.Voltage!.Value - 0.01) < 1e-9 &&
                        Math.Abs(step.Current!.Value - 0.01) < 1e-9 &&
                        Math.Abs(step.DwellSeconds - 0.01) < 1e-9,
                        $"voltage, current and dwell text parse in {culture.Name}");
                }
            }
            finally
            {
                CultureInfo.CurrentCulture = originalCulture;
                CultureInfo.CurrentUICulture = originalUiCulture;
            }

            voltage.SetCurrentValue(TextBox.TextProperty, "");
            current.SetCurrentValue(TextBox.TextProperty, "");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(step.Voltage is null && step.Current is null && step.VoltageText == string.Empty &&
                step.CurrentText == string.Empty && step.Output is null && run.All(b => b.IsEnabled),
                "blank voltage/current keeps the previous value and output while preserving valid run state");

            voltage.SetCurrentValue(TextBox.TextProperty, "invalid");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!editor.InputsValid && run.All(b => !b.IsEnabled) && step.VoltageText == "invalid",
                "invalid setpoint text is retained and blocks all run commands");
            voltage.SetCurrentValue(TextBox.TextProperty, "");
            dwell.SetCurrentValue(TextBox.TextProperty, "");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!editor.InputsValid && run.All(b => !b.IsEnabled), "blank dwell is invalid and blocks running");
            dwell.SetCurrentValue(TextBox.TextProperty, "0.01");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(editor.InputsValid && run.All(b => b.IsEnabled) && step.Voltage is null && step.Current is null,
                "correcting dwell restores running while blank setpoints continue to hold");

            groupRepeat.SetCurrentValue(TextBox.TextProperty, "0");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!editor.InputsValid && run.All(b => !b.IsEnabled) && group.RepeatCount == 0,
                "invalid group repeat count blocks saving and running");
            groupRepeat.SetCurrentValue(FrameworkElement.DataContextProperty, null);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            typeof(AutomationView).GetMethod("RefreshValidation", BindingFlags.Instance | BindingFlags.NonPublic)!
                .Invoke(editor, null);
            Check(!editor.InputsValid && run.All(b => !b.IsEnabled),
                "an invalid group repeat remains blocked after its virtualized editor unloads");
            group.RepeatCountText = "1";
            groupRepeat.ClearValue(FrameworkElement.DataContextProperty);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            typeof(AutomationView).GetMethod("RefreshValidation", BindingFlags.Instance | BindingFlags.NonPublic)!
                .Invoke(editor, null);
            Check(editor.InputsValid && run.All(b => b.IsEnabled), "correcting a virtualized group restores run controls");

            if (!string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("PSS_EDITOR_SHOTS")))
            {
                sequence.LoadExampleCommand.Execute(null);
                await Dispatcher.Yield(DispatcherPriority.ContextIdle);
                CheckEditorColors(editor, lists, "grouped-editor");
                host.Width = 1920;
                host.Height = 1080;
                await Dispatcher.Yield(DispatcherPriority.ContextIdle);
                CheckEditorColors(editor, lists, "grouped-editor-wide");
            }
            sequence.Groups.Remove(group);
            Console.WriteLine("PASS: grouped editor layout and controls, four actions, tri-state output, culture-aware text buffers, hold semantics and validation");
        }
        finally
        {
            sequence.Groups.Remove(group);
            host.Close();
            editor.DataContext = null;
        }
    }
}
