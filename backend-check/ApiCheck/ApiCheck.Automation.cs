using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Reflection;
using System.Text.Json;
using System.Windows.Input;
using PowerSupplyStudio.Automation;
using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

internal static partial class Program
{
    private static async Task AutomationTimingChecks()
    {
        const long frequency = TimeSpan.TicksPerSecond;
        long now = 0;
        var delays = new List<TimeSpan>();
        Task Advance(TimeSpan delay, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            delays.Add(delay);
            now += delay.Ticks;
            return Task.CompletedTask;
        }
        Task WaitFromNow(TimeSpan duration, Func<TimeSpan, CancellationToken, Task>? update = null,
            CancellationToken cancellationToken = default, Action? checkHealth = null) =>
            AutomationDwell.WaitFromNowAsync(duration, frequency, () => now, Advance,
                checkHealth ?? (() => { }), update, cancellationToken);

        Check(AutomationDwell.GetDeadline(123, TimeSpan.FromMilliseconds(10), frequency) == 100_123,
            "10 ms dwell maps to monotonic ticks at a nonzero origin");
        await WaitFromNow(TimeSpan.Zero);
        Check(now == 0 && delays.Count == 0, "zero dwell schedules no delay");
        await WaitFromNow(TimeSpan.FromMilliseconds(10));
        Check(now == 100_000 && delays.SequenceEqual([TimeSpan.FromMilliseconds(10)]),
            "short dwell waits only its remaining monotonic duration");

        now = 0;
        delays.Clear();
        await WaitFromNow(TimeSpan.FromSeconds(1), (_, _) => Task.CompletedTask);
        Check(now == frequency && delays.Count == 10 && delays.Sum(delay => delay.Ticks) == frequency,
            "one-second dwell uses an absolute monotonic deadline and 100 ms health-check slices");

        now = 0;
        delays.Clear();
        long commandStartedAt = now;
        long sequenceDeadline = AutomationDwell.GetDeadline(commandStartedAt, TimeSpan.FromSeconds(1), frequency);
        now += TimeSpan.FromMilliseconds(215).Ticks; // Synthetic ACK/readback latency; no hardware is involved.
        long transactionCompletedAt = now;
        now += TimeSpan.FromMilliseconds(25).Ticks; // ReportPoint observers run synchronously before the dwell wait.
        var reportReturnedAt = now;
        await AutomationDwell.WaitUntilAsync(sequenceDeadline, frequency, () => now, Advance,
            () => { }, null, CancellationToken.None);
        long nextStepStartedAt = now;
        Check(transactionCompletedAt == TimeSpan.FromMilliseconds(215).Ticks
            && sequenceDeadline == frequency
            && nextStepStartedAt == sequenceDeadline
            && nextStepStartedAt - commandStartedAt == frequency
            && delays.Sum(delay => delay.Ticks) == frequency - reportReturnedAt,
            "sequence start-to-start dwell includes ACK/readback and ReportPoint latency, waiting only until the command-start deadline");

        now = 0;
        delays.Clear();
        await WaitFromNow(TimeSpan.FromMilliseconds(250), (_, _) =>
        {
            now += TimeSpan.FromMilliseconds(240).Ticks;
            return Task.CompletedTask;
        });
        Check(now == TimeSpan.FromMilliseconds(250).Ticks && delays.SequenceEqual([TimeSpan.FromMilliseconds(10)]),
            "UI time is deducted from remaining time before requesting the final sleep");

        now = 0;
        delays.Clear();
        await WaitFromNow(TimeSpan.FromMilliseconds(500), (_, _) =>
        {
            now += TimeSpan.FromMilliseconds(600).Ticks;
            return Task.CompletedTask;
        });
        Check(now == TimeSpan.FromMilliseconds(600).Ticks && delays.Count == 0,
            "600 ms UI stall on a 500 ms dwell does not append the legacy stale 100 ms sleep");

        now = 0;
        delays.Clear();
        await AutomationDwell.WaitFromNowAsync(TimeSpan.FromMilliseconds(10), frequency, () => now,
            (delay, token) =>
            {
                token.ThrowIfCancellationRequested();
                delays.Add(delay);
                now += delay.Ticks + TimeSpan.FromMilliseconds(7).Ticks;
                return Task.CompletedTask;
            }, () => { }, null, CancellationToken.None);
        Check(now == TimeSpan.FromMilliseconds(17).Ticks && delays.Count == 1,
            "scheduler overshoot is not followed by a compensating extra delay");

        now = 0;
        delays.Clear();
        long shortCommandDeadline = AutomationDwell.GetDeadline(now, TimeSpan.FromMilliseconds(10), frequency);
        now += TimeSpan.FromMilliseconds(17).Ticks; // Synthetic target transaction finished after its 10 ms interval.
        await AutomationDwell.WaitUntilAsync(shortCommandDeadline, frequency, () => now, Advance,
            () => { }, null, CancellationToken.None);
        Check(now == TimeSpan.FromMilliseconds(17).Ticks && delays.Count == 0,
            "a 10 ms sequence interval already exceeded by its target transaction adds no compensating wait");

        now = 0;
        delays.Clear();
        using var cancellation = new CancellationTokenSource();
        bool observedCancellation = false;
        try
        {
            await WaitFromNow(TimeSpan.FromSeconds(1), (_, _) =>
            {
                cancellation.Cancel();
                return Task.CompletedTask;
            }, cancellation.Token);
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            observedCancellation = true;
        }
        Check(observedCancellation && delays.Count == 0, "UI cancellation is observed before another sleep");

        using var pendingUiCancellation = new CancellationTokenSource();
        bool pendingUiUpdateStarted = false, pendingUiCancellationObserved = false;
        Task pendingUiWait = WaitFromNow(TimeSpan.FromSeconds(1), (_, token) =>
        {
            pendingUiUpdateStarted = true;
            return Task.Delay(Timeout.InfiniteTimeSpan, token);
        }, pendingUiCancellation.Token);
        Check(pendingUiUpdateStarted && !pendingUiWait.IsCompleted,
            "countdown update can remain in flight while dwell is waiting");
        pendingUiCancellation.Cancel();
        try
        {
            await pendingUiWait;
        }
        catch (OperationCanceledException) when (pendingUiCancellation.IsCancellationRequested)
        {
            pendingUiCancellationObserved = true;
        }
        Check(pendingUiCancellationObserved && delays.Count == 0,
            "cancellation interrupts a pending countdown update before another sleep");

        bool unhealthy = false, observedFault = false;
        try
        {
            await WaitFromNow(TimeSpan.FromSeconds(1), (_, _) =>
            {
                unhealthy = true;
                return Task.CompletedTask;
            }, checkHealth: () =>
            {
                if (unhealthy) throw new InvalidOperationException("synthetic session fault");
            });
        }
        catch (InvalidOperationException exception) when (exception.Message == "synthetic session fault")
        {
            observedFault = true;
        }
        Check(observedFault && delays.Count == 0, "session health is rechecked immediately after UI dispatch");
        Pass("deterministic monotonic dwell deadlines, command-start anchoring, UI-stall correction and cancellation");
    }

    private static object? SequenceProperty(object target, string name) =>
        target.GetType().GetProperty(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic)
            ?.GetValue(target);

    private static object[] SequenceItems(object target, string name) =>
        ((System.Collections.IEnumerable)(SequenceProperty(target, name)
            ?? throw new InvalidDataException($"Missing sequence property {name}."))).Cast<object>().ToArray();

    private static async Task SequenceSerializationChecks()
    {
        var deserialize = typeof(SequenceProgram).GetMethod("DeserializeSequence", Private | BindingFlags.Static)
            ?? throw new MissingMethodException(typeof(SequenceProgram).FullName, "DeserializeSequence");
        object Deserialize(string json)
        {
            try
            {
                return deserialize.Invoke(null, [json])
                    ?? throw new InvalidDataException("Sequence deserializer returned null.");
            }
            catch (TargetInvocationException exception) when (exception.InnerException is { } inner)
            {
                throw inner;
            }
        }

        const string legacyJson = """
            {
              "Loop": true,
              "LoopCount": 3,
              "OutputOffAtEnd": false,
              "Steps": [
                { "Name": "legacy voltage", "Voltage": 5.5, "Current": null, "Output": true, "DwellSeconds": 0.25 },
                { "Name": "legacy hold", "Voltage": null, "Current": 0.3, "Output": null, "DwellSeconds": 1 }
              ]
            }
            """;
        var legacy = Deserialize(legacyJson);
        var legacyGroups = SequenceItems(legacy, "Groups");
        Check(legacyGroups.Length == 1 && (string?)SequenceProperty(legacyGroups[0], "Name") == "分组"
            && (int)SequenceProperty(legacyGroups[0], "RepeatCount")! == 1,
            "unversioned flat Steps migrate to one default group with repeat count one");
        var legacySteps = SequenceItems(legacyGroups[0], "Steps");
        Check(legacySteps.Length == 2
            && (string?)SequenceProperty(legacySteps[0], "Name") == "legacy voltage"
            && (double?)SequenceProperty(legacySteps[0], "Voltage") == 5.5
            && SequenceProperty(legacySteps[0], "Current") is null
            && (bool?)SequenceProperty(legacySteps[0], "Output") == true
            && (double)SequenceProperty(legacySteps[0], "DwellSeconds")! == 0.25
            && (string?)SequenceProperty(legacySteps[1], "Name") == "legacy hold"
            && SequenceProperty(legacySteps[1], "Voltage") is null
            && (double?)SequenceProperty(legacySteps[1], "Current") == 0.3
            && SequenceProperty(legacySteps[1], "Output") is null
            && (double)SequenceProperty(legacySteps[1], "DwellSeconds")! == 1,
            "legacy migration preserves every authored step field including nullable values");
        Check((bool)SequenceProperty(legacy, "Loop")! && (int)SequenceProperty(legacy, "LoopCount")! == 3
            && !(bool)SequenceProperty(legacy, "OutputOffAtEnd")!,
            "legacy migration preserves global loop, loop count and output-off policy");

        bool Rejected(string json)
        {
            try { _ = Deserialize(json); return false; }
            catch (InvalidDataException) { return true; }
        }
        Check(Rejected("""{"Version":3,"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,"Groups":[]}"""),
            "unknown sequence versions are rejected");
        Check(Rejected("""{"Version":2,"Loop":false,"LoopCount":1,"OutputOffAtEnd":true,"Groups":[],"Steps":[]}"""),
            "version 2 documents containing both Groups and legacy Steps are rejected");

        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PowerSupplyStudio");
        Directory.CreateDirectory(root);
        var path = Path.Combine(root, $"sequence-regression-{Guid.NewGuid():N}.json");
        Check(!File.Exists(path), "GUID-named sequence round-trip file does not exist before use");
        bool saveStarted = false;
        try
        {
            var source = new SequenceProgram();
            Check(!source.OutputOffAtEnd,
                "new sequence leaves the end-of-run output state unchanged by default");
            source.Groups.Clear();
            var warmup = new OutputSequenceGroup { Name = "Warm-up", RepeatCount = 2 };
            warmup.Steps.Add(new SequenceStep
            {
                Name = "set voltage and current", Voltage = 3.3, Current = 0.5, Output = true, DwellSeconds = 0.25
            });
            warmup.Steps.Add(new SequenceStep
            {
                Name = "inherit voltage", Voltage = null, Current = 0.75, Output = null, DwellSeconds = 1.5
            });
            var shutdown = new OutputSequenceGroup { Name = "Shutdown", RepeatCount = 3 };
            shutdown.Steps.Add(new SequenceStep
            {
                Name = "turn output off", Voltage = null, Current = null, Output = false, DwellSeconds = 0
            });
            source.Groups.Add(warmup);
            source.Groups.Add(shutdown);
            source.Loop = true;
            source.LoopCount = 4;
            source.OutputOffAtEnd = false;

            var save = typeof(SequenceProgram).GetMethod("SaveAsync", Private)
                ?? throw new MissingMethodException(typeof(SequenceProgram).FullName, "SaveAsync");
            var saveTask = save.Invoke(source, [path]) as Task
                ?? throw new InvalidDataException("Sequence SaveAsync did not return a Task.");
            saveStarted = true;
            await saveTask;

            using (var document = JsonDocument.Parse(await File.ReadAllTextAsync(path)))
            {
                var jsonRoot = document.RootElement;
                Check(jsonRoot.GetProperty("Version").GetInt32() == 2
                    && jsonRoot.GetProperty("Groups").GetArrayLength() == 2
                    && !jsonRoot.TryGetProperty("Steps", out _),
                    "SaveAsync writes the version 2 grouped schema, not the legacy flat schema");
            }

            var restored = new SequenceProgram();
            var load = typeof(SequenceProgram).GetMethod("LoadAsync", Private)
                ?? throw new MissingMethodException(typeof(SequenceProgram).FullName, "LoadAsync");
            var loadTask = load.Invoke(restored, [path]) as Task
                ?? throw new InvalidDataException("Sequence LoadAsync did not return a Task.");
            await loadTask;

            Check(restored.Groups.Count == 2
                && restored.Groups[0].Name == "Warm-up" && restored.Groups[0].RepeatCount == 2
                && restored.Groups[1].Name == "Shutdown" && restored.Groups[1].RepeatCount == 3,
                "v2 round-trip preserves group order, names and per-group repeat counts");
            Check(restored.Groups[0].Steps.Count == 2 && restored.Groups[1].Steps.Count == 1
                && restored.Groups[0].Steps[0].Name == "set voltage and current"
                && restored.Groups[0].Steps[0].Voltage == 3.3 && restored.Groups[0].Steps[0].Current == 0.5
                && restored.Groups[0].Steps[0].Output == true && restored.Groups[0].Steps[0].DwellSeconds == 0.25
                && restored.Groups[0].Steps[1].Name == "inherit voltage"
                && restored.Groups[0].Steps[1].Voltage is null && restored.Groups[0].Steps[1].Current == 0.75
                && restored.Groups[0].Steps[1].Output is null && restored.Groups[0].Steps[1].DwellSeconds == 1.5
                && restored.Groups[1].Steps[0].Name == "turn output off"
                && restored.Groups[1].Steps[0].Voltage is null && restored.Groups[1].Steps[0].Current is null
                && restored.Groups[1].Steps[0].Output == false && restored.Groups[1].Steps[0].DwellSeconds == 0,
                "v2 round-trip preserves step order, values, nullable setpoints/output and dwell times");
            Check(restored.Loop && restored.LoopCount == 4 && !restored.OutputOffAtEnd,
                "v2 round-trip preserves global Loop, LoopCount and OutputOffAtEnd");
        }
        finally
        {
            if (saveStarted && File.Exists(path)) File.Delete(path);
        }

        Pass("sequence file regression: legacy flat migration, v2 group/step/global-field round-trip and invalid schema rejection");
    }

    private static async Task AutomationChecks(MainViewModel vm, HttpClient http)
    {
        await SequenceSerializationChecks();
        await (Task)Call(vm, "RemoveCurrentSessionAsync")!;
        var ble = new BleSession(0);
        using var lifetime = new CancellationTokenSource();
        Put(ble, "_isConnected", true);
        Put(ble, "_rawWriteUnlocked", true);
        Put(ble, "_measurement", lifetime);
        Put(ble, "_info", new DeviceInfo("DP200", "synthetic", "synthetic", "SERIAL-AUTOMATION", "BLE"));

        Dp200Reply Reading(int mv = 5000, int ma = 200, bool on = false, byte protection = 0)
        {
            var sample = new TelemetrySample(DateTimeOffset.UtcNow,
                on ? mv / 1000d : 0, on ? ma / 1000d : 0, on ? (double)mv * ma / 1_000_000d : 0,
                25, 0, 0, on, protection != 0 ? OperatingMode.Fault : on ? OperatingMode.Cv : OperatingMode.Off);
            return new Dp200Reply(4, null, [sample], false)
            {
                Meter = sample,
                SetMillivolts = mv,
                SetMilliamps = ma,
                MaxMillivolts = 30000,
                ProtectionCode = protection
            };
        }

        var current = Reading();
        var writes = new List<(bool Output, int Millivolts, int Milliamps)>();
        byte? nextAck = null;
        bool mismatchNext = false, timeoutNext = false;
        int rejectWriteAtCount = -1;

        async Task Publish(Dp200Reply reply)
        {
            current = reply;
            await (Task)Call(ble, "PublishMeasurementAsync", reply, lifetime.Token, null, 0L)!;
        }

        async Task SetReading(int mv, int ma, bool on, byte protection = 0) =>
            await Publish(Reading(mv, ma, on, protection));

        async Task<Dp200Reply> Read()
        {
            var sample = current.Meter!.Value with { Timestamp = DateTimeOffset.UtcNow };
            current = current with { Samples = [sample], Meter = sample };
            await Publish(current);
            return current;
        }

        Task<Dp200Reply> Exchange(byte[] frame)
        {
            Check(frame.Length == 12 && frame[3] == 3 && frame[6] == 0,
                "automation emits one basic-output transaction without clearing capacity");
            bool output = frame[5] != 0;
            int mv = frame[7] | frame[8] << 8;
            int ma = frame[9] | frame[10] << 8;
            writes.Add((output, mv, ma));
            if (timeoutNext) { timeoutNext = false; throw new TimeoutException("synthetic ACK timeout"); }
            if (writes.Count == rejectWriteAtCount)
            {
                rejectWriteAtCount = -1;
                return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = 1 });
            }

            byte ack = nextAck ?? 0;
            nextAck = null;
            bool mismatch = mismatchNext;
            mismatchNext = false;
            if (ack == 0 && !mismatch)
                current = Reading(mv, ma, output, current.ProtectionCode);
            return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = ack });
        }

        async Task PumpEdit(object edit)
        {
            var completion = (TaskCompletionSource<Dp200Reply>)edit.GetType()
                .GetProperty("Completion", Private)!.GetValue(edit)!;
            Dp200Reply? result = null;
            Exception? failure = null;
            try
            {
                var transaction = (Dp200Edit)edit;
                Task<Dp200Reply> operation;
                if (transaction.AllowCombined && ble.TryGetAutomationCachedStatus(out var cached, out var receivedTick)
                    && cached is not null)
                    operation = transaction.ApplyWithCachedPreReadAsync(Exchange, Read, cached, receivedTick, lifetime.Token);
                else
                    operation = transaction.ApplyAsync(Exchange, Read, lifetime.Token);
                result = await operation;
                await Publish(result);
            }
            catch (Exception exception)
            {
                failure = exception is System.Reflection.TargetInvocationException { InnerException: { } inner }
                    ? inner : exception;
            }
            finally
            {
                // Match the production queue's ownership handoff: clear before waking the caller.
                Put(ble, "_edit", null);
            }

            if (failure is null) completion.TrySetResult(result!);
            else completion.TrySetException(failure);
        }

        object? PendingEdit() => Field(ble, "_edit").GetValue(ble);

        async Task PumpToIdle(int milliseconds = 10000)
        {
            var watch = Stopwatch.StartNew();
            while (vm.Automation.IsRunning || PendingEdit() is not null)
            {
                if (watch.ElapsedMilliseconds > milliseconds)
                    throw new TimeoutException("Automation did not become idle while draining the synthetic DP200 queue.");
                if (PendingEdit() is { } edit) await PumpEdit(edit);
                else await Task.Delay(2);
            }
        }

        async Task RunAndPump(ICommand command, string name, int milliseconds = 10000)
        {
            Check(command.CanExecute(null), $"{name} entry is enabled");
            var previousStatus = vm.Automation.StatusText;
            command.Execute(null);
            await Eventually(() => vm.Automation.IsRunning || PendingEdit() is not null
                || vm.Automation.StatusText != previousStatus, $"{name} did not start");
            await PumpToIdle(milliseconds);
        }

        async Task RunUntilFirstWrite(ICommand command, string name)
        {
            Check(command.CanExecute(null), $"{name} entry is enabled");
            int before = writes.Count;
            command.Execute(null);
            await Eventually(() => vm.Automation.IsRunning || PendingEdit() is not null,
                $"{name} did not enter its run state");
            var watch = Stopwatch.StartNew();
            while (writes.Count == before)
            {
                if (watch.Elapsed > TimeSpan.FromSeconds(10))
                    throw new TimeoutException($"{name} did not enqueue its first device edit.");
                if (PendingEdit() is { } edit) await PumpEdit(edit);
                else await Task.Delay(2);
            }
            Check(vm.Automation.IsRunning, $"{name} remains active after its first confirmed write");
        }

        async Task<(int Reads, int Writes, Dp200Reply? Result, Exception? Failure)> CachedEdit(
            Dp200Reply baseline, Dp200Reply cached, long receivedTick, Dp200Reply freshBefore,
            Dp200Reply after, byte ack = 0, int? targetMillivolts = 6000, int? targetMilliamps = 200,
            bool? targetOutput = null)
        {
            var edit = new Dp200Edit(baseline, targetOutput, targetMillivolts, targetMilliamps,
                CancellationToken.None, allowCombined: true);
            bool cacheCanHit = Dp200Edit.IsCachedPreReadFresh(receivedTick, Stopwatch.GetTimestamp())
                && Dp200Edit.ValidCachedAutomationSnapshot(cached)
                && Dp200Edit.ValidCachedAutomationSnapshot(baseline)
                && cached.Meter!.Value.OutputOn == baseline.Meter!.Value.OutputOn
                && cached.SetMillivolts == baseline.SetMillivolts
                && cached.SetMilliamps == baseline.SetMilliamps
                && cached.MaxMillivolts == baseline.MaxMillivolts
                && cached.ProtectionCode == baseline.ProtectionCode;
            int reads = 0, requestWrites = 0;
            Task<Dp200Reply> ReadCachedTest()
            {
                reads++;
                return Task.FromResult(reads == 1 && !cacheCanHit ? freshBefore : after);
            }
            Task<Dp200Reply> ExchangeCachedTest(byte[] frame)
            {
                requestWrites++;
                Check(frame[3] == 3, "cached automation path still sends only BasicOutput");
                return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = ack });
            }

            try
            {
                var result = await edit.ApplyWithCachedPreReadAsync(ExchangeCachedTest, ReadCachedTest,
                    cached, receivedTick, CancellationToken.None);
                return (reads, requestWrites, result, null);
            }
            catch (Exception exception)
            {
                return (reads, requestWrites, null, exception);
            }
        }

        async Task CachedPreReadChecks()
        {
            var baseline = Reading();
            var changed = Reading(6000, 200);
            long now = Stopwatch.GetTimestamp();
            long ttl = (long)Math.Ceiling(Stopwatch.Frequency * 0.050);
            Check(Dp200Edit.IsCachedPreReadFresh(now, now)
                && !Dp200Edit.IsCachedPreReadFresh(now + 1, now)
                && !Dp200Edit.IsCachedPreReadFresh(now - ttl, now),
                "cached pre-read uses strict monotonic age less than 50 ms and rejects future ticks");

            var fresh = await CachedEdit(baseline, baseline, Stopwatch.GetTimestamp(), baseline, changed);
            Check(fresh.Failure is null && fresh.Reads == 1 && fresh.Writes == 1
                && fresh.Result?.SetMillivolts == 6000,
                $"fresh valid automation cache skips only pre-read: exactly BasicOutput ACK plus complete readback (2 bus requests); got reads={fresh.Reads}, writes={fresh.Writes}, failure={fresh.Failure?.Message}, result={fresh.Result?.SetMillivolts}, expected-after={changed.SetMillivolts}/{changed.SetMilliamps}/{changed.Meter?.OutputOn}");

            var stale = await CachedEdit(baseline, baseline, Stopwatch.GetTimestamp() - ttl, baseline, changed);
            Check(stale.Failure is null && stale.Reads == 2 && stale.Writes == 1,
                "stale automation cache falls back to fresh pre-read (3 bus requests)");

            var invalid = baseline with { Meter = baseline.Meter!.Value with { Temperature = double.NaN } };
            var invalidResult = await CachedEdit(baseline, invalid, Stopwatch.GetTimestamp(), baseline, changed);
            Check(invalidResult.Failure is null && invalidResult.Reads == 2 && invalidResult.Writes == 1,
                "invalid cached telemetry falls back to fresh pre-read (3 bus requests)");

            var cacheMismatch = Reading(5100, 200);
            var mismatchResult = await CachedEdit(baseline, cacheMismatch, Stopwatch.GetTimestamp(), baseline, changed);
            Check(mismatchResult.Failure is null && mismatchResult.Reads == 2 && mismatchResult.Writes == 1,
                "cache differing from enqueue baseline is discarded before the fresh pre-read (3 bus requests)");

            var panelChanged = Reading(5100, 200);
            var panelResult = await CachedEdit(baseline, panelChanged, Stopwatch.GetTimestamp(), panelChanged, changed);
            Check(panelResult.Failure is InvalidOperationException && panelResult.Failure.Message.Contains("面板设定已变化")
                && panelResult.Reads == 1 && panelResult.Writes == 0,
                "fresh pre-read detects a changed panel baseline and refuses before any write");

            var negativeAck = await CachedEdit(baseline, baseline, Stopwatch.GetTimestamp(), baseline, changed, ack: 1);
            Check(negativeAck.Failure is InvalidOperationException && negativeAck.Failure.Message.Contains("未确认")
                && negativeAck.Reads == 0 && negativeAck.Writes == 1,
                "negative ACK remains a hard failure and is never retried");

            var wrongReadback = await CachedEdit(baseline, baseline, Stopwatch.GetTimestamp(), baseline, baseline);
            Check(wrongReadback.Failure is InvalidOperationException && wrongReadback.Failure.Message.Contains("回读与指令不一致")
                && wrongReadback.Reads == 1 && wrongReadback.Writes == 1,
                "cached path still requires a complete matching post-write readback");

            var noOp = await CachedEdit(baseline, baseline, Stopwatch.GetTimestamp(), baseline, baseline,
                targetMillivolts: 5000, targetMilliamps: 200, targetOutput: false);
            Check(noOp.Failure is null && noOp.Reads == 0 && noOp.Writes == 0,
                "command-is-no-op remains zero bus requests");

            var protectedOn = Reading(5000, 200, on: true, protection: 8);
            var protectedOff = Reading(5000, 200, on: false, protection: 8);
            Check(Dp200Edit.ValidSettings(protectedOn) && !Dp200Edit.ValidCachedAutomationSnapshot(protectedOn),
                "unknown protection remains valid for legacy off-only checks but cannot authorize a cache hit");
            var rcpProtection = Reading(5000, 200, on: false, protection: 7);
            Check(Dp200Edit.ValidCachedAutomationSnapshot(rcpProtection),
                "RCP protection code 7 is known and must not be treated as an unknown cache-invalid value");
            var offOnly = await CachedEdit(protectedOn, protectedOn, Stopwatch.GetTimestamp(), protectedOn,
                protectedOff, targetMillivolts: null, targetMilliamps: null, targetOutput: false);
            Check(offOnly.Failure is null && offOnly.Reads == 2 && offOnly.Writes == 1
                && offOnly.Result?.Meter?.OutputOn == false && offOnly.Result.ProtectionCode == 8,
                "unknown protection falls back to fresh pre-read while preserving off-only shutdown");

            var manualEdit = new Dp200Edit(baseline, null, 6000, 200, CancellationToken.None, allowCombined: false);
            int manualReads = 0, manualWrites = 0;
            Task<Dp200Reply> ManualRead() => Task.FromResult(++manualReads == 1 ? baseline : changed);
            Task<Dp200Reply> ManualExchange(byte[] _) 
            {
                manualWrites++;
                return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = 0 });
            }
            var manualResult = await manualEdit.ApplyWithCachedPreReadAsync(ManualExchange, ManualRead,
                baseline, Stopwatch.GetTimestamp(), CancellationToken.None);
            Check(!manualEdit.AllowCombined && manualResult.SetMillivolts == 6000
                && manualReads == 2 && manualWrites == 1,
                "allowCombined:false manual edit ignores the supplied fresh cache and still performs a fresh pre-read");

            // Exercise the actual manual queue entry, then drive the worker's non-combined branch offline.
            Put(ble, "_hasTelemetry", true);
            Put(ble, "_latestReply", baseline);
            Put(ble, "_latestReplyReceivedTick", Stopwatch.GetTimestamp());
            var queuedManualCompletion = ble.EditOutputAsync(baseline, null, 6000, 200, lifetime.Token);
            var queuedManual = (Dp200Edit)(PendingEdit()
                ?? throw new InvalidDataException("Manual EditOutputAsync did not queue a DP200 edit."));
            Check(!queuedManual.AllowCombined,
                "manual EditOutputAsync queues a non-combined edit, so the worker must not select automation cache");
            int queuedManualReads = 0, queuedManualWrites = 0;
            Task<Dp200Reply> QueuedManualRead() =>
                Task.FromResult(++queuedManualReads == 1 ? baseline : changed);
            Task<Dp200Reply> QueuedManualExchange(byte[] frame)
            {
                queuedManualWrites++;
                Check(frame[3] == 3, "manual edit emits only BasicOutput");
                return Task.FromResult(new Dp200Reply(3, null, [], false) { AckStatus = 0 });
            }
            var queuedManualResult = await queuedManual.ApplyAsync(QueuedManualExchange, QueuedManualRead, lifetime.Token);
            Put(ble, "_edit", null);
            queuedManual.Completion.TrySetResult(queuedManualResult);
            var completedQueuedManual = await queuedManualCompletion;
            Check(completedQueuedManual.SetMillivolts == 6000
                && queuedManualReads == 2 && queuedManualWrites == 1,
                "queued manual edit follows fresh pre-read, one BasicOutput ACK and confirmed readback without hardware");

            Pass("DP200 manual edit: actual manual queue metadata and fresh pre-read path remain separate from automation cache");

            Pass("DP200 automation cache pre-read: strict monotonic TTL, 2/3 bus-request paths, invalid/mismatch fallback, no-op, ACK/readback and off-only safety");
        }

        try
        {
            await CachedPreReadChecks();
            Put(ble, "_hasTelemetry", true);
            Put(ble, "_latestReply", current);
            Put(ble, "_latestReplyReceivedTick", Stopwatch.GetTimestamp());
            Call(vm, "AttachSession", ble);
            Check(vm.CanRunAutomation && !vm.CanControl && ble.CanControl == false,
                "DP200 exposes automation readiness without generic CanControl");
            Check(vm.Automation.RunSequenceCommand.CanExecute(null)
                && vm.Automation.RunSweepCommand.CanExecute(null)
                && vm.Automation.RunTimerCommand.CanExecute(null), "all three automation entries are available");

            // Two groups repeat locally; the outer loop restarts the complete group list.
            var sequence = vm.ApiAutomationEngine.Sequence;
            sequence.Groups.Clear();
            var ramp = new OutputSequenceGroup { Name = "ramp", RepeatCount = 2 };
            ramp.Steps.Add(new SequenceStep
            {
                Name = "combined output and setpoints", Voltage = 5.5, Current = 0.3, Output = true, DwellSeconds = 0
            });
            ramp.Steps.Add(new SequenceStep { Name = "voltage only", Voltage = 6.0, DwellSeconds = 0 });
            var finish = new OutputSequenceGroup { Name = "finish", RepeatCount = 1 };
            finish.Steps.Add(new SequenceStep { Name = "last group", Voltage = 7.0, DwellSeconds = 0 });
            sequence.Groups.Add(ramp);
            sequence.Groups.Add(finish);
            sequence.Loop = true;
            sequence.LoopCount = 2;
            sequence.OutputOffAtEnd = false;
            int sequenceStart = writes.Count;
            await RunAndPump(vm.Automation.RunSequenceCommand, "sequence");
            var groupPass = new[]
            {
                (true, 5500, 300), (true, 6000, 300), (true, 5500, 300),
                (true, 6000, 300), (true, 7000, 300)
            };
            var expectedSequence = groupPass.Concat(groupPass).Append((false, 5000, 200)).ToArray();
            Check(sequence.StepCount == 3 && writes.Count - sequenceStart == 11
                && writes.Skip(sequenceStart).SequenceEqual(expectedSequence),
                "group repeats stay inside each group and outer loop repeats the ordered group list; got " +
                string.Join(",", writes.Skip(sequenceStart).Select(write => $"{write.Output}/{write.Millivolts}/{write.Milliamps}")) +
                $" status={vm.Automation.StatusText}");

            // Nullable setpoints inherit the previous group's last confirmed values.
            await SetReading(5000, 200, false);
            sequence.Groups.Clear();
            var voltageGroup = new OutputSequenceGroup { Name = "voltage", RepeatCount = 1 };
            voltageGroup.Steps.Add(new SequenceStep { Name = "set voltage", Voltage = 8.25, Output = true, DwellSeconds = 0 });
            var currentGroup = new OutputSequenceGroup { Name = "current", RepeatCount = 1 };
            currentGroup.Steps.Add(new SequenceStep { Name = "inherit voltage", Current = 0.4, DwellSeconds = 0 });
            sequence.Groups.Add(voltageGroup);
            sequence.Groups.Add(currentGroup);
            sequence.Loop = false;
            sequence.LoopCount = 1;
            sequence.OutputOffAtEnd = false;
            int inheritedStart = writes.Count;
            await RunAndPump(vm.Automation.RunSequenceCommand, "group-boundary inheritance");
            Check(writes.Count - inheritedStart == 3
                && writes.Skip(inheritedStart).SequenceEqual(new[] { (true, 8250, 200), (true, 8250, 400), (false, 5000, 200) }),
                "blank voltage/current and output fields inherit across groups, then natural completion restores the startup snapshot");

            async Task CheckRejectedSequence(string name, Action configure)
            {
                sequence.Groups.Clear();
                sequence.Loop = false;
                sequence.LoopCount = 1;
                sequence.OutputOffAtEnd = false;
                configure();
                int before = writes.Count;
                await RunAndPump(vm.Automation.RunSequenceCommand, name);
                Check(writes.Count == before && vm.Automation.StatusText.StartsWith("失败：", StringComparison.Ordinal),
                    $"{name} is rejected before any DP200 write");
            }

            // A second local repeat would turn a safe first pass into >200 W at the boundary.
            await SetReading(21000, 1000, false);
            await CheckRejectedSequence("dangerous repeated group boundary", () =>
            {
                var group = new OutputSequenceGroup { Name = "power boundary", RepeatCount = 2 };
                group.Steps.Add(new SequenceStep { Voltage = 21, Output = true, DwellSeconds = 0 });
                group.Steps.Add(new SequenceStep { Current = 10, Output = false, DwellSeconds = 0 });
                sequence.Groups.Add(group);
            });

            await CheckRejectedSequence("invalid group repeat", () =>
            {
                var group = new OutputSequenceGroup { Name = "invalid repeat", RepeatCount = 0 };
                group.Steps.Add(new SequenceStep { Voltage = 3, Output = true, DwellSeconds = 0 });
                sequence.Groups.Add(group);
            });

            await CheckRejectedSequence("expanded sequence budget", () =>
            {
                var group = new OutputSequenceGroup { Name = "oversized", RepeatCount = 10_000 };
                for (int index = 0; index < 3; index++)
                    group.Steps.Add(new SequenceStep { Name = $"empty {index}", DwellSeconds = 0 });
                sequence.Groups.Add(group);
                sequence.Loop = true;
                sequence.LoopCount = 10_000;
            });

            await CheckRejectedSequence("invalid sequence text", () =>
            {
                var group = new OutputSequenceGroup { Name = "invalid text", RepeatCount = 1 };
                var step = new SequenceStep { Output = true, DwellSeconds = 0 };
                step.VoltageText = "not-a-number";
                group.Steps.Add(step);
                sequence.Groups.Add(group);
            });


            // A voltage sweep retains output-on and the untouched current setpoint.
            await SetReading(6000, 300, true);
            var sweep = vm.ApiAutomationEngine.Sweep;
            sweep.Target = SweepTarget.Voltage;
            sweep.Start = 10;
            sweep.Stop = 11;
            sweep.Step = 1;
            sweep.DwellSeconds = 0;
            sweep.OutputOffAtEnd = false;
            // Hold the first output transaction until the HTTP read is waiting, then
            // hold the read until the second sweep point wants the very same channel.
            var sessionId = (await Send(http, "GET", "/api/v1/state")).GetProperty("sessionId").GetString()!;
            var settingsUrl = DeviceSettingsPath + "?expectedSessionId=" + sessionId;
            bool PendingSettings() => Field(ble, "_deviceRequest").GetValue(ble) != null;
            byte[] config = [0xE8, 3, 65, 10, 0x90];
            var configFrames = new List<byte>();
            Task<Dp200Reply> ConfigExchange(byte[] frame, CancellationToken ct)
            {
                ct.ThrowIfCancellationRequested();
                Check(PendingEdit() == null, "no output slot while exchanging settings");
                configFrames.Add(frame[3]);
                if (frame[3] == 0x20)
                    return Task.FromResult(new Dp200Reply(0x20, null, [], false) { DeviceSettings = new(config) });
                Check(frame[3] == 0x21 && frame[4] == 5 && frame[5..10].SequenceEqual(new byte[] { 0xE8, 3, 65, 10, 0x88 }),
                    "only requested volume bits may change while output is on");
                config = frame[5..10];
                return Task.FromResult(new Dp200Reply(0x21, null, [], false) { AckStatus = 0 });
            }
            Task PumpConfig(Func<byte[], CancellationToken, Task<Dp200Reply>> exchange) =>
                (Task)Call(ble, "ProcessDeviceRequestAsync", exchange, (Func<Task<Dp200Reply>>)Read, lifetime.Token)!;
            int sweepStart = writes.Count;
            vm.Automation.RunSweepCommand.Execute(null);
            await Eventually(() => PendingEdit() != null, "first sweep point not queued");
            var snapshot = Send(http, "GET", settingsUrl);
            await Eventually(() => Field(vm.ApiAutomationEngine, "_settingsCancellation").GetValue(vm.ApiAutomationEngine) != null,
                "settings GET did not join the active sweep");
            Check(!snapshot.IsCompleted && !PendingSettings() && !vm.IsBusy, "GET waits outside the BLE slot without global busy");
            await PumpEdit(PendingEdit()!);
            await Eventually(() => PendingSettings() && vm.Automation.CurrentStepText?.Contains("2/2") == true,
                "second sweep point did not wait for configuration");
            Check(PendingEdit() == null && vm.Automation.IsRunning && vm.CanStopOutput, "pending read does not displace sweep or emergency");
            await PumpConfig(ConfigExchange);
            var configRevision = (await snapshot).GetProperty("revision").GetString()!;
            await PumpToIdle();
            Check(vm.Automation.StatusText == "已完成" && configFrames.SequenceEqual(new byte[] { 0x20 }),
                "interleaved read ran once; both sweep steps completed");
            Pass("DP200 interleaving: first output -> dedicated GET -> second output, no collision or retry");
            Check(writes.Count - sweepStart == 3
                && writes.Skip(sweepStart).SequenceEqual(new[] { (true, 10000, 300), (true, 11000, 300), (true, 6000, 300) })
                && current.Meter!.Value.OutputOn && current.SetMillivolts == 6000 && current.SetMilliamps == 300,
                "voltage sweep restores its confirmed startup output and both setpoints after natural completion");

            // The legacy end-policy flag no longer overrides the confirmed startup snapshot.
            var timer = vm.ApiAutomationEngine.Timer;
            timer.TotalSeconds = 0.02;
            timer.OutputOffAtEnd = true;
            int timerStart = writes.Count;
            await RunAndPump(vm.Automation.RunTimerCommand, "timer");
            Check(writes.Count == timerStart && current.Meter!.Value.OutputOn
                && current.SetMillivolts == 6000 && current.SetMilliamps == 300,
                "timer natural completion restores the initially-on state even when legacy OutputOffAtEnd is true");

            sweep.Target = SweepTarget.Voltage;
            sweep.Start = 7;
            sweep.Stop = 7;
            sweep.Step = 1;
            sweep.DwellSeconds = 0;
            sweep.OutputOffAtEnd = false;
            int failedRestoreStart = writes.Count;
            rejectWriteAtCount = failedRestoreStart + 2;
            await RunAndPump(vm.Automation.RunSweepCommand, "unconfirmed startup restore");
            Check(writes.Count - failedRestoreStart == 2
                && writes[failedRestoreStart] == (true, 7000, 300)
                && writes[failedRestoreStart + 1] == (true, 6000, 300)
                && current.Meter!.Value.OutputOn && current.SetMillivolts == 7000 && current.SetMilliamps == 300
                && vm.Automation.StatusText.StartsWith("失败：", StringComparison.Ordinal),
                "an unconfirmed startup restore is attempted once, not retried, and is not reported as completed");

            await SetReading(6000, 300, true);
            sweep.Target = SweepTarget.Current;
            sweep.Start = 0.25; sweep.Stop = 0.15; sweep.Step = -0.05;
            int currentStart = writes.Count;
            await RunAndPump(vm.Automation.RunSweepCommand, "descending current sweep");
            Check(writes.Skip(currentStart).SequenceEqual(new[]
                { (true, 6000, 250), (true, 6000, 200), (true, 6000, 150), (true, 6000, 300) }),
                "current sweep preserves output and voltage, then restores the initial current setpoint");
            sweep.Target = SweepTarget.Voltage;
            var preset = vm.Presets[0];
            preset.Enabled = true; preset.Voltage = 5.125; preset.Current = 0.25;
            vm.ApplyPresetCommand.Execute(preset);
            await Eventually(() => PendingEdit() != null, "local preset did not queue");
            await PumpToIdle();
            await Eventually(() => vm.CanRunAutomation && vm.ApplyPresetCommand.CanExecute(preset), "preset did not complete");
            Check(writes.Last() == (true, 5125, 250), "local preset preserves the currently-on output");

            // Invalid sweep geometry must fail before any output transaction.
            sweep.Start = 4;
            sweep.Stop = 5;
            sweep.Step = -1;
            sweep.OutputOffAtEnd = false;
            int invalidStart = writes.Count;
            await RunAndPump(vm.Automation.RunSweepCommand, "invalid sweep");
            Check(writes.Count == invalidStart && vm.Automation.StatusText.StartsWith("失败：", StringComparison.Ordinal),
                "invalid automation parameters fail with zero writes");

            // A run holds the automation write lease; the HTTP setpoint route must return busy.
            timer.TotalSeconds = 30;
            timer.OutputOffAtEnd = false;
            vm.Automation.RunTimerCommand.Execute(null);
            await Eventually(() => vm.Automation.IsRunning, "busy-check timer did not start");
            var id = (await Send(http, "GET", "/api/v1/state")).GetProperty("sessionId").GetString()!;
            int busyStart = writes.Count;
            await Error(http, "PUT", "/api/v1/control/setpoints",
                new { expectedSessionId = id, voltage = 12.0, current = 0.5 }, 409, "busy");
            Check(writes.Count == busyStart && PendingEdit() is null, "busy API setpoint is rejected before queueing a write");
            vm.ApiAutomationEngine.Stop();
            await PumpToIdle(); // Cancellation applies the off policy; already-off state is a no-op transaction.

            async Task CheckUnconfirmedRun(bool readbackMismatch)
            {
                await SetReading(11000, 500, true);
                sweep.Start = 10;
                sweep.Stop = 10;
                sweep.Step = 1;
                sweep.DwellSeconds = 0;
                sweep.OutputOffAtEnd = false;
                nextAck = readbackMismatch ? null : (byte)1;
                mismatchNext = readbackMismatch;
                int start = writes.Count;
                await RunAndPump(vm.Automation.RunSweepCommand, readbackMismatch ? "mismatched readback" : "negative ACK");
                Check(writes.Count - start == 1 && writes[start] == (true, 10000, 500)
                    && vm.Automation.StatusText.StartsWith("失败：", StringComparison.Ordinal)
                    && current.Meter!.Value.OutputOn && current.SetMillivolts == 11000 && current.SetMilliamps == 500,
                    "unconfirmed automation must not retry or dispatch another transaction");
            }

            await CheckUnconfirmedRun(readbackMismatch: false);
            await CheckUnconfirmedRun(readbackMismatch: true);

            // User stop after a step and a live protection fault both permit only final output-off.
            async Task CheckSafeStop(bool injectFault)
            {
                await SetReading(11000, 500, true);
                sweep.Start = 10;
                sweep.Stop = 12;
                sweep.Step = 1;
                sweep.DwellSeconds = 5;
                sweep.OutputOffAtEnd = false;
                int start = writes.Count;
                await RunUntilFirstWrite(vm.Automation.RunSweepCommand, injectFault ? "fault stop" : "user stop");
                if (injectFault)
                    await SetReading(current.SetMillivolts, current.SetMilliamps, true, protection: 1);
                else
                    vm.ApiAutomationEngine.Stop();
                await PumpToIdle();
                Check(writes.Count - start == 2 && writes[start].Output
                    && writes[start + 1] == (false, writes[start].Millivolts, writes[start].Milliamps)
                    && !current.Meter!.Value.OutputOn && current.SetMillivolts == writes[start].Millivolts
                    && current.SetMilliamps == writes[start].Milliamps
                    && (injectFault ? current.ProtectionCode == 1 : vm.Automation.StatusText == "已停止"),
                    "stop/fault cancels further steps and only closes output");
            }

            await CheckSafeStop(injectFault: false);
            await CheckSafeStop(injectFault: true);
            await SetReading(11000, 500, true);
            timeoutNext = true;
            int initial = writes.Count;
            await RunAndPump(vm.Automation.RunSweepCommand, "ACK timeout");
            Check(writes.Count == initial + 1 && vm.Automation.StatusText.StartsWith("失败："), "timeout must not retry");
            await SetReading(11000, 500, true);
            vm.Automation.RunTimerCommand.Execute(null);
            await Eventually(() => vm.Automation.IsRunning, "timer before API emergency off");
            var apiEmergencyRequest = Send(http, "POST", "/api/v1/control/emergency-stop",
                new { expectedSessionId = sessionId });
            await Eventually(() => PendingEdit() is not null, "API emergency did not take the serialized DP200 slot");
            await PumpEdit(PendingEdit()!);
            var apiEmergency = await apiEmergencyRequest;
            Check(apiEmergency.GetProperty("outcome").GetString() == "confirmed"
                && !apiEmergency.GetProperty("state").GetProperty("outputOn").GetBoolean()
                && writes.Last() == (false, 11000, 500),
                "API emergency cancels automation, bypasses its normal scheduler lease and confirms one output-off edit");
            await PumpToIdle();

            // A protocol refusal is a known unconfirmed conflict, while a command
            // timeout is operation_unknown because the output state is not known.
            await SetReading(11000, 500, true);
            nextAck = 1;
            var emergencyRefusal = Error(http, "POST", "/api/v1/control/emergency-stop",
                new { expectedSessionId = sessionId }, 409, "operation_unconfirmed");
            await Eventually(() => PendingEdit() is not null, "API emergency refusal did not queue an edit");
            await PumpEdit(PendingEdit()!);
            await emergencyRefusal;

            await SetReading(11000, 500, true);
            timeoutNext = true;
            int emergencyWriteStart = writes.Count;
            var emergencyTimeout = Error(http, "POST", "/api/v1/control/emergency-stop",
                new { expectedSessionId = sessionId }, 504, "operation_unknown");
            await Eventually(() => PendingEdit() is not null, "API emergency timeout did not queue an edit");
            await PumpEdit(PendingEdit()!);
            await emergencyTimeout;
            Check(writes.Count == emergencyWriteStart + 1 && current.Meter!.Value.OutputOn,
                "timed-out emergency sends once and leaves state explicitly unconfirmed");

            // Restore the synthetic fixture to a safe off state before the
            // following settings handoff checks.
            var emergencyRecovery = Send(http, "POST", "/api/v1/control/emergency-stop",
                new { expectedSessionId = sessionId });
            await Eventually(() => PendingEdit() is not null, "API emergency recovery did not queue an edit");
            await PumpEdit(PendingEdit()!);
            await emergencyRecovery;
            await SetReading(11000, 500, true);

            vm.Automation.RunTimerCommand.Execute(null);
            await Eventually(() => vm.Automation.IsRunning, "timer before emergency off");
            // An emergency cancels a queued settings change before the worker can send it.
            int settingsEmergencyStart = writes.Count;
            object Volume(string revision) => new { expectedSessionId = sessionId, expectedRevision = revision, patch = new { volumeLevel = 1 } };
            var cancelled = Error(http, "PUT", DeviceSettingsPath, Volume(configRevision), 409, "operation_unconfirmed");
            await Eventually(PendingSettings, "display change not queued during timer");
            var emergency = vm.ApiAutomationEngine.EmergencyOffAsync(ble);
            Check(PendingEdit() == null && !emergency.IsCompleted, "no concurrent emergency writer");
            await PumpConfig(ConfigExchange);
            await cancelled;
            await Eventually(() => PendingEdit() != null, "emergency did not take the released slot");
            await PumpToIdle();
            await emergency.WaitAsync(TimeSpan.FromSeconds(2));
            Check(configFrames.Count == 1 && writes.Count == settingsEmergencyStart + 1 && writes.Last() == (false, 11000, 500),
                "emergency off sent once, no cancelled settings frames");
            await Error(http, "PUT", DeviceSettingsPath, Volume(configRevision), 409, "stale_revision");

            // Once a setting has been sent, the worker must finish its ACK and readback
            // before handing the transport to shutdown, even if cancellation arrives.
            int lateEmergencyStart = writes.Count;
            await SetReading(11000, 500, true);
            var again = Send(http, "GET", settingsUrl);
            await Eventually(PendingSettings, "missing fresh settings read");
            await PumpConfig(ConfigExchange);
            var freshRevision = (await again).GetProperty("revision").GetString()!;
            var update = Send(http, "PUT", DeviceSettingsPath, Volume(freshRevision));
            await Eventually(PendingSettings, "missing settings write");
            var ackReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var dispatched = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var worker = PumpConfig(async (frame, ct) =>
            {
                var response = await ConfigExchange(frame, ct);
                if (frame[3] == 0x21)
                {
                    dispatched.TrySetResult();
                    await ackReady.Task;
                }
                return response;
            });
            await dispatched.Task.WaitAsync(TimeSpan.FromSeconds(2));
            var lateEmergency = vm.ApiAutomationEngine.EmergencyOffAsync(ble);
            Check(!lateEmergency.IsCompleted && PendingEdit() == null && PendingSettings(), "ACK owns slot until verified");
            ackReady.SetResult();
            await worker;
            await Eventually(() => PendingEdit() != null, "emergency did not follow confirmed settings");
            Check(configFrames.SequenceEqual(new byte[] { 0x20, 0x20, 0x20, 0x21, 0x20 }) &&
                (await update).GetProperty("outcome").GetString() == "confirmed", "confirmed in-flight update, exactly once");
            await PumpToIdle();
            await lateEmergency.WaitAsync(TimeSpan.FromSeconds(2));
            Check(writes.Count == lateEmergencyStart + 1 && writes.Last() == (false, 11000, 500), "one shutdown after ACK/readback");
            Pass("DP200 settings: emergency cancels unsent writes and waits for dispatched ACK/readback, no overlap");
            vm.Automation.RunTimerCommand.Execute(null);
            await Eventually(() => vm.Automation.IsRunning, "timer before disconnect");
            Put(ble, "_isConnected", false);
            await PumpToIdle(2000);
            Check(writes.Count == lateEmergencyStart + 1 && vm.Automation.StatusText != "已完成", "disconnect stops without writing");
            Pass("DP200 descending current, hardware preset, timeout, emergency and disconnect");
            Pass("DP200 automation: dedicated readiness, atomic loop/sweep/timer, busy API, invalid input, ACK/readback, stop/fault off-only");
        }
        finally
        {
            lifetime.Cancel();
            Put(ble, "_measurement", null);
            Put(ble, "_edit", null);
            await (Task)Call(vm, "RemoveCurrentSessionAsync")!;
        }

        // Local presets are a separate, simulation-only API capability; exercise it without hardware.
        await vm.ApiStartSimulationAsync(CancellationToken.None);
        try
        {
            var state = await Send(http, "GET", "/api/v1/state");
            var id = state.GetProperty("sessionId").GetString()!;
            await Send(http, "PUT", "/api/v1/settings/presets/0",
                new { name = "automation-local", voltage = 7.25, current = 0.5, enabled = true });
            var applied = await Send(http, "POST", "/api/v1/settings/presets/0/apply", new { expectedSessionId = id });
            var appliedState = applied.GetProperty("state");
            Check(appliedState.GetProperty("voltageSetpoint").GetDouble() == 7.25
                && appliedState.GetProperty("currentSetpoint").GetDouble() == 0.5
                && vm.Presets[0].Enabled, "enabled local preset applies confirmed simulation setpoints");
            Pass("enabled local preset application uses its saved setpoints");
        }
        finally
        {
            await (Task)Call(vm, "RemoveCurrentSessionAsync")!;
        }
    }
}
