using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using PowerSupplyStudio.Controls;
using PowerSupplyStudio.Core;
using PowerSupplyStudio.ViewModels;
using PowerSupplyStudio.Views;

internal static partial class Program
{
    private static async Task TestProtection()
    {
        await using var fixture = await IsolatedPanelFixture.CreateAsync("pss-protection-");
        var vm = fixture.ViewModel;
        async Task Until(Func<bool> condition, string label)
        {
            long start = Environment.TickCount64;
            while (!condition() && Environment.TickCount64 - start < 3000) await Task.Delay(10);
            Check(condition(), $"{label}: {vm.OutputMessage}, {vm.ModeText}, {vm.FaultText}, {vm.Voltage:F3} V, {vm.Current:F3} A");
        }
        async Task Execute(ICommand cmd, object? parameter = null)
        {
            Check(cmd.CanExecute(parameter), "disabled command");
            cmd.Execute(parameter);
            await Until(() => !((AsyncRelayCommand)cmd).IsExecuting, "command timeout");
            await Dispatcher.Yield(DispatcherPriority.ContextIdle);
        }
        await Execute(vm.StartSimulationCommand);
            Check(vm.IsSimulated && vm.TelemetrySource is SimulatedSession, "simulation required");
            var sim = (SimulatedSession)vm.TelemetrySource!;
            sim.LoadOhms = 200;
            var panel = new DashboardView { DataContext = vm };
            var power = Find<OutputToggle>(panel).Single();
            var clear = Find<Button>(panel).Single(b => b.Content as string == "清除故障");
            await Until(() => vm.CanSetOutput, "not ready");
            async Task SetV(int target)
            {
                vm.DraftVoltage = target.ToString();
                vm.DraftCurrent = "0.500";
                await Execute(vm.ApplySetpointsCommand);
                Check(sim.VoltageSetpoint == target && sim.CurrentSetpoint == 0.5, "setpoints");
            }
            async Task Limits(double ovp, double ocp)
            {
                vm.Limits = new ProtectionLimits(ovp, ocp, 200);
                await Execute(vm.ApplyLimitsCommand);
                Check(sim.Limits.Ovp == ovp && sim.Limits.Ocp == ocp, "limits rejected");
            }
            await Limits(29, 0.4);
            await SetV(20);
            await Execute(power.Command, true);
            foreach (int target in new[] {20, 21, 22, 23, 24, 25, 26, 27, 24})
            {
                await SetV(target);
                await Until(() => vm.OutputOn && vm.ModeText == "CV" && Math.Abs(vm.Voltage-target) < 0.12
                    && Math.Abs(vm.Current - target/200d) < 0.002, "CV tracking");
                Check(vm.FaultText == null, "unexpected trip");
                Console.WriteLine($"SIM {target} V: {vm.Voltage:F3} V, {vm.Current:F3} A, {vm.ModeText}");
            }
            async Task Trip(string name)
            {
                await Until(() => vm.FaultText?.Contains(name) == true && vm.ModeText == "故障" && !vm.OutputOn && vm.Voltage == 0 && vm.Current == 0 && vm.Power == 0, name);
                Check(!power.IsEnabled && power.IsChecked == false && !vm.CanSetOutput && sim.Mode == OperatingMode.Fault, "not locked");
                Check(Find<TextBlock>(panel).Any(t => t.Text == vm.FaultText), "missing alarm text");
                Check(vm.Ring.Latest is { Mode: OperatingMode.Fault, OutputOn: false, Voltage: 0, Current: 0 }, "ring feedback");
                bool refused = false;
                try { await sim.SetOutputAsync(true); } catch (InvalidOperationException) { refused = true; }
                Check(refused && !sim.OutputEnabled, "fault latch");
                await Until(() => vm.Logs.Any(l => l.Level == "ERROR" && l.Message.Contains(name)), "missing log");
                Console.WriteLine($"SIM {vm.FaultText}: {vm.ModeText}, OFF, {vm.Voltage:F3} V, {vm.Current:F3} A, log+lock OK");
                await Execute(clear.Command);
                await Until(() => vm.FaultText == null && vm.ModeText == "关闭" && vm.CanSwitchOutput, "clear");
                await Task.Delay(120);
                Check(!vm.OutputOn && !sim.OutputEnabled && vm.ModeText == "关闭", "auto restart after clear");
            }
            await Limits(26, 0.4);
            await SetV(27);
            await Trip("OVP");
            await SetV(24);
            await Limits(29, 0.2);
            await Execute(power.Command, true);
            await Until(() => vm.OutputOn && Math.Abs(vm.Current - 0.12) < 0.002, "steady before load step");
            sim.LoadOhms = 80;
            await Trip("OCP");
            sim.LoadOhms = 200;
            await Limits(29, 0.4);
            await Execute(power.Command, true);
            await Until(() => vm.OutputOn && vm.ModeText == "CV" && Math.Abs(vm.Voltage - 24) < 0.12, "restart");
            await Execute(power.Command, false);
            await Until(() => !vm.OutputOn && vm.Voltage == 0, "off");
            Console.WriteLine("PASS: simulated 20-27 V, OVP, OCP, fault display/log/latch/clear, explicit restart and off");
        await CheckRunningEditor(vm);
    }
}
