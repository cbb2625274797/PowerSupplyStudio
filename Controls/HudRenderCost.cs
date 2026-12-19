using System.Diagnostics;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// Measures what a redraw actually costs.
/// <para>
/// The ticker cannot time a frame by wrapping its own callback: that only
/// measures how long it took to invalidate the visuals, and the real work happens
/// later on the render pass. So each animated control wraps its
/// <c>OnRender</c> with <see cref="Begin"/> / <see cref="End"/>, which accumulate
/// the time spent drawing during one tick. The ticker reads and resets the
/// accumulator on its next callback, which is what makes the adaptive cadence and
/// the status-bar read-out reflect reality.
/// </para>
/// </summary>
public static class HudRenderCost
{
    private static readonly Stopwatch Watch = new();
    private static long _accumulatedTicks;
    private static int _depth;

    /// <summary>Starts timing a render pass. Nested calls are counted once.</summary>
    public static void Begin()
    {
        if (_depth++ == 0)
        {
            Watch.Start();
        }
    }

    /// <summary>Stops timing a render pass.</summary>
    public static void End()
    {
        if (--_depth > 0)
        {
            return;
        }

        _depth = 0;
        Watch.Stop();
        Interlocked.Add(ref _accumulatedTicks, Watch.ElapsedTicks);
        Watch.Reset();
    }

    /// <summary>
    /// Render time accumulated since the previous call, in milliseconds. Resets the
    /// accumulator. Returns 0 when nothing was drawn, which is the honest answer for
    /// a tick that produced no visual change.
    /// </summary>
    public static double TakeMilliseconds()
    {
        var ticks = Interlocked.Exchange(ref _accumulatedTicks, 0);
        return ticks * 1000.0 / Stopwatch.Frequency;
    }

    /// <summary>True while a render pass is being timed.</summary>
    public static bool IsMeasuring => _depth > 0;
}
