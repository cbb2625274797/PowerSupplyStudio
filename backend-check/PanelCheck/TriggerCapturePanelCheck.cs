using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    private static async Task TriggerCapturePanelCheck()
    {
        await using var fixture = await IsolatedPanelFixture.CreateAsync("pss-trigger-panel-");
        var vm = fixture.ViewModel;
        var settings = Field(vm, "_settingsStore").GetValue(vm) as SettingsStore;
        var captureStore = Field(vm, "_captureStore").GetValue(vm) as TelemetryCaptureStore;
        Check(settings?.DirectoryPath == fixture.Directory.FullName &&
            captureStore?.DirectoryPath == Path.Combine(fixture.Directory.FullName, "captures"),
            "trigger-panel settings and capture archives must stay in the fixture's temporary directory");

        var session = new FakeTelemetrySession();
        BleSession? fakeBle = null;
        CancellationTokenSource? fakeBleLifetime = null;
        var view = new TriggerCaptureView { DataContext = vm };
        var host = new Window
        {
            Content = view,
            ShowActivated = false,
            ShowInTaskbar = false,
            Left = -20000,
            Top = -20000,
            Width = 1500,
            Height = 1050,
            Opacity = 0
        };
        try
        {
            host.Show();
            view.UpdateLayout();
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);

            var first = vm.TriggerConditions.Single();
            var ruleCombos = Visuals<ComboBox>(view).ToArray();
            var addCondition = Visuals<Button>(view).Single(button =>
                button.Content is string content && content.Contains("添加另一条件", StringComparison.Ordinal));
            var armButton = Visuals<Button>(view).Single(button => button.Command == vm.ArmTriggerCommand);
            var disarmButton = Visuals<Button>(view).Single(button => button.Command == vm.DisarmTriggerCommand);
            Check(vm.TelemetrySource is null && !vm.HasTelemetry && !vm.CanArmTrigger &&
                !armButton.IsEnabled && armButton.Command?.CanExecute(null) == false &&
                !disarmButton.IsEnabled && ruleCombos.Length == 3 && ruleCombos.All(combo => combo.IsEnabled) &&
                addCondition.IsEnabled && addCondition.Command?.CanExecute(null) == true,
                "page loads with bound rules editable but listener start/stop disabled without telemetry");

            // This session emits only in-memory samples and rejects every device-control API.
            typeof(MainViewModel).GetMethod("AttachSession", Private)!.Invoke(vm, [session]);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(ReferenceEquals(vm.TelemetrySource, session) && vm.IsSimulated && !vm.CanControl &&
                vm.CanArmTrigger && armButton.IsEnabled && armButton.Command?.CanExecute(null) == true &&
                !disarmButton.IsEnabled && disarmButton.Command?.CanExecute(null) == false && session.ControlCalls == 0,
                "fake simulated telemetry enables only the listener, without enabling device controls");

            var firstSignal = ruleCombos.Single(combo => ReferenceEquals(combo.DataContext, first) &&
                combo.GetBindingExpression(ComboBox.SelectedValueProperty)?.ParentBinding.Path.Path == "Signal");
            var firstThreshold = Visuals<ParameterEditor>(view).Single(editor => ReferenceEquals(editor.DataContext, first) &&
                editor.GetBindingExpression(ParameterEditor.TextProperty)?.ParentBinding.Path.Path == "ThresholdText");
            firstSignal.SetCurrentValue(ComboBox.SelectedValueProperty, CaptureSignal.Voltage);
            await Dispatcher.Yield(DispatcherPriority.DataBind);
            Check(first.Signal == CaptureSignal.Voltage && firstSignal.SelectedValue is CaptureSignal.Voltage &&
                firstThreshold.Label == "阈值" && firstThreshold.Unit == "V" && firstThreshold.Decimals == 3 &&
                firstThreshold.Step == 0.001 && firstThreshold.Maximum == 30,
                "modern threshold editor binds voltage unit, precision, step and range");
            firstSignal.SetCurrentValue(ComboBox.SelectedValueProperty, CaptureSignal.Power);
            await Dispatcher.Yield(DispatcherPriority.DataBind);
            Check(first.Signal == CaptureSignal.Power && firstSignal.SelectedValue is CaptureSignal.Power &&
                firstThreshold.Unit == "W" && firstThreshold.Decimals == 1 && firstThreshold.Step == 0.1 &&
                firstThreshold.Maximum == 300 && firstThreshold.Text == "2.000",
                "changing signal updates ParameterEditor metadata without rewriting its numeric draft");
            firstThreshold.SetCurrentValue(ParameterEditor.TextProperty, "12.3");
            await Dispatcher.Yield(DispatcherPriority.DataBind);
            Check(first.Threshold == 12.3 && first.ThresholdText == "12.3" && firstThreshold.Text == "12.3" &&
                vm.TriggerEngine.Configuration.Conditions[0].Threshold == 12.3,
                "ParameterEditor threshold edits update both the rule model and configured engine");

            addCondition.Command!.Execute(null);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            var added = vm.TriggerConditions.Last();
            var addedSignal = Visuals<ComboBox>(view).Single(combo => ReferenceEquals(combo.DataContext, added) &&
                combo.GetBindingExpression(ComboBox.SelectedValueProperty)?.ParentBinding.Path.Path == "Signal");
            var duration = Visuals<TextBox>(view).Single(textBox => ReferenceEquals(textBox.DataContext, added) &&
                textBox.GetBindingExpression(TextBox.TextProperty)?.ParentBinding.Path.Path == "DurationMillisecondsText");
            var removeButtons = Visuals<Button>(view).Where(button => button.Command == vm.RemoveTriggerConditionCommand).ToArray();
            Check(vm.TriggerConditions.Count == 2 && added.Signal == CaptureSignal.Voltage &&
                addedSignal.SelectedValue is CaptureSignal.Voltage && removeButtons.Length == 2 &&
                removeButtons.All(button => ReferenceEquals(button.CommandParameter, button.DataContext) && button.IsEnabled),
                "adding a condition creates a bound voltage rule with correctly targeted remove commands");

            duration.SetCurrentValue(TextBox.TextProperty, "not-a-duration");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(duration.Text == "not-a-duration" && added.DurationMillisecondsText == "not-a-duration" &&
                !added.IsValid && !vm.CanArmTrigger && !armButton.IsEnabled &&
                armButton.Command?.CanExecute(null) == false && !vm.IsTriggerArmed &&
                vm.TriggerEngine.Configuration.Conditions.Count == 2 &&
                vm.TriggerEngine.Configuration.Conditions[1].DurationMilliseconds == 0,
                "invalid duration remains a draft and blocks arming without replacing the last valid engine configuration");
            duration.SetCurrentValue(TextBox.TextProperty, "250");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(added.IsValid && added.DurationMilliseconds == 250 && vm.CanArmTrigger && armButton.IsEnabled &&
                vm.TriggerEngine.Configuration.Conditions[1].DurationMilliseconds == 250,
                "correcting the duration draft restores a valid, armable rule");

            var saveTask = Field(vm, "_captureRulesSaveTask").GetValue(vm) as Task
                ?? throw new InvalidDataException("trigger rule edits must schedule isolated settings persistence");
            await saveTask;
            var settingsPath = Path.Combine(fixture.Directory.FullName, "settings.json");
            var savedSettings = JsonSerializer.Deserialize<AppSettings>(await File.ReadAllTextAsync(settingsPath));
            Check(savedSettings?.CaptureRules.Conditions.Count == 2 &&
                savedSettings.CaptureRules.Conditions[0].Signal == CaptureSignal.Power &&
                savedSettings.CaptureRules.Conditions[0].Threshold == 12.3 &&
                savedSettings.CaptureRules.Conditions[1].Signal == CaptureSignal.Voltage &&
                savedSettings.CaptureRules.Conditions[1].DurationMilliseconds == 250,
                "valid trigger rules persist to the injected temporary SettingsStore");

            Check(vm.CanArmTrigger && armButton.IsEnabled && armButton.Command?.CanExecute(null) == true &&
                !disarmButton.IsEnabled && session.ControlCalls == 0,
                "listener start is available only after the valid fake-telemetry configuration is saved");
            (armButton.Command ?? throw new InvalidDataException("Missing trigger arm command.")).Execute(null);
            await Until(() => vm.IsTriggerArmed, "listener command did not arm the trigger engine");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!vm.CanEditTriggerConfiguration && !addCondition.IsEnabled &&
                addCondition.Command.CanExecute(null) == false &&
                Visuals<ComboBox>(view).All(combo => !combo.IsEnabled) &&
                Visuals<ParameterEditor>(view).All(editor => !editor.IsEnabled) &&
                Visuals<CheckBox>(view).All(checkBox => !checkBox.IsEnabled) &&
                Visuals<TextBox>(view).All(textBox => !textBox.IsEnabled) &&
                Visuals<Slider>(view).All(slider => !slider.IsEnabled) &&
                removeButtons.All(button => !button.IsEnabled && button.Command?.CanExecute(button.CommandParameter) == false) &&
                disarmButton.IsEnabled && session.ControlCalls == 0,
                "armed listener disables all rule editors while remaining telemetry-only");

            disarmButton.Command!.Execute(null);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!vm.IsTriggerArmed && vm.CanEditTriggerConfiguration && addCondition.IsEnabled &&
                Visuals<ComboBox>(view).All(combo => combo.IsEnabled) &&
                Visuals<ParameterEditor>(view).All(editor => editor.IsEnabled) &&
                Visuals<CheckBox>(view).All(checkBox => checkBox.IsEnabled) &&
                Visuals<TextBox>(view).All(textBox => textBox.IsEnabled) &&
                Visuals<Slider>(view).All(slider => slider.IsEnabled),
                "stopping the listener restores rule editing");

            var triggeredAt = DateTimeOffset.UtcNow;
            var frozenSamples = new[]
            {
                new TelemetrySample(triggeredAt.AddSeconds(-1), 4.25, 0.20, 0.85, 22, 0, 0, false, OperatingMode.Off),
                new TelemetrySample(triggeredAt, 4.50, 0.25, 1.125, 22, 0, 0, false, OperatingMode.Off)
            };
            var frozenCapture = new TelemetryCapture(Guid.NewGuid(), "fake-session", "frozen capture A", triggeredAt, triggeredAt)
            {
                PreTriggerComplete = true,
                PostTriggerComplete = true,
                SourceKind = "simulation",
                Configuration = new CaptureRuleSet(CaptureMatchMode.All,
                    [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 4)], 1, 1, true, false),
                Samples = frozenSamples
            };
            var otherCapture = frozenCapture with
            {
                Id = Guid.NewGuid(),
                Reason = "frozen capture B",
                Samples = [new TelemetrySample(triggeredAt, 18, 0.75, 13.5, 24, 0, 0, false, OperatingMode.Off)]
            };
            vm.TriggerEngine.RestoreCapture(frozenCapture);
            vm.TriggerEngine.RestoreCapture(otherCapture);
            vm.SelectCaptureCommand.Execute(frozenCapture.Id);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);

            var trace = Visuals<CaptureTrace>(view).Single();
            var preview = Visuals<TextBlock>(view).Single(text =>
                text.GetBindingExpression(TextBlock.TextProperty)?.ParentBinding.Path.Path == "TriggerPreview");
            var traceBinding = trace.GetBindingExpression(CaptureTrace.CaptureProperty);
            Check(traceBinding?.ParentBinding.Path.Path == "SelectedTriggerCapture" &&
                ReferenceEquals(vm.SelectedTriggerCapture, frozenCapture) &&
                ReferenceEquals(trace.Capture, frozenCapture) &&
                ReferenceEquals(Field(trace, "_samples").GetValue(trace), frozenSamples) &&
                preview.Text.Contains("frozen capture A", StringComparison.Ordinal) &&
                preview.Text.Contains("2 点", StringComparison.Ordinal),
                "selection preview and trace bind to the selected immutable capture samples");

            var saveCapture = Visuals<Button>(view).Single(button => button.Command == vm.SaveCaptureCommand);
            Check(saveCapture.CommandParameter is Guid saveId && saveId == frozenCapture.Id && saveCapture.IsEnabled &&
                saveCapture.Command!.CanExecute(saveCapture.CommandParameter),
                "save-capture button follows the selected archived capture");
            saveCapture.Command!.Execute(saveCapture.CommandParameter);
            await Until(() => vm.TriggerEngine.Find(frozenCapture.Id)?.CsvFileName is not null,
                "selected capture was not saved to the temporary capture store");
            var savedCapture = vm.TriggerEngine.Find(frozenCapture.Id)!;
            var csvPath = Path.Combine(captureStore!.DirectoryPath, savedCapture.CsvFileName!);
            Check(Path.GetFileName(savedCapture.CsvFileName) == savedCapture.CsvFileName &&
                File.Exists(csvPath) && File.Exists(Path.ChangeExtension(csvPath, ".json")),
                "capture CSV and metadata are persisted only beneath the temporary capture directory");

            session.Publish(new TelemetrySample(triggeredAt.AddSeconds(1), 29, 9, 261, 40, 0, 0, true, OperatingMode.Cv));
            var archiveList = Visuals<ListBox>(view).Single();
            archiveList.SetCurrentValue(ListBox.SelectedItemProperty, otherCapture);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(ReferenceEquals(vm.SelectedTriggerCapture, otherCapture) &&
                ReferenceEquals(trace.Capture, otherCapture) &&
                ReferenceEquals(Field(trace, "_samples").GetValue(trace), otherCapture.Samples) &&
                trace.Capture.Samples.Length == 1 && preview.Text.Contains("frozen capture B", StringComparison.Ordinal) &&
                session.ControlCalls == 0,
                "new live telemetry does not replace or mutate another selected archived preview");

            (armButton.Command ?? throw new InvalidDataException("Missing trigger arm command.")).Execute(null);
            await Until(() => vm.IsTriggerArmed, "listener did not re-arm before fake-session switching");
            var simulationToken = Field(vm, "_triggerSessionToken").GetValue(vm) as string;
            Check(!string.IsNullOrWhiteSpace(simulationToken) && session.ControlCalls == 0,
                "armed simulated acquisition owns a nonempty session token and issued no control calls");
            await (Task)typeof(MainViewModel).GetMethod("RemoveCurrentSessionAsync", Private)!.Invoke(vm, null)!;
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(vm.TelemetrySource is null && !vm.IsTriggerArmed && !vm.CanArmTrigger &&
                Field(vm, "_triggerSessionToken").GetValue(vm) is null && session.ControlCalls == 0,
                "removing the fake simulation ends its acquisition and clears the old trigger token");

            // Never connect this BLE object. Seed only the in-memory fields used by the listener gate.
            fakeBleLifetime = new CancellationTokenSource();
            fakeBle = new BleSession(0);
            var fakeBleMeter = new TelemetrySample(DateTimeOffset.UtcNow, 0, 0, 0, 25, 0, 0, false, OperatingMode.Off);
            var fakeBleReply = new Dp200Reply(0x04, null, [fakeBleMeter], false)
            {
                Meter = fakeBleMeter,
                SetMillivolts = 24000,
                SetMilliamps = 500,
                MaxMillivolts = 30000
            };
            Put(fakeBle, "_info", new DeviceInfo("DP200", "synthetic", "synthetic", "PANEL-TRIGGER", "BLE"));
            Put(fakeBle, "_isConnected", true);
            Put(fakeBle, "_rawWriteUnlocked", true);
            Put(fakeBle, "_measurement", fakeBleLifetime);
            Put(fakeBle, "_latestReply", fakeBleReply);
            Put(fakeBle, "_hasTelemetry", true);
            typeof(MainViewModel).GetMethod("AttachSession", Private)!.Invoke(vm, [fakeBle]);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            var fakeBleToken = Field(vm, "_triggerSessionToken").GetValue(vm) as string;
            Check(ReferenceEquals(vm.TelemetrySource, fakeBle) && !vm.IsSimulated && !vm.CanControl &&
                fakeBle.CanEditOutput && vm.CanArmTrigger && armButton.IsEnabled &&
                !string.IsNullOrWhiteSpace(fakeBleToken) && fakeBleToken != simulationToken && session.ControlCalls == 0,
                "session switch uses a never-connected synthetic BleSession with a fresh token and no device controls");
            (armButton.Command ?? throw new InvalidDataException("Missing trigger arm command.")).Execute(null);
            await Until(() => vm.IsTriggerArmed, "listener did not arm on the synthetic BLE telemetry session");
            Check((string?)Field(vm.TriggerEngine, "_sourceKind").GetValue(vm.TriggerEngine) == "hardware" &&
                !vm.CanEditTriggerConfiguration && session.ControlCalls == 0,
                "fake BLE listener freezes hardware source kind without starting a measurement loop or control write");
            disarmButton.Command!.Execute(null);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
            Check(!vm.IsTriggerArmed && vm.CanEditTriggerConfiguration,
                "stopping the fake BLE listener restores rule editing");

            Console.WriteLine("PASS: trigger-page bindings, safe disabled states, invalid duration gating, isolated persistence, preview selection, and simulated/fake-BLE session switching");
        }
        finally
        {
            if (fakeBle is not null) Put(fakeBle, "_measurement", null);
            fakeBleLifetime?.Dispose();
            host.Close();
        }

        async Task Until(Func<bool> condition, string message)
        {
            var deadline = DateTimeOffset.UtcNow.AddSeconds(3);
            while (!condition() && DateTimeOffset.UtcNow < deadline)
                await Task.Delay(10);
            Check(condition(), message);
        }
    }

    private sealed class FakeTelemetrySession : IDeviceSession
    {
        private bool _connected = true;
        public event Action<TelemetrySample>? TelemetryReceived;
        public event Action<string, string>? LogMessage { add { } remove { } }
        public event Action? StateChanged;
        public event Action<RawFrameRecord>? RawFrame { add { } remove { } }
        public string DisplayName => "PanelCheck fake telemetry";
        public DeviceInfo Info { get; } = new("Fake telemetry", "--", "--", "--", "PanelCheck");
        public bool IsSimulated => true;
        public bool IsConnected => _connected;
        public bool CanControl => false;
        public bool HasTelemetry => true;
        public bool OutputEnabled => false;
        public double VoltageSetpoint => 0;
        public double CurrentSetpoint => 0;
        public ProtectionLimits Limits { get; } = new(30, 10, 300);
        public OperatingMode Mode => OperatingMode.Off;
        public string? FaultText => null;
        public string StatusText => "PanelCheck fake telemetry";
        public int ControlCalls { get; private set; }

        public Task ConnectAsync(CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            _connected = true;
            StateChanged?.Invoke();
            return Task.CompletedTask;
        }

        public Task DisconnectAsync()
        {
            _connected = false;
            StateChanged?.Invoke();
            return Task.CompletedTask;
        }

        public Task SetOutputAsync(bool enabled, CancellationToken cancellationToken = default) => RejectControl();
        public Task SetVoltageAsync(double volts, CancellationToken cancellationToken = default) => RejectControl();
        public Task SetCurrentAsync(double amps, CancellationToken cancellationToken = default) => RejectControl();
        public Task SetLimitsAsync(ProtectionLimits limits, CancellationToken cancellationToken = default) => RejectControl();
        public Task SendRawAsync(ReadOnlyMemory<byte> frame, CancellationToken cancellationToken = default) => RejectControl();
        public ValueTask DisposeAsync() { _connected = false; return ValueTask.CompletedTask; }
        public void Publish(TelemetrySample sample) => TelemetryReceived?.Invoke(sample);

        private Task RejectControl()
        {
            ControlCalls++;
            return Task.FromException(new InvalidOperationException("PanelCheck fake session refuses device control."));
        }
    }
}
