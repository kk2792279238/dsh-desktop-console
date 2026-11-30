'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('consoleApi', {
  getState: () => ipcRenderer.invoke('ctl:state'),
  getLogs: () => ipcRenderer.invoke('ctl:logs'),
  clearLogs: () => ipcRenderer.invoke('ctl:logs:clear'),
  exportLogs: () => ipcRenderer.invoke('ctl:logs:export'),
  saveConfig: (patch) => ipcRenderer.invoke('ctl:config:save', patch),
  pickCwd: () => ipcRenderer.invoke('ctl:pick-cwd'),
  start: () => ipcRenderer.invoke('ctl:start'),
  stop: () => ipcRenderer.invoke('ctl:stop'),
  restart: () => ipcRenderer.invoke('ctl:restart'),
  cancel: () => ipcRenderer.invoke('ctl:cancel'),
  openWeb: () => ipcRenderer.invoke('ctl:open-web'),
  copyWeb: () => ipcRenderer.invoke('ctl:web-copy'),
  checkUpdate: () => ipcRenderer.invoke('ctl:update:check'),
  installUpdate: () => ipcRenderer.invoke('ctl:update:install'),
  openUpdate: () => ipcRenderer.invoke('ctl:update:open'),
  checkDshUpdate: () => ipcRenderer.invoke('ctl:dsh:check'),
  applyDshUpdate: (version) => ipcRenderer.invoke('ctl:dsh:apply', version),
  getAutoStart: () => ipcRenderer.invoke('ctl:autostart:get'),
  setAutoStart: (enabled) => ipcRenderer.invoke('ctl:autostart:set', Boolean(enabled)),
  onState: (callback) => {
    const handler = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('ctl:state', handler);
    return () => ipcRenderer.removeListener('ctl:state', handler);
  },
  onLog: (callback) => {
    const handler = (_event, batch) => callback(batch);
    ipcRenderer.on('ctl:log', handler);
    return () => ipcRenderer.removeListener('ctl:log', handler);
  }
});
