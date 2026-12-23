import { memo, useRef, useState, type DragEvent } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, GripVertical, Plus, Trash2 } from 'lucide-react';
import { duplicate, move, sequenceDraft, defaults, stepDraft, type Drafts, type Group, type Position, type Step } from './model';

export function Input({ label, value, change, optional = false, integer = false }: {
  label: string; value: string; change: (value: string) => void; optional?: boolean; integer?: boolean;
}) {
  return <label>{label}<input inputMode={integer ? 'numeric' : 'decimal'} value={value} maxLength={48}
    placeholder={optional ? '保持' : '必填'} onChange={e => change(e.target.value)} /></label>;
}
const output = (s: Step) => s.output === null ? '保持' : s.output ? '开启' : '关闭';
const summary = (s: Step) => `V ${s.voltage.trim() || '保持'} · A ${s.current.trim() || '保持'} · 输出${output(s)} · ${s.dwellSeconds || '—'} s`;

export const SequenceEditor = memo(function SequenceEditor({ value, change, locked }: {
  value: Drafts['sequence']; change: (next: Drafts['sequence']) => void; locked: boolean;
}) {
  const { groups } = value;
  const [folded, setFolded] = useState<Set<number>>(() => new Set());
  const drag = useRef<Position | null>(null);
  const update = (next: Group[]) => { if (!locked && next !== groups) change({ ...value, groups: next }); };
  const groupAt = (i: number, patch: Partial<Group>) => update(groups.map((g, n) => n === i ? { ...g, ...patch } : g));
  const stepAt = (i: number, j: number, patch: Partial<Step>) => groupAt(i, {
    steps: groups[i].steps.map((s, n) => n === j ? { ...s, ...patch } : s),
  });
  function toggle(id: number) {
    const next = new Set(folded);
    if (next.has(id)) next.delete(id); else next.add(id);
    setFolded(next);
  }
  function target(to: Position) {
    return {
      onDragOver(e: DragEvent) {
        if (locked || !drag.current) return;
        e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move';
      },
      onDrop(e: DragEvent) {
        e.preventDefault(); e.stopPropagation();
        if (!locked && drag.current) update(move(groups, drag.current, to));
        drag.current = null;
      },
    };
  }
  function heading(item: Group | Step, pos: Position, caption: string) {
    const { group: i, step: j } = pos;
    const name = j === undefined ? `第 ${i + 1} 组` : `第 ${i + 1} 组第 ${j + 1} 步`;
    const closed = folded.has(item.id);
    const shift = (d: number) => update(move(groups, pos, j === undefined ? { group: i + d } : { group: i, step: j + d }));
    const action = (copy: boolean) => {
      if (j === undefined) update(copy ? duplicate(groups, i) : groups.filter(g => g !== item));
      else groupAt(i, { steps: copy ? duplicate(groups[i].steps, j) : groups[i].steps.filter(s => s !== item) });
    };
    return <div className="au-row au-head" {...target(pos)}>
      <span className="au-grip" title="拖动排序；步骤可拖至其他组头" draggable={!locked} onDragStart={e => {
        if (locked) return e.preventDefault();
        drag.current = pos; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-pss-row', 'move');
      }} onDragEnd={() => { drag.current = null; }}><GripVertical size={16} /></span>
      <button aria-label={`${closed ? '展开' : '折叠'}${name}`} aria-expanded={!closed} onClick={() => toggle(item.id)}>
        {closed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}{j === undefined ? `组 ${i + 1}` : `${i + 1}.${j + 1}`}</button>
      <input aria-label={name + '名称'} value={item.name} maxLength={64} placeholder="名称" onChange={e => {
        const patch = { name: e.target.value };
        if (j === undefined) groupAt(i, patch); else stepAt(i, j, patch);
      }} />
      {(closed || j === undefined) && <small title={caption}>{caption}</small>}
      <div className="au-row au-tools">
        <button title="上移" aria-label={`上移${name}`} disabled={(j ?? i) === 0} onClick={() => shift(-1)}><ArrowUp /></button>
        <button title="下移" aria-label={`下移${name}`} disabled={j === undefined ? i === groups.length - 1 : j === groups[i].steps.length - 1} onClick={() => shift(1)}><ArrowDown /></button>
        <button title="复制" aria-label={`复制${name}`} onClick={() => action(true)}><Copy /></button>
        <button title="删除" aria-label={`删除${name}`} onClick={() => action(false)}><Trash2 /></button>
      </div>
    </div>;
  }
  return <>
    <div className="au-row au-options">
      <button onClick={() => update([...groups, ...sequenceDraft(defaults.sequence).groups])}><Plus />分组</button>
      <button onClick={() => setFolded(new Set(groups.map(g => g.id)))}>全部折叠</button>
      <button onClick={() => setFolded(new Set())}>全部展开</button>
      <label className="au-row"><input type="checkbox" checked={value.loop} onChange={e => change({ ...value, loop: e.target.checked })} />组间循环</label>
      <Input integer label={value.loop ? '总轮数' : '总轮数（未启用）'} value={value.loopCount} change={loopCount => change({ ...value, loopCount })} />
    </div>
    <small>每组先按组内次数运行，再按顺序运行下一组。电压、电流留空保持；拖动左侧手柄排序，拖至组头可跨组追加。</small>
    {groups.map((g, i) => <section key={g.id} className="au-group">
      {heading(g, { group: i }, `${g.steps.length} 步 × ${g.repeatCount || '—'} 次`)}
      {!folded.has(g.id) && <>
        <div className="au-row au-options">
          <Input integer label="组内循环" value={g.repeatCount} change={repeatCount => groupAt(i, { repeatCount })} />
          <button onClick={() => groupAt(i, { steps: [...g.steps, stepDraft()] })}><Plus />步骤</button>
        </div>
        {g.steps.map((s, j) => <div key={s.id} className="au-step" {...target({ group: i, step: j })}>
          {heading(s, { group: i, step: j }, summary(s))}
          {!folded.has(s.id) && <div className="au-fields">
            <Input optional label="电压 V" value={s.voltage} change={voltage => stepAt(i, j, { voltage })} />
            <Input optional label="电流 A" value={s.current} change={current => stepAt(i, j, { current })} />
            <label>输出<select value={String(s.output)} onChange={e => stepAt(i, j, { output: e.target.value === 'null' ? null : e.target.value === 'true' })}>
              <option value="null">保持</option><option value="true">开启</option><option value="false">关闭</option></select></label>
            <Input label="停留 s" value={s.dwellSeconds} change={dwellSeconds => stepAt(i, j, { dwellSeconds })} />
          </div>}
        </div>)}
      </>}
    </section>)}
  </>;
});
