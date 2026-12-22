import { contextBridge, ipcRenderer } from 'electron';
import type { HostAction, PssApi, SampleQuery } from './src/shared/pss';
import { IPC_CHANNELS } from './src/shared/pss';

const invokeAction = (action: HostAction) => ipcRenderer.invoke(IPC_CHANNELS.action, action);

const api: PssApi = {
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.getState),
  getLatest: () => ipcRenderer.invoke(IPC_CHANNELS.getLatest),
  getSamples: (query?: SampleQuery) => ipcRenderer.invoke(IPC_CHANNELS.getSamples, query),
  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getSettings),
  getAutomation: () => ipcRenderer.invoke(IPC_CHANNELS.getAutomation),
  getDevices: () => ipcRenderer.invoke(IPC_CHANNELS.getDevices),
  getReplayFiles: () => ipcRenderer.invoke(IPC_CHANNELS.getReplayFiles),
  getLogs: () => ipcRenderer.invoke(IPC_CHANNELS.getLogs),
  getTriggerConfig: () => ipcRenderer.invoke(IPC_CHANNELS.getTriggerConfig),
  getTriggerStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getTriggerStatus),
  getTriggerCaptures: () => ipcRenderer.invoke(IPC_CHANNELS.getTriggerCaptures),
  restartHost: () => ipcRenderer.invoke(IPC_CHANNELS.restartHost),
  setOutput: (enabled) => invokeAction({ type: 'set-output', enabled }),
  emergencyStop: () => invokeAction({ type: 'emergency-stop' }),
  setSetpoint: (setpoint) => invokeAction({ type: 'set-setpoint', setpoint }),
  setRecording: (enabled) => invokeAction({ type: 'set-recording', enabled }),
  applyPreset: (presetId) => invokeAction({ type: 'apply-preset', presetId }),
  saveSettings: () => invokeAction({ type: 'save-settings' }),
  updateRefresh: (meterIndex, waveIndex) => invokeAction({ type: 'update-refresh', meterIndex, waveIndex }),
  saveAutomation: (program, programs) => invokeAction({ type: 'save-automation', program, programs }),
  runAutomation: (program) => invokeAction({ type: 'run-automation', program }),
  stopAutomation: () => invokeAction({ type: 'stop-automation' }),
  saveTriggerConfig: (config) => invokeAction({ type: 'save-trigger-config', config }),
  armTrigger: (enabled) => invokeAction({ type: 'arm-trigger', enabled }),
  scanDevices: () => invokeAction({ type: 'scan-devices' }),
  connectDevice: (address) => invokeAction({ type: 'connect-device', address }),
  disconnectDevice: () => invokeAction({ type: 'disconnect-device' }),
  startSimulation: () => invokeAction({ type: 'start-simulation' }),
  startReplay: (fileName) => invokeAction({ type: 'start-replay', fileName }),
  stopReplay: () => invokeAction({ type: 'stop-replay' }),
};

contextBridge.exposeInMainWorld('pss', api);
