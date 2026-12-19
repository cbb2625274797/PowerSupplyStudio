using System.Diagnostics;
using System.Windows;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

public interface IHudAnimated
{
    void HudTick(double seconds, double frameMs);
}

/// <summary>One UI-thread clock for all visible HUD controls. The WPF composition
/// callback is a scheduling opportunity, not proof of a displayed frame.</summary>
public static class HudTicker
{
    private static readonly List<WeakReference<IHudAnimated>> Subscribers = [];
    private static long _last;
    private static TimeSpan? _lastRenderingTime;
    private static bool _running;
    private static double _smoothedFrameMs = 1.0;

    public const double TargetHz = 120;
    public const double IntervalMs = 1000.0 / TargetHz;
    public static double FrameCostMs => _smoothedFrameMs;
    public static bool IsThrottled => FrameCostMs > IntervalMs;

    public static void Subscribe(IHudAnimated control)
    {
        ArgumentNullException.ThrowIfNull(control);
        foreach (var reference in Subscribers)
            if (reference.TryGetTarget(out var target) && ReferenceEquals(target, control)) return;
        Subscribers.Add(new(control));
        if (_running) return;
        _running = true;
        _last = Stopwatch.GetTimestamp();
        _lastRenderingTime = null;
        CompositionTarget.Rendering += OnRendering;
    }

    public static void Unsubscribe(IHudAnimated control)
    {
        Subscribers.RemoveAll(r => !r.TryGetTarget(out var target) || ReferenceEquals(target, control));
        StopIfEmpty();
    }

    private static void StopIfEmpty()
    {
        if (!_running || Subscribers.Count != 0) return;
        CompositionTarget.Rendering -= OnRendering;
        _running = false;
    }

    private static void OnRendering(object? sender, EventArgs e)
    {
        var time = ((RenderingEventArgs)e).RenderingTime;
        if (_lastRenderingTime == time) return;
        _lastRenderingTime = time;
        var now = Stopwatch.GetTimestamp();
        var seconds = Math.Min(0.25, Stopwatch.GetElapsedTime(_last, now).TotalSeconds);
        _last = now;
        var cost = HudRenderCost.TakeMilliseconds();
        if (cost > 0) _smoothedFrameMs += (cost - _smoothedFrameMs) * 0.2;

        // Tick every distinct composition opportunity. An 8.33 ms timer would
        // skip alternate refreshes on a 144/160 Hz screen. Never queue catch-up frames.
        for (int i = Subscribers.Count - 1; i >= 0; i--)
        {
            if (i >= Subscribers.Count) continue;
            if (!Subscribers[i].TryGetTarget(out var target)) Subscribers.RemoveAt(i);
            else if (target is not UIElement { IsVisible: false }) target.HudTick(seconds, _smoothedFrameMs);
        }
        StopIfEmpty();
    }
}
