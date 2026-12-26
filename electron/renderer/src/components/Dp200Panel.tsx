import { useState } from 'react';
import { RefreshCw, Settings2, ShieldCheck, Volume2 } from 'lucide-react';
import type { AppState, Dp200Group, Dp200Settings } from '@shared/pss';
import type { Dp200Config } from '../useDp200Config';
import '../styles/dp200.css';

const volume = ['关闭', '低', '中', '高'];
const screen = ['不暗屏', '30 秒', '1 分钟', '5 分钟', '10 分钟', '30 分钟', '60 分钟'];
const tabs = ['显示与声音', '保护与预设', '开机与面板'];
const fields = [
  ['ovpMillivolts', '过压 OVP', 'V', 30], ['ocpMilliamps', '过流 OCP', 'A', 10],
  ['setMillivolts', '预设电压', 'V', 30], ['setMilliamps', '预设电流', 'A', 10],
] as const;

function scaled(text: string, min: number, max: number, factor: number) {
  const value = Number(text);
  const raw = Math.round(value * factor);
  return text.trim() !== '' && value >= min && value <= max && raw / factor === value ? raw : null;
}

function Display({ settings, config }: { settings: Dp200Settings; config: Dp200Config }) {
  const [patch, setPatch] = useState<Partial<Dp200Settings>>({});
  const draft = { ...settings, ...patch };
  const update = (key: 'backlightLevel' | 'screenOffLevel' | 'volumeLevel', value: number) => {
    const next = { ...patch, [key]: value };
    if (value === settings[key]) delete next[key];
    setPatch(next);
  };
  const dirty = !!Object.keys(patch).length;
  return <>
    <div className="dp-fields dp-display">
      <div><span><Volume2 size={16} />按键音量</span>
        <div className="dp-switch" role="group" aria-label="按键音量">{volume.map((label, level) =>
          <button key={label} disabled={!config.canSave} aria-pressed={level === draft.volumeLevel} onClick={() => update('volumeLevel', level)}>{label}</button>)}</div>
      </div>
      <label><span>背光亮度 <b>{draft.backlightLevel * 5}%</b></span>
        <input type="range" min={2} max={20} step={1} aria-label="背光亮度" aria-valuetext={`${draft.backlightLevel * 5}%`} value={draft.backlightLevel} disabled={!config.canSave} onChange={e => update('backlightLevel', Number(e.target.value))} />
      </label>
      <label><span>自动暗屏</span><select value={draft.screenOffLevel} disabled={!config.canSave} onChange={e => update('screenOffLevel', Number(e.target.value))}>
        {screen.map((label, i) => <option key={label} value={i}>{label}</option>)}
      </select></label>
    </div>
    <div className="dp-actions"><small>调节的是设备按键音，不影响电脑音量。</small>
      <button className="button button-quiet" disabled={!dirty || config.saving} onClick={() => setPatch({})}>还原</button>
      <button className="button button-primary" disabled={!dirty || !config.canSave} onClick={() => void config.save({ settings: patch })}>保存显示与声音</button>
    </div>
  </>;
}

function SystemProtection({ settings, config }: { settings: Dp200Settings; config: Dp200Config }) {
  const [power, setPower] = useState(String(settings.overpowerDeciwatts / 10));
  const [heat, setHeat] = useState(String(settings.overheatCelsius));
  const [reverse, setReverse] = useState(settings.reverseProtectionEnabled);
  const opp = scaled(power, 10, 215, 10), otp = scaled(heat, 50, 80, 1);
  const patch: Partial<Dp200Settings> = {};
  if (opp != null && opp !== settings.overpowerDeciwatts) patch.overpowerDeciwatts = opp;
  if (otp != null && otp !== settings.overheatCelsius) patch.overheatCelsius = otp;
  if (reverse !== settings.reverseProtectionEnabled) patch.reverseProtectionEnabled = reverse;
  return <div className="dp-fields dp-system">
    <label><span>过功率 OPP · W</span><input type="number" min={10} max={215} step={0.1} value={power} disabled={!config.canSaveOffline} aria-invalid={opp == null} onChange={e => setPower(e.target.value)} /></label>
    <label><span>过温 OTP · °C</span><input type="number" min={50} max={80} step={1} value={heat} disabled={!config.canSaveOffline} aria-invalid={otp == null} onChange={e => setHeat(e.target.value)} /></label>
    <label className="dp-check"><input type="checkbox" checked={reverse} disabled={!config.canSaveOffline} onChange={e => setReverse(e.target.checked)} />反接保护</label>
    <button className="button button-secondary" disabled={!config.canSaveOffline || !Object.keys(patch).length || otp == null || opp == null} onClick={() => void config.save({ settings: patch })}>保存系统保护</button>
  </div>;
}

function Presets({ config }: { config: Dp200Config }) {
  const { activeIndex, groups } = config.presets!;
  const [index, select] = useState(activeIndex ?? 0);
  const [drafts, setDrafts] = useState<Record<number, Partial<Record<keyof Dp200Group, string>>>>({});
  const group = groups.find(g => g.index === index)!;
  const draft = drafts[index] ?? {};
  const patch: Partial<Omit<Dp200Group, 'index'>> = {};
  const locked = activeIndex == null || index === activeIndex;
  const inputs = fields.map(([key, label, unit, max]) => {
    const value = draft[key] ?? (group[key] / 1000).toFixed(3);
    const raw = scaled(value, 0, max, 1000);
    // Existing OVP can read back as high as 30.5 V. Never clamp an untouched device value.
    const changed = draft[key] != null && Number(value) !== group[key] / 1000;
    const invalid = (changed || value === '') && raw == null;
    if (changed && raw != null) patch[key] = raw;
    return { key, label, unit, max, value, invalid, disabled: !config.canSaveOffline || (locked && key.startsWith('set')) };
  });
  return <div className="dp-groups">
    <div className="dp-switch" role="group" aria-label="浏览设备预设">{groups.map(g =>
      <button key={g.index} aria-pressed={index === g.index} disabled={config.saving} onClick={() => select(g.index)}>M{g.index}{g.index === activeIndex && <i />}</button>)}</div>
    <div className="dp-fields">{inputs.map(({ key, label, unit, max, value, invalid, disabled }) =>
      <label key={key}><span>{label} · {unit}</span><input disabled={disabled} type="number" min={0} max={max} step={0.001} value={value} aria-invalid={invalid}
        onChange={e => setDrafts({ ...drafts, [index]: { ...draft, [key]: e.target.value } })} /></label>)}</div>
    <div className="dp-actions"><small>{activeIndex == null ? '当前组未知' : `当前 M${activeIndex}`} · {locked ? '预设电压、电流只读' : '浏览和保存不会切换输出组'}</small>
      <button className="button button-quiet" disabled={!Object.keys(draft).length || config.saving} onClick={() => setDrafts({ ...drafts, [index]: {} })}>还原本组</button>
      {typeof config.selectPreset === 'function' && <button className="button button-secondary"
        disabled={!config.canSaveOffline || index === activeIndex || config.saving}
        title={index === activeIndex ? '该组已是当前组' : '选择并启用该预设组'}
        onClick={() => void config.selectPreset!(index)}>启用 M{index}</button>}
      <button className="button button-primary" disabled={!config.canSaveOffline || !Object.keys(patch).length || inputs.some(field => field.invalid)}
        onClick={async () => { if (await config.save({ index, group: patch })) setDrafts({ ...drafts, [index]: {} }); }}>保存 M{index}</button>
    </div>
  </div>;
}

function DeviceToggle({ config, field, label, detail }: { config: Dp200Config; field: 'autoOutputEnabled' | 'panelLocked'; label: string; detail: string }) {
  const initial = config.system!.settings[field];
  const [value, setValue] = useState(initial);
  return <div className="dp-actions dp-toggle">
    <label className="dp-check"><input type="checkbox" checked={value} disabled={!config.canSaveOffline} onChange={e => setValue(e.target.checked)} />{label}</label>
    <small>{detail}</small><button className="button button-secondary" disabled={!config.canSaveOffline || value === initial} onClick={() => void config.save({ settings: { [field]: value } })}>保存{label}</button>
  </div>;
}

export function Dp200Panel({ config, state }: { config: Dp200Config; state: AppState | null }) {
  const [tab, setTab] = useState(0);
  const { system, presets, saving, reading, failed, session } = config;
  const status = !session ? '连接 DP200 后可用' : reading ? '正在读取设备…' : saving ? '正在等待设备确认…'
    : config.readAt ? `读取于 ${config.readAt}` : failed ? '读取失败' : '等待设备采集';
  return <section className="panel dp-panel" aria-label="DP200 设备设置">
    <div className="panel-heading"><div className="section-title-row"><div className="section-title-icon"><Settings2 size={17} /></div>
      <div><h2>设备设置</h2><span>{status}</span></div></div>
      <button className="button button-secondary button-small" disabled={!config.canRead} title="重新读取设备并还原未保存的草稿" onClick={() => void config.read()}><RefreshCw size={14} />重新读取</button>
    </div>
    {config.message && <p className={failed ? 'dp-error' : 'dp-ok'} role="status">{config.message}</p>}
    {(system || presets) && <>
      <div className="dp-tabs">{tabs.map((text, i) => <button key={text} aria-pressed={tab === i} onClick={() => setTab(i)}>{text}</button>)}</div>
      {(state?.fault?.active || (tab !== 0 && state?.outputEnabled !== false)) && <p className="dp-note"><ShieldCheck size={15} />{state?.fault?.active ? '设备存在故障，设置只读。' : '仅可在输出关闭时修改这些设置。'}</p>}
      {!system && <p className="dp-note">未取得设备系统设置。</p>}
      <div hidden={tab !== 0}>{system && <Display key={system.revision} settings={system.settings} config={config} />}</div>
      <div hidden={tab !== 1}>
        {system && <SystemProtection key={system.revision} settings={system.settings} config={config} />}
        {presets ? <Presets config={config} /> : <p className="dp-note">未取得设备预设。</p>}
      </div>
      <div hidden={tab !== 2}>{system && <>
        <DeviceToggle key={`start-${system.settings.autoOutputEnabled}`} config={config} field="autoOutputEnabled" label="开机自动输出" detail="开启后，下次上电可能直接给负载供电。" />
        <DeviceToggle key={`lock-${system.settings.panelLocked}`} config={config} field="panelLocked" label="面板锁定" detail="锁定后，设备面板按键操作受限。" />
      </>}</div>
    </>}
  </section>;
}
