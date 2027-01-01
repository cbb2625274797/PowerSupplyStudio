import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ShieldAlert,
  ArrowDownRight,
  ArrowUpRight,
  CirclePlay,
  Clock3,
  Disc3,
  Gauge,
  Radio,
  ShieldCheck,
  Sparkles,
  Zap,
  Battery,
  Bolt,
} from 'lucide-react';
import type { OutputSetpoint, Telemetry } from '@shared/pss';
import type { TelemetrySeries } from '../telemetryHistory';
import { InstrumentGauge, TrendCanvas } from '../components/TelemetryCanvas';
import type { PageContext } from '../pageTypes';
import { DashboardPresets, validSetpoint } from './DashboardPresets';
import { DashboardProtection } from './DashboardProtection';
import '../styles/dashboard.css';

interface DashboardProps {
  context: PageContext;
  telemetry: Telemetry | null;
  samples: TelemetrySeries;
}

// The chart and its rate label must use the same inclusive 60 s window. Only
// ordered histories can skip the old prefix; preserve acquisition order otherwise.
function selectTrendWindow(samples: TelemetrySeries) {
  const ordered = !Array.isArray(samples) && samples.ordered;
  const valid = ordered ? samples : (Array.isArray(samples) ? samples : samples.toArray())
    .filter(sample => Number.isFinite(sample.sampledAt));
  if (!valid.length) return { count: 0, rate: 0, windowSeconds: 60, visible: valid, first: 0 };
  const latestAt = valid.at(-1)!.sampledAt!;
  const windowSeconds = Math.min(60, Math.max(1, (latestAt - valid.at(0)!.sampledAt!) / 1000));
  const start = latestAt - windowSeconds * 1000;
  let first = 0;
  let recent = valid;
  if (Array.isArray(valid)) {
    recent = valid.filter(sample => sample.sampledAt! >= start);
  } else {
    let end = valid.length;
    while (first < end) {
      const mid = (first + end) >>> 1;
      if (valid.at(mid)!.sampledAt! < start) first = mid + 1;
      else end = mid;
    }
  }
  const count = recent.length - first;
  const span = count > 1 ? (latestAt - recent.at(first)!.sampledAt!) / 1000 : 0;
  const visible = Array.isArray(recent) ? recent.filter(sample => sample.sampledAt! <= latestAt) : recent;
  return { count, rate: span > 0 ? (count - 1) / span : 0, windowSeconds, visible, first };
}

const formatValue = (value: number | null | undefined, decimals = 2) =>
  value == null || !Number.isFinite(value) ? '--' : value.toFixed(decimals);

// The bridge normalizes C# OperatingMode (0..3) to its enum name.
function operatingMode(mode: Telemetry['mode']) {
  switch (mode) {
    case 'Off': return '关闭';
    case 'Cv': return 'CV · 恒压';
    case 'Cc': return 'CC · 恒流';
    case 'Fault': return '故障';
    default: return '未知';
  }
}

function MeasurementCard({
  label,
  value,
  unit,
  icon: Icon,
  accent,
  loading,
  decimals = 2,
}: {
  label: string;
  value: number | null | undefined;
  unit: string;
  icon: typeof Activity;
  accent: string;
  loading: boolean;
  decimals?: number;
}) {
  return (
    <article className={`measurement-card accent-${accent}`}>
      <div className="measurement-card-top">
        <span className="measurement-label">{label}</span>
        <span className="measurement-icon"><Icon size={15} strokeWidth={1.8} /></span>
      </div>
      <div className="measurement-value-row">
        {loading ? <span className="skeleton-value" /> : <strong>{formatValue(value, decimals)}</strong>}
        <span className="measurement-unit">{unit}</span>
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

export function Dashboard({ context, telemetry: latest, samples }: DashboardProps) {
  const { snapshot, loading, error, isPreview, previewState, canControl, canManualControl, busyAction, runAction, setPreviewOutput, setPreviewRecording, setPreviewSetpoint, notify } = context;
  const state = snapshot.state;
  const connected = state?.connection.mode === 'connected';
  const writeStatus = isPreview ? null : state?.writeUnconfirmed ? '写入未确认'
    : state?.writeVerificationPending ? '写入复核中' : null;
  const waitingForMeter = !isPreview && connected && state?.rustTools === true
    && state.sourceKind === 'hardware' && !state.isReplaying && state.hasTelemetry === false;
  const telemetry = waitingForMeter ? null : latest;
  const outputEnabled = isPreview ? previewState.outputEnabled : waitingForMeter ? null : state?.outputEnabled ?? null;
  const recording = isPreview ? previewState.recording : state?.recording ?? null;
  // Stopping an existing host recording does not require device edit access.
  const canToggleRecording = waitingForMeter || writeStatus
    ? recording === true && context.hostAvailable && !!state?.sessionId && state.sessionId !== 'none'
    : canControl;
  const setpoint = isPreview ? previewState.setpoint : state?.setpoint ?? null;
  const [voltageDraft, setVoltageDraft] = useState('');
  const [currentDraft, setCurrentDraft] = useState('');
  const dirtyDrafts = useRef([false, false]);
  const [drag, onDragChange] = useState<{ index: number; value: string } | null>(null);
  const [pending, setPending] = useState<OutputSetpoint | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const draftSession = JSON.stringify([isPreview, state?.sessionId, state?.sourceKind, state?.connection.mode]);
  const updateDraft = (index: number, value: string) => {
    if (!canManualControl || busyAction !== null) return;
    dirtyDrafts.current[index] = true;
    if (index === 0) setVoltageDraft(value);
    else setCurrentDraft(value);
  };
  const dp = context.dp200;
  const simulated = isPreview || state?.sourceKind === 'simulation';
  const protections = isPreview ? { ovpV: 36, ocpA: 5, otpC: 65, oppW: null } : simulated ? state?.protections : null;
  const system = dp.system?.settings;
  const group = dp.active;
  const protectionStatus = writeStatus ? '状态待核对' : simulated ? '仿真' : !connected ? '未连接' : state?.isReplaying ? '回放'
    : !dp.session ? '不支持' : dp.reading ? '读取中' : dp.saving ? '确认中'
    : group && system ? `M${group.index} · 已读取` : dp.presets && !group ? '当前组未知'
    : system || dp.presets ? '部分读取' : dp.failed ? '读取失败' : '等待采集';
  const protectionNote = writeStatus ? `${writeStatus}，保护限值暂不可读` : simulated ? '仿真限值 · 非硬件' : !dp.session ? '连接 DP200 后自动读取'
    : dp.reading ? '正在读取设备配置' : dp.failed ? '配置不完整，请重新读取'
    : dp.presets && !group ? '设备未报告当前组，过压、过流未知' : dp.readAt ? `读取于 ${dp.readAt} · 反接保护${system?.reverseProtectionEnabled ? '开' : '关'}` : '等待有效设备数据';

  const restoreDrafts = () => {
    dirtyDrafts.current = [false, false];
    setVoltageDraft(setpoint ? String(setpoint.voltageV) : '');
    setCurrentDraft(setpoint ? String(setpoint.currentLimitA) : '');
  };
  useEffect(() => {
    onDragChange(null);
    setPending(null);
    setUnconfirmed(false);
    restoreDrafts();
  }, [draftSession]);

  useEffect(() => {
    // Drag previews are separate from typed drafts and confirmed settings.
    // Polling may refresh clean fields, but must not replace an unapplied edit.
    if (!dirtyDrafts.current[0] || voltageDraft !== '' && Number(voltageDraft) === setpoint?.voltageV) {
      dirtyDrafts.current[0] = false;
      setVoltageDraft(setpoint ? String(setpoint.voltageV) : '');
    }
    if (!dirtyDrafts.current[1] || currentDraft !== '' && Number(currentDraft) === setpoint?.currentLimitA) {
      dirtyDrafts.current[1] = false;
      setCurrentDraft(setpoint ? String(setpoint.currentLimitA) : '');
    }
  }, [setpoint?.voltageV, setpoint?.currentLimitA]);

  const voltageValue = Number(voltageDraft);
  const currentValue = Number(currentDraft);
  const trendWindow = useMemo(() => selectTrendWindow(samples), [samples]);
  const formatTrendSpan = (seconds: number) => {
    if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
    if (seconds <= 60) return `${seconds < 10 ? Number(seconds.toFixed(1)) : Math.round(seconds)} 秒`;
    return `${Number((seconds / 60).toFixed(1))} 分钟`;
  };
  const mode = operatingMode(telemetry?.mode);
  const faultActive = (!isPreview && state?.fault?.active === true) || mode === '故障';
  const modeLabel = faultActive ? '故障' : !isPreview && !connected && !state?.isReplaying ? '未连接'
    : !telemetry || (!isPreview && !state?.hasTelemetry) ? '暂无测量' : mode;
  const totals = isPreview ? samples.at(-1) : null;
  const powerLimited = !isPreview && state?.sourceKind === 'hardware' && outputEnabled === true;
  const validPair = (target: OutputSetpoint) => validSetpoint(target)
    && (!powerLimited || target.voltageV * target.currentLimitA <= 200);
  const voltageStepV = !isPreview && state?.sourceKind === 'hardware' ? 0.01 : 0.001;
  const snapVoltage = (v: number) => voltageStepV === 0.01 ? Math.round(v * 100) / 100 : v;
  const fmtVoltage = (v: number) => v.toFixed(voltageStepV === 0.01 ? 2 : 3);
  const typed = { voltageV: voltageValue, currentLimitA: currentValue };
  const setpointValid = voltageDraft !== '' && currentDraft !== '' && validPair({ ...typed, voltageV: snapVoltage(voltageValue) });
  const busy = busyAction !== null || !!pending || (!isPreview && !!(state?.isBusy || dp.reading || dp.saving));
  const controlLocked = !canManualControl || !!writeStatus || busy || faultActive || outputEnabled == null
    || (!isPreview && (!connected || !state?.sessionId || state.sessionId === 'none' || !state.hasTelemetry
      || state.isAutomationRunning || state.isReplaying || state.sourceKind === 'replay' || state.sourceKind === 'none'));
  const locked = controlLocked || !setpoint;
  const submission = useRef<OutputSetpoint | null>(null);
  useEffect(() => { submission.current = null; }, [draftSession]);
  const submit = (rawTarget: OutputSetpoint, index?: number) => {
    if (locked || !setpoint || submission.current) return;
    const target = { ...rawTarget, voltageV: snapVoltage(rawTarget.voltageV) };
    if (!validPair(target)) {
      notify('设定值超出允许范围，未发送。输出开启时电压 × 电流上限不能超过 200 W。');
      return;
    }
    if (target.voltageV === setpoint.voltageV && target.currentLimitA === setpoint.currentLimitA) return;
    const sessionId = state?.sessionId;
    setUnconfirmed(false);
    const accept = () => {
      if (index !== 1) updateDraft(0, fmtVoltage(target.voltageV));
      if (index !== 0) updateDraft(1, target.currentLimitA.toFixed(3));
    };
    runAction('应用设定值', async () => {
      if (!sessionId) throw new Error('未连接设备，未发送设定值。');
      submission.current = target;
      setPending(target);
      let confirmed = false;
      try {
        const result = await window.pss.setSetpoint(target, sessionId, setpoint);
        confirmed = result.ok;
        return result;
      } finally {
        if (submission.current === target) {
          submission.current = null;
          setPending(null);
          if (confirmed) accept();
          else setUnconfirmed(true);
        }
      }
    }, () => { accept(); setPreviewSetpoint(target); });
  };
  const applySetpoint = () => { if (!drag && setpointValid) submit(typed); };
  const withGrip = (index: number, value: number): OutputSetpoint => index === 0
    ? { voltageV: value, currentLimitA: setpoint!.currentLimitA }
    : { voltageV: setpoint!.voltageV, currentLimitA: value };
  const commitGrip = (index: number, value: number) => {
    if (setpoint) submit(withGrip(index, value), index);
  };
  const displayVoltage = drag?.index === 0 ? drag.value : pending ? pending.voltageV.toFixed(3) : voltageDraft;
  const displayCurrent = drag?.index === 1 ? drag.value : pending ? pending.currentLimitA.toFixed(3) : currentDraft;
  const connectionLabel = isPreview
    ? '仿真预览'
    : connected
      ? '设备已连接'
      : state?.connection.mode === 'connecting'
        ? '连接中'
        : state?.connection.hostBridge === 'ready'
          ? '宿主已就绪 · 未连接设备'
          : state?.connection.hostBridge === 'bootstrap-requested' ? '宿主启动中' : '宿主离线';
  const faultKnown = isPreview || (connected && !waitingForMeter);
  const faultCodeLabel = state?.fault?.code === 'DP200_PROTECTION' ? '设备保护' : state?.fault?.code ?? '已触发';
  const faultLabel = faultActive ? `故障 · ${faultCodeLabel}`
    : isPreview ? '仿真 · 无故障' : faultKnown ? '无故障' : '故障状态未知';

  return (
    <div className="page-view dashboard-view">
      <div className="page-heading dashboard-heading">
        <div>
          <div className="eyebrow page-kicker"><span className="kicker-line" /> 工作站 / 01 · 控制</div>
          <h1>输出控制中心</h1>
          <p>{waitingForMeter ? state.monitorPaused ? '设备保持连接，采集已暂停。可在设备诊断中恢复采集。' : '设备保持连接，等待仪表数据恢复。' : '在同一视图中查看供电、保护和实时测量。'}</p>
        </div>
        <div className="dashboard-session">
          <span className="session-label">会话</span>
          <strong>{telemetry?.sampledAt ? new Date(telemetry.sampledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '--:--:--'}</strong>
          <span>{isPreview ? '仿真时钟' : waitingForMeter ? '等待仪表' : connected ? '最近宿主采样' : '尚未收到采样'}</span>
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
          </div>
        </div>
        <div className="command-state-badges">
          <span className={`status-chip ${connected ? 'chip-green' : isPreview ? 'chip-amber' : 'chip-muted'}`}>
            <i />{connectionLabel}
          </span>
          {(faultActive || !writeStatus) && <span className={`status-chip ${faultActive ? 'chip-red' : faultKnown ? 'chip-green' : 'chip-amber'}`}>
            <i />{faultLabel}
          </span>}
          {writeStatus && <span className="status-chip chip-amber"><i />{writeStatus} · 普通控制锁定</span>}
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

      <section className="measurement-grid" aria-label={waitingForMeter ? '等待仪表数据' : '实时测量'}>
        <MeasurementCard label="输出电压" value={telemetry?.voltageV} unit="V" icon={Zap} accent="violet" loading={loading && !isPreview} />
        <MeasurementCard label="输出电流" value={telemetry?.currentA} unit="A" icon={ArrowDownRight} accent="rose" loading={loading && !isPreview} />
        <MeasurementCard label="输出功率" value={telemetry?.powerW} unit="W" icon={ArrowUpRight} accent="amber" loading={loading && !isPreview} />
        <MeasurementCard label="板载温度" value={telemetry?.temperatureC} unit="°C" icon={Activity} accent="green" loading={loading && !isPreview} />
        <MeasurementCard label="累计能量" value={telemetry?.energyWh ?? totals?.energyWh} decimals={3} unit="Wh" icon={Bolt} accent="amber" loading={loading && !isPreview} />
        <MeasurementCard label="累计容量" value={telemetry?.capacityAh ?? totals?.capacityAh} decimals={3} unit="Ah" icon={Battery} accent="green" loading={loading && !isPreview} />
        <MeasurementCard label="累计时间" value={telemetry?.workSeconds == null ? null : telemetry.workSeconds / 3600} decimals={2} unit="h" icon={Clock3} accent="violet" loading={loading && !isPreview} />
      </section>

      <section className="instrument-grid">
        <article className="panel glass-panel gauge-panel">
          <div className="panel-heading">
            <SectionTitle icon={Gauge} label="输出范围" meta="电压 · 电流 · 功率" />
            <span className={`small-state ${isPreview || waitingForMeter ? 'small-state-amber' : connected ? 'small-state-green' : ''}`}><i />{isPreview ? '仿真' : waitingForMeter ? '等待仪表' : connected ? '实时' : '空闲'}</span>
          </div>
          <InstrumentGauge key={draftSession} telemetry={telemetry}
            voltageDraft={displayVoltage} currentDraft={displayCurrent}
            disabled={locked}
            onDraftChange={updateDraft} onDragChange={onDragChange} onCommit={commitGrip} voltageStep={voltageStepV} />
          <p className="gauge-draft-hint">{writeStatus ? '普通控制已锁定，仍可紧急关断' : waitingForMeter ? '仪表数据暂不可用，请核对设备面板' : '拖动后松手即应用 · 按住 Shift 吸附整数'}</p>
          <div className="gauge-legend">
            <span><i className="legend-violet" />电压</span>
            <span><i className="legend-rose" />电流</span>
            <span><i className="legend-green" />功率</span>
          </div>
        </article>

        <article className="panel glass-panel trend-panel">
          <div className="panel-heading trend-heading">
            <SectionTitle icon={Activity} label={waitingForMeter ? '波形趋势' : '实时趋势'} meta="分轨多通道 · 60 秒窗口" />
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
          <TrendCanvas samples={trendWindow.visible} first={trendWindow.first} hasSamples={samples.length > 1}
            loading={loading && !isPreview} windowSeconds={trendWindow.windowSeconds} />
          <div className="chart-axis-labels">
            <span>−{formatTrendSpan(trendWindow.windowSeconds)}</span>
            <span>−{formatTrendSpan(trendWindow.windowSeconds * 0.66)}</span>
            <span>−{formatTrendSpan(trendWindow.windowSeconds * 0.33)}</span>
            <span>{waitingForMeter ? '末次采样' : '现在'}</span>
          </div>
          <div className="trend-footer">
            <span>{isPreview ? '本地合成数据' : waitingForMeter ? '等待仪表' : connected ? '宿主实时数据' : '无数据源'}</span>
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
            <label className="setpoint-field"><span>电压设定值</span><div><input aria-label="电压设定值，单位伏特" type="number" min="0" max="30" step="0.01" disabled={locked || !!drag} value={displayVoltage} placeholder="--" onChange={(event) => updateDraft(0, event.target.value)} /><em>V</em></div></label>
            <label className="setpoint-field"><span>电流上限</span><div><input aria-label="电流上限，单位安培" type="number" min="0" max="10" step="0.001" disabled={locked || !!drag} value={displayCurrent} placeholder="--" onChange={(event) => updateDraft(1, event.target.value)} /><em>A</em></div></label>
            <button className="button button-small button-secondary apply-setpoint" disabled={locked || !!drag || !setpointValid} onClick={applySetpoint}><Zap size={13} />应用</button>
          </div>
          {unconfirmed && <p className="setpoint-unconfirmed" role="alert">设定值未确认，请核对设备面板后重新读取。</p>}
          <div className="output-control-main">
            <div>
              <span className="control-caption">实测模式 · {modeLabel}</span>
              <strong>{formatValue(setpoint?.voltageV, 3)} <small>V</small></strong>
              <span className="control-subvalue">电流上限&nbsp; {setpoint ? `${setpoint.currentLimitA.toFixed(3)} A` : '--'}</span>
            </div>
            {waitingForMeter ? <span className="output-state output-unknown" role="status">输出状态未知</span> : <button
              className={`switch-control ${outputEnabled === true ? 'switch-on' : ''}`}
              type="button"
              role="switch"
              aria-checked={outputEnabled === true}
              aria-label="切换输出"
              disabled={controlLocked || !!drag}
              onClick={() => runAction(
                outputEnabled ? '关闭输出' : '开启输出',
                () => window.pss.setOutput(!outputEnabled),
                () => setPreviewOutput(!outputEnabled),
              )}
            ><span /></button>}
          </div>
          <div className="output-control-footer">
            <span className="control-availability"><i />{controlLocked ? '控制已锁定' : isPreview ? '仅本地仿真' : '宿主已就绪'}</span>
            <button className="button button-small button-secondary" disabled={!setpoint || !!drag || !!pending || busyAction !== null}
              title="恢复当前设定，仅丢弃未应用的修改" onClick={restoreDrafts}>还原设定</button>
            <button className="button button-small button-secondary" disabled={controlLocked || !!drag} onClick={() => runAction('将输出设为待机', () => window.pss.setOutput(false), () => setPreviewOutput(false))}>待机</button>
          </div>
        </article>

        <article className="panel control-panel protection-panel">
          <div className="panel-heading">
            <SectionTitle icon={ShieldCheck} label="保护限值" meta={writeStatus ? '暂不可读' : simulated ? '仿真参数' : system || group ? '点击数值编辑' : '设备配置快照'} />
            <span className={`protection-badge ${system && group && !faultActive && !writeStatus ? 'protection-good' : 'protection-preview'}`}>{protectionStatus}</span>
          </div>
          <DashboardProtection key={JSON.stringify([dp.session, dp.system?.revision, dp.presets?.revision, group?.index, writeStatus])}
            writeLocked={!!writeStatus}
            context={context} fallback={protections} note={protectionNote} />
        </article>

        <article className="panel control-panel recording-panel">
          <div className="panel-heading">
            <SectionTitle icon={Disc3} label="采集会话" meta="数据录制" />
            <span className={`recording-indicator ${recording ? 'recording-on' : ''}`}><i />{recording ? '录制中' : '空闲'}</span>
          </div>
          <div className="recording-body">
            <div className="recording-symbol"><Disc3 size={24} strokeWidth={1.5} /></div>
            <div><strong>{recording === true ? '正在录制' : waitingForMeter ? '等待仪表' : recording === false ? '准备录制' : '会话不可用'}</strong><span>{isPreview ? '生成的采样数据仅保留在此窗口' : connected ? '由宿主管理的采集会话' : '连接宿主后即可开始采集'}</span></div>
          </div>
          <button className={`button ${recording ? 'button-record-stop' : 'button-secondary'} recording-action`} disabled={!canToggleRecording || busyAction !== null} onClick={() => runAction(recording ? '停止录制' : '开始录制', () => window.pss.setRecording(!recording), () => setPreviewRecording(!recording))}>
            <CirclePlay size={15} />{recording ? '停止录制' : '开始录制'}
          </button>
        </article>
      </section>

      <section className="emergency-strip">
        <div className="emergency-mark"><ShieldAlert size={18} /></div>
        <div className="emergency-copy"><strong>安全接管</strong><span>通过宿主优先请求关闭输出，并核验最终状态。</span></div>
        <span className="emergency-status"><Clock3 size={13} />{isPreview ? '仅预览' : connected ? '宿主请求' : '宿主不可用'}</span>
        <button className="button button-emergency" disabled={!context.canEmergencyStop} onClick={context.emergencyStop}>
          <ShieldAlert size={15} />紧急停止
        </button>
      </section>

      <DashboardPresets context={context} locked={locked || !!drag} powerLimited={powerLimited}
        saveLocked={busy || faultActive || !!drag} submit={submit} />

      <div className="dashboard-note"><span><i className="note-dot" />{isPreview ? '仿真数据 · 未连接硬件' : '缺失遥测以 — 显示 · 不估算数值'}</span><span>伏序 VoltHelm <b>·</b> DP200 上位机</span></div>
    </div>
  );
}
