import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AudioWaveform,
  ChevronDown,
  Command,
  Cpu,
  Gauge,
  LayoutDashboard,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Sparkles,
  Workflow,
  Zap,
} from 'lucide-react';
import type { AppState, ActionResult, OutputSetpoint, Telemetry, TelemetryBatch, TelemetrySample } from '@shared/pss';
import { AutomationPage, DevicePage, ScopePage, SystemPage, TriggerPage } from './pages/InstrumentPages';
import { Dashboard } from './pages/Dashboard';
import type { HostSnapshot, PageContext, PageId, PreviewState } from './pageTypes';
import './styles/global.css';

const navigation: { id: PageId; label: string; icon: typeof LayoutDashboard; number: string }[] = [
  { id: 'dashboard', label: '仪表盘', icon: LayoutDashboard, number: '01' },
  { id: 'scope', label: '波形', icon: AudioWaveform, number: '02' },
  { id: 'trigger', label: '触发', icon: ShieldAlert, number: '03' },
  { id: 'automation', label: '自动化', icon: Workflow, number: '04' },
  { id: 'device', label: '设备', icon: Cpu, number: '05' },
  { id: 'system', label: '系统', icon: Settings2, number: '06' },
];

const initialSnapshot: HostSnapshot = {
  state: null,
  latest: null,
  samples: [],
  settings: null,
  automation: null,
  devices: [],
  replayFiles: [],
  logs: [],
  triggerConfig: null,
  triggerStatus: null,
  captures: [],
};

const defaultPreviewSetpoint: OutputSetpoint = { voltageV: 12, currentLimitA: 1.5 };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '无法读取本地宿主桥接。';
}

function previewTelemetry(clock: number, preview: PreviewState): Telemetry {
  const phase = clock * 0.105;
  const output = preview.outputEnabled;
  const voltageV = output ? preview.setpoint.voltageV + Math.sin(phase) * 0.035 : 0;
  const currentA = output ? preview.setpoint.currentLimitA * (0.48 + Math.sin(phase * 1.27) * 0.035) : 0;
  return {
    voltageV,
    currentA,
    powerW: voltageV * currentA,
    temperatureC: 28.6 + Math.sin(phase * 0.24) * 0.22,
    sampledAt: Date.now(),
  };
}

function previewSamples(clock: number, preview: PreviewState): TelemetrySample[] {
  const now = Date.now();
  return Array.from({ length: 72 }, (_, index) => {
    const phase = (clock - (71 - index) * 0.72) * 0.105;
    const output = preview.outputEnabled;
    const voltageV = output ? preview.setpoint.voltageV + Math.sin(phase) * 0.035 : 0;
    const currentA = output ? preview.setpoint.currentLimitA * (0.48 + Math.sin(phase * 1.27) * 0.035) : 0;
    return {
      sequence: index,
      voltageV,
      currentA,
      powerW: voltageV * currentA,
      temperatureC: 28.6 + Math.sin(phase * 0.24) * 0.22,
      sampledAt: now - (71 - index) * 500,
    };
  });
}

function mergeTelemetryBatch(current: TelemetrySample[], batch: TelemetryBatch, epochRef: { current: string | null }): TelemetrySample[] {
  const previousEpoch = epochRef.current;
  const lastSequence = current.length ? current[current.length - 1].sequence : null;
  const firstNewSequence = batch.samples.find((sample) => lastSequence === null || sample.sequence > lastSequence)?.sequence ?? null;
  const reset = previousEpoch === null
    || previousEpoch !== batch.epoch
    || batch.lostSamples > 0
    || (lastSequence !== null && firstNewSequence !== null && firstNewSequence > lastSequence + 1);
  epochRef.current = batch.epoch;
  if (reset) return batch.samples.slice(-12000);
  if (batch.samples.length === 0) return current;
  const appended = batch.samples.filter((sample) => lastSequence === null || sample.sequence > lastSequence);
  return [...current, ...appended].slice(-12000);
}

async function readTelemetryHistory(maxSamples: number): Promise<TelemetryBatch> {
  const batches: TelemetryBatch[] = [];
  let count = 0;
  let lostSamples = 0;
  let epoch = '';
  while (count < maxSamples) {
    const batch = await window.pss.getSamples({ limit: 2000 });
    const previousBatch = batches[batches.length - 1];
    const previousSequence = previousBatch?.samples[previousBatch.samples.length - 1]?.sequence;
    const firstSequence = batch.samples[0]?.sequence;
    const hasGap = previousSequence !== undefined && firstSequence !== undefined && firstSequence > previousSequence + 1;
    if ((epoch && batch.epoch !== epoch) || batch.lostSamples > 0 || hasGap) {
      batches.length = 0;
      count = 0;
    }
    if (!epoch || batch.epoch !== epoch) count = 0;
    epoch = batch.epoch;
    lostSamples += batch.lostSamples;
    batches.push(batch);
    count += batch.samples.length;
    if (batch.samples.length < 2000) break;
  }
  return { epoch, lostSamples, samples: batches.flatMap((batch) => batch.samples).slice(-maxSamples) };
}

export function App() {
  const [activePage, setActivePage] = useState<PageId>('dashboard');
  const [snapshot, setSnapshot] = useState<HostSnapshot>(initialSnapshot);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [isPreview, setIsPreview] = useState(false);
  const [previewClock, setPreviewClock] = useState(0);
  const [previewState, setPreviewState] = useState<PreviewState>({
    outputEnabled: false,
    recording: false,
    setpoint: defaultPreviewSetpoint,
  });
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const telemetryEpoch = useRef<string | null>(null);
  const requestInFlight = useRef<symbol | null>(null);
  const hostOffline = useRef(false);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const refresh = useCallback(() => {
    setLoading(true);
    setRefreshKey((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const requestToken = Symbol('host-poll');
    let retryTimer: number | null = null;
    let poller: number | null = null;

    const stopPollingForOfflineHost = (state: AppState) => {
      if (state.connection.hostBridge !== 'offline') return;
      hostOffline.current = true;
      if (poller !== null) window.clearInterval(poller);
      setSnapshot({ ...initialSnapshot, state });
    };

    const refreshOfflineState = async () => {
      try {
        const state = await window.pss.getState();
        if (active) stopPollingForOfflineHost(state);
      } catch {
        // Keep the current snapshot when the host is still starting or unavailable.
      }
    };

    const loadInitial = async () => {
      if (!active) return;
      if (requestInFlight.current !== null) {
        retryTimer = window.setTimeout(() => void loadInitial(), 100);
        return;
      }
      requestInFlight.current = requestToken;
      try {
        const [state, latest, samples, settings, automation, devices, replayFiles, logs, triggerConfig, triggerStatus, captures] = await Promise.all([
          window.pss.getState(),
          window.pss.getLatest(),
          readTelemetryHistory(12000),
          window.pss.getSettings(),
          window.pss.getAutomation(),
          window.pss.getDevices(),
          window.pss.getReplayFiles(),
          window.pss.getLogs(),
          window.pss.getTriggerConfig(),
          window.pss.getTriggerStatus(),
          window.pss.getTriggerCaptures(),
        ]);
        if (!active) return;
        stopPollingForOfflineHost(state);
        setSnapshot((current) => ({ ...current, state, latest, samples: mergeTelemetryBatch(current.samples, samples, telemetryEpoch), settings, automation, devices, replayFiles, logs, triggerConfig, triggerStatus, captures }));
        setError(null);
      } catch (loadError) {
        if (active) {
          setError(errorMessage(loadError));
          await refreshOfflineState();
        }
      } finally {
        if (requestInFlight.current === requestToken) requestInFlight.current = null;
        if (active) setLoading(false);
      }
    };

    const pollLive = async () => {
      if (requestInFlight.current !== null || !active) return;
      requestInFlight.current = requestToken;
      try {
        const [state, latest, samples, triggerStatus, captures] = await Promise.all([
          window.pss.getState(),
          window.pss.getLatest(),
          readTelemetryHistory(12000),
          window.pss.getTriggerStatus(),
          window.pss.getTriggerCaptures(),
        ]);
        if (!active) return;
        stopPollingForOfflineHost(state);
        setSnapshot((current) => ({ ...current, state, latest, samples: mergeTelemetryBatch(current.samples, samples, telemetryEpoch), triggerStatus, captures }));
        setError(null);
      } catch (pollError) {
        if (active) {
          setError(errorMessage(pollError));
          await refreshOfflineState();
        }
      } finally {
        if (requestInFlight.current === requestToken) requestInFlight.current = null;
      }
    };

    void loadInitial();
    poller = window.setInterval(() => {
      if (!hostOffline.current) void pollLive();
    }, 1800);
    return () => {
      active = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (poller !== null) window.clearInterval(poller);
    };
  }, [refreshKey]);

  useEffect(() => {
    if (!isPreview) return undefined;
    const timer = window.setInterval(() => setPreviewClock((clock) => clock + 1), 700);
    return () => window.clearInterval(timer);
  }, [isPreview]);

  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  const simulatedTelemetry = useMemo(() => previewTelemetry(previewClock, previewState), [previewClock, previewState]);
  const simulatedSamples = useMemo(() => previewSamples(previewClock, previewState), [previewClock, previewState]);
  const telemetry = isPreview ? simulatedTelemetry : snapshot.latest;
  const samples = isPreview ? simulatedSamples : snapshot.samples;
  const pageSnapshot = useMemo(() => ({ ...snapshot, latest: telemetry, samples }), [snapshot, telemetry, samples]);
  const connected = snapshot.state?.connection.mode === 'connected';
  const hostAvailable = snapshot.state?.connection.hostBridge === 'ready';
  const canControl = isPreview || snapshot.state?.canControl === true || snapshot.state?.controlSurface === 'dp200-dedicated-edit';
  const canManualControl = canControl && snapshot.state?.isAutomationRunning !== true && snapshot.state?.isReplaying !== true;

  const setPreviewOutput = useCallback((enabled: boolean) => {
    setPreviewState((current) => ({ ...current, outputEnabled: enabled }));
  }, []);
  const setPreviewRecording = useCallback((enabled: boolean) => {
    setPreviewState((current) => ({ ...current, recording: enabled }));
  }, []);
  const setPreviewSetpoint = useCallback((setpoint: OutputSetpoint) => {
    setPreviewState((current) => ({ ...current, setpoint }));
  }, []);

  const runAction = useCallback((label: string, action: () => Promise<ActionResult>, previewAction?: () => void) => {
    if (isPreview) {
      previewAction?.();
      notify(`${label} · 仅本地仿真，未向设备发送命令。`);
      return;
    }
    setBusyAction(label);
    void action().then((result) => {
      setBusyAction(null);
      notify(result.ok ? `${label}已完成。` : result.message);
      if (result.ok) setRefreshKey((value) => value + 1);
    }).catch((actionError: unknown) => {
      setBusyAction(null);
      const message = errorMessage(actionError);
      setError(message);
      notify(message);
      setRefreshKey((value) => value + 1);
    });
  }, [isPreview, notify]);

  const togglePreview = useCallback(() => {
    if (!isPreview) {
      setPreviewState((current) => ({ ...current, outputEnabled: true }));
      setPreviewClock(0);
      setError(null);
      setIsPreview(true);
      notify('已启用本地仿真数据，未建立设备连接。');
    } else {
      setIsPreview(false);
      notify('本地预览已停止，宿主数据保持独立。');
    }
  }, [isPreview, notify]);

  const context: PageContext = {
    snapshot: pageSnapshot,
    loading,
    error,
    isPreview,
    previewState,
    canControl,
    canManualControl,
    hostAvailable,
    busyAction,
    runAction,
    refresh,
    togglePreview,
    notify,
    setPreviewOutput,
    setPreviewRecording,
    setPreviewSetpoint,
  };

  const pageContent = () => {
    switch (activePage) {
      case 'dashboard': return <Dashboard context={context} telemetry={telemetry} samples={samples} />;
      case 'scope': return <ScopePage context={context} />;
      case 'trigger': return <TriggerPage context={context} />;
      case 'automation': return <AutomationPage context={context} />;
      case 'device': return <DevicePage context={context} />;
      case 'system': return <SystemPage context={context} />;
    }
  };

  const currentPageLabel = navigation.find((item) => item.id === activePage)?.label ?? '仪表盘';
  const connectionLabel = isPreview ? '仿真' : connected
    ? (snapshot.state?.connection.deviceName ?? '设备已连接')
    : hostAvailable ? '宿主已就绪 · 未连接设备'
      : snapshot.state?.connection.hostBridge === 'bootstrap-requested' ? '宿主启动中' : '宿主离线';

  return (
    <div className="app-shell">
      <aside className="sidebar glass-rail">
        <div className="brand-lockup">
          <div className="brand-mark"><Zap size={18} fill="currentColor" strokeWidth={1.4} /></div>
          <div><strong>电源</strong><span>工作室 <i>桌面版</i></span></div>
          <span className="brand-version">1.0.5</span>
        </div>
        <div className="sidebar-workspace"><span className="workspace-mark"><Gauge size={14} /></span><div><span>工作区</span><strong>工作台 01</strong></div><ChevronDown size={14} /></div>
        <div className="nav-section-label">仪表</div>
        <nav className="primary-nav" aria-label="主导航">
          {navigation.map(({ id, label, icon: Icon, number }) => (
            <button key={id} className={`nav-item ${activePage === id ? 'nav-item-active' : ''}`} aria-current={activePage === id ? 'page' : undefined} onClick={() => setActivePage(id)}>
              <span className="nav-item-icon"><Icon size={17} strokeWidth={1.8} /></span><span className="nav-item-label">{label}</span><span className="nav-item-number">{number}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-spacer" />
        <div className={`sidebar-host-card ${isPreview ? 'host-preview' : ''}`}>
          <div className="sidebar-host-top"><span className="host-indicator"><i /></span><span>宿主桥接</span><span className="host-card-status">{isPreview ? '仿真' : hostAvailable ? '就绪' : snapshot.state?.connection.hostBridge === 'bootstrap-requested' ? '启动中' : '离线'}</span></div>
          <strong>{isPreview ? '预览数据已启用' : connected ? snapshot.state?.connection.deviceName ?? '设备已连接' : hostAvailable ? '宿主已就绪 · 未连接设备' : '等待宿主服务'}</strong>
          <span>{isPreview ? '仅本地运行 · 非硬件数据' : '类型化 IPC · 不直接访问设备'}</span>
        </div>
        <div className="sidebar-footer"><div className="sidebar-footer-mark"><Command size={13} /></div><div><span>本地工作站</span><strong>Windows 桌面版</strong></div><span className="windows-tag">WIN</span></div>
      </aside>

      <main className="workspace-main">
        <header className="topbar glass-topbar">
          <div className="breadcrumbs"><span>工作站 01</span><span className="breadcrumb-separator">/</span><strong>{currentPageLabel}</strong><span className="breadcrumb-status"><i />本机会话</span></div>
          <div className="topbar-actions">
            <div className={`topbar-link-state ${isPreview ? 'topbar-link-preview' : connected ? 'topbar-link-connected' : hostAvailable ? 'topbar-link-ready' : ''}`}><span className="topbar-dot" /><span>{connectionLabel}</span></div>
            <button className={`button topbar-preview ${isPreview ? 'preview-stop' : ''}`} onClick={togglePreview}><Sparkles size={14} />{isPreview ? '停止预览' : '开始预览'}</button>
            <button className="icon-button topbar-refresh" aria-label="刷新宿主数据" onClick={refresh} disabled={loading}><RefreshCw size={15} /></button>
            <div className="topbar-avatar" aria-label="本地工作站">P</div>
          </div>
        </header>
        <div className="workspace-scroll" key={activePage}>
          {pageContent()}
        </div>
      </main>

      {toast && <div className="toast-message" role="status"><Activity size={14} /><span>{toast}</span><button className="toast-close" aria-label="关闭通知" onClick={() => setToast(null)}>×</button></div>}
    </div>
  );
}
