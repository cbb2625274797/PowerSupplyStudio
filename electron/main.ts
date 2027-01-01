import { app, BrowserWindow, clipboard, ipcMain, Menu, Notification, protocol } from 'electron';
import { copyText, makeAgentPrompt } from './src/agentAccess';
import { RustLogHistory } from './src/hostLogs';
import { WavePipe } from './src/wavePipe';
import { createDp200Bridge, Dp200Error, dp200HostError } from './src/dp200Bridge';
import type { AgentCopyStatus, Dp200Api, Dp200Reply } from './src/shared/pss';
import { spawn } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import type {
  ActionResult,
  AppState,
  AutomationSnapshot,
  HostAction,
  HostBridgeStatus,
  LogEntry,
  SampleQuery,
  WaveBlock,
  CaptureBlock,
  SystemSettings,
  Telemetry,
  TelemetrySample,
  TriggerCapture,
  TriggerSamples,
  TriggerConfig,
  TriggerStatus,
} from './src/shared/pss';
import { IPC_CHANNELS, NO_HOST_ACTION_RESULT } from './src/shared/pss';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SCHEME = 'pss';
const DEV_RENDERER_ORIGIN = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  ? new URL(process.env.ELECTRON_RENDERER_URL).origin
  : null;
const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

interface HostBridge {
  readonly dp200: Dp200Api;
  getApiVersion(): Promise<string>;
  getState(): Promise<AppState>;
  getLatest(): Promise<Telemetry | null>;
  getSamples(query?: SampleQuery): Promise<import('./src/shared/pss').TelemetryBatch>;
  getSettings(): Promise<SystemSettings | null>;
  getAutomation(statusOnly?: boolean): Promise<AutomationSnapshot>;
  getDevices(): Promise<import('./src/shared/pss').Device[]>;
  getReplayFiles(): Promise<import('./src/shared/pss').ReplayFile[]>;
  getLogs(): Promise<LogEntry[]>;
  getTriggerConfig(): Promise<TriggerConfig | null>;
  getTriggerStatus(): Promise<TriggerStatus>;
  getTriggerCaptures(): Promise<TriggerCapture[]>;
  getTriggerSamples(captureId: string, cursor: number, limit: number): Promise<TriggerSamples>;
  action(action: HostAction): Promise<ActionResult>;
}

interface HostBootstrapCredentials {
  endpoint: string;
  token: string;
  instanceId: string | null;
  readyAt: number;
  logHistory?: RustLogHistory;
  managedSequence?: boolean;
  compactWave?: boolean;
  pipeBroken?: boolean;
}

interface ApiState {
  rustTools?: boolean;
  monitorPaused?: boolean;
  offReadbackOnly?: boolean;
  writeUnconfirmed?: boolean;
  writeVerificationPending?: boolean;
  simulationLoad?: AppState['simulationLoad'];
  sessionId: string | null;
  sourceKind: 'none' | 'hardware' | 'simulation' | 'replay';
  controlSurface: string;
  isConnected: boolean;
  isSimulated: boolean;
  isReplaying: boolean;
  canControl: boolean;
  hasTelemetry: boolean;
  isScanning: boolean;
  isBusy: boolean;
  isRecording: boolean;
  recordingFileName?: string | null;
  replayFileName?: string | null;
  isAutomationRunning: boolean;
  model: string | null;
  transport: string | null;
  maskedSerial: string | null;
  fault: string | null;
  outputOn: boolean | null;
  voltageSetpoint: number | null;
  currentSetpoint: number | null;
  limits: { ovp: number; ocp: number; opp: number } | null;
  sampleRateHz: number;
  automationStatus: string | null;
  automationProgress: number | null;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('本地宿主服务返回了无效响应。');
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function mapTelemetry(value: unknown): Telemetry | null {
  if (value == null) return null;
  const sample = record(value);
  const modes = ['Off', 'Cv', 'Cc', 'Fault'];
  const mode = sample.mode;
  return {
    mode: typeof mode === 'number' && Number.isInteger(mode) ? modes[mode] ?? null
      : typeof mode === 'string' && modes.includes(mode) ? mode : null,
    voltageV: typeof sample.voltage === 'number' ? sample.voltage : null,
    currentA: typeof sample.current === 'number' ? sample.current : null,
    powerW: typeof sample.power === 'number' ? sample.power : null,
    temperatureC: typeof sample.temperature === 'number' ? sample.temperature : null,
    sampledAt: timestamp(sample.timestamp),
    energyWh: typeof sample.energyWh === 'number' && Number.isFinite(sample.energyWh) ? sample.energyWh : null,
    capacityAh: typeof sample.capacityAh === 'number' && Number.isFinite(sample.capacityAh) ? sample.capacityAh : null,
    ...(typeof sample.workSeconds === 'number' && Number.isFinite(sample.workSeconds) ? { workSeconds: sample.workSeconds } : {}),
    outputOn: typeof sample.outputOn === 'boolean' ? sample.outputOn : null,
  };
}

function mapSample(value: unknown, sequence: number): TelemetrySample {
  return { ...mapTelemetry(value)!, sequence };
}

function mapState(value: unknown): AppState {
  const state = record(value) as unknown as ApiState;
  const fault = state.fault;
  // A write lock can coexist with a device protection. Never infer one from the other's text.
  const writeUnconfirmed = state.writeUnconfirmed === true;
  const writeVerificationPending = state.writeVerificationPending === true;
  const writeLocked = writeUnconfirmed || writeVerificationPending;
  const faultCode = state.sourceKind === 'hardware' ? 'DP200_PROTECTION' : 'FAULT';
  // A single confirmed emergency OFF is not a running acquisition. Do not
  // re-enable controls or re-read configuration on this transient readback.
  const hasTelemetry = state.hasTelemetry && !(state.rustTools && state.offReadbackOnly);
  const waiting = state.rustTools && state.isConnected && state.sourceKind === 'hardware' && !hasTelemetry;
  const detail = waiting ? (state.monitorPaused ? '已暂停采集，设备保持连接。' : '仪表数据暂不可用，保留会话，等待恢复。') : null;
  const sourceLabels = { none: '无数据源', hardware: '硬件', simulation: '仿真', replay: '回放' } as const;
  return {
    connection: {
      mode: state.isConnected ? 'connected' : 'disconnected',
      hostBridge: 'ready',
      deviceName: state.model,
      detail: fault ?? detail ?? (state.isConnected ? `${state.transport ?? '设备'} · ${sourceLabels[state.sourceKind]}` : state.sourceKind === 'none' ? '当前没有活动设备会话。' : sourceLabels[state.sourceKind]),
    },
    writeUnconfirmed,
    writeVerificationPending,
    fault: fault ? { active: true, code: faultCode, message: fault, occurredAt: null } : { active: false, code: null, message: null, occurredAt: null },
    outputEnabled: state.outputOn,
    setpoint: state.voltageSetpoint == null || state.currentSetpoint == null ? null : { voltageV: state.voltageSetpoint, currentLimitA: state.currentSetpoint },
    protections: state.limits ? { ovpV: state.limits.ovp, ocpA: state.limits.ocp, oppW: state.limits.opp, otpC: null } : null,
    transport: state.transport ?? null,
    maskedSerial: state.maskedSerial ?? null,
    sampleRateHz: Number.isFinite(state.sampleRateHz) ? state.sampleRateHz : null,
    ...(state.rustTools === true ? { rustTools: true, monitorPaused: state.monitorPaused === true, simulationLoad: state.simulationLoad } : {}),
    recording: state.isRecording,
    recordingFileName: state.isRecording ? state.recordingFileName ?? null : null,
    replayFileName: state.isReplaying ? state.replayFileName ?? null : null,
    capturedAt: Date.now(),
    sessionId: state.sessionId && state.sessionId !== 'none' ? state.sessionId : null,
    sourceKind: state.sourceKind,
    controlSurface: writeLocked ? 'none' : state.controlSurface as AppState['controlSurface'],
    isScanning: state.isScanning,
    isBusy: state.isBusy,
    isAutomationRunning: state.isAutomationRunning,
    canControl: !writeLocked && state.canControl,
    hasTelemetry,
    isReplaying: state.isReplaying,
    automationStatus: state.automationStatus,
    automationProgress: state.automationProgress,
  };
}

function checkCaptureId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) || !/[1-9a-f]/i.test(id))
    throw new Error('无效的捕获编号。');
}

// JSON key order is immaterial; group and step order is significant.
function sameProgram(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  return Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) =>
    Object.hasOwn(b, key) && sameProgram(value, (b as Record<string, unknown>)[key]));
}

function validCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Validate the same ring semantics for both HTTP and compact pages, including
// a new epoch, an overwritten prefix, and a cursor clamped at the tail.
function waveRange(data: Record<string, unknown>, prior: string | null, cursor: number, limit: number) {
  const { epoch, requestedCursor, oldestCursor, nextCursor, lostSamples } = data;
  checkCaptureId(epoch);
  if (!validCursor(requestedCursor) || !validCursor(oldestCursor) || !validCursor(nextCursor) || !validCursor(lostSamples))
    throw new Error('宿主返回了无效的波形游标。');
  const start = Math.max(requestedCursor, oldestCursor);
  const count = nextCursor - start;
  const validRequest = epoch === prior ? requestedCursor === cursor || (requestedCursor < cursor && requestedCursor === nextCursor)
    : requestedCursor === oldestCursor;
  if (!validRequest || count < 0 || count > limit || lostSamples !== start - requestedCursor)
    throw new Error('波形分页游标不一致。');
  return { epoch, lostSamples, nextCursor, count };
}

class HttpHostBridge implements HostBridge {
  private state: AppState | null = null;
  private cursor = 0;
  private epoch: string | null = null;

  readonly dp200 = createDp200Bridge((path, method, body) => this.request(path, method, body, method !== 'GET', true));

  constructor(private readonly credentials: HostBootstrapCredentials) {}

  private async request(pathname: string, method = 'GET', body?: unknown, idempotent = false, dp200 = false): Promise<unknown> {
    const url = new URL(pathname, this.credentials.endpoint);
    if (url.origin !== new URL(this.credentials.endpoint).origin || url.hostname !== '127.0.0.1' || url.protocol !== 'http:')
      throw new Error('宿主桥接拒绝了非本地回环地址。');
    const headers = new Headers({ Authorization: `Bearer ${this.credentials.token}`, Accept: 'application/json' });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    if (idempotent) headers.set('Idempotency-Key', crypto.randomUUID().replaceAll('-', ''));
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error('本地宿主请求未完成。再次写入前请读取当前宿主状态；系统未自动重试。');
    }
    const text = await response.text();
    let payload: unknown;
    try { payload = text ? JSON.parse(text) as unknown : null; } catch { throw new Error('本地宿主服务返回了无效 JSON。'); }
    if (dp200 && response.status !== 200) throw dp200HostError(record(payload).code);
    if (!response.ok) {
      const error = record(payload);
      const message = typeof error.message === 'string' ? error.message : '';
      if (error.code === 'busy' && (message === 'Another UI/API operation is in progress.'
        || message === 'A UI operation is in progress.'))
        throw new Error('宿主正忙：另一项界面或 API 操作正在进行中，请稍候重试。');
      throw new Error(message || `本地宿主请求失败（${response.status}）。`);
    }
    return payload;
  }

  async getApiVersion(): Promise<string> {
    const contract = record(await this.request('/openapi.json'));
    const version = record(contract.info).version;
    if (contract.openapi !== '3.1.0' || typeof version !== 'string') throw new Error('API 契约不可用。');
    return version;
  }

  private async mutate(pathname: string, method: 'POST' | 'PUT', body: unknown): Promise<ActionResult> {
    const result = record(await this.request(pathname, method, body, true));
    if (result.outcome !== 'confirmed') throw new Error('宿主服务未确认此操作。请检查当前状态；系统未重试。');
    if (result.state) this.state = mapState(result.state);
    return { ok: true, message: '宿主服务已确认操作。', commandSent: true };
  }

  private session(): string {
    const id = this.state?.sessionId;
    if (!id) throw new Error('当前没有活动的宿主会话。');
    return id;
  }

  async getState(): Promise<AppState> {
    this.state = mapState(await this.request('/api/v1/state'));
    return this.state;
  }

  async getLatest(): Promise<Telemetry | null> {
    const latest = record(await this.request('/api/v1/telemetry/latest'));
    return mapTelemetry(latest.sample);
  }

  async getSamples(query?: SampleQuery): Promise<import('./src/shared/pss').TelemetryBatch> {
    const limit = Math.max(1, Math.min(2000, query?.limit ?? 200));
    const explicit = query?.cursor !== undefined;
    const cursor = query?.cursor ?? this.cursor;
    const prior = explicit ? query.epoch ?? null : this.epoch;
    const url = '/api/v1/telemetry/samples?cursor=' + cursor + '&limit=' + limit + (prior ? '&epoch=' + encodeURIComponent(prior) : '');
    const result = record(await this.request(url));
    const { epoch, lostSamples, nextCursor, count } = waveRange(result, prior, cursor, limit);
    if (!Array.isArray(result.samples) || result.samples.length !== count) throw new Error('波形分页数据不完整。');
    const samples = result.samples.map((item, index) => mapSample(record(item), nextCursor - count + index));
    // Legacy callers keep their own implicit cursor. A renderer read never
    // consumes it, even if its response is discarded during a refresh.
    if (explicit) return { epoch, lostSamples, samples, nextCursor };
    this.cursor = nextCursor;
    this.epoch = epoch;
    return { epoch, lostSamples, samples };
  }

  async getSettings(): Promise<SystemSettings> {
    const [settings, state] = await Promise.all([this.request('/api/v1/settings'), this.request('/api/v1/state')]);
    const result = record(settings);
    const validRate = (value: unknown) => value === 0 || value === 1 || value === 2;
    if (!validRate(result.meterIndex) || !validRate(result.waveIndex)) throw new Error('采集档位无效，请重新读取。');
    const current = mapState(state);
    this.state = current;
    return {
      voltageSetpoint: Number(result.voltageSetpoint), currentSetpoint: Number(result.currentSetpoint),
      meterIndex: result.meterIndex, waveIndex: result.waveIndex,
      presets: (Array.isArray(result.presets) ? result.presets : []) as SystemSettings['presets'],
      sampleRateHz: Number.isFinite(Number((state as Record<string, unknown>).sampleRateHz)) ? Number((state as Record<string, unknown>).sampleRateHz) : null,
      transport: current.connection.mode === 'connected' ? String((state as Record<string, unknown>).transport ?? '') || null : null,
      deviceAddress: null, firmwareVersion: null,
    };
  }

  async getAutomation(statusOnly = false): Promise<AutomationSnapshot> {
    const [status, programs] = await Promise.all([this.request('/api/v1/automation'),
      statusOnly ? null : this.request('/api/v1/automation/programs')]);
    const run = record(status);
    return { available: true, isRunning: Boolean(run.isRunning), progress: Number(run.progress) || 0,
      status: String(run.status ?? ''), currentStep: typeof run.currentStep === 'string' ? run.currentStep : null,
      programs: programs as AutomationSnapshot['programs'], events: (Array.isArray(run.events) ? run.events : []).map((item) => {
        const event = record(item); return { timestamp: timestamp(event.timestamp) ?? Date.now(), level: String(event.level ?? 'info'), message: String(event.message ?? '') };
      }) };
  }

  async getDevices(): Promise<import('./src/shared/pss').Device[]> {
    const rows = await this.request('/api/v1/ble/devices');
    return (Array.isArray(rows) ? rows : []).map(row => ({ ...row, lastSeenUtc: timestamp(row.lastSeenUtc) ?? 0 }));
  }

  async getReplayFiles(): Promise<import('./src/shared/pss').ReplayFile[]> {
    const rows = await this.request('/api/v1/replay/files');
    return (Array.isArray(rows) ? rows : []).map(row => ({ ...row, lastWriteUtc: timestamp(row.lastWriteUtc) ?? 0 }));
  }

  async getLogs(): Promise<LogEntry[]> {
    const values = await this.request('/api/v1/logs?limit=200');
    return (Array.isArray(values) ? values : []).map((value, index) => {
      const log = record(value);
      const raw = String(log.level ?? 'INFO').toLowerCase();
      return { id: `${index}-${String(log.timestamp)}`, timestamp: timestamp(log.timestamp) ?? Date.now(),
        level: raw.includes('error') ? 'error' : raw.includes('warn') ? 'warning' : 'info', message: String(log.message ?? '') };
    });
  }

  async getTriggerConfig(): Promise<TriggerConfig> { return await this.request('/api/v1/trigger/config') as TriggerConfig; }
  async getTriggerStatus(): Promise<TriggerStatus> { return await this.request('/api/v1/trigger/status') as TriggerStatus; }
  async getTriggerCaptures(): Promise<TriggerCapture[]> {
    const values = await this.request('/api/v1/trigger/captures');
    return (Array.isArray(values) ? values : []).map((value) => {
      const item = record(value);
      return { id: String(item.id), sessionId: String(item.sessionId), sourceKind: String(item.sourceKind), reason: String(item.reason),
        triggeredAt: timestamp(item.triggeredAt) ?? Date.now(), completedAt: timestamp(item.completedAt), isComplete: Boolean(item.isComplete),
        triggerIndex: Number(item.triggerIndex), preTriggerComplete: item.preTriggerComplete === true,
        postTriggerComplete: item.postTriggerComplete === true,
        incompleteReason: typeof item.incompleteReason === 'string' ? item.incompleteReason : null,
        configuration: (item.configuration ?? null) as TriggerConfig | null,
        sampleCount: Number(item.sampleCount) || 0, csvFileName: typeof item.csvFileName === 'string' ? item.csvFileName : null };
    });
  }

  async getTriggerSamples(captureId: string, cursor: number, limit: number): Promise<TriggerSamples> {
    checkCaptureId(captureId);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > 500000 || !Number.isInteger(limit) || limit < 1 || limit > 2000)
      throw new Error('无效的捕获分页参数。');
    const data = record(await this.request(`/api/v1/trigger/samples?captureId=${captureId}&cursor=${cursor}&limit=${limit}`));
    const { samples, total, nextCursor } = data;
    if (data.captureId !== captureId || !Array.isArray(samples) || typeof total !== 'number' || !Number.isInteger(total)
      || total < cursor || total > 500000 || samples.length !== Math.min(limit, total - cursor) || nextCursor !== cursor + samples.length)
      throw new Error('捕获数据不完整，请重新选择记录。');
    return { captureId, total, nextCursor, samples: samples.map((row, i) => mapSample(record(row), cursor + i)) };
  }

  async action(action: HostAction): Promise<ActionResult> {
    if ('expectedSessionId' in action && this.session() !== action.expectedSessionId)
      throw new Error('设备会话已切换，未发送操作。');
    // The preflight can see a new lock before the renderer's next state tick. Keep stop paths independent.
    if ((this.state?.writeUnconfirmed || this.state?.writeVerificationPending)
      && (action.type === 'set-output' || action.type === 'set-setpoint' || action.type === 'apply-preset' || action.type === 'run-automation'))
      throw new Error(this.state.writeUnconfirmed ? '设备写入未确认，普通控制已锁定，请核对设备面板。' : '正在复核设备写入，普通控制暂时锁定。');
    switch (action.type) {
      case 'save-trigger-capture': return this.mutate('/api/v1/trigger/save', 'POST', { captureId: action.captureId });
      case 'save-local-preset': {
        const { index, name, voltage, current, enabled } = action.preset;
        const result = record(await this.request(`/api/v1/settings/presets/${index}`, 'PUT', { name, voltage, current, enabled }, true));
        const saved = Array.isArray(result.presets) && result.presets.find(row => row?.index === index);
        if (!saved || saved.name !== name || saved.enabled !== enabled || saved.voltage !== voltage || saved.current !== current)
          throw new Error('本地预设保存结果未确认，请刷新核对。');
        return { ok: true, commandSent: false, message: '本地预设已保存。', confirmedPreset: action.preset };
      }
      case 'clear-host-logs':
      case 'simulation-stop':
      case 'simulation-load':
        throw new Error('此操作仅支持本机 Rust 宿主。');
      case 'simulation-limits':
      case 'clear-simulation-fault': {
        if (this.state?.sourceKind !== 'simulation' || this.state.isReplaying || !this.state.canControl || this.state.isAutomationRunning)
          throw new Error('仅支持空闲的宿主仿真会话。');
        const { expectedSessionId } = action;
        if (action.type === 'clear-simulation-fault') return this.mutate('/api/v1/control/fault/clear', 'POST', { expectedSessionId });
        const { ovp, ocp, opp } = action;
        return this.mutate('/api/v1/control/limits', 'PUT', { expectedSessionId, ovp, ocp, opp });
      }
      case 'set-output': return this.mutate('/api/v1/control/output', 'PUT', { expectedSessionId: this.session(), enabled: action.enabled });
      case 'emergency-stop': {
        const { expectedSessionId } = action;
        const result = record(await this.request('/api/v1/control/emergency-stop', 'POST', { expectedSessionId }, true));
        const readback = result.state ? mapState(result.state) : null;
        if (result.outcome !== 'confirmed' || result.sessionId !== expectedSessionId || readback?.sessionId !== expectedSessionId
          || readback.outputEnabled !== false) throw new Error('紧急关断未确认，请立即检查设备。未自动重试。');
        const current = await this.getState();
        if (current.sessionId !== expectedSessionId || current.outputEnabled !== false)
          throw new Error('输出关闭状态未确认，请立即检查设备。未自动重试。');
        return { ok: true, commandSent: true, message: '已确认输出关闭。' };
      }
      case 'set-setpoint': {
        const { expectedSessionId, baseline, setpoint } = action;
        const state = this.state;
        if (!state || this.session() !== expectedSessionId || state.connection.mode !== 'connected'
          || !state.hasTelemetry || state.isBusy || state.isReplaying || state.isAutomationRunning || state.fault?.active
          || (!state.canControl && state.controlSurface !== 'dp200-dedicated-edit'))
          throw new Error('会话已切换或设备暂不可控，未发送设定值。');
        if (state.setpoint?.voltageV !== baseline.voltageV || state.setpoint.currentLimitA !== baseline.currentLimitA)
          throw new Error('设备设定已变化，未覆盖新值。请核对当前设定。');
        const result = record(await this.request('/api/v1/control/setpoints', 'PUT', {
          expectedSessionId, voltage: setpoint.voltageV, current: setpoint.currentLimitA,
        }, true));
        const confirmed = result.state ? mapState(result.state) : null;
        if (result.outcome !== 'confirmed' || confirmed?.sessionId !== expectedSessionId
          || confirmed.setpoint?.voltageV !== setpoint.voltageV || confirmed.setpoint.currentLimitA !== setpoint.currentLimitA)
          throw new Error('设定值回读未确认，请核对设备面板。未自动重试。');
        return { ok: true, message: '设定值已确认。', commandSent: true,
          confirmedSetpoint: { sessionId: expectedSessionId, setpoint: confirmed.setpoint } };
      }
      case 'set-recording': return this.mutate(`/api/v1/recording/${action.enabled ? 'start' : 'stop'}`, 'POST', { expectedSessionId: this.session() });
      case 'apply-preset': return this.mutate(`/api/v1/settings/presets/${action.presetId}/apply`, 'POST', { expectedSessionId: this.session() });
      case 'save-settings': await this.mutate('/api/v1/settings/save', 'POST', {}); return { ok: true, message: '设置已保存。', commandSent: false };
      case 'update-refresh': {
        await this.request('/api/v1/settings/refresh', 'PUT', { meterIndex: action.meterIndex, waveIndex: action.waveIndex }, true);
        return { ok: true, message: '采集刷新设置已应用。', commandSent: false };
      }
      case 'save-automation': {
        const program = action.program;
        const value = action.programs[program];
        await this.request(`/api/v1/automation/programs/${program}`, 'PUT', value, true);
        return { ok: true, message: `${program} 程序已保存。`, commandSent: false };
      }
      case 'run-automation': {
        const expectedSessionId = action.expectedSessionId;
        if (this.state?.sessionId !== expectedSessionId) throw new Error('设备会话已变化，未运行。请重新核对当前状态。');
        // The API starts the host in-memory program; write the draft if needed, verify, then start once.
        const writeProgram = async () => {
          const saved = record(await this.request(`/api/v1/automation/programs/${action.program}`, 'PUT', action.expectedProgram, true));
          return record(saved.programs ?? saved)[action.program];
        };
        const programs = record(await this.request('/api/v1/automation/programs'));
        let confirmed = sameProgram(programs[action.program], action.expectedProgram);
        if (!confirmed) {
          confirmed = sameProgram(await writeProgram(), action.expectedProgram);
          if (!confirmed) throw new Error('宿主程序回读与当前编辑内容不一致，未运行。');
        }
        // Never start after a failed or unconfirmed program write; run failures are not retried here.
        return this.mutate('/api/v1/automation/run', 'POST', { expectedSessionId, program: action.program });
      }
      case 'stop-automation': {
        const { expectedSessionId } = action;
        const result = record(await this.request('/api/v1/automation/stop', 'POST', { expectedSessionId }, true));
        const after = result.state ? mapState(result.state) : null;
        if (result.outcome !== 'confirmed' || result.sessionId !== expectedSessionId || after?.sessionId !== expectedSessionId
          || after.isAutomationRunning !== false || after.outputEnabled !== false || after.connection.mode !== 'connected'
          || after.isReplaying !== false || !after.hasTelemetry)
          throw new Error('自动化停止或输出关闭未确认，请核对设备面板。未自动重试。');
        this.state = after;
        return { ok: true, commandSent: true, message: '已停止自动化并确认输出关闭。' };
      }
      case 'save-trigger-config': return this.mutate('/api/v1/trigger/config', 'PUT', action.config);
      case 'arm-trigger': return this.mutate(`/api/v1/trigger/${action.enabled ? 'arm' : 'disarm'}`, 'POST', { expectedSessionId: this.session() });
      case 'scan-devices': {
        // Scan may have finished between the last render and this click.
        // A stale stop must never initiate another discovery (or vice versa).
        if (typeof this.state?.isScanning !== 'boolean' || this.state.isScanning === action.enabled)
          throw new Error('扫描状态已变化，未执行操作，请刷新状态。');
        const path = action.enabled ? '/api/v1/ble/scan/start' : '/api/v1/ble/scan/stop';
        const result = record(await this.request(path, 'POST', {}, true));
        const after = result.state ? mapState(result.state) : null;
        if (result.outcome !== 'confirmed' || after?.isScanning !== action.enabled)
          throw new Error('扫描操作未确认，请核对当前状态。未自动重试。');
        this.state = after;
        return { ok: true, message: '宿主已确认扫描状态。', commandSent: true };
      }
      case 'connect-device': return this.mutate('/api/v1/ble/connect', 'POST', { address: action.address });
      case 'disconnect-device': return this.mutate('/api/v1/ble/disconnect', 'POST', { expectedSessionId: this.session() });
      case 'start-simulation': return this.mutate('/api/v1/simulation/start', 'POST', {});
      case 'start-replay': return this.mutate('/api/v1/replay/start', 'POST', { fileName: action.fileName });
      case 'stop-replay': return this.mutate('/api/v1/replay/stop', 'POST', {});
    }
  }
}


// Prevent accidental mixing of releases before a stale executable can start
// discovery. This build marker is a version check, not a code signature.
const RUST_HOST_PROTOCOL = 'PSS_RUST_HOST_M6';
function resolveBackendExecutable(): string | null {
  const configured = !app.isPackaged && process.env.PSS_BACKEND_EXE?.trim();
  const candidate = app.isPackaged ? path.join(process.resourcesPath, 'backend', 'PowerSupplyStudio.exe')
    : configured ? path.resolve(configured) : null;
  if (!candidate) return null;
  try {
    const stat = lstatSync(candidate);
    if (!stat.isFile() || stat.size > 128 * 1024 * 1024) return null;
    const mixed = readdirSync(path.dirname(candidate)).some(name =>
      /^(?:(?:coreclr|clrjit|hostfxr|hostpolicy|mscoree|PowerSupplyStudio)\.dll|dotnet\.exe)$|\.(?:deps|runtimeconfig)\.json$/i.test(name));
    if (mixed) return null;
    const file = readFileSync(candidate);
    return file.subarray(0, 2).toString('ascii') === 'MZ' && file.includes(RUST_HOST_PROTOCOL) ? candidate : null;
  } catch { return null; }
}

class HostController {
  private child: ReturnType<typeof spawn> | null = null;
  private bootstrap: HostBootstrapCredentials | null = null;
  private bridge: HostBridge | null;
  private statusDetail = '宿主桥接尚未配置。';
  private processExited = false;
  private shuttingDown = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private bootstrapTimer: ReturnType<typeof setTimeout> | null = null;
  private autoRestartAttempts = 0;
  private readonly quitting = new AbortController();
  private readonly toolReplies = new Map<string, (reply?: Record<string, unknown>) => void>();
  private restartInProgress: Promise<void> | null = null;

  constructor(bridge: HostBridge | null, private readonly bootstrapRequested: boolean) {
    this.bridge = bridge;
  }

  private get bridgeStatus(): HostBridgeStatus {
    if (this.bridge) return 'ready';
    if (this.processExited) return 'offline';
    return this.bootstrapRequested ? 'bootstrap-requested' : 'unavailable';
  }

  start(): void {
    if (!this.bootstrapRequested || this.shuttingDown || this.child) return;
    this.clearRestartTimer();
    const executable = resolveBackendExecutable();
    if (!executable) {
      this.processExited = true;
      this.statusDetail = 'Rust 宿主缺失、版本不匹配或安装目录混有其他运行时。请使用完整的 Rust 版本。';
      return;
    }

    this.processExited = false;
    const backendArguments = ['--electron-host'];
    if (process.argv.includes('--no-hardware')) backendArguments.push('--no-hardware');
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, backendArguments, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      this.processExited = true;
      this.statusDetail = '宿主进程启动失败。';
      return;
    }
    this.child = child;
    this.bootstrapTimer = setTimeout(() => {
      if (this.child === child && !this.bootstrap) this.rejectBootstrap();
    }, 30_000);
    child.stdin?.on('error', () => undefined); // A host exiting during a write closes its pipe.
    this.statusDetail = '宿主进程正在启动，等待初始化信息。';

    const reader = new WavePipe(
      line => this.consumeBootstrapLine(line),
      (id, result) => {
        if (this.bootstrap?.compactWave) this.toolReplies.get(id)?.({ ok: true, result });
      },
      () => {
        // Do not restart a live device on a framing error. The next state
        // tick switches the renderer to JSON at its last acknowledged cursor.
        if (this.child !== child) return;
        if (!this.bootstrap) return this.rejectBootstrap();
        this.bootstrap.pipeBroken = true;
        this.bootstrap.compactWave = false;
        this.bootstrap.logHistory = undefined;
        this.bootstrap.managedSequence = false;
        this.cancelTools();
      },
    );
    child.stdout?.on('data', (chunk: Buffer) => { if (this.child === child) reader.push(chunk); });
    // Never forward raw stderr. Only stopChild recognises fixed shutdown markers.
    child.stderr?.on('data', () => undefined);
    child.once('spawn', () => {
      if (this.child !== child) return;
      this.statusDetail = '宿主进程已启动，等待初始化信息。';
    });
    child.on('error', () => {
      // Only a failed spawn proves that no host is running. Other process
      // errors must never dispatch a replacement while the child is alive.
      if (this.child === child && child.pid === undefined)
        this.handleUnexpectedExit(child, 'Rust 宿主进程启动失败。');
    });
    child.once('exit', () => {
      if (this.child !== child) return;
      this.handleUnexpectedExit(child, '宿主进程已退出，正在自动重启…');
    });
  }

  private handleUnexpectedExit(child: ReturnType<typeof spawn>, detail: string): void {
    if (this.child !== child) return;
    this.clearBootstrapTimer();
    // Count rapid post-handshake crashes too: SDK discovery can fail just
    // after bootstrap. Only stable uptime earns a fresh retry budget.
    if (this.bootstrap && performance.now() - this.bootstrap.readyAt >= 60_000) this.autoRestartAttempts = 0;
    this.cancelTools();
    this.child = null;
    this.bootstrap = null;
    this.bridge = null;
    if (this.shuttingDown) {
      this.processExited = true;
      this.statusDetail = detail;
      return;
    }
    this.statusDetail = detail;
    if (!this.bootstrapRequested) {
      this.processExited = true;
      return;
    }
    if (this.autoRestartAttempts >= 3) {
      this.processExited = true;
      this.statusDetail = 'Rust 宿主连续异常退出，已停止自动重启。请核对设备面板后再点击刷新。';
      return;
    }
    // Report bootstrap-requested while waiting so the renderer keeps polling and recovers automatically.
    this.processExited = false;
    this.scheduleAutoRestart();
  }

  private scheduleAutoRestart(): void {
    if (this.shuttingDown || this.restartTimer) return;
    this.autoRestartAttempts += 1;
    const delay = this.autoRestartAttempts === 1 ? 700 : this.autoRestartAttempts === 2 ? 1500 : 3000;
    this.statusDetail = `宿主进程已退出，正在自动重启（第 ${this.autoRestartAttempts} 次）…`;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.shuttingDown) this.start();
    }, delay);
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private cancelTools(): void {
    for (const finish of this.toolReplies.values()) finish();
  }

  // These tools are child-only, not extra HTTP routes. Never send renderer-provided paths,
  // raw SDK commands or credentials down the inherited pipes.
  private async rustTool(command: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    const pipe = child?.stdin;
    const bootstrap = this.bootstrap;
    if (!bootstrap || bootstrap.pipeBroken || !this.bridge || this.shuttingDown || !pipe?.writable || pipe.destroyed)
      throw new Error('Rust 宿主工具未就绪。');
    if (this.toolReplies.size >= 6) throw new Error('工具正忙，请稍后检查状态。');
    const id = crypto.randomUUID().replaceAll('-', '');
    return new Promise((resolve, reject) => {
      const finish = (reply?: Record<string, unknown>) => {
        if (!this.toolReplies.delete(id)) return;
        globalThis.clearTimeout(timer);
        if (child !== this.child || bootstrap !== this.bootstrap || this.shuttingDown || !reply) reject(new Error('宿主工具未确认，请刷新状态。'));
        else if (command === 'managed-sequence' && reply.ok !== true)
          reject(new Error(reply.code === 'body_too_large' ? '旧版序列超过 64 KiB，请用「导入 JSON」在本地编辑。'
            : '无法读取旧版 sequence.json，请确认文件存在且格式有效，或使用「导入 JSON」。'));
        else if (reply.ok !== true || !reply.result || typeof reply.result !== 'object' || Array.isArray(reply.result))
          reject(new Error(reply.code === 'stale_session' ? '会话已变化，请刷新状态。' : '当前会话不可执行此操作，请确认设备和采集状态。'));
        else resolve(reply.result as Record<string, unknown>);
      };
      const timer = globalThis.setTimeout(() => finish(), 15000);
      this.toolReplies.set(id, finish);
      try { pipe.write('PSS_ELECTRON_TOOL ' + JSON.stringify({ id, command, body }) + '\n', error => { if (error) finish(); }); }
      catch { finish(); }
    });
  }

  private clearBootstrapTimer(): void {
    if (this.bootstrapTimer) clearTimeout(this.bootstrapTimer);
    this.bootstrapTimer = null;
  }

  // Never retry a mismatched protocol or leave its discovery worker running.
  // Detach before closing, so the normal crash handler cannot restart it.
  private rejectBootstrap(): void {
    const child = this.child;
    if (!child || this.bootstrap || this.shuttingDown) return;
    this.child = null;
    this.bridge = null;
    this.processExited = true;
    this.statusDetail = 'Rust 宿主握手失败。请检查应用和后端是否来自同一版本。';
    this.restartInProgress = this.stopChild(child).finally(() => { this.restartInProgress = null; });
  }

  private consumeBootstrapLine(line: string): void {
    if (!this.child || this.shuttingDown) return;
    const replyPrefix = 'PSS_ELECTRON_TOOL_REPLY ';
    if (line.startsWith(replyPrefix) && this.bootstrap) {
      try {
        const reply = JSON.parse(line.slice(replyPrefix.length)) as Record<string, unknown>;
        if (typeof reply.id === 'string') this.toolReplies.get(reply.id)?.(reply);
      } catch { /* a malformed reply cannot confirm a tool request */ }
      return;
    }
    const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
    // A running child's second greeting must never replace the live bridge.
    if (this.bootstrap || !line.startsWith(prefix)) return;
    try {
      const hello = record(JSON.parse(line.slice(prefix.length)));
      if (hello.hostProtocol !== RUST_HOST_PROTOCOL || hello.rustTools !== true || hello.logHistory !== true
        || hello.compactWave !== 1 || hello.capturePlot !== 1 || hello.settingsGuard !== 1
        || typeof hello.managedSequence !== 'boolean' || hello.desktopTools !== undefined || hello.diagPipeName !== undefined
        || typeof hello.token !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hello.token)
        || typeof hello.endpoint !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(hello.endpoint))
        return this.rejectBootstrap();
      const endpoint = new URL(hello.endpoint);
      if (!endpoint.port) return this.rejectBootstrap();
      const instanceId = typeof hello.instanceId === 'string' && /^[a-f0-9]{32}$/.test(hello.instanceId) ? hello.instanceId : null;
      this.clearBootstrapTimer();
      this.bootstrap = { endpoint: endpoint.toString(), token: hello.token, instanceId, readyAt: performance.now(),
        compactWave: true, logHistory: new RustLogHistory(), managedSequence: hello.managedSequence };
      this.bridge = new HttpHostBridge(this.bootstrap);
      this.processExited = false;
      this.statusDetail = '本地宿主桥接已就绪。';
    } catch {
      this.rejectBootstrap(); // Never expose the contents of the greeting.
    }
  }

  private async stopChild(child: ReturnType<typeof spawn>, timeoutMs = 15000): Promise<void> {
    this.clearBootstrapTimer();
    this.cancelTools();
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let saving = false, discovering = false, forcing = false;
      let saveFailed = false;
      let tail = '';
      let quitTimer: ReturnType<typeof setTimeout> | undefined;
      const warn = (body: string) => {
        console.warn(body);
        try {
          if (Notification.isSupported()) new Notification({ title: '伏序 VoltHelm · DP200', body }).show();
        } catch { /* No desktop notification service; never block exit. */ }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(forceCloseTimer);
        if (quitTimer) globalThis.clearTimeout(quitTimer);
        this.quitting.signal.removeEventListener('abort', limitQuit);
        child.stderr?.off('data', onShutdown);
        child.off('error', force);
        if (saveFailed) warn('部分触发档案未能确认保存，请检查磁盘空间和捕获目录。');
        resolve();
      };
      // Only an application quit may abandon the wait for a failed kill.
      // A restart must still wait for close, even after this deadline.
      const limitQuit = () => {
        if (settled || quitTimer) return;
        quitTimer = globalThis.setTimeout(() => {
          if (settled) return;
          warn('无法确认 Rust 宿主是否已退出。请核对设备面板和进程，勿重复启动客户端。');
          child.unref();
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish();
        }, 5000);
      };
      const force = () => {
        if (settled || forcing) return;
        forcing = true;
        if (this.quitting.signal.aborted) limitQuit();
        else this.quitting.signal.addEventListener('abort', limitQuit, { once: true });
        if (child.exitCode !== null || child.signalCode != null) return;
        // kill() only requests termination. Even a failed request can race a
        // natural close. Never launch a replacement before 'close' drains.
        if (saving) saveFailed = true;
        try { if (child.kill()) return; } catch { /* wait for actual close below */ }
        this.statusDetail = '未能结束原宿主，仍在等待其退出。为避免重复连接，未启动新宿主。';
        console.warn(this.statusDetail);
      };
      let forceCloseTimer = globalThis.setTimeout(force, timeoutMs);
      const onShutdown = (chunk: Buffer) => {
        // Keep only enough for a split marker, not arbitrary child output.
        const text = tail + chunk.toString('ascii');
        tail = text.slice(-48);
        // Neither an in-flight scan nor a native open can be interrupted.
        // Let the host close the SDK handle, including on restart (normally 8 s).
        if (!forcing && !saving && !discovering && (text.includes('PSS_ELECTRON_FLUSH connect')
          || text.includes('PSS_ELECTRON_FLUSH scan'))) {
          discovering = true;
          globalThis.clearTimeout(forceCloseTimer);
          forceCloseTimer = globalThis.setTimeout(force, 25_000);
        }
        if (!forcing && !saving && text.includes('PSS_ELECTRON_FLUSH captures')) {
          saving = true;
          globalThis.clearTimeout(forceCloseTimer);
          forceCloseTimer = globalThis.setTimeout(force, 60_000);
        }
        if (text.includes('PSS_ELECTRON_ERROR capture-save ')) saveFailed = true;
      };
      child.stderr?.on('data', onShutdown);
      // 'close', unlike 'exit', waits for the final stderr marker to drain.
      child.once('close', (code) => {
        if (saving && code !== 0) saveFailed = true;
        finish();
      });
      child.once('error', force);
      try {
        child.stdin?.write('\n');
        child.stdin?.end();
      } catch { force(); }
    });
  }

  async copyAgentPrompt(): Promise<AgentCopyStatus> {
    const { child, bridge, bootstrap } = this;
    if (!child || !bridge || !bootstrap || this.shuttingDown) return 'offline';
    if (!bootstrap.instanceId) return 'discovery-error';
    let version: string;
    try { version = await bridge.getApiVersion(); } catch { return 'offline'; }
    // The host may have been restarted while the contract request was in flight.
    if (child !== this.child || bootstrap !== this.bootstrap || this.shuttingDown) return 'offline';
    try {
      return copyText(clipboard, makeAgentPrompt(child.spawnfile, bootstrap.instanceId, version));
    } catch {
      return 'bundle-error';
    }
  }

  copyApiToken(): AgentCopyStatus {
    if (!this.child || !this.bridge || !this.bootstrap || this.shuttingDown) return 'offline';
    return copyText(clipboard, this.bootstrap.token);
  }

  async restart(): Promise<void> {
    if (!this.bootstrapRequested) throw new Error('当前启动方式未配置本地宿主程序。');
    if (this.shuttingDown) throw new Error('应用正在退出，无法重新启动宿主。');
    if (this.restartInProgress) return this.restartInProgress;
    this.restartInProgress = (async () => {
      this.clearRestartTimer();
      this.autoRestartAttempts = 0;
      const existing = this.child;
      if (existing) {
        this.child = null;
        this.bootstrap = null;
        this.bridge = null;
        await this.stopChild(existing, 8000);
      }
      if (this.shuttingDown) return;
      this.processExited = false;
      this.statusDetail = '正在重新启动宿主进程…';
      this.start();
    })().finally(() => {
      this.restartInProgress = null;
    });
    return this.restartInProgress;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.quitting.abort();
    this.clearRestartTimer();
    // A manual restart detaches the old child before waiting for its SDK
    // handle and archive flush. Join that drain; do not spawn its replacement.
    if (this.restartInProgress) await this.restartInProgress;
    const child = this.child;
    this.child = null;
    this.bootstrap = null;
    this.bridge = null;
    if (!child) {
      this.processExited = true;
      return;
    }
    this.statusDetail = '正在请求宿主进程正常关闭。';
    await this.stopChild(child, 15000);
    this.processExited = true;
  }

  getState(): Promise<AppState> {
    const bridge = this.bridge;
    if (bridge) return bridge.getState().then(state => {
      if (bridge !== this.bridge) throw new Error('宿主已切换，请刷新状态。');
      return { ...state,
        ...(this.bootstrap && { rustMigration: 6 as const }),
        ...(this.bootstrap?.logHistory && { logHistory: true }),
        ...(this.bootstrap?.compactWave && { compactWave: true }),
        ...(this.bootstrap?.managedSequence && { managedSequence: true }),
      };
    });
    const receivedBootstrap = this.bootstrap !== null;
    return Promise.resolve({
      connection: { mode: 'disconnected', hostBridge: this.bridgeStatus, deviceName: null, detail: receivedBootstrap ? '正在等待宿主状态。' : this.statusDetail },
      fault: null, outputEnabled: null, setpoint: null, protections: null, recording: null, capturedAt: null,
      sessionId: null, sourceKind: 'none', controlSurface: 'none', isScanning: false, isBusy: false, isAutomationRunning: false,
      canControl: false, hasTelemetry: false, isReplaying: false, automationStatus: null, automationProgress: null,
    });
  }

  private async readPage<T>(read: (bridge: HostBridge) => Promise<T>, offline: T): Promise<T> {
    const bridge = this.bridge;
    if (!bridge) return offline;
    const result = await read(bridge);
    if (bridge !== this.bridge || this.shuttingDown) throw new Error('宿主已切换，请刷新状态。');
    return result;
  }

  getLatest(): Promise<Telemetry | null> {
    return this.readPage(bridge => bridge.getLatest(), null);
  }

  async getSamples(query?: SampleQuery) {
    const bridge = this.bridge;
    if (!bridge && query?.cursor === undefined) return { epoch: '', lostSamples: 0, samples: [] };
    if (!bridge) throw new Error('宿主未连接。');
    const page = await bridge.getSamples(query);
    if (bridge !== this.bridge) throw new Error('宿主已切换，请重新读取波形。');
    return page;
  }

  async getWaveBlock(input: unknown): Promise<WaveBlock> {
    const query = validateSampleQuery(input, true);
    if (!this.bootstrap?.compactWave || query?.cursor === undefined || !query.limit)
      throw new Error('当前宿主不支持此波形请求。');
    const { epoch, cursor, limit } = query;
    const data = await this.rustTool('wave-block', epoch ? { epoch, cursor, limit } : { cursor, limit });
    const range = waveRange(data, epoch ?? null, cursor, limit);
    const groups = Math.floor(range.nextCursor / 128) - Math.floor((range.nextCursor - range.count) / 128);
    if (!(data.rows instanceof Float64Array) || data.rows.length !== range.count * 8 + groups * 60)
      throw new Error('波形数据块不完整。');
    return { ...range, rows: data.rows };
  }

  async getCaptureBlock(captureId: string, cursor: number, limit: number): Promise<CaptureBlock> {
    checkCaptureId(captureId);
    if (!this.bootstrap?.compactWave || !validCursor(cursor) || cursor > 500000 || !Number.isInteger(limit) || limit < 1 || limit > 16384)
      throw new Error('无效的捕获批量读取请求。');
    const stride = 4;
    const data = await this.rustTool('capture-plot', { captureId, cursor, limit });
    const { rows, nextCursor, total } = data;
    if (data.captureId !== captureId || !validCursor(total) || total < cursor || total > 500000
      || nextCursor !== Math.min(cursor + limit, total) || !(rows instanceof Float64Array) || rows.length !== (nextCursor - cursor) * stride)
      throw new Error('捕获数据不完整，请重新选择记录。');
    return { captureId, nextCursor, total, rows, stride };
  }

  get dp200(): Dp200Api {
    if (!this.bridge || this.shuttingDown) throw new Dp200Error('本地宿主未连接，无法读写设备。');
    return this.bridge.dp200;
  }

  getSettings(): Promise<SystemSettings | null> {
    return this.readPage(bridge => bridge.getSettings(), null);
  }

  getAutomation(statusOnly = false): Promise<AutomationSnapshot> {
    return this.readPage(bridge => bridge.getAutomation(statusOnly), {
      available: false,
      isRunning: false,
      progress: 0,
      status: '宿主不可用',
      currentStep: null,
      programs: null,
      events: [],
    });
  }

  getDevices(): Promise<import('./src/shared/pss').Device[]> {
    return this.readPage(bridge => bridge.getDevices(), []);
  }

  getReplayFiles(): Promise<import('./src/shared/pss').ReplayFile[]> {
    return this.readPage(bridge => bridge.getReplayFiles(), []);
  }

  async getLogs(afterId?: unknown) {
    const history = this.bootstrap?.logHistory;
    if (afterId !== undefined && (!history || typeof afterId !== 'string' || afterId.length > 40))
      throw new Error('日志游标不可用。');
    if (!history) return this.readPage(bridge => bridge.getLogs(), []);
    const rows = await history.read(cursor => {
      if (this.bootstrap?.logHistory !== history) throw new Error('日志已重置。');
      return this.rustTool('log-page', { cursor });
    });
    if (this.bootstrap?.logHistory !== history) throw new Error('日志已重置。');
    if (afterId === undefined) return rows;
    if (rows.at(-1)?.id === afterId) return null;
    const index = afterId ? rows.findIndex(row => row.id === afterId) : -1;
    return { append: index !== -1, entries: index === -1 ? rows : rows.slice(index + 1) };
  }

  async readManagedSequence() {
    if (!this.bootstrap?.managedSequence) throw new Error('当前宿主不支持读取旧版序列。');
    const draft = await this.rustTool('managed-sequence', {});
    assertExactKeys(draft, ['loop', 'loopCount', 'outputOffAtEnd', 'groups']);
    return draft;
  }

  getTriggerConfig(): Promise<TriggerConfig | null> {
    return this.readPage(bridge => bridge.getTriggerConfig(), null);
  }

  getTriggerStatus(): Promise<TriggerStatus> {
    return this.readPage(bridge => bridge.getTriggerStatus(), {
      isArmed: false,
      isCapturing: false,
      progress: 0,
      status: 'unavailable',
      activeCaptureId: null,
      canArm: false,
      saveError: '宿主适配器连接后才能使用触发服务。',
    });
  }

  getTriggerCaptures(): Promise<TriggerCapture[]> {
    return this.readPage(bridge => bridge.getTriggerCaptures(), []);
  }

  async getTriggerSamples(id: string, cursor: number, limit: number) {
    const bridge = this.bridge;
    if (!bridge) throw new Error('宿主未连接。');
    const result = await bridge.getTriggerSamples(id, cursor, limit);
    if (bridge !== this.bridge) throw new Error('宿主已切换，请重新选择捕获。');
    return result;
  }

  async queryDiagnostics(command: string, expectedSessionId?: unknown): Promise<unknown> {
    if (!DIAG_COMMANDS.has(command)) throw new Error('未知的诊断命令。');
    if (command !== 'snapshot' && (typeof expectedSessionId !== 'string' || !/^[a-f0-9]{32}$/.test(expectedSessionId)))
      throw new Error('请先刷新设备诊断状态。');
    const snapshot = await this.rustTool(command, command === 'snapshot' ? {} : { expectedSessionId });
    if (typeof snapshot.connected !== 'boolean' || snapshot.supportsGatt !== false || snapshot.supportsRawFrames !== false
      || !Array.isArray(snapshot.services) || snapshot.services.length || !Array.isArray(snapshot.frames) || snapshot.frames.length)
      throw new Error('诊断响应无效，请刷新状态。');
    if (command !== 'snapshot' && (snapshot.connected !== true || snapshot.sessionId === expectedSessionId
      || typeof snapshot.sessionId !== 'string' || !/^[a-f0-9]{32}$/.test(snapshot.sessionId)
      || snapshot.measuring !== (command === 'resume-measure')))
      throw new Error('未确认采集状态变化，请刷新诊断。');
    return { ok: true, snapshot };
  }

  openDiagnostics(): { ok: true } | { ok: false; message: string } {
    if (!this.child || !this.bootstrap || this.bootstrap.pipeBroken || this.shuttingDown)
      return { ok: false, message: '本机宿主未就绪，无法打开设备诊断窗口。' };
    try {
      openDiagnosticsWindow();
      return { ok: true };
    } catch {
      return { ok: false, message: '无法打开诊断窗口。' };
    }
  }

  async action(action: HostAction): Promise<ActionResult> {
    const bridge = this.bridge;
    if (!bridge) return NO_HOST_ACTION_RESULT;
    if (action.type === 'simulation-stop' || action.type === 'simulation-load' || action.type === 'clear-host-logs') {
      const { type, ...body } = action;
      if (type !== 'clear-host-logs') {
        const state = await this.getState();
        if (bridge !== this.bridge || state.sourceKind !== 'simulation' || state.isAutomationRunning
          || state.sessionId !== action.expectedSessionId) throw new Error('当前仿真会话已切换或正在运行程序。');
      }
      const value = await this.rustTool(type, body);
      const after = value.state as Partial<ApiState> | undefined;
      if (value.outcome !== 'confirmed' || bridge !== this.bridge || !after
        || (type !== 'clear-host-logs' && value.sessionId !== action.expectedSessionId)
        || (type === 'simulation-stop' && (after.sourceKind !== 'none' || after.isConnected !== false))
        || (type === 'simulation-load' && (after.sessionId !== action.expectedSessionId || after.sourceKind !== 'simulation'
          || after.simulationLoad?.profile !== action.profile || after.simulationLoad?.ohms !== action.ohms)))
        throw new Error('宿主未确认操作，请刷新状态。');
      if (type === 'clear-host-logs' && this.bootstrap?.logHistory) this.bootstrap.logHistory = new RustLogHistory();
      return { ok: true, commandSent: false, message: '宿主已确认操作。' };
    }
    if (action.type === 'set-output' || action.type === 'set-setpoint' || action.type === 'apply-preset' || action.type === 'emergency-stop'
      || action.type === 'set-recording' || action.type === 'run-automation' || action.type === 'stop-automation'
      || action.type === 'arm-trigger' || action.type === 'scan-devices' || action.type === 'connect-device' || action.type === 'disconnect-device'
      || action.type === 'simulation-limits' || action.type === 'clear-simulation-fault'
      || action.type === 'start-simulation' || action.type === 'start-replay' || action.type === 'stop-replay') {
      await this.getState();
    }
    if (this.bridge !== bridge || this.shuttingDown) throw new Error('宿主已切换，操作取消。');
    const result = await bridge.action(action);
    if (this.bridge !== bridge || this.shuttingDown)
      throw new Error('宿主已切换，操作结果未确认，请核对状态。未自动重试。');
    return result;
  }
}

const hostController = new HostController(
  null,
  app.isPackaged || Boolean(process.env.PSS_BACKEND_EXE?.trim()) || process.argv.includes('--electron-host'),
);

function assertExactKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key)))
    throw new Error('已拒绝字段缺失或包含非预期字段的 IPC 数据。');
}

function validateHostAction(input: unknown): HostAction {
  const value = record(input);
  if (typeof value.type !== 'string') throw new Error('已拒绝未指定类型的 IPC 操作。');
  const keysByType: Record<HostAction['type'], string[]> = {
    'set-output': ['type', 'enabled'],
    'emergency-stop': ['type', 'expectedSessionId'],
    'save-local-preset': ['type', 'preset'],
    'save-trigger-capture': ['type', 'captureId'],
    'simulation-limits': ['type', 'expectedSessionId', 'ovp', 'ocp', 'opp'],
    'clear-simulation-fault': ['type', 'expectedSessionId'],
    'set-setpoint': ['type', 'setpoint', 'expectedSessionId', 'baseline'],
    'set-recording': ['type', 'enabled'],
    'apply-preset': ['type', 'presetId'],
    'save-settings': ['type'],
    'update-refresh': ['type', 'meterIndex', 'waveIndex'],
    'save-automation': ['type', 'program', 'programs'],
    'run-automation': ['type', 'program', 'expectedSessionId', 'expectedProgram'],
    'stop-automation': ['type', 'expectedSessionId'],
    'save-trigger-config': ['type', 'config'],
    'arm-trigger': ['type', 'enabled'],
    'scan-devices': ['type', 'enabled'],
    'connect-device': ['type', 'address'],
    'disconnect-device': ['type'],
    'clear-host-logs': ['type'],
    'simulation-load': ['type', 'expectedSessionId', 'profile', 'ohms'],
    'simulation-stop': ['type', 'expectedSessionId'],
    'start-simulation': ['type'],
    'start-replay': ['type', 'fileName'],
    'stop-replay': ['type'],
  };
  const type = value.type as HostAction['type'];
  const keys = keysByType[type];
  if (!Object.hasOwn(keysByType, type)) throw new Error('已拒绝未知的 IPC 操作。');
  assertExactKeys(value, keys);
  if (keys.includes('expectedSessionId') && (typeof value.expectedSessionId !== 'string' || !/^[a-f0-9]{32}$/i.test(value.expectedSessionId)))
    throw new Error('设备会话无效。');
  if (type === 'save-trigger-capture') checkCaptureId(value.captureId);
  if (type === 'simulation-load' && (![0, 1, 2].some(p => p === value.profile) || typeof value.ohms !== 'number'
    || !Number.isFinite(value.ohms) || value.ohms < 0.2 || value.ohms > 100000)) throw new Error('仿真负载超出范围。');
  if (type === 'simulation-limits' && ![value.ovp, value.ocp, value.opp].every(x => typeof x === 'number' && Number.isFinite(x) && x > 0))
    throw new Error('仿真限值必须是正数。');
  if (type === 'save-local-preset') {
    const preset = record(value.preset);
    assertExactKeys(preset, ['index', 'name', 'voltage', 'current', 'enabled']);
    if (typeof preset.index !== 'number' || !Number.isInteger(preset.index) || preset.index < 0 || preset.index > 9
      || typeof preset.name !== 'string' || !preset.name.trim() || preset.name.length > 64 || typeof preset.enabled !== 'boolean'
      || typeof preset.voltage !== 'number' || !Number.isFinite(preset.voltage) || preset.voltage < 0 || preset.voltage > 30
      || typeof preset.current !== 'number' || !Number.isFinite(preset.current) || preset.current < 0 || preset.current > 10)
      throw new Error('本地预设名称、编号或范围无效。');
    preset.name = preset.name.trim();
  }

  if (type === 'set-output' || type === 'set-recording' || type === 'arm-trigger' || type === 'scan-devices') {
    if (typeof value.enabled !== 'boolean') throw new Error('已拒绝非布尔类型的 IPC 操作值。');
  } else if (type === 'set-setpoint') {
    if (typeof value.expectedSessionId !== 'string' || !value.expectedSessionId || value.expectedSessionId === 'none')
      throw new Error('缺少有效的设备会话。');
    for (const pair of [value.setpoint, value.baseline]) {
      const setpoint = record(pair);
      assertExactKeys(setpoint, ['voltageV', 'currentLimitA']);
      if (typeof setpoint.voltageV !== 'number' || !Number.isFinite(setpoint.voltageV)
        || typeof setpoint.currentLimitA !== 'number' || !Number.isFinite(setpoint.currentLimitA))
        throw new Error('已拒绝无效的 IPC 设定值。');
    }
  } else if (type === 'apply-preset') {
    if (typeof value.presetId !== 'number' || !Number.isInteger(value.presetId) || value.presetId < 0 || value.presetId > 9)
      throw new Error('已拒绝无效的预设索引。');
  } else if (type === 'update-refresh') {
    if (![0, 1, 2].includes(Number(value.meterIndex)) || !Number.isInteger(value.meterIndex)
      || ![0, 1, 2].includes(Number(value.waveIndex)) || !Number.isInteger(value.waveIndex))
      throw new Error('已拒绝无效的采样索引。');
  } else if (type === 'save-automation' || type === 'run-automation') {
    if (type === 'run-automation') record(value.expectedProgram);
    if (typeof value.program !== 'string' || !['sequence', 'sweep', 'timer'].includes(value.program)) throw new Error('已拒绝未知的自动化程序。');
    if (type === 'save-automation') {
      const programs = record(value.programs);
      assertExactKeys(programs, ['sequence', 'sweep', 'timer']);
      record(programs[value.program as keyof typeof programs]);
    }
  } else if (type === 'connect-device') {
    if (typeof value.address !== 'string' || !/^[0-9A-F]{12}$/.test(value.address)) throw new Error('已拒绝无效的已发现设备地址。');
  } else if (type === 'start-replay') {
    if (typeof value.fileName !== 'string' || value.fileName.length > 128 || !/^[A-Za-z0-9_.-]+\.csv$/i.test(value.fileName)
      || value.fileName === '.csv' || value.fileName === '..csv') throw new Error('已拒绝无效的回放文件名。');
  } else if (type === 'save-trigger-config') {
    record(value.config);
  }

  return value as unknown as HostAction;
}

function validateSampleQuery(input: unknown, compact = false): SampleQuery | undefined {
  if (input === undefined) return undefined;
  const query = record(input);
  if (Object.keys(query).some(key => key !== 'limit' && key !== 'epoch' && key !== 'cursor' && (compact || key !== 'since')))
    throw new Error('已拒绝包含非预期字段的 IPC 采样查询。');
  if (query.limit !== undefined && (typeof query.limit !== 'number' || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > (compact ? 8192 : 2000)))
    throw new Error('已拒绝无效的 IPC 采样数量限制。');
  if (query.since !== undefined && (typeof query.since !== 'number' || !Number.isFinite(query.since)))
    throw new Error('已拒绝无效的 IPC 采样游标。');
  if ('cursor' in query || 'epoch' in query) {
    if (!validCursor(query.cursor) || query.epoch === undefined || (query.epoch === null && query.cursor !== 0) || 'since' in query)
      throw new Error('请提供一致的波形采集标识和游标。');
    if (query.epoch !== null) checkCaptureId(query.epoch);
  }
  return query as SampleQuery;
}

function isTrustedRendererUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return false;
    if (url.protocol === `${APP_SCHEME}:` && url.host === 'app') return true;
    if (!DEV_RENDERER_ORIGIN || url.origin !== DEV_RENDERER_ORIGIN) return false;
    return url.protocol === 'http:'
      && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

function assertTrustedFrame(event: Electron.IpcMainInvokeEvent): void {
  if (event.senderFrame !== event.sender.mainFrame || !isTrustedRendererUrl(event.senderFrame.url)) {
    throw new Error('已拒绝来自不受信任渲染框架的 IPC 请求。');
  }
}

function registerIpcHandlers(): void {
  const on = <TArgs extends unknown[], TResult>(
    channel: string,
    handler: (...args: TArgs) => TResult | Promise<TResult>,
  ) => {
    ipcMain.handle(channel, (event, ...args: TArgs) => {
      assertTrustedFrame(event);
      return handler(...args);
    });
  };

  const onDp200 = <K extends keyof Dp200Api>(
    method: K, count: Parameters<Dp200Api[K]>['length'],
    call: (api: Dp200Api, ...args: Parameters<Dp200Api[K]>) => ReturnType<Dp200Api[K]>,
  ) => {
    type Snapshot = Awaited<ReturnType<Dp200Api[K]>>;
    on(IPC_CHANNELS[method], async (...args: Parameters<Dp200Api[K]>): Promise<Dp200Reply<Snapshot>> => {
      try {
        if (args.length !== count) throw new Dp200Error('设备请求参数数量不正确。');
        const api = hostController.dp200;
        const snapshot = await call(api, ...args);
        if (api !== hostController.dp200) throw new Dp200Error('宿主已切换，请重新读取设备。');
        return { ok: true, snapshot };
      } catch (error) {
        return { ok: false, message: error instanceof Dp200Error ? error.message : '设备通信未完成，请重新读取并核对设备状态。' };
      }
    });
  };
  onDp200('readDp200Settings', 1, (api, ...args) => api.readDp200Settings(...args));
  onDp200('readDp200Presets', 1, (api, ...args) => api.readDp200Presets(...args));
  onDp200('saveDp200Settings', 3, (api, ...args) => api.saveDp200Settings(...args));
  onDp200('saveDp200Preset', 4, (api, ...args) => api.saveDp200Preset(...args));
  onDp200('selectDp200Preset', 3, (api, ...args) => api.selectDp200Preset(...args));
  onDp200('clearDp200Statistics', 1, (api, ...args) => api.clearDp200Statistics(...args));
  onDp200('readDp200Details', 1, (api, ...args) => api.readDp200Details(...args));
  onDp200('readDp200BluetoothName', 1, (api, ...args) => api.readDp200BluetoothName(...args));
  onDp200('saveDp200BluetoothName', 3, (api, ...args) => api.saveDp200BluetoothName(...args));

  on(IPC_CHANNELS.getState, () => hostController.getState());
  on(IPC_CHANNELS.getLatest, () => hostController.getLatest());
  on(IPC_CHANNELS.getSamples, (query: unknown) => hostController.getSamples(validateSampleQuery(query)));
  on(IPC_CHANNELS.getWaveBlock, (query: unknown) => hostController.getWaveBlock(query));
  on(IPC_CHANNELS.getCaptureBlock, (id: string, cursor: number, limit: number) => hostController.getCaptureBlock(id, cursor, limit));
  on(IPC_CHANNELS.getSettings, () => hostController.getSettings());
  on(IPC_CHANNELS.getAutomation, (statusOnly?: unknown) => hostController.getAutomation(statusOnly === true));
  on(IPC_CHANNELS.readManagedSequence, () => hostController.readManagedSequence());
  on(IPC_CHANNELS.getDevices, () => hostController.getDevices());
  on(IPC_CHANNELS.getReplayFiles, () => hostController.getReplayFiles());
  on(IPC_CHANNELS.getLogs, (afterId?: unknown) => hostController.getLogs(afterId));
  on(IPC_CHANNELS.getTriggerConfig, () => hostController.getTriggerConfig());
  on(IPC_CHANNELS.getTriggerStatus, () => hostController.getTriggerStatus());
  on(IPC_CHANNELS.getTriggerSamples, (id: string, cursor: number, limit: number) => hostController.getTriggerSamples(id, cursor, limit));
  on(IPC_CHANNELS.openDiagnostics, () => hostController.openDiagnostics());
  ipcMain.handle(IPC_CHANNELS.diagCommand, (event, command: unknown, expectedSessionId?: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame || !diagnosticsWindow
      || event.sender !== diagnosticsWindow.webContents || !isTrustedDiagnosticsUrl(event.senderFrame.url)) {
      throw new Error('已拒绝非诊断窗口的访问。');
    }
    if (typeof command !== 'string' || !DIAG_COMMANDS.has(command)) throw new Error('未知的诊断命令。');
    return hostController.queryDiagnostics(command, expectedSessionId);
  });
  on(IPC_CHANNELS.getTriggerCaptures, () => hostController.getTriggerCaptures());
  on(IPC_CHANNELS.copyAgentPrompt, () => hostController.copyAgentPrompt());
  on(IPC_CHANNELS.copyApiToken, () => hostController.copyApiToken());
  on(IPC_CHANNELS.restartHost, () => hostController.restart());
  on(IPC_CHANNELS.action, (action: unknown) => hostController.action(validateHostAction(action)));
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

async function registerApplicationProtocol(): Promise<void> {
  const rendererRoot = path.resolve(__dirname, '../renderer');
  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== 'app' || request.method !== 'GET') {
      return new Response('未找到', { status: 404 });
    }

    let requestedPath: string;
    try {
      requestedPath = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    } catch {
      return new Response('请求无效', { status: 400 });
    }

    const targetPath = path.resolve(rendererRoot, requestedPath);
    const relativePath = path.relative(rendererRoot, targetPath);
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return new Response('禁止访问', { status: 403 });
    }

    try {
      const body = await readFile(targetPath);
      const headers = new Headers({
        'Content-Type': MIME_TYPES[path.extname(targetPath).toLowerCase()] ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': PRODUCTION_CSP,
        'Referrer-Policy': 'no-referrer',
      });
      return new Response(new Uint8Array(body), { status: 200, headers });
    } catch {
      return new Response('未找到', { status: 404 });
    }
  });
}

let diagnosticsWindow: BrowserWindow | null = null;
const DIAG_COMMANDS = new Set(['snapshot', 'stop-measure', 'resume-measure']);

function openDiagnosticsWindow(): void {
  if (diagnosticsWindow && !diagnosticsWindow.isDestroyed()) {
    if (diagnosticsWindow.isMinimized()) diagnosticsWindow.restore();
    diagnosticsWindow.focus();
    return;
  }
  const window = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 880,
    minHeight: 600,
    title: '设备诊断 · 伏序 VoltHelm',
    icon: path.join(__dirname, '../../build/icon.ico'),
    backgroundColor: '#0b0b0f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/diagnostics.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });
  diagnosticsWindow = window;
  window.removeMenu();
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedDiagnosticsUrl(targetUrl)) event.preventDefault();
  });
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => { if (diagnosticsWindow === window) diagnosticsWindow = null; });

  const devRendererUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL;
  if (devRendererUrl && isTrustedRendererUrl(devRendererUrl)) {
    void window.loadURL(`${DEV_RENDERER_ORIGIN}/diagnostics.html`);
  } else {
    void window.loadURL('pss://app/diagnostics.html');
  }
}

function isTrustedDiagnosticsUrl(rawUrl: string): boolean {
  if (!isTrustedRendererUrl(rawUrl)) return false;
  try {
    return new URL(rawUrl).pathname.endsWith('/diagnostics.html');
  } catch {
    return false;
  }
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1120,
    minHeight: 720,
    title: '伏序 VoltHelm · DP200',
    icon: path.join(__dirname, '../../build/icon.ico'),
    backgroundColor: '#0b0b0f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });

  window.removeMenu();
  // Clipboard access is limited to the fixed main-process copy operations.
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) event.preventDefault();
  });
  window.once('ready-to-show', () => window.show());

  const devRendererUrl = !app.isPackaged && process.env.ELECTRON_RENDERER_URL;
  if (devRendererUrl && isTrustedRendererUrl(devRendererUrl)) {
    void window.loadURL(devRendererUrl);
  } else {
    void window.loadURL('pss://app/index.html');
  }

  return window;
}

app.whenReady().then(async () => {
  // Branding must not move the existing profile or override an isolated --user-data-dir.
  const userData = app.getPath('userData');
  app.setName('VoltHelm');
  app.setPath('userData', userData);
  app.setAppUserModelId('studio.powersupply.desktop');
  Menu.setApplicationMenu(null);
  hostController.start();
  await registerApplicationProtocol();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let shutdown: 'running' | 'draining' | 'done' = 'running';
app.on('before-quit', (event) => {
  if (shutdown === 'done') return;
  event.preventDefault();
  if (shutdown === 'draining') return;
  shutdown = 'draining';
  void hostController.shutdown().finally(() => {
    shutdown = 'done';
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  ipcMain.removeHandler(IPC_CHANNELS.getState);
  ipcMain.removeHandler(IPC_CHANNELS.getLatest);
  ipcMain.removeHandler(IPC_CHANNELS.getSamples);
  ipcMain.removeHandler(IPC_CHANNELS.getWaveBlock);
  ipcMain.removeHandler(IPC_CHANNELS.getCaptureBlock);
  ipcMain.removeHandler(IPC_CHANNELS.getSettings);
  ipcMain.removeHandler(IPC_CHANNELS.readDp200Settings);
  ipcMain.removeHandler(IPC_CHANNELS.readDp200Presets);
  ipcMain.removeHandler(IPC_CHANNELS.saveDp200Settings);
  ipcMain.removeHandler(IPC_CHANNELS.saveDp200Preset);
  ipcMain.removeHandler(IPC_CHANNELS.getAutomation);
  ipcMain.removeHandler(IPC_CHANNELS.readManagedSequence);
  ipcMain.removeHandler(IPC_CHANNELS.getDevices);
  ipcMain.removeHandler(IPC_CHANNELS.getReplayFiles);
  ipcMain.removeHandler(IPC_CHANNELS.getLogs);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerConfig);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerStatus);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerCaptures);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerSamples);
  ipcMain.removeHandler(IPC_CHANNELS.openDiagnostics);
  ipcMain.removeHandler(IPC_CHANNELS.diagCommand);
  ipcMain.removeHandler(IPC_CHANNELS.copyAgentPrompt);
  ipcMain.removeHandler(IPC_CHANNELS.copyApiToken);
  ipcMain.removeHandler(IPC_CHANNELS.restartHost);
  ipcMain.removeHandler(IPC_CHANNELS.action);
});
