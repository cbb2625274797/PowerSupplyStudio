import { useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { PageContext } from '../pageTypes';
import type { ProtectionState } from '@shared/pss';

const limits = [
  { key: 'ovpMillivolts', code: 'OVP', label: '过压', unit: 'V', min: 0.1, max: 36, decimals: 3, hwMin: 0, hwMax: 30 },
  { key: 'ocpMilliamps', code: 'OCP', label: '过流', unit: 'A', min: 0.001, max: 10, decimals: 3, hwMin: 0, hwMax: 10 },
  { key: 'overpowerDeciwatts', code: 'OPP', label: '过功率', unit: 'W', min: 10, max: 215, decimals: 1, hwMin: 10, hwMax: 215 },
  { key: 'overheatCelsius', code: 'OTP', label: '过温', unit: '°C', min: 50, max: 80, decimals: 0, hwMin: 50, hwMax: 80 },
] as const;
type Limit = typeof limits[number];
type Props = { context: PageContext; fallback?: ProtectionState | null; note: string; writeLocked: boolean };

function parseLimit(text: string, field: Limit, simulated = false) {
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > field.decimals) return null;
  const scale = 10 ** field.decimals;
  const raw = Number(whole) * scale + Number(fraction.padEnd(field.decimals, '0'));
  const min = (simulated ? field.min : field.hwMin) * scale;
  const max = (simulated ? field.max : field.hwMax) * scale;
  return raw >= min && raw <= max ? raw : null;
}

export function DashboardProtection({ context, fallback, note, writeLocked }: Props) {
  const dp = context.dp200;
  const state = context.snapshot.state;
  const simulated = state?.sourceKind === 'simulation' && !context.isPreview;
  const group = dp.active;
  const system = dp.system?.settings;
  const [draft, setDraft] = useState<{ field: Limit; text: string } | null>(null);
  const [savingSim, setSavingSim] = useState(false);
  const submitting = useRef(false);
  const live = !writeLocked && !!dp.session && dp.session === state?.sessionId && state.sourceKind === 'hardware'
    && !context.isPreview && !state.isReplaying && context.hostAvailable;
  const simEditable = !writeLocked && simulated && !context.isPreview && !state?.isReplaying && context.hostAvailable
    && !state?.fault?.active && !state?.isAutomationRunning;
  const busy = dp.saving || dp.reading || context.busyAction !== null || savingSim;
  const simProt = state?.protections;
  const values = {
    ovpMillivolts: simulated ? (simProt?.ovpV != null ? Math.round(simProt.ovpV * 1000) : undefined) : group?.ovpMillivolts,
    ocpMilliamps: simulated ? (simProt?.ocpA != null ? Math.round(simProt.ocpA * 1000) : undefined) : group?.ocpMilliamps,
    overpowerDeciwatts: simulated ? (simProt?.oppW != null ? Math.round(simProt.oppW * 10) : undefined) : system?.overpowerDeciwatts,
    overheatCelsius: simulated ? (simProt?.otpC != null ? simProt.otpC : undefined) : system?.overheatCelsius,
  };
  const preview = [fallback?.ovpV, fallback?.ocpA, fallback?.oppW, fallback?.otpC];
  const field = draft?.field;
  const raw = draft ? parseLimit(draft.text, draft.field, simulated) : null;
  const changed = field && raw !== values[field.key];
  const blocked = state?.fault?.active ? '设备故障，不能保存' : live && state?.outputEnabled === true ? '关闭输出后才能保存'
    : live && !dp.canSaveOffline ? '等待设备就绪' : simulated && state?.isAutomationRunning ? '自动化运行中不可修改' : '';
  const isEditableField = (f: Limit) => live || (simEditable && f.key !== 'overheatCelsius');
  const canSubmit = !!field && isEditableField(field) && !busy && !blocked && !!changed && raw !== null;

  async function saveSim(f: Limit, valueRaw: number) {
    const sessionId = state?.sessionId;
    const p = simProt;
    if (!sessionId || !p || p.ovpV == null || p.ocpA == null || p.oppW == null) return false;
    let ovp = p.ovpV, ocp = p.ocpA, opp = p.oppW;
    if (f.key === 'ovpMillivolts') ovp = valueRaw / 1000;
    else if (f.key === 'ocpMilliamps') ocp = valueRaw / 1000;
    else if (f.key === 'overpowerDeciwatts') opp = valueRaw / 10;
    const result = await window.pss.setSimulationLimits(sessionId, ovp, ocp, opp);
    return !!result.ok;
  }

  async function save() {
    if (!field || !canSubmit || raw === null || submitting.current) return;
    submitting.current = true;
    try {
      const key = field.key;
      if (simulated) {
        setSavingSim(true);
        try {
          const ok = await saveSim(field, raw);
          if (!ok) context.notify?.('仿真保护限值保存未确认，请核对状态。');
        } finally { setSavingSim(false); }
      } else if (key === 'ovpMillivolts' || key === 'ocpMilliamps') {
        if (group && dp.presets?.activeIndex === group.index) await dp.save({ index: group.index, group: { [key]: raw } });
      } else {
        await dp.save({ settings: { [key]: raw } });
      }
    } catch (err) {
      context.notify?.(err instanceof Error ? err.message : '保护限值保存失败');
    } finally {
      submitting.current = false;
      setDraft(null);
    }
  }

  return <>
    <div className="protection-list">
      {limits.map((item, index) => {
        const value = values[item.key];
        const current = writeLocked ? null : value == null ? (simulated ? undefined : preview[index]) : value / 10 ** item.decimals;
        const formatted = current == null ? '--' : current.toFixed(item.decimals);
        const editing = field === item;
        const minShow = simulated ? item.min : item.hwMin;
        const range = `${minShow}–${item.hwMax} ${item.unit} · ${item.decimals ? `最多 ${item.decimals} 位小数` : '整数'}`;
        const showInput = isEditableField(item) && value != null;
        return <div key={item.key}>
          <span>{item.code} <small>{item.label}</small></span>
          {showInput ? <label className="limit-value" data-editing={editing}>
            <input type="text" inputMode={item.decimals ? 'decimal' : 'numeric'} maxLength={12}
              aria-label={`${item.code} ${item.label}（${item.unit}）`} title={`点击编辑 · ${range}`}
              aria-invalid={editing && raw === null} readOnly={!!state?.fault?.active}
              disabled={busy || (!!field && !editing)}
              value={editing ? draft!.text : formatted} onFocus={event => event.currentTarget.select()}
              onChange={event => setDraft({ field: item, text: event.target.value })}
              onKeyDown={event => {
                if (!editing || event.repeat || event.nativeEvent.isComposing) return;
                if (event.key === 'Escape') setDraft(null);
                if (event.key === 'Enter') { event.preventDefault(); void save(); }
              }} />
            <em>{item.unit}</em>
          </label> : <strong>{formatted} <em>{item.unit}</em></strong>}
        </div>;
      })}
    </div>
    {field && isEditableField(field) ? <div className="protection-footer limit-actions">
      <span role="status" data-invalid={raw === null}>
        {field.code} · {(simulated ? field.min : field.hwMin)}–{field.hwMax} {field.unit}
        {raw === 0 ? ' · 0 不代表关闭保护' : ''}{blocked ? ` · ${blocked}` : ` · Enter 保存`}
      </span>
      <button type="button" className="button button-quiet button-small" disabled={busy} onClick={() => setDraft(null)}>取消</button>
      <button type="button" className="button button-primary button-small" disabled={!canSubmit} onClick={save}>{(dp.saving || savingSim) ? '确认中' : `保存 ${field.code}`}</button>
    </div> : <div className="protection-footer">
      <span role="status">{(live || simulated) && !writeLocked ? (dp.message || (simulated ? '仿真限值可直接输入修改' : note)) : note}</span>
      {live && dp.session && <button className="icon-button" aria-label="重新读取保护限值" title="重新读取保护限值" disabled={!dp.canRead} onClick={() => void dp.read()}><RefreshCw size={15} /></button>}
    </div>}
  </>;
}
