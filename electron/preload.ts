import { contextBridge, ipcRenderer } from 'electron';
import type { Dp200Api, Dp200Reply, HostAction, PssApi, SampleQuery } from './src/shared/pss';
import { IPC_CHANNELS } from './src/shared/pss';

const invokeAction = (action: HostAction) => ipcRenderer.invoke(IPC_CHANNELS.action, action);

async function invokeDp200<K extends keyof Dp200Api>(
  method: K, ...args: Parameters<Dp200Api[K]>
): Promise<Awaited<ReturnType<Dp200Api[K]>>> {
  type Snapshot = Awaited<ReturnType<Dp200Api[K]>>;
  let reply: Dp200Reply<Snapshot>;
  try {
    reply = await ipcRenderer.invoke(IPC_CHANNELS[method], ...args);
  } catch {
    throw new Error('设备通信未完成，请重新读取并核对设备状态。');
  }
  if (!reply.ok) throw new Error(reply.message);
  return reply.snapshot;
}

const api: PssApi = {
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.getState),
  getLatest: () => ipcRenderer.invoke(IPC_CHANNELS.getLatest),
  getSamples: (query?: SampleQuery) => ipcRenderer.invoke(IPC_CHANNELS.getSamples, query),
  getWaveBlock: query => ipcRenderer.invoke(IPC_CHANNELS.getWaveBlock, query),
  getCaptureBlock: (id, cursor, limit) => ipcRenderer.invoke(IPC_CHANNELS.getCaptureBlock, id, cursor, limit),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getSettings),
  readDp200Settings: (sessionId) => invokeDp200('readDp200Settings', sessionId),
  readDp200Presets: (sessionId) => invokeDp200('readDp200Presets', sessionId),
  saveDp200Settings: (sessionId, revision, patch) => invokeDp200('saveDp200Settings', sessionId, revision, patch),
  saveDp200Preset: (sessionId, revision, index, patch) => invokeDp200('saveDp200Preset', sessionId, revision, index, patch),
  selectDp200Preset: (sessionId, revision, index) => invokeDp200('selectDp200Preset', sessionId, revision, index),
  clearDp200Statistics: (sessionId) => invokeDp200('clearDp200Statistics', sessionId),
  readDp200Details: (sessionId) => invokeDp200('readDp200Details', sessionId),
  readDp200BluetoothName: (sessionId) => invokeDp200('readDp200BluetoothName', sessionId),
  saveDp200BluetoothName: (sessionId, revision, name) => invokeDp200('saveDp200BluetoothName', sessionId, revision, name),
  getAutomation: statusOnly => ipcRenderer.invoke(IPC_CHANNELS.getAutomation, statusOnly),
  readManagedSequence: () => ipcRenderer.invoke(IPC_CHANNELS.readManagedSequence),
  getDevices: () => ipcRenderer.invoke(IPC_CHANNELS.getDevices),
  getReplayFiles: () => ipcRenderer.invoke(IPC_CHANNELS.getReplayFiles),
  getLogs: (afterId?: string) => ipcRenderer.invoke(IPC_CHANNELS.getLogs, afterId),
  getTriggerConfig: () => ipcRenderer.invoke(IPC_CHANNELS.getTriggerConfig),
  getTriggerStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getTriggerStatus),
  getTriggerCaptures: () => ipcRenderer.invoke(IPC_CHANNELS.getTriggerCaptures),
  copyAgentPrompt: () => ipcRenderer.invoke(IPC_CHANNELS.copyAgentPrompt),
  copyApiToken: () => {
    // The isolated world has a DOM at runtime; the preload build uses Node types.
    const { userActivation } = navigator as Navigator & { userActivation?: { isActive: boolean } };
    if (!userActivation?.isActive) return Promise.resolve('clipboard-error' as const);
    return ipcRenderer.invoke(IPC_CHANNELS.copyApiToken);
  },
  restartHost: () => ipcRenderer.invoke(IPC_CHANNELS.restartHost),
  setOutput: (enabled) => invokeAction({ type: 'set-output', enabled }),
  emergencyStop: (expectedSessionId) => invokeAction({ type: 'emergency-stop', expectedSessionId }),
  saveLocalPreset: (preset) => invokeAction({ type: 'save-local-preset', preset }),
  getTriggerSamples: (captureId, cursor, limit) => ipcRenderer.invoke(IPC_CHANNELS.getTriggerSamples, captureId, cursor, limit),
  saveTriggerCapture: (captureId) => invokeAction({ type: 'save-trigger-capture', captureId }),
  setSimulationLimits: (expectedSessionId, ovp, ocp, opp) => invokeAction({ type: 'simulation-limits', expectedSessionId, ovp, ocp, opp }),
  clearSimulationFault: (expectedSessionId) => invokeAction({ type: 'clear-simulation-fault', expectedSessionId }),
  openDesktopTool: (tool) => ipcRenderer.invoke(IPC_CHANNELS.openDesktopTool, tool),
  openDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.openDiagnostics),
  setSetpoint: (setpoint, expectedSessionId, baseline) => invokeAction({ type: 'set-setpoint', setpoint, expectedSessionId, baseline }),
  setRecording: (enabled) => invokeAction({ type: 'set-recording', enabled }),
  applyPreset: (presetId) => invokeAction({ type: 'apply-preset', presetId }),
  saveSettings: () => invokeAction({ type: 'save-settings' }),
  updateRefresh: (meterIndex, waveIndex) => invokeAction({ type: 'update-refresh', meterIndex, waveIndex }),
  saveAutomation: (program, programs) => invokeAction({ type: 'save-automation', program, programs }),
  runAutomation: (program, expectedSessionId, expectedProgram) => invokeAction({ type: 'run-automation', program, expectedSessionId, expectedProgram }),
  stopAutomation: (expectedSessionId) => invokeAction({ type: 'stop-automation', expectedSessionId }),
  saveTriggerConfig: (config) => invokeAction({ type: 'save-trigger-config', config }),
  armTrigger: (enabled) => invokeAction({ type: 'arm-trigger', enabled }),
  scanDevices: (enabled) => invokeAction({ type: 'scan-devices', enabled }),
  connectDevice: (address) => invokeAction({ type: 'connect-device', address }),
  disconnectDevice: () => invokeAction({ type: 'disconnect-device' }),
  setSimulationLoad: (expectedSessionId, profile, ohms) => invokeAction({ type: 'simulation-load', expectedSessionId, profile, ohms }),
  stopSimulation: expectedSessionId => invokeAction({ type: 'simulation-stop', expectedSessionId }),
  clearHostLogs: () => invokeAction({ type: 'clear-host-logs' }),
  startSimulation: () => invokeAction({ type: 'start-simulation' }),
  startReplay: (fileName) => invokeAction({ type: 'start-replay', fileName }),
  stopReplay: () => invokeAction({ type: 'stop-replay' }),
};

contextBridge.exposeInMainWorld('pss', api);
