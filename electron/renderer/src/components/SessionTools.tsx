import { useState } from 'react';
import { ExternalLink, FlaskConical, Stethoscope } from 'lucide-react';
import type { DesktopTool } from '@shared/pss';
import type { PageContext } from '../pageTypes';
import '../styles/session-tools.css';

type Props = { context: PageContext };

export function ToolButton({ context, tool, children }: Props & { tool: DesktopTool; children: string }) {
  const available = context.hostAvailable && context.snapshot.state?.desktopTools && !context.isPreview;
  return <button type="button" className="button button-secondary button-small" disabled={!available}
    title={available ? '在当前宿主打开独立工具窗口' : '需要支持桌面工具的宿主'}
    onClick={() => void window.pss.openDesktopTool(tool).catch(() => context.notify('工具窗口无法打开，请检查宿主版本与连接。'))}>
    {children}<ExternalLink size={14} />
  </button>;
}

function SimulationLoad({ context }: Props) {
  const state = context.snapshot.state!;
  const id = state.sessionId;
  const [profile, setProfile] = useState(state.simulationLoad?.profile ?? 0);
  const [resistance, setResistance] = useState(String(state.simulationLoad?.ohms ?? 10));
  // Dynamic profiles ignore the draft. The bridge still confirms the stored resistance.
  const ohms = profile === 0 ? Number(resistance) : state.simulationLoad?.ohms;
  const busy = !id || !context.hostAvailable || context.isPreview || !!context.busyAction || state.isAutomationRunning
    || state.isBusy || !!state.recording;
  const locked = busy || !state.canControl || !!state.fault?.active;
  const valid = ohms != null && ohms >= 0.2 && ohms <= 100000;
  return <div className="sim-controls">
    <label>仿真负载<select value={profile} disabled={locked} onChange={e => setProfile(Number(e.target.value))}>
      <option value={0}>恒阻</option><option value={1}>脉冲 · 10 / 4 Ω，2 Hz</option><option value={2}>阶梯 · 2 → 20 Ω，每 2 秒一级</option>
    </select></label>
    <label>恒阻 Ω（0.2–100000）<input type="number" min={0.2} max={100000} step="any" value={resistance}
      disabled={locked || profile !== 0} onChange={e => setResistance(e.target.value)} /></label>
    <button className="button button-primary" disabled={locked || !valid}
      onClick={() => id && !locked && valid && context.runAction('应用负载', () => window.pss.setSimulationLoad(id, profile, ohms))}>应用负载</button>
    <button className="button button-secondary" disabled={busy}
      onClick={() => id && context.runAction('结束仿真', () => window.pss.stopSimulation(id))}>结束仿真</button>
  </div>;
}

function SimulationLimits({ context }: Props) {
  const state = context.snapshot.state!;
  const session = state.sessionId;
  const limits = state.protections;
  const [draft, setDraft] = useState<string[] | null>(null);
  const values = draft ?? [limits?.ovpV, limits?.ocpA, limits?.oppW].map(x => x == null ? '' : String(x));
  const busy = !session || !state.canControl || state.isAutomationRunning || state.isBusy || context.busyAction !== null || context.isPreview;
  const fault = !!state.fault?.active;
  const valid = values.every(x => Number.isFinite(Number(x)) && Number(x) > 0);
  return <div className="sim-controls">
    {['过压 V', '过流 A', '过功率 W'].map((name, i) => <label key={name}>{name}
      <input type="number" min="0" step="any" disabled={busy || fault} value={values[i]} onChange={event => {
        const next = [...values]; next[i] = event.target.value; setDraft(next);
      }} />
    </label>)}
    <button className="button button-primary" disabled={busy || fault || !draft || !valid} onClick={() => {
      if (!session || !valid || busy || fault) return;
      context.runAction('更新仿真限值', async () => {
        const [ovp, ocp, opp] = values.map(Number);
        const result = await window.pss.setSimulationLimits(session, ovp, ocp, opp);
        if (result.ok) setDraft(null);
        return result;
      });
    }}>应用仿真限值</button>
    {fault && <button className="button button-secondary" disabled={busy} onClick={() => session && context.runAction('复位仿真故障', () => window.pss.clearSimulationFault(session))}>复位仿真故障</button>}
  </div>;
}

export function SessionTools({ context }: Props) {
  const state = context.snapshot.state;
  const simulated = state?.sourceKind === 'simulation' && !state.isReplaying;
  const canStart = context.hostAvailable && !context.isPreview && !context.busyAction && state?.sourceKind === 'none'
    && state.connection.mode === 'disconnected' && !state.isScanning && !state.recording && !state.isBusy && !state.isReplaying && (state.desktopTools || state.rustTools);
  return <section className="panel session-tools">
    <div className="session-tool-row"><FlaskConical size={18} /><div><h2>宿主仿真</h2>
      <p>{simulated ? '仿真运行中 · 可在仪表盘操作输出，并联动自动化、触发和录制。' : canStart ? '使用软件负载模型，不连接电源。' : '请先结束回放、停止扫描并断开设备。'}</p></div>
      {simulated ? state.rustTools ? null : <ToolButton context={context} tool="simulation">负载设置与结束仿真</ToolButton>
        : <button className="button button-secondary button-small" disabled={!canStart} onClick={() => context.runAction('启动宿主仿真', () => window.pss.startSimulation())}>启动仿真</button>}
    </div>
    {simulated && state.rustTools && <SimulationLoad key={state.sessionId} context={context} />}
    {simulated && <SimulationLimits key={state.sessionId} context={context} />}
    <div className="session-tool-row"><Stethoscope size={18} /><div><h2>设备诊断</h2>
      <p>{state?.rustTools ? '在新窗口查看设备身份和采集状态，或暂停采集并保持连接。SDK 不提供 GATT 和原始帧。' : '在新窗口查看固件版本、GATT 服务、原始收发帧，或停止采集并保持蓝牙连接。只读安全模式。'}</p></div>
      <button className="button button-secondary button-small" disabled={!context.hostAvailable || context.isPreview}
        onClick={() => void window.pss.openDiagnostics().then(result => {
          if (!result.ok) context.notify(result.message);
        }).catch(() => context.notify('诊断窗口无法打开，请检查宿主是否运行。'))}>打开设备诊断窗口</button>
    </div>
  </section>;
}
