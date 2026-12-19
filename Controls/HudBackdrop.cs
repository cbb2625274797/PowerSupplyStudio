using System.Windows;
using System.Windows.Media;

namespace PowerSupplyStudio.Controls;

/// <summary>
/// Ambient background: a few large, soft, slowly drifting colour blooms over a
/// neutral base, finished with a vignette. It replaces the earlier
/// grid-and-scanline treatment, which read as a dated game HUD.
/// <para>
/// Rendering is deliberately cheap: the blooms are radial gradients filled as
/// plain ellipses, there is no bitmap effect, and all gradient/particle brushes are
/// frozen and cached instead of allocated on the render path. Under load the ticker reports a large frame cost
/// and the control drops its dust layer rather than dropping frames.
/// </para>
/// </summary>
public sealed class HudBackdrop : FrameworkElement, IHudAnimated
{
    private const int BloomCount = 5;
    private const int ParticleCount = 34;

    private static readonly Color[] BloomColors =
    [
        Color.FromRgb(0x8B, 0x7C, 0xFF), // violet
        Color.FromRgb(0xFF, 0x6F, 0xAE), // rose
        Color.FromRgb(0x5A, 0xC8, 0xFA), // sky
        Color.FromRgb(0x3D, 0xDC, 0x97), // green
        Color.FromRgb(0x6B, 0x5C, 0xFF)  // deep violet
    ];

    private const int BrushLevels = 16;
    private const byte MaxBloomAlpha = 120;
    private const byte MaxParticleAlpha = 92;
    private static readonly Brush BackgroundBrush = CreateBackgroundBrush();
    private static readonly Brush VignetteBrush = CreateVignetteBrush();
    private static readonly Brush[][] BloomBrushes = CreateBloomBrushes();
    private static readonly Brush[] ParticleBrushes = CreateParticleBrushes();

    private readonly VisualCollection _visuals;
    private readonly DrawingVisual _visual = new();
    private readonly Random _random = new(0xA11CE);

    private readonly double[] _bloomX = new double[BloomCount];
    private readonly double[] _bloomY = new double[BloomCount];
    private readonly double[] _bloomRadius = new double[BloomCount];
    private readonly double[] _bloomSpeedX = new double[BloomCount];
    private readonly double[] _bloomSpeedY = new double[BloomCount];
    private readonly double[] _bloomPhase = new double[BloomCount];

    private readonly double[] _particleX = new double[ParticleCount];
    private readonly double[] _particleY = new double[ParticleCount];
    private readonly double[] _particleSize = new double[ParticleCount];
    private readonly double[] _particleSpeed = new double[ParticleCount];
    private readonly double[] _particlePhase = new double[ParticleCount];

    private double _time;
    private double _seededWidth;
    private double _seededHeight;
    private bool _seeded;

    public HudBackdrop()
    {
        _visuals = new VisualCollection(this) { _visual };
        IsHitTestVisible = false;
        ClipToBounds = true;
        Loaded += (_, _) => HudTicker.Subscribe(this);
        Unloaded += (_, _) => HudTicker.Unsubscribe(this);
    }

    protected override int VisualChildrenCount => _visuals.Count;

    protected override Visual GetVisualChild(int index) => _visuals[index];

    public static readonly DependencyProperty DensityProperty = DependencyProperty.Register(
        nameof(Density), typeof(double), typeof(HudBackdrop),
        new FrameworkPropertyMetadata(1.0, FrameworkPropertyMetadataOptions.AffectsRender));

    /// <summary>0 disables the backdrop, 1 is the default look.</summary>
    public double Density
    {
        get => (double)GetValue(DensityProperty);
        set => SetValue(DensityProperty, value);
    }

    /// <summary>False hides the drifting dust, leaving only the colour blooms.</summary>
    public bool ShowParticles => true;

    public void HudTick(double seconds, double frameMs)
    {
        _time += seconds;

        InvalidateVisual();
    }

    private static Brush CreateBackgroundBrush()
    {
        var brush = new SolidColorBrush(Color.FromRgb(0x0B, 0x0B, 0x0F));
        brush.Freeze();
        return brush;
    }

    private static Brush CreateVignetteBrush()
    {
        var brush = new RadialGradientBrush
        {
            GradientOrigin = new Point(0.5, 0.5),
            Center = new Point(0.5, 0.5),
            RadiusX = 0.75,
            RadiusY = 0.75
        };
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(0, 0, 0, 0), 0.45));
        brush.GradientStops.Add(new GradientStop(Color.FromArgb(120, 0, 0, 0), 1));
        brush.Freeze();
        return brush;
    }

    private static Brush[][] CreateBloomBrushes()
    {
        var brushes = new Brush[BloomCount][];
        for (var i = 0; i < BloomCount; i++)
        {
            var color = BloomColors[i % BloomColors.Length];
            brushes[i] = new Brush[BrushLevels];
            for (var level = 0; level < BrushLevels; level++)
            {
                var alpha = (byte)(MaxBloomAlpha * level / (BrushLevels - 1));
                var brush = new RadialGradientBrush
                {
                    GradientOrigin = new Point(0.5, 0.5),
                    Center = new Point(0.5, 0.5),
                    RadiusX = 0.5,
                    RadiusY = 0.5
                };
                brush.GradientStops.Add(new GradientStop(Color.FromArgb(alpha, color.R, color.G, color.B), 0));
                brush.GradientStops.Add(new GradientStop(Color.FromArgb((byte)(alpha / 3), color.R, color.G, color.B), 0.45));
                brush.GradientStops.Add(new GradientStop(Color.FromArgb(0, color.R, color.G, color.B), 1));
                brush.Freeze();
                brushes[i][level] = brush;
            }
        }

        return brushes;
    }

    private static Brush[] CreateParticleBrushes()
    {
        var brushes = new Brush[BrushLevels];
        for (var level = 0; level < BrushLevels; level++)
        {
            var alpha = (byte)(MaxParticleAlpha * level / (BrushLevels - 1));
            var brush = new SolidColorBrush(Color.FromArgb(alpha, 235, 235, 245));
            brush.Freeze();
            brushes[level] = brush;
        }

        return brushes;
    }

    private void Seed(double w, double h)
    {
        for (var i = 0; i < BloomCount; i++)
        {
            _bloomX[i] = _random.NextDouble() * w;
            _bloomY[i] = _random.NextDouble() * h;
            _bloomRadius[i] = (0.30 + _random.NextDouble() * 0.32) * Math.Max(w, h);
            _bloomSpeedX[i] = (_random.NextDouble() - 0.5) * 22;
            _bloomSpeedY[i] = (_random.NextDouble() - 0.5) * 14;
            _bloomPhase[i] = _random.NextDouble() * Math.PI * 2;
        }

        for (var i = 0; i < ParticleCount; i++)
        {
            _particleX[i] = _random.NextDouble() * w;
            _particleY[i] = _random.NextDouble() * h;
            _particleSize[i] = 1.0 + _random.NextDouble() * 2.2;
            _particleSpeed[i] = 5 + _random.NextDouble() * 16;
            _particlePhase[i] = _random.NextDouble() * Math.PI * 2;
        }

        _seededWidth = w;
        _seededHeight = h;
        _seeded = true;
    }

    protected override Size MeasureOverride(Size availableSize)
    {
        var w = double.IsInfinity(availableSize.Width) ? 0 : availableSize.Width;
        var h = double.IsInfinity(availableSize.Height) ? 0 : availableSize.Height;
        return new Size(w, h);
    }

    protected override void OnRender(DrawingContext dc)
    {
        HudRenderCost.Begin();
        try
        {
            var w = ActualWidth;
            var h = ActualHeight;
            if (w < 10 || h < 10)
            {
                return;
            }

            // re-seed only when the surface changed size by a lot, not on every resize step
            if (!_seeded || Math.Abs(w - _seededWidth) > w * 0.5 || Math.Abs(h - _seededHeight) > h * 0.5)
            {
                Seed(w, h);
            }

            var density = Math.Clamp(Density, 0, 2);
            if (density <= 0)
            {
                return;
            }

            dc.DrawRectangle(BackgroundBrush, null, new Rect(0, 0, w, h));

            // colour blooms
            for (var i = 0; i < BloomCount; i++)
            {
                var x = _bloomX[i] + Math.Sin(_time * 0.11 + _bloomPhase[i]) * w * 0.16 + _time * _bloomSpeedX[i];
                var y = _bloomY[i] + Math.Cos(_time * 0.09 + _bloomPhase[i]) * h * 0.14 + _time * _bloomSpeedY[i];
                x = Wrap(x, w + 200) - 100;
                y = Wrap(y, h + 200) - 100;

                var breathe = 0.75 + 0.25 * Math.Sin(_time * 0.23 + _bloomPhase[i]);
                var radius = _bloomRadius[i] * (0.85 + 0.15 * breathe);
                var alpha = (byte)(58 * density * breathe);
                var level = (int)Math.Round(alpha * (BrushLevels - 1) / (double)MaxBloomAlpha);
                var brush = BloomBrushes[i][Math.Clamp(level, 0, BrushLevels - 1)];
                dc.DrawEllipse(brush, null, new Point(x, y), radius, radius);
            }

            // drifting dust
            if (ShowParticles)
            {
                for (var i = 0; i < ParticleCount; i++)
                {
                    var y = Wrap(_particleY[i] - _time * _particleSpeed[i], h + 40) - 20;
                    var x = _particleX[i] + Math.Sin(_time * 0.4 + _particlePhase[i]) * 30;
                    var twinkle = 0.5 + 0.5 * Math.Sin(_time * 1.1 + _particlePhase[i]);
                    var alpha = 14 + 38 * twinkle * density;
                    var level = (int)Math.Round(alpha * (BrushLevels - 1) / MaxParticleAlpha);
                    var brush = ParticleBrushes[Math.Clamp(level, 0, BrushLevels - 1)];
                    var size = _particleSize[i];
                    dc.DrawEllipse(brush, null, new Point(x, y), size, size);
                }
            }

            // vignette: darkens the edges so the content stays the brightest thing on screen
            dc.DrawRectangle(VignetteBrush, null, new Rect(0, 0, w, h));
        }
        finally
        {
            HudRenderCost.End();
        }
    }

    private static double Wrap(double value, double span) =>
        span <= 0 ? value : value - Math.Floor(value / span) * span;
}
