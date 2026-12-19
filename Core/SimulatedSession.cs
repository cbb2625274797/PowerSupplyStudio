using System.Diagnostics;

namespace PowerSupplyStudio.Core;

/// <summary>
/// Bench simulator used when no power supply is connected. It runs a small
/// CV/CC model with load, protection trips and thermal rise so the console,
/// scope and automation engine can be exercised end to end. It is always
/// flagged <see cref="IsSimulated"/>, and the UI shows that banner so simulated
/// numbers are never mistaken for a real measurement.
/// </summary>
public sealed class SimulatedSession : IDeviceSession
{
    private const double MaxVoltage = 30.0;
    private const double MaxCurrent = 10.0;
    private const double MaxPower = 200.0;
    private const double SamplePeriodMs = 20; // 50 Hz telemetry

    private readonly object _gate = new();
    private readonly Stopwatch _clock = new();
    private readonly Random _noise = new(0x5EED);

    private CancellationTokenSource? _cts;
    private Task? _loop;

    private bool _connected;
    private bool _outputOn;
    private double _setVoltage = 5.0;
    private double _setCurrent = 1.0;
    private ProtectionLimits _limits = new(31.0, 10.5, 205.0);

    private double _measuredVoltage;
    private double _measuredCurrent;
    private double _temperature = 26.0;
    private double _energyWh;
    private double _capacityAh;
    private double _loadOhms = 10.0;
    private double _loadStepAt = double.NaN;
    private double _loadStepTo = 10.0;
    private string? _fault;
    private double _lastTickSeconds;
    private int _loadProfile; // 0 steady, 1 pulsed, 2 stepped

    public string DisplayName => "仿真电源（内置模型）";

    public DeviceInfo Info { get; } = new("SIM-BENCH", "sim-1.0", "sim", "0000000000", "仿真");

    public bool IsSimulated => true;

    public bool IsConnected => _connected;

    public bool CanControl => _connected;

    public bool HasTelemetry => _connected;

    public bool OutputEnabled
    {
        get { lock (_gate) { return _outputOn; } }
    }

    public double VoltageSetpoint
    {
        get { lock (_gate) { return _setVoltage; } }
    }

    public double CurrentSetpoint
    {
        get { lock (_gate) { return _setCurrent; } }
    }

    public ProtectionLimits Limits
    {
        get { lock (_gate) { return _limits; } }
    }

    public OperatingMode Mode
    {
        get
        {
            lock (_gate)
            {
                if (_fault is not null)
                {
                    return OperatingMode.Fault;
                }

                if (!_outputOn)
                {
                    return OperatingMode.Off;
                }

                return _measuredCurrent >= _setCurrent - 1e-3 ? OperatingMode.Cc : OperatingMode.Cv;
            }
        }
    }

    public string? FaultText
    {
        get { lock (_gate) { return _fault; } }
    }

    public string StatusText => _connected
        ? (_fault is null ? "仿真运行中" : $"仿真故障：{_fault}")
        : "仿真未启动";

    public event Action<TelemetrySample>? TelemetryReceived;

    public event Action<string, string>? LogMessage;

    public event Action? StateChanged;

    public event Action<RawFrameRecord>? RawFrame;

    /// <summary>Load resistance seen by the simulated supply, in ohms.</summary>
    public double LoadOhms
    {
        get { lock (_gate) { return _loadOhms; } }
        set
        {
            lock (_gate)
            {
                _loadOhms = Math.Clamp(value, 0.2, 100000);
            }
        }
    }

    /// <summary>0 steady, 1 pulsed (2 Hz square), 2 stepped ramp.</summary>
    public int LoadProfile
    {
        get { lock (_gate) { return _loadProfile; } }
        set
        {
            lock (_gate)
            {
                _loadProfile = Math.Clamp(value, 0, 2);
            }

            Log("INFO", $"负载模型切换为 {(_loadProfile == 0 ? "恒阻" : _loadProfile == 1 ? "脉冲" : "阶梯")}");
            StateChanged?.Invoke();
        }
    }

    public void ScheduleLoadStep(double ohms, double atSeconds)
    {
        lock (_gate)
        {
            _loadStepTo = Math.Clamp(ohms, 0.2, 100000);
            _loadStepAt = atSeconds;
        }

        Log("INFO", $"负载将在 {atSeconds:0.0}s 跳变到 {_loadStepTo:0.00} Ω");
    }

    public void ClearFault()
    {
        lock (_gate)
        {
            _fault = null;
        }

        Log("INFO", "仿真故障已清除");
        StateChanged?.Invoke();
    }

    public Task ConnectAsync(CancellationToken cancellationToken = default)
    {
        if (_connected)
        {
            return Task.CompletedTask;
        }

        _clock.Restart();
        _lastTickSeconds = 0;
        _cts = new CancellationTokenSource();
        _connected = true;
        Log("INFO", "仿真会话已启动（未连接真实设备）");
        _loop = Task.Run(() => RunAsync(_cts.Token), CancellationToken.None);
        StateChanged?.Invoke();
        return Task.CompletedTask;
    }

    public async Task DisconnectAsync()
    {
        if (!_connected)
        {
            return;
        }

        _connected = false;
        _cts?.Cancel();
        if (_loop is not null)
        {
            try
            {
                await _loop.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // expected on disconnect
            }
        }

        _cts?.Dispose();
        _cts = null;
        _loop = null;
        Log("INFO", "仿真会话已停止");
        StateChanged?.Invoke();
    }

    public Task SetOutputAsync(bool enabled, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            if (_fault is not null && enabled)
            {
                throw new InvalidOperationException($"存在故障：{_fault}，请先清除");
            }

            _outputOn = enabled;
            if (!enabled)
            {
                _measuredVoltage = 0;
                _measuredCurrent = 0;
            }
        }

        EmitFrame(enabled ? [0x01] : [0x00], "OUTPUT");
        Log("INFO", enabled ? "输出开启（仿真）" : "输出关闭（仿真）");
        StateChanged?.Invoke();
        return Task.CompletedTask;
    }

    public Task SetVoltageAsync(double volts, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            _setVoltage = Math.Clamp(volts, 0, MaxVoltage);
        }

        EmitFrame([0x10, .. BitConverter.GetBytes((float)_setVoltage)], "VSET");
        Log("INFO", $"设定电压 {_setVoltage:0.000} V（仿真）");
        StateChanged?.Invoke();
        return Task.CompletedTask;
    }

    public Task SetCurrentAsync(double amps, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            _setCurrent = Math.Clamp(amps, 0, MaxCurrent);
        }

        EmitFrame([0x11, .. BitConverter.GetBytes((float)_setCurrent)], "ISET");
        Log("INFO", $"设定电流 {_setCurrent:0.000} A（仿真）");
        StateChanged?.Invoke();
        return Task.CompletedTask;
    }

    public Task SetLimitsAsync(ProtectionLimits limits, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            _limits = limits;
        }

        Log("INFO", $"保护限值 OVP {limits.Ovp:0.0} V / OCP {limits.Ocp:0.0} A / OPP {limits.Opp:0.0} W（仿真）");
        StateChanged?.Invoke();
        return Task.CompletedTask;
    }

    public Task SendRawAsync(ReadOnlyMemory<byte> frame, CancellationToken cancellationToken = default)
    {
        EmitFrame(frame.ToArray(), "RAW");
        Log("WARN", "仿真会话不回送原始帧");
        return Task.CompletedTask;
    }

    public async ValueTask DisposeAsync()
    {
        await DisconnectAsync().ConfigureAwait(false);
    }

    private void EmitFrame(byte[] payload, string endpoint)
    {
        RawFrame?.Invoke(new RawFrameRecord(DateTimeOffset.UtcNow, true, endpoint, payload));
    }

    private void Log(string level, string message) =>
        LogMessage?.Invoke(level, message);

    private async Task RunAsync(CancellationToken token)
    {
        var period = TimeSpan.FromMilliseconds(SamplePeriodMs);
        while (!token.IsCancellationRequested)
        {
            try
            {
                await Task.Delay(period, token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }

            TelemetrySample sample;
            lock (_gate)
            {
                var now = _clock.Elapsed.TotalSeconds;
                var dt = Math.Max(0, now - _lastTickSeconds);
                _lastTickSeconds = now;

                ApplyLoadProfile(now);

                var targetVoltage = 0.0;
                var targetCurrent = 0.0;

                if (_fault is null && _outputOn)
                {
                    var load = Math.Max(0.05, _loadOhms);
                    var cvCurrent = _setVoltage / load;
                    if (cvCurrent <= _setCurrent)
                    {
                        targetVoltage = _setVoltage;
                        targetCurrent = cvCurrent;
                    }
                    else
                    {
                        targetCurrent = _setCurrent;
                        targetVoltage = _setCurrent * load;
                    }

                    if (targetVoltage * targetCurrent > MaxPower)
                    {
                        var scale = MaxPower / (targetVoltage * targetCurrent);
                        targetVoltage *= scale;
                        targetCurrent *= scale;
                    }
                }

                // first-order response, ~15 ms time constant
                var alpha = 1 - Math.Exp(-dt / 0.015);
                _measuredVoltage += (targetVoltage - _measuredVoltage) * alpha;
                _measuredCurrent += (targetCurrent - _measuredCurrent) * alpha;

                var rippleV = _measuredVoltage * 0.0008 * NextGaussian();
                var rippleI = _measuredCurrent * 0.0015 * NextGaussian();
                var shownV = Math.Max(0, _measuredVoltage + rippleV);
                var shownI = Math.Max(0, _measuredCurrent + rippleI);
                var power = shownV * shownI;

                var heatTarget = 26.0 + power * 0.22;
                _temperature += (heatTarget - _temperature) * (1 - Math.Exp(-dt / 4.0));

                if (_outputOn && _fault is null)
                {
                    _energyWh += power * dt / 3600.0;
                    _capacityAh += shownI * dt / 3600.0;

                    if (shownV > _limits.Ovp)
                    {
                        _fault = "OVP 过压";
                    }
                    else if (shownI > _limits.Ocp)
                    {
                        _fault = "OCP 过流";
                    }
                    else if (power > _limits.Opp)
                    {
                        _fault = "OPP 过功率";
                    }
                    else if (_temperature > 75.0)
                    {
                        _fault = "OTP 过温";
                    }

                    if (_fault is not null)
                    {
                        _outputOn = false;
                        _measuredVoltage = 0;
                        _measuredCurrent = 0;
                        shownV = 0;
                        shownI = 0;
                        power = 0;
                        Log("ERROR", $"仿真保护触发：{_fault}");
                        StateChanged?.Invoke();
                    }
                }

                sample = new TelemetrySample(
                    DateTimeOffset.UtcNow,
                    shownV,
                    shownI,
                    power,
                    _temperature,
                    _energyWh,
                    _capacityAh,
                    _outputOn,
                    _fault is not null ? OperatingMode.Fault
                        : !_outputOn ? OperatingMode.Off
                        : shownI >= _setCurrent - 1e-3 ? OperatingMode.Cc : OperatingMode.Cv);
            }

            TelemetryReceived?.Invoke(sample);
        }
    }

    private void ApplyLoadProfile(double nowSeconds)
    {
        if (!double.IsNaN(_loadStepAt) && nowSeconds >= _loadStepAt)
        {
            _loadOhms = _loadStepTo;
            _loadStepAt = double.NaN;
            Log("INFO", $"负载跳变到 {_loadOhms:0.00} Ω");
        }

        switch (_loadProfile)
        {
            case 1:
            {
                // 2 Hz square between 10 Ω and 4 Ω
                var phase = nowSeconds % 0.5;
                _loadOhms = phase < 0.25 ? 10.0 : 4.0;
                break;
            }

            case 2:
            {
                // slow staircase 2 Ω → 20 Ω over 20 s, then repeat
                var step = (int)(nowSeconds / 2.0) % 10;
                _loadOhms = 2.0 + step * 2.0;
                break;
            }
        }
    }

    private double NextGaussian()
    {
        var u1 = 1.0 - _noise.NextDouble();
        var u2 = 1.0 - _noise.NextDouble();
        return Math.Sqrt(-2.0 * Math.Log(u1)) * Math.Cos(2.0 * Math.PI * u2);
    }
}
