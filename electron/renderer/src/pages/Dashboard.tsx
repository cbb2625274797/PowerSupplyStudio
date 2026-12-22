import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ShieldAlert,
  ArrowDownRight,
  ArrowUpRight,
  CircleHelp,
  CirclePlay,
  Clock3,
  Disc3,
  Gauge,
  Radio,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import type { OutputSetpoint, Preset, Telemetry, TelemetrySample } from '@shared/pss';
import { InstrumentGauge, TrendCanvas } from '../components/TelemetryCanvas';
import type { PageContext } from '../pageTypes';

interface DashboardProps {
  context: PageContext;
  telemetry: Telemetry | null;
  samples: TelemetrySample[];
}

const formatValue = (value: number | null | undefined, decimals = 2) =>
  value == null || !Number.isFinite(value) ? '--' : value.toFixed(decimals);

function MeasurementCard({
  label,
  value,
  unit,
  icon: Icon,
  accent,
  loading,
  detail,
}: {
  label: string;
  value: number | null | undefined;
  unit: string;
  icon: typeof Activity;
  accent: string;
  loading: boolean;
  detail: string;
}) {
  return (
    <article className={`measurement-card accent-${accent}`}>
      <div className="measurement-card-top">
        <span className="measurement-label">{label}</span>
        <span className="measurement-icon"><Icon size={15} strokeWidth={1.8} /></span>
      </div>
      <div className="measurement-value-row">
        {loading ? <span className="skeleton-value" /> : <strong>{formatValue(value)}</strong>}
        <span className="measurement-unit">{unit}</span>
      </div>
      <div className="measurement-foot">
        <span className="measurement-dot" />
        <span>{detail}</span>
      </div>
    </article>
  );
}

function SectionTitle({
  icon: Icon,
  label,
  meta,
}: {
  icon: typeof Activity;
  label: string;
  meta?: string;
}) {
  return (
    <div className="section-title-row">
      <div className="section-title-icon"><Icon size={15} strokeWidth={1.8} /></div>
      <div>
        <h2>{label}</h2>
        {meta && <span>{meta}</span>}
      </div>
    </div>
  );
}

export function Dashboard({ context, telemetry, samples }: DashboardProps) {
  const { snapshot, loading, error, isPreview, previewState, canControl, canManualControl, busyAction, runAction, setPreviewOutput, setPreviewRecording, setPreviewSetpoint, notify } = context;
  const state = snapshot.state;
  const connected = state?.connection.mode === 'connected';
  const outputEnabled = isPreview ? previewState.outputEnabled : state?.outputEnabled ?? null;
  const recording = isPreview ? previewState.recording : state?.recording ?? null;
  const setpoint = isPreview ? previewState.setpoint : state?.setpoint ?? null;
  const [voltageDraft, setVoltageDraft] = useState('');
  const [currentDraft, setCurrentDraft] = useState('');
  const protections = state?.protections;
  const protectionKnown = isPreview || state?.sourceKind === 'simulation' && protections !== null;

  useEffect(() => {
    setVoltageDraft(setpoint ? String(setpoint.voltageV) : '');
    setCurrentDraft(setpoint ? String(setpoint.currentLimitA) : '');
  }, [setpoint?.voltageV, setpoint?.currentLimitA]);

  const voltageValue = Number(voltageDraft);
  const currentValue = Number(currentDraft);
  const trendWindow = useMemo(() => {
    const valid = samples.filter((sample) => sample.sampledAt != null && Number.isFinite(sample.sampledAt));
    if (!valid.length) return { count: 0, rate: 0, windowSeconds: 60 };
    const latestAt = valid[valid.length - 1].sampledAt!;
    const oldestAt = valid[0].sampledAt!;
    const available = Math.max(0, (latestAt - oldestAt) / 1000);
    const windowSeconds = Math.min(60, Math.max(1, available));
    const recent = valid.filter((sample) => sample.sampledAt! >= latestAt - windowSeconds * 1000);
    const span = recent.length > 1 ? (recent[recent.length - 1].sampledAt! - recent[0].sampledAt!) / 1000 : 0;
    return { count: recent.length, rate: span > 0 ? (recent.length - 1) / span : 0, windowSeconds };
  }, [samples]);
  const formatTrendSpan = (seconds: number) => {
    if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
    if (seconds <= 60) return `${seconds < 10 ? Number(seconds.toFixed(1)) : Math.round(seconds)} 秒`;
    return `${Number((seconds / 60).toFixed(1))} 分钟`;
  };
  const setpointValid = voltageDraft !== '' && currentDraft !== ''
    && Number.isFinite(voltageValue) && voltageValue >= 0 && voltageValue <= 30 && Number((voltageValue).toFixed(3)) === voltageValue
    && Number.isFinite(currentValue) && currentValue >= 0 && currentValue <= 10 && Number((currentValue).toFixed(3)) === currentValue
    && (state?.sourceKind !== 'hardware' || outputEnabled !== true || voltageValue * currentValue <= 200);
  const applySetpoint = () => {
    if (!setpointValid) return;
    const nextSetpoint: OutputSetpoint = { voltageV: voltageValue, currentLimitA: currentValue };
    runAction('应用设定值', () => window.pss.setSetpoint(nextSetpoint), () => setPreviewSetpoint(nextSetpoint));
  };
  const connectionLabel = isPreview
    ? '仿真预览'
    : connected
      ? '设备已连接'
      : state?.connection.mode === 'connecting'
        ? '连接中'
        : state?.connection.hostBridge === 'ready'
          ? '宿主已就绪 · 未连接设备'
          : state?.connection.hostBridge === 'bootstrap-requested' ? '宿主启动中' : '宿主离线';
  const faultActive = state?.fault?.active === true;
  const faultKnown = isPreview || connected;
  const faultLabel = isPreview
    ? '仿真 · 无故障'
    : faultActive
      ? `故障 · ${state?.fault?.code ?? '已触发'}`
      : faultKnown
        ? '无故障'
        : '故障状态未知';
  const detail = isPreview
    ? '本地预览生成器 · 未连接硬件'
    : state?.connection.detail ?? '正在等待本地宿主桥接';

  const previewSetpoint = (preset: Preset) => {
    runAction(
      `应用预设“${preset.name}”`,
      () => window.pss.applyPreset(preset.index),
      () => setPreviewSetpoint({ voltageV: preset.voltage, currentLimitA: preset.current }),
    );
  };
  const quickPresets = snapshot.settings?.presets.filter((preset) => preset.enabled).slice(0, 3) ?? [];
  const canApplyPreset = isPreview || state?.sourceKind === 'simulation';

  return (
    <div className="page-view dashboard-view">
      <div className="page-heading dashboard-heading">
        <div>
          <div className="eyebrow page-kicker"><span className="kicker-line" /> 工作站 / 01 · 控制</div>
          <h1>输出控制中心</h1>
          <p>在同一视图中查看供电、保护和实时测量。</p>
        </div>
        <div className="dashboard-session">
          <span className="session-label">会话</span>
          <strong>{telemetry?.sampledAt ? new Date(telemetry.sampledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '--:--:--'}</strong>
          <span>{isPreview ? '仿真时钟' : connected ? '最近宿主采样' : '尚未收到采样'}</span>
        </div>
      </div>

      <section className="command-strip glass-panel" aria-label="连接和预览控制">
        <div className="command-state-block">
          <div className={`connection-orb ${isPreview ? 'is-simulated' : connected ? 'is-connected' : 'is-offline'}`}>
            <Radio size={17} strokeWidth={1.8} />
          </div>
          <div className="command-state-copy">
            <span className="eyebrow">仪表连接</span>
            <strong>{connectionLabel}</strong>
            <span>{detail}</span>
          </div>
        </div>
        <div className="command-state-badges">
          <span className={`status-chip ${connected ? 'chip-green' : isPreview ? 'chip-amber' : 'chip-muted'}`}>
            <i />{connectionLabel}
          </span>
          <span className={`status-chip ${faultActive ? 'chip-red' : faultKnown ? 'chip-green' : 'chip-amber'}`}>
            <i />{faultLabel}
          </span>
        </div>
        {(isPreview || !connected) && (
          <div className="command-actions">
            <button className={`button ${isPreview ? 'button-preview-active' : 'button-secondary'}`} onClick={context.togglePreview}>
              <Sparkles size={14} />{isPreview ? '停止预览' : '开始预览'}
            </button>
          </div>
        )}
      </section>

      {error && (
        <div className="inline-alert alert-error" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button className="text-button" onClick={context.refresh}>重试</button>
        </div>
      )}

      <section className="measurement-grid" aria-label="实时测量">
        <MeasurementCard label="输出电压" value={telemetry?.voltageV} unit="V" icon={Zap} accent="violet" loading={loading && !isPreview} detail={isPreview ? '仿真值' : connected ? '实测输出' : '无遥测数据'} />
        <MeasurementCard label="输出电流" value={telemetry?.currentA} unit="A" icon={ArrowDownRight} accent="rose" loading={loading && !isPreview} detail={isPreview ? '仿真值' : connected ? '负载电流' : '无遥测数据'} />
        <MeasurementCard label="输出功率" value={telemetry?.powerW} unit="W" icon={ArrowUpRight} accent="amber" loading={loading && !isPreview} detail={isPreview ? '仿真值' : connected ? '实际输出功率' : '无遥测数据'} />
        <MeasurementCard label="板载温度" value={telemetry?.temperatureC} unit="°C" icon={Activity} accent="green" loading={loading && !isPreview} detail={isPreview ? '仿真值' : connected ? '传感器读数' : '无遥测数据'} />
      </section>

      <section className="instrument-grid">
        <article className="panel glass-panel gauge-panel">
          <div className="panel-heading">
            <SectionTitle icon={Gauge} label="输出范围" meta="电压 · 电流 · 功率" />
            <span className={`small-state ${isPreview ? 'small-state-amber' : connected ? 'small-state-green' : ''}`}><i />{isPreview ? '仿真' : connected ? '实时' : '空闲'}</span>
          </div>
          <InstrumentGauge telemetry={telemetry} />
          <div className="gauge-legend">
            <span><i className="legend-violet" />电压</span>
            <span><i className="legend-rose" />电流</span>
            <span><i className="legend-green" />功率</span>
          </div>
          <div className="gauge-footer">
            <span><span className="muted-dot" />设定值</span>
            <strong>{setpoint ? `${setpoint.voltageV.toFixed(2)} V · ${setpoint.currentLimitA.toFixed(3)} A` : '--'}</strong>
          </div>
        </article>

        <article className="panel glass-panel trend-panel">
          <div className="panel-heading trend-heading">
            <SectionTitle icon={Activity} label="实时趋势" meta="分轨多通道 · 60 秒窗口" />
            <div className="trend-heading-right">
              <span className={`recording-indicator ${recording ? 'recording-on' : ''}`}><i />{recording ? '录制中' : '待机'}</span>
              <span className="trend-range">{trendWindow.windowSeconds >= 59.5 ? '60 s' : `${Math.max(1, Math.round(trendWindow.windowSeconds))} s`}</span>
              <button className="trend-open-button" onClick={() => context.openPage('scope')} title="打开完整波形页">
                打开波形 <ArrowUpRight size={12} />
              </button>
            </div>
          </div>
          <div className="trend-legend">
            <span><i className="legend-violet" />V <b>{formatValue(telemetry?.voltageV, 2)}</b></span>
            <span><i className="legend-rose" />A <b>{formatValue(telemetry?.currentA, 3)}</b></span>
            <span><i className="legend-amber" />W <b>{formatValue(telemetry?.powerW, 2)}</b></span>
            <span><i className="legend-green" />°C <b>{formatValue(telemetry?.temperatureC, 1)}</b></span>
          </div>
          <TrendCanvas samples={samples} loading={loading && !isPreview} windowSeconds={trendWindow.windowSeconds} />
          <div className="chart-axis-labels">
            <span>−{formatTrendSpan(trendWindow.windowSeconds)}</span>
            <span>−{formatTrendSpan(trendWindow.windowSeconds * 0.66)}</span>
            <span>−{formatTrendSpan(trendWindow.windowSeconds * 0.33)}</span>
            <span>现在</span>
          </div>
          <div className="trend-footer">
            <span>{isPreview ? '本地合成数据' : connected ? '宿主实时数据' : '无数据源'}</span>
            <span>{trendWindow.count ? `${formatTrendSpan(trendWindow.windowSeconds)}内 ${trendWindow.count} 点${trendWindow.rate > 0 ? ` · ${trendWindow.rate.toFixed(0)} Hz` : ''}` : '0 个采样点'}</span>
          </div>
        </article>
      </section>

      <section className="dashboard-control-grid">
        <article className="panel control-panel output-panel">
          <div className="panel-heading">
            <SectionTitle icon={Zap} label="输出控制" meta="通道 01" />
            <span className={`output-state ${outputEnabled === true ? 'output-on' : outputEnabled === false ? 'output-off' : 'output-unknown'}`}>
              <i />{outputEnabled === true ? '开启' : outputEnabled === false ? '关闭' : '未知'}
            </span>
          </div>
          <div className="setpoint-edit-row">
            <label className="setpoint-field"><span>电压设定值</span><div><input aria-label="电压设定值，单位伏特" type="number" min="0" step="0.01" value={voltageDraft} placeholder="--" onChange={(event) => setVoltageDraft(event.target.value)} /><em>V</em></div></label>
            <label className="setpoint-field"><span>电流上限</span><div><input aria-label="电流上限，单位安培" type="number" min="0" step="0.001" value={currentDraft} placeholder="--" onChange={(event) => setCurrentDraft(event.target.value)} /><em>A</em></div></label>
            <button className="button button-small button-secondary apply-setpoint" disabled={!canManualControl || !setpointValid || busyAction !== null} onClick={applySetpoint}><Zap size={13} />应用</button>
          </div>
          <div className="output-control-main">
            <div>
              <span className="control-caption">恒压模式</span>
              <strong>{setpoint ? setpoint.voltageV.toFixed(2) : '--'} <small>V</small></strong>
              <span className="control-subvalue">电流上限&nbsp; {setpoint ? `${setpoint.currentLimitA.toFixed(3)} A` : '--'}</span>
            </div>
            <button
              className={`switch-control ${outputEnabled === true ? 'switch-on' : ''}`}
              type="button"
              role="switch"
              aria-checked={outputEnabled === true}
              aria-label="切换输出"
              disabled={!canManualControl || busyAction !== null}
              onClick={() => runAction(
                outputEnabled ? '关闭输出' : '开启输出',
                () => window.pss.setOutput(!outputEnabled),
                () => setPreviewOutput(!outputEnabled),
              )}
            ><span /></button>
          </div>
          <div className="output-control-footer">
            <span className="control-availability"><i />{canControl ? (isPreview ? '仅本地仿真' : '宿主已就绪') : '控制已锁定 · 无宿主'}</span>
            <button className="button button-small button-secondary" disabled={!canManualControl || busyAction !== null} onClick={() => runAction('将输出设为待机', () => window.pss.setOutput(false), () => setPreviewOutput(false))}>待机</button>
          </div>
        </article>

        <article className="panel control-panel protection-panel">
          <div className="panel-heading">
            <SectionTitle icon={ShieldCheck} label="保护限值" meta="启用的保护措施" />
            <span className={`protection-badge ${protectionKnown && !faultActive ? 'protection-good' : isPreview ? 'protection-preview' : 'protection-unknown'}`}>
              {protectionKnown && !faultActive ? '已上报' : isPreview ? '仿真' : '尚未读取'}
            </span>
          </div>
          <div className="protection-list">
            <div><span>OVP <small>过压</small></span><strong>{formatValue(isPreview ? 36 : protections?.ovpV)} <em>V</em></strong></div>
            <div><span>OCP <small>过流</small></span><strong>{formatValue(isPreview ? 5 : protections?.ocpA)} <em>A</em></strong></div>
            <div><span>OTP <small>过温</small></span><strong>{formatValue(isPreview ? 65 : protections?.otpC, 1)} <em>°C</em></strong></div>
          </div>
          <div className="protection-footer"><span>{isPreview ? '演示限值 · 未配置到硬件' : protectionKnown ? '已上报仿真限值' : connected ? '尚未读取设备配置' : '尚未上报限值'}</span><button className="icon-button" aria-label="保护信息" onClick={() => notify(isPreview ? '显示的保护阈值仅为预览示例值。' : '连接宿主适配器前，保护限值仅供读取。')}><CircleHelp size={15} /></button></div>
        </article>

        <article className="panel control-panel recording-panel">
          <div className="panel-heading">
            <SectionTitle icon={Disc3} label="采集会话" meta="数据录制" />
            <span className={`recording-indicator ${recording ? 'recording-on' : ''}`}><i />{recording ? '录制中' : '空闲'}</span>
          </div>
          <div className="recording-body">
            <div className="recording-symbol"><Disc3 size={24} strokeWidth={1.5} /></div>
            <div><strong>{recording === true ? '正在录制' : recording === false ? '准备录制' : '会话不可用'}</strong><span>{isPreview ? '生成的采样数据仅保留在此窗口' : connected ? '由宿主管理的采集会话' : '连接宿主后即可开始采集'}</span></div>
          </div>
          <button className={`button ${recording ? 'button-record-stop' : 'button-secondary'} recording-action`} disabled={!canControl || busyAction !== null} onClick={() => runAction(recording ? '停止录制' : '开始录制', () => window.pss.setRecording(!recording), () => setPreviewRecording(!recording))}>
            <CirclePlay size={15} />{recording ? '停止录制' : '开始录制'}
          </button>
        </article>

        <article className="panel control-panel presets-panel">
          <div className="panel-heading">
            <SectionTitle icon={Sparkles} label="快捷预设" meta="本地工作点" />
            <span className="preset-lock">{canControl ? '就绪' : '已锁定'}</span>
          </div>
          <div className="preset-list">
            {quickPresets.length ? quickPresets.map((preset, index) => <button key={preset.index} disabled={!canManualControl || !canApplyPreset || busyAction !== null} onClick={() => previewSetpoint(preset)}><span><i className={`preset-dot preset-dot-${['violet', 'rose', 'amber'][index]}`} />{preset.name || `${preset.voltage} V`} <small>{preset.voltage.toFixed(2)} V · {preset.current.toFixed(3)} A</small></span><ArrowUpRight size={14} /></button>) : <span className="presets-footer">没有可用的宿主预设。</span>}
          </div>
          <div className="presets-footer">预设从当前应用设置中读取。</div>
        </article>
      </section>

      <section className="emergency-strip">
        <div className="emergency-mark"><ShieldAlert size={18} /></div>
        <div className="emergency-copy"><strong>安全接管</strong><span>通过宿主优先请求关闭输出，并核验最终状态。</span></div>
        <span className="emergency-status"><Clock3 size={13} />{isPreview ? '仅预览' : connected ? '宿主请求' : '宿主不可用'}</span>
        <button className="button button-emergency"
          disabled={busyAction !== null || (!isPreview && (!connected || state?.isReplaying === true))}
          onClick={() => runAction(
            '紧急停止',
            () => window.pss.emergencyStop(),
            () => setPreviewOutput(false),
          )}
        ><ShieldAlert size={15} />紧急停止</button>
      </section>

      <div className="dashboard-note"><span><i className="note-dot" />{isPreview ? '仿真数据 · 未连接硬件' : '缺失遥测以 — 显示 · 不估算数值'}</span><span>电源工作室 <b>·</b> 桌面版</span></div>
    </div>
  );
}
