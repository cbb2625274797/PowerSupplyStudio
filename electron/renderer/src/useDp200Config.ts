import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppState, Dp200Group, Dp200PresetsSnapshot, Dp200Settings, Dp200SettingsSnapshot } from '@shared/pss';

type GroupPatch = Partial<Omit<Dp200Group, 'index'>>;
interface Snapshot {
  session: string | null;
  system: Dp200SettingsSnapshot | null;
  presets: Dp200PresetsSnapshot | null;
  reading: boolean;
  saving: boolean;
  message: string;
  failed: boolean;
  readAt: string;
}
const empty: Snapshot = { session: null, system: null, presets: null, reading: false, saving: false, message: '', failed: false, readAt: '' };
const clock = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

// Keep one pair of versioned snapshots for the session, not one per page or telemetry tick.
export function useDp200Config(state: AppState | null, preview: boolean, busy: boolean) {
  // Losing Rust meter access must not reset revisions or the automatic read attempt.
  const dedicated = state?.controlSurface === 'dp200-dedicated-edit';
  const writeLocked = state?.writeUnconfirmed || state?.writeVerificationPending;
  const waiting = state?.rustTools === true && state.controlSurface === 'none' && state.hasTelemetry === false;
  const session = !preview && state?.connection.hostBridge === 'ready' && state.connection.mode === 'connected'
    && state.sourceKind === 'hardware' && (dedicated || waiting || writeLocked) && !state.isReplaying
    && state.sessionId && state.sessionId !== 'none' ? state.sessionId : null;
  const [snapshot, setSnapshot] = useState(empty);
  const data = snapshot.session === session ? snapshot : empty;
  const operation = useRef<symbol | null>(null);
  const attempted = useRef(false);
  const ready = !!session && dedicated && !writeLocked && state?.hasTelemetry === true && !state.isBusy && !busy;
  const readableSession = useRef<string | null>(null);
  useLayoutEffect(() => {
    readableSession.current = ready ? session : null;
    return () => { readableSession.current = null; };
  }, [session, ready]);
  const canRead = ready && !data.reading && !data.saving;
  const canSave = canRead && !state?.fault?.active && state?.outputEnabled != null;
  const canSaveOffline = canSave && state?.outputEnabled === false;

  useLayoutEffect(() => {
    attempted.current = false;
    setSnapshot({ ...empty, session });
    return () => { operation.current = null; };
  }, [session]);

  const read = async () => {
    if (!session || !canRead || readableSession.current !== session || operation.current) return;
    attempted.current = true;
    const ticket = operation.current = Symbol();
    setSnapshot({ ...empty, session, reading: true });
    let system = null, presets = null;
    const errors: string[] = [];
    // The two resources share the same exclusive device transaction channel.
    try { system = await window.pss.readDp200Settings(session); }
    catch { errors.push('系统设置'); }
    if (operation.current !== ticket) return;
    if (readableSession.current === session) {
      try { presets = await window.pss.readDp200Presets(session); }
      catch { errors.push('预设组'); }
    } else errors.push('预设组');
    if (operation.current !== ticket) return;
    operation.current = null;
    setSnapshot({ ...empty, session, system, presets, readAt: system || presets ? clock() : '',
      failed: !!errors.length, message: errors.length ? `${errors.join('、')}读取失败，请检查连接或稍后重新读取。` : '' });
  };

  useEffect(() => {
    if (!canRead || attempted.current) return;
    // Defer past StrictMode's probe mount. A failed read requires an explicit refresh.
    const timer = window.setTimeout(() => void read(), 0);
    return () => window.clearTimeout(timer);
  }, [session, canRead]);

  const save = async (change: { settings: Partial<Dp200Settings> } | { index: number; group: GroupPatch }) => {
    if (!session || !canSave || readableSession.current !== session || operation.current) return false;
    const system = 'settings' in change;
    const baseline = system ? data.system : data.presets;
    if (!baseline || baseline.sessionId !== session) return false;
    if (!canSaveOffline && (!system || Object.keys(change.settings).some(key => !['backlightLevel', 'screenOffLevel', 'volumeLevel'].includes(key)))) return false;
    const ticket = operation.current = Symbol();
    setSnapshot({ ...data, saving: true, message: '', failed: false });
    try {
      const confirmed = system
        ? { system: await window.pss.saveDp200Settings(session, baseline.revision, change.settings) }
        : { presets: await window.pss.saveDp200Preset(session, baseline.revision, change.index, change.group) };
      if (operation.current !== ticket) return false;
      setSnapshot({ ...data, ...confirmed, failed: false, message: `${system ? '设备设置' : `M${change.index}`}已回读确认。` });
      return true;
    } catch {
      if (operation.current === ticket) {
        // A write attempt consumes the revision even if its reply is lost.
        setSnapshot({ ...data, [system ? 'system' : 'presets']: null, failed: true,
          message: '保存未确认，未重试。请核对设备面板并重新读取。' });
      }
      return false;
    } finally {
      if (operation.current === ticket) operation.current = null;
    }
  };
  const selectPreset = async (index: number) => {
    if (!session || !canSaveOffline || readableSession.current !== session || operation.current) return false;
    const baseline = data.presets;
    if (!baseline || baseline.sessionId !== session || baseline.activeIndex === index) return false;
    const ticket = operation.current = Symbol();
    setSnapshot({ ...data, saving: true, message: '', failed: false });
    try {
      const confirmed = await window.pss.selectDp200Preset(session, baseline.revision, index);
      if (operation.current !== ticket) return false;
      setSnapshot({ ...data, presets: confirmed, failed: false, message: `已启用 M${index}。` });
      return true;
    } catch {
      if (operation.current === ticket) {
        setSnapshot({ ...data, presets: null, failed: true,
          message: '启用预设未确认，未重试。请重新读取并核对设备。' });
      }
      return false;
    } finally {
      if (operation.current === ticket) operation.current = null;
    }
  };
  const active = data.presets?.groups.find(group => group.index === data.presets?.activeIndex);
  const initialized = Boolean(data.readAt || data.failed);
  const message = session && state?.writeUnconfirmed ? '写入未确认，设备配置暂不可读，请核对设备面板。'
    : session && state?.writeVerificationPending ? '写入复核中，设备配置暂不可读。'
    : session && waiting
    ? '仪表数据暂不可用，设备设置只读。' + (data.failed ? data.message : '') : data.message;
  return { ...data, message, session, active, initialized, canRead, canSave, canSaveOffline, read, save, selectPreset };
}

export type Dp200Config = ReturnType<typeof useDp200Config>;
