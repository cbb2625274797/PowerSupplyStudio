import type { TelemetrySeries } from './telemetryHistory';
import type {
  ActionResult,
  AppState,
  AutomationSnapshot,
  Device,
  OutputSetpoint,
  ReplayFile,
  SystemSettings,
  Telemetry,
  TriggerCapture,
  TriggerConfig,
  TriggerStatus,
} from '@shared/pss';

export type PageId = 'dashboard' | 'scope' | 'trigger' | 'automation' | 'device' | 'system';

export interface HostSnapshot {
  state: AppState | null;
  latest: Telemetry | null;
  samples: TelemetrySeries;
  sampleEpoch: string | null;
  settings: SystemSettings | null;
  automation: AutomationSnapshot | null;
  devices: Device[];
  replayFiles: ReplayFile[];
  triggerConfig: TriggerConfig | null;
  triggerStatus: TriggerStatus | null;
  captures: TriggerCapture[];
}

export interface PreviewState {
  outputEnabled: boolean;
  recording: boolean;
  setpoint: OutputSetpoint;
}

export type ActionRunner = (
  label: string,
  action: () => Promise<ActionResult>,
  previewAction?: () => void,
) => void;

export interface PageContext {
  dp200: import('./useDp200Config').Dp200Config;
  snapshot: HostSnapshot;
  // Last good display values can outlive a subscription, never a visit.
  visit: object;
  pageReady: { settings: boolean; devices: boolean; replayFiles: boolean; captures: boolean };
  cachedPrograms: AutomationSnapshot['programs'];
  loading: boolean;
  error: string | null;
  isPreview: boolean;
  previewState: PreviewState;
  canControl: boolean;
  canManualControl: boolean;
  canEmergencyStop: boolean;
  emergencyStop: () => void;
  hostAvailable: boolean;
  busyAction: string | null;
  runAction: ActionRunner;
  refresh: () => void;
  openPage: (page: PageId) => void;
  togglePreview: () => void;
  notify: (message: string) => void;
  setPreviewOutput: (enabled: boolean) => void;
  setPreviewRecording: (enabled: boolean) => void;
  setPreviewSetpoint: (setpoint: OutputSetpoint) => void;
}
