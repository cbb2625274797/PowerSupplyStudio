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
  workSeconds?: number | null;
  outputOn?: boolean | null;
  mode?: string | null;
}

export interface TelemetrySample extends Telemetry {
  sequence: number;
}

export interface TelemetryBatch {
  epoch: string;
  lostSamples: number;
  samples: TelemetrySample[];
  nextCursor?: number;
  scopeBlocks?: Float64Array;
}

// compactWave v1: 8 Float64 words per row. Live pages also carry 60-word
// summaries for the absolute 128-point blocks ending in this page.
export interface WaveBlock {
  epoch: string;
  lostSamples: number;
  nextCursor: number;
  count: number;
  rows: Float64Array;
}
export interface CaptureBlock {
  /** Omitted by the original 8-column compact host. */
  stride?: 4;
  captureId: string;
  nextCursor: number;
  total: number;
  rows: Float64Array;
}

export interface OutputSetpoint {
  voltageV: number;
  currentLimitA: number;
}

export interface ProtectionState {
  ovpV: number | null;
  ocpA: number | null;
  otpC: number | null;
  oppW?: number | null;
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
  recordingFileName?: string | null;
  replayFileName?: string | null;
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
  transport?: string | null;
  maskedSerial?: string | null;
  sampleRateHz?: number | null;
  desktopTools?: boolean;
  rustTools?: boolean;
  /** Display only: captured at bootstrap, not a runtime capability switch. */
  rustMigration?: 2 | 3 | 4 | 5;
  logHistory?: boolean;
  compactWave?: boolean;
  managedSequence?: boolean;
  monitorPaused?: boolean;
  simulationLoad?: { profile: number; ohms: number };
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
  triggerIndex: number;
  preTriggerComplete: boolean;
  postTriggerComplete: boolean;
  incompleteReason: string | null;
  configuration: TriggerConfig | null;
}

export interface TriggerSamples {
  captureId: string;
  nextCursor: number;
  total: number;
  samples: TelemetrySample[];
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

export interface DiagnosticDevice {
  model: string;
  firmware: string;
  hardware: string;
  serial: string | null;
  transport: string;
}

export interface DiagnosticCharacteristic {
  uuid: string;
  handle: number;
  properties: string;
}

export interface DiagnosticService {
  name: string;
  uuid: string;
  handle: number;
  characteristics: DiagnosticCharacteristic[];
}

export interface DiagnosticFrame {
  timestamp: number;
  direction: 'TX' | 'RX';
  endpoint: string;
  hex: string;
  note: string | null;
}

export interface DiagnosticSnapshot {
  sessionId?: string;
  supportsGatt?: boolean;
  supportsRawFrames?: boolean;
  sampleRateHz?: number;
  sdk?: { droppedSamples: number; channelState: number; protection: number;
    meterAgeMs?: number; waveAgeMs?: number | null; lastSdkCode?: number | null;
    rejectedSamples?: number; probeCount?: number; monitorRestarts?: number;
    sample: { voltage: number; current: number; power: number; temperature: number; outputOn: boolean } | null } | null;
  timestamp: number;
  connected: boolean;
  measuring: boolean;
  hasTelemetry: boolean;
  isSimulated: boolean;
  isReplaying: boolean;
  isRecording: boolean;
  isAutomationRunning: boolean;
  canManage: boolean;
  statusText: string;
  device: DiagnosticDevice;
  services: DiagnosticService[];
  frames: DiagnosticFrame[];
}

export type DiagnosticCommand = 'snapshot' | 'gatt' | 'stop-measure' | 'resume-measure';

export interface DiagnosticApi {
  command(command: DiagnosticCommand, expectedSessionId?: string): Promise<{ ok: true; snapshot: DiagnosticSnapshot } | { ok: false; message: string }>;
}

declare global {
  interface Window {
    diag?: DiagnosticApi;
  }
}

export type DesktopTool = 'simulation' | 'log';
export type ProgramKind = keyof AutomationPrograms;
export type HostAction =
  | { type: 'simulation-load'; expectedSessionId: string; profile: number; ohms: number }
  | { type: 'simulation-stop'; expectedSessionId: string }
  | { type: 'clear-host-logs' }
  | { type: 'save-local-preset'; preset: Preset }
  | { type: 'save-trigger-capture'; captureId: string }
  | { type: 'simulation-limits'; expectedSessionId: string; ovp: number; ocp: number; opp: number }
  | { type: 'clear-simulation-fault'; expectedSessionId: string }
  | { type: 'set-output'; enabled: boolean }
  | { type: 'emergency-stop'; expectedSessionId: string }
  | { type: 'set-setpoint'; setpoint: OutputSetpoint; expectedSessionId: string; baseline: OutputSetpoint }
  | { type: 'set-recording'; enabled: boolean }
  | { type: 'apply-preset'; presetId: number }
  | { type: 'save-settings' }
  | { type: 'update-refresh'; meterIndex: number; waveIndex: number }
  | { type: 'save-automation'; program: 'sequence' | 'sweep' | 'timer'; programs: AutomationPrograms }
  | { type: 'run-automation'; program: ProgramKind; expectedSessionId: string; expectedProgram: AutomationPrograms[ProgramKind] }
  | { type: 'stop-automation'; expectedSessionId: string }
  | { type: 'save-trigger-config'; config: TriggerConfig }
  | { type: 'arm-trigger'; enabled: boolean }
  | { type: 'scan-devices'; enabled: boolean }
  | { type: 'connect-device'; address: string }
  | { type: 'disconnect-device' }
  | { type: 'start-simulation' }
  | { type: 'start-replay'; fileName: string }
  | { type: 'stop-replay' };

export interface ActionResult {
  ok: boolean;
  message: string;
  commandSent: boolean;
  confirmedPreset?: Preset;
  confirmedSetpoint?: { sessionId: string; setpoint: OutputSetpoint };
}

export interface SampleQuery {
  // Always pass both to acknowledge only pages the renderer has accepted.
  epoch?: string | null;
  cursor?: number;
  limit?: number;
  since?: number;
}

export type AgentCopyStatus = 'copied' | 'offline' | 'bundle-error' | 'discovery-error' | 'clipboard-error';

export interface Dp200Settings {
  overpowerDeciwatts: number;
  overheatCelsius: number;
  reverseProtectionEnabled: boolean;
  backlightLevel: number;
  screenOffLevel: number;
  volumeLevel: number;
  autoOutputEnabled: boolean;
  panelLocked: boolean;
}

export interface Dp200Group {
  index: number;
  setMillivolts: number;
  setMilliamps: number;
  ovpMillivolts: number;
  ocpMilliamps: number;
}

export interface Dp200SettingsSnapshot {
  sessionId: string;
  revision: string;
  settings: Dp200Settings;
}

export interface Dp200PresetsSnapshot {
  sessionId: string;
  revision: string;
  activeIndex: number | null;
  groups: Dp200Group[];
}

export interface Dp200Details {
  model: string;
  deviceType: number | null;
  hardwareVersionRaw: number | null;
  firmwareVersionRaw: number | null;
  firmwareCount: number | null;
  runFlag: number | null;
  year: number | null;
  month: number | null;
  day: number | null;
  bootVersion: number | null;
  appVersion: number | null;
  serialNumber: string | null;
  transport: string;
  sdkVersion: string | null;
  channelState: number | null;
  droppedSamples: number | null;
  fullMetadata: boolean;
  supportsPresetSelection: boolean;
  supportsBluetoothName: boolean;
  supportsStatisticsClear: boolean;
  supportsFullDeviceDetails: boolean;
  supportsChannelState: boolean;
  supportsDroppedSamples: boolean;
}

export interface Dp200DetailsSnapshot {
  sessionId: string;
  details: Dp200Details;
}

export interface Dp200BluetoothNameSnapshot {
  sessionId: string;
  revision: string;
  name: string;
}

export interface Dp200Api {
  readDp200Settings(sessionId: string): Promise<Dp200SettingsSnapshot>;
  readDp200Presets(sessionId: string): Promise<Dp200PresetsSnapshot>;
  saveDp200Settings(sessionId: string, revision: string, patch: Partial<Dp200Settings>): Promise<Dp200SettingsSnapshot>;
  saveDp200Preset(sessionId: string, revision: string, index: number, patch: Partial<Omit<Dp200Group, 'index'>>): Promise<Dp200PresetsSnapshot>;
  selectDp200Preset(sessionId: string, revision: string, index: number): Promise<Dp200PresetsSnapshot>;
  clearDp200Statistics(sessionId: string): Promise<ActionResult>;
  readDp200Details(sessionId: string): Promise<Dp200DetailsSnapshot>;
  readDp200BluetoothName(sessionId: string): Promise<Dp200BluetoothNameSnapshot>;
  saveDp200BluetoothName(sessionId: string, revision: string, name: string): Promise<Dp200BluetoothNameSnapshot>;
}

export type Dp200Reply<T> = { ok: true; snapshot: T } | { ok: false; message: string };

export interface PssApi extends Dp200Api {
  copyAgentPrompt(): Promise<AgentCopyStatus>;
  copyApiToken(): Promise<AgentCopyStatus>;
  getState(): Promise<AppState>;
  getLatest(): Promise<Telemetry | null>;
  getSamples(query?: SampleQuery): Promise<TelemetryBatch>;
  getWaveBlock(query: SampleQuery): Promise<WaveBlock>;
  getCaptureBlock(id: string, cursor: number, limit: number): Promise<CaptureBlock>;
  getSettings(): Promise<SystemSettings | null>;
  getAutomation(statusOnly?: boolean): Promise<AutomationSnapshot>;
  readManagedSequence(): Promise<SequenceProgram>;
  getDevices(): Promise<Device[]>;
  getReplayFiles(): Promise<ReplayFile[]>;
  getLogs(): Promise<LogEntry[]>;
  // Rust history only. No changes: null; stale or empty cursor: full replacement.
  getLogs(afterId: string): Promise<{ append: boolean; entries: LogEntry[] } | null>;
  getTriggerConfig(): Promise<TriggerConfig | null>;
  getTriggerStatus(): Promise<TriggerStatus>;
  getTriggerCaptures(): Promise<TriggerCapture[]>;
  restartHost(): Promise<void>;
  setOutput(enabled: boolean): Promise<ActionResult>;
  emergencyStop(expectedSessionId: string): Promise<ActionResult>;
  saveLocalPreset(preset: Preset): Promise<ActionResult>;
  getTriggerSamples(captureId: string, cursor: number, limit: number): Promise<TriggerSamples>;
  saveTriggerCapture(captureId: string): Promise<ActionResult>;
  openDesktopTool(tool: DesktopTool): Promise<void>;
  openDiagnostics(): Promise<{ ok: true } | { ok: false; message: string }>;
  setSimulationLimits(expectedSessionId: string, ovp: number, ocp: number, opp: number): Promise<ActionResult>;
  clearSimulationFault(expectedSessionId: string): Promise<ActionResult>;
  setSetpoint(setpoint: OutputSetpoint, expectedSessionId: string, baseline: OutputSetpoint): Promise<ActionResult>;
  setRecording(enabled: boolean): Promise<ActionResult>;
  applyPreset(presetId: number): Promise<ActionResult>;
  saveSettings(): Promise<ActionResult>;
  updateRefresh(meterIndex: number, waveIndex: number): Promise<ActionResult>;
  saveAutomation(program: 'sequence' | 'sweep' | 'timer', programs: AutomationPrograms): Promise<ActionResult>;
  runAutomation(program: ProgramKind, expectedSessionId: string, expectedProgram: AutomationPrograms[ProgramKind]): Promise<ActionResult>;
  stopAutomation(expectedSessionId: string): Promise<ActionResult>;
  saveTriggerConfig(config: TriggerConfig): Promise<ActionResult>;
  armTrigger(enabled: boolean): Promise<ActionResult>;
  scanDevices(enabled: boolean): Promise<ActionResult>;
  connectDevice(address: string): Promise<ActionResult>;
  disconnectDevice(): Promise<ActionResult>;
  setSimulationLoad(expectedSessionId: string, profile: number, ohms: number): Promise<ActionResult>;
  stopSimulation(expectedSessionId: string): Promise<ActionResult>;
  clearHostLogs(): Promise<ActionResult>;
  startSimulation(): Promise<ActionResult>;
  startReplay(fileName: string): Promise<ActionResult>;
  stopReplay(): Promise<ActionResult>;
}

export const IPC_CHANNELS = {
  getState: 'pss:get-state',
  getLatest: 'pss:get-latest',
  getSamples: 'pss:get-samples',
  getWaveBlock: 'pss:get-wave-block',
  getCaptureBlock: 'pss:get-capture-block',
  getSettings: 'pss:get-settings',
  readDp200Settings: 'pss:read-dp200-settings',
  readDp200Presets: 'pss:read-dp200-presets',
  saveDp200Settings: 'pss:save-dp200-settings',
  saveDp200Preset: 'pss:save-dp200-preset',
  selectDp200Preset: 'pss:select-dp200-preset',
  clearDp200Statistics: 'pss:clear-dp200-statistics',
  readDp200Details: 'pss:read-dp200-details',
  readDp200BluetoothName: 'pss:read-dp200-bluetooth-name',
  saveDp200BluetoothName: 'pss:save-dp200-bluetooth-name',
  getAutomation: 'pss:get-automation',
  readManagedSequence: 'pss:read-managed-sequence',
  getDevices: 'pss:get-devices',
  getReplayFiles: 'pss:get-replay-files',
  getLogs: 'pss:get-logs',
  getTriggerConfig: 'pss:get-trigger-config',
  getTriggerStatus: 'pss:get-trigger-status',
  getTriggerCaptures: 'pss:get-trigger-captures',
  getTriggerSamples: 'pss:get-trigger-samples',
  openDesktopTool: 'pss:open-desktop-tool',
  openDiagnostics: 'pss:open-diagnostics',
  diagCommand: 'pss:diag-command',
  copyAgentPrompt: 'pss:copy-agent-prompt',
  copyApiToken: 'pss:copy-api-token',
  restartHost: 'pss:restart-host',
  action: 'pss:action',
} as const;

export const NO_HOST_ACTION_RESULT: ActionResult = {
  ok: false,
  message: '本地宿主桥接未连接，未向设备发送命令。',
  commandSent: false,
};
