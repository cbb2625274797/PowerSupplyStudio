import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type DiagnosticApi, type DiagnosticCommand } from './src/shared/pss';

const api: DiagnosticApi = {
  command: (command: DiagnosticCommand) => ipcRenderer.invoke(IPC_CHANNELS.diagCommand, command),
};

contextBridge.exposeInMainWorld('diag', api);
