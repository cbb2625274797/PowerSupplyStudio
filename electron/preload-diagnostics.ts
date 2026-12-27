import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type DiagnosticApi, type DiagnosticCommand } from './src/shared/pss';

const api: DiagnosticApi = {
  command: (command: DiagnosticCommand, expectedSessionId?: string) => ipcRenderer.invoke(IPC_CHANNELS.diagCommand, command, expectedSessionId),
};

contextBridge.exposeInMainWorld('diag', api);
