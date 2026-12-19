using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using PowerSupplyStudio.Controls;

namespace PowerSupplyStudio.Views;

public partial class ScopeView : UserControl
{
    public ScopeView()
    {
        InitializeComponent();
        foreach (double seconds in ScopeControl.TimeBases)
        {
            var button = new RadioButton
            {
                Content = ScopeControl.DurationText(seconds).Replace(" min", "m").Replace(" ", ""),
                Style = (Style)FindResource("Segment"), GroupName = "ScopeTime", Tag = seconds,
                ToolTip = ScopeControl.DurationText(seconds) + " / 屏"
            };
            button.Click += (_, _) => Scope.ZoomTo(seconds);
            Bases.Children.Add(button);
        }
        for (int i = 0; i <= (Bases.Children.Count - 1) * 4; i++)
        {
            Ruler.Children.Add(new Border
            {
                Width = 1, Height = i % 4 == 0 ? 14 : 6, Opacity = i % 4 == 0 ? 0.85 : 0.36,
                Background = (Brush)FindResource("Brush.TextSecondary")
            });
        }
        Scope.ViewChanged += (_, _) => RefreshView(true);
        Bases.SizeChanged += (_, _) => RefreshView(false);
        Modes.SizeChanged += (_, _) => RefreshView(false);
        Loaded += (_, _) => RefreshView(false);
        RefreshView(false);
    }

    private void RefreshView(bool animate)
    {
        animate &= IsVisible && SystemParameters.ClientAreaAnimation;
        Split.IsChecked = Scope.Stacked;
        Overlay.IsChecked = !Scope.Stacked;
        ModeHint.Text = Scope.Stacked ? "分轨显示 · 各通道独立刻度" : "共享时间轴 · 纵轴独立缩放 · 悬停聚焦";
        PauseButton.Content = Scope.Paused ? "继续" : "暂停";
        CursorButton.Content = Scope.ShowCursors ? "退出游标" : "游标";
        GestureHint.Text = Scope.ShowCursors ? "左键拖动波形平移  ·  拖顶部倒三角移动 X 游标  ·  拖左侧三角移动 Y 游标  ·  右键清除"
            : Scope.Paused ? "滚轮缩放  ·  按住左右拖动平移  ·  继续回到最新数据"
            : "滚轮缩放  ·  实时跟随最新点  ·  按住左右拖动可暂停并平移";
        WindowLabel.Text = ScopeControl.DurationText(Scope.TargetWindow);
        int index = 0;
        foreach (RadioButton button in Bases.Children)
        {
            button.IsChecked = (double)button.Tag == Scope.TargetWindow;
            if (button.IsChecked == true) index = Bases.Children.IndexOf(button);
        }
        PlaceThumb(ModeThumb, Modes, Scope.Stacked ? 0 : 1, 2, 1, animate);
        PlaceThumb(TimeThumb, Bases, index, 4, 3, animate);
        double dx = Ruler.ActualWidth * (4 * index + 0.5) / Ruler.Children.Count - Needle.Width / 2;
        Slide((TranslateTransform)Needle.RenderTransform, TranslateTransform.XProperty, dx, animate);
    }

    private static void PlaceThumb(Border thumb, Panel panel, int index, int columns, int rows, bool animate)
    {
        double w = panel.ActualWidth / columns, h = panel.ActualHeight / rows;
        if (w <= 4 || h <= 4) return;
        thumb.Width = w - 4;
        thumb.Height = h - 4;
        var transform = (TranslateTransform)thumb.RenderTransform;
        Slide(transform, TranslateTransform.XProperty, 2 + index % columns * w, animate);
        Slide(transform, TranslateTransform.YProperty, 2 + index / columns * h, animate);
    }

    private static void Slide(TranslateTransform transform, DependencyProperty axis, double target, bool animate)
    {
        double current = (double)transform.GetValue(axis);
        transform.BeginAnimation(axis, null);
        transform.SetValue(axis, target);
        if (!animate || Math.Abs(target - current) < 0.5) return;
        transform.BeginAnimation(axis, new DoubleAnimation(current, target, TimeSpan.FromMilliseconds(260))
        {
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }, FillBehavior = FillBehavior.Stop
        });
    }

    private void OnModeClick(object sender, RoutedEventArgs e) => Scope.Stacked = sender == Split;
    private void OnPauseClick(object sender, RoutedEventArgs e) => Scope.Paused = !Scope.Paused;
    private void OnCursorClick(object sender, RoutedEventArgs e)
    {
        Scope.ShowCursors = !Scope.ShowCursors;
        if (!Scope.ShowCursors) Scope.ClearCursors();
        RefreshView(false);
    }
    private void OnClearCursorsClick(object sender, RoutedEventArgs e) => Scope.ClearCursors();
    private void OnResetCursorsClick(object sender, RoutedEventArgs e) => Scope.ResetCursors();
    private void OnHighlight(object sender, MouseEventArgs e) => Scope.Highlight = ((FrameworkElement)sender).DataContext as ScopeChannel;
    private void OnUnhighlight(object sender, MouseEventArgs e) => Scope.Highlight = null;
    private void OnShowAll(object sender, RoutedEventArgs e)
    {
        if (Scope.Channels is not null)
            foreach (var channel in Scope.Channels) channel.Visible = true;
    }
}
