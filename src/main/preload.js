'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sl', {
  platform: process.platform,

  listSources: () => ipcRenderer.invoke('sources:list'),
  selectSource: (id, audio) => ipcRenderer.invoke('capture:select', { id, audio }),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  info: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  copyText: (text) => ipcRenderer.invoke('app:copy', text),
  setFullScreen: (flag) => ipcRenderer.invoke('window:fullscreen', flag),

  checkUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdate: (cb) => ipcRenderer.on('update', (_e, data) => cb(data)),

  log: (...args) => ipcRenderer.send('app:log', args.map((a) => String(a))),
  testResult: (data) => ipcRenderer.send('test:result', data),
});
