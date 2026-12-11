'use strict';
const { app, dialog } = require('electron');
const path = require('node:path');

let autoUpdater = null;
let wired = false;
let send = () => {};

function loadUpdater() {
  if (autoUpdater) return autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    console.warn('[updater] electron-updater недоступен:', err.message);
    autoUpdater = null;
  }
  return autoUpdater;
}

function init(getWindow) {
  send = (data) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('update', data);
  };

  const upd = loadUpdater();
  if (!upd) return false;

  // В режиме разработки обновления не проверяем: app-update.yml появится только в сборке.
  if (!app.isPackaged) return false;

  upd.autoDownload = true;
  upd.autoInstallOnAppQuit = true;
  upd.logger = {
    info: (...a) => console.log('[updater]', ...a),
    warn: (...a) => console.warn('[updater]', ...a),
    error: (...a) => console.error('[updater]', ...a),
    debug: () => {},
  };

  if (!wired) {
    wired = true;
    upd.on('checking-for-update', () => send({ status: 'checking' }));
    upd.on('update-available', (info) => send({ status: 'available', version: info.version }));
    upd.on('update-not-available', () => send({ status: 'none' }));
    upd.on('download-progress', (p) => send({ status: 'progress', percent: Math.round(p.percent || 0) }));
    upd.on('update-downloaded', (info) => send({ status: 'ready', version: info.version }));
    upd.on('error', (err) => {
      const message = String((err && err.message) || err);
      console.error('[updater] error:', message);
      send({ status: 'error', message });
    });
  }

  setTimeout(() => {
    upd.checkForUpdates().catch((err) => console.warn('[updater] check failed:', err.message));
  }, 4000);
  return true;
}

async function check() {
  const upd = loadUpdater();
  if (!upd || !app.isPackaged) {
    return { status: 'dev', message: 'Проверка обновлений работает только в собранном приложении' };
  }
  try {
    const res = await upd.checkForUpdates();
    return { status: 'ok', version: res && res.updateInfo ? res.updateInfo.version : null };
  } catch (err) {
    return { status: 'error', message: String(err.message || err) };
  }
}

function quitAndInstall() {
  const upd = loadUpdater();
  if (!upd) return;
  setTimeout(() => upd.quitAndInstall(false, true), 200);
}

module.exports = { init, check, quitAndInstall, assetsPath: () => path.join(__dirname, '..', '..', 'assets') };
