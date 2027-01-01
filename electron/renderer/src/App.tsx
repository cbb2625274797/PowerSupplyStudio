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

type LiveSnapshot = HostSnapshot & {
  samples: TelemetryHistory;
  readyKey: number;
  // State and waveform travel on different IPC calls. Whichever observes
  // a transition first must wait for its counterpart before showing history.
  waitingFor: 'state' | 'wave' | null;
};

function sameSource(a: AppState | null, b: AppState) {
  return a?.sessionId === b.sessionId && a?.sourceKind === b.sourceKind && a?.connection.mode === b.connection.mode
    && a?.isReplaying === b.isReplaying && a?.replayFileName === b.replayFileName;
}

function observeSource(current: LiveSnapshot, state: AppState): LiveSnapshot {
  if (!current.state || sameSource(current.state, state)) return current;
  // Keep the accepted epoch/cursor pair: both hosts restart at their oldest
  // point on a different epoch. Never show a previous session's points while
  // waiting, including when the new page fails or a refresh replaces the poll.
  const waveFirst = current.waitingFor === 'state';
  const discard = !waveFirst && (state.isReplaying || current.state.isReplaying
    || (state.sourceKind !== 'none' && current.state.sessionId !== state.sessionId));
  return { ...current, state, latest: null, readyKey: -1, waitingFor: waveFirst ? 'state' : 'wave',
    ...(discard && { samples: TelemetryHistory.empty, sampleEpoch: null }) };
}

const initialSnapshot: LiveSnapshot = {
  waitingFor: null,
  readyKey: -1,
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
      // Invalidate ordinary controls before awaiting a second read. A repair
      // can update session identity, but only state + meter can grant access.
      setSnapshot(current => ({ ...current, readyKey: -1 }));
      try {
        const state = await window.pss.getState();
        if (!currentCycle() || !applyBridgeState(state)) return;
        if (!sameSource(lastState, state)) retryWave = true;
        lastState = state;
        setSnapshot(current => ({ ...observeSource(current, state), state, readyKey: -1 }));
      } catch {
        // Retain the previous display and known emergency session, not permission.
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
        setSnapshot(current => observeSource(current, state));
        const [latest, wave] = await pollGroup([
          window.pss.getLatest(),
          readTelemetryHistory(accepted.current, !!state.compactWave, () => currentCycle() && !statePollPending),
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
        setSnapshot(current => ({ ...current, state, latest: epochChanged ? null : latest, ...mergeHistory(current, pages),
          waitingFor: epochChanged ? 'state' : null, readyKey: epochChanged ? -1 : refreshKey }));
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
        // Retire permissions as soon as the state read reports a different
        // source, even if its independent meter read is slow or fails.
        const switched = !sameSource(lastState, state);
        const restricted = lastState && ((lastState.hasTelemetry && !state.hasTelemetry)
          || (lastState.canControl && !state.canControl)
          || (!lastState.writeUnconfirmed && state.writeUnconfirmed)
          || (!lastState.writeVerificationPending && state.writeVerificationPending)
          || (lastState.controlSurface === 'dp200-dedicated-edit' && lastState.controlSurface !== state.controlSurface)
          || (!lastState.fault?.active && state.fault?.active) || (!lastState.isBusy && state.isBusy)
          || (!lastState.isAutomationRunning && state.isAutomationRunning));
        if (switched || restricted) setSnapshot(current => ({ ...observeSource(current, state), state,
          readyKey: -1, latest: switched || !state.hasTelemetry ? null : current.latest }));
        const latest = await window.pss.getLatest();
        if (!currentCycle()) return;
        // Keep the cursor warm at the state cadence off-screen, including one
        // final read on disconnect. A session change always warrants a read.
        const sourceChanged = switched || state.hasTelemetry !== lastState?.hasTelemetry;
        if (!justReadSamples && (sourceChanged || retryWave || (!fastActive.current && (state.hasTelemetry || state.isReplaying)))) {
          samplePollPending = true;
        }
        lastState = state;
        setSnapshot(current => ({ ...current, state, latest, readyKey: refreshKey,
          waitingFor: current.waitingFor === 'state' ? null : current.waitingFor }));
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
          const unchanged = merged.samples === current.samples && merged.sampleEpoch === current.sampleEpoch;
          if (unchanged && current.waitingFor !== 'wave') return current;
          if (current.waitingFor === 'state' || (epochChanged && current.waitingFor !== 'wave')) {
            return { ...current, ...merged, waitingFor: 'state', latest: null, readyKey: -1 };
          }
          const latest = unchanged ? current.latest : latestFromWave(current, merged.samples.at(-1), last.epoch);
          return { ...current, ...merged, waitingFor: null, latest };
        });
      } catch {
        retryWave = true;
      } finally {
        releaseRequest(epochChanged);
      }
    };

    requestSamples.current = pollSamples;
    // Let StrictMode discard its first setup before dispatching IPC.
    void Promise.resolve().then(loadInitial);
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
  const samples = isPreview ? simulatedSamples : snapshot.waitingFor ? TelemetryHistory.empty : snapshot.samples;
  const connected = snapshot.state?.connection.mode === 'connected';
  const hostAvailable = snapshot.state?.connection.hostBridge === 'ready';
  const stateReady = hostAvailable && snapshot.readyKey === refreshKey;
  const writeNotice = snapshot.state?.writeUnconfirmed ? '设备写入未确认，普通控制已锁定。请核对设备面板和输出状态。'
    : snapshot.state?.writeVerificationPending ? '正在只读复核设备写入，普通控制暂时锁定。' : null;
  const protectionNotice = snapshot.state?.fault?.active ? snapshot.state.fault.message || '设备保护已触发' : null;
  const warnings = [shutdownWarning, protectionNotice, writeNotice].filter(Boolean).join(' · ');
  const verifyingOnly = !shutdownWarning && !protectionNotice && !snapshot.state?.writeUnconfirmed;
  const canControl = isPreview || (stateReady && !writeNotice && (snapshot.state?.canControl === true
    || snapshot.state?.controlSurface === 'dp200-dedicated-edit'));
  const canManualControl = isPreview || (canControl && !snapshot.state?.isAutomationRunning && !snapshot.state?.isReplaying
    && !snapshot.state?.fault?.active && !snapshot.state?.isBusy && snapshot.state?.hasTelemetry === true);

  // A visit is an identity, not just a page name: A -> B -> A and reconnects
  // must not render the previous visit's controls even before effect cleanup.
  const visitKey = JSON.stringify([activePage, hostAvailable, isPreview, snapshot.state?.sessionId,
    snapshot.state?.sourceKind, snapshot.state?.connection.mode, snapshot.state?.isReplaying, snapshot.state?.replayFileName]);
  const visit = useMemo(() => ({ page: activePage }), [activePage, visitKey]);
  const subscribed = stateReady && !isPreview && !loading && busyAction === null && !emergencyPending;
  const subscription = useMemo(() => ({ visit, subscribed, refreshKey }), [visit, subscribed, refreshKey]);
  type PageFields = Pick<HostSnapshot, 'settings' | 'automation' | 'devices' | 'replayFiles'
    | 'triggerConfig' | 'triggerStatus' | 'captures'>;
  type PageReads = {
    subscription: typeof subscription;
    fields: Partial<PageFields>;
    fresh: Partial<Record<keyof PageFields, boolean>>;
    errors: Partial<Record<keyof PageFields, string>>;
  };
  const [reads, setReads] = useState<PageReads | null>(null);
  useEffect(() => {
    if (!subscription.subscribed) return;
    let active = true;
    const timers = new Set<number>();
    const valid = () => active && revision.current === subscription.refreshKey;
    // One in-flight request per stream. Slow archives must not delay status,
    // discovery, the state heartbeat, or acquisition. Retry failed static reads.
    function subscribe<K extends keyof PageFields>(key: K, read: () => Promise<PageFields[K]>, repeat = false) {
      const poll = async () => {
        if (!valid()) return;
        let value: PageFields[K] = initialSnapshot[key];
        let failure: string | undefined;
        try {
          value = await read();
        } catch (reason) {
          failure = errorMessage(reason);
        }
        if (!valid()) return;
        setReads(previous => {
          const current = previous?.subscription === subscription ? previous : null;
          const retained = previous?.subscription.visit === subscription.visit ? previous.fields : null;
          // Keep the last good display values, but never inherit readiness.
          const fields = { ...retained };
          if (!failure) fields[key] = value;
          return {
            subscription,
            fields,
            fresh: { ...current?.fresh, [key]: !failure },
            errors: { ...current?.errors, [key]: failure },
          };
        });
        if (repeat || failure) {
          const timer = window.setTimeout(() => { timers.delete(timer); void poll(); }, 1000);
          timers.add(timer);
        }
      };
      void poll();
    }
    switch (subscription.visit.page) {
      case 'dashboard':
        subscribe('settings', async () => {
          const settings = await window.pss.getSettings();
          if (!settings || !Array.isArray(settings.presets)) throw new Error('尚未读取本地预设。');
          return settings;
        });
        break;
      case 'system':
        subscribe('settings', async () => {
          const settings = await window.pss.getSettings();
          if (!settings || ![settings.meterIndex, settings.waveIndex].every(index => [0, 1, 2].includes(index))) {
            throw new Error('尚未读取有效采集档位。');
          }
          return settings;
        });
        break;
      case 'device':
        subscribe('devices', () => window.pss.getDevices(), true);
        subscribe('replayFiles', () => window.pss.getReplayFiles());
        break;
      case 'scope':
        subscribe('replayFiles', () => window.pss.getReplayFiles());
        break;
      case 'trigger':
        subscribe('triggerConfig', () => window.pss.getTriggerConfig());
        subscribe('triggerStatus', () => window.pss.getTriggerStatus(), true);
        subscribe('captures', () => window.pss.getTriggerCaptures(), true);
        break;
      case 'automation': {
        let programs: NonNullable<HostSnapshot['automation']>['programs'] = null;
        subscribe('automation', async () => {
          const automation = await window.pss.getAutomation(!!programs);
          programs ??= automation.programs;
          if (!programs) throw new Error('尚未读取自动化程序。');
          return { ...automation, programs };
        }, true);
        break;
      }
    }
    return () => {
      active = false;
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [subscription]);

  const currentReads = reads?.subscription === subscription ? reads : null;
  const retained = reads?.subscription.visit === visit ? reads.fields : null;
  const fresh = currentReads?.fresh;
  const pageSnapshot = useMemo(() => ({ ...snapshot, ...retained,
    automation: fresh?.automation ? retained?.automation ?? null : null,
    triggerConfig: fresh?.triggerConfig ? retained?.triggerConfig ?? null : null,
    triggerStatus: fresh?.triggerStatus ? retained?.triggerStatus ?? null : null,
    latest: telemetry, samples, sampleEpoch: snapshot.waitingFor ? null : snapshot.sampleEpoch }),
    [snapshot, fresh, retained, telemetry, samples]);
  const pageError = currentReads && Object.values(currentReads.errors).find(Boolean);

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
    if (stopping.current || !stateReady || revision.current !== refreshKey) return;
    setBusyAction(label);
    void action().then((result) => {
      setBusyAction(null);
      const preset = result.confirmedPreset;
      if (result.ok && preset) {
        setReads(current => {
          if (current?.subscription.visit !== visit || !current.fields.settings) return current;
          const settings = current.fields.settings;
          return { ...current, fields: { ...current.fields, settings: {
            ...settings, presets: settings.presets.map(row => row.index === preset.index ? preset : row),
          } } };
        });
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
  }, [isPreview, notify, reload, visit, stateReady, refreshKey]);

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
  const waitingForState = !isPreview && hostAvailable && !stateReady;
  const dp200 = useDp200Config(snapshot.state, isPreview, busyAction !== null || emergencyPending || waitingForState);
  const context: PageContext = {
    dp200,
    snapshot: pageSnapshot,
    visit,
    pageReady: { settings: !!fresh?.settings, devices: !!fresh?.devices,
      replayFiles: !!fresh?.replayFiles, captures: !!fresh?.captures },
    cachedPrograms: retained?.automation?.programs ?? null,
    loading: loading || (activePage === 'trigger' && hostAvailable && !isPreview && !pageSnapshot.triggerStatus),
    error: error ?? pageError ?? null,
    isPreview,
    previewState,
    canControl,
    canManualControl,
    hostAvailable,
    busyAction: emergencyPending ? '紧急关断' : busyAction ?? (waitingForState ? '等待宿主状态' : null),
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
            <div><strong>伏序</strong><span>VoltHelm <i>DP200</i></span></div>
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
        {warnings && <div role={verifyingOnly ? 'status' : 'alert'} className={verifyingOnly ? 'status-chip chip-amber' : 'shutdown-warning'}>
          <ShieldAlert size={16} />{warnings}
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
