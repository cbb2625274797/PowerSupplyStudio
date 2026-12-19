using System.IO;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    static async Task TestScope()
    {
        var ring = new TelemetryRing(8000);
        var view = new ScopeView { DataContext = new { Ring = ring } };
        var scope = (ScopeControl)view.FindName("Scope");
        var channels = (IReadOnlyList<ScopeChannel>)typeof(PowerSupplyStudio.MainWindow)
            .GetMethod("BuildChannels", BindingFlags.Static | BindingFlags.NonPublic)!.Invoke(null, null)!;
        scope.Channels = channels;
        var t0 = DateTimeOffset.UnixEpoch;
        void Add(int i)
        {
            var v = 24 + 0.01 * Math.Sin(i * 0.17);
            var a = 0.12 + 0.02 * Math.Sin(i * 0.037);
            ring.Add(new TelemetrySample(t0.AddMilliseconds(i * 10), v, a, v * a,
                32 + Math.Sin(i * 0.005), i * 0.00001, i * 0.000001, true, OperatingMode.Cv));
        }
        void Layout(int w = 1340, int h = 810)
        {
            view.Measure(new Size(w,h));
            view.Arrange(new Rect(0,0,w,h));
            view.UpdateLayout();
        }
        void Draw(string name)
        {
            var target = new RenderTargetBitmap((int)view.ActualWidth,(int)view.ActualHeight,96,96, PixelFormats.Pbgra32);
            target.Render(view);
            if (Environment.GetEnvironmentVariable("PSS_TEST_PREVIEW") is not string path) return;
            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(target));
            using var output = File.Create(Path.Combine(path, name + ".png"));
            encoder.Save(output);
        }
        void Tick(double dt = 0.3)
        {
            scope.HudTick(dt, 0);
            Layout();
        }
        void Wheel(int delta)
        {
            var args = new MouseWheelEventArgs(Mouse.PrimaryDevice, 0, delta) { RoutedEvent = Mouse.MouseWheelEvent };
            scope.RaiseEvent(args);
            Check(args.Handled, "wheel not handled");
        }
        for (int i=0; i<=6000; i++) Add(i);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        Layout();
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        Tick();
        Draw("tracks");
        Check(scope.TimeBaseText.Contains("100 Hz") && scope.TimeBaseText.Contains("3001 点"), "timebase: " + scope.TimeBaseText);
        Wheel(60); Wheel(60); Wheel(120);
        Check(scope.TargetWindow == 5, "rapid wheel lost a step");
        Tick();
        Check(scope.WindowSeconds == 5, "5 seconds");
        Wheel(2400); Tick();
        Check(scope.WindowSeconds == 0.5 && scope.TimeBaseText.Contains("51 点"), "min: " + scope.TimeBaseText);
        Wheel(-2400); Tick();
        Check(scope.WindowSeconds == 3600, "max");
        scope.ZoomTo(30); Tick();
        scope.Paused = true;
        scope.ZoomTo(10, 0.25); Tick();
        Check(Math.Abs(scope.OffsetSeconds-15)<0.00001, "paused pointer anchor");
        Check(Math.Abs(channels[4].Selector(ring.Latest!.Value) - 0.06) < 1e-7 && Math.Abs(channels[0].Last - (24 + 0.01*Math.Sin(4500*0.17))) < 1e-7, "stats outside window");
        scope.ShowCursors = true;
        scope.SetCursors(1, 2); Tick();
        Check(scope.CursorSummary.Contains("1.000"), "cursor delta");
        var cursorChannelSelector = (ComboBox)view.FindName("CursorChannelSelector");
        bool HasVisualText(DependencyObject element, string text)
        {
            if (element is TextBlock label && label.Text == text) return true;
            for (var i = 0; i < VisualTreeHelper.GetChildrenCount(element); i++)
                if (HasVisualText(VisualTreeHelper.GetChild(element, i), text)) return true;
            return false;
        }
        Check(HasVisualText(cursorChannelSelector, scope.CursorChannel!.Label), "closed Y selector displays the channel label");
        cursorChannelSelector.SetCurrentValue(Selector.SelectedItemProperty, channels[1]);
        Tick();
        Check(scope.CursorChannel == channels[1] && scope.CursorSummary.Contains("Y " + channels[1].Label)
              && HasVisualText(cursorChannelSelector, channels[1].Label), "Y selector binding, label and measurement unit follow the selected channel");
        scope.ShowCursors = false;
        scope.Paused = false;
        Tick();
        Check(scope.OffsetSeconds == 0, "return to live");
        for (int i=6001; i<=6020; i++) Add(i);
        Tick(0.016);
        var first = channels[0].Last;
        Tick(0.08);
        Check(channels[0].Last != first && channels[0].Last != ring.Latest!.Value.Voltage, "no gradual real sample display");
        scope.SmoothScroll = false; Tick();
        Check(channels[0].Last == ring.Latest!.Value.Voltage && ring.Count == 6021, "direct data");
        scope.SmoothScroll = true;
        ((RadioButton)view.FindName("Overlay")).RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
        Find<Button>(view).Single(b => b.Content as string == "全部显示").RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
        Tick();
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        Layout();
        Check(!scope.Stacked && channels.All(c => c.Visible), "overlay all");
        Draw("overlay");
        Layout(960,560); Draw("compact");
        Check(scope.ActualWidth > 500, "minimum plot width");
        ring.Clear(); Tick();
        Check(double.IsNaN(channels[0].Last), "stale after clear");
        await TestIndexedScope();
        TestDashboardTrendScroll();
        TestRasterTrace();
        await TestSmoothScrollSummaryWork();
        await TestScopeCursorIndexing();
        await TestScopeInteraction();
        TestTraceGapGeometry();
        Console.WriteLine("PASS: WPF scope wheel, bounds, 100 Hz counts, anchor, statistics, cursors, resume, batch playback, six-channel overlay, reset, indexed rendering, frozen selectors, visible cursor bounds, sparse traces, invalid gaps");
    }

    static async Task TestIndexedScope()
    {
        var ring = new TelemetryRing(36000);
        var view = new ScopeView { DataContext = new { Ring = ring } };
        var scope = (ScopeControl)view.FindName("Scope");
        var channels = (IReadOnlyList<ScopeChannel>)typeof(PowerSupplyStudio.MainWindow)
            .GetMethod("BuildChannels", BindingFlags.Static | BindingFlags.NonPublic)!.Invoke(null, null)!;
        foreach (var channel in channels) channel.Visible = true;
        scope.Channels = channels;
        scope.Stacked = false;
        scope.WindowSeconds = 360;
        scope.HudTick(0.3, 0);
        var start = DateTimeOffset.UnixEpoch;
        for (var i = 0; i < ring.Capacity; i++)
        {
            var voltage = i == 18000 ? 50 : 24;
            ring.Add(new TelemetrySample(start.AddMilliseconds(i * 10), voltage, 0.5, voltage * 0.5,
                32, i * 0.0001, i * 0.00001, true, OperatingMode.Cv));
        }
        view.Measure(new Size(1340, 810));
        view.Arrange(new Rect(0, 0, 1340, 810));
        view.UpdateLayout();
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        var target = new RenderTargetBitmap((int)view.ActualWidth, (int)view.ActualHeight, 96, 96, PixelFormats.Pbgra32);
        target.Render(view);
        var history = (TelemetryHistory)Field(scope, "_history").GetValue(scope)!;
        Check(history.Count == ring.Capacity && channels[0].Max == 50 && channels[0].Min == 24,
            "indexed render keeps full history, exact stats and narrow spike");

        history.ResetQueryDiagnostics();
        ring.Add(new TelemetrySample(start.AddMilliseconds(ring.Capacity * 10), 23.5, 0.5, 11.75,
            32, 3.6, 0.36, true, OperatingMode.Cv));
        scope.HudTick(0.033, 0);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        target.Render(view);
        var columns = (int)Field(scope, "_cachedColumns").GetValue(scope)!;
        Check(history.Count == ring.Capacity && channels[0].Min == 23.5 && channels[0].Max == 50,
            "indexed render incrementally handles ring wrap without losing retained extrema");
        Check(history.QueryNodeVisits < (long)columns * channels.Count * 64,
            $"full-history query work stays viewport-bounded: {history.QueryNodeVisits} visits for {columns} columns");

        scope.Paused = true;
        target.Render(view);
        var frozenLatest = channels[0].Last;
        var frozenVersion = (TelemetryVersion)Field(scope, "_historyVersion").GetValue(scope)!;
        for (var i = 0; i < 100; i++)
            ring.Add(new TelemetrySample(start.AddMilliseconds((ring.Capacity + i) * 10), 22, 0.5, 11,
                33, 3.7 + i * 0.0001, 0.37 + i * 0.00001, true, OperatingMode.Cv));
        Check(channels[0].Last == frozenLatest && history.Count == ring.Capacity && ring.Version != frozenVersion,
            "paused scope retains its independent history while live ring wraps");

        var retainedLast = history[history.Count - 1];
        var retainedRevision = history.Revision;
        var replacement = new ScopeChannel
        {
            Key = "retained-test", Label = "Retained", Unit = "V", Stroke = Brushes.Cyan,
            Selector = sample => sample.Voltage + 1000
        };
        scope.Channels = channels.Take(5).Append(replacement).ToArray();
        target.Render(view);
        var replacementRange = history.Query(5, 0, history.Count);
        Check(history.Revision > retainedRevision && history.Count == ring.Capacity
              && history[history.Count - 1].Equals(retainedLast)
              && replacementRange.Min == 1023.5 && replacementRange.Max == 1050,
            "paused channel replacement rebuilds selectors only over frozen raw history");
        Check((TelemetryVersion)Field(scope, "_historyVersion").GetValue(scope)! == frozenVersion
              && ring.Version != frozenVersion && channels[0].Last == frozenLatest,
            "paused selector rebuild must not pull live ring changes");

        scope.Paused = false;
        scope.HudTick(0.033, 0);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        target.Render(view);
        Check(channels[0].Last == 22 && channels[0].Max == 50,
            "resumed scope returns to latest samples without losing the retained spike");
    }

    static async Task TestSmoothScrollSummaryWork()
    {
        var ring = new TelemetryRing(8000);
        var view = new ScopeView { DataContext = new { Ring = ring } };
        var scope = (ScopeControl)view.FindName("Scope");
        var channels = (IReadOnlyList<ScopeChannel>)typeof(PowerSupplyStudio.MainWindow)
            .GetMethod("BuildChannels", BindingFlags.Static | BindingFlags.NonPublic)!.Invoke(null, null)!;
        foreach (var channel in channels) channel.Visible = true;
        scope.Channels = channels;
        scope.SmoothScroll = true;
        scope.WindowSeconds = 30;
        var start = DateTimeOffset.UnixEpoch;
        for (var i = 0; i <= 3000; i++)
        {
            var voltage = 24 + 0.01 * Math.Sin(i * 0.17);
            ring.Add(new TelemetrySample(start.AddMilliseconds(i * 10), voltage, 0.12, voltage * 0.12,
                32 + Math.Sin(i * 0.005), i * 0.00001, i * 0.000001, true, OperatingMode.Cv));
        }

        view.Measure(new Size(1340, 810));
        view.Arrange(new Rect(0, 0, 1340, 810));
        view.UpdateLayout();
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        var target = new RenderTargetBitmap((int)view.ActualWidth, (int)view.ActualHeight, 96, 96, PixelFormats.Pbgra32);
        target.Render(view);
        var history = (TelemetryHistory)Field(scope, "_history").GetValue(scope)!;
        for (var i = 3001; i <= 3020; i++)
        {
            var voltage = 24 + 0.01 * Math.Sin(i * 0.17);
            ring.Add(new TelemetrySample(start.AddMilliseconds(i * 10), voltage, 0.12, voltage * 0.12,
                32 + Math.Sin(i * 0.005), i * 0.00001, i * 0.000001, true, OperatingMode.Cv));
        }
        scope.HudTick(0.033, 0);
        target.Render(view);
        history.ResetQueryDiagnostics();
        var revisionBefore = (long)Field(scope, "_summaryRevision").GetValue(scope)!;
        for (var frame = 0; frame < 8; frame++)
        {
            scope.HudTick(0.033, 0);
            target.Render(view);
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        }

        var revisionAfter = (long)Field(scope, "_summaryRevision").GetValue(scope)!;
        var rebuilds = revisionAfter - revisionBefore;
        var columns = (int)Field(scope, "_cachedColumns").GetValue(scope)!;
        Check(rebuilds >= 3, $"continuous smooth scroll advances cached summaries: {rebuilds} rebuilds");
        Check(columns <= 1024, $"dense traces stay within the render geometry budget: {columns} columns");
        Check(history.QueryNodeVisits < rebuilds * channels.Count * 64L,
            $"dense smooth summaries avoid per-column tree queries: {history.QueryNodeVisits} visits for {rebuilds} rebuilds");

        var bucketFirst = (int[])Field(scope, "_bucketFirst").GetValue(scope)!;
        var bucketEnd = (int[])Field(scope, "_bucketEnd").GetValue(scope)!;
        var colMin = (double[])Field(scope, "_colMin").GetValue(scope)!;
        var colMax = (double[])Field(scope, "_colMax").GetValue(scope)!;
        var colMinIndex = (int[])Field(scope, "_colMinIndex").GetValue(scope)!;
        var colMaxIndex = (int[])Field(scope, "_colMaxIndex").GetValue(scope)!;
        var rangeStats = (TelemetryRange[])Field(scope, "_rangeStats").GetValue(scope)!;
        var presented = (DateTimeOffset)Field(scope, "_presented").GetValue(scope)!;
        var first = history.LowerBound(presented - TimeSpan.FromSeconds(scope.WindowSeconds));
        var end = history.UpperBound(presented);
        for (var channel = 0; channel < channels.Count; channel++)
        {
            var expectedRange = history.Query(channel, first, end);
            Check(rangeStats[channel] == expectedRange, $"channel {channel} range stats match the indexed oracle");
            for (var column = 0; column < columns; column++)
            {
                var expected = history.Query(channel, bucketFirst[column], bucketEnd[column]);
                var slot = channel * columns + column;
                Check(expected.Count == 0
                    ? colMinIndex[slot] == -1 && colMaxIndex[slot] == -1
                    : colMin[slot] == expected.Min && colMax[slot] == expected.Max
                      && colMinIndex[slot] == expected.MinIndex && colMaxIndex[slot] == expected.MaxIndex,
                    $"channel {channel}, column {column} matches indexed bucket oracle");
            }
        }
    }

    static async Task TestScopeCursorIndexing()
    {
        var ring = new TelemetryRing(32);
        var start = DateTimeOffset.UnixEpoch;
        var channel = new ScopeChannel
        {
            Key = "trace", Label = "Trace", Unit = "V", Stroke = Brushes.Cyan,
            Selector = sample => sample.Voltage
        };
        var view = new ScopeView { DataContext = new { Ring = ring } };
        var scope = (ScopeControl)view.FindName("Scope");
        scope.Channels = new[] { channel };
        scope.WindowSeconds = 10;
        scope.SmoothScroll = true;
        scope.ShowCursors = true;
        var points = new (double Seconds, double Value)[]
        {
            (0, 10), (1, 20), (2, 30), (2, 31), (3, 40), (4, 45),
            (5, 50), (5, 51), (6, 60)
        };
        foreach (var (seconds, value) in points)
            ring.Add(new TelemetrySample(start.AddSeconds(seconds), value, 0.5, value * 0.5,
                30, 0, 0, true, OperatingMode.Cv));

        view.Measure(new Size(960, 600));
        view.Arrange(new Rect(0, 0, 960, 600));
        view.UpdateLayout();
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        scope.Paused = true;
        var target = new RenderTargetBitmap(960, 600, 96, 96, PixelFormats.Pbgra32);

        Put(scope, "_presented", start.AddSeconds(5));
        scope.SetCursors(0, null);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        target.Render(view);
        Check(scope.CursorSummary.Contains("Trace 51.000 V", StringComparison.Ordinal),
            "cursor at a duplicate visible endpoint selects the last duplicate: " + scope.CursorSummary);

        Put(scope, "_presented", start.AddSeconds(5.5));
        scope.SetCursors(0, null);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        target.Render(view);
        Check(scope.CursorSummary.Contains("Trace 51.000 V", StringComparison.Ordinal),
            "smooth-scroll cursor edge floors to the last visible sample instead of selecting future data: " + scope.CursorSummary);

        scope.SetCursors(3.5, null);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        target.Render(view);
        Check(scope.CursorSummary.Contains("Trace 31.000 V", StringComparison.Ordinal),
            "cursor timestamp ties consistently select the last duplicate sample: " + scope.CursorSummary);
    }

    static StreamGeometry BuildTraceGeometry(params (double Seconds, double Value)[] points)
    {
        var ring = new TelemetryRing(16);
        var start = DateTimeOffset.UnixEpoch;
        var channel = new ScopeChannel
        {
            Key = "trace", Label = "Trace", Unit = "V", Stroke = Brushes.Cyan,
            Selector = sample => sample.Voltage
        };
        var channels = new[] { channel };
        var scope = new ScopeControl { Ring = ring, Channels = channels };
        foreach (var (seconds, value) in points)
            ring.Add(new TelemetrySample(start.AddSeconds(seconds), value, 0, 0, 20, 0, 0, true, OperatingMode.Cv));

        typeof(ScopeControl).GetMethod("PullSamples", Private)!.Invoke(scope, null);
        var history = (TelemetryHistory)Field(scope, "_history").GetValue(scope)!;
        var newest = start.AddSeconds(points[^1].Seconds);
        typeof(ScopeControl).GetMethod("EnsureSummary", Private)!.Invoke(scope,
            [5, channels, 0, history.Count, newest, 10.0, false]);
        var geometry = (StreamGeometry)typeof(ScopeControl).GetMethod("TraceGeometry", Private)!.Invoke(scope,
            [0, channel, 0.0, 4.0, 0.0, 4.0, 0.0, 4.0])!;
        return geometry;
    }

    static void TestDashboardTrendScroll()
    {
        var ring = new TelemetryRing(4096);
        var dashboard = new DashboardView { DataContext = new { Ring = ring } };
        var trend = (ScopeControl)dashboard.FindName("TrendScope");
        trend.Channels = new[] { new ScopeChannel { Stroke = Brushes.Cyan, Selector = s => s.Voltage } };
        Check(trend.SmoothScroll && trend.WindowSeconds == 30 && !trend.ComputeStats,
            "dashboard uses smooth 30-second trend without publishing scope statistics");
        var start = DateTimeOffset.UnixEpoch;
        void Add(int i) => ring.Add(new TelemetrySample(start.AddMilliseconds(i * 10),
            24 + Math.Sin(i * 0.1), 0, 0, 32, 0, 0, true, OperatingMode.Cv));
        for (var i = 0; i <= 3000; i++) Add(i);
        dashboard.Measure(new Size(1500, 900));
        dashboard.Arrange(new Rect(0, 0, 1500, 900));
        var target = new RenderTargetBitmap(1500, 900, 96, 96, PixelFormats.Pbgra32);
        DateTimeOffset Draw(double elapsed)
        {
            trend.HudTick(elapsed, 0);
            dashboard.UpdateLayout();
            target.Render(dashboard);
            return (DateTimeOffset)Field(trend, "_presented").GetValue(trend)!;
        }
        var initial = Draw(0);
        Check(initial == start.AddSeconds(30), "dashboard pulls the initial history");
        for (var i = 3001; i <= 3020; i++) Add(i);
        var batch = Draw(0.04);
        var step1 = Draw(1d / 120);
        var step2 = Draw(1d / 120);
        var newest = start.AddMilliseconds(30200);
        Check(initial <= batch && batch < step1 && step1 < step2 && step2 < newest,
            "dashboard advances between BLE batches without jumping to the newest point");
        Check(Draw(0.2) == newest && Draw(0.04) == newest, "dashboard catches up without extrapolating");
        // A steady stream should build a bounded reserve, not drain each batch
        // before its successor arrives. Then simulate a 60 ms late notification.
        var index = 3020;
        for (int b = 0; b < 12; b++)
        {
            for (int j = 0; j < 20; j++) Add(++index);
            newest = start.AddMilliseconds(index * 10);
            var before = Draw(0);
            var after = Draw(0.2);
            Check(after > before && after <= newest && newest - after < TimeSpan.FromMilliseconds(180),
                "bounded batch lag without extrapolation");
        }
        var normal = Draw(0);
        var late = Draw(0.06);
        Check(late > normal && late < newest, "late BLE batch does not stall playback");
        Check(Draw(0.25) == newest, "interrupted stream stops at last real sample");
        for (int j = 0; j < 19; j++) Add(++index);
        newest = start.AddMilliseconds(++index * 10);
        ring.Add(new TelemetrySample(newest, 0, 0, 0, 32, 0, 0, false, OperatingMode.Fault));
        Check(Draw(0) == newest, "fault bypasses playback reserve");
        Console.WriteLine("PASS: dashboard 30 s smooth trend, late batch, fault and no extrapolation");
    }

    static void TestRasterTrace()
    {
        var ring = new TelemetryRing(4096);
        var channel = new ScopeChannel { Stroke = Brushes.Cyan, Selector = s => s.Voltage };
        var scope = new ScopeControl { Channels = new[] { channel }, Ring = ring, WindowSeconds = 30 };
        var start = DateTimeOffset.UnixEpoch;
        for (var i = 0; i <= 3000; i++)
        {
            var value = i == 750 ? 10 : i >= 1400 && i <= 1600 ? double.NaN : 1;
            ring.Add(new TelemetrySample(start.AddMilliseconds(10 * i), value, 0, 0, 20, 0, 0, true, OperatingMode.Cv));
        }
        scope.Measure(new Size(1024, 330));
        scope.Arrange(new Rect(0, 0, 1024, 330));
        var target = new RenderTargetBitmap(1024, 330, 96, 96, PixelFormats.Pbgra32);
        scope.UpdateLayout();
        target.Render(scope);
        var layers = (Array)Field(scope, "_layers").GetValue(scope)!;
        Check(layers.Length == 1 && layers.GetValue(0) != null, "30 s uses a raster layer");
        var layer = layers.GetValue(0)!;
        object? Read(string name) => layer.GetType().GetField(name)!.GetValue(layer);
        var bitmap = (WriteableBitmap)Read("Bitmap")!;
        var width = bitmap.PixelWidth;
        var height = bitmap.PixelHeight;
        var pixels = new int[width * height];
        bitmap.CopyPixels(pixels, width * 4, 0);
        bool HasInk(int x, int rows) => Enumerable.Range(0, rows).Any(y => pixels[y * width + x] != 0);
        Check(HasInk(width / 4, height / 5), "single-sample peak reaches top of raster at its timestamp");
        Check(!HasInk(width / 2, height), "invalid interval remains transparent");
        Check(HasInk(width * 3 / 4, height), "constant trace resumes after gap");

        scope.SmoothScroll = true;
        for (var i = 3001; i <= 3020; i++)
            ring.Add(new TelemetrySample(start.AddMilliseconds(10 * i), i == 3020 ? 50 : 1, 0, 0, 20, 0, 0, true, OperatingMode.Cv));
        scope.HudTick(0.033, 0);
        scope.UpdateLayout();
        target.Render(scope);
        var snapshot = (long)Read("Ticks")!;
        scope.HudTick(0.033, 0);
        scope.UpdateLayout();
        target.Render(scope);
        Check((long)Read("Ticks")! == snapshot && ((DateTimeOffset)Field(scope, "_presented").GetValue(scope)!).UtcTicks > snapshot,
            $"smooth scroll translates the cached layer within a batch: {snapshot} -> {Read("Ticks")}, presented={((DateTimeOffset)Field(scope, "_presented").GetValue(scope)!).UtcTicks}");
        Check((double)Read("High")! < 50, "future spike does not enter current scale");
        scope.HudTick(0.25, 0);
        scope.UpdateLayout();
        target.Render(scope);
        Check((double)Read("High")! > 50, "revealed peak refreshes layer scale");
        Console.WriteLine("PASS: raster timestamps, single spike, invalid gap, constant trace, scroll reuse and future sample exclusion");
    }

    static void TestTraceGapGeometry()
    {
        var sparse = BuildTraceGeometry((0, 1), (10, 2)).ToString();
        Check(sparse.Count(c => c == 'M') == 1 && sparse.Contains("L", StringComparison.Ordinal),
            $"low-rate valid samples remain connected across sample-free pixel columns (path={sparse})");

        var withInvalidGap = BuildTraceGeometry((0, 1), (2.5, double.NaN), (5, 2), (10, 3)).ToString();
        Check(withInvalidGap.Count(c => c == 'M') == 2 && withInvalidGap.Count(c => c == 'L') == 1,
            $"nonfinite-only bucket starts a new figure while a following sparse bucket remains connected (path={withInvalidGap})");
    }
}
