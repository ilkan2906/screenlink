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

  setShareState: (sharing) => ipcRenderer.send('share:state', sharing),
  onTrayCommand: (cb) => {
    ipcRenderer.on('tray:stop-share', () => cb('stop-share'));
    ipcRenderer.on('tray:quit', () => cb('quit'));
  },
  autostart: (enable) => ipcRenderer.invoke('app:autostart', enable),
  getAutostart: () => ipcRenderer.invoke('app:getAutostart'),

  sendInput: (events, sourceId) => ipcRenderer.send('input:inject', { events, sourceId }),
  inputCount: () => ipcRenderer.invoke('input:count'),
  saveRecording: (name, bytes) => ipcRenderer.invoke('recording:save', { name, bytes }),
  openViewerWindow: (code) => ipcRenderer.invoke('viewer:newWindow', code),
  openDeepLink: (code) => ipcRenderer.send('app:open-deeplink', code),
  onDeepLink: (cb) => ipcRenderer.on('deeplink', (_e, code) => cb(code)),

  log: (...args) => ipcRenderer.send('app:log', args.map((a) => String(a))),
  openLogs: () => ipcRenderer.invoke('logs:open'),
  logsTail: (count) => ipcRenderer.invoke('logs:tail', count),
  logsPath: () => ipcRenderer.invoke('logs:path'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  procAudioInfo: () => ipcRenderer.invoke('proc-audio:info'),
  procAudioList: () => ipcRenderer.invoke('proc-audio:list'),
  procAudioProbeExclude: () => ipcRenderer.invoke('proc-audio:probe-exclude'),
  procAudioStart: (arg) => ipcRenderer.invoke('proc-audio:start', arg),
  procAudioStop: () => ipcRenderer.invoke('proc-audio:stop'),
  onProcAudio: (cb) => {
    ipcRenderer.on('proc-audio:chunk', (_e, buf) => cb({ type: 'chunk', buf }));
    ipcRenderer.on('proc-audio:end', (_e, info) => cb({ type: 'end', ...info }));
  },
  notify: (title, body) => ipcRenderer.invoke('app:notify', title, body),
  setZoom: (factor) => ipcRenderer.invoke('app:zoom', factor),
  pickFolder: () => ipcRenderer.invoke('app:pickFolder'),
  turnCloudflare: (keyId, token) => ipcRenderer.invoke('turn:cloudflare', keyId, token),
  testResult: (data) => ipcRenderer.send('test:result', data),
});
