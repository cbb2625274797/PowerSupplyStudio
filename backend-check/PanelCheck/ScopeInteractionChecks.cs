using System.Collections;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    // Offline WPF checks only. Gesture starts are synthesized by setting the same
    // private state as mouse-down; point helpers execute the production calculations.
    // Capture and release/lost-capture events are real WPF, not OS mouse injection.
    private static async Task TestScopeInteraction()
    {
        var application = Application.Current;
        var shutdownMode = application.ShutdownMode;
        application.ShutdownMode = ShutdownMode.OnExplicitShutdown;
        try
        {
            foreach (var (name, test) in new (string, Action<ScopeInteractionHost>)[]
            {
                ("defaults, triangle-only hit testing and rendered ranges", CheckScopeHandles),
                ("cursor movement, channel selection, Scale and overlay", CheckScopeCursorMovement),
                ("live/paused background pan, threshold, bounds and resume", CheckScopePan),
                ("clear/reset, routed release, capture loss and no-left-button cleanup", CheckScopeCapture),
                ("empty/invalid/hidden data, finite guards and source resets", CheckScopeInteractionEdges)
            })
            {
                using var host = new ScopeInteractionHost();
                await Dispatcher.Yield(DispatcherPriority.ContextIdle);
                RenderInteractionScope(host.Scope);
                test(host);
                Console.WriteLine("PASS: offline WPF scope interaction - " + name);
            }
            Console.WriteLine("PASS: 5 offline scope interaction groups (render + production point helpers + synthesized routed events; no OS mouse input, VM, BLE or API)");
            if (Environment.GetEnvironmentVariable("PSS_SCOPE_PREVIEW") == "1")
                await ShowSyntheticScopePreview();
        }
        finally
        {
            application.ShutdownMode = shutdownMode;
        }
    }

    private sealed class ScopeInteractionHost : IDisposable
    {
        internal readonly TelemetryRing Ring = BuildInteractionRing();
        internal readonly ScopeChannel Voltage = new()
        {
            Key = "voltage", Label = "Voltage", Unit = "V", Stroke = Brushes.Cyan,
            Scale = 2, Selector = sample => sample.Voltage
        };
        internal readonly ScopeChannel Current = new()
        {
            Key = "current", Label = "Current", Unit = "A", Stroke = Brushes.Orange,
            Scale = 0.5, Selector = sample => sample.Current
        };
        internal readonly ScopeControl Scope;
        internal readonly Border CaptureTarget = new() { Background = Brushes.Transparent };
        private readonly Window _window;

        internal ScopeInteractionHost()
        {
            Scope = new ScopeControl
            {
                Ring = Ring, Channels = new[] { Voltage, Current }, Interactive = true,
                WindowSeconds = 10, SmoothScroll = false
            };
            var root = new Grid();
            root.RowDefinitions.Add(new RowDefinition());
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1) });
            root.Children.Add(Scope);
            Grid.SetRow(CaptureTarget, 1);
            root.Children.Add(CaptureTarget);
            // A real presentation source is needed for WPF capture. Keep the host
            // off-screen and non-activating; never move the user's desktop pointer.
            _window = new Window
            {
                Content = root, Width = 900, Height = 600, Left = -10000, Top = -10000,
                WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize,
                ShowActivated = false, ShowInTaskbar = false
            };
            _window.Show();
            _window.UpdateLayout();
        }

        public void Dispose()
        {
            Scope.ClearCursors();
            if (ReferenceEquals(Mouse.Captured, CaptureTarget)) CaptureTarget.ReleaseMouseCapture();
            _window.Close();
        }
    }

    private static TelemetryRing BuildInteractionRing()
    {
        var ring = new TelemetryRing(1024);
        for (var index = 0; index <= 600; index++)
        {
            var voltage = index % 101;
            var current = voltage * 2 - 100;
            ring.Add(new TelemetrySample(DateTimeOffset.UnixEpoch.AddMilliseconds(index * 100),
                voltage, current, voltage * current, 32, index * 0.01, index * 0.001, true, OperatingMode.Cv));
        }
        return ring;
    }

    private static void CheckScopeHandles(ScopeInteractionHost host)
    {
        var scope = host.Scope;
        scope.ShowCursors = true;
        RenderInteractionScope(scope);
        CheckNear(ReadScopeDouble(scope, "_cursorA"), 7, "default X1 age is .7 WindowSeconds");
        CheckNear(ReadScopeDouble(scope, "_cursorB"), 3, "default X2 age is .3 WindowSeconds");
        var handles = ScopeHandles(scope);
        Check(handles.Keys.Order().SequenceEqual(new[] { "X1", "X2", "Y1", "Y2" }), "both X and Y handle pairs render");
        foreach (var (name, geometry) in handles)
        {
            CheckTriangleOrientation(geometry, name, downward: name.StartsWith('X'));
            Check(HitScopeHandle(scope, HandleInteriorPoint(geometry, name)) == name, name + " triangle fill hits the correct handle");
            var corner = new Point(geometry.Bounds.Right - 0.2, geometry.Bounds.Bottom - 0.2);
            Check(geometry.Bounds.Contains(corner) && !geometry.FillContains(corner)
                  && HitScopeHandle(scope, corner) == "None", name + " bounding-box corner is not a handle hit");
        }
        CheckNear(handles["X1"].Bounds.Top, 8, "X1 downward triangle lies at plot top");
        CheckNear(handles["X2"].Bounds.Top, 8, "X2 downward triangle lies at plot top");
        CheckNear(HandleCenter(handles["X1"]).X, 12 + (scope.ActualWidth - 24) * 0.3, "X1 rendered time position");
        CheckNear(HandleCenter(handles["X2"]).X, 12 + (scope.ActualWidth - 24) * 0.7, "X2 rendered time position");
        var xLine = new Point(HandleCenter(handles["X1"]).X, 70);
        var yLine = new Point(150, HandleCenter(handles["Y1"]).Y);
        var before = ScopeCursorValues(scope);
        Check(HitScopeHandle(scope, xLine) == "None" && HitScopeHandle(scope, yLine) == "None",
            "cursor lines away from triangles route as background, not cursor handles");
        SetScopeHandle(scope, "None");
        InvokeScope(scope, "MoveCursor", xLine);
        InvokeScope(scope, "MoveCursor", yLine);
        Check(ScopeCursorValues(scope) == before, "line/background points cannot move cursors with no active handle");
        Check(HitScopeHandle(scope, new Point(double.NaN, 20)) == "None"
              && HitScopeHandle(scope, new Point(20, double.PositiveInfinity)) == "None", "nonfinite hit points are ignored");

        var voltageLane = ScopeLane(scope, host.Voltage);
        var currentLane = ScopeLane(scope, host.Current);
        CheckNear(voltageLane.Low, 21, "Voltage lower range: [0,100], 8% padding, Scale=2");
        CheckNear(voltageLane.High, 79, "Voltage upper range: [0,100], 8% padding, Scale=2");
        CheckNear(currentLane.Low, -232, "Current lower range: [-100,100], 8% padding, Scale=.5");
        CheckNear(currentLane.High, 232, "Current upper range: [-100,100], 8% padding, Scale=.5");
        var laneHeight = (scope.ActualHeight - 30) / 2;
        CheckNear(voltageLane.Bounds.Top, 8, "first stacked lane top");
        CheckNear(voltageLane.Bounds.Height, laneHeight, "first stacked lane height");
        CheckNear(currentLane.Bounds.Top, 8 + laneHeight, "second stacked lane top");
        CheckNear(currentLane.Bounds.Height, laneHeight, "second stacked lane height");
        CheckScopeYDefaults(scope, voltageLane);
        Check(scope.CursorSummary.Contains("Y Voltage Y1", StringComparison.Ordinal), "Y summary identifies selected channel");
    }

    private static void CheckScopeCursorMovement(ScopeInteractionHost host)
    {
        var scope = host.Scope;
        scope.ShowCursors = true;
        RenderInteractionScope(scope);
        var original = ScopeCursorValues(scope);
        SetScopeHandle(scope, "X1");
        InvokeScope(scope, "MoveCursor", new Point(12 + (scope.ActualWidth - 24) * 0.8, 100));
        CheckNear(ReadScopeDouble(scope, "_cursorA"), 2, "X1 movement uses plot x fraction");
        Check(ReadScopeDouble(scope, "_cursorB") == original.B && ReadScopeDouble(scope, "_cursorY1") == original.Y1
              && ReadScopeDouble(scope, "_cursorY2") == original.Y2, "moving X1 leaves the other three cursors unchanged");
        Check(!scope.Paused && scope.OffsetSeconds == 0, "cursor movement never pauses or pans live scope");
        InvokeScope(scope, "MoveCursor", new Point(-100, 100));
        CheckNear(ReadScopeDouble(scope, "_cursorA"), 10, "X movement clamps at the oldest viewport edge");
        SetScopeHandle(scope, "X2");
        InvokeScope(scope, "MoveCursor", new Point(scope.ActualWidth + 100, 100));
        CheckNear(ReadScopeDouble(scope, "_cursorB"), 0, "X movement clamps at the newest viewport edge");
        var xBefore = (ReadScopeDouble(scope, "_cursorA"), ReadScopeDouble(scope, "_cursorB"));
        scope.CursorChannel = host.Current;
        Check(double.IsNaN(ReadScopeDouble(scope, "_cursorY1")) && double.IsNaN(ReadScopeDouble(scope, "_cursorY2")),
            "channel change clears the old Y values before render");
        RenderInteractionScope(scope);
        var lane = ScopeLane(scope, host.Current);
        CheckScopeYDefaults(scope, lane);
        var y2Before = ReadScopeDouble(scope, "_cursorY2");
        SetScopeHandle(scope, "Y1");
        InvokeScope(scope, "MoveCursor", new Point(lane.Bounds.Left + 3, lane.Bounds.Top + lane.Bounds.Height * 0.25));
        CheckNear(ReadScopeDouble(scope, "_cursorY1"), lane.Low + (lane.High - lane.Low) * 0.75,
            "Y1 pixel position maps to the selected padded/scaled current range");
        Check(ReadScopeDouble(scope, "_cursorY2") == y2Before, "Y1 movement leaves Y2 unchanged");
        InvokeScope(scope, "MoveCursor", new Point(15, lane.Bounds.Top - 20));
        CheckNear(ReadScopeDouble(scope, "_cursorY1"), lane.High, "Y1 clamps above its own lane");
        SetScopeHandle(scope, "Y2");
        InvokeScope(scope, "MoveCursor", new Point(15, lane.Bounds.Bottom + 20));
        CheckNear(ReadScopeDouble(scope, "_cursorY2"), lane.Low, "Y2 clamps below its own lane");
        Check((ReadScopeDouble(scope, "_cursorA"), ReadScopeDouble(scope, "_cursorB")) == xBefore,
            "channel selection and Y movement preserve both X cursor ages");
        var finiteBefore = ScopeCursorValues(scope);
        InvokeScope(scope, "MoveCursor", new Point(double.NaN, 100));
        InvokeScope(scope, "MoveCursor", new Point(20, double.NegativeInfinity));
        Check(ScopeCursorValues(scope) == finiteBefore, "nonfinite cursor movement cannot corrupt cursor values");

        scope.CursorChannel = host.Voltage;
        RenderInteractionScope(scope);
        CheckScopeYDefaults(scope, ScopeLane(scope, host.Voltage));
        host.Voltage.Scale = 4;
        scope.ResetCursors();
        RenderInteractionScope(scope);
        var scaled = ScopeLane(scope, host.Voltage);
        CheckNear(scaled.Low, 35.5, "changing Scale narrows the padded lower range");
        CheckNear(scaled.High, 64.5, "changing Scale narrows the padded upper range");
        CheckScopeYDefaults(scope, scaled);
        scope.Stacked = false;
        scope.HudTick(0.3, 0);
        scope.ResetCursors();
        RenderInteractionScope(scope);
        var overlayVoltage = ScopeLane(scope, host.Voltage);
        var overlayCurrent = ScopeLane(scope, host.Current);
        Check(overlayVoltage.Bounds == overlayCurrent.Bounds, "overlay channels share plot bounds but keep independent scales");
        CheckNear(overlayVoltage.Bounds.Height, scope.ActualHeight - 30, "overlay Y mapping uses the complete plot height");
        host.Voltage.Visible = false;
        RenderInteractionScope(scope);
        Check(ReferenceEquals(scope.CursorChannel, host.Current) && !ScopeLanes(scope).Contains(host.Voltage),
            "hiding the selected channel switches Y selection and removes its stale lane");
        CheckScopeYDefaults(scope, ScopeLane(scope, host.Current));
        Check(scope.CursorSummary.Contains("Y Current Y1", StringComparison.Ordinal)
              && !scope.CursorSummary.Contains("Voltage", StringComparison.Ordinal), "hidden channel disappears from cursor summary");
    }

    private static void CheckScopePan(ScopeInteractionHost host)
    {
        var scope = host.Scope;
        var start = new Point(350, 260);
        var threshold = SystemParameters.MinimumHorizontalDragDistance;
        var distance = Math.Max(80, threshold + 20);
        foreach (var showCursors in new[] { false, true })
        {
            scope.ShowCursors = showCursors;
            RenderInteractionScope(scope);
            var before = ScopeCursorValues(scope);
            Check(!UpdateScopePan(scope, new Point(start.X + distance, start.Y)) && !scope.Paused,
                "unarmed background movement cannot pause or pan");
            ArmScopePan(scope, start);
            Check(!UpdateScopePan(scope, start) && !scope.Paused, "mouse-down/click without displacement does not pause");
            RaiseScopeButton(scope, UIElement.MouseLeftButtonUpEvent, MouseButton.Left);
            Check(!scope.Paused && !scope.IsMouseCaptured, "click release stays live and releases pending pan");
            ArmScopePan(scope, start);
            Check(!UpdateScopePan(scope, new Point(start.X + threshold * 0.5, start.Y)) && !scope.Paused,
                "movement below the horizontal system drag threshold stays live");
            Check(!UpdateScopePan(scope, new Point(start.X + distance, start.Y + distance * 2)) && !scope.Paused,
                "vertical-dominant movement does not start horizontal pan");
            Check(!UpdateScopePan(scope, new Point(double.PositiveInfinity, start.Y)) && !scope.Paused,
                "nonfinite pan position is ignored");
            Check(UpdateScopePan(scope, new Point(start.X + distance, start.Y)), "horizontal movement crosses the production pan threshold");
            Check(scope.Paused && scope.IsMouseCaptured && ReadScopeBool(scope, "_dragging"),
                "live background horizontal drag pauses and reacquires WPF capture");
            CheckNear(scope.OffsetSeconds, distance * scope.WindowSeconds / (scope.ActualWidth - 24),
                "live drag updates the newly frozen viewport offset");
            Check(ScopeCursorValues(scope).Equals(before), "background pan preserves cursor values even while ShowCursors is enabled");
            RaiseScopeButton(scope, UIElement.MouseLeftButtonUpEvent, MouseButton.Left);
            CheckScopeGestureEnded(scope, "background drag release");
            var frozenPresented = (DateTimeOffset)Field(scope, "_presented").GetValue(scope)!;
            host.Ring.Add(new TelemetrySample(frozenPresented.AddSeconds(1), 77, 0.5, 38.5, 33, 0, 0, true, OperatingMode.Cv));
            scope.HudTick(0.1, 0);
            RenderInteractionScope(scope);
            Check((DateTimeOffset)Field(scope, "_presented").GetValue(scope)! == frozenPresented, "paused drag keeps its frozen sample boundary");
            scope.Paused = false;
            scope.HudTick(0.1, 0);
            RenderInteractionScope(scope);
            Check(scope.OffsetSeconds == 0 && host.Voltage.Last == 77, "resume returns to the new live sample and zero offset");
        }

        scope.Paused = true;
        scope.ShowCursors = true;
        RenderInteractionScope(scope);
        ArmScopePan(scope, start);
        Check(UpdateScopePan(scope, new Point(start.X + distance, start.Y)), "paused cursor-mode background drag still pans");
        CheckNear(scope.OffsetSeconds, distance * scope.WindowSeconds / (scope.ActualWidth - 24), "paused drag uses the same horizontal mapping");
        UpdateScopePan(scope, new Point(start.X + 100000, start.Y));
        var presented = (DateTimeOffset)Field(scope, "_presented").GetValue(scope)!;
        var oldest = (DateTimeOffset)Field(scope, "_oldest").GetValue(scope)!;
        CheckNear(scope.OffsetSeconds, (presented - oldest).TotalSeconds - scope.WindowSeconds, "pan clamps at retained-history bound");
        UpdateScopePan(scope, new Point(start.X - 100000, start.Y));
        CheckNear(scope.OffsetSeconds, 0, "pan clamps at live end");
        RaiseScopeButton(scope, UIElement.MouseLeftButtonUpEvent, MouseButton.Left);
    }

    private static void CheckScopeCapture(ScopeInteractionHost host)
    {
        var scope = host.Scope;
        scope.ShowCursors = true;
        RenderInteractionScope(scope);
        ArmScopeCursor(scope, "X1");
        var released = RaiseScopeButton(scope, UIElement.MouseLeftButtonUpEvent, MouseButton.Left);
        Check(released.Handled, "synthesized routed mouse-up handles an active cursor drag");
        CheckScopeGestureEnded(scope, "cursor mouse-up");
        ArmScopeCursor(scope, "Y1");
        Check(host.CaptureTarget.CaptureMouse(), "another WPF element can take capture");
        CheckScopeGestureEnded(scope, "actual WPF cursor capture loss");
        host.CaptureTarget.ReleaseMouseCapture();
        ArmScopePan(scope, new Point(350, 260));
        Check(host.CaptureTarget.CaptureMouse(), "capture can be taken from pending pan");
        CheckScopeGestureEnded(scope, "actual WPF pending-pan capture loss");
        host.CaptureTarget.ReleaseMouseCapture();

        ArmScopeCursor(scope, "X2");
        scope.ClearCursors();
        CheckScopeGestureEnded(scope, "ClearCursors");
        CheckScopeCursorsCleared(scope, "ClearCursors removes all four values immediately");
        Check(ScopeHandles(scope).Count == 0 && scope.CursorSummary.Length == 0, "ClearCursors removes summary and hit targets immediately");
        RenderInteractionScope(scope);
        RenderInteractionScope(scope);
        CheckScopeCursorsCleared(scope, "clear remains cleared across multiple renders");
        Check(ScopeHandles(scope).Count == 0, "clear does not silently reseed Y handles");
        scope.Paused = true;
        Put(scope, "_offset", 1.25);
        ArmScopePan(scope, new Point(350, 260));
        scope.ResetCursors();
        CheckScopeGestureEnded(scope, "ResetCursors");
        CheckNear(ReadScopeDouble(scope, "_cursorA"), 8.25, "reset X1 includes current paused offset");
        CheckNear(ReadScopeDouble(scope, "_cursorB"), 4.25, "reset X2 includes current paused offset");
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 4, "reset restores both handle pairs on render");
        CheckScopeYDefaults(scope, ScopeLane(scope, host.Voltage));
        var rightClick = RaiseScopeButton(scope, UIElement.MouseRightButtonDownEvent, MouseButton.Right);
        RenderInteractionScope(scope);
        Check(rightClick.Handled && ScopeHandles(scope).Count == 0, "synthesized routed right-click clears rather than resets cursors");
        CheckScopeCursorsCleared(scope, "right-click clears all cursor values");
        scope.ResetCursors();
        RenderInteractionScope(scope);
        ArmScopeCursor(scope, "Y2");
        scope.ShowCursors = false;
        CheckScopeGestureEnded(scope, "hiding cursors");
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 0, "hidden cursors have no hit targets");
        scope.ShowCursors = true;
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 4, "enabling cursors automatically reseeds both pairs");
        ArmScopeCursor(scope, "X1");
        scope.Paused = false;
        CheckScopeGestureEnded(scope, "resume during cursor drag");
        CheckNear(scope.OffsetSeconds, 0, "resume clears paused offset");
        if (Mouse.LeftButton == MouseButtonState.Released)
        {
            ArmScopeCursor(scope, "X2");
            scope.RaiseEvent(new MouseEventArgs(Mouse.PrimaryDevice, 0) { RoutedEvent = Mouse.MouseMoveEvent });
            CheckScopeGestureEnded(scope, "routed mouse move without left button");
        }
        else Console.WriteLine("SKIP: no-left-button routed-event check while an external physical button is held");
        scope.Interactive = false;
        var before = ScopeCursorValues(scope);
        RaiseScopeButton(scope, UIElement.MouseRightButtonDownEvent, MouseButton.Right);
        RaiseScopeButton(scope, UIElement.MouseLeftButtonDownEvent, MouseButton.Left);
        Check(ScopeCursorValues(scope) == before && !scope.IsMouseCaptured, "noninteractive scope ignores routed button input");
    }

    private static void CheckScopeInteractionEdges(ScopeInteractionHost host)
    {
        var scope = host.Scope;
        scope.ShowCursors = true;
        RenderInteractionScope(scope);
        scope.SetCursors(2, 4);
        var before = ScopeCursorValues(scope);
        foreach (var invalid in new[] { double.NaN, double.PositiveInfinity, double.NegativeInfinity })
        {
            scope.SetCursors(invalid, 1);
            Check(ScopeCursorValues(scope) == before, "nonfinite first SetCursors argument is ignored atomically");
        }
        scope.SetCursors(-10, 100);
        CheckNear(ReadScopeDouble(scope, "_cursorA"), 0, "SetCursors clamps negative ages");
        CheckNear(ReadScopeDouble(scope, "_cursorB"), 10, "SetCursors clamps ages beyond the viewport");
        scope.SetCursors(2, double.PositiveInfinity);
        Check(double.IsNaN(ReadScopeDouble(scope, "_cursorB")), "nonfinite optional cursor B is absent");
        RenderInteractionScope(scope);
        Check(!ScopeHandles(scope).ContainsKey("X2"), "absent optional X2 leaves no stale geometry");
        scope.SetCursors(2, null);
        RenderInteractionScope(scope);
        Check(!ScopeHandles(scope).ContainsKey("X2"), "SetCursors preserves its optional-B public contract");
        scope.ResetCursors();
        RenderInteractionScope(scope);
        scope.Measure(new Size(40, 40));
        scope.Arrange(new Rect(0, 0, 40, 40));
        RenderInteractionScope(scope, updateLayout: false);
        Check(ScopeHandles(scope).Count == 0 && ScopeLanes(scope).Count == 0, "narrow render early-return clears all stale hit data");
        scope.InvalidateMeasure();
        host.Voltage.Visible = host.Current.Visible = false;
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 0 && ScopeLanes(scope).Count == 0 && scope.CursorSummary.Length == 0,
            "all-hidden channels clear cursor hit data and summary");
        host.Voltage.Visible = host.Current.Visible = true;
        RenderInteractionScope(scope);
        scope.Channels = new[]
        {
            new ScopeChannel { Key = "invalid", Label = "Invalid", Selector = _ => double.NaN },
            new ScopeChannel { Key = "infinity", Label = "Infinity", Selector = _ => double.PositiveInfinity }
        };
        scope.ResetCursors();
        RenderInteractionScope(scope);
        Check(ScopeLanes(scope).Count == 0 && ScopeHandles(scope).Keys.All(name => name is "X1" or "X2"),
            "nonfinite-only channels expose no Y lane or Y handle");
        Check(!scope.CursorSummary.Contains("Y Invalid", StringComparison.Ordinal), "nonfinite data does not invent a Y measurement");
        scope.Channels = new[] { host.Voltage, host.Current };
        RenderInteractionScope(scope);
        ArmScopeCursor(scope, "X1");
        scope.Ring = new TelemetryRing(16);
        CheckScopeGestureEnded(scope, "source replacement");
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 0 && ScopeLanes(scope).Count == 0 && scope.CursorSummary.Length == 0,
            "empty source replacement has no stale cursor geometry or summary");
        RaiseScopeButton(scope, UIElement.MouseLeftButtonDownEvent, MouseButton.Left);
        Check(!scope.IsMouseCaptured && !scope.Paused, "empty source does not arm background pan");
        scope.Ring!.Add(new TelemetrySample(DateTimeOffset.UnixEpoch, 0, 0, 0, 20, 0, 0, true, OperatingMode.Cv));
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 0 && ScopeLanes(scope).Count == 0, "one sample cannot produce stale cursor lanes");
        scope.Ring = host.Ring;
        scope.ResetCursors();
        RenderInteractionScope(scope);
        ArmScopePan(scope, new Point(350, 260));
        host.Ring.Clear();
        RenderInteractionScope(scope);
        CheckScopeGestureEnded(scope, "ring epoch clear");
        Check(ScopeHandles(scope).Count == 0 && ScopeLanes(scope).Count == 0 && scope.CursorSummary.Length == 0,
            "ring epoch clear drops cursor geometry before empty-data return");
        scope.Ring = null;
        RenderInteractionScope(scope);
        Check(ScopeHandles(scope).Count == 0 && ScopeLanes(scope).Count == 0, "null ring is safe");
    }

    private static object? InvokeScope(ScopeControl scope, string name, params object?[] arguments) =>
        typeof(ScopeControl).GetMethod(name, Private)!.Invoke(scope, arguments);
    private static double ReadScopeDouble(ScopeControl scope, string name) => (double)Field(scope, name).GetValue(scope)!;
    private static bool ReadScopeBool(ScopeControl scope, string name) => (bool)Field(scope, name).GetValue(scope)!;
    private static (double A, double B, double Y1, double Y2) ScopeCursorValues(ScopeControl scope) =>
        (ReadScopeDouble(scope, "_cursorA"), ReadScopeDouble(scope, "_cursorB"), ReadScopeDouble(scope, "_cursorY1"), ReadScopeDouble(scope, "_cursorY2"));
    private static void SetScopeHandle(ScopeControl scope, string name) =>
        Put(scope, "_dragCursor", Enum.Parse(Field(scope, "_dragCursor").FieldType, name));
    private static string HitScopeHandle(ScopeControl scope, Point point) => InvokeScope(scope, "HitCursorHandle", point)!.ToString()!;
    private static bool UpdateScopePan(ScopeControl scope, Point point) => (bool)InvokeScope(scope, "UpdatePan", point)!;
    private static IDictionary ScopeLanes(ScopeControl scope) => (IDictionary)Field(scope, "_cursorLanes").GetValue(scope)!;
    private static Dictionary<string, Geometry> ScopeHandles(ScopeControl scope)
    {
        var source = (IDictionary)Field(scope, "_cursorHandles").GetValue(scope)!;
        return source.Keys.Cast<object>().ToDictionary(key => key.ToString()!, key => (Geometry)source[key]!);
    }
    private static (double Low, double High, Rect Bounds) ScopeLane(ScopeControl scope, ScopeChannel channel)
    {
        var lane = ScopeLanes(scope)[channel]!;
        var type = lane.GetType();
        return ((double)type.GetProperty("Low")!.GetValue(lane)!, (double)type.GetProperty("High")!.GetValue(lane)!,
            (Rect)type.GetProperty("Bounds")!.GetValue(lane)!);
    }
    private static Point HandleCenter(Geometry geometry) => new(geometry.Bounds.Left + geometry.Bounds.Width / 2,
        geometry.Bounds.Top + geometry.Bounds.Height / 2);
    private static Point HandleInteriorPoint(Geometry geometry, string name) => name.StartsWith('X')
        ? HandleCenter(geometry)
        : new Point(geometry.Bounds.Left + geometry.Bounds.Width / 3, geometry.Bounds.Top + geometry.Bounds.Height / 2);
    private static void ArmScopePan(ScopeControl scope, Point start)
    {
        Check(scope.CaptureMouse(), "offline host obtains WPF capture for synthesized background press");
        Put(scope, "_dragStartX", start.X);
        Put(scope, "_dragStartY", start.Y);
        Put(scope, "_dragOffset", scope.OffsetSeconds);
        Put(scope, "_dragging", false);
        Put(scope, "_panPending", true);
    }
    private static void ArmScopeCursor(ScopeControl scope, string handle)
    {
        Check(scope.CaptureMouse(), "offline host obtains WPF capture for synthesized cursor press");
        SetScopeHandle(scope, handle);
        Put(scope, "_cursorDragging", true);
        scope.Cursor = handle.StartsWith('X') ? Cursors.SizeWE : Cursors.SizeNS;
    }
    private static MouseButtonEventArgs RaiseScopeButton(ScopeControl scope, RoutedEvent routedEvent, MouseButton button)
    {
        var args = new MouseButtonEventArgs(Mouse.PrimaryDevice, 0, button) { RoutedEvent = routedEvent };
        scope.RaiseEvent(args);
        return args;
    }
    private static void CheckScopeGestureEnded(ScopeControl scope, string label)
    {
        Check(!scope.IsMouseCaptured && !ReadScopeBool(scope, "_panPending") && !ReadScopeBool(scope, "_dragging")
              && !ReadScopeBool(scope, "_cursorDragging") && Field(scope, "_dragCursor").GetValue(scope)!.ToString() == "None",
            label + " releases capture and clears both gesture states");
        Check(scope.ReadLocalValue(FrameworkElement.CursorProperty) == DependencyProperty.UnsetValue,
            label + " removes the temporary resize cursor");
    }
    private static void CheckScopeCursorsCleared(ScopeControl scope, string label)
    {
        var values = ScopeCursorValues(scope);
        Check(double.IsNaN(values.A) && double.IsNaN(values.B) && double.IsNaN(values.Y1) && double.IsNaN(values.Y2), label);
    }
    private static void CheckScopeYDefaults(ScopeControl scope, (double Low, double High, Rect Bounds) lane)
    {
        CheckNear(ReadScopeDouble(scope, "_cursorY1"), lane.Low + (lane.High - lane.Low) * 2 / 3, "Y1 default uses the upper two-thirds range value");
        CheckNear(ReadScopeDouble(scope, "_cursorY2"), lane.Low + (lane.High - lane.Low) / 3, "Y2 default uses the lower one-third range value");
    }
    private static void CheckNear(double actual, double expected, string label) =>
        Check(double.IsFinite(actual) && Math.Abs(actual - expected) <= Math.Max(1, Math.Abs(expected)) * 1e-6,
            $"{label}: expected {expected:R}, got {actual:R}");
    private static void CheckTriangleOrientation(Geometry geometry, string name, bool downward)
    {
        var points = new List<Point>();
        foreach (var figure in geometry.GetFlattenedPathGeometry().Figures)
        {
            points.Add(figure.StartPoint);
            foreach (var segment in figure.Segments)
            {
                if (segment is LineSegment line) points.Add(line.Point);
                if (segment is PolyLineSegment polyline) points.AddRange(polyline.Points);
            }
        }
        var vertices = points.Distinct().ToArray();
        Check(vertices.Length == 3, name + " handle is a triangle");
        var minimum = vertices.Min(point => downward ? point.Y : point.X);
        var maximum = vertices.Max(point => downward ? point.Y : point.X);
        Check(maximum > minimum && vertices.Count(point => Math.Abs((downward ? point.Y : point.X) - minimum) < 0.01) == 2
              && vertices.Count(point => Math.Abs((downward ? point.Y : point.X) - maximum) < 0.01) == 1,
            name + (downward ? " points downward from a top base" : " points rightward from a left base"));
    }
    private static void RenderInteractionScope(ScopeControl scope, bool updateLayout = true)
    {
        scope.InvalidateVisual();
        if (updateLayout) scope.UpdateLayout();
        // Invoke the production render pass synchronously; no composition-clock
        // sleeps or device sampling is required to refresh geometry dictionaries.
        var visual = new DrawingVisual();
        using (var dc = visual.RenderOpen()) InvokeScope(scope, "OnRender", dc);
        var target = new RenderTargetBitmap(Math.Max(1, (int)Math.Ceiling(scope.ActualWidth)),
            Math.Max(1, (int)Math.Ceiling(scope.ActualHeight)), 96, 96, PixelFormats.Pbgra32);
        target.Render(visual);
    }

    private static async Task ShowSyntheticScopePreview()
    {
        var ring = new TelemetryRing(18000);
        var index = 0;
        void AddSample()
        {
            var time = index++ * 0.01;
            var voltage = 24 + 2 * Math.Sin(time * 2);
            var current = 0.5 + 0.15 * Math.Sin(time * 3 + 0.5);
            ring.Add(new TelemetrySample(DateTimeOffset.UnixEpoch.AddSeconds(time), voltage, current,
                voltage * current, 32 + Math.Sin(time * 0.3), time * 0.003, time * 0.0001, true, OperatingMode.Cv));
        }
        for (var i = 0; i <= 6000; i++) AddSample();
        var channels = new ScopeChannel[]
        {
            new() { Key = "voltage", Label = "Voltage", Unit = "V", Stroke = Brushes.Cyan, Selector = sample => sample.Voltage },
            new() { Key = "current", Label = "Current", Unit = "A", Stroke = Brushes.Orange, Selector = sample => sample.Current },
            new() { Key = "power", Label = "Power", Unit = "W", Stroke = Brushes.Violet, Selector = sample => sample.Power },
            new() { Key = "temperature", Label = "Temperature", Unit = "°C", Stroke = Brushes.LimeGreen, Visible = false, Selector = sample => sample.Temperature },
            new() { Key = "energy", Label = "Energy", Unit = "Wh", Stroke = Brushes.Gold, Visible = false, Selector = sample => sample.EnergyWh },
            new() { Key = "capacity", Label = "Capacity", Unit = "Ah", Stroke = Brushes.DeepSkyBlue, Visible = false, Selector = sample => sample.CapacityAh }
        };
        var view = new ScopeView { DataContext = new { Ring = ring } };
        var scope = (ScopeControl)view.FindName("Scope");
        scope.Channels = channels;
        scope.WindowSeconds = 10;
        scope.SmoothScroll = false;
        scope.ShowCursors = true;
        var window = new Window
        {
            Title = "Power Supply Studio · 合成波形交互验证", Content = view,
            Width = 1340, Height = 810, MinWidth = 960, MinHeight = 560,
            Background = new SolidColorBrush(Color.FromRgb(12, 11, 18))
        };
        var closed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        window.Closed += (_, _) => closed.TrySetResult();
        var timer = new DispatcherTimer(DispatcherPriority.Background) { Interval = TimeSpan.FromMilliseconds(50) };
        timer.Tick += (_, _) =>
        {
            for (var i = 0; i < 5; i++) AddSample();
            scope.HudTick(0.05, 0);
        };
        try
        {
            window.Show();
            timer.Start();
            Console.WriteLine("PREVIEW: independent ScopeView with synthetic telemetry; close this window to finish PanelCheck. No MainWindow, VM, BLE or API is created.");
            await closed.Task;
        }
        finally
        {
            timer.Stop();
            window.Close();
        }
    }
}
