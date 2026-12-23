using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;

namespace PowerSupplyStudio;

internal sealed class SimulationToolWindow : Window
{
    private readonly MainViewModel _vm;
    private readonly ComboBox _profile = new()
    {
        ItemsSource = new[] { "恒阻", "脉冲 · 10 / 4 Ω，2 Hz", "阶梯 · 2 → 20 Ω，每 2 秒一级" },
        Padding = new Thickness(6)
    };
    private readonly TextBox _ohms = new() { Padding = new Thickness(6), MaxLength = 32 };
    private readonly TextBlock _status = new() { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 16, 0, 0) };
    private readonly Button _apply = new() { Content = "应用负载", Padding = new Thickness(14, 6, 14, 6) };
    private readonly Button _stop = new() { Content = "结束仿真", Padding = new Thickness(14, 6, 14, 6), Margin = new Thickness(12, 0, 0, 0) };
    private SimulatedSession? _session;

    internal SimulationToolWindow(MainViewModel vm)
    {
        _vm = vm;
        Title = "仿真负载 · Power Supply Studio";
        Width = 440;
        SizeToContent = SizeToContent.Height;
        ResizeMode = ResizeMode.CanMinimize;
        Content = new StackPanel
        {
            Margin = new Thickness(24),
            Children =
            {
                new TextBlock { Text = "内置仿真模型", FontSize = 18, Margin = new Thickness(0, 0, 0, 14) },
                _profile,
                new TextBlock { Text = "恒阻阻值（0.2–100000 Ω）", Margin = new Thickness(0, 14, 0, 5) },
                _ohms,
                new StackPanel
                {
                    Orientation = Orientation.Horizontal, Margin = new Thickness(0, 18, 0, 0),
                    Children = { _apply, _stop }
                },
                _status
            }
        };
        _profile.SelectionChanged += (_, _) => _ohms.IsEnabled = _profile.SelectedIndex == 0;
        _apply.Click += async (_, _) => await SubmitAsync(stop: false);
        _stop.Click += async (_, _) => await SubmitAsync(stop: true);
        // A click can activate the window before it invokes the button. Never
        // silently retarget a pending action to a replacement simulation.
        Activated += (_, _) =>
        {
            if (_session is null) Refresh();
        };
        Refresh();
    }

    private SimulatedSession? Current => !_vm.ApiIsStopping && !_vm.IsReplaying
        && _vm.ApiSession is SimulatedSession { IsConnected: true } sim
        && ReferenceEquals(_vm.TelemetrySource, sim) ? sim : null;

    private void Refresh()
    {
        var active = Current;
        if (active is null)
        {
            _status.Text = "没有可用的实时仿真会话。请先在主界面启动仿真。";
            _ohms.Clear();
            _profile.SelectedIndex = -1;
        }
        else if (!ReferenceEquals(active, _session))
        {
            _profile.SelectedIndex = active.LoadProfile;
            _ohms.Text = active.LoadOhms.ToString(CultureInfo.CurrentCulture);
            _status.Text = "仅作用于当前仿真，不修改输出开关或设定值。";
        }
        _session = active;
        _profile.IsEnabled = _apply.IsEnabled = _stop.IsEnabled = active is not null;
        _ohms.IsEnabled = active is not null && _profile.SelectedIndex == 0;
    }

    private async Task SubmitAsync(bool stop)
    {
        var session = _session;
        if (session is null || !ReferenceEquals(Current, session))
        {
            Refresh();
            _status.Text = "会话已变化，未执行操作。";
            return;
        }
        var profile = _profile.SelectedIndex;
        double ohms = 0;
        if (!stop && (profile is < 0 or > 2 || profile == 0 &&
            (!double.TryParse(_ohms.Text, NumberStyles.Float, CultureInfo.CurrentCulture, out ohms)
                || !double.IsFinite(ohms) || ohms is < 0.2 or > 100000)))
        {
            _status.Text = "请输入 0.2–100000 Ω 范围内的有限数值。";
            return;
        }

        try
        {
            await _vm.ApiExecuteExclusiveAsync(async () =>
            {
                if (!ReferenceEquals(Current, session) || _vm.IsBusy || _vm.Automation.IsRunning || _vm.IsRecording)
                    throw new InvalidOperationException();
                if (stop)
                {
                    // The VM rechecks recording and expected identity under its session lock.
                    _vm.ApiSetBusy(true);
                    try { await _vm.ApiDisconnectSessionAsync(session, CancellationToken.None); }
                    finally { _vm.ApiSetBusy(false); }
                    return;
                }
                await _vm.ApiAutomationEngine.ExecuteManualAsync(session, token =>
                {
                    token.ThrowIfCancellationRequested();
                    if (!ReferenceEquals(Current, session)) throw new InvalidOperationException();
                    session.LoadProfile = profile;
                    if (profile == 0) session.LoadOhms = ohms;
                    return Task.CompletedTask;
                });
            }, CancellationToken.None);
            Refresh();
            _status.Text = stop ? "仿真已结束。" : "已应用仿真负载。";
        }
        catch (Exception)
        {
            Refresh();
            _status.Text = "操作未确认。请检查当前仿真会话、录制、自动化和故障状态。";
        }
    }
}
