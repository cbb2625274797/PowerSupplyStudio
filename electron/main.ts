import { app, BrowserWindow, ipcMain, protocol } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type {
  ActionResult,
  AppState,
  AutomationSnapshot,
  HostAction,
  HostBridgeStatus,
  LogEntry,
  SampleQuery,
  SystemSettings,
  Telemetry,
  TelemetrySample,
  TriggerCapture,
  TriggerConfig,
  TriggerStatus,
} from './src/shared/pss';
import { IPC_CHANNELS, NO_HOST_ACTION_RESULT } from './src/shared/pss';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SCHEME = 'pss';
const DEV_RENDERER_ORIGIN = process.env.ELECTRON_RENDERER_URL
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

/**
 * Integration seam for the backend host process. A future adapter can implement
 * this interface; this scaffold deliberately has no network or device adapter.
 */
interface HostBridge {
  getState(): Promise<AppState>;
  getLatest(): Promise<Telemetry | null>;
  getSamples(query?: SampleQuery): Promise<import('./src/shared/pss').TelemetryBatch>;
  getSettings(): Promise<SystemSettings | null>;
  getAutomation(): Promise<AutomationSnapshot>;
  getDevices(): Promise<import('./src/shared/pss').Device[]>;
  getReplayFiles(): Promise<import('./src/shared/pss').ReplayFile[]>;
  getLogs(): Promise<LogEntry[]>;
  getTriggerConfig(): Promise<TriggerConfig | null>;
  getTriggerStatus(): Promise<TriggerStatus>;
  getTriggerCaptures(): Promise<TriggerCapture[]>;
  action(action: HostAction): Promise<ActionResult>;
}

interface HostBootstrapCredentials {
  endpoint: string;
  token: string;
}

interface ApiState {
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
  isAutomationRunning: boolean;
  model: string | null;
  transport: string | null;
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
  return {
    voltageV: typeof sample.voltage === 'number' ? sample.voltage : null,
    currentA: typeof sample.current === 'number' ? sample.current : null,
    powerW: typeof sample.power === 'number' ? sample.power : null,
    temperatureC: typeof sample.temperature === 'number' ? sample.temperature : null,
    sampledAt: timestamp(sample.timestamp),
    energyWh: typeof sample.energyWh === 'number' && Number.isFinite(sample.energyWh) ? sample.energyWh : null,
    capacityAh: typeof sample.capacityAh === 'number' && Number.isFinite(sample.capacityAh) ? sample.capacityAh : null,
    outputOn: typeof sample.outputOn === 'boolean' ? sample.outputOn : null,
  };
}

function mapSample(value: unknown, sequence: number): TelemetrySample {
  return { ...mapTelemetry(value)!, sequence };
}

function mapState(value: unknown): AppState {
  const state = record(value) as unknown as ApiState;
  const fault = state.fault;
  const sourceLabels = { none: '无数据源', hardware: '硬件', simulation: '仿真', replay: '回放' } as const;
  return {
    connection: {
      mode: state.isConnected ? 'connected' : 'disconnected',
      hostBridge: 'ready',
      deviceName: state.model,
      detail: fault ?? (state.isConnected ? `${state.transport ?? '设备'} · ${sourceLabels[state.sourceKind]}` : state.sourceKind === 'none' ? '当前没有活动设备会话。' : sourceLabels[state.sourceKind]),
    },
    fault: fault ? { active: true, code: 'FAULT', message: fault, occurredAt: null } : { active: false, code: null, message: null, occurredAt: null },
    outputEnabled: state.outputOn,
    setpoint: state.voltageSetpoint == null || state.currentSetpoint == null ? null : { voltageV: state.voltageSetpoint, currentLimitA: state.currentSetpoint },
    protections: state.limits ? { ovpV: state.limits.ovp, ocpA: state.limits.ocp, otpC: null } : null,
    recording: state.isRecording,
    capturedAt: Date.now(),
    sessionId: state.sessionId && state.sessionId !== 'none' ? state.sessionId : null,
    sourceKind: state.sourceKind,
    controlSurface: state.controlSurface as AppState['controlSurface'],
    isScanning: state.isScanning,
    isBusy: state.isBusy,
    isAutomationRunning: state.isAutomationRunning,
    canControl: state.canControl,
    hasTelemetry: state.hasTelemetry,
    isReplaying: state.isReplaying,
    automationStatus: state.automationStatus,
    automationProgress: state.automationProgress,
  };
}

class HttpHostBridge implements HostBridge {
  private state: AppState | null = null;
  private cursor = 0;
  private epoch: string | null = null;

  constructor(private readonly credentials: HostBootstrapCredentials) {}

  private async request(pathname: string, method = 'GET', body?: unknown, idempotent = false): Promise<unknown> {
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
    if (!response.ok) {
      const error = record(payload);
      throw new Error(typeof error.message === 'string' ? error.message : `本地宿主请求失败（${response.status}）。`);
    }
    return payload;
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
    const result = record(await this.request(`/api/v1/telemetry/samples?cursor=${this.cursor}&limit=${limit}${this.epoch ? `&epoch=${encodeURIComponent(this.epoch)}` : ''}`));
    const epoch = String(result.epoch);
    const requested = Number(result.requestedCursor);
    const lostSamples = Number(result.lostSamples) || 0;
    const reset = this.epoch !== epoch || lostSamples > 0 || requested !== this.cursor;
    if (reset) this.cursor = Number(result.oldestCursor);
    this.epoch = epoch;
    const rows = Array.isArray(result.samples) ? result.samples : [];
    const mapped = rows.map((item, index) => mapSample(item, this.cursor + index));
    this.cursor = Number(result.nextCursor);
    return { epoch, lostSamples, samples: mapped };
  }

  async getSettings(): Promise<SystemSettings> {
    const [settings, state] = await Promise.all([this.request('/api/v1/settings'), this.request('/api/v1/state')]);
    const result = record(settings);
    const current = mapState(state);
    this.state = current;
    return {
      voltageSetpoint: Number(result.voltageSetpoint), currentSetpoint: Number(result.currentSetpoint),
      meterIndex: Number(result.meterIndex), waveIndex: Number(result.waveIndex),
      presets: (Array.isArray(result.presets) ? result.presets : []) as SystemSettings['presets'],
      sampleRateHz: Number.isFinite(Number((state as Record<string, unknown>).sampleRateHz)) ? Number((state as Record<string, unknown>).sampleRateHz) : null,
      transport: current.connection.mode === 'connected' ? String((state as Record<string, unknown>).transport ?? '') || null : null,
      deviceAddress: null, firmwareVersion: null,
    };
  }

  async getAutomation(): Promise<AutomationSnapshot> {
    const [status, programs] = await Promise.all([this.request('/api/v1/automation'), this.request('/api/v1/automation/programs')]);
    const run = record(status);
    return { available: true, isRunning: Boolean(run.isRunning), progress: Number(run.progress) || 0,
      status: String(run.status ?? ''), currentStep: typeof run.currentStep === 'string' ? run.currentStep : null,
      programs: programs as AutomationSnapshot['programs'], events: (Array.isArray(run.events) ? run.events : []).map((item) => {
        const event = record(item); return { timestamp: timestamp(event.timestamp) ?? Date.now(), level: String(event.level ?? 'info'), message: String(event.message ?? '') };
      }) };
  }

  async getDevices(): Promise<import('./src/shared/pss').Device[]> {
    return (await this.request('/api/v1/ble/devices')) as import('./src/shared/pss').Device[];
  }

  async getReplayFiles(): Promise<import('./src/shared/pss').ReplayFile[]> {
    return (await this.request('/api/v1/replay/files')) as import('./src/shared/pss').ReplayFile[];
  }

  async getLogs(): Promise<LogEntry[]> {
    const values = await this.request('/api/v1/logs?limit=100');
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
        sampleCount: Number(item.sampleCount) || 0, csvFileName: typeof item.csvFileName === 'string' ? item.csvFileName : null };
    });
  }

  async action(action: HostAction): Promise<ActionResult> {
    switch (action.type) {
      case 'set-output': return this.mutate('/api/v1/control/output', 'PUT', { expectedSessionId: this.session(), enabled: action.enabled });
      case 'emergency-stop': {
        const result = await this.mutate('/api/v1/control/emergency-stop', 'POST', { expectedSessionId: this.session() });
        return { ...result, message: '紧急关闭输出已确认。' };
      }
      case 'set-setpoint': return this.mutate('/api/v1/control/setpoints', 'PUT', { expectedSessionId: this.session(), voltage: action.setpoint.voltageV, current: action.setpoint.currentLimitA });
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
      case 'run-automation': return this.mutate('/api/v1/automation/run', 'POST', { expectedSessionId: this.session(), program: action.program });
      case 'stop-automation': return this.mutate('/api/v1/automation/stop', 'POST', { expectedSessionId: this.session() });
      case 'save-trigger-config': return this.mutate('/api/v1/trigger/config', 'PUT', action.config);
      case 'arm-trigger': return this.mutate(`/api/v1/trigger/${action.enabled ? 'arm' : 'disarm'}`, 'POST', { expectedSessionId: this.session() });
      case 'scan-devices': {
        const state = await this.getState();
        return this.mutate(`/api/v1/ble/scan/${state.isScanning ? 'stop' : 'start'}`, 'POST', {});
      }
      case 'connect-device': return this.mutate('/api/v1/ble/connect', 'POST', { address: action.address });
      case 'disconnect-device': return this.mutate('/api/v1/ble/disconnect', 'POST', { expectedSessionId: this.session() });
      case 'start-simulation': return this.mutate('/api/v1/simulation/start', 'POST', {});
      case 'start-replay': return this.mutate('/api/v1/replay/start', 'POST', { fileName: action.fileName });
      case 'stop-replay': return this.mutate('/api/v1/replay/stop', 'POST', {});
    }
  }
}


function resolveBackendExecutable(): string | null {
  const configuredPath = process.env.PSS_BACKEND_EXE?.trim();
  const candidate = configuredPath
    ? path.resolve(configuredPath)
    : app.isPackaged
      ? path.join(process.resourcesPath, 'backend', 'PowerSupplyStudio.exe')
      : null;
  return candidate && existsSync(candidate) ? candidate : null;
}

class HostController {
  private child: ReturnType<typeof spawn> | null = null;
  private bootstrap: HostBootstrapCredentials | null = null;
  private bridge: HostBridge | null;
  private statusDetail = '宿主桥接尚未配置。';
  private processExited = false;
  private shuttingDown = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private autoRestartAttempts = 0;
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
      this.statusDetail = '已请求启动宿主，但 PSS_BACKEND_EXE 或安装资源中没有找到后端可执行文件。';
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
    this.statusDetail = '宿主进程正在启动，等待初始化信息。';

    let stdoutBuffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) this.consumeBootstrapLine(line);
    });
    // Drain stderr without forwarding it to renderer or logs.
    child.stderr?.on('data', () => undefined);
    child.once('spawn', () => {
      if (this.child !== child) return;
      this.statusDetail = '宿主进程已启动，等待初始化信息。';
    });
    child.once('error', () => {
      if (this.child !== child) return;
      this.handleUnexpectedExit(child, '宿主进程启动失败或意外退出。');
    });
    child.once('exit', () => {
      if (this.child !== child) return;
      if (stdoutBuffer) this.consumeBootstrapLine(stdoutBuffer);
      this.handleUnexpectedExit(child, '宿主进程已退出，正在自动重启…');
    });
  }

  private handleUnexpectedExit(child: ReturnType<typeof spawn>, detail: string): void {
    if (this.child !== child) return;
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
      this.statusDetail = '宿主进程多次退出；请点击“重新启动宿主”。';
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

  private consumeBootstrapLine(line: string): void {
    const prefix = 'PSS_ELECTRON_BOOTSTRAP ';
    if (!line.startsWith(prefix)) return;
    try {
      const payload: unknown = JSON.parse(line.slice(prefix.length));
      if (typeof payload !== 'object' || payload === null) return;
      const record = payload as Record<string, unknown>;
      if (typeof record.endpoint !== 'string' || typeof record.token !== 'string' || !/^[0-9a-fA-F]{64}$/.test(record.token)) return;
      const endpoint = new URL(record.endpoint);
      if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.port === ''
        || endpoint.pathname !== '/' || endpoint.search !== '' || endpoint.hash !== '' || endpoint.username !== '' || endpoint.password !== '') return;
      this.bootstrap = { endpoint: endpoint.toString(), token: record.token };
      this.bridge = new HttpHostBridge(this.bootstrap);
      this.autoRestartAttempts = 0;
      this.processExited = false;
      this.statusDetail = '本地宿主桥接已就绪。';
    } catch {
      // Ignore malformed or incomplete bootstrap lines without exposing their content.
    }
  }

  private async stopChild(child: ReturnType<typeof spawn>, timeoutMs = 15000): Promise<void> {
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(forceCloseTimer);
        resolve();
      };
      const forceCloseTimer = globalThis.setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish();
      }, timeoutMs);
      child.once('exit', finish);
      child.once('error', finish);
      try {
        child.stdin?.write('\n');
        child.stdin?.end();
      } catch {
        try { child.kill(); } catch { /* already gone */ }
        finish();
      }
    });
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
    this.clearRestartTimer();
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
    if (this.bridge) return this.bridge.getState();
    const receivedBootstrap = this.bootstrap !== null;
    return Promise.resolve({
      connection: { mode: 'disconnected', hostBridge: this.bridgeStatus, deviceName: null, detail: receivedBootstrap ? '正在等待宿主状态。' : this.statusDetail },
      fault: null, outputEnabled: null, setpoint: null, protections: null, recording: null, capturedAt: null,
      sessionId: null, sourceKind: 'none', controlSurface: 'none', isScanning: false, isBusy: false, isAutomationRunning: false,
      canControl: false, hasTelemetry: false, isReplaying: false, automationStatus: null, automationProgress: null,
    });
  }

  getLatest(): Promise<Telemetry | null> {
    return this.bridge?.getLatest() ?? Promise.resolve(null);
  }

  getSamples(query?: SampleQuery): Promise<import('./src/shared/pss').TelemetryBatch> {
    return this.bridge?.getSamples(query) ?? Promise.resolve({ epoch: '', lostSamples: 0, samples: [] });
  }

  getSettings(): Promise<SystemSettings | null> {
    return this.bridge?.getSettings() ?? Promise.resolve(null);
  }

  getAutomation(): Promise<AutomationSnapshot> {
    return this.bridge?.getAutomation() ?? Promise.resolve({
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
    return this.bridge?.getDevices() ?? Promise.resolve([]);
  }

  getReplayFiles(): Promise<import('./src/shared/pss').ReplayFile[]> {
    return this.bridge?.getReplayFiles() ?? Promise.resolve([]);
  }

  getLogs(): Promise<LogEntry[]> {
    return this.bridge?.getLogs() ?? Promise.resolve([]);
  }

  getTriggerConfig(): Promise<TriggerConfig | null> {
    return this.bridge?.getTriggerConfig() ?? Promise.resolve(null);
  }

  getTriggerStatus(): Promise<TriggerStatus> {
    return this.bridge?.getTriggerStatus() ?? Promise.resolve({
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
    return this.bridge?.getTriggerCaptures() ?? Promise.resolve([]);
  }

  async action(action: HostAction): Promise<ActionResult> {
    if (!this.bridge) return NO_HOST_ACTION_RESULT;
    if (action.type === 'set-output' || action.type === 'set-setpoint' || action.type === 'apply-preset' || action.type === 'emergency-stop'
      || action.type === 'set-recording' || action.type === 'run-automation' || action.type === 'stop-automation'
      || action.type === 'arm-trigger' || action.type === 'connect-device' || action.type === 'disconnect-device'
      || action.type === 'start-simulation' || action.type === 'start-replay' || action.type === 'stop-replay') {
      await this.getState();
    }
    return this.bridge.action(action);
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
    'emergency-stop': ['type'],
    'set-setpoint': ['type', 'setpoint'],
    'set-recording': ['type', 'enabled'],
    'apply-preset': ['type', 'presetId'],
    'save-settings': ['type'],
    'update-refresh': ['type', 'meterIndex', 'waveIndex'],
    'save-automation': ['type', 'program', 'programs'],
    'run-automation': ['type', 'program'],
    'stop-automation': ['type'],
    'save-trigger-config': ['type', 'config'],
    'arm-trigger': ['type', 'enabled'],
    'scan-devices': ['type'],
    'connect-device': ['type', 'address'],
    'disconnect-device': ['type'],
    'start-simulation': ['type'],
    'start-replay': ['type', 'fileName'],
    'stop-replay': ['type'],
  };
  const type = value.type as HostAction['type'];
  const keys = keysByType[type];
  if (!keys) throw new Error('已拒绝未知的 IPC 操作。');
  assertExactKeys(value, keys);

  if (type === 'set-output' || type === 'set-recording' || type === 'arm-trigger') {
    if (typeof value.enabled !== 'boolean') throw new Error('已拒绝非布尔类型的 IPC 操作值。');
  } else if (type === 'set-setpoint') {
    const setpoint = record(value.setpoint);
    assertExactKeys(setpoint, ['voltageV', 'currentLimitA']);
    if (typeof setpoint.voltageV !== 'number' || !Number.isFinite(setpoint.voltageV)
      || typeof setpoint.currentLimitA !== 'number' || !Number.isFinite(setpoint.currentLimitA))
      throw new Error('已拒绝无效的 IPC 设定值。');
  } else if (type === 'apply-preset') {
    if (typeof value.presetId !== 'number' || !Number.isInteger(value.presetId) || value.presetId < 0 || value.presetId > 9)
      throw new Error('已拒绝无效的预设索引。');
  } else if (type === 'update-refresh') {
    if (![0, 1, 2].includes(Number(value.meterIndex)) || !Number.isInteger(value.meterIndex)
      || ![0, 1, 2].includes(Number(value.waveIndex)) || !Number.isInteger(value.waveIndex))
      throw new Error('已拒绝无效的采样索引。');
  } else if (type === 'save-automation' || type === 'run-automation') {
    if (!['sequence', 'sweep', 'timer'].includes(String(value.program))) throw new Error('已拒绝未知的自动化程序。');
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

function validateSampleQuery(input: unknown): SampleQuery | undefined {
  if (input === undefined) return undefined;
  const query = record(input);
  if (Object.keys(query).some((key) => key !== 'limit' && key !== 'since'))
    throw new Error('已拒绝包含非预期字段的 IPC 采样查询。');
  if (query.limit !== undefined && (typeof query.limit !== 'number' || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 2000))
    throw new Error('已拒绝无效的 IPC 采样数量限制。');
  if (query.since !== undefined && (typeof query.since !== 'number' || !Number.isFinite(query.since)))
    throw new Error('已拒绝无效的 IPC 采样游标。');
  return query as SampleQuery;
}

function isTrustedRendererUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === `${APP_SCHEME}:` && url.hostname === 'app') return true;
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

  on(IPC_CHANNELS.getState, () => hostController.getState());
  on(IPC_CHANNELS.getLatest, () => hostController.getLatest());
  on(IPC_CHANNELS.getSamples, (query: unknown) => hostController.getSamples(validateSampleQuery(query)));
  on(IPC_CHANNELS.getSettings, () => hostController.getSettings());
  on(IPC_CHANNELS.getAutomation, () => hostController.getAutomation());
  on(IPC_CHANNELS.getDevices, () => hostController.getDevices());
  on(IPC_CHANNELS.getReplayFiles, () => hostController.getReplayFiles());
  on(IPC_CHANNELS.getLogs, () => hostController.getLogs());
  on(IPC_CHANNELS.getTriggerConfig, () => hostController.getTriggerConfig());
  on(IPC_CHANNELS.getTriggerStatus, () => hostController.getTriggerStatus());
  on(IPC_CHANNELS.getTriggerCaptures, () => hostController.getTriggerCaptures());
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

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1120,
    minHeight: 720,
    title: 'Power Supply Studio',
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

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) event.preventDefault();
  });
  window.once('ready-to-show', () => window.show());

  const devRendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (devRendererUrl && isTrustedRendererUrl(devRendererUrl)) {
    void window.loadURL(devRendererUrl);
  } else {
    void window.loadURL('pss://app/index.html');
  }

  return window;
}

app.whenReady().then(async () => {
  hostController.start();
  await registerApplicationProtocol();
  registerIpcHandlers();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

let shutdownInProgress = false;
app.on('before-quit', (event) => {
  if (shutdownInProgress) return;
  event.preventDefault();
  shutdownInProgress = true;
  void hostController.shutdown().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  ipcMain.removeHandler(IPC_CHANNELS.getState);
  ipcMain.removeHandler(IPC_CHANNELS.getLatest);
  ipcMain.removeHandler(IPC_CHANNELS.getSamples);
  ipcMain.removeHandler(IPC_CHANNELS.getSettings);
  ipcMain.removeHandler(IPC_CHANNELS.getAutomation);
  ipcMain.removeHandler(IPC_CHANNELS.getDevices);
  ipcMain.removeHandler(IPC_CHANNELS.getReplayFiles);
  ipcMain.removeHandler(IPC_CHANNELS.getLogs);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerConfig);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerStatus);
  ipcMain.removeHandler(IPC_CHANNELS.getTriggerCaptures);
  ipcMain.removeHandler(IPC_CHANNELS.restartHost);
  ipcMain.removeHandler(IPC_CHANNELS.action);
});
