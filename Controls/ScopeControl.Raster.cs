using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace PowerSupplyStudio.Controls;

public sealed partial class ScopeControl
{
    // Separate surfaces allow independent autoscale without repainting every other trace.
    private sealed class TraceLayer
    {
        public WriteableBitmap? Bitmap;
        public ScopeChannel? Channel;
        public long Revision, Ticks;
        public double Window, Low, High, Scale;
        public int End;
        public bool Focused;
    }

    private TraceLayer?[] _layers = [];
    private int[] _pixels = [];
    private int _stride, _rows;

    private void DrawRasterTrace(DrawingContext dc, int c, ScopeChannel channel, int first, int end,
        Rect lane, double low, double high, ScopeChannel? focus)
    {
        if (_layers.Length != _rangeStats.Length) _layers = new TraceLayer?[_rangeStats.Length];
        var layer = _layers[c] ??= new TraceLayer();
        // Bound texture cost on high-DPI displays; no full-screen allocation per animation step.
        _stride = Math.Min(2048, (int)Math.Ceiling(lane.Width));
        _rows = Math.Min(640, (int)Math.Ceiling(lane.Height));
        var age = (_summaryNewestTicks - layer.Ticks) / (double)TimeSpan.TicksPerSecond;
        var sameSize = layer.Bitmap?.PixelWidth == _stride && layer.Bitmap.PixelHeight == _rows;
        var ratio = (layer.High - layer.Low) / (high - low);
        var sameRange = low == layer.Low && high == layer.High;
        // Small changes in autoscale can be expressed exactly as a vertical transform
        // only when the previous image did not clip any sample at the lane edges.
        var reusableRange = sameRange || (channel.Scale <= 1 && ratio is > 0.95 and < 1.05 &&
            Math.Abs(layer.Low - low) < 0.05 * (high - low));
        if (sameSize && layer.Channel == channel && layer.Scale == channel.Scale &&
            layer.Focused == (focus == channel) && layer.Revision == _summaryHistoryRevision &&
            layer.Window == _summaryWindow && reusableRange && layer.End > first &&
            end >= layer.End && end - layer.End <= 32 &&
            (age == 0 || (!Paused && SmoothScroll && age > 0 && age <= 0.25)))
        {
            var destination = new Rect(lane.Left - age * lane.Width / _summaryWindow,
                lane.Top + (high - layer.High) / (high - low) * lane.Height, lane.Width, lane.Height * ratio);
            dc.PushClip(new RectangleGeometry(lane));
            dc.DrawImage(layer.Bitmap, destination);
            DrawTraceTail(dc, channel, layer.End, end, lane, low, high, focus);
            dc.Pop();
            return;
        }

        if (!sameSize) layer.Bitmap = new WriteableBitmap(_stride, _rows, 96, 96, PixelFormats.Pbgra32, null);
        var size = _stride * _rows;
        if (_pixels.Length < size) _pixels = new int[size];
        else Array.Clear(_pixels, 0, size);
        EnsureColumns(first, end);
        RasterTrace(c, channel, first, end, low, high, lane.Height, focus);
        layer.Bitmap!.WritePixels(new Int32Rect(0, 0, _stride, _rows), _pixels, _stride * 4, 0);
        layer.Channel = channel;
        layer.Scale = channel.Scale;
        layer.Focused = focus == channel;
        layer.Window = _summaryWindow;
        layer.Revision = _summaryHistoryRevision;
        layer.Ticks = _summaryNewestTicks;
        layer.Low = low;
        layer.High = high;
        layer.End = end;
        dc.DrawImage(layer.Bitmap, lane);
    }

    // Only connect the samples revealed since the cached snapshot. No look-ahead.
    private void DrawTraceTail(DrawingContext dc, ScopeChannel channel, int cachedEnd, int end, Rect lane,
        double low, double high, ScopeChannel? focus)
    {
        if (cachedEnd == end) return;
        var geometry = new StreamGeometry();
        using (var context = geometry.Open())
        {
            var started = false;
            for (var i = cachedEnd - 1; i < end; i++)
            {
                var sample = _history![i];
                var y = lane.Bottom - (channel.Selector(sample) - low) / (high - low) * lane.Height;
                if (!double.IsFinite(y)) { started = false; continue; }
                var x = lane.Right - (_summaryNewestTicks - sample.Timestamp.UtcTicks) *
                    lane.Width / (_summaryWindow * TimeSpan.TicksPerSecond);
                var point = new Point(x, Math.Clamp(y, lane.Top, lane.Bottom));
                if (started) context.LineTo(point, true, false);
                else context.BeginFigure(point, false, false);
                started = true;
            }
        }
        geometry.Freeze();
        dc.DrawGeometry(null, CachedPen(channel.Stroke, focus == channel ? 2.3 : 1.6, PenLineJoin.Bevel), geometry);
    }

    private void RasterTrace(int c, ScopeChannel channel, int first, int end, double low, double high,
        double height, ScopeChannel? focus)
    {
        var color = ((SolidColorBrush)channel.Stroke).Color;
        var radius = (focus == channel ? 1.15 : 0.8) * Math.Min(1, _rows / height);
        var scale = (_stride - 1) / (_summaryWindow * TimeSpan.TicksPerSecond);
        var previous = default(Point);
        var started = false;
        void Add(int index, double value)
        {
            var x = _stride - 1 - (_summaryNewestTicks - _history![index].Timestamp.UtcTicks) * scale;
            var y = (1 - (value - low) / (high - low)) * (_rows - 1);
            if (!double.IsFinite(y)) { started = false; return; }
            var point = new Point(Math.Clamp(x, 0, _stride - 1), Math.Clamp(y, 0, _rows - 1));
            RasterLine(started ? previous : point, point, color, radius);
            previous = point;
            started = true;
        }

        // At 30 s / 100 Hz preserve every sample at its own timestamp, so a
        // fractional scroll never reassigns a peak to a different column.
        if (end - first <= 4096)
        {
            for (var i = first; i < end; i++) Add(i, channel.Selector(_history![i]));
            return;
        }
        for (var column = 0; column < _cachedColumns; column++)
        {
            var slot = c * _cachedColumns + column;
            var min = _colMinIndex[slot];
            var max = _colMaxIndex[slot];
            if (min < 0)
            {
                if (_bucketEnd[column] > _bucketFirst[column]) started = false;
                continue;
            }
            if (max < min) Add(max, _colMax[slot]);
            Add(min, _colMin[slot]);
            if (max > min) Add(max, _colMax[slot]);
        }
    }

    // Walk the longer axis, blending fractional coverage on the two edges.
    private void RasterLine(Point a, Point b, Color color, double radius)
    {
        var steep = Math.Abs(b.Y - a.Y) > Math.Abs(b.X - a.X);
        if (steep) (a, b) = (new Point(a.Y, a.X), new Point(b.Y, b.X));
        if (b.X < a.X) (a, b) = (b, a);
        var slope = b.X > a.X ? (b.Y - a.Y) / (b.X - a.X) : 0;
        var halfWidth = radius * Math.Sqrt(1 + slope * slope);
        var limit = steep ? _stride : _rows;
        var last = Math.Min((steep ? _rows : _stride) - 1, (int)(b.X + 0.5));
        for (var u = Math.Max(0, (int)(a.X + 0.5)); u <= last; u++)
        {
            var center = a.Y + (Math.Clamp(u, a.X, b.X) - a.X) * slope;
            var from = Math.Max(0, (int)(center - halfWidth + 0.5));
            var to = Math.Min(limit - 1, (int)(center + halfWidth + 0.5));
            for (var v = from; v <= to; v++)
            {
                var alpha = (int)(255 * Math.Clamp(halfWidth + 0.5 - Math.Abs(v - center), 0, 1));
                var index = steep ? u * _stride + v : v * _stride + u;
                if (alpha <= (_pixels[index] >>> 24)) continue;
                _pixels[index] = (alpha << 24) | ((color.R * alpha / 255) << 16) |
                    ((color.G * alpha / 255) << 8) | (color.B * alpha / 255);
            }
        }
    }
}
