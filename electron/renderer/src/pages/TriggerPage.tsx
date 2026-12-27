import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, FileClock, Layers3, LockKeyhole, Plus, Save, ScanLine, Settings2, X } from 'lucide-react';
import type { TriggerCapture, TriggerComparison, TriggerCondition, TriggerConfig, TriggerSignal } from '@shared/pss';
import { Dropdown } from '../components/Dropdown';
import type { PageContext } from '../pageTypes';
import { allowsDuration, clamp, comparisonOptions, editCondition, isRange, ruleError, sameRules, signalOptions, signals } from './triggerRules';
import { buildTrace, channels, readCapture, readCaptureBlocks, type ReadCaptureBlock, type TraceSamples } from './triggerTrace';
import '../styles/trigger.css';

const statusLabels: Record<string, string> = {
  armed: '已布防', disarmed: '已解除', capturing: '正在采集', idle: '空闲', unavailable: '不可用',
};
const sources: Record<string, string> = { hardware: '硬件', simulation: '仿真', replay: '回放', none: '无' };
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const formatTime = (time: number) => Number.isFinite(time) ? dateFormat.format(time) : '—';
const seconds = (ms: number) => `${Number((ms / 1000).toFixed(3))} s`;

function Waveform({ capture, samples }: { capture: TriggerCapture; samples: TraceSamples }) {
  const { configuration, triggeredAt, triggerIndex } = capture;
  const pre = configuration?.preTriggerSeconds ?? 0;
  const post = configuration?.postTriggerSeconds ?? 0;
  const trace = useMemo(() => buildTrace(samples, triggeredAt, pre, post), [samples, triggeredAt, pre, post]);
  const [hover, setHover] = useState<number | null | undefined>();
  const trigger = trace.visible(triggerIndex) ? triggerIndex : null;
  const index = hover === undefined ? trigger : hover;
  const zero = trace.x(0);
  if (!trace.lanes.some(lane => lane.path)) return <p className="tr-note">捕获窗口内没有可绘制的带时间戳样本。</p>;
  return <div className="tr-trace">
    <div className="tr-plot" role="img" aria-label="电压、电流、功率波形，金色线为触发时刻，圆点为触发样本"
      onPointerLeave={() => setHover(undefined)} onPointerMove={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setHover(trace.nearest((event.clientX - rect.left) / rect.width));
      }}>
      {channels.map(({ key, color, unit }, i) => {
        const lane = trace.lanes[i];
        const y = trigger === null ? null : lane.y(trigger);
        return <div key={key} className="tr-lane" style={{ color }}>
          <span>{unit}</span>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <path d={lane.path} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
          {trigger !== null && y !== null && <i style={{ left: `${trace.x(trace.times[trigger])}%`, top: `${y}%` }} />}
        </div>;
      })}
      <div className="tr-zero" style={{ left: `${zero}%` }} />
      {hover != null && <div className="tr-crosshair" style={{ left: `${trace.x(trace.times[hover])}%` }} />}
    </div>
    <div className="tr-axis">
      <span>{zero > 24 && seconds(trace.start)}</span>
      <b style={{ left: `${clamp(zero, 10, 90)}%` }}>触发 0 s</b>
      <span>{zero < 76 && seconds(trace.end)}</span>
    </div>
    <div className="tr-readout">
      {index == null ? <span>{hover === null ? '此处无采样' : '悬停检查样本'}</span> : <>
        <span>{hover === undefined ? '触发样本' : '样本'} #{index + 1} · {seconds(trace.times[index])}</span>
        {channels.map(({ key, color, unit }, i) => {
          const value = trace.lanes[i].values[index];
          return <span key={key} style={{ color }}>{Number.isFinite(value) ? value.toFixed(3) : '—'} {unit}</span>;
        })}
      </>}
    </div>
  </div>;
}

// Keyed by capture ID, sample count and transport: a new selection cannot display a late page from its predecessor.
function SamplePreview({ capture, readBlock }: { capture: TriggerCapture; readBlock?: ReadCaptureBlock }) {
  const { id, sampleCount } = capture;
  const [samples, setSamples] = useState<TraceSamples | null>(null);
  const [loaded, setLoaded] = useState(0);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setLoaded(0);
    const request = readBlock
      ? readCaptureBlocks(id, sampleCount, readBlock, signal, setLoaded)
      : readCapture(id, sampleCount, (key, cursor, limit) => window.pss.getTriggerSamples(key, cursor, limit), signal, setLoaded);
    void request.then(points => { if (!signal.aborted) setSamples(points); })
      .catch(reason => { if (!signal.aborted) setError(reason instanceof Error && reason.message || '无法读取捕获样本。'); });
    return () => controller.abort();
  }, [id, sampleCount, readBlock, attempt]);
  if (error) return <div role="alert" className="tr-warning">{error} <button className="text-button" onClick={() => setAttempt(v => v + 1)}>重新读取</button></div>;
  if (!sampleCount) return <p className="tr-note">此捕获没有样本。</p>;
  if (!samples) return <div className="tr-note" role="status">正在读取样本 · {loaded} / {sampleCount}
    <progress aria-label="样本读取进度" value={loaded} max={sampleCount} /></div>;
  return <Waveform capture={capture} samples={samples} />;
}

function Archive({ context, writable }: { context: PageContext; writable: boolean }) {
  const { captures, state } = context.snapshot;
  // Older bridges may not expose the block method even when replaying newer state.
  const readBlock = state?.compactWave === true && typeof window.pss.getCaptureBlock === 'function'
    ? window.pss.getCaptureBlock : undefined;
  const status = context.snapshot.triggerStatus?.status;
  const restoring = status?.includes('正在恢复历史档案');
  const failed = status?.includes('历史档案无法恢复');
  const [selectedId, select] = useState<string | null>(null);
  const selected = captures.find(c => c.id === selectedId) ?? captures[0];
  useEffect(() => {
    if (selectedId && selected?.id !== selectedId) select(null);
  }, [selectedId, selected?.id]);
  const source = (capture: TriggerCapture) => sources[capture.sourceKind] ?? capture.sourceKind;
  return <article className="panel captures-panel">
    <div className="panel-heading">
      <div className="section-title-row"><div className="section-title-icon"><FileClock size={15} /></div>
        <div><h2>捕获档案</h2><span>选择记录，悬停检查波形</span></div></div>
      <span className="capture-count">{String(captures.length).padStart(2, '0')}</span>
    </div>
    {!selected ? <div className="empty-state"><strong>{restoring ? '正在恢复历史档案' : failed ? '历史档案无法恢复' : '暂无采集记录'}</strong>
      <span>{restoring ? '后台校验中，实时采集不受影响。' : failed ? '原文件已保留，请查看系统日志。' : '完整或部分保全的捕获将显示在这里。'}</span></div> : <>
      <div className="tr-preview">
        <strong>{selected.reason} · {selected.isComplete ? '完整' : '部分保全'}</strong>
        <div>{source(selected)} · {formatTime(selected.triggeredAt)}</div>
        <div>触发前{selected.preTriggerComplete ? '完整' : '不足'} · 触发后{selected.postTriggerComplete ? '完整' : '不足'}
          {selected.configuration && ` · 窗口 ${selected.configuration.preTriggerSeconds} / ${selected.configuration.postTriggerSeconds} s`}</div>
        {(!selected.isComplete || selected.incompleteReason) && <div className="tr-warning">未完整原因：{selected.incompleteReason || '宿主未提供详细原因'}</div>}
        {context.hostAvailable && !context.isPreview
          ? <SamplePreview key={`${selected.id}:${selected.sampleCount}:${!!readBlock}`} capture={selected} readBlock={readBlock} />
          : <p>需连接宿主并退出本地预览后读取样本。</p>}
        <div className="tr-save-row">
          <span>{selected.sampleCount.toLocaleString()} 个采样点</span>
          <button className="button button-secondary" disabled={!writable} onClick={() => {
            if (writable) context.runAction('保存捕获 CSV', () => window.pss.saveTriggerCapture(selected.id));
          }}><Save size={14} />保存 CSV</button>
        </div>
        {selected.completedAt != null && <div>结束 · {formatTime(selected.completedAt)}</div>}
        {selected.csvFileName && <div>已保存 · {selected.csvFileName}</div>}
      </div>
      <div className="capture-list" aria-label="历史捕获">
        {captures.map(c => <button type="button" className="capture-row" key={c.id} aria-pressed={c.id === selected.id} onClick={() => select(c.id)}>
          <span className="capture-marker" /><span className="tr-row-info"><strong>{c.reason}</strong>
            <span>{formatTime(c.triggeredAt)} · {source(c)} · {c.sampleCount} 点</span></span>
          <span>{c.isComplete ? '完整' : '部分'}</span>
        </button>)}
      </div>
    </>}
  </article>;
}

function NumberField({ label, value, min, max, step, disabled, change, className = 'trigger-control-field' }: {
  label: string; value: number; min: number; max: number; step: number; disabled: boolean;
  change: (value: number) => void; className?: string;
}) {
  return <label className={className}><span>{label}</span>
    <input type="number" min={min} max={max} step={step} disabled={disabled} value={Number.isFinite(value) ? value : ''}
      onChange={event => change(clamp(event.currentTarget.valueAsNumber, min, max))} />
  </label>;
}

function RuleEditor({ draft, locked, update }: { draft: TriggerConfig; locked: boolean; update: (config: TriggerConfig) => void }) {
  const patch = (changes: Partial<TriggerConfig>) => { if (!locked) update({ ...draft, ...changes }); };
  return <>
    <div className="trigger-form-grid">
      <div className="form-field"><span>匹配模式</span><Dropdown ariaLabel="匹配模式" disabled={locked} value={draft.matchMode}
        options={[{ value: 'All', label: '满足全部条件' }, { value: 'Any', label: '满足任一条件' }]}
        onChange={value => patch({ matchMode: value as TriggerConfig['matchMode'] })} /></div>
      <div className="tr-options">
        <label><input type="checkbox" disabled={locked} checked={draft.singleShot} onChange={e => patch({ singleShot: e.target.checked })} />单次捕获</label>
        <label><input type="checkbox" disabled={locked} checked={draft.autoSave} onChange={e => patch({ autoSave: e.target.checked })} />完成后自动保存</label>
      </div>
      <NumberField className="form-field" label="触发前（0–300 s）" min={0} max={300} step={1} disabled={locked}
        value={draft.preTriggerSeconds} change={preTriggerSeconds => patch({ preTriggerSeconds })} />
      <NumberField className="form-field" label="触发后（0–120 s）" min={0} max={120} step={1} disabled={locked}
        value={draft.postTriggerSeconds} change={postTriggerSeconds => patch({ postTriggerSeconds })} />
    </div>
    {draft.conditions.map((c, index) => {
      const change = (fields: Partial<TriggerCondition>) => patch({ conditions: draft.conditions.map((item, i) => i === index ? editCondition(item, fields) : item) });
      const { min, max, step, unit } = signals[c.signal];
      const bounds = { min, max, step, disabled: locked };
      return <div className="sequence-step-row trigger-condition-row" key={index}>
        <span className="step-index">{String(index + 1).padStart(2, '0')}</span>
        <div className="step-fields">
          <div className="step-values trigger-select-values">
            <div className="trigger-control-field"><span>监测项目</span>
              <Dropdown ariaLabel={`条件 ${index + 1} 的监测项目`} size="compact" disabled={locked} value={c.signal} options={signalOptions}
                onChange={value => change({ signal: value as TriggerSignal })} /></div>
            <div className="trigger-control-field"><span>比较方式</span>
              <Dropdown ariaLabel={`条件 ${index + 1} 的比较方式`} size="compact" disabled={locked} value={c.comparison} options={comparisonOptions(c.signal)}
                onChange={value => change({ comparison: value as TriggerComparison })} /></div>
          </div>
          <div className="step-values trigger-number-values">
            <NumberField {...bounds} label={`阈值（${unit}）`} value={c.threshold} change={threshold => change({ threshold })} />
            {isRange(c.comparison) && <NumberField {...bounds} label={`范围上限（${unit}）`} value={c.upperThreshold} change={upperThreshold => change({ upperThreshold })} />}
            <NumberField label="持续时间（ms）" min={0} max={600000} step={1} disabled={locked || !allowsDuration(c)}
              value={c.durationMilliseconds} change={durationMilliseconds => change({ durationMilliseconds })} />
          </div>
          <p className="trigger-condition-help">阈值 {min} 至 {max} {unit} · {allowsDuration(c) ? '保持 0–600000 ms' : '瞬时条件，保持时间固定为 0 ms'}</p>
        </div>
        <label><input type="checkbox" disabled={locked} checked={c.enabled} onChange={e => change({ enabled: e.target.checked })} />启用</label>
        <button className="icon-button" disabled={locked || draft.conditions.length <= 1} aria-label={`删除条件 ${index + 1}`}
          onClick={() => patch({ conditions: draft.conditions.filter((_, i) => i !== index) })}><X size={14} /></button>
      </div>;
    })}
    <button className="button button-secondary tr-add" disabled={locked || draft.conditions.length >= 8} onClick={() => patch({ conditions: [...draft.conditions,
      { signal: 'Voltage', comparison: 'GreaterThan', threshold: 12, upperThreshold: 0, durationMilliseconds: 0, enabled: true },
    ] })}><Plus size={14} />添加条件</button>
  </>;
}

export function TriggerPage({ context }: { context: PageContext }) {
  const { triggerConfig: saved, triggerStatus: status, state } = context.snapshot;
  // Null follows host updates. Keep edits across polling, unrelated saves and failed writes;
  // only discard the overlay when the actual rule readback agrees or the user resets it.
  const [overlay, setOverlay] = useState<{ visit: object; rules: TriggerConfig } | null>(null);
  const edits = overlay?.rules;
  const draft = edits ?? saved;
  const dirty = !!edits && (!saved || !sameRules(edits, saved));
  const carriedDraft = dirty && overlay?.visit !== context.visit;
  useEffect(() => { if (edits && !dirty) setOverlay(null); }, [edits, dirty]);
  const validation = draft && ruleError(draft);
  const active = !!(status?.isArmed || status?.isCapturing);
  const writable = !!status && context.hostAvailable && !context.isPreview && !context.loading && !context.error && context.busyAction === null;
  const locked = !writable || active || !saved;
  const update = (rules: TriggerConfig) => {
    if (!locked) setOverlay({ visit: context.visit, rules });
  };
  const canArm = !locked && status.canArm && !dirty && !validation && !state?.isReplaying && state?.sourceKind !== 'replay';
  const canToggle = active ? writable : canArm;
  const progress = clamp(status?.progress ?? 0, 0, 1) || 0;
  const toggle = () => {
    if (canToggle) context.runAction(active ? '解除布防' : '启用触发', () => window.pss.armTrigger(!active));
  };
  const canSave = !locked && dirty && !validation;
  const save = () => {
    if (canSave && draft) context.runAction('保存触发规则', () => window.pss.saveTriggerConfig(draft));
  };
  return <div className="page-view subpage-view trigger-page">
    <div className="page-heading subpage-heading"><div><h1>触发</h1><p>配置触发条件，检查事件前后的实测波形。仅观察遥测，不改变设备输出。</p></div></div>
    {context.error ? <div className="inline-alert alert-error" role="alert"><AlertCircle size={16} /><span>{context.error}</span>
      <button className="text-button" onClick={context.refresh}>重试</button></div>
      : context.loading && <div className="page-loading-note"><span className="loading-pip" /> 正在读取宿主数据…</div>}
    <section className="trigger-overview-grid">
      <article className="panel glass-panel trigger-state-card">
        <div className="panel-heading">
          <div className="section-title-row"><div className="section-title-icon"><ScanLine size={15} /></div><h2>采集状态</h2></div>
          <span className={`trigger-state-pill ${active ? 'is-armed' : ''}`}><i />{status ? statusLabels[status.status.toLowerCase()] ?? status.status : '未知'}</span>
        </div>
        <div className="trigger-state-body">
          <div className={`trigger-visual ${active ? 'trigger-visual-armed' : ''}`}><ScanLine size={29} strokeWidth={1.5} /></div>
          <div><strong>{!status ? '状态未知' : status.isCapturing ? '正在采集' : active ? '等待触发事件' : '未布防'} · {Math.round(progress * 100)}%</strong>
            <progress aria-label="触发采集进度" value={progress} max={1} /></div>
        </div>
        {status?.saveError && <p role="alert" className="tr-warning">{status.saveError}</p>}
        <div className="trigger-state-footer">
          <span><LockKeyhole size={13} />{context.isPreview || !context.hostAvailable ? '仅查看' : active ? '监听期间规则已锁定'
            : dirty ? '请先保存规则或还原草稿' : canArm ? '实时遥测已就绪' : '需要有效规则与实时会话'}</span>
          <button className="button button-secondary" disabled={!canToggle} onClick={toggle}>{active ? '解除布防' : '启用触发'}</button>
        </div>
      </article>
      <article className="panel glass-panel trigger-summary-card">
        <div className="section-title-row"><div className="section-title-icon"><Layers3 size={15} /></div><h2>宿主当前规则</h2></div>
        {saved ? <div className="trigger-summary-grid">
          <div><span>模式</span><strong>{saved.matchMode === 'All' ? '全部' : '任一'} · {saved.singleShot ? '单次' : '连续'}</strong></div>
          <div><span>启用条件 / 总数</span><strong>{saved.conditions.filter(c => c.enabled).length} / {saved.conditions.length}</strong></div>
          <div><span>触发前</span><strong>{saved.preTriggerSeconds} 秒</strong></div>
          <div><span>触发后</span><strong>{saved.postTriggerSeconds} 秒</strong></div>
        </div> : <div className="empty-state"><strong>暂无宿主配置</strong></div>}
      </article>
    </section>
    <section className="trigger-content-grid">
      <article className="panel trigger-editor-panel">
        <div className="panel-heading">
          <div className="section-title-row"><div className="section-title-icon"><Settings2 size={15} /></div><h2>采集规则集</h2></div>
          <span className="draft-badge">{dirty ? '未保存' : locked ? '已锁定' : '已同步'}</span>
        </div>
        {draft ? <>
          <RuleEditor draft={draft} locked={locked} update={update} />
          {carriedDraft && saved && status && <p role="status" className="tr-warning">已沿用上一会话的草稿。保存后将更新当前宿主规则，不会自动布防。</p>}
          {validation && <p role="alert" className="tr-warning">{validation}</p>}
          <div className="form-footer">
            <button className="button button-secondary" disabled={locked || !dirty} onClick={() => setOverlay(null)}>还原草稿</button>
            <span>{dirty ? '保存并同步后方可布防' : '最多 8 项条件'}</span>
            <button className="button button-primary" disabled={!canSave} onClick={save}><Save size={14} />保存规则</button>
          </div>
        </> : <div className="empty-state"><strong>等待宿主上报规则</strong></div>}
      </article>
      <Archive context={context} writable={writable && context.pageReady?.captures !== false} />
    </section>
  </div>;
}
