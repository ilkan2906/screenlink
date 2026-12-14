'use strict';
const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  session,
  shell,
  screen,
  clipboard,
  Tray,
  Menu,
  nativeImage,
  Notification,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const settings = require('./settings');
const updater = require('./updater');
const input = require('./input');

let mockSignal = null;
let startMockNtfy = null;

/* ── логи: пишем всё в userData/logs/app.log, чтобы можно было прислать и разобрать ── */
const logState = { file: null, ready: false, lines: [] };

function logPath() {
  return path.join(app.getPath('userData'), 'logs', 'app.log');
}

function logLine(scope, ...parts) {
  const text = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  const line = `[${new Date().toISOString()}] [${scope}] ${text}`;
  logState.lines.push(line);
  if (logState.lines.length > 600) logState.lines.shift();
  try {
    if (!logState.ready) {
      const dir = path.dirname(logPath());
      fs.mkdirSync(dir, { recursive: true });
      // ротация: не даём файлу расти бесконечно
      try {
        if (fs.statSync(logPath()).size > 2 * 1024 * 1024) fs.renameSync(logPath(), logPath() + '.1');
      } catch {
        /* файла ещё нет */
      }
      logState.ready = true;
    }
    fs.appendFileSync(logPath(), line + '\n', 'utf8');
  } catch {
    /* диск недоступен — не падаем */
  }
}

const argv = process.argv.slice(1);
const isSelfTest = argv.includes('--selftest');
const isE2E = argv.includes('--e2e');
const isUiShot = argv.includes('--uishot');
const isE2EWeb = argv.includes('--e2e-web');
const isE2EVoice = argv.includes('--e2e-voice');
const isSmoke = argv.includes('--smoke');
const isE2EAuth = argv.includes('--e2e-auth');
const isE2ERooms = argv.includes('--e2e-rooms');
const isLayoutCheck = argv.includes('--layout-check');
const isIceProbe = argv.includes('--ice-probe');
const isProbe = argv.includes('--probe');
const noMock = argv.includes('--no-mock');
const isTesting =
  isSelfTest || isE2E || isUiShot || isE2EWeb || isE2EVoice || isSmoke || isE2EAuth || isE2ERooms || isProbe || isLayoutCheck || isIceProbe;

const SRC_TYPES = ['screen', 'window'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROTOCOL = 'screenlink';

/** Достаёт код комнаты из ссылки screenlink://join/ABCD-EFGH. */
function codeFromUrl(url) {
  const match = /^screenlink:\/\/(?:join\/)?([A-Za-z0-9-]{4,20})/i.exec(String(url || ''));
  return match ? match[1].replace(/-/g, '').toUpperCase() : null;
}

function registerProtocol() {
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(PROTOCOL);
    }
  } catch (err) {
    console.warn('[protocol] register failed:', err && err.message);
  }
}

let tracePath = null;
function trace(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  console.log(line);
  if (!tracePath || !isTesting) return;
  try {
    fs.appendFileSync(tracePath, line + '\n', 'utf8');
  } catch {
    /* ignore */
  }
}

let mainWindow = null;
let pick = { sourceId: null, audio: true }; // выбор пользователя из нашего пикера
let tray = null;
let sharingActive = false;
let isQuitting = false;
let trayHintShown = false;
let injectedCount = 0;

const showWindow = () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow({ show: true });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
};

const sendToRenderer = (channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
};

function updateTray() {
  if (!tray) return;
  tray.setToolTip(sharingActive ? 'ScreenLink — демонстрация идёт' : 'ScreenLink');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Открыть ScreenLink', click: showWindow },
      { label: sharingActive ? '● Демонстрация идёт' : 'Демонстрация выключена', enabled: false },
      { type: 'separator' },
      { label: 'Остановить демонстрацию', enabled: sharingActive, click: () => sendToRenderer('tray:stop-share') },
      { type: 'separator' },
      {
        label: 'Выход',
        click: () => {
          isQuitting = true;
          sendToRenderer('tray:quit');
          setTimeout(() => app.quit(), 250);
        },
      },
    ]),
  );
}

function createTray() {
  if (tray) return tray;
  const image = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'assets', 'icon.png'));
  tray = new Tray(image.resize({ width: 16, height: 16 }));
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  updateTray();
  return tray;
}

app.setAppUserModelId('ru.screenlink.app');

/* ───────────────────────── источники захвата ───────────────────────── */

function excludedSourceIds() {
  const ids = new Set();
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      ids.add(win.getMediaSourceId());
    } catch {
      /* окно уже закрыто */
    }
  }
  return ids;
}

async function listSources() {
  const sources = await desktopCapturer.getSources({
    types: SRC_TYPES,
    thumbnailSize: { width: 480, height: 300 },
    fetchWindowIcons: true,
  });
  const excluded = excludedSourceIds();
  const displays = screen.getAllDisplays();

  return sources
    .filter((s) => !excluded.has(s.id))
    .map((s) => {
      const isScreen = s.id.startsWith('screen');
      let size = null;
      if (isScreen && s.display_id) {
        const display = displays.find((d) => String(d.id) === String(s.display_id));
        if (display) {
          size = {
            width: Math.round(display.size.width * display.scaleFactor),
            height: Math.round(display.size.height * display.scaleFactor),
          };
        }
      }
      return {
        id: s.id,
        name: s.name,
        kind: isScreen ? 'screen' : 'window',
        size,
        thumbnail: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null,
        icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
      };
    });
}

/**
 * Подменяем системный диалог Chrome своим: рендерер уже знает, что выбрал
 * пользователь, поэтому отдаём Chromium готовый источник (+ системный звук).
 */
function installCaptureHandler(ses) {
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'media' || permission === 'display-capture' || permission === 'speaker-selection') {
      return callback(true);
    }
    return callback(false);
  });

  ses.setPermissionCheckHandler((_wc, permission) => {
    return permission === 'media' || permission === 'display-capture' || permission === 'speaker-selection';
  });

  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      (async () => {
        trace('capture handler: request for', request && request.video ? request.video.id || '(no id)' : '(no video)');
        const sources = await desktopCapturer.getSources({
          types: SRC_TYPES,
          thumbnailSize: { width: 0, height: 0 },
        });
        let source = null;
        if (request && request.video && request.video.id) {
          source = sources.find((s) => s.id === request.video.id) || null;
        }
        if (!source && pick.sourceId) source = sources.find((s) => s.id === pick.sourceId) || null;
        if (!source) source = sources.find((s) => s.id.startsWith('screen')) || sources[0] || null;
        if (!source) {
          callback(null);
          return;
        }
        // Системный звук (loopback) поддержан только в Windows.
        const wantAudio = pick.audio && process.platform === 'win32';
        trace('capture handler: -> source', source.id, 'audio', wantAudio ? 'loopback' : 'none');
        callback({ video: source, audio: wantAudio ? 'loopback' : undefined });
      })().catch((err) => {
        trace('capture handler failed:', String((err && err.message) || err));
        callback(null);
      });
    },
    { useSystemPicker: false },
  );
}

/* ───────────────────────────── окно ───────────────────────────── */

function createWindow(opts = {}) {
  const win = new BrowserWindow({
    width: opts.width || 1120,
    height: opts.height || 760,
    x: opts.x,
    y: opts.y,
    minWidth: 720,
    minHeight: 520,
    show: opts.show === undefined ? false : opts.show,
    backgroundColor: '#0a0c12',
    autoHideMenuBar: true,
    title: opts.title || 'ScreenLink',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setMenuBarVisibility(false);
  const query = { ...(opts.query || {}) };
  if (isTesting && mockSignal && !query.signal) query.signal = mockSignal.url;
  win.loadFile(
    path.join(__dirname, '..', 'renderer', 'index.html'),
    Object.keys(query).length ? { query } : undefined,
  );

  if (isTesting) {
    win.webContents.on('console-message', (...args) => {
      const first = args[0];
      if (first && typeof first === 'object' && 'message' in first) {
        trace('[console]', first.level, String(first.message).slice(0, 600), `${first.sourceId}:${first.lineNumber}`);
      } else {
        trace('[console]', args[1], String(args[2]).slice(0, 600), `${args[4]}:${args[3]}`);
      }
    });
    win.webContents.on('did-fail-load', (_e, code, desc) => trace('did-fail-load', code, desc));
    win.webContents.on('render-process-gone', (_e, details) => trace('render-process-gone', JSON.stringify(details)));
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  win.once('ready-to-show', () => {
    if (opts.show !== false) win.show();
  });

  // Закрытие окна = сворачивание в трей: демонстрация продолжает работать.
  win.on('close', (event) => {
    if (isTesting || isQuitting) return;
    const closeToTray = settings.read().closeToTray !== false;
    if (!closeToTray) return;
    event.preventDefault();
    win.hide();
    if (!trayHintShown && sharingActive) {
      trayHintShown = true;
      try {
        new Notification({
          title: 'ScreenLink работает в фоне',
          body: 'Демонстрация продолжается. Вернуться — клик по иконке в трее.',
        }).show();
      } catch {
        /* уведомления могут быть выключены в системе */
      }
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

/* ───────────────────────────── IPC ───────────────────────────── */

function registerIpc() {
  ipcMain.handle('sources:list', () => listSources());

  ipcMain.handle('capture:select', (_e, { id, audio }) => {
    pick = { sourceId: id || null, audio: !!audio };
    return { ok: true, audio: pick.audio && process.platform === 'win32' };
  });

  ipcMain.handle('settings:get', () => settings.read());
  ipcMain.handle('settings:set', (_e, patch) => settings.write(patch || {}));

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    name: app.getName(),
    platform: process.platform,
    arch: process.arch,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    packaged: app.isPackaged,
    audioLoopback: process.platform === 'win32',
  }));

  /* ── звук отдельного приложения (нативный wasapi-helper.exe) ── */

  const procAudio = { child: null, target: null, sender: null };

  function helperPath() {
    const candidates = [
      path.join(process.resourcesPath || '', 'wasapi-helper.exe'),
      path.join(__dirname, '..', '..', 'native', 'bin', 'wasapi-helper.exe'),
      path.join(app.getAppPath(), 'native', 'bin', 'wasapi-helper.exe'),
    ];
    for (const p of candidates) {
      try {
        if (p && fs.existsSync(p)) return p;
      } catch {
        /* ignore */
      }
    }
    return '';
  }

  /** Проверка: работает ли process loopback в режиме «всё, кроме нас». */
  async function probeExclude() {
    const exe = helperPath();
    if (!exe) return false;
    return await new Promise((resolve) => {
      let err = '';
      const child = spawn(exe, ['--exclude', String(process.pid)], { windowsHide: true });
      const timer = setTimeout(() => {
        // не упал за 700 мс — значит активация прошла, режим поддерживается
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve(!/activate failed/i.test(err));
      }, 700);
      child.stderr.on('data', (c) => {
        err += c.toString('utf8');
        if (/activate failed/i.test(err)) {
          clearTimeout(timer);
          try {
            child.kill();
          } catch {
            /* ignore */
          }
          resolve(false);
        }
      });
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.stdout.on('data', () => {
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve(true);
      });
    });
  }

  ipcMain.handle('proc-audio:info', () => {
    const exe = helperPath();
    return {
      available: !!exe && process.platform === 'win32',
      path: exe,
      // loopback на процесс появился в Windows 11 (build 20348+); на Windows 10
      // ActivateAudioInterfaceAsync возвращает E_OUTOFMEMORY.
      supported: process.platform === 'win32' && Number(os.release().split('.')[2] || 0) >= 22000,
      excludeSupported: false, // уточняется через proc-audio:probe
      osRelease: os.release(),
    };
  });

  ipcMain.handle('proc-audio:probe-exclude', async () => {
    const ok = await probeExclude();
    try {
      logLine('main', 'proc-audio exclude supported:', ok);
    } catch {
      /* ignore */
    }
    return ok;
  });

  ipcMain.handle('proc-audio:list', async () => {
    const exe = helperPath();
    if (!exe) return { ok: false, error: 'хелпер не найден', apps: [] };
    try {
      const outText = await new Promise((resolve, reject) => {
        const child = spawn(exe, ['--list'], { windowsHide: true });
        let data = '';
        let err = '';
        child.stdout.on('data', (c) => (data += c.toString('utf8')));
        child.stderr.on('data', (c) => (err += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', () => resolve(data || err));
        setTimeout(() => {
          try {
            child.kill();
          } catch {
            /* ignore */
          }
        }, 4000);
      });
      const apps = JSON.parse(outText);
      if (!Array.isArray(apps)) return { ok: false, error: 'не удалось прочитать список', apps: [] };
      return { ok: true, apps };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err), apps: [] };
    }
  });

  ipcMain.handle('proc-audio:start', async (event, arg) => {
    const exe = helperPath();
    if (!exe) return { ok: false, error: 'хелпер не найден' };
    const exclude = !!(arg && arg.exclude);
    const target = exclude ? process.pid : Number(arg && arg.pid ? arg.pid : arg) || 0;
    if (!target) return { ok: false, error: 'не выбран процесс' };
    if (procAudio.child) {
      try {
        procAudio.child.kill();
      } catch {
        /* ignore */
      }
      procAudio.child = null;
    }
    try {
      const args = exclude ? ['--exclude', String(target)] : ['--pid', String(target)];
      const child = spawn(exe, args, { windowsHide: true });
      procAudio.child = child;
      procAudio.target = target;
      procAudio.sender = event.sender;
      let errText = '';
      child.stderr.on('data', (c) => {
        errText += c.toString('utf8');
        if (isTesting) trace('proc-audio stderr', c.toString('utf8').trim());
      });
      child.stdout.on('data', (buf) => {
        if (procAudio.sender && !procAudio.sender.isDestroyed()) {
          procAudio.sender.send('proc-audio:chunk', buf);
        }
      });
      child.on('exit', (code) => {
        if (procAudio.child === child) procAudio.child = null;
        if (procAudio.sender && !procAudio.sender.isDestroyed()) {
          procAudio.sender.send('proc-audio:end', { code, error: errText.trim().slice(0, 200) });
        }
      });
      return { ok: true, pid: target };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('proc-audio:stop', () => {
    if (procAudio.child) {
      try {
        procAudio.child.kill();
      } catch {
        /* ignore */
      }
      procAudio.child = null;
    }
    procAudio.sender = null;
    return true;
  });

  ipcMain.handle('app:notify', (_e, title, body) => {
    try {
      const { Notification: N } = require('electron');
      if (!N.isSupported()) return false;
      const n = new N({ title: String(title || 'ScreenLink'), body: String(body || ''), silent: false });
      n.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      });
      n.show();
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('app:zoom', (e, factor) => {
    try {
      const wc = e.sender;
      const z = Math.max(0.7, Math.min(1.6, Number(factor) || 1));
      wc.setZoomFactor(z);
      return z;
    } catch {
      return 1;
    }
  });

  ipcMain.handle('app:pickFolder', async () => {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false };
    return { ok: true, dir: res.filePaths[0] };
  });

  ipcMain.handle('app:openExternal', (_e, url) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) return shell.openExternal(url);
    return null;
  });

  ipcMain.handle('app:copy', (_e, text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return true;
  });

  ipcMain.on('input:inject', (_e, payload) => {
    if (!payload || !Array.isArray(payload.events)) return;
    injectedCount += payload.events.length;
    if (isTesting) trace('inject', payload.events.length, 'events');
    input.inject(payload.events, payload.sourceId || null);
  });

  ipcMain.handle('input:count', () => injectedCount);

  ipcMain.handle('recording:save', async (event, payload) => {
    const name = (payload && payload.name) || 'ScreenLink-recording.webm';
    const bytes = payload && payload.bytes ? Buffer.from(payload.bytes) : null;
    if (!bytes || !bytes.length) return { canceled: true };
    if (isTesting) {
      const target = path.join(testDir(), name);
      fs.writeFileSync(target, bytes);
      return { path: target, size: bytes.length };
    }
    // Если пользователь выбрал папку в настройках — пишем сразу туда.
    let recordDir = '';
    try {
      const s = require('./settings').read();
      recordDir = String((s && s.recordDir) || '');
    } catch {
      recordDir = '';
    }
    if (recordDir) {
      try {
        fs.mkdirSync(recordDir, { recursive: true });
        const target = path.join(recordDir, name);
        fs.writeFileSync(target, bytes);
        logLine('main', 'recording saved', target, bytes.length);
        return { path: target, size: bytes.length, dir: recordDir };
      } catch (err) {
        logLine('main', 'recording to recordDir failed', String((err && err.message) || err));
      }
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Сохранить запись демонстрации',
      defaultPath: path.join(recordDir || app.getPath('videos'), name),
      filters: [{ name: 'WebM видео', extensions: ['webm'] }],
    });
    if (canceled || !filePath) return { canceled: true };
    fs.writeFileSync(filePath, bytes);
    return { path: filePath, size: bytes.length };
  });

  ipcMain.handle('viewer:newWindow', (_e, code) => {
    const normalized = String(code || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
    const win = createWindow({ show: true, width: 1120, height: 760, query: { join: normalized } });
    win.webContents.once('did-finish-load', () => win.show());
    return true;
  });

  ipcMain.on('share:state', (_e, sharing) => {
    sharingActive = !!sharing;
    updateTray();
  });

  ipcMain.on('app:open-deeplink', (_e, code) => {
    if (mainWindow) mainWindow.show();
    sendToRenderer('deeplink', code);
  });

  ipcMain.handle('app:autostart', (_e, enable) => {
    const wanted = !!enable;
    const options = { openAtLogin: wanted, args: ['--hidden'] };
    if (process.platform === 'win32' && !app.isPackaged) {
      // В dev-режиме путь указывает на electron.exe — просто сообщаем об этом.
      return { openAtLogin: false, dev: true };
    }
    app.setLoginItemSettings(options);
    return { openAtLogin: app.getLoginItemSettings().openAtLogin };
  });

  ipcMain.handle('app:getAutostart', () => {
    if (process.platform === 'win32' && !app.isPackaged) return { openAtLogin: false, dev: true };
    return { openAtLogin: app.getLoginItemSettings().openAtLogin };
  });

  ipcMain.handle('window:fullscreen', (event, flag) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.setFullScreen(!!flag);
    return true;
  });

  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:install', () => {
    updater.quitAndInstall();
    return true;
  });

  ipcMain.on('app:log', (event, args) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const tag = win && win === mainWindow ? 'renderer' : 'renderer(aux)';
    logLine(tag, ...(Array.isArray(args) ? args : [args]));
  });

  ipcMain.handle('logs:open', async () => {
    const file = logPath();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (!fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
    } catch (err) {
      return { error: String((err && err.message) || err), path: file };
    }

    // Открываем ОДИН проводник: showItemInFolder сам открывает папку и выделяет файл.
    // Раньше дополнительно вызывался openPath — из-за этого открывалось два окна.
    let opened = '';
    try {
      shell.showItemInFolder(file);
    } catch (err) {
      opened = String((err && err.message) || err);
    }
    if (opened) {
      const fallback = await shell.openPath(path.dirname(file)).catch((err) => String(err));
      opened = fallback || '';
    }
    logLine('main', 'open logs folder', path.dirname(file), opened || 'ok');
    return { path: file, dir: path.dirname(file), openError: opened || null };
  });

  ipcMain.handle('logs:tail', (_e, count) => {
    try {
      if (fs.existsSync(logPath())) {
        const text = fs.readFileSync(logPath(), 'utf8').split('\n');
        return text.slice(-Math.max(20, Math.min(400, Number(count) || 120))).join('\n');
      }
    } catch {
      /* ignore */
    }
    return logState.lines.slice(-(Number(count) || 120)).join('\n');
  });

  ipcMain.handle('logs:path', () => logPath());

  ipcMain.handle('turn:cloudflare', async (_e, keyId, apiToken) => {
    const id = String(keyId || '').trim();
    const token = String(apiToken || '').trim();
    if (!id || !token) return { ok: false, error: 'нужны Key ID и API Token' };
    try {
      const https = require('node:https');
      const body = JSON.stringify({ ttl: 86400 });
      const result = await new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: 'rtc.live.cloudflare.com',
            path: '/v1/turn/keys/' + encodeURIComponent(id) + '/credentials/generate',
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
            },
            timeout: 15000,
          },
          (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () => {
              let parsed = null;
              try {
                parsed = JSON.parse(data);
              } catch {
                /* ignore */
              }
              resolve({ status: res.statusCode, body: parsed, raw: data.slice(0, 300) });
            });
          },
        );
        req.on('timeout', () => req.destroy(new Error('таймаут запроса')));
        req.on('error', reject);
        req.write(body);
        req.end();
      });
      if (result.status !== 200) {
        return { ok: false, error: 'Cloudflare вернул ' + result.status + ': ' + (result.raw || '') };
      }
      const iceServers = result.body && result.body.iceServers;
      if (!iceServers) return { ok: false, error: 'в ответе нет iceServers' };
      const list = Array.isArray(iceServers) ? iceServers : [iceServers];
      logLine('turn', 'cloudflare ok, servers=' + list.length);
      return { ok: true, iceServers: list };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.handle('logs:clear', () => {
    try {
      const file = logPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '', 'utf8');
      logState.lines = [];
      logLine('main', 'logs cleared');
      return { ok: true, path: file };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });

  ipcMain.on('test:result', (_e, data) => {
    console.log('TEST_MESSAGE', JSON.stringify(data));
  });
}

/* ───────────────────────────── тесты ───────────────────────────── */

function testDir() {
  // В упакованном приложении app.asar только для чтения — пишем в userData.
  return app.isPackaged
    ? path.join(app.getPath('userData'), 'test-output')
    : path.join(app.getAppPath(), 'test-output');
}

function writeTestOutput(name, payload) {
  const dir = testDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.error('[test] cannot write output:', err);
  }
  console.log('TEST_RESULT ' + name + ' ' + JSON.stringify(payload));
}

function finishTest(name, payload) {
  logLine('test', name, JSON.stringify(payload).slice(0, 400));
  writeTestOutput(name, payload);
  setTimeout(() => app.exit(payload && payload.ok ? 0 : 1), 300);
}

function waitLoaded(win) {
  return new Promise((resolve) => {
    if (!win.webContents.isLoadingMainFrame()) return resolve();
    win.webContents.once('did-finish-load', () => resolve());
    win.webContents.once('did-fail-load', () => resolve());
    setTimeout(resolve, 8000);
  });
}

async function runProbe() {
  const win = createWindow({ show: true, width: 1100, height: 740, query: { debug: '1' } });
  await waitLoaded(win);
  await sleep(1500);
  const out = await win.webContents
    .executeJavaScript('SL.test.buttonsProbe()', true)
    .catch((e) => ({ error: String((e && e.message) || e) }));
  finishTest('probe', out);
}

/** Проверка адаптивности: комната при разных размерах окна без наездов. */
async function runLayoutCheck() {
  const sizes = [
    [1600, 900],
    [1366, 768],
    [1200, 760],
    [1024, 700],
    [900, 640],
    [760, 560],
  ];
  const win = createWindow({ show: true, x: 20, y: 20, width: 1280, height: 800, title: 'layout', query: { debug: '1' } });
  const out = { ok: false, results: [] };
  try {
    await waitLoaded(win);
    await sleep(800);
    await win.webContents.executeJavaScript('SL.test.createRoomTest("Раскладка")', true);
    await sleep(900);

    win.setResizable(true);
    for (const [w, hh] of sizes) {
      try {
        win.setContentSize(w, hh);
      } catch (err) {
        trace('setContentSize failed', String((err && err.message) || err));
      }
      await sleep(500);
      const r = await win.webContents.executeJavaScript('SL.test.layoutProbe()', true).catch((e) => ({ error: String(e) }));
      out.results.push({ size: w + '×' + hh, ...r });
    }
    out.ok = out.results.every(
      (r) => !r.error && r.overlaps && r.overlaps.length === 0 && !r.roomOverflowX && r.updateBtn && r.updateBtn.visible && r.updateBtn.inside && !(r.userbar && r.userbar.clipped) && !(r.controls && r.controls.clipped),
    );
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  finishTest('layout-check', out);
}

async function runE2ERooms() {
  const hostWin = createWindow({ show: true, x: 40, y: 20, width: 560, height: 380, title: 'rooms host', query: { debug: '1' } });
  const guestWin = createWindow({ show: true, x: 620, y: 20, width: 520, height: 360, title: 'rooms guest', query: { debug: '1' } });
  await Promise.all([waitLoaded(hostWin), waitLoaded(guestWin)]);
  await sleep(600);

  const js = (win, expr) => win.webContents.executeJavaScript(expr, true).catch((e) => ({ error: String((e && e.message) || e) }));
  const out = { ok: false };
  try {
    out.hostProfile = await js(hostWin, "SL.App.saveProfile ? (document.querySelector('#profile-input').value='Ильназ', SL.App.saveProfile(), 'ok') : 'no'");
    await sleep(600);
    out.guestProfile = await js(guestWin, "SL.App.saveProfile ? (document.querySelector('#profile-input').value='Друг', SL.App.saveProfile(), 'ok') : 'no'");
    await sleep(600);

    out.room = await js(hostWin, `SL.test.createRoomTest('Вечерний киносеанс')`);
    await sleep(1000);
    const code = out.room && out.room.code;
    out.join = await js(guestWin, `SL.test.joinWithPassword(${JSON.stringify(code)}, '')`);
    await sleep(3000);
    out.hostAfterJoin = await js(hostWin, 'SL.test.roomsState()');
    out.ping = await js(guestWin, 'SL.test.pingRoom()');
    out.sigHost = await js(hostWin, 'SL.test.signalTest()');
    out.sigViewer = await js(guestWin, 'SL.test.signalTest()');
    out.guestRoomName = await js(guestWin, 'SL.Viewer.roomName');
    out.guestSideCode = await js(guestWin, "document.querySelector('#voice-code').textContent");
    out.guestHostName = await js(guestWin, "document.querySelector('#watch-title').textContent");
    out.guestNick = await js(guestWin, "Array.from(document.querySelectorAll('#voice-participants .participant-name')).map((e) => e.textContent)");

    out.rejoin = await js(guestWin, `SL.test.rejoinTest(${JSON.stringify(code)})`);
    await sleep(1000);
    out.hostAfterRejoin = await js(hostWin, 'SL.test.roomsState()');
    out.guestRecent = await js(guestWin, "(SL.settings.recentRooms || []).map((r) => r.code)");

    out.checkRoomBtn = await js(guestWin, 'SL.test.checkRoomTest(' + JSON.stringify(code) + ')');
    out.closed = await js(hostWin, "SL.Host.stop(), 'closed'");
    await sleep(800);
    out.reopened = await js(hostWin, 'SL.test.reopenFromMyRooms()');
    await sleep(500);

    out.ok = !!(
      out.room && out.room.roomName === 'Вечерний киносеанс' && out.room.code &&
      out.join && out.join.active === true &&
      out.hostAfterJoin && out.hostAfterJoin.participants === 2 &&
      out.guestRoomName === 'Вечерний киносеанс' &&
      out.sigHost && out.sigHost.total >= 2 && out.sigHost.online >= 1 &&
      out.sigViewer && out.sigViewer.total >= 2 && out.sigViewer.online >= 1 &&
      out.sigHost.peers.some((p) => p.ver && p.ver.length > 3) &&
      out.checkRoomBtn && out.checkRoomBtn.res && out.checkRoomBtn.res.ok === true &&
      out.checkRoomBtn.text.indexOf('на связи') >= 0 &&
      out.ping && out.ping.ok === true &&
      out.guestNick && out.guestNick.some((n) => n.includes('Друг')) &&
      out.rejoin && out.rejoin.active === true && out.rejoin.participants === 2 &&
      out.hostAfterRejoin && out.hostAfterRejoin.participants === 2 &&
      out.guestRecent && out.guestRecent.includes(code) &&
      out.reopened && out.reopened.code === code && out.reopened.roomName === 'Вечерний киносеанс'
    );
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  finishTest('e2e-rooms', out);
}

async function runE2EAuth() {
  const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  let code = 'PW';
  for (let i = 0; i < 6; i++) code += ALPHA[Math.floor(Math.random() * ALPHA.length)];

  const hostWin = createWindow({ show: true, x: 40, y: 20, width: 520, height: 360, title: 'pw host', query: { debug: '1' } });
  const badWin = createWindow({ show: true, x: 600, y: 20, width: 460, height: 320, title: 'pw wrong', query: { debug: '1' } });
  const goodWin = createWindow({ show: true, x: 600, y: 360, width: 460, height: 320, title: 'pw right', query: { debug: '1' } });
  await Promise.all([waitLoaded(hostWin), waitLoaded(badWin), waitLoaded(goodWin)]);
  await sleep(500);

  const js = (win, expr) => win.webContents.executeJavaScript(expr, true).catch((e) => ({ error: String((e && e.message) || e) }));
  const out = { ok: false, code };

  try {
    out.room = await js(hostWin, `SL.test.startRoomWithPassword(${JSON.stringify(code)}, '1234')`);
    await sleep(1000);
    out.bad = await js(badWin, `SL.test.joinWithPassword(${JSON.stringify(code)}, 'wrong')`);
    await sleep(3000);
    out.badActive = await js(badWin, 'SL.Viewer.active');
    out.badStatus = await js(badWin, "document.querySelector('#join-status').textContent");
    out.hostAfterBad = await js(hostWin, 'SL.test.roomSnapshot()');

    out.good = await js(goodWin, `SL.test.joinWithPassword(${JSON.stringify(code)}, '1234')`);
    await sleep(3000);
    out.hostAfterGood = await js(hostWin, 'SL.test.roomSnapshot()');
    out.goodActive = await js(goodWin, 'SL.Viewer.active');

    // ── Зал ожидания: без пароля, но с подтверждением хоста
    const code2 = 'AP' + code.slice(2);
    await js(hostWin, 'SL.test.setAutoApprove(true)');
    out.room2 = await js(hostWin, `SL.test.startRoomWithApproval(${JSON.stringify(code2)})`);
    await sleep(1200);
    out.waitJoin = await js(goodWin, `SL.test.joinWithPassword(${JSON.stringify(code2)}, '')`);
    await sleep(5000);
    out.waitHost = await js(hostWin, 'SL.test.roomSnapshot()');
    out.waitViewerParticipants = await js(goodWin, 'SL.Viewer.participants.length');

    out.ok = !!(
      out.bad && out.bad.active === false &&
      /парол/i.test(out.badStatus || '') &&
      out.hostAfterBad && out.hostAfterBad.participants.length === 1 &&
      out.good && out.good.active === true &&
      out.hostAfterGood && out.hostAfterGood.participants.length === 2 &&
      out.goodActive === true &&
      out.room2 && out.room2.approval === true &&
      out.waitHost && out.waitHost.participants.length === 2 &&
      out.waitViewerParticipants === 2
    );
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  finishTest('e2e-auth', out);
}

async function runSmoke(win) {
  // Проверка «приложение вообще запускается»: файлы на месте, скрипты загрузились.
  await waitLoaded(win);
  await sleep(1200);
  const res = await win.webContents
    .executeJavaScript(
      `({ sl: typeof window.SL === 'object', app: !!(window.SL && window.SL.App), voice: !!(window.SL && window.SL.Voice), player: !!(window.SL && window.SL.Player), search: location.search })`,
      true,
    )
    .catch((err) => ({ error: String((err && err.message) || err) }));
  const ok = !!(res && res.sl && res.app && res.voice && res.player);
  finishTest('smoke', { ok, ...res });
}

async function runSelfTest(win) {
  trace('selftest: page loaded');
  await sleep(1200);
  const started = Date.now();
  let payload;
  try {
    payload = await Promise.race([
      win.webContents.executeJavaScript('SL.test.captureProbe()', true),
      sleep(30000).then(() => ({ ok: false, error: 'probe timeout 30s' })),
    ]);
    trace('selftest: probe done');
  } catch (err) {
    payload = { ok: false, error: String((err && err.message) || err) };
    trace('selftest: probe failed', payload.error);
  }
  payload = payload || { ok: false, error: 'empty result' };
  if (!payload.captureOk && payload.captures) {
    const bad = payload.captures.find((c) => c.error || !c.aspectMatch);
    payload.captureProblem = bad;
  }
  payload.ms = Date.now() - started;
  finishTest('selftest', payload);
}

async function runUiShot(win) {
  await waitLoaded(win);
  await sleep(1500);
  const dir = testDir();
  const shot = async (name) => {
    try {
      const image = await win.webContents.capturePage();
      fs.writeFileSync(path.join(dir, name + '.png'), image.toPNG());
    } catch (err) {
      trace('screenshot failed', name, String((err && err.message) || err));
    }
  };

  const result = { ok: true };
  try {
    result.codec = await win.webContents.executeJavaScript('SL.test.codec()', true);
    result.home = await win.webContents.executeJavaScript('SL.test.uiHome()', true);
    await shot('ui-home');

    result.picker = await win.webContents.executeJavaScript('SL.test.uiPicker()', true);
    await shot('ui-picker');

    result.camera = await win.webContents.executeJavaScript('SL.test.uiCamera()', true);
    await shot('ui-camera');

    result.share = await win.webContents.executeJavaScript('SL.test.uiShare()', true);
    await sleep(400);
    result.layout = await win.webContents.executeJavaScript('SL.test.layoutProbe()', true);
    result.updateBtn = await win.webContents.executeJavaScript('SL.test.updateBtnTest()', true);
    result.turnTest = await win.webContents.executeJavaScript('SL.test.turnTest()', true);
    result.ann = await win.webContents.executeJavaScript('SL.test.annTest()', true);
    result.channels = await win.webContents.executeJavaScript('SL.test.channelsTest()', true);
    result.social = await win.webContents.executeJavaScript('SL.test.socialTest()', true);
    await shot('ui-share');

    result.watch = await win.webContents.executeJavaScript('SL.test.uiWatch()', true);
    await shot('ui-watch');

    result.settings = await win.webContents.executeJavaScript('SL.test.uiSettings()', true);
    await shot('ui-settings');
  } catch (err) {
    result.ok = false;
    result.error = String((err && err.message) || err);
  }
  finishTest('uishot', result);
}

async function runE2EVoice() {
  const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  let code = 'VC';
  for (let i = 0; i < 6; i++) code += ALPHA[Math.floor(Math.random() * ALPHA.length)];
  const dir = testDir();
  const shot = async (win, name) => {
    try {
      const image = await win.webContents.capturePage();
      fs.writeFileSync(path.join(dir, name + '.png'), image.toPNG());
    } catch {
      /* ignore */
    }
  };

  const hostWin = createWindow({ show: true, x: 40, y: 20, width: 520, height: 360, title: 'room host (voice test)', query: { debug: '1' } });
  const v1 = createWindow({ show: true, x: 600, y: 20, width: 480, height: 340, title: 'room viewer 1 (voice test)', query: { debug: '1' } });
  const v2 = createWindow({ show: true, x: 600, y: 380, width: 480, height: 340, title: 'room viewer 2 (voice test)', query: { debug: '1' } });
  await Promise.all([waitLoaded(hostWin), waitLoaded(v1), waitLoaded(v2)]);
  await sleep(600);

  const out = { ok: false, code };
  const js = (win, expr) => win.webContents.executeJavaScript(expr, true).catch((e) => ({ error: String((e && e.message) || e) }));

  try {
    out.room = await js(hostWin, `SL.test.startVoiceRoom(${JSON.stringify(code)})`);
    await sleep(1200);
    out.join1 = await js(v1, `SL.test.join(${JSON.stringify(code)})`);
    out.join2 = await js(v2, `SL.test.join(${JSON.stringify(code)})`);
    await sleep(4000);

    // Все трое включают микрофон — дальше голосовой mesh.
    out.roomUi = await js(v1, 'SL.test.roomUi()');
    out.roomUiHost = await js(hostWin, 'SL.test.roomUi()');
    out.micHost = await js(hostWin, 'SL.test.micOn()');
    out.mic1 = await js(v1, 'SL.test.micOn()');
    out.mic2 = await js(v2, 'SL.test.micOn()');
    await sleep(8000);

    out.noise = await js(v1, 'SL.Voice.stats().noise');
    out.chatSent = await js(hostWin, 'SL.test.sendChatTest("проверка чата")');
    out.ownChat = await js(hostWin, 'SL.test.chatLog()');
    out.chatPersist = await js(hostWin, 'SL.test.chatPersistTest()');
    out.micGain = await js(v1, 'SL.test.setMicGainTest(1.5)');
    await sleep(2500);
    out.chatV1 = await js(v1, 'SL.test.chatLog()');
    out.chatV2 = await js(v2, 'SL.test.chatLog()');

    out.reactionSent = await js(hostWin, 'SL.test.sendReactionTest("👍")');
    await sleep(1500);
    out.reactionV1 = await js(v1, 'SL.test.reactionsSeen()');

    out.recStart = await js(hostWin, 'SL.test.startSharingInRoom()');
    await sleep(4000);
    out.recOn = await js(hostWin, 'SL.test.recordToggleTest()');
    await sleep(4000);
    out.recOff = await js(hostWin, 'SL.test.recordToggleTest()');
    await sleep(2500);
    out.recordings = fs.readdirSync(dir).filter((f) => f.endsWith('.webm')).map((f) => fs.statSync(path.join(dir, f)).size);
    out.stopShareEarly = await js(hostWin, 'SL.test.stopSharingRoom()');

    out.statesBefore = await js(hostWin, 'SL.test.rosterStates()');
    out.masterMuteOff = await js(v1, 'SL.test.masterMute()');
    await sleep(1500);
    out.statesAfter = await js(hostWin, 'SL.test.rosterStates()');
    await sleep(1200);
    out.masterMuteOn = await js(v1, 'SL.test.masterMute()');
    out.voiceDiag = await js(hostWin, 'SL.test.voiceDiagTest()');
    out.host = await js(hostWin, 'SL.test.roomSnapshot()');
    out.viewer1 = await js(v1, 'SL.test.roomSnapshot()');
    out.viewer2 = await js(v2, 'SL.test.roomSnapshot()');
    await shot(hostWin, 'voice-host');
    await shot(v1, 'voice-viewer1');

    // Демонстрация включается уже внутри живой комнаты.
    out.share = await js(hostWin, 'SL.test.startSharingInRoom()');
    await sleep(6000);
    out.hostShareUi = await js(hostWin, 'SL.test.hostShareUi()');
    out.shareDiag = await js(hostWin, 'SL.test.shareDiagTest()');
    await sleep(1500);
    await shot(hostWin, 'voice-host-sharing');
    out.afterShare1 = await js(v1, 'SL.test.roomSnapshot()');
    out.afterShare2 = await js(v2, 'SL.test.roomSnapshot()');
    out.shareStats = await js(hostWin, 'SL.test.hostStats()');
    await shot(v1, 'voice-with-video');

    // И выключается — комната остаётся.
    out.kick = await js(hostWin, 'SL.test.kickGuest()');
    await sleep(2500);
    out.afterKickHost = await js(hostWin, 'SL.test.roomSnapshot()');

    out.stopShare = await js(hostWin, 'SL.test.stopSharingRoom()');
    await sleep(4000);
    out.afterStop1 = await js(v1, 'SL.test.roomSnapshot()');
    out.afterStop2 = await js(v2, 'SL.test.roomSnapshot()');

    const voiceOk = (snap) =>
      snap && snap.micOn === true && snap.voice && snap.voice.peers.length === 2 &&
      snap.voice.peers.every((p) => p.state === 'connected' && p.audio) &&
      Object.values(snap.traffic || {}).some((b) => b > 0);

    out.ok = !!(
      out.host && out.host.participants.length === 3 &&
      out.viewer1 && out.viewer1.participants.length === 3 &&
      out.viewer2 && out.viewer2.participants.length === 3 &&
      out.shareDiag && out.shareDiag.sources.length >= 1 && out.shareDiag.sources.some((s) => s.trackW > 0) &&
      out.shareDiag.viewers.some((v) => v.conn === 'connected' && v.bytes > 0) &&
      out.voiceDiag && out.voiceDiag.peers.length === 2 && out.voiceDiag.peers.every((p) => p.conn === 'connected' && p.bytesIn > 0 && p.bytesOut > 0) &&
      voiceOk(out.host) && voiceOk(out.viewer1) && voiceOk(out.viewer2) &&
      out.afterShare1 && out.afterShare1.videos >= 1 && out.afterShare1.playerHidden === false &&
      out.afterShare2 && out.afterShare2.videos >= 1 &&
      out.stopShare && out.stopShare.voiceOnly === true &&
      out.afterStop1 && out.afterStop1.videos === 0 && out.afterStop1.voiceRoomHidden === false &&
      out.afterStop1.voice.peers.every((p) => p.state === 'connected') &&
      out.noise && out.noise.active === true && out.noise.level === 'medium' &&
      out.chatV1 && out.chatV1.some((line) => line.includes('проверка чата')) &&
      out.ownChat && out.ownChat.some((line) => line.includes('проверка чата')) &&
      out.chatPersist && out.chatPersist.before >= 1 && out.chatPersist.stored === true &&
      out.chatPersist.restored.some((t) => t.includes('проверка сохранения')) &&
      out.micGain && out.micGain.gain === 1.5 &&
      out.statesAfter && out.statesAfter.some((p) => p.deaf === true) &&
      out.reactionV1 > 0 &&
      out.recordings && out.recordings.some((s) => s > 5000) &&
      out.chatV2 && out.chatV2.some((line) => line.includes('проверка чата')) &&
      out.kick && out.kick.ok === true &&
      out.afterKickHost && out.afterKickHost.participants.length === 2 &&
      out.masterMuteOff && out.masterMuteOff.masterMuted === true && out.masterMuteOff.micMuted === true &&
      out.masterMuteOn && out.masterMuteOn.masterMuted === false &&
      out.afterStop2 && out.afterStop2.videos === 0
    );
  } catch (err) {
    out.error = String((err && err.message) || err);
  }
  if (mockSignal) {
    try {
      const res = await fetch(mockSignal.url + '/stats');
      out.mock = await res.json();
    } catch (err) {
      out.mock = { error: String((err && err.message) || err) };
    }
  }
  finishTest('e2e-voice', out);
}

async function runE2EWeb() {
  const http = require('node:http');
  const root = path.join(app.getAppPath(), 'docs');
  if (!fs.existsSync(path.join(root, 'index.html'))) {
    finishTest('e2e-web', { ok: false, error: 'нет docs/ — выполните npm run build:web' });
    return;
  }

  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const file = path.join(root, urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, ''));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  let code = 'WEB';
  for (let i = 0; i < 5; i++) code += ALPHA[Math.floor(Math.random() * ALPHA.length)];
  const dir = testDir();

  const hostWin = createWindow({ show: true, x: 40, y: 30, width: 520, height: 340, title: 'host (web test)', query: { preset: '720p30', source: 'screen', debug: '1' } });
  const webWin = new BrowserWindow({
    show: true,
    x: 600,
    y: 30,
    width: 520,
    height: 340,
    title: 'web viewer (test)',
    backgroundColor: '#080a10',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  await waitLoaded(hostWin);

  webWin.webContents.on('console-message', (...args) => {
    const first = args[0];
    if (first && typeof first === 'object' && 'message' in first) trace('[web]', first.level, String(first.message).slice(0, 300));
    else trace('[web]', args[1], String(args[2]).slice(0, 300));
  });
  webWin.webContents.on('did-fail-load', (_e, code2, desc) => trace('[web] load fail', code2, desc));

  const out = { ok: false, code, port };
  try {
    out.hostStart = await hostWin.webContents.executeJavaScript(`SL.test.startHost(${JSON.stringify(code)})`, true);
    await sleep(1200);
    const sig = mockSignal ? `&signal=${encodeURIComponent(mockSignal.url)}` : '';
    await webWin.loadURL(`http://127.0.0.1:${port}/?code=${code}${sig}`);

    for (let i = 0; i < 40; i++) {
      await sleep(1000);
      out.webStats = await webWin.webContents.executeJavaScript('SL.Viewer.stats', true).catch(() => null);
      out.webPlayer = await webWin.webContents.executeJavaScript('SL.Player.snapshot()', true).catch(() => null);
      if (out.webStats && out.webStats.kbps > 50 && out.webStats.width > 0) break;
    }
    out.hostStats = await hostWin.webContents.executeJavaScript('SL.test.hostStats()', true).catch(() => null);
    out.webUi = await webWin.webContents.executeJavaScript(
      `({ videos: document.querySelectorAll('#player-tiles video').length, page: !!document.querySelector('.player'), hidden: document.getElementById('player').hidden })`,
      true,
    ).catch(() => null);
    try {
      const image = await webWin.webContents.capturePage();
      fs.writeFileSync(path.join(dir, 'e2e-web.png'), image.toPNG());
    } catch {
      /* ignore */
    }
    out.ok = !!(
      out.webStats && out.webStats.kbps > 50 && out.webStats.width > 0 &&
      out.webPlayer && out.webPlayer.videos.length >= 1 && out.webPlayer.mainWidth > 0 &&
      out.webUi && out.webUi.page && !out.webUi.hidden
    );
  } catch (err) {
    out.error = String((err && err.message) || err);
  } finally {
    server.close();
  }
  finishTest('e2e-web', out);
}

async function runE2E() {
  const watchdog = setTimeout(() => {
    finishTest('e2e', { ok: false, error: 'watchdog: тест не уложился в 170 секунд' });
  }, 170000);
  try {
    return await runE2EInner();
  } finally {
    clearTimeout(watchdog);
  }
}

async function runE2EInner() {
  // Восемь символов из алфавита комнат, чтобы код прошёл нормализацию.
  const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  let code = 'E2E';
  for (let i = 0; i < 5; i++) code += ALPHA[Math.floor(Math.random() * ALPHA.length)];
  const presetArg = argv.find((a) => a.startsWith('--preset='));
  const preset = presetArg ? presetArg.slice('--preset='.length) : '720p30';
  const sourceArg = argv.find((a) => a.startsWith('--source='));
  const source = sourceArg ? sourceArg.slice('--source='.length) : 'screen';
  const intArg = (name, def) => {
    const found = argv.find((a) => a.startsWith('--' + name + '='));
    return found ? found.slice(name.length + 3) : def;
  };
  const screens = intArg('screens', '0');
  const camera = intArg('camera', '0');
  const mic = intArg('mic', '0');
  const dir = testDir();

  const shot = async (win, name) => {
    try {
      const image = await win.webContents.capturePage();
      fs.writeFileSync(path.join(dir, name + '.png'), image.toPNG());
    } catch (err) {
      trace('screenshot failed', name, String((err && err.message) || err));
    }
  };

  const hostWin = createWindow({
    show: true,
    x: 40,
    y: 30,
    width: 520,
    height: 340,
    title: 'ScreenLink host (test)',
    query: { preset, source, screens, camera, mic, debug: '1', autoallow: '1' },
  });
  const viewerWin = createWindow({ show: true, x: 600, y: 30, width: 440, height: 300, title: 'ScreenLink viewer 1 (test)', query: { debug: '1' } });
  const viewer2Win = createWindow({ show: true, x: 600, y: 350, width: 440, height: 300, title: 'ScreenLink viewer 2 (test)', query: { debug: '1' } });
  await Promise.all([waitLoaded(hostWin), waitLoaded(viewerWin), waitLoaded(viewer2Win)]);
  await sleep(600);

  const out = { ok: false, code, preset };
  try {
    out.hostStart = await hostWin.webContents.executeJavaScript(`SL.test.startHost(${JSON.stringify(code)})`, true);
    await sleep(1200);
    out.viewer1Join = await viewerWin.webContents.executeJavaScript(`SL.test.join(${JSON.stringify(code)})`, true);
    await sleep(1500);
    out.viewer2Join = await viewer2Win.webContents.executeJavaScript(`SL.test.join(${JSON.stringify(code)})`, true);

    for (let i = 0; i < 45; i++) {
      await sleep(1000);
      out.hostStats = await hostWin.webContents.executeJavaScript('SL.test.hostStats()', true).catch(() => null);
      out.viewer1 = await viewerWin.webContents.executeJavaScript('SL.test.viewerStats()', true).catch(() => null);
      out.viewer2 = await viewer2Win.webContents.executeJavaScript('SL.test.viewerStats()', true).catch(() => null);
      const bothViewers = out.hostStats && out.hostStats.viewers === 2;
      const bothAlive = [out.viewer1, out.viewer2].every((s) => s && s.kbps > 50 && s.width > 0);
      if (bothViewers && bothAlive) break;
    }

    // Смена состава источников с пересогласованием (без переподключения зрителей).
    out.viewer1UiBefore = await viewerWin.webContents.executeJavaScript('SL.test.viewerUi()', true).catch(() => null);

    out.hostUi = await hostWin.webContents.executeJavaScript('SL.test.uiHome()', true).catch(() => null);
    // сетка: все видео-дорожки в плитках
    out.zoom = await viewerWin.webContents.executeJavaScript('SL.test.zoomTest()', true).catch(() => null);
    out.gridMode = await viewerWin.webContents.executeJavaScript('SL.test.playerMode("grid")', true).catch(() => null);
    out.gridUi = await viewerWin.webContents.executeJavaScript('SL.test.viewerUi()', true).catch(() => null);
    await viewerWin.webContents.executeJavaScript('SL.test.playerMode("single")', true).catch(() => null);

    // удалённое управление: зритель просит, хост авто-разрешает
    out.controlRequest = await viewerWin.webContents.executeJavaScript('SL.test.requestControl()', true).catch(() => null);
    await sleep(2500);
    out.controlState = await viewerWin.webContents.executeJavaScript('SL.test.controlUi()', true).catch(() => null);
    out.controlState.hostAllowed = await hostWin.webContents
      .executeJavaScript('SL.Host.viewers.some((v) => v.controlAllowed)', true)
      .catch(() => null);
    await viewerWin.webContents.executeJavaScript('SL.test.sendTestInput()', true).catch(() => null);
    await sleep(1200);
    out.injected = await viewerWin.webContents.executeJavaScript('SL.test.inputCount()', true).catch(() => null);

    // запись демонстрации (в тестах сохраняется в test-output без диалога)
    out.recordStart = await hostWin.webContents.executeJavaScript('SL.test.recordToggle()', true).catch(() => null);
    await sleep(3000);
    out.recordStop = await hostWin.webContents.executeJavaScript('SL.test.recordToggle()', true).catch(() => null);
    await sleep(2500);
    out.recordings = fs.readdirSync(dir).filter((f) => f.endsWith('.webm')).map((f) => ({ name: f, size: fs.statSync(path.join(dir, f)).size }));

    out.switchResult = await hostWin.webContents.executeJavaScript('SL.test.applySourcesTest("camera")', true).catch((e) => ({ error: String(e) }));
    await sleep(6000);
    out.afterSwitch = {
      hostViewers: (await hostWin.webContents.executeJavaScript('SL.test.hostStats()', true).catch(() => null) || {}).viewers,
      viewer1: await viewerWin.webContents.executeJavaScript('SL.test.viewerStats()', true).catch(() => null),
      viewer2: await viewer2Win.webContents.executeJavaScript('SL.test.viewerStats()', true).catch(() => null),
    };

    out.viewer1Ui = await viewerWin.webContents.executeJavaScript('SL.test.viewerUi()', true).catch(() => null);
    out.viewer2Ui = await viewer2Win.webContents.executeJavaScript('SL.test.viewerUi()', true).catch(() => null);
    await shot(hostWin, 'e2e-host');
    await shot(viewerWin, 'e2e-viewer1');
    await shot(viewer2Win, 'e2e-viewer2');
  } catch (err) {
    out.error = String((err && err.message) || err);
    finishTest('e2e', out);
    return;
  }

  // Сколько видеодорожек реально отдаёт хост — от этого зависит число плиток.
  const videoSources = (out.hostStart && Array.isArray(out.hostStart.sources)
    ? out.hostStart.sources.filter((s) => s && s.kind === 'video').length
    : 1) || 1;

  out.ok = !!(
    out.hostStats &&
    out.hostStats.viewers === 2 &&
    out.viewer1 &&
    out.viewer1.kbps > 50 &&
    out.viewer1.width > 0 &&
    out.viewer2 &&
    out.viewer2.kbps > 50 &&
    out.viewer2.width > 0 &&
    out.viewer1Ui &&
    out.viewer1Ui.playerVisible &&
    out.viewer1UiBefore &&
    out.viewer1UiBefore.videoWidth > 0 &&
    out.viewer1UiBefore &&
    out.viewer1UiBefore.player &&
    out.viewer1UiBefore.player.videos.length === videoSources &&
    out.viewer2Ui &&
    out.viewer2Ui.playerVisible &&
    out.afterSwitch &&
    out.afterSwitch.hostViewers === 2 &&
    out.afterSwitch.viewer1 &&
    out.afterSwitch.viewer1.connectionState === 'connected' &&
    out.afterSwitch.viewer1.width > 0 &&
    out.afterSwitch.viewer2 &&
    out.afterSwitch.viewer2.width > 0 &&
    out.afterSwitch.viewer1.fps > 0 &&
    out.controlState &&
    out.controlState.state === 'allowed' &&
    out.controlState.hostAllowed === true &&
    typeof out.injected === 'number' &&
    out.injected > 0 &&
    out.zoom && out.zoom.before.label === '100%' &&
    out.zoom.zoomed.label === '156%' && /scale\(1\.5625\)/.test(out.zoom.zoomed.transform) &&
    out.zoom.afterOut.label === '125%' && out.zoom.reset.label === '100%' &&
    out.gridUi &&
    out.gridUi.player &&
    out.gridUi.player.mode === 'grid' &&
    out.gridUi.player.tiles === videoSources &&
    out.recordings &&
    out.recordings.length >= 1 &&
    out.recordings[0].size > 1000
  );
  finishTest('e2e', out);
}
/* ───────────────────────────── запуск ───────────────────────────── */

if (!isTesting) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
  } else {
    app.on('second-instance', (_event, commandLine) => {
      const linkCode = (commandLine || []).map(codeFromUrl).find(Boolean);
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      if (linkCode) sendToRenderer('deeplink', linkCode);
    });
  }
}

// Все тестовые режимы работают в отдельной папке данных, чтобы не менять настройки пользователя.
if (isTesting) {
  try {
    const testData = path.join(require('node:os').tmpdir(), 'screenlink-test-data');
    fs.mkdirSync(testData, { recursive: true });
    app.setPath('userData', testData);
  } catch (err) {
    console.warn('cannot isolate test data:', err && err.message);
  }
}

app.whenReady().then(async () => {
  registerProtocol();
  if (isTesting && !noMock) {
    try {
      ({ startMockNtfy } = require('../../tools/mock-ntfy'));
      mockSignal = await startMockNtfy(0);
      trace('mock signaling:', mockSignal.url);
    } catch (err) {
      trace('mock signaling failed:', String((err && err.message) || err));
    }
  }
  if (isTesting) {
    const dir = testDir();
    fs.mkdirSync(dir, { recursive: true });
    tracePath = path.join(dir, (isSelfTest ? 'selftest' : 'e2e') + '.trace.log');
    try {
      fs.writeFileSync(tracePath, '');
    } catch {
      /* ignore */
    }
  }
  logLine('main', 'start', app.getVersion(), 'testing=' + isTesting, 'electron=' + process.versions.electron);
  trace('ready, testing=', isTesting);
  installCaptureHandler(session.defaultSession);
  registerIpc();

  if (isSmoke) {
    const win = createWindow({ show: false });
    win.webContents.once('did-finish-load', () => runSmoke(win));
    return;
  }

  if (isSelfTest) {
    const win = createWindow({ show: false });
    win.webContents.once('did-finish-load', () => runSelfTest(win));
    return;
  }

  if (isE2E) {
    runE2E();
    return;
  }

  if (isE2EWeb) {
    runE2EWeb();
    return;
  }

  if (isE2EVoice) {
    runE2EVoice();
    return;
  }

  if (isE2EAuth) {
    runE2EAuth();
    return;
  }

  if (isE2ERooms) {
    runE2ERooms();
    return;
  }

  if (isLayoutCheck) {
    runLayoutCheck();
    return;
  }

  if (isIceProbe) {
    runIceProbe();
    return;
  }

  if (isProbe) {
    runProbe();
    return;
  }

  if (isUiShot) {
    const win = createWindow({ show: true, width: 1120, height: 760, query: { debug: '1' } });
    win.webContents.once('did-finish-load', () => runUiShot(win));
    return;
  }

  updater.init(() => mainWindow);

  const hidden = argv.includes('--hidden');
  mainWindow = createWindow({ show: !hidden });
  if (!hidden) mainWindow.webContents.once('did-finish-load', () => mainWindow.show());
  createTray();

  if (startLink) {
    mainWindow.webContents.once('did-finish-load', () => setTimeout(() => sendToRenderer('deeplink', startLink), 600));
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow({ show: true });
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  input.dispose();
  if (mockSignal) mockSignal.close();
});

// Ссылка screenlink://join/CODE — Windows отдаёт её в argv второго экземпляра.
const startLink = process.argv.map(codeFromUrl).find(Boolean);
app.on('open-url', (event, url) => {
  event.preventDefault();
  const linkCode = codeFromUrl(url);
  if (linkCode) sendToRenderer('deeplink', linkCode);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
