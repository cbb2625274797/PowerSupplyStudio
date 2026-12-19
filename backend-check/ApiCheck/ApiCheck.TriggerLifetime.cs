using System.Collections.Concurrent;
using System.IO;
using System.Threading.Channels;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;
using PowerSupplyStudio.Storage;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    private static async Task TriggerLifetimeChecks(string directory)
    {
        var root = Path.Combine(directory, "trigger-lifetime-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            await TriggerLifetimeDrainChecks(Path.Combine(root, "slow-store"));
            await TriggerLifetimeFailureChecks(Path.Combine(root, "failed-store"));
            await TriggerLifetimeSettingsChecks(Path.Combine(root, "settings"));
            await TriggerLifetimeStatusChecks(Path.Combine(root, "status"));
            TriggerLifetimeEditorChecks();
            Pass("trigger lifetime: bounded ID-only autosave, saturated shutdown drain, no automatic I/O retry, initialization-safe settings and status observation");
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static CaptureRuleSet TriggerLifetimeRules(bool autoSave = true) => new(
        CaptureMatchMode.All, [new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 1)],
        0, 0, true, autoSave);

    private static TelemetrySample TriggerLifetimeSample(DateTimeOffset at, bool outputOn = true) =>
        new(at, 5, 1, 5, 25, 0, 0, outputOn, outputOn ? OperatingMode.Cv : OperatingMode.Off);

    private static Guid EmitTriggerLifetimeCapture(MainViewModel vm, DateTimeOffset at)
    {
        vm.TriggerEngine.Arm(vm.Ring, "offline-lifetime", sourceKind: "simulation");
        var sample = TriggerLifetimeSample(at);
        vm.Ring.Add(sample);
        vm.ObserveTriggerSample(sample);
        Check(!vm.TriggerEngine.IsCapturing && !vm.TriggerEngine.IsArmed, "instant offline capture completes");
        var capture = vm.TriggerEngine.Captures[0];
        Check(capture.TriggeredAt == at, "offline capture is driven by the supplied sample timestamp");
        return capture.Id;
    }

    private static async Task TriggerLifetimeDrainChecks(string directory)
    {
        var started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var saved = new ConcurrentDictionary<Guid, TelemetryCapture>();
        var attempts = new ConcurrentDictionary<Guid, int>();
        var discovery = new FakeDiscovery();
        var vm = new MainViewModel(new SettingsStore(directory), () => discovery, async (capture, token) =>
        {
            attempts.AddOrUpdate(capture.Id, 1, (_, count) => count + 1);
            started.TrySetResult(true);
            await release.Task.WaitAsync(token).ConfigureAwait(false);
            saved[capture.Id] = capture;
            return $"{capture.Id:N}.{(capture.Samples.Length == 0 ? "json" : "csv")}";
        });
        try
        {
            await vm.InitializeAsync();
            Put(vm, "_triggerSessionToken", "offline-lifetime");
            var rules = TriggerLifetimeRules();
            vm.TriggerEngine.Configure(rules);
            var at = DateTimeOffset.UtcNow;
            var first = EmitTriggerLifetimeCapture(vm, at);
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            for (var index = 1; index <= 40; index++)
                EmitTriggerLifetimeCapture(vm, at.AddMilliseconds(index * 10));

            var queue = (Channel<Guid>)Field(vm, "_captureSaveQueue").GetValue(vm)!;
            var pending = (HashSet<Guid>)Field(vm, "_pendingCaptureSaves").GetValue(vm)!;
            var queued = (HashSet<Guid>)Field(vm, "_queuedCaptureSaves").GetValue(vm)!;
            var gate = Field(vm, "_captureSaveGate").GetValue(vm)!;
            lock (gate)
            {
                Check(queue.Reader.Count == 4, "slow storage saturates the four-ID primary queue");
                Check(pending.Count is > 0 and <= TelemetryTriggerEngine.MaximumRetainedCaptures,
                    "overflow is a bounded set of retained IDs, not sample arrays");
                Check(pending.All(id => vm.TriggerEngine.Find(id) is not null), "evicted IDs leave the pending set");
                Check(queued.Count <= 5, "only four queued IDs plus one active save are tracked");
            }
            Check(vm.TriggerEngine.Captures.Count == 32, "engine retention bounds a long burst of captures");
            foreach (var capture in vm.TriggerEngine.Captures)
            {
                Call(vm, "QueueCaptureAutoSave", capture);
                Call(vm, "QueueCaptureAutoSave", capture);
            }

            // Restore does not raise AutoSaveRequested. Shutdown must reconcile it.
            var supplemental = new TelemetryCapture(Guid.NewGuid(), "offline-lifetime", "retained unsaved event", at, at)
            {
                SourceKind = "simulation", Configuration = rules,
                PreTriggerComplete = true, PostTriggerComplete = true
            };
            vm.TriggerEngine.RestoreCapture(supplemental);
            var manualOnly = supplemental with { Id = Guid.NewGuid(), Configuration = rules with { AutoSave = false } };
            var alreadySaved = supplemental with { Id = Guid.NewGuid(), CsvFileName = "already-saved.json" };
            vm.TriggerEngine.RestoreCapture(manualOnly);
            vm.TriggerEngine.RestoreCapture(alreadySaved);

            vm.TriggerEngine.Configure(rules with { PostTriggerSeconds = 10 });
            vm.TriggerEngine.Arm(vm.Ring, "offline-lifetime", sourceKind: "simulation");
            var lastSample = TriggerLifetimeSample(at.AddMilliseconds(410));
            vm.Ring.Add(lastSample);
            vm.ObserveTriggerSample(lastSample);
            Check(vm.TriggerEngine.IsCapturing, "post-window capture remains active before shutdown");

            var disposing = vm.DisposeAsync().AsTask();
            var closing = vm.TriggerEngine.Captures[0];
            Check(!closing.PostTriggerComplete && closing.IncompleteReason is not null,
                "shutdown Disarm publishes a new partial capture before queue completion");
            var expected = vm.TriggerEngine.Captures
                .Where(capture => capture.Configuration.AutoSave && capture.CsvFileName is null)
                .Select(capture => capture.Id).ToHashSet();
            Check(expected.Contains(closing.Id) && expected.Contains(supplemental.Id),
                "shutdown includes the newly disarmed and previously unscheduled captures");
            Check(!disposing.IsCompleted, "shutdown asynchronously waits for the blocked save");
            lock (gate)
                Check(pending.Count <= 32, "shutdown reconciliation keeps the pending set bounded");

            release.TrySetResult(true);
            await disposing.WaitAsync(TimeSpan.FromSeconds(10));
            expected.Add(first); // A single in-flight record can outlive engine retention.
            Check(saved.Keys.ToHashSet().SetEquals(expected), "drain saves every retained autosave record exactly once");
            Check(attempts.Values.All(count => count == 1), "duplicate autosave requests do not double-write");
            Check(!saved.ContainsKey(manualOnly.Id) && !saved.ContainsKey(alreadySaved.Id),
                "shutdown skips manual-only and already-saved records");
            Check(saved[supplemental.Id].Samples.Length == 0 && saved.ContainsKey(closing.Id),
                "metadata-only events and closing partial captures reach the injected store");
            Check(queue.Reader.Completion.IsCompletedSuccessfully && pending.Count == 0 && queued.Count == 0,
                "writer completes only after all deferred IDs are promoted and drained");
            Check(vm.TriggerEngine.Captures.Where(capture => capture.Configuration.AutoSave)
                .All(capture => capture.CsvFileName is not null), "retained saved captures receive their visible filenames");
            Check(!Directory.Exists(Path.Combine(directory, "captures")), "injected capture storage never writes a real capture archive");
            Check(discovery.Starts == 0, "lifetime checks never start BLE discovery");
        }
        finally
        {
            release.TrySetResult(true);
            await vm.DisposeAsync();
        }
    }

    private static async Task TriggerLifetimeFailureChecks(string directory)
    {
        var attempts = 0;
        var vm = new MainViewModel(new SettingsStore(directory), () => new FakeDiscovery(), (_, _) =>
        {
            Interlocked.Increment(ref attempts);
            return Task.FromException<string>(new IOException("offline injected storage failure"));
        });
        try
        {
            await vm.InitializeAsync();
            Put(vm, "_triggerSessionToken", "offline-lifetime");
            vm.TriggerEngine.Configure(TriggerLifetimeRules());
            var id = EmitTriggerLifetimeCapture(vm, DateTimeOffset.UtcNow);
            var failed = (HashSet<Guid>)Field(vm, "_failedCaptureSaves").GetValue(vm)!;
            var gate = Field(vm, "_captureSaveGate").GetValue(vm)!;
            await Eventually(() => { lock (gate) return failed.Contains(id); }, "failed capture is retained for manual save");
            Call(vm, "QueueCaptureAutoSave", vm.TriggerEngine.Find(id)!);
            Call(vm, "QueueCaptureAutoSave", vm.TriggerEngine.Find(id)!);
            await vm.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            Check(Volatile.Read(ref attempts) == 1, "I/O failure is not retried by duplicate requests or shutdown reconciliation");
            Check(vm.TriggerEngine.Find(id)?.CsvFileName is null && vm.TriggerSaveError is not null,
                "failed save stays visible in memory without a fabricated saved filename");
        }
        finally
        {
            await vm.DisposeAsync();
        }
    }

    private static async Task TriggerLifetimeSettingsChecks(string directory)
    {
        var store = new SettingsStore(directory);
        var settingsPath = Path.Combine(directory, "settings.json");
        var original = AppSettings.CreateDefault() with { VoltageSetpoint = 17.375, CurrentSetpoint = 2.25 };
        original.Presets[0] = new PresetSettings("offline non-default", 12.125, 3.25, true);
        await store.SaveAsync(original);
        var originalBytes = await File.ReadAllBytesAsync(settingsPath);

        var blocked = new TaskCompletionSource<SettingsLoadResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var vm = new MainViewModel(store, () => new FakeDiscovery(),
            loadSettingsAsync: token => blocked.Task.WaitAsync(token));
        try
        {
            var initializing = vm.InitializeAsync();
            Check(!initializing.IsCompleted, "injected settings load remains pending before shutdown");
            await vm.DisposeAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            await initializing;
            Check((await File.ReadAllBytesAsync(settingsPath)).SequenceEqual(originalBytes),
                "rapid Dispose before settings apply preserves the old non-default file byte-for-byte");
            Check((int)Field(vm, "_settingsApplied").GetValue(vm)! == 0, "cancelled initialization never marks settings applied");
            Check(Field(vm, "_uiTimer").GetValue(vm) is null, "cancelled initialization cannot recreate a timer after shutdown");
        }
        finally
        {
            await vm.DisposeAsync();
        }

        // SettingsStore reports read/parse errors by returning defaults plus Warning.
        foreach (var throwOnLoad in new[] { false, true })
        {
            var failed = new MainViewModel(store, () => new FakeDiscovery(), loadSettingsAsync: _ => throwOnLoad
                ? Task.FromException<SettingsLoadResult>(new IOException("offline settings read failure"))
                : Task.FromResult(new SettingsLoadResult(AppSettings.CreateDefault(), "offline settings fallback")));
            try
            {
                await failed.InitializeAsync();
                await failed.DisposeAsync();
                Check((await File.ReadAllBytesAsync(settingsPath)).SequenceEqual(originalBytes),
                    "failed/fallback initialization must not authorize default settings overwrite");
            }
            finally
            {
                await failed.DisposeAsync();
            }
        }

        var explicitLoad = new TaskCompletionSource<SettingsLoadResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var explicitVm = new MainViewModel(store, () => new FakeDiscovery(),
            loadSettingsAsync: token => explicitLoad.Task.WaitAsync(token));
        try
        {
            var initializing = explicitVm.InitializeAsync();
            explicitVm.VoltageSetpoint = 11.75;
            await (Task)Call(explicitVm, "SaveCurrentSettingsSafelyAsync", true)!;
            Check((await store.LoadAsync()).Settings.VoltageSetpoint == 11.75, "explicit user save works before initialization completes");
            explicitVm.VoltageSetpoint = 13.75;
            await explicitVm.DisposeAsync();
            await initializing;
            Check((await store.LoadAsync()).Settings.VoltageSetpoint == 13.75,
                "explicit save intent permits the final snapshot even when initialization is cancelled");
        }
        finally
        {
            await explicitVm.DisposeAsync();
        }

        await store.SaveAsync(original);
        var initialized = new MainViewModel(store, () => new FakeDiscovery());
        try
        {
            await initialized.InitializeAsync();
            Check(initialized.VoltageSetpoint == original.VoltageSetpoint, "successful initialization applies the stored settings");
            initialized.VoltageSetpoint = 9.875;
            await initialized.DisposeAsync();
            var reloaded = (await store.LoadAsync()).Settings;
            Check(reloaded.VoltageSetpoint == 9.875 && reloaded.CurrentSetpoint == original.CurrentSetpoint
                && reloaded.Presets[0] == original.Presets[0], "successful settings apply still permits normal shutdown persistence");
        }
        finally
        {
            await initialized.DisposeAsync();
        }
    }

    private static async Task TriggerLifetimeStatusChecks(string directory)
    {
        var vm = new MainViewModel(new SettingsStore(directory), () => new FakeDiscovery());
        try
        {
            await vm.InitializeAsync();
            Put(vm, "_triggerSessionToken", "offline-lifetime");
            var at = DateTimeOffset.UtcNow;
            vm.Ring.Add(TriggerLifetimeSample(at, outputOn: false));
            vm.TriggerEngine.Configure(new CaptureRuleSet(CaptureMatchMode.All,
                [new CaptureCondition(CaptureSignal.Output, CaptureComparison.Equal, 1)], 0, 0, true, false));
            vm.TriggerEngine.Arm(vm.Ring, "offline-lifetime", sourceKind: "simulation");
            var history = TriggerLifetimeSample(at.AddMilliseconds(10));
            vm.Ring.Add(history);
            vm.ObserveTriggerSample(history, observeStatus: false);
            Check(vm.TriggerEngine.Captures.Count == 0 && vm.TriggerEngine.IsArmed,
                "historical waveform values do not backfill response-time output status");
            var live = TriggerLifetimeSample(at.AddMilliseconds(20));
            vm.Ring.Add(live);
            vm.ObserveTriggerSample(live);
            Check(vm.TriggerEngine.Captures.Count == 1 && vm.TriggerEngine.Captures[0].TriggeredAt == live.Timestamp,
                "default/offline sample observation still evaluates live status");

            vm.TriggerEngine.Configure(TriggerLifetimeRules(autoSave: false));
            vm.TriggerEngine.Arm(vm.Ring, "offline-lifetime", sourceKind: "simulation");
            var numeric = TriggerLifetimeSample(at.AddMilliseconds(30));
            vm.Ring.Add(numeric);
            vm.ObserveTriggerSample(numeric, observeStatus: false);
            Check(vm.TriggerEngine.Captures.Count == 2, "disabling status observation does not disable numeric waveform triggers");
        }
        finally
        {
            await vm.DisposeAsync();
        }
    }

    private static void TriggerLifetimeEditorChecks()
    {
        var editor = new MainViewModel.CaptureConditionEditor(
            new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 0.5, DurationMilliseconds: 100), () => { });
        var properties = new HashSet<string?>();
        editor.PropertyChanged += (_, args) => properties.Add(args.PropertyName);
        editor.Signal = CaptureSignal.ConnectionLoss;
        Check(!editor.AllowDuration && editor.DurationMillisecondsText == "0" && editor.ToModel().DurationMilliseconds == 0,
            "connection loss is instantaneous and clears duration confirmation");
        Check(properties.Contains(nameof(editor.AllowDuration)) && properties.Contains(nameof(editor.DurationMillisecondsText)),
            "signal changes notify duration availability and its cleared text");
        editor.Signal = CaptureSignal.Voltage;
        Check(editor.AllowDuration && editor.DurationMillisecondsText == "0", "switching back does not resurrect an old duration");
    }
}
