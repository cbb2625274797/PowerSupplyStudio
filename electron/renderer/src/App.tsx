import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Activity,
  AudioWaveform,
  Cpu,
  LayoutDashboard,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Settings2,
  ShieldAlert,
  Workflow,
  Zap,
} from 'lucide-react';
import type { AppState, ActionResult, HostBridgeStatus, OutputSetpoint, Telemetry, TelemetryBatch, TelemetrySample } from '@shared/pss';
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
  sampleEpoch: null,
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
  const count = 1200;
  const stepMs = 500;
  let capacityAh = 0;
  let energyWh = 0;
  let previousAt: number | null = null;
  const list: TelemetrySample[] = [];
  for (let index = 0; index < count; index += 1) {
    const sampledAt = now - (count - 1 - index) * stepMs;
    const phase = (clock - (count - 1 - index) * 0.72) * 0.105;
    const output = preview.outputEnabled;
    const voltageV = output ? preview.setpoint.voltageV + Math.sin(phase) * 0.035 : 0;
    const currentA = output ? preview.setpoint.currentLimitA * (0.48 + Math.sin(phase * 1.27) * 0.035) : 0;
    const powerW = voltageV * currentA;
    if (previousAt !== null) {
      const hours = (sampledAt - previousAt) / 3_600_000;
      capacityAh += currentA * hours;
      energyWh += powerW * hours;
    }
    previousAt = sampledAt;
    list.push({
      sequence: index,
      voltageV,
      currentA,
      powerW,
      temperatureC: 28.6 + Math.sin(phase * 0.24) * 0.22,
      sampledAt,
      energyWh,
      capacityAh,
      outputOn: output,
    });
  }
  return list;
}

const MAX_RETAINED_SAMPLES = 36000;

function mergeTelemetryBatch(current: TelemetrySample[], batch: TelemetryBatch, previousEpoch: string | null): { samples: TelemetrySample[]; epoch: string } {
  const lastSequence = current.length ? current[current.length - 1].sequence : null;
  const firstNewSequence = batch.samples.find((sample) => lastSequence === null || sample.sequence > lastSequence)?.sequence ?? null;
  const reset = previousEpoch === null
    || previousEpoch !== batch.epoch
    || batch.lostSamples > 0
    || (lastSequence !== null && firstNewSequence !== null && firstNewSequence > lastSequence + 1);
  if (reset) return { samples: batch.samples.slice(-MAX_RETAINED_SAMPLES), epoch: batch.epoch };
  if (batch.samples.length === 0) return { samples: current, epoch: batch.epoch };
  const appended = batch.samples.filter((sample) => lastSequence === null || sample.sequence > lastSequence);
  if (appended.length === 0) return { samples: current, epoch: batch.epoch };
  const total = current.length + appended.length;
  if (total <= MAX_RETAINED_SAMPLES) return { samples: current.concat(appended), epoch: batch.epoch };
  const keepFromCurrent = Math.max(0, MAX_RETAINED_SAMPLES - appended.length);
  const start = current.length - keepFromCurrent;
  const next = new Array<TelemetrySample>(MAX_RETAINED_SAMPLES);
  for (let index = 0; index < keepFromCurrent; index += 1) next[index] = current[start + index];
  for (let index = 0; index < appended.length; index += 1) next[keepFromCurrent + index] = appended[index];
  return { samples: next, epoch: batch.epoch };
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
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try { return window.localStorage.getItem('pss.sidebar.collapsed') === '1'; } catch { return false; }
  });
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
  const cursorGlowRef = useRef<HTMLDivElement>(null);
  const requestInFlight = useRef<symbol | null>(null);

  // Subtle ambient cursor glow. Direct DOM updates avoid React renders on pointer move.
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (media.matches) return undefined;
    let active = true;
    let frame = 0;
    let pointerX = 0;
    let pointerY = 0;
    const glow = cursorGlowRef.current;
    const onPointerMove = (event: PointerEvent) => {
      pointerX = event.clientX;
      pointerY = event.clientY;
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (!active || !glow) return;
        glow.style.transform = `translate3d(${pointerX}px, ${pointerY}px, 0)`;
        glow.style.opacity = '1';
      });
    };
    const onPointerLeave = () => {
      if (glow) glow.style.opacity = '0';
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('pointerleave', onPointerLeave);
    return () => {
      active = false;
      if (frame !== 0) window.cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerleave', onPointerLeave);
    };
  }, []);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      try { window.localStorage.setItem('pss.sidebar.collapsed', next ? '1' : '0'); } catch { /* storage unavailable */ }
      return next;
    });
  }, []);

  const hostBridge = snapshot.state?.connection.hostBridge;
  const refresh = useCallback(() => {
    setLoading(true);
    if (!isPreview && (hostBridge === 'offline' || hostBridge === 'unavailable')
      && typeof window.pss?.restartHost === 'function') {
      notify('正在重新启动本地宿主…');
      void window.pss.restartHost().then(() => {
        setRefreshKey((value) => value + 1);
      }).catch((restartError: unknown) => {
        setLoading(false);
        const message = errorMessage(restartError);
        setError(message);
        notify(message);
      });
      return;
    }
    setRefreshKey((value) => value + 1);
  }, [hostBridge, isPreview, notify]);

  useEffect(() => {
    let active = true;
    const requestToken = Symbol('host-poll');
    let retryTimer: number | null = null;
    let slowTimer: number | null = null;
    let fastTimer: number | null = null;
    let lastBridge: HostBridgeStatus | null = null;
    let bridgeReady = false;
    let statePollPending = false;

    const applyBridgeState = (state: AppState): boolean => {
      const bridge = state.connection.hostBridge;
      if (bridge !== 'ready') {
        lastBridge = bridge;
        bridgeReady = false;
        setSnapshot({ ...initialSnapshot, state });
        setError(null);
        return false;
      }
      return true;
    };

    const refreshOfflineState = async () => {
      try {
        const state = await window.pss.getState();
        if (active) applyBridgeState(state);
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
        const state = await window.pss.getState();
        if (!active) return;
        lastBridge = state.connection.hostBridge;
        if (!applyBridgeState(state)) return;
        bridgeReady = true;
        const [latest, samples, settings, automation, devices, replayFiles, logs, triggerConfig, triggerStatus, captures] = await Promise.all([
          window.pss.getLatest(),
          readTelemetryHistory(MAX_RETAINED_SAMPLES),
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
        setSnapshot((current) => {
          const merged = mergeTelemetryBatch(current.samples, samples, current.sampleEpoch);
          return { ...current, state, latest, samples: merged.samples, sampleEpoch: merged.epoch, settings, automation, devices, replayFiles, logs, triggerConfig, triggerStatus, captures };
        });
        setError(null);
      } catch (loadError) {
        if (active) {
          setError(errorMessage(loadError));
          await refreshOfflineState();
        }
      } finally {
        if (requestInFlight.current === requestToken) requestInFlight.current = null;
        if (active) setLoading(false);
        if (active && statePollPending) void pollLive();
      }
    };

    // Slow path: keep one pending refresh so sample requests cannot starve state updates.
    const pollLive = async () => {
      if (!active) return;
      statePollPending = true;
      if (requestInFlight.current !== null) return;
      statePollPending = false;
      requestInFlight.current = requestToken;
      try {
        const state = await window.pss.getState();
        if (!active) return;
        const bridge = state.connection.hostBridge;
        if (bridge !== 'ready') {
          applyBridgeState(state);
          return;
        }
        if (lastBridge !== null && lastBridge !== 'ready') {
          // Host restarted or recovered: reload settings, devices, logs and the full sample history.
          bridgeReady = false;
          lastBridge = 'ready';
          setRefreshKey((value) => value + 1);
          return;
        }
        lastBridge = 'ready';
        bridgeReady = true;
        const [latest, triggerStatus, captures] = await Promise.all([
          window.pss.getLatest(),
          window.pss.getTriggerStatus(),
          window.pss.getTriggerCaptures(),
        ]);
        if (!active) return;
        setSnapshot((current) => ({ ...current, state, latest, triggerStatus, captures }));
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

    // Fast path: pull only new telemetry samples (~30 Hz) so gauges and traces stay live.
    const pollSamples = async () => {
      if (!active || requestInFlight.current !== null) return;
      if (statePollPending) {
        void pollLive();
        return;
      }
      if (!bridgeReady) return;
      requestInFlight.current = requestToken;
      try {
        const batch = await window.pss.getSamples({ limit: 2000 });
        if (!active) return;
        setSnapshot((current) => {
          const merged = mergeTelemetryBatch(current.samples, batch, current.sampleEpoch);
          if (merged.samples === current.samples && merged.epoch === current.sampleEpoch) return current;
          return { ...current, samples: merged.samples, sampleEpoch: merged.epoch, latest: merged.samples[merged.samples.length - 1] ?? null };
        });
      } catch {
        // Transient fast-path failure; the slow poll reports connectivity and payload errors.
      } finally {
        if (requestInFlight.current === requestToken) requestInFlight.current = null;
        if (active && statePollPending) void pollLive();
      }
    };

    void loadInitial();
    slowTimer = window.setInterval(() => void pollLive(), 1000);
    fastTimer = window.setInterval(() => void pollSamples(), 33);
    return () => {
      active = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (slowTimer !== null) window.clearInterval(slowTimer);
      if (fastTimer !== null) window.clearInterval(fastTimer);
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
    openPage: setActivePage,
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

  const activeNavIndex = Math.max(0, navigation.findIndex((item) => item.id === activePage));
  const connectionLabel = isPreview ? '仿真' : connected
    ? (snapshot.state?.connection.deviceName ?? '设备已连接')
    : hostAvailable ? '宿主已就绪 · 未连接设备'
      : snapshot.state?.connection.hostBridge === 'bootstrap-requested' ? '宿主启动中' : '宿主离线';

  return (
    <div className={`app-shell ${sidebarCollapsed ? 'sidebar-is-collapsed' : ''}`}>
      <div ref={cursorGlowRef} className="cursor-glow" aria-hidden="true" />
      <aside className={`sidebar glass-rail ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        {sidebarCollapsed ? (
          <div className="sidebar-collapsed-head">
            <button className="sidebar-toggle sidebar-toggle-open" onClick={toggleSidebar} aria-label="展开侧栏" title="展开侧栏">
              <PanelLeftOpen size={17} />
            </button>
          </div>
        ) : (
          <div className="brand-lockup">
            <div className="brand-mark"><Zap size={18} fill="currentColor" strokeWidth={1.4} /></div>
            <div><strong>电源</strong><span>工作室 <i>桌面版</i></span></div>
            <button className="sidebar-toggle" onClick={toggleSidebar} aria-label="收起侧栏" title="收起侧栏">
              <PanelLeftClose size={15} />
            </button>
          </div>
        )}
        <div className="nav-section-label">仪表</div>
        <nav className="primary-nav" aria-label="主导航" style={{ '--nav-index': activeNavIndex } as CSSProperties}>
          <span className="nav-active-pill" aria-hidden="true" />
          {navigation.map(({ id, label, icon: Icon, number }) => (
            <button key={id} title={label} className={`nav-item ${activePage === id ? 'nav-item-active' : ''}`} aria-current={activePage === id ? 'page' : undefined} onClick={() => setActivePage(id)}>
              <span className="nav-item-icon"><Icon size={17} strokeWidth={1.8} /></span><span className="nav-item-label">{label}</span><span className="nav-item-number">{number}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-spacer" />
      </aside>

      <main className="workspace-main">
        <header className="topbar glass-topbar">
          <div className="topbar-actions">
            <div className={`topbar-link-state ${isPreview ? 'topbar-link-preview' : connected ? 'topbar-link-connected' : hostAvailable ? 'topbar-link-ready' : ''}`}><span className="topbar-dot" /><span>{connectionLabel}</span></div>
            <button
              className="icon-button topbar-refresh"
              aria-label={!isPreview && (hostBridge === 'offline' || hostBridge === 'unavailable') ? '重新启动宿主并刷新' : '刷新宿主数据'}
              title={!isPreview && (hostBridge === 'offline' || hostBridge === 'unavailable') ? '重新启动宿主并刷新' : '刷新宿主数据'}
              onClick={refresh}
              disabled={loading}
            ><RefreshCw size={15} /></button>
          </div>
        </header>
        <div className="workspace-scroll" key={activePage}>
          {pageContent()}
        </div>
      </main>

      {toast && <div className="toast-message" role="status" key={toast}><Activity size={14} /><span>{toast}</span><button className="toast-close" aria-label="关闭通知" onClick={() => setToast(null)}>×</button></div>}
    </div>
  );
}
