using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    private static async Task CheckCompactSettingsAsync()
    {
        await using var fixture = await IsolatedPanelFixture.CreateAsync("pss-compact-settings-");
        var vm = fixture.ViewModel;
        Check(!vm.IsConnected && !vm.IsScanning && vm.TelemetrySource is null && !vm.OutputOn && !vm.CanControl,
            "compact settings check must start offline without a real device, scan, or output");

        // Seed only displayable drafts. No device snapshot or write command is created.
        vm.HardwareOvp = "12.345";
        vm.HardwareOcp = "3.000";
        vm.GroupVoltage = "5.000";
        vm.GroupCurrent = "1.000";
        vm.HardwareOpp = "185.0";
        vm.HardwareOtp = "75";

        foreach (double width in new[] { 360d, 420d })
        {
            // A fresh view gives each width an untouched, device-disabled surface.
            vm.ScreenOffIndex = -1;
            vm.VolumeIndex = -1;
            vm.HardwareOpp = "185.0";

            var settings = new DeviceSettingsView
            {
                Width = width,
                Background = (Brush)Application.Current.FindResource("Brush.Bg"),
                DataContext = vm
            };
            var host = new Window
            {
                Content = settings,
                ShowActivated = false,
                ShowInTaskbar = false,
                WindowStyle = WindowStyle.None,
                ResizeMode = ResizeMode.NoResize,
                Left = -20000,
                Top = -20000,
                Width = width + 24,
                Height = 1900,
                Opacity = 0
            };

            try
            {
                // This is an off-screen test host for the standalone panel, never MainWindow.
                host.Show();
                await WaitForSettingsLayoutAsync();
                settings.UpdateLayout();

                var editors = Visuals<ParameterEditor>(settings).ToArray();
                Check(editors.Length == 6 && editors.All(editor => editor.IsCompact &&
                    Visuals<TextBox>(editor).Single().Height == 32d &&
                    Visuals<TextBox>(editor).Single().ActualHeight == 32d &&
                    Visuals<Slider>(editor).Single().Visibility == Visibility.Collapsed),
                    $"{width:0}px: every ParameterEditor is compact with a 32px value box and no slider");

                var opp = editors.Single(editor => editor.Label.Contains("OPP", StringComparison.Ordinal));
                var otp = editors.Single(editor => editor.Label.Contains("OTP", StringComparison.Ordinal));
                Check(opp.ActualHeight is >= 48d and <= 54d && otp.ActualHeight is >= 48d and <= 54d,
                    $"{width:0}px: normal OPP/OTP rows stay about 50px high (OPP={opp.ActualHeight:0.##}, OTP={otp.ActualHeight:0.##})");

                var screenOff = Visuals<ListBox>(settings).Single(list =>
                    ReferenceEquals(list.ItemsSource, MainViewModel.ScreenOffOptions));
                var volume = Visuals<ListBox>(settings).Single(list =>
                    ReferenceEquals(list.ItemsSource, MainViewModel.VolumeOptions));
                CheckCompactSettingsListDefinition(screenOff, MainViewModel.ScreenOffOptions, "暗屏", settings);
                CheckCompactSettingsListDefinition(volume, MainViewModel.VolumeOptions, "音量", settings);
                Check(!screenOff.IsEnabled && !volume.IsEnabled && screenOff.SelectedIndex == -1 && volume.SelectedIndex == -1,
                    $"{width:0}px: offline display selectors are disabled without coercing their indices");

                vm.HardwareOpp = "185.05";
                await WaitForSettingsLayoutAsync();
                var oppInput = Visuals<TextBox>(opp).Single();
                var warning = Visuals<TextBlock>(opp).Single(text =>
                    text.Text.Contains("原草稿保留", StringComparison.Ordinal) ||
                    text.Text.Contains("当前精度", StringComparison.Ordinal));
                Check(vm.HardwareOpp == "185.05" && oppInput.Text == "185.05" &&
                    !opp.IsDraftValid && opp.HasDraftWarning && warning.Visibility == Visibility.Visible &&
                    warning.Foreground is SolidColorBrush warningBrush && warningBrush.Color.R >= 180 &&
                    warningBrush.Color.G >= 120 && warningBrush.Color.B < 150,
                    $"{width:0}px: invalid OPP draft remains exact and its warning stays visible in compact mode");

                var disabledShot = RenderCompactSettings(settings, $"settings-{width:0}-disabled");
                CheckCompactSettingsListState(disabledShot, settings, screenOff, "暗屏", enabled: false,
                    selectedIndex: -1);
                CheckCompactSettingsListState(disabledShot, settings, volume, "音量", enabled: false,
                    selectedIndex: -1);

                // Remove only the inherited IsEnabled bindings on this panel's list ancestors.
                // This makes the enabled/selected templates render without creating a session.
                EnableSettingsSurfaceForRender(screenOff);
                EnableSettingsSurfaceForRender(volume);
                vm.ScreenOffIndex = -1;
                vm.VolumeIndex = -1;
                await WaitForSettingsLayoutAsync();
                Check(screenOff.IsEnabled && volume.IsEnabled,
                    $"{width:0}px: local render override enables only the standalone display surface");

                var enabledShot = RenderCompactSettings(settings, $"settings-{width:0}-enabled");
                CheckCompactSettingsListState(enabledShot, settings, screenOff, "暗屏", enabled: true,
                    selectedIndex: -1);
                CheckCompactSettingsListState(enabledShot, settings, volume, "音量", enabled: true,
                    selectedIndex: -1);

                screenOff.SetCurrentValue(ListBox.SelectedIndexProperty, 3);
                volume.SetCurrentValue(ListBox.SelectedIndexProperty, 2);
                await WaitForSettingsLayoutAsync();
                Check(screenOff.SelectedIndex == 3 && volume.SelectedIndex == 2 &&
                    vm.ScreenOffIndex == 3 && vm.VolumeIndex == 2,
                    $"{width:0}px: display selectors accept a local selected state without device I/O");
                var selectedShot = RenderCompactSettings(settings, $"settings-{width:0}-selected");
                CheckCompactSettingsListState(selectedShot, settings, screenOff, "暗屏", enabled: true,
                    selectedIndex: 3);
                CheckCompactSettingsListState(selectedShot, settings, volume, "音量", enabled: true,
                    selectedIndex: 2);
            }
            finally
            {
                settings.DataContext = null;
                host.Content = null;
                host.Close();
            }
        }

        Check(!vm.IsConnected && !vm.IsScanning && vm.TelemetrySource is null && !vm.OutputOn,
            "compact settings rendering must not attach a session or enable output");
        Console.WriteLine("PASS: standalone compact settings at 360/420px, compact editors, draft warning, dark display selectors and disabled/enabled/selected rendering");
    }

    private static async Task WaitForSettingsLayoutAsync()
    {
        await Dispatcher.Yield(DispatcherPriority.Loaded);
        await Dispatcher.Yield(DispatcherPriority.ContextIdle);
    }

    private static void CheckCompactSettingsListDefinition(ListBox list, IReadOnlyList<string> options,
        string name, FrameworkElement root)
    {
        Check(list.Items.Count == options.Count && list.Items.Cast<string>().SequenceEqual(options),
            $"{name}: expected {options.Count} display options");
        Check(ReferenceEquals(list.ItemContainerStyle, Application.Current.FindResource("ListBoxItem.TimeOption")),
            $"{name}: shared ListBoxItem.TimeOption style");
        var shell = Visuals<Border>(list).FirstOrDefault(IsSettingsTimelineShell);
        Check(list.Template is not null && shell is not null &&
            shell.BorderThickness == new Thickness(0) && shell.SnapsToDevicePixels &&
            Visuals<ScrollBar>(list).All(scrollBar => scrollBar.Visibility != Visibility.Visible),
            $"{name}: explicit dark custom ListBox shell without visible system chrome");
        Check(list.ActualWidth > 0 && list.ActualHeight > 0 &&
            list.TranslatePoint(new Point(), root).X >= 0 && list.TranslatePoint(new Point(), root).Y >= 0,
            $"{name}: visible within the {root.ActualWidth:0}px standalone panel");
    }

    private static bool IsSettingsTimelineShell(Border border) =>
        border.BorderThickness == new Thickness(0) &&
        border.Background is SolidColorBrush brush &&
        brush.Color == Color.FromRgb(0x15, 0x15, 0x1D);

    private static void EnableSettingsSurfaceForRender(DependencyObject control)
    {
        for (DependencyObject? current = control; current is not null;
             current = VisualTreeHelper.GetParent(current))
        {
            if (current is UIElement element)
                element.ClearValue(UIElement.IsEnabledProperty);
            if (current is DeviceSettingsView)
                break;
        }
    }

    private static RenderTargetBitmap RenderCompactSettings(DeviceSettingsView settings, string phase)
    {
        settings.UpdateLayout();
        var width = Math.Max(1, (int)Math.Ceiling(settings.ActualWidth));
        var height = Math.Max(1, (int)Math.Ceiling(settings.ActualHeight));
        Check(width is >= 350 and <= 430 && height > 0,
            $"{phase}: standalone settings has a valid render size ({width}x{height})");

        var shot = new RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32);
        shot.Render(settings);
        SaveCompactSettingsShot(shot, phase);
        return shot;
    }

    private static void SaveCompactSettingsShot(RenderTargetBitmap shot, string phase)
    {
        if (Environment.GetEnvironmentVariable("PSS_SETTINGS_SHOTS") is not { Length: > 0 } directory)
            return;

        Directory.CreateDirectory(directory);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(shot));
        using var file = File.Open(Path.Combine(directory, phase + ".png"), FileMode.CreateNew,
            FileAccess.Write, FileShare.None);
        encoder.Save(file);
    }

    private static void CheckCompactSettingsListState(RenderTargetBitmap shot, FrameworkElement root,
        ListBox list, string name, bool enabled, int selectedIndex)
    {
        var phase = $"{name}/{(enabled ? (selectedIndex >= 0 ? "selected" : "enabled") : "disabled")}";
        var items = Enumerable.Range(0, list.Items.Count)
            .Select(index => list.ItemContainerGenerator.ContainerFromIndex(index) as ListBoxItem)
            .ToArray();
        Check(items.All(item => item is not null) && items.Length == list.Items.Count,
            $"{phase}: all option containers render");
        Check(list.IsEnabled == enabled && items.All(item => item!.IsEnabled == enabled),
            $"{phase}: ListBox and all options have the expected enabled state");
        Check(items.Count(item => item!.IsSelected) == (selectedIndex >= 0 ? 1 : 0) &&
            (selectedIndex < 0 || items[selectedIndex]!.IsSelected),
            $"{phase}: selected option index");

        var shell = Visuals<Border>(list).FirstOrDefault(IsSettingsTimelineShell);
        Check(shell is not null, $"{phase}: find the explicit opaque dark ListBox shell");
        var shellPixels = SettingsPixelStats(shot, root, shell!);
        Check(shellPixels.OpaquePercent >= 95 && shellPixels.DarkPercent >= 95 &&
            shellPixels.BrightPercent < 5,
            $"{phase}: RenderTargetBitmap captures the opaque dark shell (opaque={shellPixels.OpaquePercent:0.0}%, dark={shellPixels.DarkPercent:0.0}%)");

        foreach (var item in items)
        {
            var option = item!;
            var expectedBackground = option.IsSelected
                ? Color.FromRgb(0x37, 0x30, 0x56)
                : enabled ? Color.FromRgb(0x1D, 0x1D, 0x29) : Color.FromRgb(0x19, 0x19, 0x22);
            var text = Visuals<TextBlock>(option).Single(textBlock => !string.IsNullOrWhiteSpace(textBlock.Text));
            var surface = Visuals<Border>(option).Single();
            Check(option.ActualWidth >= 48 && option.ActualHeight >= 32 && text.ActualWidth > 0 &&
                text.ActualHeight > 0 && text.Foreground is SolidColorBrush foreground &&
                Luminance(foreground.Color) >= 90 && surface.Background is SolidColorBrush background &&
                background.Color == expectedBackground,
                $"{phase}: dark option surface and readable text ({text.Text})");

            var itemPixels = SettingsPixelStats(shot, root, option);
            Check(itemPixels.DarkPercent >= 70 && itemPixels.BrightPercent < 15 &&
                itemPixels.ReadablePixels > 0,
                $"{phase}: rendered option pixels stay dark while its text remains visible ({text.Text})");
        }

        var pixels = SettingsPixelStats(shot, root, list);
        Console.WriteLine($"{phase}: opaque={pixels.OpaquePercent:0.0}% dark={pixels.DarkPercent:0.0}% bright={pixels.BrightPercent:0.0}%");
        Check(pixels.DarkPercent >= 80 && pixels.BrightPercent < 12,
            $"{phase}: rendered ListBox surface must remain dark, not fall back to a light system template");
    }

    private static (double OpaquePercent, double DarkPercent, double BrightPercent, int ReadablePixels) SettingsPixelStats(
        BitmapSource shot, FrameworkElement root, FrameworkElement region)
    {
        var pixels = CopySettingsRegion(shot, root, region, out var width, out var height);
        int visible = 0, opaque = 0, dark = 0, bright = 0, readable = 0;
        for (int i = 0; i < pixels.Length; i += 4)
        {
            byte blue = pixels[i];
            byte green = pixels[i + 1];
            byte red = pixels[i + 2];
            byte alpha = pixels[i + 3];
            if (alpha < 16) continue;
            visible++;
            if (alpha >= 250) opaque++;
            if (red <= 120 && green <= 120 && blue <= 150) dark++;
            if (red >= 190 && green >= 190 && blue >= 190) bright++;
            if (red >= 100 && green >= 100 && blue >= 100) readable++;
        }

        var area = Math.Max(1, width * height);
        var visiblePixels = Math.Max(1, visible);
        return (opaque * 100d / area, dark * 100d / visiblePixels,
            bright * 100d / visiblePixels, readable);
    }

    private static byte[] CopySettingsRegion(BitmapSource shot, FrameworkElement root,
        FrameworkElement region, out int width, out int height)
    {
        var origin = region.TranslatePoint(new Point(), root);
        int left = Math.Max(0, (int)Math.Floor(origin.X));
        int top = Math.Max(0, (int)Math.Floor(origin.Y));
        int right = Math.Min(shot.PixelWidth, (int)Math.Ceiling(origin.X + region.ActualWidth));
        int bottom = Math.Min(shot.PixelHeight, (int)Math.Ceiling(origin.Y + region.ActualHeight));
        Check(right > left && bottom > top, "settings render region must be inside the bitmap");
        width = right - left;
        height = bottom - top;
        var bytes = new byte[width * height * 4];
        shot.CopyPixels(new Int32Rect(left, top, width, height), bytes, width * 4, 0);
        return bytes;
    }

    private static double Luminance(Color color) =>
        0.2126 * color.R + 0.7152 * color.G + 0.0722 * color.B;
}
