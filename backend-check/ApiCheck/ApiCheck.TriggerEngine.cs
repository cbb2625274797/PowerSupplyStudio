using PowerSupplyStudio.Core;
using PowerSupplyStudio.Recording;

internal static partial class Program
{
    private static readonly DateTimeOffset TriggerCheckEpoch =
        new(2025, 1, 2, 3, 4, 5, TimeSpan.Zero);

    private static void TriggerEngineChecks()
    {
        TriggerDefaultCurrentAndDurationChecks();
        TriggerDurationDebounceCheck();
        TriggerDurationGapCheck();
        TriggerMatchModeChecks();
        TriggerEdgeChecks();
        TriggerShotAndRearmChecks();
        TriggerWindowChecks();
        TriggerGapIntegrityChecks();
        TriggerSilencePreservationCheck();
        TriggerAcquisitionTokenChecks();
        TriggerStatusEventTimeAndIsolationChecks();
        TriggerStatusSignalScopeChecks();
        TriggerStatusFaultDeduplicationChecks();
        TriggerConfigurationSnapshotChecks();
        TriggerRetentionLimitChecks();
        Pass("trigger engine: deterministic conditions, windows, integrity, acquisition isolation and retention bounds");
    }

    private static void TriggerDefaultCurrentAndDurationChecks()
    {
        var engine = new TelemetryTriggerEngine();
        var defaults = engine.Configuration;
        var condition = defaults.Conditions[0];
        Check(defaults.MatchMode == CaptureMatchMode.All
            && condition.Signal == CaptureSignal.Current
            && condition.Comparison == CaptureComparison.GreaterThan
            && condition.Threshold == 2
            && condition.DurationMilliseconds == 100
            && defaults.PreTriggerSeconds == 30
            && defaults.PostTriggerSeconds == 15
            && defaults.SingleShot && defaults.AutoSave,
            "default trigger requires current > 2 A for 100 ms with 30 s / 15 s windows");

        var ring = new TelemetryRing(32);
        TriggerAddHistory(ring,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, -20)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, -10)),
            TriggerPoint(TriggerCheckEpoch));
        engine.Arm(ring, "default-current-token");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), current: 2)),
            "strict default current comparison does not match exactly 2 A");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), current: 2.1)),
            "default duration starts on the first qualifying sample");
        for (var milliseconds = 30; milliseconds <= 110; milliseconds += 10)
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), current: 2.1)),
                "default current condition remains pending before its required continuous duration");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 119), current: 2.1)),
            "default trigger does not fire before 100 ms of continuous qualification");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 120), current: 2.1))
            && engine.IsCapturing,
            "default trigger fires exactly after 100 ms and starts its post-trigger capture");
    }

    private static void TriggerDurationDebounceCheck()
    {
        var ring = new TelemetryRing(32);
        var engine = ArmTriggerEngine(ring,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2,
                DurationMilliseconds: 100)), "debounce-token");
        for (var milliseconds = 0; milliseconds <= 60; milliseconds += 10)
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), current: 3)),
                "short qualifying current pulse is debounced");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 70), current: 2)),
            "a non-matching sample clears the pending continuous-condition duration");
        for (var milliseconds = 80; milliseconds <= 170; milliseconds += 10)
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), current: 3)),
                "a second pulse cannot reuse duration accumulated before the non-matching sample");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 180), current: 3)),
            "a second uninterrupted pulse qualifies after its own full duration");
    }

    private static void TriggerDurationGapCheck()
    {
        var ring = new TelemetryRing(32);
        TriggerAddHistory(ring,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, -20)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, -10)),
            TriggerPoint(TriggerCheckEpoch));
        var rules = TriggerRules(
            new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2, DurationMilliseconds: 100),
            singleShot: true);
        var engine = ArmTriggerEngine(ring, rules, "gap-duration-token");

        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), current: 3))
            && !TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 40), current: 3)),
            "qualifying duration accumulates before a telemetry gap");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 200), current: 3)),
            "a telemetry gap restarts, rather than completes, the continuous-condition duration");
        for (var milliseconds = 210; milliseconds <= 290; milliseconds += 10)
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), current: 3)),
                "continuous-condition duration cannot carry pre-gap qualifying time");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 299), current: 3)),
            "post-gap qualification still waits for its full 100 ms");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 300), current: 3)),
            "duration can qualify again only after a fresh uninterrupted 100 ms");
    }

    private static void TriggerMatchModeChecks()
    {
        foreach (var mode in new[] { CaptureMatchMode.All, CaptureMatchMode.Any })
        {
            var ring = new TelemetryRing(32);
            var rules = TriggerRules(mode,
            [
                new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2, Enabled: false),
                new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 5),
                new CaptureCondition(CaptureSignal.Temperature, CaptureComparison.GreaterThan, 30)
            ]);
            var engine = ArmTriggerEngine(ring, rules, "match-mode-" + mode);
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerCheckEpoch, current: 3, voltage: 4)),
                $"{mode} does not fire from a disabled condition or unsatisfied enabled conditions");
            var voltageOnly = TriggerObserve(engine, ring,
                TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), current: 3, voltage: 6));
            Check(voltageOnly == (mode == CaptureMatchMode.Any),
                "ANY accepts one satisfied enabled condition; ALL requires every enabled condition");
            if (mode == CaptureMatchMode.All)
            {
                Check(!TriggerObserve(engine, ring,
                    TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), current: 3, voltage: 4) with { Temperature = 35 }),
                    "ALL does not combine conditions satisfied by different samples");
                Check(TriggerObserve(engine, ring,
                    TriggerPoint(TriggerAt(TriggerCheckEpoch, 30), current: 3, voltage: 6) with { Temperature = 35 }),
                    "ALL fires when both enabled conditions hold on the same sample");
            }
            Check(engine.Captures.Single().Reason.Contains("电压触发", StringComparison.Ordinal),
                $"{mode} reason is selected from an enabled condition, never the disabled current condition");
        }

        var alternateRing = new TelemetryRing(16);
        var alternate = ArmTriggerEngine(alternateRing, TriggerRules(CaptureMatchMode.Any,
        [
            new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 5),
            new CaptureCondition(CaptureSignal.Temperature, CaptureComparison.GreaterThan, 30)
        ]), "any-second-condition-token");
        Check(TriggerObserve(alternate, alternateRing, TriggerPoint(TriggerCheckEpoch, voltage: 4) with { Temperature = 35 })
            && alternate.Captures.Single().Reason.Contains("温度触发", StringComparison.Ordinal),
            "ANY can trigger from the second enabled condition alone and reports that condition");
    }

    private static void TriggerEdgeChecks()
    {
        var risingRing = new TelemetryRing(32);
        var rising = ArmTriggerEngine(risingRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.RisingEdge, 5)),
            "rising-edge-token");
        Check(!TriggerObserve(rising, risingRing, TriggerPoint(TriggerCheckEpoch, voltage: 6))
            && !TriggerObserve(rising, risingRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), voltage: 6))
            && !TriggerObserve(rising, risingRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), voltage: 4)),
            "first high sample does not invent a rising edge and a stable level is not an edge");
        Check(TriggerObserve(rising, risingRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 30), voltage: 6)),
            "rising edge fires only on a later low-to-high transition");

        var fallingRing = new TelemetryRing(32);
        var falling = ArmTriggerEngine(fallingRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.FallingEdge, 5)),
            "falling-edge-token");
        Check(!TriggerObserve(falling, fallingRing, TriggerPoint(TriggerCheckEpoch, voltage: 4))
            && !TriggerObserve(falling, fallingRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), voltage: 4))
            && !TriggerObserve(falling, fallingRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), voltage: 6)),
            "first low sample does not invent a falling edge and stable/high levels do not fire");
        Check(TriggerObserve(falling, fallingRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 30), voltage: 4)),
            "falling edge fires only on a later high-to-low transition");

        var changedRing = new TelemetryRing(16);
        var changed = ArmTriggerEngine(changedRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.Changed, 0)), "changed-token");
        Check(!TriggerObserve(changed, changedRing, TriggerPoint(TriggerCheckEpoch, voltage: 6))
            && !TriggerObserve(changed, changedRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), voltage: 6))
            && TriggerObserve(changed, changedRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), voltage: 4)),
            "Changed requires a previous different value and never manufactures an initial transition");

        foreach (var comparison in new[] { CaptureComparison.RisingEdge, CaptureComparison.FallingEdge })
        {
            var baselineRing = new TelemetryRing(16);
            baselineRing.Add(TriggerPoint(TriggerCheckEpoch, voltage: 5));
            var fromBaseline = ArmTriggerEngine(baselineRing,
                TriggerRules(new CaptureCondition(CaptureSignal.Voltage, comparison, 5)), "baseline-" + comparison);
            Check(TriggerObserve(fromBaseline, baselineRing,
                    TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), voltage: comparison == CaptureComparison.RisingEdge ? 6 : 4)),
                $"{comparison} uses actual ring history at the threshold as its prior level");
        }
    }

    private static void TriggerShotAndRearmChecks()
    {
        var singleRing = new TelemetryRing(32);
        var single = ArmTriggerEngine(singleRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2)),
            "single-shot-token");
        Check(TriggerObserve(single, singleRing, TriggerPoint(TriggerCheckEpoch, current: 3))
            && !single.IsArmed && !single.IsCapturing && single.Captures.Count == 1,
            "single-shot completion disarms the listener");
        Check(!TriggerObserve(single, singleRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), current: 3))
            && single.Captures.Count == 1,
            "single-shot listener does not create a second capture without rearming");

        var continuousRing = new TelemetryRing(32);
        var continuous = ArmTriggerEngine(continuousRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2), singleShot: false),
            "continuous-token");
        Check(TriggerObserve(continuous, continuousRing, TriggerPoint(TriggerCheckEpoch, current: 3))
            && continuous.Captures.Count == 1 && continuous.IsArmed,
            "continuous mode remains armed after the first completed capture");
        Check(!TriggerObserve(continuous, continuousRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), current: 3))
            && continuous.Captures.Count == 1,
            "continuous mode waits while the triggering condition remains satisfied");
        Check(!TriggerObserve(continuous, continuousRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), current: 0))
            && TriggerObserve(continuous, continuousRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 30), current: 3))
            && continuous.Captures.Count == 2,
            "continuous mode rearms only after the condition clears, then accepts the next trigger");
    }

    private static void TriggerWindowChecks()
    {
        var ring = new TelemetryRing(16);
        for (var index = 0; index <= 4; index++)
            ring.Add(TriggerPoint(TriggerAt(TriggerCheckEpoch, index * 100)));
        var engine = ArmTriggerEngine(ring,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2),
                preTriggerSeconds: 0.2, postTriggerSeconds: 0.2),
            "window-token");

        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 500), current: 3))
            && engine.IsCapturing,
            "pre/post-window capture begins at the trigger");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 600)))
            && engine.Captures.Count == 0,
            "post window remains open before its configured end");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 700)))
            && engine.Captures.Count == 1,
            "post window completes at its configured end");
        var capture = engine.Captures.Single();
        var expectedTimes = new[] { 300, 400, 500, 600, 700 }
            .Select(milliseconds => TriggerAt(TriggerCheckEpoch, milliseconds));
        Check(capture.PreTriggerComplete && capture.PostTriggerComplete && capture.IsComplete
            && capture.TriggerIndex == 2
            && capture.Samples.Select(sample => sample.Timestamp).SequenceEqual(expectedTimes)
            && capture.CompletedAt == TriggerAt(TriggerCheckEpoch, 700),
            "capture retains the complete 200 ms pre-window, exact trigger index and 200 ms post-window");
    }

    private static void TriggerGapIntegrityChecks()
    {
        var overwrittenRing = new TelemetryRing(16);
        for (var index = 0; index < 16; index++)
            overwrittenRing.Add(TriggerPoint(TriggerAt(TriggerCheckEpoch, index * 100)));
        var overwritten = ArmTriggerEngine(overwrittenRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2),
                preTriggerSeconds: 10),
            "overwritten-history-token");
        Check(TriggerObserve(overwritten, overwrittenRing,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 1600), current: 3)),
            "trigger still fires when the requested pre-window predates ring history");
        var shortHistory = overwritten.Captures.Single();
        Check(!shortHistory.PreTriggerComplete && !shortHistory.IsComplete
            && shortHistory.IncompleteReason?.Contains("历史不足", StringComparison.Ordinal) == true,
            "ring-overwritten history is recorded as insufficient, never reported as complete");

        var preGapRing = new TelemetryRing(32);
        TriggerAddHistory(preGapRing,
            TriggerPoint(TriggerCheckEpoch),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 100)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 200)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 700)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 800)));
        var preGap = ArmTriggerEngine(preGapRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2),
                preTriggerSeconds: 0.9),
            "pre-gap-token");
        Check(TriggerObserve(preGap, preGapRing,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 900), current: 3)),
            "pre-window gap does not suppress the qualifying trigger");
        var incompletePre = preGap.Captures.Single();
        Check(!incompletePre.PreTriggerComplete
            && incompletePre.IncompleteReason?.Contains("预触发窗口存在采样间断", StringComparison.Ordinal) == true,
            "pre-trigger telemetry gap marks the capture incomplete with its integrity reason");

        var postGapRing = new TelemetryRing(32);
        TriggerAddHistory(postGapRing,
            TriggerPoint(TriggerCheckEpoch),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 100)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 200)));
        var postGap = ArmTriggerEngine(postGapRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2),
                postTriggerSeconds: 0.2),
            "post-gap-token");
        Check(TriggerObserve(postGap, postGapRing,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 300), current: 3)),
            "post-window gap scenario starts at the trigger");
        TriggerObserve(postGap, postGapRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 400)));
        TriggerObserve(postGap, postGapRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 900)));
        var incompletePost = postGap.Captures.Single();
        Check(!incompletePost.PostTriggerComplete && !incompletePost.IsComplete
            && incompletePost.IncompleteReason?.Contains("触发后存在", StringComparison.Ordinal) == true,
            "large post-trigger sample gap prevents a complete-window result");
    }

    private static void TriggerSilencePreservationCheck()
    {
        var ring = new TelemetryRing(32);
        TriggerAddHistory(ring,
            TriggerPoint(TriggerCheckEpoch),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 100)),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 200)));
        var engine = ArmTriggerEngine(ring,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2),
                postTriggerSeconds: 0.2),
            "silence-token");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 300), current: 3))
            && engine.IsCapturing,
            "silence preservation scenario starts an active post window");
        Check(!engine.ObserveSilence(ring, TriggerAt(TriggerCheckEpoch, 800))
            && !engine.IsCapturing && engine.Captures.Count == 1,
            "silence timeout finalizes and preserves a partial capture without inventing a trigger");
        var partial = engine.Captures.Single();
        Check(!partial.PostTriggerComplete && !partial.IsComplete
            && partial.Samples.Length == 1
            && partial.Samples[0].Timestamp == TriggerAt(TriggerCheckEpoch, 300)
            && partial.CompletedAt == TriggerAt(TriggerCheckEpoch, 300)
            && partial.IncompleteReason?.Contains("未收到完整的真实遥测样本", StringComparison.Ordinal) == true,
            "silence preservation retains only actual waveform samples and marks the missing post window");

        var gapRing = new TelemetryRing(16);
        TriggerAddHistory(gapRing, TriggerPoint(TriggerCheckEpoch),
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 10)), TriggerPoint(TriggerAt(TriggerCheckEpoch, 20)));
        var gapEngine = ArmTriggerEngine(gapRing,
            TriggerRules(new CaptureCondition(CaptureSignal.SampleGap, CaptureComparison.GreaterThan, 100),
                preTriggerSeconds: 0.2, postTriggerSeconds: 0.1), "silence-event-token");
        var before = gapRing.Version;
        var completedEvents = 0;
        var saveEvents = 0;
        gapEngine.CaptureCompleted += _ => completedEvents++;
        gapEngine.AutoSaveRequested += _ => saveEvents++;
        var detectedAt = TriggerAt(TriggerCheckEpoch, 200);
        Check(gapEngine.ObserveSilence(gapRing, detectedAt)
            && !gapEngine.IsCapturing && !gapEngine.IsArmed,
            "silence can trigger a SampleGap event and immediately preserve its incomplete waveform");
        var gapCapture = gapEngine.Captures.Single();
        Check(gapCapture.TriggeredAt == detectedAt && gapCapture.CompletedAt == detectedAt
            && gapCapture.Samples.Select(sample => sample.Timestamp).SequenceEqual(
                new[] { TriggerCheckEpoch, TriggerAt(TriggerCheckEpoch, 10), TriggerAt(TriggerCheckEpoch, 20) })
            && !gapCapture.PostTriggerComplete && gapRing.Version == before
            && completedEvents == 1 && saveEvents == 0,
            "silence event keeps only pre-existing real samples, completes no earlier than detection, and publishes once");
        Check(!gapEngine.ObserveSilence(gapRing, TriggerAt(TriggerCheckEpoch, 300))
            && gapEngine.Captures.Count == 1 && completedEvents == 1,
            "later silence ticks do not duplicate the completed single-shot event");
    }

    private static void TriggerAcquisitionTokenChecks()
    {
        var ring = new TelemetryRing(32);
        ring.Add(TriggerPoint(TriggerCheckEpoch));
        var engine = ArmTriggerEngine(ring,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2),
                postTriggerSeconds: 5),
            "acquisition-token-A", "capture-session-A", "simulation");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 100), current: 3))
            && engine.IsCapturing,
            "first acquisition starts its capture");
        Check(!engine.EndAcquisition(ring, "capture-session-A", unexpected: false, reason: "wrong capture ID")
            && !engine.EndAcquisition(ring, "stale-token", unexpected: false, reason: "stale token")
            && !engine.EndAcquisition(ring, "Acquisition-token-A", unexpected: false, reason: "wrong case")
            && engine.IsArmed && engine.IsCapturing,
            "EndAcquisition rejects capture-session IDs and stale acquisition tokens without changing state");
        Check(engine.EndAcquisition(ring, "acquisition-token-A", unexpected: false, reason: "session ended"),
            "EndAcquisition finalizes only for the matching acquisition token");
        var first = engine.Captures.Single();
        Check(first.SessionId == "capture-session-A" && first.SourceKind == "simulation"
            && first.Samples.Length == 1
            && first.Samples[0].Timestamp == TriggerAt(TriggerCheckEpoch, 100),
            "first capture keeps its own session identity and waveform");

        ring.Clear();
        var secondStart = TriggerAt(TriggerCheckEpoch, 10_000);
        ring.Add(TriggerPoint(secondStart));
        engine.Arm(ring, "acquisition-token-B", "capture-session-B", "hardware");
        Check(!engine.EndAcquisition(ring, "acquisition-token-A", unexpected: false, reason: "stale end")
            && engine.IsArmed,
            "an old session token cannot stop a later acquisition");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(secondStart, 100), current: 3))
            && engine.EndAcquisition(ring, "acquisition-token-B", unexpected: false, reason: "session ended"),
            "second acquisition triggers and ends only with its own token");
        var second = engine.Captures.Single(capture => capture.SessionId == "capture-session-B");
        Check(second.SourceKind == "hardware" && second.Samples.Length == 1
            && second.Samples[0].Timestamp == TriggerAt(secondStart, 100)
            && engine.Find(first.Id)?.Samples.SequenceEqual(first.Samples) == true,
            "new acquisition contains no prior-session waveform and does not mutate earlier captures");

        var durationRing = new TelemetryRing(16);
        var duration = ArmTriggerEngine(durationRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2,
                DurationMilliseconds: 100)), "duration-session-token-A");
        for (var milliseconds = 0; milliseconds <= 90; milliseconds += 10)
            Check(!TriggerObserve(duration, durationRing,
                    TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), current: 3)),
                "first acquisition ends with an unconfirmed current duration");
        Check(!duration.EndAcquisition(durationRing, "duration-session-token-A", unexpected: false, reason: "session ended")
            && !duration.IsArmed && duration.Captures.Count == 0,
            "matching token stops an untriggered acquisition without fabricating a record");
        durationRing.Clear();
        duration.Arm(durationRing, "duration-session-token-B");
        for (var milliseconds = 0; milliseconds <= 90; milliseconds += 10)
            Check(!TriggerObserve(duration, durationRing,
                    TriggerPoint(TriggerAt(secondStart, milliseconds), current: 3)),
                "new acquisition cannot reuse pending duration from the prior session");
        Check(TriggerObserve(duration, durationRing, TriggerPoint(TriggerAt(secondStart, 100), current: 3))
            && duration.Captures.Single().SessionId == "duration-session-token-B",
            "only the second acquisition's own full duration can create its capture");
    }

    private static void TriggerStatusEventTimeAndIsolationChecks()
    {
        var ring = new TelemetryRing(32);
        var statusRules = TriggerRules(CaptureMatchMode.All,
        [
            new CaptureCondition(CaptureSignal.Protection, CaptureComparison.GreaterThan, 0),
            new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2,
                DurationMilliseconds: 100)
        ]);
        var engine = ArmTriggerEngine(ring, statusRules, "status-wave-isolation-token");
        var initialVersion = ring.Version;
        var statusAt = TriggerAt(TriggerCheckEpoch, 100);
        Check(!engine.ObserveStatus(TriggerPoint(statusAt, current: 3), ring, protectionCode: 2, connected: true)
            && ring.Count == 0 && ring.Version == initialVersion,
            "ObserveStatus uses its sample timestamp, does not advance non-status duration, and does not write the ring");
        Check(!engine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 200), current: 3), ring,
                protectionCode: 2, connected: true)
            && !engine.IsCapturing && engine.Captures.Count == 0 && ring.Count == 0,
            "repeated status points cannot satisfy a waveform-only condition's duration");

        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 200), current: 3,
                mode: OperatingMode.Fault)),
            "first qualifying real waveform point starts current duration after status-only points");
        for (var milliseconds = 210; milliseconds <= 290; milliseconds += 10)
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), current: 3,
                    mode: OperatingMode.Fault)),
                "status-only timestamps do not count toward waveform current duration");
        Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 299), current: 3,
                mode: OperatingMode.Fault))
            && TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, 300), current: 3,
                mode: OperatingMode.Fault)),
            "waveform condition triggers only after its own uninterrupted 100 ms duration");

        var emptyRing = new TelemetryRing(16);
        var zeroSampleEngine = ArmTriggerEngine(emptyRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Protection, CaptureComparison.GreaterThan, 0)),
            "status-zero-sample-token");
        var before = emptyRing.Version;
        var finalStatusTime = TriggerAt(TriggerCheckEpoch, 1_000);
        Check(zeroSampleEngine.ObserveStatus(TriggerPoint(finalStatusTime), emptyRing,
                protectionCode: 2, connected: true)
            && emptyRing.Count == 0 && emptyRing.Version == before,
            "protection-only status can trigger with no waveform history and leaves ring version unchanged");
        var zeroSampleCapture = zeroSampleEngine.Captures.Single();
        Check(zeroSampleCapture.Samples.Length == 0 && zeroSampleCapture.TriggeredAt == finalStatusTime
            && zeroSampleCapture.CompletedAt == finalStatusTime && zeroSampleCapture.TriggerIndex == 0,
            "status-only zero-sample capture has event-time completion and no fabricated sample");

        var activeRing = new TelemetryRing(16);
        activeRing.Add(TriggerPoint(TriggerCheckEpoch));
        var activeEngine = ArmTriggerEngine(activeRing,
            TriggerRules(new CaptureCondition(CaptureSignal.Protection, CaptureComparison.GreaterThan, 0),
                preTriggerSeconds: 0.1, postTriggerSeconds: 0.1),
            "status-does-not-extend-waveform-token");
        var activeTriggerTime = TriggerAt(TriggerCheckEpoch, 100);
        Check(activeEngine.ObserveStatus(TriggerPoint(activeTriggerTime), activeRing, protectionCode: 2, connected: true)
            && activeEngine.IsCapturing,
            "status starts a nonzero post-trigger capture");
        Check(!activeEngine.ObserveStatus(TriggerPoint(TriggerAt(activeTriggerTime, 100)), activeRing,
                protectionCode: 2, connected: true)
            && activeEngine.IsCapturing && activeEngine.Captures.Count == 0 && activeRing.Count == 1,
            "status-only replies do not append fake post samples or finish a waveform post window");
        var actualAfterWindow = TriggerPoint(TriggerAt(activeTriggerTime, 200));
        activeRing.Add(actualAfterWindow);
        Check(!activeEngine.ObserveSample(actualAfterWindow, activeRing)
            && !activeEngine.IsCapturing && activeEngine.Captures.Count == 1,
            "only a real waveform observation can close the status-triggered post window");
        var statusPostCapture = activeEngine.Captures.Single();
        Check(statusPostCapture.Samples.Length == 1
            && statusPostCapture.Samples[0].Timestamp == TriggerCheckEpoch
            && statusPostCapture.CompletedAt == activeTriggerTime
            && !statusPostCapture.PostTriggerComplete,
            "post-window completion time is max(trigger time, last stored sample), with no synthetic status waveform");
    }

    private static void TriggerStatusSignalScopeChecks()
    {
        var statusConditions = new[]
        {
            new CaptureCondition(CaptureSignal.Protection, CaptureComparison.GreaterThan, 0, DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.OperatingMode, CaptureComparison.Equal, (int)OperatingMode.Fault,
                DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.Output, CaptureComparison.Equal, 0, DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.Temperature, CaptureComparison.GreaterThan, 30, DurationMilliseconds: 100)
        };
        foreach (var condition in statusConditions)
        {
            var ring = new TelemetryRing(16);
            var engine = ArmTriggerEngine(ring, TriggerRules(condition), "status-duration-" + condition.Signal);
            var before = ring.Version;
            var status = TriggerPoint(TriggerCheckEpoch, mode: OperatingMode.Fault) with { OutputOn = false, Temperature = 35 };
            Check(!engine.ObserveStatus(status, ring, protectionCode: 2, connected: true)
                && !engine.ObserveStatus(status with { Timestamp = TriggerAt(TriggerCheckEpoch, 99) }, ring,
                    protectionCode: 2, connected: true),
                $"status {condition.Signal} duration waits until its full event-time confirmation interval");
            var confirmedAt = TriggerAt(TriggerCheckEpoch, 100);
            Check(engine.ObserveStatus(status with { Timestamp = confirmedAt }, ring, protectionCode: 2, connected: true)
                && engine.Captures.Single().TriggeredAt == confirmedAt
                && engine.Captures.Single().CompletedAt == confirmedAt
                && engine.Captures.Single().Samples.Length == 0 && ring.Version == before,
                $"status {condition.Signal} confirms at 100 ms using its timestamp without writing waveform samples");
        }

        Check(TriggerThrows<ArgumentOutOfRangeException>(() =>
                new CaptureCondition(CaptureSignal.ConnectionLoss, CaptureComparison.GreaterThan, 0,
                    DurationMilliseconds: 100).Validate()),
            "connection loss is an instantaneous event and rejects nonzero confirmation duration");
        var disconnectedRing = new TelemetryRing(16);
        var disconnectedEngine = ArmTriggerEngine(disconnectedRing,
            TriggerRules(new CaptureCondition(CaptureSignal.ConnectionLoss, CaptureComparison.GreaterThan, 0)),
            "instantaneous-disconnection");
        Check(disconnectedEngine.ObserveStatus(TriggerPoint(TriggerCheckEpoch), disconnectedRing, 0, connected: false)
            && disconnectedEngine.Captures.Single().TriggeredAt == TriggerCheckEpoch
            && disconnectedEngine.Captures.Single().Samples.Length == 0,
            "connection loss can capture an instantaneous status event without fabricating waveform history");

        // Status replies must leave pending waveform-only confirmation intervals untouched.
        var waveformConditions = new[]
        {
            new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 5, DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2, DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.Power, CaptureComparison.GreaterThan, 10, DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.CurrentSlewRate, CaptureComparison.GreaterThanOrEqual, 0, DurationMilliseconds: 100),
            new CaptureCondition(CaptureSignal.SampleGap, CaptureComparison.GreaterThanOrEqual, 0, DurationMilliseconds: 100)
        };
        foreach (var condition in waveformConditions)
        {
            var ring = new TelemetryRing(16);
            ring.Add(TriggerPoint(TriggerAt(TriggerCheckEpoch, -10)));
            var engine = ArmTriggerEngine(ring, TriggerRules(CaptureMatchMode.Any,
                [condition, new CaptureCondition(CaptureSignal.Output, CaptureComparison.Equal, 0)]),
                "status-does-not-confirm-" + condition.Signal);
            var point = TriggerPoint(TriggerCheckEpoch, current: 3, voltage: 6) with { Temperature = 35 };
            Check(!TriggerObserve(engine, ring, point),
                $"waveform {condition.Signal} duration is initially pending");
            var before = ring.Version;
            foreach (var milliseconds in new[] { 50, 100, 150 })
                Check(!engine.ObserveStatus(point with { Timestamp = TriggerAt(TriggerCheckEpoch, milliseconds) },
                        ring, protectionCode: 0, connected: true),
                    $"status observations cannot progress waveform {condition.Signal} confirmation");
            Check(engine.Captures.Count == 0 && !engine.IsCapturing && ring.Version == before,
                $"status leaves pending waveform {condition.Signal} and actual ring data unchanged");
        }

        foreach (var condition in statusConditions.Select(condition => condition with { DurationMilliseconds = 0 }))
        {
            var ring = new TelemetryRing(64);
            ring.Add(TriggerPoint(TriggerAt(TriggerCheckEpoch, -20)));
            var engine = ArmTriggerEngine(ring,
                TriggerRules(condition, preTriggerSeconds: 0.1, postTriggerSeconds: 0.1, singleShot: false),
                "ble-reply-time-" + condition.Signal);
            for (var milliseconds = 0; milliseconds < 400; milliseconds += 20)
            {
                var historical = TriggerPoint(TriggerAt(TriggerCheckEpoch, milliseconds), mode: OperatingMode.Fault)
                    with { OutputOn = false, Temperature = 35 };
                ring.Add(historical);
                Check(!engine.ObserveSample(historical, ring, protectionCode: 2, observeStatus: false)
                    && !engine.IsCapturing && engine.Captures.Count == 0,
                    $"copied BLE {condition.Signal} status does not trigger at a historical waveform timestamp");
            }
            var replyAt = TriggerAt(TriggerCheckEpoch, 400);
            var meter = TriggerPoint(replyAt, mode: OperatingMode.Fault) with { OutputOn = false, Temperature = 35 };
            var before = ring.Version;
            Check(engine.ObserveStatus(meter, ring, protectionCode: 2, connected: true)
                && engine.IsCapturing && ring.Version == before,
                $"BLE {condition.Signal} triggers once at the actual meter response time without changing the ring");
            for (var milliseconds = 420; milliseconds <= 500; milliseconds += 20)
            {
                var realPoint = meter with { Timestamp = TriggerAt(TriggerCheckEpoch, milliseconds) };
                ring.Add(realPoint);
                engine.ObserveSample(realPoint, ring, protectionCode: 2, observeStatus: false);
            }
            var capture = engine.Captures.Single();
            Check(capture.TriggeredAt == replyAt && capture.PostTriggerComplete
                && capture.Samples.Any(point => point.Timestamp > replyAt)
                && capture.Samples[^1].Timestamp == TriggerAt(TriggerCheckEpoch, 500),
                $"BLE {condition.Signal} retains genuine post-event samples rather than ending before the fault");
            Check(!engine.ObserveStatus(meter with { Timestamp = TriggerAt(TriggerCheckEpoch, 520) }, ring, 2, true)
                && engine.Captures.Count == 1,
                $"the next identical BLE {condition.Signal} status does not duplicate the continuous-mode capture");
            engine.Disarm();
        }
    }

    private static void TriggerStatusFaultDeduplicationChecks()
    {
        var ring = new TelemetryRing(32);
        ring.Add(TriggerPoint(TriggerCheckEpoch));
        var engine = ArmTriggerEngine(ring,
            TriggerRules(new CaptureCondition(CaptureSignal.Protection, CaptureComparison.GreaterThan, 0),
                singleShot: false),
            "status-protection-token");

        var statusOnlyPoint = TriggerPoint(TriggerCheckEpoch, current: 9);
        Check(engine.ObserveStatus(statusOnlyPoint, ring, protectionCode: 2, connected: true)
            && engine.Captures.Count == 1,
            "single-point OCP status triggers the protection condition");
        var statusCapture = engine.Captures.Single();
        Check(statusCapture.Reason.Contains("OCP 过流", StringComparison.Ordinal)
            && statusCapture.Samples.Length == 1 && statusCapture.Samples[0].Current == 0,
            "status event uses the real ring waveform and does not insert its status-only sample");

        Check(!TriggerObserve(engine, ring,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 10), mode: OperatingMode.Fault))
            && engine.Captures.Count == 1,
            "waveform Fault following the same protection status is deduplicated while the condition remains active");
        Check(!TriggerObserve(engine, ring,
            TriggerPoint(TriggerAt(TriggerCheckEpoch, 20), mode: OperatingMode.Cc))
            && TriggerObserve(engine, ring,
                TriggerPoint(TriggerAt(TriggerCheckEpoch, 30), mode: OperatingMode.Fault))
            && engine.Captures.Count == 2,
            "fault can trigger again after a real non-fault sample clears the continuous-mode rearm latch");
        Check(!engine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 40)), ring,
                protectionCode: 2, connected: true) && engine.Captures.Count == 2,
            "protection status following an already-captured waveform fault is also deduplicated");

        foreach (var signal in new[] { CaptureSignal.Protection, CaptureSignal.OperatingMode })
        {
            var staleRing = new TelemetryRing(16);
            staleRing.Add(TriggerPoint(TriggerCheckEpoch));
            var condition = signal == CaptureSignal.Protection
                ? new CaptureCondition(signal, CaptureComparison.GreaterThan, 0)
                : new CaptureCondition(signal, CaptureComparison.Equal, (int)OperatingMode.Fault);
            var staleEngine = ArmTriggerEngine(staleRing, TriggerRules(condition, singleShot: false),
                "newer-status-state-" + signal);
            Check(staleEngine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 100), mode: OperatingMode.Fault),
                    staleRing, protectionCode: 2, connected: true),
                $"newer {signal} status captures the fault");
            Check(!TriggerObserve(staleEngine, staleRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 10)))
                && !staleEngine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 110), mode: OperatingMode.Fault),
                    staleRing, protectionCode: 2, connected: true)
                && staleEngine.Captures.Count == 1,
                $"older non-fault waveform cannot clear the newer {signal} status and rearm a duplicate fault");
            Check(!staleEngine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 105)), staleRing,
                    protectionCode: 0, connected: true)
                && !staleEngine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 110)), staleRing,
                    protectionCode: 0, connected: true)
                && !staleEngine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 115), mode: OperatingMode.Fault),
                    staleRing, protectionCode: 2, connected: true)
                && staleEngine.Captures.Count == 1,
                $"out-of-order and duplicate-timestamp {signal} status do not clear the latest fault latch");
            Check(!TriggerObserve(staleEngine, staleRing, TriggerPoint(TriggerAt(TriggerCheckEpoch, 120)))
                && staleEngine.ObserveStatus(TriggerPoint(TriggerAt(TriggerCheckEpoch, 130), mode: OperatingMode.Fault),
                    staleRing, protectionCode: 2, connected: true)
                && staleEngine.Captures.Count == 2,
                $"newer real non-fault waveform clears {signal}, allowing the next distinct status fault");
        }
    }

    private static void TriggerConfigurationSnapshotChecks()
    {
        var conditions = new[]
        {
            new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 5)
        };
        var originalRules = TriggerRules(CaptureMatchMode.All, conditions);
        var ring = new TelemetryRing(32);
        var engine = new TelemetryTriggerEngine();
        engine.Configure(originalRules);
        conditions[0] = new CaptureCondition(CaptureSignal.Voltage, CaptureComparison.GreaterThan, 10);
        Check(engine.Configuration.Conditions[0].Threshold == 5,
            "Configure snapshots the caller's mutable condition list");
        Check(TriggerThrows<ArgumentOutOfRangeException>(() =>
                engine.Arm(ring, "invalid-source-token", sourceKind: "replay")) && !engine.IsArmed,
            "capture acquisition rejects a replay source instead of relabelling it as live hardware");
        engine.Arm(ring, "snapshot-token-A", "snapshot-session-A", "simulation");
        static void CheckFrozen(CaptureRuleSet rules)
        {
            if (rules.Conditions is IList<CaptureCondition> list)
                Check(TriggerThrows<NotSupportedException>(() => list[0] = list[0] with { Threshold = 10 }),
                    "a reader cannot mutate a configured or archived rule");
            Check(rules.Conditions[0].Threshold == 5, "frozen threshold stays at 5 V");
        }
        CheckFrozen(engine.Configuration);
        Check(TriggerThrows<InvalidOperationException>(() => engine.Configure(
                TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 1)))),
            "configuration cannot change while the trigger listener is armed");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerCheckEpoch, voltage: 6)),
            "armed engine uses the frozen configured threshold");
        var first = engine.Captures.Single();
        CheckFrozen(first.Configuration);
        var restored = new TelemetryTriggerEngine();
        var imported = first.Configuration.Conditions.ToArray();
        restored.RestoreCapture(first with { Configuration = first.Configuration with { Conditions = imported } });
        imported[0] = imported[0] with { Threshold = 10 };
        CheckFrozen(restored.Find(first.Id)!.Configuration);
        Check(first.SourceKind == "simulation" && first.Configuration.Conditions[0].Threshold == 5,
            "capture records the source kind and configuration frozen for its acquisition");

        engine.Configure(TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 8)));
        ring.Clear();
        var nextStart = TriggerAt(TriggerCheckEpoch, 1000);
        ring.Add(TriggerPoint(nextStart));
        engine.Arm(ring, "snapshot-token-B", "snapshot-session-B", "hardware");
        Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(nextStart, 10), current: 9)),
            "reconfigured next acquisition uses its own rule set");
        var second = engine.Captures.Single(capture => capture.SessionId == "snapshot-session-B");
        Check(second.SourceKind == "hardware" && second.Configuration.Conditions[0].Threshold == 8
            && engine.Find(first.Id)?.SourceKind == "simulation"
            && engine.Find(first.Id)?.Configuration.Conditions[0].Threshold == 5,
            "rearm preserves each capture's original source kind and configuration snapshot");
    }

    private static void TriggerRetentionLimitChecks()
    {
        Check(TelemetryTriggerEngine.MaximumRetainedCaptures == 32
            && TelemetryTriggerEngine.MaximumRetainedSamples == 500_000,
            "trigger history declares the 32-record and 500,000-total-sample bounds");
        var ring = new TelemetryRing(16);
        var engine = ArmTriggerEngine(ring,
            TriggerRules(new CaptureCondition(CaptureSignal.Current, CaptureComparison.GreaterThan, 2), singleShot: false),
            "bounded-history-token");
        var firstId = Guid.Empty;
        for (var index = 0; index <= TelemetryTriggerEngine.MaximumRetainedCaptures; index++)
        {
            Check(TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, index * 20), current: 3)),
                "continuous trigger creates each bounded-history record");
            if (index == 0) firstId = engine.Captures[0].Id;
            Check(!TriggerObserve(engine, ring, TriggerPoint(TriggerAt(TriggerCheckEpoch, index * 20 + 10))),
                "bounded-history trigger clears between independent events");
        }
        Check(engine.Captures.Count == TelemetryTriggerEngine.MaximumRetainedCaptures
            && engine.Find(firstId) is null,
            "live capture retention evicts the oldest record above the 32-record limit");
        engine.Disarm();

        var largeFirstId = Guid.Parse("00000001-1111-2222-3333-444444444444");
        var largeSecondId = Guid.Parse("00000002-1111-2222-3333-444444444444");
        engine.RestoreCapture(new TelemetryCapture(largeFirstId, "retention-session", "large first",
            TriggerCheckEpoch, null)
        {
            Samples = new TelemetrySample[300_000]
        });
        engine.RestoreCapture(new TelemetryCapture(largeSecondId, "retention-session", "large second",
            TriggerAt(TriggerCheckEpoch, 1), null)
        {
            Samples = new TelemetrySample[300_000]
        });
        Check(engine.Captures.Count <= TelemetryTriggerEngine.MaximumRetainedCaptures
            && engine.Captures.Sum(capture => capture.Samples.Length) <= TelemetryTriggerEngine.MaximumRetainedSamples
            && engine.Find(largeFirstId) is null && engine.Find(largeSecondId) is not null
            && engine.Captures.Sum(capture => capture.Samples.Length) == 300_000,
            "total sample retention evicts oldest captures until at most 500,000 samples remain");
    }

    private static CaptureRuleSet TriggerRules(CaptureCondition condition, double preTriggerSeconds = 0,
        double postTriggerSeconds = 0, bool singleShot = true, CaptureMatchMode matchMode = CaptureMatchMode.All) =>
        TriggerRules(matchMode, [condition], preTriggerSeconds, postTriggerSeconds, singleShot);

    private static CaptureRuleSet TriggerRules(CaptureMatchMode matchMode,
        IReadOnlyList<CaptureCondition> conditions, double preTriggerSeconds = 0,
        double postTriggerSeconds = 0, bool singleShot = true) =>
        new(matchMode, conditions, preTriggerSeconds, postTriggerSeconds, singleShot, AutoSave: false);

    private static TelemetryTriggerEngine ArmTriggerEngine(TelemetryRing ring, CaptureRuleSet rules,
        string token, string? captureSessionId = null, string sourceKind = "hardware")
    {
        var engine = new TelemetryTriggerEngine();
        engine.Configure(rules);
        engine.Arm(ring, token, captureSessionId, sourceKind);
        return engine;
    }

    private static TelemetrySample TriggerPoint(DateTimeOffset timestamp, double current = 0,
        double voltage = 5, OperatingMode mode = OperatingMode.Cc) =>
        new(timestamp, voltage, current, voltage * current, 25, 0, 0, true, mode);

    private static DateTimeOffset TriggerAt(DateTimeOffset start, double milliseconds) =>
        start.AddMilliseconds(milliseconds);

    private static void TriggerAddHistory(TelemetryRing ring, params TelemetrySample[] samples)
    {
        foreach (var sample in samples) ring.Add(sample);
    }

    private static bool TriggerObserve(TelemetryTriggerEngine engine, TelemetryRing ring,
        TelemetrySample sample)
    {
        ring.Add(sample);
        return engine.ObserveSample(sample, ring);
    }

    private static bool TriggerThrows<TException>(Action action) where TException : Exception
    {
        try
        {
            action();
            return false;
        }
        catch (TException)
        {
            return true;
        }
    }
}
