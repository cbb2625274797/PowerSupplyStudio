using PowerSupplyStudio.Bluetooth;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.ViewModels;

public sealed partial class MainViewModel
{
    // Resume acquisition for the diagnostic window using the monitor-only channel
    // (never grants manual raw-write access) and the same gates as session switching.
    internal async Task ResumeMonitorFromDiagnosticsAsync(CancellationToken cancellationToken)
    {
        var session = ApiSession as BleSession;
        if (session is null || !session.IsConnected)
            throw new InvalidOperationException("请先连接蓝牙设备，再恢复采集。");

        await _sessionGate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!ReferenceEquals(ApiSession, session) || !session.IsConnected)
                throw new InvalidOperationException("蓝牙连接已变化，未恢复采集。");
            if (IsRecording) throw new InvalidOperationException("录制进行中，不能恢复采集。");
            if (Automation.IsRunning) throw new InvalidOperationException("自动化运行中，不能恢复采集。");
            if (IsReplaying) throw new InvalidOperationException("回放中不能恢复硬件采集。");
            if (IsScanning || IsBusy) throw new InvalidOperationException("蓝牙扫描或操作进行中，请稍后再试。");
            if (session.IsMeasuring) return;

            // Monitor-only startup grants the transport latch internally and never
            // unlocks raw writes. Run on the UI dispatcher so VM properties update safely.
            await UiDispatcher.InvokeAsync(() =>
            {
                IsBusy = true;
                CancelAutomaticConnection();
            }).ConfigureAwait(false);
            try
            {
                await session.ConnectMonitorAsync(cancellationToken).ConfigureAwait(false);
                await UiDispatcher.InvokeAsync(() => UpdateSessionState(session)).ConfigureAwait(false);
            }
            finally
            {
                await UiDispatcher.InvokeAsync(() =>
                {
                    IsBusy = false;
                    CommandManagerInvalidate();
                }).ConfigureAwait(false);
            }
        }
        finally
        {
            _sessionGate.Release();
        }
    }

    private void CommandManagerInvalidate() =>
        System.Windows.Input.CommandManager.InvalidateRequerySuggested();
}
