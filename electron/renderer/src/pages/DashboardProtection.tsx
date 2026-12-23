import { useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { PageContext } from '../pageTypes';
import type { ProtectionState } from '@shared/pss';

const limits = [
  { key: 'ovpMillivolts', code: 'OVP', label: '过压', unit: 'V', min: 0, max: 30, decimals: 3 },
  { key: 'ocpMilliamps', code: 'OCP', label: '过流', unit: 'A', min: 0, max: 10, decimals: 3 },
  { key: 'overpowerDeciwatts', code: 'OPP', label: '过功率', unit: 'W', min: 10, max: 215, decimals: 1 },
  { key: 'overheatCelsius', code: 'OTP', label: '过温', unit: '°C', min: 50, max: 80, decimals: 0 },
] as const;
type Limit = typeof limits[number];
type Props = { context: PageContext; fallback?: ProtectionState | null; note: string };

function parseLimit(text: string, field: Limit) {
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > field.decimals) return null;
  const scale = 10 ** field.decimals;
  const raw = Number(whole) * scale + Number(fraction.padEnd(field.decimals, '0'));
  return raw >= field.min * scale && raw <= field.max * scale ? raw : null;
}

export function DashboardProtection({ context, fallback, note }: Props) {
  const dp = context.dp200;
  const state = context.snapshot.state;
  const group = dp.active;
  const system = dp.system?.settings;
  const [draft, setDraft] = useState<{ field: Limit; text: string } | null>(null);
  const submitting = useRef(false);
  const live = !!dp.session && dp.session === state?.sessionId && state.sourceKind === 'hardware'
    && !context.isPreview && !state.isReplaying && context.hostAvailable;
  const busy = dp.saving || dp.reading || context.busyAction !== null;
  const values = {
    ovpMillivolts: group?.ovpMillivolts, ocpMilliamps: group?.ocpMilliamps,
    overpowerDeciwatts: system?.overpowerDeciwatts, overheatCelsius: system?.overheatCelsius,
  };
  const preview = [fallback?.ovpV, fallback?.ocpA, fallback?.oppW, fallback?.otpC];
  const field = draft?.field;
  const raw = draft ? parseLimit(draft.text, draft.field) : null;
  const changed = field && raw !== values[field.key];
  const blocked = state?.fault?.active ? '设备故障，不能保存' : state?.outputEnabled === true ? '关闭输出后才能保存'
    : !dp.canSaveOffline ? '等待设备就绪' : '';
  const canSubmit = live && !busy && !blocked && changed && raw !== null;

  async function save() {
    if (!field || !canSubmit || raw === null || submitting.current) return;
    submitting.current = true;
    try {
      const key = field.key;
      if (key === 'ovpMillivolts' || key === 'ocpMilliamps') {
        if (group && dp.presets?.activeIndex === group.index) await dp.save({ index: group.index, group: { [key]: raw } });
      } else {
        await dp.save({ settings: { [key]: raw } });
      }
    } finally {
      submitting.current = false;
      setDraft(null);
    }
  }

  return <>
    <div className="protection-list">
      {limits.map((item, index) => {
        const value = values[item.key];
        const current = value == null ? preview[index] : value / 10 ** item.decimals;
        const formatted = current == null ? '--' : current.toFixed(item.decimals);
        const editing = field === item;
        const range = `${item.min}–${item.max} ${item.unit} · ${item.decimals ? `最多 ${item.decimals} 位小数` : '整数'}`;
        return <div key={item.key}>
          <span>{item.code} <small>{item.label}</small></span>
          {live && value != null ? <label className="limit-value" data-editing={editing}>
            <input type="text" inputMode={item.decimals ? 'decimal' : 'numeric'} maxLength={12}
              aria-label={`${item.code} ${item.label}（${item.unit}）`} title={`点击编辑 · ${range}`}
              aria-invalid={editing && raw === null} readOnly={!!state.fault?.active}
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
    {field ? <div className="protection-footer limit-actions">
      <span role="status" data-invalid={raw === null}>
        {field.code} · {field.min}–{field.max} {field.unit} · {field.decimals ? `最多 ${field.decimals} 位小数` : '整数'}
        {raw === 0 && ' · 0 不代表关闭保护'}{blocked && !dp.saving && ` · ${blocked}`}
      </span>
      <button type="button" className="button button-quiet button-small" disabled={dp.saving} onClick={() => setDraft(null)}>取消</button>
      <button type="button" className="button button-primary button-small" disabled={!canSubmit} onClick={save}>{dp.saving ? '确认中' : `保存 ${field.code}`}</button>
    </div> : <div className="protection-footer">
      <span role="status">{dp.message || note}</span>
      {dp.session && <button className="icon-button" aria-label="重新读取保护限值" title="重新读取保护限值" disabled={!dp.canRead} onClick={() => void dp.read()}><RefreshCw size={15} /></button>}
    </div>}
  </>;
}
