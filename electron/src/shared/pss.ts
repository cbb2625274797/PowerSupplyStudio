export type ConnectionMode = 'disconnected' | 'connecting' | 'connected';
export type HostBridgeStatus = 'unavailable' | 'bootstrap-requested' | 'ready' | 'offline';

export interface ConnectionState {
  mode: ConnectionMode;
  hostBridge: HostBridgeStatus;
  deviceName: string | null;
  detail: string | null;
}

export interface Telemetry {
  voltageV: number | null;
  currentA: number | null;
  powerW: number | null;
  temperatureC: number | null;
  sampledAt: number | null;
  energyWh?: number | null;
  capacityAh?: number | null;
  outputOn?: boolean | null;
}

export interface TelemetrySample extends Telemetry {
  sequence: number;
}

export interface TelemetryBatch {
  epoch: string;
  lostSamples: number;
  samples: TelemetrySample[];
}

export interface OutputSetpoint {
  voltageV: number;
  currentLimitA: number;
}

export interface ProtectionState {
  ovpV: number | null;
  ocpA: number | null;
  otpC: number | null;
}

export interface FaultState {
  active: boolean;
  code: string | null;
  message: string | null;
  occurredAt: number | null;
}

export interface AppState {
  connection: ConnectionState;
  fault: FaultState | null;
  outputEnabled: boolean | null;
  setpoint: OutputSetpoint | null;
  protections: ProtectionState | null;
  recording: boolean | null;
  capturedAt: number | null;
  sessionId: string | null;
  sourceKind: 'none' | 'hardware' | 'simulation' | 'replay';
  controlSurface: 'none' | 'simulation-generic' | 'dp200-dedicated-edit';
  isScanning: boolean;
  isBusy: boolean;
  isAutomationRunning: boolean;
  canControl: boolean;
  hasTelemetry: boolean;
  isReplaying: boolean;
  automationStatus: string | null;
  automationProgress: number | null;
}

export interface Preset {
  index: number;
  name: string;
  voltage: number;
  current: number;
  enabled: boolean;
}

export interface SystemSettings {
  voltageSetpoint: number;
  currentSetpoint: number;
  meterIndex: number;
  waveIndex: number;
  presets: Preset[];
  sampleRateHz: number | null;
  transport: string | null;
  deviceAddress: string | null;
  firmwareVersion: string | null;
}

export interface AutomationStep {
  name: string;
  voltage: number | null;
  current: number | null;
  output: boolean | null;
  dwellSeconds: number;
}

export interface AutomationGroup {
  name: string;
  repeatCount: number;
  steps: AutomationStep[];
}

export interface SequenceProgram {
  loop: boolean;
  loopCount: number;
  outputOffAtEnd: boolean;
  groups: AutomationGroup[];
}

export interface SweepProgram {
  target: 'Voltage' | 'Current';
  start: number;
  stop: number;
  step: number;
  dwellSeconds: number;
  outputOffAtEnd: boolean;
}

export interface TimerProgram {
  totalSeconds: number;
  outputOffAtEnd: boolean;
}

export interface AutomationPrograms {
  sequence: SequenceProgram;
  sweep: SweepProgram;
  timer: TimerProgram;
}

export interface AutomationSnapshot {
  available: boolean;
  isRunning: boolean;
  progress: number;
  status: string;
  currentStep: string | null;
  programs: AutomationPrograms | null;
  events: { timestamp: number; level: string; message: string }[];
}

export type TriggerSignal = 'Voltage' | 'Current' | 'Power' | 'CurrentSlewRate' | 'Temperature' | 'Protection' | 'OperatingMode' | 'Output' | 'ConnectionLoss' | 'SampleGap';
export type TriggerComparison = 'GreaterThan' | 'GreaterThanOrEqual' | 'LessThan' | 'LessThanOrEqual' | 'Equal' | 'NotEqual' | 'InsideRange' | 'OutsideRange' | 'RisingEdge' | 'FallingEdge' | 'Changed';
export interface TriggerCondition {
  signal: TriggerSignal;
  comparison: TriggerComparison;
  threshold: number;
  upperThreshold: number;
  durationMilliseconds: number;
  enabled: boolean;
}
export interface TriggerConfig {
  matchMode: 'All' | 'Any';
  conditions: TriggerCondition[];
  preTriggerSeconds: number;
  postTriggerSeconds: number;
  singleShot: boolean;
  autoSave: boolean;
}

export interface TriggerStatus {
  isArmed: boolean;
  isCapturing: boolean;
  progress: number;
  status: string;
  activeCaptureId: string | null;
  canArm: boolean;
  saveError: string | null;
}

export interface TriggerCapture {
  id: string;
  sessionId: string;
  sourceKind: string;
  reason: string;
  triggeredAt: number;
  completedAt: number | null;
  isComplete: boolean;
  sampleCount: number;
  csvFileName: string | null;
}

export interface Device {
  address: string;
  name: string;
  rssi: number;
  lastSeenUtc: number;
}

export interface ReplayFile {
  fileName: string;
  sizeBytes: number;
  lastWriteUtc: number;
}

export interface LogEntry {
  id: string;
  timestamp: number;
  level: 'info' | 'warning' | 'error';
  message: string;
}

export type HostAction =
  | { type: 'set-output'; enabled: boolean }
  | { type: 'emergency-stop' }
  | { type: 'set-setpoint'; setpoint: OutputSetpoint }
  | { type: 'set-recording'; enabled: boolean }
  | { type: 'apply-preset'; presetId: number }
  | { type: 'save-settings' }
  | { type: 'update-refresh'; meterIndex: number; waveIndex: number }
  | { type: 'save-automation'; program: 'sequence' | 'sweep' | 'timer'; programs: AutomationPrograms }
  | { type: 'run-automation'; program: 'sequence' | 'sweep' | 'timer' }
  | { type: 'stop-automation' }
  | { type: 'save-trigger-config'; config: TriggerConfig }
  | { type: 'arm-trigger'; enabled: boolean }
  | { type: 'scan-devices' }
  | { type: 'connect-device'; address: string }
  | { type: 'disconnect-device' }
  | { type: 'start-simulation' }
  | { type: 'start-replay'; fileName: string }
  | { type: 'stop-replay' };

export interface ActionResult {
  ok: boolean;
  message: string;
  commandSent: boolean;
}

export interface SampleQuery {
  limit?: number;
  since?: number;
}

export interface PssApi {
  getState(): Promise<AppState>;
  getLatest(): Promise<Telemetry | null>;
  getSamples(query?: SampleQuery): Promise<TelemetryBatch>;
  getSettings(): Promise<SystemSettings | null>;
  getAutomation(): Promise<AutomationSnapshot>;
  getDevices(): Promise<Device[]>;
  getReplayFiles(): Promise<ReplayFile[]>;
  getLogs(): Promise<LogEntry[]>;
  getTriggerConfig(): Promise<TriggerConfig | null>;
  getTriggerStatus(): Promise<TriggerStatus>;
  getTriggerCaptures(): Promise<TriggerCapture[]>;
  restartHost(): Promise<void>;
  setOutput(enabled: boolean): Promise<ActionResult>;
  emergencyStop(): Promise<ActionResult>;
  setSetpoint(setpoint: OutputSetpoint): Promise<ActionResult>;
  setRecording(enabled: boolean): Promise<ActionResult>;
  applyPreset(presetId: number): Promise<ActionResult>;
  saveSettings(): Promise<ActionResult>;
  updateRefresh(meterIndex: number, waveIndex: number): Promise<ActionResult>;
  saveAutomation(program: 'sequence' | 'sweep' | 'timer', programs: AutomationPrograms): Promise<ActionResult>;
  runAutomation(program: 'sequence' | 'sweep' | 'timer'): Promise<ActionResult>;
  stopAutomation(): Promise<ActionResult>;
  saveTriggerConfig(config: TriggerConfig): Promise<ActionResult>;
  armTrigger(enabled: boolean): Promise<ActionResult>;
  scanDevices(): Promise<ActionResult>;
  connectDevice(address: string): Promise<ActionResult>;
  disconnectDevice(): Promise<ActionResult>;
  startSimulation(): Promise<ActionResult>;
  startReplay(fileName: string): Promise<ActionResult>;
  stopReplay(): Promise<ActionResult>;
}

export const IPC_CHANNELS = {
  getState: 'pss:get-state',
  getLatest: 'pss:get-latest',
  getSamples: 'pss:get-samples',
  getSettings: 'pss:get-settings',
  getAutomation: 'pss:get-automation',
  getDevices: 'pss:get-devices',
  getReplayFiles: 'pss:get-replay-files',
  getLogs: 'pss:get-logs',
  getTriggerConfig: 'pss:get-trigger-config',
  getTriggerStatus: 'pss:get-trigger-status',
  getTriggerCaptures: 'pss:get-trigger-captures',
  restartHost: 'pss:restart-host',
  action: 'pss:action',
} as const;

export const NO_HOST_ACTION_RESULT: ActionResult = {
  ok: false,
  message: '本地宿主桥接未连接，未向设备发送命令。',
  commandSent: false,
};
