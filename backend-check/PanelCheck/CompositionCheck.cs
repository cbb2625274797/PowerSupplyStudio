using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Shell;
using System.Windows.Threading;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    // Opt-in only. No MainWindow, VM, BLE, API, recording, external process or
    // synthetic input is involved. A real HWND renders the production controls;
    // no offscreen bitmap, forced OnRender, manual HudTick or render-mode override.
    static async Task TestComposition()
    {
        const int retainedSamples = 36000;
        const int warmupMilliseconds = 1000;
        const int measurementMilliseconds = 5000;
        var ring = new TelemetryRing(retainedSamples);
        var feed = new CompositionSyntheticFeed(ring);
        feed.Seed(retainedSamples);
        var window = new CompositionCheckWindow(ring);
        var work = SystemParameters.WorkArea; // WPF logical units, not physical pixels.
        window.Left = work.Left + 24;
        window.Top = work.Top + 24;
        window.Width = Math.Max(1, work.Width - 48);
        window.Height = Math.Max(1, work.Height - 48);
        using var lifetime = new CancellationTokenSource();
        using var process = Process.GetCurrentProcess(); // Only this test process.
        var ticks = new CompositionTickObserver();
        var producer = Task.CompletedTask;
        var observerSubscribed = false;
        EventHandler onClosed = (_, _) => lifetime.Cancel();
        var phases = new[]
        {
            new CompositionPhase("baseline", 1, false, false),
            new CompositionPhase("density_zero_tick_retained", 0, false, false),
            new CompositionPhase("opaque_root_backdrop_retained", 1, true, false),
            new CompositionPhase("baseline_restored", 1, false, false),
            new CompositionPhase("paused_scope_backdrop_live", 1, false, true),
            new CompositionPhase("live_baseline_resumed", 1, false, false),
            new CompositionPhase("aliased_scope", 0, false, false, Aliased: true),
            new CompositionPhase("hidden_scope_no_backdrop", 0, false, false, HideScope: true),
            new CompositionPhase("hidden_scope_backdrop_live", 1, false, false, HideScope: true),
            new CompositionPhase("overlay", 1, false, false),
            new CompositionPhase("final_baseline", 1, false, false),
            new CompositionPhase("scope_bitmap_cache", 1, false, false, BitmapCacheScale: 1.5),
            new CompositionPhase("bitmap_cache_baseline_restored", 1, false, false)
        };

        var requestedPhases = Environment.GetEnvironmentVariable("PSS_COMPOSITION_PHASES")?
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .ToHashSet(StringComparer.Ordinal);
        if (requestedPhases is { Count: > 0 })
        {
            phases = phases.Where(phase => requestedPhases.Contains(phase.Name)).ToArray();
            if (phases.Length != requestedPhases.Count)
                throw new InvalidOperationException("Unknown composition diagnostic phase.");
        }

        Console.WriteLine("COMPOSITION: opt-in synthetic-only visible WPF diagnostic; no VM/BLE/API/network/device/input. " +
            "CompositionTarget.Rendering callbacks are NOT DWM/GPU Present counts or displayed FPS. " +
            "CPU is this process's CPU seconds / wall seconds (one-core equivalents), NOT whole-machine percent.");
        Console.WriteLine("COMPOSITION: 100 Hz sample timestamps; background writer appends 20 points every 200 ms; " +
            "voltage includes deterministic high-frequency noise and current includes square steps. " +
            "Each phase targets 6 s, excludes its first 1 s from measurement; no FPS assertions. " +
            "Trace diagnostics are sampled outside the timed interval.");
        try
        {
            window.Closed += onClosed;
            window.Show();
            await Dispatcher.Yield(DispatcherPriority.Loaded);
            lifetime.Token.ThrowIfCancellationRequested();
            HudTicker.Subscribe(ticks); // Passive counter; never invokes or replaces control ticks.
            observerSubscribed = true;
            producer = Task.Run(() => feed.RunAsync(lifetime.Token));
            var dpi = VisualTreeHelper.GetDpi(window);
            Console.WriteLine(FormattableString.Invariant($"COMPOSITION SIZE work_dip={work.Width:F1}x{work.Height:F1} window_dip={window.ActualWidth:F1}x{window.ActualHeight:F1} window_px~={window.ActualWidth * dpi.DpiScaleX:F0}x{window.ActualHeight * dpi.DpiScaleY:F0} dpi_scale={dpi.DpiScaleX:F3}x{dpi.DpiScaleY:F3} scope_dip={window.Scope.ActualWidth:F1}x{window.Scope.ActualHeight:F1} render_tier={RenderCapability.Tier >> 16} seed_samples={retainedSamples} window_s={window.Scope.WindowSeconds:F1} visible_channels={window.ScopeChannels.Count(channel => channel.Visible)}"));

            foreach (var phase in phases)
            {
                lifetime.Token.ThrowIfCancellationRequested();
                // Only public dependency properties/visual settings change. Keep
                // the backdrop loaded, visible and ticking even when fully covered.
                window.Backdrop.Density = phase.Density;
                window.ForegroundRoot.Background = phase.OpaqueRoot ? window.OpaqueBackground : null;
                window.Scope.Stacked = phase.Name != "overlay";
                window.Scope.Paused = phase.Paused;
                window.Scope.Visibility = phase.HideScope ? Visibility.Hidden : Visibility.Visible;
                window.Scope.CacheMode = phase.BitmapCacheScale is { } cacheScale ? new BitmapCache(cacheScale) : null;
                RenderOptions.SetEdgeMode(window.Scope, phase.Aliased ? EdgeMode.Aliased : EdgeMode.Unspecified);
                window.StageLabel.Text = "合成 composition 诊断 · " + phase.Name;
                Console.WriteLine(FormattableString.Invariant($"COMPOSITION BEGIN phase={phase.Name} density={phase.Density:F0} opaque_foreground_root={phase.OpaqueRoot} paused={phase.Paused} backdrop_loaded={window.Backdrop.IsLoaded} backdrop_visible={window.Backdrop.IsVisible}"));
                await Task.Delay(warmupMilliseconds, lifetime.Token);

                var collector = new CompositionObservations(window.Scope);
                var before = CompositionWork.Read(window.Scope, ticks, feed, window.Backdrop);
                process.Refresh();
                var cpuBefore = process.TotalProcessorTime;
                var startUtc = DateTime.UtcNow;
                var wallStart = Stopwatch.GetTimestamp();
                CompositionTarget.Rendering += collector.OnRendering;
                try
                {
                    await Task.Delay(measurementMilliseconds, lifetime.Token);
                }
                finally
                {
                    CompositionTarget.Rendering -= collector.OnRendering;
                }
                var wallSeconds = Stopwatch.GetElapsedTime(wallStart).TotalSeconds;
                Console.WriteLine($"WINDOW {phase.Name} {startUtc.Ticks} {DateTime.UtcNow.Ticks} {collector.PresentedChanges}");
                process.Refresh();
                var cpuSeconds = (process.TotalProcessorTime - cpuBefore).TotalSeconds;
                var after = CompositionWork.Read(window.Scope, ticks, feed, window.Backdrop);
                Console.WriteLine(FormattableString.Invariant($"COMPOSITION RESULT phase={phase.Name} measured_wall_s={wallSeconds:F3} callbacks={collector.Callbacks} callbacks_per_wall_s={collector.Callbacks / wallSeconds:F2} distinct_rendering_times={collector.DistinctRenderingTimes} hud_ticks={after.HudTicks - before.HudTicks} process_cpu_s={cpuSeconds:F3} process_cpu_s_per_wall_s={cpuSeconds / wallSeconds:F3} summary_revision_delta={CompositionDelta(after.SummaryRevision, before.SummaryRevision)} query_node_visits_delta={CompositionDelta(after.QueryVisits, before.QueryVisits)} batches={after.Batches - before.Batches} samples={after.Samples - before.Samples} target_budget_ms={before.HudInterval:F1}->{after.HudInterval:F1} hud_frame_cost_ms={before.HudCost:F3}->{after.HudCost:F3} particles={before.Particles}->{after.Particles} history_count={after.HistoryCount?.ToString(CultureInfo.InvariantCulture) ?? "n/a"}"));
                Console.WriteLine($"COMPOSITION TIMING phase={phase.Name} " +
                    $"callback_interval_ms[{CompositionDistribution(collector.CallbackIntervals)}] " +
                    $"newest_minus_presented_ms[{CompositionDistribution(collector.PresentationLag)}] " +
                    $"presented_change_interval_ms[{CompositionDistribution(collector.PresentedIntervals)}] " +
                    $"presented_advance_ms[{CompositionDistribution(collector.PresentedAdvances)}] " +
                    $"summary_change_interval_ms[{CompositionDistribution(collector.SummaryIntervals)}]");
                Console.WriteLine($"COMPOSITION WORK phase={phase.Name} presented_changes_observed={collector.PresentedChanges} " +
                    $"summary_changes_observed={collector.SummaryChanges} geometry_object_changes_observed={collector.GeometryChanges} " +
                    $"trace_columns={after.TraceColumns?.ToString(CultureInfo.InvariantCulture) ?? "n/a"} trace_geometry_points=[{after.TraceGeometryPoints}] " +
                    "scope_onrender_calls=n/a(no_production_counter) geometry_changes_are_observations_not_exact_rebuild_counts " +
                    $"backdrop_loaded={window.Backdrop.IsLoaded} backdrop_visible={window.Backdrop.IsVisible} " +
                    $"window_dip={window.ActualWidth.ToString("F1", CultureInfo.InvariantCulture)}x{window.ActualHeight.ToString("F1", CultureInfo.InvariantCulture)}");
            }
            Console.WriteLine("COMPOSITION DONE: all phases completed; closing only the diagnostic window.");
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
        {
            Console.WriteLine("COMPOSITION STOP: diagnostic window closed before all phases completed.");
        }
        finally
        {
            lifetime.Cancel();
            if (observerSubscribed) HudTicker.Unsubscribe(ticks);
            try { await producer; }
            catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
            finally
            {
                window.Closed -= onClosed;
                window.Close(); // Production controls unsubscribe via their normal Unloaded handlers.
            }
        }
    }

    private sealed record CompositionPhase(string Name, double Density, bool OpaqueRoot, bool Paused,
        bool Aliased = false, bool HideScope = false, double? BitmapCacheScale = null);

    private sealed class CompositionCheckWindow : Window
    {
        public IReadOnlyList<ScopeChannel> ScopeChannels { get; }
        public ScopeControl Scope { get; }
        public HudBackdrop Backdrop { get; } = new();
        public Grid ForegroundRoot { get; } = new();
        public TextBlock StageLabel { get; } = new();
        public Brush OpaqueBackground { get; }

        public CompositionCheckWindow(TelemetryRing ring)
        {
            Brush Trace(byte red, byte green, byte blue)
            {
                var brush = new SolidColorBrush(Color.FromRgb(red, green, blue));
                brush.Freeze();
                return brush;
            }
            // Match the production window's default visible channels without
            // constructing MainWindow (its constructor creates VM/API state).
            ScopeChannels = new ScopeChannel[]
            {
                new() { Key = "V", Label = "电压", Unit = "V", Stroke = Trace(0x8B, 0x7C, 0xFF), Selector = sample => sample.Voltage },
                new() { Key = "I", Label = "电流", Unit = "A", Stroke = Trace(0x3D, 0xDC, 0x97), Selector = sample => sample.Current },
                new() { Key = "P", Label = "功率", Unit = "W", Stroke = Trace(0xFF, 0xC8, 0x57), Selector = sample => sample.Power },
                new() { Key = "T", Label = "温度", Unit = "°C", Stroke = Trace(0xFF, 0x6F, 0xAE), Selector = sample => sample.Temperature },
                new() { Key = "E", Label = "能量", Unit = "Wh", Stroke = Trace(0x5A, 0xC8, 0xFA), Visible = false, Selector = sample => sample.EnergyWh },
                new() { Key = "Q", Label = "容量", Unit = "Ah", Stroke = Trace(0xA3, 0xA3, 0xB2), Visible = false, Selector = sample => sample.CapacityAh }
            };
            Title = "PanelCheck · synthetic composition diagnostic";
            ShowActivated = Environment.GetEnvironmentVariable("PSS_COMPOSITION_FOREGROUND") == "1";
            Topmost = ShowActivated;
            WindowStartupLocation = WindowStartupLocation.Manual;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = false;
            ResizeMode = ResizeMode.CanResize;
            UseLayoutRounding = true;
            SnapsToDevicePixels = true;
            FontFamily = (FontFamily)Application.Current.FindResource("Font.Ui");
            OpaqueBackground = (Brush)Application.Current.FindResource("Brush.Bg");
            Background = OpaqueBackground;
            TextOptions.SetTextFormattingMode(this, TextFormattingMode.Display);
            WindowChrome.SetWindowChrome(this, new WindowChrome
            {
                CaptionHeight = 46, ResizeBorderThickness = new Thickness(6),
                CornerRadius = new CornerRadius(0), GlassFrameThickness = new Thickness(0),
                UseAeroCaptionButtons = false
            });

            var host = new Grid();
            host.Children.Add(Backdrop);
            host.Children.Add(ForegroundRoot); // Opaque phase covers, never removes, the backdrop.
            ForegroundRoot.RowDefinitions.Add(new RowDefinition { Height = new GridLength(46) });
            ForegroundRoot.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            ForegroundRoot.RowDefinitions.Add(new RowDefinition { Height = new GridLength(30) });
            StageLabel.Style = (Style)Application.Current.FindResource("Text.Section");
            StageLabel.VerticalAlignment = VerticalAlignment.Center;
            StageLabel.Margin = new Thickness(14, 0, 14, 0);
            ForegroundRoot.Children.Add(StageLabel);

            var dashboard = Environment.GetEnvironmentVariable("PSS_COMPOSITION_VIEW") == "dashboard";
            UserControl view = dashboard ? new DashboardView() : new ScopeView();
            view.DataContext = new { Ring = ring };
            Scope = (ScopeControl)view.FindName(dashboard ? "TrendScope" : "Scope");
            if (!dashboard)
            {
                Scope.WindowSeconds = 30;
                Scope.SmoothScroll = true;
            }
            Console.WriteLine($"COMPOSITION VIEW {view.GetType().Name} smooth={Scope.SmoothScroll} stats={Scope.ComputeStats}");
            var navigation = new TabControl
            {
                Style = (Style)Application.Current.FindResource("Nav.TabControl"),
                Margin = new Thickness(14, 12, 14, 10),
                SelectedIndex = 0
            };
            navigation.Items.Add(new TabItem { Header = dashboard ? "仪表盘" : "示波器", Tag = dashboard ? "\uE9D9" : "\uE9F9", Content = view });
            Grid.SetRow(navigation, 1);
            ForegroundRoot.Children.Add(navigation);
            var footer = new TextBlock
            {
                Text = "SYNTHETIC ONLY · 100 Hz · 20 points / 200 ms · auto-close after comparison · no device / API / VM",
                Style = (Style)Application.Current.FindResource("Text.Mono"),
                VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(14, 0, 14, 0)
            };
            Grid.SetRow(footer, 2);
            ForegroundRoot.Children.Add(footer);
            Content = host;
        }
    }

    private sealed class CompositionSyntheticFeed(TelemetryRing ring)
    {
        private long _nextIndex;
        private long _batches;
        private long _liveSamples;
        public long Batches => Interlocked.Read(ref _batches);
        public long LiveSamples => Interlocked.Read(ref _liveSamples);

        public void Seed(int count)
        {
            for (var index = 0; index < count; index++) AddOne();
        }

        // Only the ring and private numerical state are accessed on the worker.
        // No dispatcher, visual, selector or dependency property crosses threads.
        public async Task RunAsync(CancellationToken token)
        {
            using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(200));
            while (await timer.WaitForNextTickAsync(token).ConfigureAwait(false))
            {
                for (var index = 0; index < 20; index++) AddOne();
                Interlocked.Add(ref _liveSamples, 20);
                Interlocked.Increment(ref _batches);
            }
        }

        private void AddOne()
        {
            var index = _nextIndex++;
            var seconds = index / 100.0;
            var hash = unchecked((uint)index * 747796405u + 2891336453u);
            hash = ((hash >> (int)((hash >> 28) + 4)) ^ hash) * 277803737u;
            var noise = ((hash >> 16) / 32767.5 - 1) * 0.006;
            var voltage = 24 + 0.016 * Math.Sin(2 * Math.PI * 3.1 * seconds) +
                0.007 * Math.Sin(2 * Math.PI * 37 * seconds) + noise;
            var current = (index % 160 < 80 ? 0.075 : 0.32) + noise * 0.15;
            ring.Add(new TelemetrySample(DateTimeOffset.UnixEpoch.AddTicks(index * (TimeSpan.TicksPerSecond / 100)),
                voltage, current, voltage * current, 32 + 0.3 * Math.Sin(seconds * 0.11),
                seconds * 0.0013, seconds * 0.00005, true, OperatingMode.Cv));
        }
    }

    private sealed class CompositionTickObserver : IHudAnimated
    {
        public long Count { get; private set; }
        public void HudTick(double seconds, double frameMs) => Count++;
    }

    // Reflection here is read-only diagnostics, never a mechanism to change
    // presentation state, invoke rendering or alter business logic.
    private static FieldInfo? CompositionField(string name) =>
        typeof(ScopeControl).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic);

    private readonly record struct CompositionWork(long? SummaryRevision, long? QueryVisits, int? HistoryCount,
        int? TraceColumns, string TraceGeometryPoints, long HudTicks, long Batches, long Samples,
        double HudInterval, double HudCost, bool Particles)
    {
        public static CompositionWork Read(ScopeControl scope, CompositionTickObserver ticks,
            CompositionSyntheticFeed feed, HudBackdrop backdrop)
        {
            var history = CompositionField("_history")?.GetValue(scope) as TelemetryHistory;
            var geometry = CompositionTraceGeometry(scope);
            return new CompositionWork(CompositionField("_summaryRevision")?.GetValue(scope) as long?,
                history?.QueryNodeVisits, history?.Count,
                CompositionField("_cachedColumns")?.GetValue(scope) as int?, geometry,
                ticks.Count, feed.Batches, feed.LiveSamples,
                HudTicker.IntervalMs, HudTicker.FrameCostMs, backdrop.ShowParticles);
        }
    }

    private static string CompositionTraceGeometry(ScopeControl scope)
    {
        if (CompositionField("_layers")?.GetValue(scope) is Array { Length: > 0 } layers)
            return $"raster_layers:{layers.OfType<object>().Count()}";
        if (CompositionField("_traceGeometry")?.GetValue(scope) is not StreamGeometry[] traces) return "n/a";
        return string.Join(",", traces.Select(trace => trace is null ? "none" :
            PathGeometry.CreateFromGeometry(trace).Figures.Sum(figure => 1 + figure.Segments.Sum(segment =>
                segment is PolyLineSegment poly ? poly.Points.Count : 1)).ToString(CultureInfo.InvariantCulture)));
    }

    private sealed class CompositionObservations
    {
        private readonly ScopeControl _scope;
        private readonly FieldInfo? _presented = CompositionField("_presented");
        private readonly FieldInfo? _newest = CompositionField("_newest");
        private readonly FieldInfo? _summary = CompositionField("_summaryRevision");
        private readonly FieldInfo? _geometry = CompositionField("_traceGeometry");
        private long? _lastCallback;
        private TimeSpan? _lastRenderingTime;
        private long? _lastPresentedTicks;
        private long? _lastPresentedChange;
        private long? _lastSummaryRevision;
        private long? _lastSummaryChange;
        private object?[] _lastGeometry = [];
        public long Callbacks { get; private set; }
        public long DistinctRenderingTimes { get; private set; }
        public long PresentedChanges { get; private set; }
        public long SummaryChanges { get; private set; }
        public long GeometryChanges { get; private set; }
        public List<double> CallbackIntervals { get; } = new(512);
        public List<double> PresentationLag { get; } = new(512);
        public List<double> PresentedIntervals { get; } = new(512);
        public List<double> PresentedAdvances { get; } = new(512);
        public List<double> SummaryIntervals { get; } = new(512);

        public CompositionObservations(ScopeControl scope) => _scope = scope;

        public void OnRendering(object? sender, EventArgs e)
        {
            var now = Stopwatch.GetTimestamp();
            Callbacks++;
            if (_lastCallback is { } lastCallback)
                CallbackIntervals.Add(Stopwatch.GetElapsedTime(lastCallback, now).TotalMilliseconds);
            _lastCallback = now;
            if (e is RenderingEventArgs rendering)
            {
                if (_lastRenderingTime == rendering.RenderingTime) return;
                _lastRenderingTime = rendering.RenderingTime;
                DistinctRenderingTimes++;
            }
            if (_presented?.GetValue(_scope) is DateTimeOffset presented &&
                _newest?.GetValue(_scope) is DateTimeOffset newest)
            {
                PresentationLag.Add((newest - presented).TotalMilliseconds);
                if (_lastPresentedTicks is { } previous && presented.UtcTicks != previous)
                {
                    PresentedChanges++;
                    PresentedAdvances.Add((presented.UtcTicks - previous) / (double)TimeSpan.TicksPerMillisecond);
                    if (_lastPresentedChange is { } lastChange)
                        PresentedIntervals.Add(Stopwatch.GetElapsedTime(lastChange, now).TotalMilliseconds);
                    _lastPresentedChange = now;
                }
                _lastPresentedTicks = presented.UtcTicks;
            }
            if (_summary?.GetValue(_scope) is long revision)
            {
                if (_lastSummaryRevision is { } previous && revision != previous)
                {
                    SummaryChanges++;
                    if (_lastSummaryChange is { } lastChange)
                        SummaryIntervals.Add(Stopwatch.GetElapsedTime(lastChange, now).TotalMilliseconds);
                    _lastSummaryChange = now;
                }
                _lastSummaryRevision = revision;
            }
            if (_geometry?.GetValue(_scope) is Array geometries)
            {
                if (_lastGeometry.Length != geometries.Length)
                {
                    _lastGeometry = new object?[geometries.Length];
                    for (var channel = 0; channel < geometries.Length; channel++)
                        _lastGeometry[channel] = geometries.GetValue(channel);
                }
                else
                {
                    for (var channel = 0; channel < geometries.Length; channel++)
                    {
                        var geometry = geometries.GetValue(channel);
                        if (!ReferenceEquals(_lastGeometry[channel], geometry)) GeometryChanges++;
                        _lastGeometry[channel] = geometry;
                    }
                }
            }
        }
    }

    private static string CompositionDelta(long? after, long? before) =>
        after is { } a && before is { } b ? (a - b).ToString(CultureInfo.InvariantCulture) : "n/a";

    private static string CompositionDistribution(List<double> values)
    {
        if (values.Count == 0) return "n=0 median=n/a p95=n/a max=n/a";
        var sorted = values.OrderBy(value => value).ToArray();
        var middle = sorted.Length / 2;
        var median = sorted.Length % 2 == 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
        var p95 = sorted[Math.Max(0, (int)Math.Ceiling(sorted.Length * 0.95) - 1)];
        return FormattableString.Invariant($"n={sorted.Length} median={median:F3} p95={p95:F3} max={sorted[^1]:F3}");
    }
}
