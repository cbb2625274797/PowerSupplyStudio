import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Cable, Pause, Play, RefreshCw, RotateCcw, Square } from 'lucide-react';
import type { DiagnosticCommand, DiagnosticSnapshot } from '@shared/pss';
import './styles/global.css';
import './styles/diagnostics.css';

type DirFilter = 'ALL' | 'TX' | 'RX';

function fmtHex(hex: string): string {
  return hex.replace(/(.{2})/g, '$1 ').trim();
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  return `${d.toLocaleTimeString('zh-CN', { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export function DiagnosticsApp() {
  const bridge = window.diag;
  const [snapshot, setSnapshot] = useState<DiagnosticSnapshot | null>(null);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const sessionRef = useRef<string | undefined>(undefined);
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [isError, setIsError] = useState(false);
  const [dirFilter, setDirFilter] = useState<DirFilter>('ALL');
  const [clearedBefore, setClearedBefore] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  pausedRef.current = paused;

  const runCommand = useCallback(async (command: DiagnosticCommand, silent = false) => {
    if (!bridge) {
      if (!silent) { setNotice('诊断桥接不可用，请从主界面重新打开窗口。'); setIsError(true); }
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    if (!silent) { setPending(true); setNotice(''); }
    try {
      const reply = await bridge.command(command, command === 'snapshot' ? undefined : sessionRef.current);
      if (reply.ok) {
        if (!pausedRef.current || !silent) {
          sessionRef.current = reply.snapshot.sessionId;
          setSnapshot(reply.snapshot);
        }
        if (!silent && command !== 'snapshot') {
          setNotice(command === 'stop-measure' ? '已停止采集，设备保持连接。'
            : command === 'resume-measure' ? '已恢复采集监控。'
            : '已读取 GATT 列表。');
          setIsError(false);
        }
      } else if (!silent || command !== 'snapshot') {
        setNotice(reply.message);
        setIsError(true);
      }
    } catch (e) {
      if (!silent) {
        setNotice(e instanceof Error ? e.message : '诊断请求未完成。');
        setIsError(true);
      }
    } finally {
      inFlight.current = false;
      if (!silent) setPending(false);
    }
  }, [bridge]);

  useEffect(() => {
    void runCommand('snapshot', true);
    const timer = window.setInterval(() => {
      if (!pausedRef.current) void runCommand('snapshot', true);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [runCommand]);

  const frames = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.frames.filter(f => f.timestamp > clearedBefore && (dirFilter === 'ALL' || f.direction === dirFilter)).reverse();
  }, [snapshot, dirFilter, clearedBefore]);

  const connected = snapshot?.connected ?? false;
  const measuring = snapshot?.measuring ?? false;

  const sdkOnly = snapshot?.supportsGatt === false && snapshot.supportsRawFrames === false;
  const stats = snapshot?.sdk;
  const meter = stats?.sample;
  const sessionHint = snapshot?.isSimulated ? '当前为仿真会话，设备诊断仅适用于真实 DP200。'
    : !connected ? '当前未连接设备。请先在主界面“设备”页连接 DP200。'
    : sdkOnly && measuring && !meter ? '仪表数据暂不可用，正在原会话内等待恢复。输出状态未知，请核对设备面板。'
    : snapshot?.isRecording ? '录制进行中：为保护数据完整性，暂停手动切换采集。'
    : snapshot?.isAutomationRunning ? '自动化运行中：暂停手动切换采集，避免中断程序。'
    : !measuring ? '采集已停止，设备保持连接。停止期间不会刷新实时电压电流，也不会关闭电源输出。'
    : sdkOnly ? '正在采集遥测。可查看 SDK 返回的通道、丢样和保护状态。'
    : '正在采集遥测。可以停止采集以便观察链路，或展开查看 GATT 服务列表。';

  return <div className="diag-shell">
    <header className="diag-header">
      <div className="diag-title-block">
        <h1>设备诊断</h1>
        <p>{sdkOnly ? '官方 SDK · 设备身份与采集状态。此通道不提供 GATT 枚举或原始收发帧。' : '独立窗口 · 查看设备身份、GATT 结构、原始收发帧与采集状态。'}</p>
      </div>
      <div className="diag-badges">
        <span className="diag-badge" data-tone={connected ? 'good' : 'dim'}>
          <Cable size={12} />设备：{connected ? '已连接' : '未连接'}
        </span>
        <span className="diag-badge" data-tone={measuring && (!sdkOnly || !!meter) ? 'good' : 'warn'}>
          <Activity size={12} />采集：{measuring ? sdkOnly && !meter ? '等待数据' : '进行中' : connected ? '已停止' : '—'}
        </span>
        <span className="diag-badge" data-tone={snapshot?.hasTelemetry ? 'good' : 'dim'}>
          遥测：{snapshot?.hasTelemetry ? '有效' : '无'}
        </span>
      </div>
    </header>

    <div className="diag-actions">
      <button className="button button-secondary" disabled={pending || !bridge} onClick={() => void runCommand('snapshot')}>
        <RefreshCw size={14} />刷新状态
      </button>
      <button className="button button-secondary" disabled={pending || !connected || !measuring || !snapshot?.canManage} onClick={() => void runCommand('stop-measure')}>
        <Square size={14} />停止采集（保持连接）
      </button>
      <button className="button button-primary" disabled={pending || !connected || measuring || !snapshot?.canManage} onClick={() => void runCommand('resume-measure')}>
        <Play size={14} />恢复采集
      </button>
      {!sdkOnly && <button className="button button-secondary" disabled={pending || !bridge} onClick={() => void runCommand('gatt')}>
        <RefreshCw size={14} />读取 GATT 列表（只读）
      </button>}
      <button className="button button-secondary" onClick={() => setPaused(value => !value)}>
        {paused ? <Play size={14} /> : <Pause size={14} />}{paused ? '继续刷新' : '暂停刷新'}
      </button>
    </div>
    <p className="diag-notice" data-error={isError} role="status">{notice || sessionHint}</p>

    <div className="diag-top-grid">
      <section className="panel">
        <div className="diag-card-title"><h2>设备身份与固件</h2><small>序列号已脱敏</small></div>
        <dl className="diag-kv">
          <div><dt>型号</dt><dd>{connected ? snapshot?.device.model || '--' : '--'}</dd></div>
          <div><dt>固件版本</dt><dd>{connected ? snapshot?.device.firmware || '--' : '--'}</dd></div>
          <div><dt>硬件版本</dt><dd>{connected ? snapshot?.device.hardware || '--' : '--'}</dd></div>
          <div><dt>序列号</dt><dd>{connected ? snapshot?.device.serial ?? '--' : '--'}</dd></div>
          <div><dt>通信链路</dt><dd>{connected ? snapshot?.device.transport || '--' : '--'}</dd></div>
          <div><dt>当前状态</dt><dd>{snapshot?.statusText || '—'}</dd></div>
        </dl>
      </section>

      <section className="panel">
        <div className="diag-card-title"><h2>会话约束与安全说明</h2><small>实时保护</small></div>
        <dl className="diag-kv">
          <div><dt>回放模式</dt><dd>{snapshot?.isReplaying ? '是' : '否'}</dd></div>
          <div><dt>正在录制</dt><dd>{snapshot?.isRecording ? '是' : '否'}</dd></div>
          <div><dt>自动化运行</dt><dd>{snapshot?.isAutomationRunning ? '是' : '否'}</dd></div>
          <div><dt>允许切换采集</dt><dd>{snapshot?.canManage ? '是' : '否（有占用或未连接）'}</dd></div>
        </dl>
        <p className="diag-session-note">停止采集只停止设备数据轮询并撤销触发监听，不会关闭电源输出，也不会修改电压电流设定。手动 GATT 写入和原始十六进制发送已在正式版中移除。</p>
      </section>
    </div>

    {sdkOnly ? <div className="diag-main-grid">
      <section className="panel diag-col">
        <div className="diag-card-title"><h2>采集质量</h2><small>官方 SDK</small></div>
        <dl className="diag-kv">
          <div><dt>实测波形速率</dt><dd>{measuring && !snapshot?.isReplaying ? snapshot?.sampleRateHz + ' Hz' : '—'}</dd></div>
          <div><dt>累计丢样</dt><dd>{stats?.droppedSamples ?? '—'}</dd></div>
          <div><dt>通道状态码</dt><dd>{meter ? stats?.channelState : '—'}</dd></div>
          <div><dt>保护码</dt><dd>{meter ? stats?.protection : '—'}</dd></div>
          <div><dt>上次仪表 / 波形</dt><dd>{stats?.meterAgeMs == null ? '—' : stats.meterAgeMs + ' ms'} / {stats?.waveAgeMs == null ? '—' : stats.waveAgeMs + ' ms'}</dd></div>
          <div><dt>最近 SDK 错误码</dt><dd>{stats?.lastSdkCode ?? '—'}</dd></div>
          <div><dt>只读回查 / 采集重启</dt><dd>{stats?.probeCount ?? '—'} / {stats?.monitorRestarts ?? '—'}</dd></div>
          <div><dt>跳过异常样本</dt><dd>{stats?.rejectedSamples ?? '—'}</dd></div>
        </dl>
      </section>
      <section className="panel diag-col">
        <div className="diag-card-title"><h2>最近设备读数</h2><small>{meter ? meter.outputOn ? '输出开启' : '输出关闭' : '无有效遥测'}</small></div>
        <dl className="diag-kv">
          <div><dt>电压</dt><dd>{meter ? meter.voltage.toFixed(3) + ' V' : '—'}</dd></div>
          <div><dt>电流</dt><dd>{meter ? meter.current.toFixed(3) + ' A' : '—'}</dd></div>
          <div><dt>功率</dt><dd>{meter ? meter.power.toFixed(3) + ' W' : '—'}</dd></div>
          <div><dt>温度</dt><dd>{meter ? meter.temperature.toFixed(1) + ' °C' : '—'}</dd></div>
        </dl>
      </section>
    </div> : <div className="diag-main-grid">
      <section className="panel diag-col">
        <div className="diag-card-title">
          <h2>GATT 服务与特征值</h2>
          <small>{snapshot?.services.length ? `${snapshot.services.length} 个服务 · 只读` : '点上方按钮读取'}</small>
        </div>
        <div className="diag-scroll">
          {snapshot?.services.length ? snapshot.services.map(service => {
            const open = expanded[service.uuid] !== false;
            return <div className="diag-service" key={service.uuid}>
              <button className="diag-service-head" aria-expanded={open} onClick={() => setExpanded(prev => ({ ...prev, [service.uuid]: !open }))}>
                <span>{open ? '▾' : '▸'} {service.name}</span>
                <code>0x{service.handle.toString(16).toUpperCase()} · {service.characteristics.length} 项</code>
              </button>
              {open && (service.characteristics.length ? service.characteristics.map(c => <div className="diag-char-row" key={c.uuid}>
                <code>{c.uuid}</code><span>{c.properties}</span>
              </div>) : <div className="diag-empty">未获取到特征值（仅可读取部分服务属性）</div>)}
            </div>;
          }) : <div className="diag-empty">尚未读取 GATT 列表。<br />点击「读取 GATT 列表（只读）」枚举蓝牙服务结构。<br />此操作不会订阅通知或写入设备。</div>}
        </div>
      </section>

      <section className="panel diag-col">
        <div className="diag-card-title">
          <h2>原始收发帧（最近记录）</h2>
          <div className="diag-frame-filters">
            {(['ALL', 'TX', 'RX'] as const).map(d => <button key={d} className="diag-chip" aria-pressed={dirFilter === d} onClick={() => setDirFilter(d)}>
              {d === 'ALL' ? '全部' : d === 'TX' ? '仅发送' : '仅接收'}
            </button>)}
            <button className="diag-chip" onClick={() => setClearedBefore(snapshot?.timestamp ?? Date.now())}>
              <RotateCcw size={11} /> 清空视图
            </button>
          </div>
        </div>
        <div className="diag-scroll">
          {frames.length ? <table className="diag-table">
            <thead><tr><th>方向</th><th>时间</th><th>内容（十六进制）</th></tr></thead>
            <tbody>
              {frames.map((frame, index) => <tr key={`${frame.timestamp}-${index}`}>
                <td><span className="diag-frame-dir" data-dir={frame.direction}>{frame.direction}</span></td>
                <td>{fmtTime(frame.timestamp)}</td>
                <td>
                  <div className="diag-frame-hex">{fmtHex(frame.hex)}</div>
                  <div className="diag-frame-endpoint">{frame.endpoint}{frame.note ? ` · ${frame.note}` : ''}</div>
                </td>
              </tr>)}
            </tbody>
          </table> : <div className="diag-empty">{connected && measuring ? '正在等待收发帧…' : '当前没有新的收发帧。开启采集后会实时显示蓝牙收发内容。'}</div>}
        </div>
      </section>
    </div>}

    <footer className="diag-safety-bar">
      <span>{paused ? '自动刷新已暂停（仍可手动刷新）' : '每 1 秒刷新诊断状态'}</span>
      <span>本窗口通过本机私有管道通信，不开放网络端口；关闭窗口不影响电源运行。</span>
    </footer>
  </div>;
}
