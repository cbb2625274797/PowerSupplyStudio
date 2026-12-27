import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { flushSync } from 'react-dom';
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
import { DevicePage, ScopePage, SystemPage } from './pages/InstrumentPages';
import { AutomationPage } from './pages/AutomationPage';
import { TriggerPage } from './pages/TriggerPage';
import { Dashboard } from './pages/Dashboard';
import { readWavePage } from './wavePage';
import { latestFromWave } from './latestFromWave';
import { MAX_RETAINED_SAMPLES, TelemetryHistory } from './telemetryHistory';
import { useDp200Config } from './useDp200Config';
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

type LiveSnapshot = HostSnapshot & { samples: TelemetryHistory };

const initialSnapshot: LiveSnapshot = {
  state: null,
  latest: null,
  samples: TelemetryHistory.empty,
  sampleEpoch: null,
  settings: null,
  automation: null,
  devices: [],
  replayFiles: [],
  triggerConfig: null,
  triggerStatus: null,
  captures: [],
};

const defaultPreviewSetpoint: OutputSetpoint = { voltageV: 12, currentLimitA: 1.5 };

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return '无法读取本地宿主桥接。';
  const message = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '').trim();
  return message || '操作未完成，请稍候重试。';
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

type WavePosition = { epoch: string | null; cursor: number };
const startPosition: WavePosition = { epoch: null, cursor: 0 };

// Stage the continuation locally. Only the effect that publishes these pages can
// acknowledge it; a superseded read will be replayed from the last accepted pair.
async function readTelemetryHistory(position: WavePosition, compact: boolean, keepReading: () => boolean) {
  const limit = compact ? 8192 : 2000;
  const pages: TelemetryBatch[] = [];
  let more = false;
  do {
    const query = { ...position, limit };
    try {
      const page = await (compact ? readWavePage(query) : window.pss.getSamples(query));
      const tail = page.samples.at(-1);
      const cursor = page.nextCursor ?? (tail ? tail.sequence + 1 : page.epoch === position.epoch ? position.cursor : 0);
      more = page.samples.length === limit && (page.epoch !== position.epoch || cursor > position.cursor);
      position = { epoch: page.epoch, cursor };
      pages.push(page);
    } catch (error) {
      if (!pages.length) throw error;
      // Publish the successful prefix; retry the failed page on a later tick.
      return { pages, position, more: false, failed: true };
    }
  } while (more && pages.length * limit < MAX_RETAINED_SAMPLES && keepReading());
  return { pages, position, more, failed: false };
}

// Promise.all alone releases the poll lock on the first rejection, even if a
// sibling is still fetching history. Drain the group before yielding the lane.
async function pollGroup<T extends unknown[]>(requests: [...T]) {
  try {
    return await Promise.all(requests);
  } catch (error) {
    await Promise.allSettled(requests);
    throw error;
  }
}

function mergeHistory({ samples, sampleEpoch }: LiveSnapshot, pages: TelemetryBatch[]) {
  for (const page of pages) {
    samples = samples.merge(page, sampleEpoch);
    sampleEpoch = page.epoch;
  }
  return { samples, sampleEpoch };
}

export function App() {
  const [activePage, setActivePage] = useState<PageId>('dashboard');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try { return window.localStorage.getItem('pss.sidebar.collapsed') === '1'; } catch { return false; }
  });
  const shellRef = useRef<HTMLDivElement>(null);
  const sidebarMotionTimer = useRef<number | null>(null);
  const sidebarTransition = useRef<ViewTransition | null>(null);
  const [snapshot, setSnapshot] = useState<LiveSnapshot>(initialSnapshot);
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
  const stopping = useRef(false);
  const [emergencyPending, setEmergencyPending] = useState(false);
  const [shutdownWarning, setShutdownWarning] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const cursorGlowRef = useRef<HTMLDivElement>(null);
  const requestInFlight = useRef<symbol | null>(null);
  const fastActive = useRef(false);
  const requestSamples = useRef<((resume: boolean) => void) | null>(null);
  const accepted = useRef(startPosition);
  const pendingLoad = useRef<(() => void) | null>(null);
  const revision = useRef(0);
  const reload = useCallback(() => {
    // Invalidate immediately, even before React runs the old effect cleanup.
    setRefreshKey(++revision.current);
  }, []);

  // Keep the moving backdrop out of the live scope's composition path.
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (media.matches || activePage === 'scope') return undefined;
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
      if (glow) glow.style.opacity = '0';
    };
  }, [activePage]);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const endSidebarMotion = useCallback(() => {
    if (sidebarMotionTimer.current !== null) {
      window.clearTimeout(sidebarMotionTimer.current);
      sidebarMotionTimer.current = null;
    }
    shellRef.current?.classList.remove('sidebar-animating');
  }, []);

  const beginSidebarMotion = useCallback((fallbackMs: number) => {
    shellRef.current?.classList.add('sidebar-animating');
    if (sidebarMotionTimer.current !== null) window.clearTimeout(sidebarMotionTimer.current);
    sidebarMotionTimer.current = window.setTimeout(() => {
      sidebarMotionTimer.current = null;
      if (!sidebarTransition.current) shellRef.current?.classList.remove('sidebar-animating');
    }, fallbackMs);
  }, []);

  const toggleSidebar = useCallback(() => {
    const update = () => setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      try { window.localStorage.setItem('pss.sidebar.collapsed', next ? '1' : '0'); } catch { /* storage unavailable */ }
      return next;
    });
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      || window.matchMedia?.('(max-width: 930px)').matches) {
      update();
      return;
    }
    if (typeof document.startViewTransition !== 'function') {
      // Keep the CSS width fallback for older engines.
      flushSync(update);
      beginSidebarMotion(310);
      return;
    }
    sidebarTransition.current?.skipTransition?.();
    let transition: ViewTransition;
    try {
      transition = document.startViewTransition(() => {
        flushSync(update);
        beginSidebarMotion(700);
      });
    } catch {
      flushSync(update);
      beginSidebarMotion(310);
      return;
    }
    sidebarTransition.current = transition;
    const finish = () => {
      if (sidebarTransition.current !== transition) return;
      sidebarTransition.current = null;
      endSidebarMotion();
    };
    transition.finished.then(finish, finish);
  }, [beginSidebarMotion, endSidebarMotion]);

  useEffect(() => {
    if (typeof document.startViewTransition !== 'function') return undefined;
    document.documentElement.classList.add('view-transition-ready');
    return () => document.documentElement.classList.remove('view-transition-ready');
  }, []);

  useEffect(() => () => {
    sidebarTransition.current?.skipTransition?.();
    sidebarTransition.current = null;
    if (sidebarMotionTimer.current !== null) window.clearTimeout(sidebarMotionTimer.current);
  }, []);

  const hostBridge = snapshot.state?.connection.hostBridge;
  const refresh = useCallback(() => {
    setLoading(true);
    if (!isPreview && (hostBridge === 'offline' || hostBridge === 'unavailable')
      && typeof window.pss?.restartHost === 'function') {
      notify('正在重新启动本地宿主…');
      void window.pss.restartHost().then(() => {
        reload();
      }).catch((restartError: unknown) => {
        setLoading(false);
        const message = errorMessage(restartError);
        setError(message);
        notify(message);
      });
      return;
    }
    reload();
  }, [hostBridge, isPreview, notify, reload]);

  useEffect(() => {
    let active = true;
    const requestToken = Symbol('host-poll');
    const currentCycle = () => active && revision.current === refreshKey;
    let slowTimer: number | null = null;
    let lastBridge: HostBridgeStatus | null = null;
    let bridgeReady = false;
    let statePollPending = false;
    let samplePollPending = false;
    // A disconnected source has no regular offscreen reads. Retry a failed
    // final page on the slow cadence, never in a tight releaseRequest loop.
    let retryWave = false;
    let lastState: AppState | null = null;

    const releaseRequest = (justReadSamples = false) => {
      if (requestInFlight.current !== requestToken) return;
      requestInFlight.current = null;
      const nextLoad = pendingLoad.current;
      pendingLoad.current = null;
      if (nextLoad) return nextLoad();
      if (!currentCycle()) return;
      if (statePollPending) void pollLive(justReadSamples);
      else if (bridgeReady && samplePollPending) void pollSamples();
    };

    const applyBridgeState = (state: AppState): boolean => {
      const bridge = state.connection.hostBridge;
      if (bridge !== 'ready') {
        lastBridge = bridge;
        bridgeReady = false;
        lastState = null;
        retryWave = false;
        samplePollPending = false;
        accepted.current = startPosition;
        setSnapshot({ ...initialSnapshot, state });
        setError(null);
        return false;
      }
      return true;
    };

    const refreshOfflineState = async () => {
      try {
        const state = await window.pss.getState();
        if (currentCycle()) applyBridgeState(state);
      } catch {
        // Keep the current snapshot when the host is still starting or unavailable.
      }
    };

    const loadInitial = async () => {
      if (!currentCycle()) return;
      if (requestInFlight.current !== null) {
        pendingLoad.current = loadInitial;
        return;
      }
      requestInFlight.current = requestToken;
      let epochChanged = false;
      try {
        const state = await window.pss.getState();
        if (!currentCycle()) return;
        lastBridge = state.connection.hostBridge;
        if (!applyBridgeState(state)) return;
        bridgeReady = true;
        lastState = state;
        const [latest, wave, settings, automation, devices, replayFiles, triggerConfig, triggerStatus, captures] = await pollGroup([
          window.pss.getLatest(),
          readTelemetryHistory(accepted.current, !!state.compactWave, () => currentCycle() && !statePollPending),
          window.pss.getSettings(),
          window.pss.getAutomation(),
          window.pss.getDevices(),
          window.pss.getReplayFiles(),
          window.pss.getTriggerConfig(),
          window.pss.getTriggerStatus(),
          window.pss.getTriggerCaptures(),
        ]);
        if (!currentCycle()) return;
        const { pages, position, more } = wave;
        // The acquisition can change while the initial meter and pages are
        // loading in parallel. Reconcile the meter just as on the fast path.
        epochChanged = position.epoch !== (accepted.current.epoch ?? pages[0].epoch);
        if (epochChanged) statePollPending = true;
        retryWave = wave.failed;
        accepted.current = position;
        if (statePollPending && more) samplePollPending = true;
        setSnapshot(current => ({ ...current, state, latest, ...mergeHistory(current, pages),
          settings, automation, devices, replayFiles, triggerConfig, triggerStatus, captures }));
        setError(null);
      } catch (loadError) {
        if (currentCycle()) {
          retryWave = true;
          setError(errorMessage(loadError));
          await refreshOfflineState();
        }
      } finally {
        if (currentCycle()) setLoading(false);
        releaseRequest(epochChanged);
      }
    };

    // Slow path: keep one pending refresh so sample requests cannot starve state updates.
    const pollLive = async (justReadSamples = false) => {
      if (!currentCycle()) return;
      statePollPending = true;
      if (requestInFlight.current !== null) return;
      statePollPending = false;
      requestInFlight.current = requestToken;
      try {
        const state = await window.pss.getState();
        if (!currentCycle()) return;
        const bridge = state.connection.hostBridge;
        if (bridge !== 'ready') {
          applyBridgeState(state);
          return;
        }
        if (lastBridge !== null && lastBridge !== 'ready') {
          // Host restarted or recovered: reload settings, devices and the full sample history.
          bridgeReady = false;
          lastBridge = 'ready';
          reload();
          return;
        }
        lastBridge = 'ready';
        bridgeReady = true;
        const [latest, triggerStatus, captures] = await pollGroup([
          window.pss.getLatest(),
          window.pss.getTriggerStatus(),
          window.pss.getTriggerCaptures(),
        ]);
        if (!currentCycle()) return;
        // Keep the cursor warm at the state cadence off-screen, including one
        // final read on disconnect. A session change always warrants a read.
        const sourceChanged = state.sessionId !== lastState?.sessionId || state.sourceKind !== lastState?.sourceKind
          || state.hasTelemetry !== lastState?.hasTelemetry || state.isReplaying !== lastState?.isReplaying;
        if (!justReadSamples && (sourceChanged || retryWave || (!fastActive.current && (state.hasTelemetry || state.isReplaying)))) {
          samplePollPending = true;
        }
        lastState = state;
        setSnapshot((current) => ({ ...current, state, latest, triggerStatus, captures }));
        setError(null);
      } catch (pollError) {
        if (currentCycle()) {
          setError(errorMessage(pollError));
          await refreshOfflineState();
        }
      } finally {
        releaseRequest();
      }
    };

    const pollSamples = async (resume = false) => {
      if (!currentCycle() || !bridgeReady) return;
      if (resume) samplePollPending = true;
      if (requestInFlight.current !== null) return;
      samplePollPending = false;
      requestInFlight.current = requestToken;
      let epochChanged = false;
      try {
        const { pages, position, more, failed } = await readTelemetryHistory(accepted.current, !!lastState?.compactWave,
          () => currentCycle() && !statePollPending);
        if (!currentCycle()) return;
        retryWave = failed;
        const last = pages.at(-1)!;
        const previous = accepted.current;
        accepted.current = position;
        if (pages.length === 1 && !last.samples.length && !last.lostSamples && last.epoch === previous.epoch) return;
        // An epoch change may precede the next state tick, and DP200 may
        // already have a meter reading but no waveform. Reconcile both now.
        epochChanged = previous.epoch !== null && last.epoch !== previous.epoch;
        if (epochChanged) statePollPending = true;
        if (statePollPending && more) samplePollPending = true;
        setSnapshot(current => {
          const merged = mergeHistory(current, pages);
          if (merged.samples === current.samples && merged.sampleEpoch === current.sampleEpoch) return current;
          const latest = latestFromWave(current, merged.samples.at(-1), last.epoch);
          return { ...current, ...merged, latest };
        });
      } catch {
        retryWave = true;
      } finally {
        releaseRequest(epochChanged);
      }
    };

    requestSamples.current = pollSamples;
    void loadInitial();
    slowTimer = window.setInterval(() => void pollLive(), 1000);
    return () => {
      active = false;
      requestSamples.current = null;
      if (pendingLoad.current === loadInitial) pendingLoad.current = null;
      if (slowTimer !== null) window.clearInterval(slowTimer);
    };
  }, [refreshKey, reload]);

  // Automation reads live V/I/mode and Device reads the meter. Do not infer
  // the next sample time from a measured rate or from an empty response.
  const needsLive = !isPreview && activePage !== 'trigger' && activePage !== 'system';
  useEffect(() => {
    if (!needsLive) return;
    let timer: number | undefined;
    const stop = () => {
      window.clearInterval(timer);
      timer = undefined;
      fastActive.current = false;
    };
    const update = () => {
      if (document.hidden) return stop();
      if (timer !== undefined) return;
      fastActive.current = true;
      requestSamples.current?.(true);
      timer = window.setInterval(() => requestSamples.current?.(false), 33);
    };
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      document.removeEventListener('visibilitychange', update);
      stop();
    };
  }, [needsLive]);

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

  // Keep slow page updates independent of the live waveform's request queue.
  const programsLoaded = !!snapshot.automation?.programs;
  useEffect(() => {
    if (!hostAvailable || isPreview || loading || busyAction !== null
      || !['automation', 'device'].includes(activePage)) return;
    let active = true;
    let timer: number | undefined;
    const pollPage = async () => {
      try {
        if (activePage === 'automation') {
          // Don't clone and transfer the complete sequence on every countdown tick.
          const automation = await window.pss.getAutomation(programsLoaded);
          if (active) setSnapshot(current => ({ ...current, automation: {
            ...automation, programs: current.automation?.programs ?? automation.programs,
          } })); // Status polling must not replace the editor's draft.
        } else if (activePage === 'device') {
          const devices = await window.pss.getDevices();
          if (active) setSnapshot(current => ({ ...current, devices }));
        }
      } catch {
        // Keep the last snapshot. The session poll reports host outages.
      } finally {
        if (active) timer = window.setTimeout(pollPage, 1000);
      }
    };
    void pollPage();
    return () => { active = false; window.clearTimeout(timer); };
  }, [activePage, hostAvailable, isPreview, loading, busyAction, refreshKey, snapshot.state?.sessionId, programsLoaded]);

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
    if (stopping.current) return;
    setBusyAction(label);
    void action().then((result) => {
      setBusyAction(null);
      const preset = result.confirmedPreset;
      if (result.ok && preset) {
        setSnapshot(current => !current.settings ? current : { ...current, settings: {
          ...current.settings, presets: current.settings.presets.map(row => row.index === preset.index ? preset : row),
        } });
      }
      const readback = result.confirmedSetpoint;
      if (result.ok && readback) {
        setSnapshot((current) => current.state?.sessionId === readback.sessionId
          ? { ...current, state: { ...current.state, setpoint: readback.setpoint } }
          : current);
      }
      notify(result.ok ? `${label}已完成。` : result.message);
      if (result.ok) reload();
    }).catch((actionError: unknown) => {
      setBusyAction(null);
      const message = errorMessage(actionError);
      setError(message);
      notify(message);
      reload();
    });
  }, [isPreview, notify, reload]);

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

  // Emergency shutdown has its own dispatch lane; an ordinary request must never hide it.
  const sessionId = snapshot.state?.sessionId;
  const canEmergencyStop = !isPreview && !!sessionId && connected && hostAvailable && !emergencyPending;
  const emergencyStop = async () => {
    if (!sessionId || !canEmergencyStop || stopping.current) return;
    stopping.current = true;
    setEmergencyPending(true);
    try {
      const result = await window.pss.emergencyStop(sessionId);
      if (!result.ok) throw new Error();
      setShutdownWarning('');
      notify(result.message);
    } catch {
      setShutdownWarning('紧急关断未确认，请立即核对设备面板。未自动重试。');
    } finally {
      stopping.current = false;
      setEmergencyPending(false);
      reload();
    }
  };
  const dp200 = useDp200Config(snapshot.state, isPreview, busyAction !== null || emergencyPending);
  const context: PageContext = {
    dp200,
    snapshot: pageSnapshot,
    loading,
    error,
    isPreview,
    previewState,
    canControl,
    canManualControl,
    hostAvailable,
    busyAction: emergencyPending ? '紧急关断' : busyAction,
    canEmergencyStop,
    emergencyStop,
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
  const meterHint = snapshot.state?.rustTools && snapshot.state.sourceKind === 'hardware' && !snapshot.state.hasTelemetry
    ? (snapshot.state.monitorPaused ? ' · 采集暂停' : ' · 等待数据') : '';
  const connectionLabel = isPreview ? '仿真' : connected
    ? (snapshot.state?.connection.deviceName ?? '设备已连接') + meterHint
    : hostAvailable ? '宿主已就绪 · 未连接设备'
      : snapshot.state?.connection.hostBridge === 'bootstrap-requested' ? '宿主启动中' : '宿主离线';

  return (
    <div ref={shellRef} className={`app-shell ${sidebarCollapsed ? 'sidebar-is-collapsed' : ''} ${activePage === 'scope' ? 'scope-page-active' : ''}`}>
      <div ref={cursorGlowRef} className="cursor-glow" aria-hidden="true" />
      <aside className={`sidebar glass-rail ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
        <span className="sidebar-surface" aria-hidden="true" />
        <div className="sidebar-head">
          <div className="brand-lockup" aria-hidden={sidebarCollapsed}>
            <div className="brand-mark"><Zap size={18} fill="currentColor" strokeWidth={1.4} /></div>
            <div><strong>电源</strong><span>工作室 <i>桌面版</i></span></div>
          </div>
          <div className="sidebar-toggle-slot">
            <button className="sidebar-toggle" onClick={toggleSidebar} aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}>
              <PanelLeftClose className="sidebar-toggle-close" size={15} />
              <PanelLeftOpen className="sidebar-toggle-open" size={17} />
            </button>
          </div>
        </div>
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
        <header className={`topbar glass-topbar ${activePage === 'scope' ? 'topbar-scope' : ''}`}>
          {activePage === 'scope' && <h1 className="topbar-title" id="scope-page-title">波形</h1>}
          <div className="topbar-actions">
            {snapshot.state?.recording && <span className="live-capture" title={snapshot.state.recordingFileName ?? '应用录制目录'}>● 录制中 {snapshot.state.recordingFileName}</span>}
            {snapshot.state?.isReplaying && <span className="live-capture replay" title={snapshot.state.replayFileName ?? '只读回放'}>回放中 {snapshot.state.replayFileName}</span>}
            {connected && !isPreview && activePage !== 'automation' && <button className="shutdown-action" disabled={!canEmergencyStop}
              title="紧急关断当前连接设备的输出" onClick={emergencyStop}><ShieldAlert size={14} />{emergencyPending ? '关断中' : '紧急关断'}</button>}
            <button type="button" className={`topbar-link-state topbar-link-button ${isPreview ? 'topbar-link-preview' : connected ? 'topbar-link-connected' : hostAvailable ? 'topbar-link-ready' : ''}`} aria-label="打开设备页面" title="打开设备页面以选择或连接设备" onClick={() => setActivePage('device')}><span className="topbar-dot" /><span>{connectionLabel}</span></button>
            <button
              className="icon-button topbar-refresh"
              aria-label={!isPreview && (hostBridge === 'offline' || hostBridge === 'unavailable') ? '重新启动宿主并刷新' : '刷新宿主数据'}
              title={!isPreview && (hostBridge === 'offline' || hostBridge === 'unavailable') ? '重新启动宿主并刷新' : '刷新宿主数据'}
              onClick={refresh}
              disabled={loading}
            ><RefreshCw size={15} /></button>
          </div>
        </header>
        {(shutdownWarning || snapshot.state?.fault?.active) && <div role="alert" className="shutdown-warning">
          <ShieldAlert size={16} />{shutdownWarning || snapshot.state?.fault?.message || '设备保护已触发'}
          {shutdownWarning && <button className="button button-quiet" onClick={() => setShutdownWarning('')}>关闭提示</button>}
        </div>}
        <div className="workspace-scroll" key={activePage}>
          {pageContent()}
        </div>
      </main>

      {toast && <div className="toast-message" role="status" key={toast}><Activity size={14} /><span>{toast}</span><button className="toast-close" aria-label="关闭通知" onClick={() => setToast(null)}>×</button></div>}
    </div>
  );
}
