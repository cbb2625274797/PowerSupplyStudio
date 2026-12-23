using System.Collections.ObjectModel;
using System.Windows.Input;
using PowerSupplyStudio.Core;

namespace PowerSupplyStudio.Automation
{
    public enum SweepTarget { Voltage, Current }
}

namespace PowerSupplyStudio.Core
{
    internal record LogEntry(string TimeText, string Level, string Message);
    internal sealed class SimulatedSession
    {
        public bool IsConnected { get; set; } = true;
        public int LoadProfile { get; set; }
        public double LoadOhms { get; set; } = 10;
    }
}

namespace PowerSupplyStudio.ViewModels
{
    internal sealed class MainViewModel : ICommand
    {
        public ObservableCollection<LogEntry> Logs { get; } = [];
        public ICommand ClearLogsCommand => this;
        public event EventHandler? CanExecuteChanged { add { } remove { } }
        public bool CanExecute(object? parameter) => true;
        public void Execute(object? parameter) => Logs.Clear();
        internal bool ApiIsStopping { get; set; }
        public bool IsBusy { get; private set; }
        public bool IsRecording { get; set; }
        public bool IsReplaying { get; set; }
        public object? TelemetrySource { get; set; }
        internal object? ApiSession { get; set; }
        public MainViewModel Automation => this;
        internal MainViewModel ApiAutomationEngine => this;
        public bool IsRunning { get; set; }
        internal int Applies, Stops;
        internal bool Exclusive;
        internal void ApiSetBusy(bool value) => IsBusy = value;
        internal async Task ApiExecuteExclusiveAsync(Func<Task> work, CancellationToken token)
        {
            if (Exclusive) throw new InvalidOperationException();
            Exclusive = true;
            try { await work(); }
            finally { Exclusive = false; }
        }
        internal Task ExecuteManualAsync(SimulatedSession sim, Func<CancellationToken, Task> work)
        {
            if (!Exclusive || !ReferenceEquals(sim, ApiSession)) throw new InvalidOperationException();
            Applies++;
            return work(CancellationToken.None);
        }
        internal Task ApiDisconnectSessionAsync(SimulatedSession sim, CancellationToken token)
        {
            if (!Exclusive || !IsBusy || !ReferenceEquals(sim, ApiSession)) throw new InvalidOperationException();
            Stops++;
            ApiSession = TelemetrySource = null;
            return Task.CompletedTask;
        }
    }
}
