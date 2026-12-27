import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Bluetooth, Info, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import type { Dp200BluetoothNameSnapshot, Dp200Details, Dp200DetailsSnapshot } from '@shared/pss';
import type { PageContext } from '../pageTypes';

type Props = { context: PageContext };

function FormatTime(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '--';
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(rest).padStart(2, '0')}s`;
}

function raw(value: number | null, width = 2) {
  return value == null ? '未返回' : `${value} · 0x${value.toString(16).toUpperCase().padStart(width, '0')}`;
}

function productionDate({ year, month, day }: Dp200Details) {
  if (year == null || month == null || day == null) return '未返回';
  // SDK 1.1.0 returns raw calendar fields and does not specify a century.
  if (month < 1 || month > 12 || day < 1 || day > [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1])
    return '日期字段无效';
  return [year, month, day].map(n => String(n).padStart(2, '0')).join(' / ');
}

export function Dp200AdvancedPanel({ context }: Props) {
  const state = context.snapshot.state;
  const session = context.dp200.session;
  const dedicated = state?.controlSurface === 'dp200-dedicated-edit';
  const waiting = state?.rustTools === true && state.controlSurface === 'none' && state.hasTelemetry === false;
  const live = !!session && state?.sourceKind === 'hardware' && !state.isReplaying && (dedicated || waiting);
  const [detailsSnapshot, setDetailsSnapshot] = useState<Dp200DetailsSnapshot | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState('');
  const [nameSnapshot, setNameSnapshot] = useState<Dp200BluetoothNameSnapshot | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [nameLoading, setNameLoading] = useState(false);
  const [nameSaving, setNameSaving] = useState(false);
  const [nameMessage, setNameMessage] = useState('');
  const [nameError, setNameError] = useState('');

  const details: Dp200Details | null = detailsSnapshot?.sessionId === session ? detailsSnapshot.details : null;
  const supportsBluetooth = details?.supportsBluetoothName === true;
  const workSeconds = state?.hasTelemetry ? context.snapshot.latest?.workSeconds : null;
  const ready = live && dedicated && context.dp200.initialized && context.dp200.canRead && !state?.isBusy && !!state?.hasTelemetry;
  const [readAt, setReadAt] = useState('');
  const request = useRef<symbol | null>(null);

  // A details reply or a queued handler can outlive the render that started it.
  const readySession = useRef<string | null>(null);
  useLayoutEffect(() => {
    readySession.current = ready ? session : null;
    return () => { readySession.current = null; };
  }, [session, ready]);
  const canRefresh = ready && !detailsLoading && !nameLoading && !nameSaving;
  const blocked = !canRefresh || !!detailsError;

  async function loadDetails() {
    if (!session || readySession.current !== session || !canRefresh) return;
    const ticket = request.current = Symbol();
    setDetailsLoading(true);
    setDetailsError('');
    try {
      const next = await window.pss.readDp200Details(session);
      if (request.current !== ticket || next.sessionId !== session) return;
      setDetailsSnapshot(next);
      setReadAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      if (next.details.supportsBluetoothName && readySession.current === session) {
        setNameSnapshot(null);
        setNameMessage('');
        setNameError('');
        setNameLoading(true);
        try {
          const name = await window.pss.readDp200BluetoothName(session);
          if (request.current !== ticket || name.sessionId !== session) return;
          setNameSnapshot(name);
          setNameInput(name.name);
        } catch {
          if (request.current === ticket) setNameError('蓝牙名称读取失败，请重新连接后再试。');
        } finally {
          if (request.current === ticket) setNameLoading(false);
        }
      }
    } catch {
      if (request.current === ticket) setDetailsError(details
        ? `刷新失败，以下设备信息仍为 ${readAt} 的上次读数。` : '设备信息读取失败，请重新连接后再试。');
    } finally {
      if (request.current === ticket) setDetailsLoading(false);
    }
  }

  useEffect(() => {
    request.current = null;
    setDetailsSnapshot(null);
    setDetailsLoading(false);
    setDetailsError('');
    setNameSnapshot(null);
    setNameLoading(false);
    setNameInput('');
    setNameMessage('');
    setNameError('');
    return () => { request.current = null; };
  }, [session, live]);

  useEffect(() => {
    // Settings and presets own the same host lease. Wait for both, then read once.
    if (!canRefresh || request.current) return;
    let active = true;
    void Promise.resolve().then(() => { if (active && !request.current) void loadDetails(); });
    return () => { active = false; };
  }, [session, canRefresh]);

  async function refreshName() {
    if (!session || readySession.current !== session || !supportsBluetooth || blocked) return;
    setNameLoading(true);
    setNameMessage('');
    setNameError('');
    setNameSnapshot(null);
    try {
      const next = await window.pss.readDp200BluetoothName(session);
      setNameSnapshot(next);
      setNameInput(next.name);
    } catch (error) {
      setNameError(error instanceof Error ? error.message : '蓝牙名称读取失败，请重新连接后再试。');
    } finally {
      setNameLoading(false);
    }
  }

  async function saveName() {
    if (!session || readySession.current !== session || nameSnapshot?.sessionId !== session || blocked) return;
    const trimmed = nameInput.trim();
    if (!trimmed || trimmed.length > 19 || [...trimmed].some(character => character < ' ' || character > '~')) {
      setNameError('蓝牙名称须为 1–19 个可打印 ASCII 字符。');
      return;
    }
    if (trimmed === nameSnapshot.name) {
      setNameMessage('蓝牙名称没有变化。');
      return;
    }
    setNameSaving(true);
    setNameMessage('');
    setNameError('');
    try {
      const next = await window.pss.saveDp200BluetoothName(session, nameSnapshot.revision, trimmed);
      setNameSnapshot(next);
      setNameInput(next.name);
      setNameMessage('蓝牙名称已回读确认。改名后重新扫描时请使用新的广播名前缀。');
    } catch (error) {
      setNameSnapshot(null);
      setNameError(error instanceof Error ? error.message : '蓝牙名称保存未确认，请重新读取并核对设备。');
    } finally {
      setNameSaving(false);
    }
  }

  function clearStatistics() {
    if (!session || readySession.current !== session || clearDisabled) return;
    context.runAction('清除统计', () => window.pss.clearDp200Statistics(session));
  }

  const clearDisabled = blocked || !details?.supportsStatisticsClear || state?.outputEnabled !== false || !!state?.fault?.active
    || !!state?.isAutomationRunning || context.busyAction !== null || !session;
  const status = !live ? '连接 DP200 后可用' : !state?.hasTelemetry ? '等待仪表数据，暂不可操作'
    : detailsLoading ? '正在读取设备信息…'
    : detailsError ? '读取失败' : details ? `${details.transport} · ${details.fullMetadata ? '已读取完整信息' : '已读取基础信息'} · ${readAt}`
    : !ready ? '等待设备通道空闲' : '等待读取';

  return <section className="panel dp-panel dp-advanced-panel" aria-label="DP200 设备信息与维护">
    <div className="panel-heading">
      <div className="section-title-row">
        <div className="section-title-icon"><Info size={17} /></div>
        <div><h2>设备信息与维护</h2><span>{status}</span></div>
      </div>
      <button className="button button-secondary button-small" disabled={!canRefresh}
        onClick={() => void loadDetails()}><RefreshCw size={14} />刷新信息</button>
    </div>
    {detailsError && <p className="dp-error" role="status">{detailsError}</p>}
    {live && details && <>
      <div className="dp-advanced-grid">
        <div><span>型号 / 通信</span><strong>{details.model} · {details.transport}</strong></div>
        <div><span>序列号（已脱敏）</span><strong>{details.serialNumber || '未返回'}</strong></div>
        <div><span>生产日期（年 / 月 / 日原值）</span><strong>{productionDate(details)}</strong></div>
        <div><span>设备累计工作时间</span><strong>{workSeconds == null ? '等待仪表读数' : FormatTime(workSeconds)}</strong></div>
        {details.sdkVersion && <div><span>本机 SDK 版本</span><strong>{details.sdkVersion}</strong></div>}
        {details.supportsChannelState && <div><span>通道状态原值</span><strong>{raw(details.channelState)}</strong></div>}
        {details.supportsDroppedSamples && <div><span>监控丢弃样本</span><strong>{details.droppedSamples ?? '未返回'}</strong></div>}
      </div>
      <details className="dp-raw-info">
        <summary>协议原始值 · 版本与运行标志</summary>
        <div className="dp-advanced-grid">
          <div><span>设备类型</span><strong>{raw(details.deviceType, 4)}</strong></div>
          <div><span>硬件版本</span><strong>{raw(details.hardwareVersionRaw)}</strong></div>
          <div><span>固件版本</span><strong>{raw(details.firmwareVersionRaw)}</strong></div>
          <div><span>运行标志</span><strong>{raw(details.runFlag)}</strong></div>
          <div><span>固件计数字段</span><strong>{raw(details.firmwareCount)}</strong></div>
          {details.supportsFullDeviceDetails && <>
            <div><span>启动程序版本</span><strong>{raw(details.bootVersion)}</strong></div>
            <div><span>应用版本</span><strong>{raw(details.appVersion)}</strong></div>
          </>}
          {workSeconds != null && <div><span>累计工作秒数</span><strong>{workSeconds} s</strong></div>}
        </div>
      </details>
      <div className="dp-advanced-actions">
        <div className="dp-advanced-block">
          <div className="dp-advanced-title"><Trash2 size={15} /><span>累计统计清零</span></div>
          <small>仅清零累计时间 / 容量 / 能量统计；要求输出已关闭且设备无故障，不改设定值或输出状态。</small>
          <button className="button button-secondary button-small" disabled={clearDisabled} onClick={clearStatistics}>清除统计</button>
        </div>
        <div className="dp-advanced-block">
          <div className="dp-advanced-title"><Bluetooth size={15} /><span>蓝牙名称</span></div>
          {!supportsBluetooth ? <small>当前连接不支持读取或修改蓝牙名称，请使用 USB HID 连接。</small> : <>
            <label>设备蓝牙名称
              <input type="text" maxLength={19} value={nameInput} disabled={!nameSnapshot || blocked}
                aria-invalid={nameInput.trim().length === 0 || nameInput.trim().length > 19}
                onChange={event => { setNameInput(event.target.value); setNameMessage(''); setNameError(''); }} />
            </label>
            <div className="dp-actions">
              <button className="button button-quiet button-small" disabled={blocked} onClick={() => void refreshName()}><RefreshCw size={14} />重新读取名称</button>
              <button className="button button-primary button-small" disabled={!nameSnapshot || blocked || nameInput.trim() === nameSnapshot.name || !nameInput.trim() || nameInput.trim().length > 19}
                onClick={() => void saveName()}>{nameSaving ? '确认中' : '保存蓝牙名称'}</button>
            </div>
            <small>1–19 个可打印 ASCII 字符；中文不会按原样保存。</small>
            {nameMessage && <p className="dp-ok" role="status">{nameMessage}</p>}
            {nameError && <p className="dp-error" role="status">{nameError}</p>}
          </>}
        </div>
      </div>
      <p className="dp-note"><ShieldCheck size={15} />刷新只读取设备信息，累计工作时间来自实时仪表，不是本次连接时长。{!details.fullMetadata && '当前蓝牙通道仅提供基础信息，使用 USB HID 可查看启动程序、应用版本及监控数据。'}</p>
    </>}
    {!live && <p className="dp-note">连接并采集 DP200 后可读取设备信息、蓝牙名称和累计统计清零。</p>}
  </section>;
}
