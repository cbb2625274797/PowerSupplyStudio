import { useCallback, useMemo, useRef, useState } from 'react';
import { Download, OctagonX, Play, Square, Upload } from 'lucide-react';
import type { AutomationPrograms, AutomationSnapshot, SequenceProgram } from '@shared/pss';
import type { PageContext } from '../pageTypes';
import { Input, SequenceEditor } from '../automation/SequenceEditor';
import { defaults, drafts, example, expanded, labels, program, sequenceDraft, sweepPoints, type Drafts, type Kind } from '../automation/model';
import { download, emptyLibrary, loadLibrary, readSequence, remember, saveLibrary, type Library } from '../automation/library';
import '../styles/automation.css';

const message = (e: unknown) => e instanceof Error ? e.message : '无法处理程序。';
const format = (n?: number | null) => n != null && Number.isFinite(n) ? n.toFixed(3) : '—';
const modeLabels: Record<string, string> = { Off: '关闭', Cv: 'CV 恒压', Cc: 'CC 恒流', Fault: '故障' };
const levels: Record<string, string> = { info: '信息', warn: '警告', warning: '警告', error: '错误', success: '成功' };

function Events({ events }: { events: AutomationSnapshot['events'] }) {
  const row = (event: typeof events[number], index: number) => <div className="au-event" key={index}>
    <time>{new Date(event.timestamp).toLocaleTimeString('zh-CN')}</time> <b data-level={event.level.toLowerCase()}>{levels[event.level.toLowerCase()] ?? event.level}</b>
    <p>{event.message}</p></div>;
  return <section className="panel au-events"><h2>最近事件</h2>
    {events.length ? row(events[events.length - 1], -1) : <small>暂无运行事件</small>}
    <details><summary>完整运行事件 · {events.length} 条</summary>
      <div role="region" aria-label="完整运行事件" tabIndex={0}>{events.map(row)}</div></details>
  </section>;
}

function restore() {
  try { return { library: loadLibrary(window.localStorage), error: '' }; }
  catch { return { library: emptyLibrary, error: '无法读取本地程序库，未覆盖原数据。仍可使用 JSON 导入导出。' }; }
}
function inspect(kind: Kind, value: Drafts[Kind], host: AutomationPrograms | null | undefined) {
  try {
    const programs = { ...defaults, [kind]: program(kind, value, true) };
    const text = JSON.stringify(programs[kind]);
    let synced = false;
    try { synced = !!host && JSON.stringify(program(kind, host[kind])) === text; } catch { /* 宿主值无效时不得启动 */ }
    const { sequence, sweep, timer } = programs;
    const summary = kind === 'sequence' ? `${sequence.groups.length} 组 · 展开 ${expanded(sequence)} 步`
      : kind === 'sweep' ? `${sweepPoints(sweep)} 点 · 每点 ${sweep.dwellSeconds} s` : `保持 ${timer.totalSeconds} s`;
    const tooLarge = new TextEncoder().encode(text).length > 65536;
    return { programs, synced, summary, tooLarge, error: '' };
  } catch (e) { return { programs: null, synced: false, summary: '', tooLarge: false, error: message(e) }; }
}

export function AutomationPage({ context }: { context: PageContext }) {
  const { state, latest, automation } = context.snapshot;
  const host = automation?.programs ?? context.cachedPrograms;
  const [initial] = useState(restore);
  const [library, setLibrary] = useState(initial.library);
  const [kind, setKind] = useState<Kind>(library.last ?? 'sequence');
  // 每种程序独立保存；轮询和其他程序的保存回读都不能冲掉未完成的输入。
  const { visit } = context;
  type Edits = { [K in Kind]?: { visit: object; value: Drafts[K] } };
  const [edited, setEdited] = useState<Edits>({});
  const edit = useCallback(<K extends Kind,>(key: K, value: Drafts[K]) => {
    setEdited(previous => ({ ...previous, [key]: { visit, value } }));
  }, [visit]);
  const base = useMemo(() => {
    const source = { ...defaults, ...initial.library.saved };
    for (const k of Object.keys(labels) as Kind[]) {
      if (host && !initial.library.saved[k]) {
        try { Object.assign(source, { [k]: program(k, host[k]) }); } catch { /* 旧宿主异常数据不进入表单 */ }
      }
    }
    return drafts(source);
  }, [host, initial]);
  const draft = edited[kind];
  const value = draft?.value ?? base[kind];
  const { programs, synced, error, summary, tooLarge } = useMemo(() => inspect(kind, value, host), [kind, value, host]);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState('');
  const file = library.files.find(f => f.name === selected);
  const picker = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [notice, setNotice] = useState('');
  const running = !!(state?.isAutomationRunning || automation?.isRunning);
  const busy = context.busyAction !== null || context.loading;
  const liveHost = !context.isPreview && context.hostAvailable;
  const online = liveHost && !!automation?.available && !!automation.programs;
  // Don't turn placeholder values into a complete program on the first keystroke.
  const waitingForPrograms = liveHost && !host;
  const locked = running || busy || reading || waitingForPrograms;
  const sessionId = state?.sessionId;
  const activeSession = !!sessionId && sessionId !== 'none' && state?.connection.mode === 'connected' && !state.isReplaying;
  const live = context.isPreview || (activeSession && state?.hasTelemetry);
  const carriedDraft = !!draft && draft.visit !== visit;
  const targetName = state?.connection.deviceName || (state?.sourceKind === 'simulation' ? '仿真设备' : '当前设备');
  const progress = Math.round(Math.max(0, Math.min(1, automation?.progress ?? state?.automationProgress ?? 0)) * 100);
  const reason = state?.writeUnconfirmed ? '设备写入未确认，禁止启动。请核对设备面板。'
    : state?.writeVerificationPending ? '设备写入正在只读复核，暂不能启动其他自动化。'
    : running ? '运行中，编辑已锁定' : error || (tooLarge ? '程序超过宿主 64 KiB 上限，可保存到本地。'
    : context.isPreview ? '本地预览不运行自动化' : waitingForPrograms ? '等待读取宿主程序' : !online ? '宿主不可用，仅可本地编辑'
    : kind === 'sequence' && programs && !expanded(programs.sequence) ? '请添加步骤。'
    : !activeSession || !state?.hasTelemetry || !context.canControl ? '需要可控的实时会话和有效遥测。'
    : state.fault?.active || latest?.mode === 'Fault' ? '设备故障，禁止启动。'
    : state.isBusy || busy || reading ? '操作进行中' : '');
  const editSequence = useCallback((sequence: Drafts['sequence']) => edit('sequence', sequence), [edit]);
  const sweep = edited.sweep?.value ?? base.sweep;
  const timer = edited.timer?.value ?? base.timer;
  const changeSweep = (patch: Partial<Drafts['sweep']>) => edit('sweep', { ...sweep, ...patch });
  const replace = (s: SequenceProgram, title = '') => { editSequence(sequenceDraft(s)); setName(title); };
  const currentVisit = useRef(visit);
  currentVisit.current = visit;
  const blocked = useRef(false);
  blocked.current = running || busy;
  async function read(file?: File) {
    if (locked || (!file && (!online || !state?.managedSequence))) return;
    setReading(true);
    try {
      const next = file ? await readSequence(file) : program('sequence', await window.pss.readManagedSequence());
      if (currentVisit.current !== visit) throw new Error('会话已变化，已取消导入。');
      if (blocked.current) throw new Error('运行或操作中，已取消导入。');
      replace(next, file ? file.name.replace(/\.json$/i, '').slice(0, 64) : '旧版序列');
      setNotice(file ? '已导入编辑器，点击运行后生效。' : '旧版 sequence.json 已读入草稿，未保存或运行。请核对步骤和输出。');
    } catch (e) { setNotice(message(e)); }
    finally { setReading(false); }
  }
  function persist(next: Library, success: string) {
    if (initial.error) return;
    try { setLibrary(saveLibrary(window.localStorage, next)); setNotice(success); }
    catch (e) { setNotice(message(e)); }
  }
  function local(fileName?: string) {
    if (locked || !programs) return;
    try { persist(remember(library, kind, programs, fileName), '已保存到本地，未写入宿主。'); }
    catch (e) { setNotice(message(e)); }
  }
  function run() {
    if (currentVisit.current !== visit || locked || reason || !programs || !sessionId) return;
    const target = programs[kind];
    if (!initial.error) {
      // Keep a local recovery copy even if host confirmation or startup later fails.
      try { setLibrary(saveLibrary(window.localStorage, remember(library, kind, programs))); } catch { /* 宿主回读仍是运行依据 */ }
    }
    context.runAction(`运行${labels[kind]}`, () => window.pss.runAutomation(kind, sessionId, target));
  }
  const unit = sweep.target === 'Voltage' ? 'V' : 'A';
  return <div className="page-view au-page">
    <header className="page-heading"><div><h1>自动化</h1><p>运行程序会改变设备设定值或输出，请先核对负载与程序。</p></div></header>
    {context.error && <p role="alert">{context.error}</p>}
    <div className="au-layout">
      <aside>
        <section className="panel au-control">
          <div className="au-row"><h2>运行控制</h2><b>{running ? '运行中' : '未运行'} · {progress}%</b></div>
          <progress value={progress} max={100} aria-label="运行进度" />
          <strong>{automation?.status || state?.automationStatus || '暂无运行状态'}</strong>
          {automation?.currentStep && <p>{automation.currentStep}</p>}
          <div className="au-meter"><small>{context.isPreview ? '本地预览' : state?.sourceKind === 'simulation' ? '仿真读数' : '实时读数'}</small>
            <span>{live && latest?.mode ? modeLabels[latest.mode] ?? latest.mode : '—'}</span>
            <b>{format(live ? latest?.voltageV : null)} V</b><b>{format(live ? latest?.currentA : null)} A</b></div>
          {carriedDraft && online && activeSession && !running && <small role="status" className="au-warn">
            已沿用上一会话的草稿。点击运行将应用到{targetName}。
          </small>}
          {running ? <button className="button button-secondary" disabled={!activeSession || !context.hostAvailable || context.isPreview || context.busyAction !== null}
            onClick={() => sessionId && context.runAction('停止自动化', () => window.pss.stopAutomation(sessionId))}><Square size={15} />停止并关输出</button>
            : <button className="button button-primary" disabled={!!reason} onClick={run}><Play size={15} />运行{labels[kind]}</button>}
          <button className="button au-emergency" disabled={!context.canEmergencyStop} onClick={() => context.emergencyStop()}><OctagonX size={16} />紧急关断</button>
          {reason && <small role="status" className="au-warn">{reason}</small>}
          <small>自然完成时尝试恢复启动时的电压、电流和输出开关。手动停止会请求关断。异常中止不保证关闭输出，务必核对设备面板。</small>
        </section>
        <Events events={automation?.events ?? []} />
      </aside>
      <article className="panel au-editor">
        <div className="au-row au-tabs">{(Object.keys(labels) as Kind[]).map(k => <button key={k} aria-pressed={k === kind} disabled={reading} onClick={() => setKind(k)}>{labels[k]}</button>)}
          <small>{summary}</small></div>
        <fieldset disabled={locked}>
          <div className="au-row au-save">
            <button disabled={!programs || !!initial.error} onClick={() => local()}>保存到本地</button>
            <button disabled={!online || !host || synced} onClick={() => {
              try {
                if (!host) return;
                const next = drafts({ ...defaults, [kind]: program(kind, host[kind]) });
                edit(kind, next[kind]);
                if (kind === 'sequence') setName('');
                setNotice('已载入宿主快照，未修改本地副本。');
              } catch (e) { setNotice(message(e)); }
            }}>载入宿主快照</button>
            <small>{synced && online ? '与上次运行内容一致' : '点击运行时将自动应用当前编辑'}</small>
          </div>
          <small>直接点击左侧「运行」即可启动当前编辑的程序，无需先保存。上次运行的内容会保留在本地，重启后恢复到编辑器，不自动运行。</small>
          {initial.error && <p role="alert">{initial.error}</p>}
          {notice && <p role="status">{notice}</p>}
          {error && <p role="alert">{error}</p>}
          {kind === 'sequence' && <>
            <div className="au-library">
              <div className="au-row"><input aria-label="本地文件名" placeholder="本地文件名" maxLength={64} value={name} onChange={e => setName(e.target.value)} />
                <button disabled={!programs || !name.trim() || !!initial.error} onClick={() => local(name)}>{library.files.some(f => f.name === name.trim()) ? '覆盖同名' : '另存入库'}</button>
                <select aria-label="本地序列库" value={selected} onChange={e => setSelected(e.target.value)}><option value="">本地序列库 · {library.files.length}</option>
                  {library.files.map(f => <option key={f.name}>{f.name}</option>)}</select>
                <button disabled={!file} onClick={() => file && replace(file.sequence, file.name)}>载入</button>
                <button disabled={!file} onClick={() => persist({ ...library, files: library.files.filter(f => f !== file) }, '已从库中删除，保留编辑器内容。')}>删除</button>
              </div>
              <div className="au-row">
                <input ref={picker} type="file" hidden accept=".json,application/json" aria-label="序列文件" onChange={e => {
                  const f = e.target.files?.[0]; e.target.value = ''; if (f && !locked) void read(f);
                }} />
                <button onClick={() => picker.current?.click()}><Upload />导入 JSON</button>
                {state?.managedSequence && <button disabled={!online} title="从旧版 PowerSupplyStudio 目录读取 sequence.json，仅替换当前草稿"
                  onClick={() => void read()}>读取旧版序列</button>}
                <button disabled={!programs} onClick={() => { try { if (programs) download(programs.sequence); } catch { setNotice('无法下载序列文件。'); } }}><Download />导出 JSON</button>
                <button onClick={() => replace(example)}>载入示例</button><button onClick={() => replace(defaults.sequence)}>新建序列</button>
              </div>
            </div>
            <SequenceEditor value={edited.sequence?.value ?? base.sequence} change={editSequence} locked={locked} />
          </>}
          {kind === 'sweep' && <><div className="au-fields">
            <label>扫描目标<select value={sweep.target} onChange={e => changeSweep({ target: e.target.value === 'Voltage' ? 'Voltage' : 'Current' })}>
              <option value="Voltage">电压</option><option value="Current">电流</option></select></label>
            <Input label={`起始 ${unit}`} value={sweep.start} change={start => changeSweep({ start })} />
            <Input label={`终止 ${unit}`} value={sweep.stop} change={stop => changeSweep({ stop })} />
            <Input label={`步长 ${unit}`} value={sweep.step} change={step => changeSweep({ step })} />
            <Input label="每点停留 s" value={sweep.dwellSeconds} change={dwellSeconds => changeSweep({ dwellSeconds })} />
          </div><small>降序请用负步长，最多 20000 点。扫描保持另一项设定与当前输出开关。</small></>}
          {kind === 'timer' && <><div className="au-fields"><Input label="总时长 s" value={timer.totalSeconds} change={totalSeconds => edit('timer', { ...timer, totalSeconds })} /></div>
            <small>保持当前输出，不自动开启。时长须大于 0，最多 604800 秒（7 天）。</small></>}
        </fieldset>
      </article>
    </div>
  </div>;
}
