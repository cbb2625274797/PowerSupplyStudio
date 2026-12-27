import { useEffect, useState } from 'react';
import { Bot, Copy, KeyRound, Activity, AlertCircle, Check, Cpu, Database, HardDrive, LockKeyhole, Play, Radio, RefreshCw, Save, Settings2, ShieldCheck, Square, Unplug } from 'lucide-react';
import { SessionTools, ToolButton } from '../components/SessionTools';
import type { LogEntry, ReplayFile } from '@shared/pss';
import { Dropdown } from '../components/Dropdown';
import { Dp200Panel } from '../components/Dp200Panel';
import { Dp200AdvancedPanel } from '../components/Dp200AdvancedPanel';
import { ScopeWorkbench } from '../components/ScopeWorkbench';
import type { PageContext } from '../pageTypes';

interface PageProps { context: PageContext }

function PageHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return <div className="page-heading subpage-heading"><div><h1>{title}</h1><p>{subtitle}</p></div></div>;
}
function PageNotice({ context }: PageProps) {
  if (context.error) return <div className="inline-alert alert-error" role="alert"><AlertCircle size={16} /><span>{context.error}</span><button className="text-button" onClick={context.refresh}>重试</button></div>;
  if (context.loading) return <div className="page-loading-note"><span className="loading-pip" /> 正在通过本地宿主桥接读取数据…</div>;
  return null;
}
function EmptyState({ icon: Icon, title, detail }: { icon: typeof Activity; title: string; detail: string }) {
  return <div className="empty-state"><div className="empty-state-icon"><Icon size={20} strokeWidth={1.6} /></div><strong>{title}</strong><span>{detail}</span></div>;
}

export function ScopePage({ context }: PageProps) {
  return <div className="page-view subpage-view scope-page">
    <PageNotice context={context} />
    <ScopeWorkbench context={context} />
  </div>;
}

const logLevelLabels: Record<LogEntry['level'], string> = { info: '信息', warning: '警告', error: '错误' };
const sourceKindLabel = (sourceKind: string) => ({ none: '无', hardware: '硬件', simulation: '仿真', replay: '回放' } as Record<string, string>)[sourceKind] ?? sourceKind;
export function DevicePage({ context }: PageProps) {
  const connection = context.snapshot.state?.connection;
  const connected = connection?.mode === 'connected';
  const hostBusy = context.snapshot.state?.isBusy === true;
  const [selectedAddress, setSelectedAddress] = useState('');
  const [replayFile, setReplayFile] = useState('');
  useEffect(() => { if (!context.snapshot.devices.some((device) => device.address === selectedAddress)) setSelectedAddress(context.snapshot.devices[0]?.address ?? ''); }, [context.snapshot.devices, selectedAddress]);
  useEffect(() => { if (!context.snapshot.replayFiles.some((file) => file.fileName === replayFile)) setReplayFile(context.snapshot.replayFiles[0]?.fileName ?? ''); }, [context.snapshot.replayFiles, replayFile]);
  const run = (label: string, action: () => Promise<import('@shared/pss').ActionResult>) => context.runAction(label, action);
  return <div className="page-view subpage-view"><PageHeader title="设备" subtitle="扫描当前 BLE 与 USB HID 设备快照，按宿主会话流程连接设备，或回放应用录制文件。" /><PageNotice context={context} />
    <section className="device-hero panel glass-panel">
      <div className="device-identity"><div className={`device-hero-mark ${connected ? 'device-mark-live' : ''}`}><Cpu size={27} strokeWidth={1.5} /></div><div className="device-hero-copy"><span className="eyebrow">当前仪器</span><h2>{connection?.deviceName ?? '未连接设备'}</h2><p>{connection?.detail ?? '设备通信和会话由本地宿主管理。'}</p></div><div className={`device-link-badge ${connected ? 'device-link-live' : ''}`}><i />{connected ? '已连接' : connection?.mode === 'connecting' ? '连接中' : '已断开'}</div></div>
      <div className="device-controls">
        <div className="device-discovery-controls">
          <div className="device-control-label"><strong>发现设备</strong><span>{context.snapshot.state?.isScanning ? '正在扫描附近设备' : hostBusy ? '宿主正在连接或执行其他操作' : `已发现 ${context.snapshot.devices.length} 台设备`}</span></div>
          <div className="device-scan-row"><button className="button button-secondary" disabled={!context.hostAvailable || context.busyAction !== null || hostBusy} onClick={() => run(context.snapshot.state?.isScanning ? '停止扫描' : '扫描设备', () => window.pss.scanDevices())}><RefreshCw size={14} />{context.snapshot.state?.isScanning ? '停止扫描' : '扫描设备'}</button><Dropdown className="dropdown-device" ariaLabel="已发现的设备" value={selectedAddress} onChange={setSelectedAddress} disabled={!context.snapshot.devices.length} placeholder="选择已发现的设备" options={context.snapshot.devices.map((device) => ({ value: device.address, label: device.name || '未知设备', detail: device.address.startsWith('0F1D') ? 'USB HID · 原生 SDK' : `…${device.address.slice(-4)} · ${device.rssi} dBm · ${device.lastSeenUtc ? new Date(device.lastSeenUtc).toLocaleTimeString('zh-CN') : '--'}` }))} /></div>
        </div>
        <div className="device-session-controls"><span className="device-control-label">设备会话</span><div className="device-connect-actions"><button className="button button-primary" disabled={!context.hostAvailable || connected || !selectedAddress || context.busyAction !== null || hostBusy || context.snapshot.state?.isScanning || context.snapshot.state?.isReplaying} onClick={() => run('连接设备', () => window.pss.connectDevice(selectedAddress))}><Radio size={14} />连接</button><button className="button button-quiet" disabled={!connected || context.busyAction !== null || hostBusy || context.snapshot.state?.sourceKind !== 'hardware' || !!context.snapshot.state?.recording} onClick={() => run('断开设备', () => window.pss.disconnectDevice())}><Unplug size={14} />断开</button></div></div>
      </div>
    </section>
    {context.dp200.session && <Dp200Panel key={context.dp200.session} config={context.dp200} state={context.snapshot.state} />}
    {context.dp200.session && <Dp200AdvancedPanel key={`details-${context.dp200.session}`} context={context} />}
    <SessionTools context={context} key={context.snapshot.state?.sessionId} />
    <section className="device-detail-grid"><article className="panel device-details-panel"><div className="panel-heading"><div className="section-title-row"><div className="section-title-icon"><HardDrive size={15} /></div><div><h2>已上报设备标识</h2><span>宿主只读数据</span></div></div></div><div className="details-list"><div><span>设备名称</span><strong>{connection?.deviceName ?? '--'}</strong></div><div><span>通信方式</span><strong>{context.snapshot.state?.transport ?? '--'}</strong></div><div><span>序列号（已脱敏）</span><strong>{context.snapshot.state?.maskedSerial ?? '--'}</strong></div><div><span>数据源</span><strong>{sourceKindLabel(context.snapshot.state?.sourceKind ?? 'none')}</strong></div></div><div className="panel-footnote">固件和硬件版本可在高级协议工具中查看。</div></article>
      <article className="panel discovery-panel"><div className="panel-heading"><div className="section-title-row"><div className="section-title-icon"><Database size={15} /></div><div><h2>CSV 回放</h2><span>仅限应用录制目录</span></div></div><span className="discovery-state"><i />{context.snapshot.state?.isReplaying ? '回放中' : `${context.snapshot.replayFiles.length} 个文件`}</span></div><div className="discovery-body"><Dropdown className="dropdown-replay" ariaLabel="录制文件" value={replayFile} onChange={setReplayFile} placeholder={context.snapshot.replayFiles.length ? '选择录制文件' : '暂无录制文件'} options={context.snapshot.replayFiles.map((file: ReplayFile) => ({ value: file.fileName, label: file.fileName, detail: `${(file.sizeBytes / 1024).toFixed(1)} KB · ${new Date(file.lastWriteUtc).toLocaleString('zh-CN')}` }))} /><span>回放为只读操作，不会控制设备输出。</span></div><div className="device-hero-actions">{context.snapshot.state?.isReplaying ? <button className="button button-secondary" disabled={context.busyAction !== null} onClick={() => run('停止回放', () => window.pss.stopReplay())}><Square size={14} />停止回放</button> : <button className="button button-secondary" disabled={!context.hostAvailable || !replayFile || context.busyAction !== null || !!context.snapshot.state?.recording || context.snapshot.state?.isAutomationRunning} onClick={() => run('开始回放', () => window.pss.startReplay(replayFile))}><Play size={14} />开始回放</button>}</div><div className="security-callout"><LockKeyhole size={14} /><span>回放仅接受文件名；宿主服务将读取范围限制在应用录制目录内。</span></div></article></section>
  </div>;
}

function AgentAccess({ context }: PageProps) {
  const [copying, setCopying] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; warning: boolean } | null>(null);
  const available = context.hostAvailable && !context.isPreview && !context.error;
  useEffect(() => { setFeedback(null); }, [available]);

  async function copy(kind: 'prompt' | 'token') {
    if (copying || !available) return;
    setCopying(true);
    setFeedback(null);
    try {
      const result = await (kind === 'prompt' ? window.pss.copyAgentPrompt() : window.pss.copyApiToken());
      if (result === 'copied') {
        setFeedback(kind === 'prompt'
          ? { message: '提示词已复制，不含令牌。请发给能访问本机的 Agent。', warning: false }
          : { message: '剪贴板中是访问令牌，请勿发给 Agent。仅粘贴到本机客户端的隐藏输入框，用完清空剪贴板。', warning: true });
      } else {
        const reason = result === 'bundle-error' ? '随包 Skill 缺失或版本不符，请恢复完整安装包。'
          : result === 'discovery-error' ? '当前实例未登记，请检查本机用户目录的写入权限后重启应用。'
          : result === 'offline' ? '本机 API 不可用，请刷新后重试。' : '剪贴板不可用，请重试。';
        setFeedback({ message: `未复制，勿粘贴原内容。${reason}`, warning: true });
      }
    } catch {
      setFeedback({ message: '复制未确认，勿粘贴原内容。请刷新后重试。', warning: true });
    } finally {
      setCopying(false);
    }
  }

  return <section className="panel agent-access" aria-label="Agent 接入">
    <div className="section-title-row"><div className="section-title-icon"><Bot size={16} /></div>
      <div><h2>Agent 接入</h2><span>{context.isPreview ? '本地预览不连接 API，请先退出预览。' : !available ? '等待本机 API 就绪。' : '免装 Python，自动识别当前实例。提示词含本机路径，不含令牌。请勿把令牌发到聊天中。'}</span></div>
    </div>
    <div className="agent-buttons">
      <button className="button button-primary" disabled={!available || copying} onClick={() => void copy('prompt')}><Copy size={14} />复制 Agent 提示词</button>
      <button className="button button-secondary" disabled={!available || copying} onClick={() => void copy('token')}><KeyRound size={14} />复制本机 API 令牌</button>
    </div>
    {feedback && available && <p role="status" className={feedback.warning ? 'copy-warning' : ''}>{feedback.message}</p>}
  </section>;
}

export function SystemPage({ context }: PageProps) {
  const settings = context.snapshot.settings;
  const [filter, setFilter] = useState('');
  const [level, setLevel] = useState('all');
  const logs = context.snapshot.logs.filter(log => (level === 'all' || log.level === level)
    && log.message.toLowerCase().includes(filter.trim().toLowerCase()));
  const [meterIndex, setMeterIndex] = useState('0');
  const [waveIndex, setWaveIndex] = useState('0');
  useEffect(() => { setMeterIndex(settings ? String(settings.meterIndex) : '0'); setWaveIndex(settings ? String(settings.waveIndex) : '0'); }, [settings?.meterIndex, settings?.waveIndex]);
  const save = () => context.runAction('保存采集设置', () => window.pss.updateRefresh(Number(meterIndex), Number(waveIndex)));
  return <div className="page-view subpage-view"><PageHeader title="系统" subtitle="连接本机 Agent，管理采集设置并查看诊断信息。" /><PageNotice context={context} />
    <AgentAccess context={context} />
    <section className="system-grid"><article className="panel system-settings-panel"><div className="panel-heading"><div className="section-title-row"><div className="section-title-icon"><Settings2 size={15} /></div><div><h2>采集设置</h2><span>宿主服务管理的首选项</span></div></div></div><div className="settings-form-grid"><label className="form-field"><span>仪表刷新</span><Dropdown ariaLabel="仪表刷新" value={meterIndex} options={[{ value: '0', label: '跟随波形' }, { value: '1', label: '5 Hz' }, { value: '2', label: '10 Hz' }]} onChange={setMeterIndex} /></label><label className="form-field"><span>波形采样率</span><Dropdown ariaLabel="波形采样率" value={waveIndex} options={[{ value: '0', label: '10 Hz' }, { value: '1', label: '50 Hz' }, { value: '2', label: '100 Hz' }]} onChange={setWaveIndex} /></label><div className="settings-readonly"><span>实测采样率</span><strong>{context.snapshot.state?.sampleRateHz == null ? '--' : `${context.snapshot.state.sampleRateHz.toFixed(1)} Hz`}</strong></div><div className="settings-readonly"><span>通信方式 / 数据源</span><strong>{context.snapshot.state?.transport ?? '--'} · {sourceKindLabel(context.snapshot.state?.sourceKind ?? 'none')}</strong></div></div><div className="form-footer"><span>此处仅可编辑文档定义的采样档位。</span><button className="button button-primary" disabled={!context.hostAvailable || context.busyAction !== null} onClick={save}><Save size={14} />应用设置</button></div></article>
      <article className="panel security-panel"><div className="panel-heading"><div className="section-title-row"><div className="section-title-icon"><ShieldCheck size={15} /></div><div><h2>客户端安全</h2><span>Windows 桌面沙箱</span></div></div></div><div className="security-check-list"><div><span className="security-check-icon"><Check size={13} /></span><div><strong>上下文隔离</strong><small>已启用 · 仅允许类型化桥接</small></div><span className="security-on">开启</span></div><div><span className="security-check-icon"><Check size={13} /></span><div><strong>渲染进程 Node 访问</strong><small>已禁用 · 沙箱进程</small></div><span className="security-on">关闭</span></div><div><span className="security-check-icon"><Check size={13} /></span><div><strong>内容安全策略</strong><small>仅限本地回环宿主服务</small></div><span className="security-on">严格</span></div><div><span className="security-check-icon"><Check size={13} /></span><div><strong>设备通信</strong><small>由 {context.snapshot.state?.rustTools ? 'Rust' : '.NET'} 宿主服务管理</small></div><span className="security-on">已阻止</span></div></div><div className="system-version-row"><span>应用版本</span><strong>1.0.5 · {context.snapshot.state?.rustTools ? 'Rust 候选版 · BLE 2' : '桌面版'}</strong></div></article></section>
    <section className="panel logs-panel"><div className="panel-heading"><div className="section-title-row"><div className="section-title-icon"><Database size={15} /></div><div><h2>事件日志</h2><span>最近 200 条 · 匹配 {logs.length} 条</span></div></div>
      {context.snapshot.state?.rustTools
        ? <button className="button button-secondary button-small" disabled={!context.hostAvailable || !!context.busyAction || context.isPreview}
            onClick={() => context.runAction('清空日志', () => window.pss.clearHostLogs())}>清空日志</button>
        : <ToolButton context={context} tool="log">完整日志与清空</ToolButton>}</div>
      <div className="log-filters"><input type="search" aria-label="筛选日志" placeholder="搜索日志消息" value={filter} onChange={event => setFilter(event.target.value)} />
        <Dropdown ariaLabel="日志级别" value={level} onChange={setLevel} options={[{ value: 'all', label: '全部级别' }, ...Object.entries(logLevelLabels).map(([value, label]) => ({ value, label }))]} /></div>
      {logs.length ? <div className="log-table"><div className="log-table-head"><span>时间</span><span>级别</span><span>消息</span></div>{logs.map((log) => <div className="log-table-row" key={log.id}><span>{new Date(log.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</span><span className={`log-level log-${log.level}`}>{logLevelLabels[log.level]}</span><span title={log.message}>{log.message}</span></div>)}</div> : <EmptyState icon={Database} title="暂无事件" detail="当前没有可显示的运行信息。" />}</section>
  </div>;
}
