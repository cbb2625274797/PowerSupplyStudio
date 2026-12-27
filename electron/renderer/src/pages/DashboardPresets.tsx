import { useRef, useState } from 'react';
import { Pencil } from 'lucide-react';
import type { OutputSetpoint, Preset } from '@shared/pss';
import type { PageContext } from '../pageTypes';

interface Props {
  context: PageContext;
  locked: boolean;
  saveLocked: boolean;
  powerLimited: boolean;
  submit: (target: OutputSetpoint) => void;
}

interface Draft {
  original: Preset;
  name: string;
  voltage: string;
  current: string;
  enabled: boolean;
}

export function validSetpoint({ voltageV, currentLimitA }: OutputSetpoint) {
  return Number.isFinite(voltageV) && voltageV >= 0 && voltageV <= 30 && Number(voltageV.toFixed(3)) === voltageV
    && Number.isFinite(currentLimitA) && currentLimitA >= 0 && currentLimitA <= 10 && Number(currentLimitA.toFixed(3)) === currentLimitA;
}

function parseDraft(draft: Draft): Preset | null {
  const name = draft.name.trim();
  const voltage = Number(draft.voltage);
  const current = Number(draft.current);
  if (!name || draft.name.length > 64 || !draft.voltage.trim() || !draft.current.trim()
    || !validSetpoint({ voltageV: voltage, currentLimitA: current })) return null;
  return { index: draft.original.index, name, voltage, current, enabled: draft.enabled };
}

function samePreset(a: Preset, b: Preset | undefined) {
  return a.index === b?.index && a.name === b.name && a.enabled === b.enabled
    && a.voltage === b.voltage && a.current === b.current;
}

export function DashboardPresets({ context, locked, saveLocked, powerLimited, submit }: Props) {
  const { snapshot, hostAvailable, isPreview, runAction } = context;
  const [draft, setDraft] = useState<Draft | null>(null);
  const saving = useRef(false);
  // WPF labels the local slots 1–10, but their persisted indices are 0–9.
  const slots = Array.from({ length: 10 }, (_, index) => snapshot.settings?.presets.find(item => item.index === index));
  const next = draft && parseDraft(draft);
  const stale = draft && !samePreset(draft.original, slots[draft.original.index]);
  // Keep displayed values and draft while refreshing, but never apply a
  // cached local preset to a live supply before its settings read succeeds.
  const ready = context.pageReady.settings;
  const readOnly = !ready || isPreview || !hostAvailable || saveLocked;
  const canSave = !readOnly && !stale && !!next && !!draft && !samePreset(next, draft.original);
  const save = () => {
    if (!canSave || !next || saving.current) return;
    runAction(`保存本地预设 ${next.index + 1}`, async () => {
      saving.current = true;
      try {
        const result = await window.pss.saveLocalPreset(next);
        if (result.ok) setDraft(null);
        return result;
      } finally {
        saving.current = false;
      }
    });
  };

  return (
    <section className="panel local-presets" aria-label="本地快捷预设">
      <div className="local-presets-heading">
        <h2>本地快捷预设</h2>
        <span>独立于硬件 M0–M9 · 保存仅更新本地设置，应用只改电压和电流，不切换输出。</span>
        <strong>{isPreview ? '仅预览 · 不保存' : !hostAvailable ? '宿主离线' : !ready ? '预设待确认' : locked ? '应用已锁定' : '点击预设应用'}</strong>
      </div>
      <div className="local-preset-grid">
        {slots.map((preset, index) => {
          const number = String(index + 1).padStart(2, '0');
          if (!preset) return <div key={index} className="local-slot missing">{number} · 未读取</div>;
          const target = { voltageV: preset.voltage, currentLimitA: preset.current };
          const valid = validSetpoint(target);
          const reason = !valid ? '设定无效' : !preset.enabled ? '未启用'
            : powerLimited && preset.voltage * preset.current > 200 ? '超过 200 W' : '';
          const disabled = !ready || locked || !!draft || !!reason;
          return (
            <div key={index} className="local-slot" data-editing={draft?.original.index === index}>
              <button type="button" disabled={disabled} className="local-apply" aria-label={`应用本地预设 ${number} ${preset.name}`}
                title={reason || preset.name} onClick={() => { if (!disabled) submit(target); }}>
                <span><b>{number}</b>{preset.name}</span>
                <small>{reason || `${preset.voltage.toFixed(3)} V · ${preset.current.toFixed(3)} A`}</small>
              </button>
              <button type="button" className="icon-button" title="编辑本地预设" aria-label={`编辑本地预设 ${number}`}
                disabled={readOnly || !!draft} onClick={() => !readOnly && !draft && setDraft({ original: preset, name: preset.name,
                  voltage: String(preset.voltage), current: String(preset.current), enabled: preset.enabled })}>
                <Pencil size={14} />
              </button>
            </div>
          );
        })}
      </div>
      {draft && (
        <div className="local-editor">
          <label>本地 {draft.original.index + 1} · 名称<input aria-label="预设名称" maxLength={64} value={draft.name} disabled={readOnly}
            onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
          <label>电压 V<input aria-label="预设电压" type="number" min="0" max="30" step="0.001" value={draft.voltage} disabled={readOnly}
            onChange={event => setDraft({ ...draft, voltage: event.target.value })} /></label>
          <label>电流 A<input aria-label="预设电流" type="number" min="0" max="10" step="0.001" value={draft.current} disabled={readOnly}
            onChange={event => setDraft({ ...draft, current: event.target.value })} /></label>
          <label><input aria-label="启用本地预设" type="checkbox" checked={draft.enabled} disabled={readOnly}
            onChange={event => setDraft({ ...draft, enabled: event.target.checked })} />启用</label>
          <button className="button button-small button-secondary" disabled={!canSave} onClick={save}>保存本地预设</button>
          <button className="text-button" disabled={saving.current} onClick={() => setDraft(null)}>取消</button>
          {(stale || !next) && <span role="alert">{stale ? '预设已变更，请取消后重新编辑。' : '名称不能为空，电压 0–30 V，电流 0–10 A，最多三位小数。'}</span>}
        </div>
      )}
    </section>
  );
}
