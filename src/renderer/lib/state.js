'use strict';
/* Общее состояние, настройки, утилиты. */
(function () {
  const SL = (window.SL = window.SL || {});

  SL.$ = (sel, root = document) => root.querySelector(sel);
  SL.$$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // Пресеты качества: разрешение/кадры при захвате + битрейт на зрителя.
  SL.PRESETS = {
    // Экономные режимы: нужны, когда трафик идёт через TURN с лимитом (например,
    // 500 МБ/мес у бесплатного тарифа) — 360p/10fps ≈ 250 кбит/с, ~2 часа на 220 МБ.
    '360p10': { label: '360p · 10 fps (эконом)', short: '360p · 10', w: 640, h: 360, fps: 10, mbps: 0.35 },
    '480p15': { label: '480p · 15 fps (эконом)', short: '480p · 15', w: 854, h: 480, fps: 15, mbps: 0.7 },
    '720p30': { label: '720p · 30 fps', short: '720p · 30', w: 1280, h: 720, fps: 30, mbps: 5 },
    '1080p30': { label: '1080p · 30 fps', short: '1080p · 30', w: 1920, h: 1080, fps: 30, mbps: 8 },
    '1080p60': { label: '1080p · 60 fps', short: '1080p · 60', w: 1920, h: 1080, fps: 60, mbps: 12 },
    '1440p60': { label: '1440p · 60 fps', short: '1440p · 60', w: 2560, h: 1440, fps: 60, mbps: 16 },
    '2160p60': { label: '4K · 60 fps', short: '4K · 60', w: 3840, h: 2160, fps: 60, mbps: 28 },
    // Без уменьшения: кодируется ровно то, что захвачено (тяжелее для ПК).
    native: { label: 'Нативное разрешение экрана (тяжелее)', short: 'Нативное', w: 3840, h: 2160, fps: 60, mbps: 20 },
  };

  SL.FALLBACK_SETTINGS = {
    nickname: '',
    preset: '1080p60',
    shareAudio: true,
    noiseLevel: 'medium',
  micDeviceId: '',
  micGain: 1,
    autoMic: true,
    uiScale: 1,
    recordDir: '',
    hotkeys: {},
  outputDeviceIds: [],
    pttEnabled: true,
    sounds: false,
    roomPassword: '',
  requireApproval: false,
  profile: { id: '', name: '', color: '' },
  myRooms: [],
  recentRooms: [],
    customBitrateMbps: null,
    signaling: { server: 'https://ntfy.sh',
    mirrors: ['https://ntfy.envs.net', 'https://ntfy.adminforge.de', 'https://ntfy.hostux.net'] },
  };

  SL.settings = {
    ...SL.FALLBACK_SETTINGS,
    signaling: { ...SL.FALLBACK_SETTINGS.signaling },
  };
  SL.info = { platform: 'win32', version: '1.0.0', audioLoopback: true };

  // Свой сервер сигнализации можно задать ссылкой: ?signal=https://ntfy.example.com
  // (работает и в приложении, и в веб-версии, где настройки не загружаются с диска).
  const __forcedServer = new URLSearchParams(location.search).get('signal');
  if (__forcedServer) {
    // В тестах работаем только с указанным сервером, без публичных зеркал.
    SL.settings.signaling = { ...SL.settings.signaling, server: __forcedServer, mirrors: [] };
  }

  SL.loadSettings = async () => {
    try {
      const saved = await window.sl.getSettings();
      SL.settings = {
        ...SL.FALLBACK_SETTINGS,
        ...(saved || {}),
        signaling: { ...SL.FALLBACK_SETTINGS.signaling, ...((saved || {}).signaling || {}) },
        turn: { ...SL.FALLBACK_SETTINGS.turn, ...((saved || {}).turn || {}) },
      };
      // Свой сервер сигнализации для тестов и ручного запуска: ?signal=http://127.0.0.1:8080
      const forcedServer = new URLSearchParams(location.search).get('signal');
      if (forcedServer) SL.settings.signaling.server = forcedServer;
    } catch (err) {
      console.warn('settings load failed', err);
    }
    return SL.settings;
  };

  SL.saveSettings = async (patch) => {
    Object.assign(SL.settings, patch);
    if (patch && patch.signaling) {
      SL.settings.signaling = { ...SL.settings.signaling, ...patch.signaling };
    }
    try {
      await window.sl.setSettings(patch);
    } catch (err) {
      console.warn('settings save failed', err);
    }
    return SL.settings;
  };

  /** Итоговый битрейт в Мбит/с: ручной (кбит/с) или пресет. */
  SL.bitrateKbpsFor = (preset) => {
    const kbps = Number(SL.settings.customBitrateKbps);
    if (kbps > 0) return Math.round(kbps);
    return Math.round(SL.bitrateFor(preset) * 1000);
  };

  SL.bitrateFor = (preset) => {
    const custom = Number(SL.settings.customBitrateMbps);
    if (custom > 0) return custom;
    const P = SL.PRESETS[preset] || SL.PRESETS['1080p60'];
    return P.mbps;
  };

  /* ── коды комнат ── */

  // Без похожих символов (0/O, 1/I/L) — код проще диктовать голосом.
  const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  SL.ALPHABET = ALPHABET;

  SL.makeCode = () => {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let out = '';
    for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
    return out;
  };

  SL.normalizeCode = (raw) => {
    const cleaned = String(raw || '')
      .toUpperCase()
      .replace(/[^0-9A-Z]/g, '');
    let out = '';
    for (const ch of cleaned) {
      if (ALPHABET.includes(ch)) out += ch;
    }
    return out.slice(0, 8);
  };

  SL.formatCode = (raw) => {
    const c = SL.normalizeCode(raw);
    return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
  };

  /* ── форматирование ── */

  SL.fmtKbps = (kbps) => {
    if (!kbps || kbps < 0) return '0 Мбит/с';
    if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Мбит/с`;
    return `${Math.round(kbps)} Кбит/с`;
  };

  SL.fmtRes = (w, h) => (w && h ? `${w}×${h}` : '—');

  SL.debug = new URLSearchParams(location.search).has('debug');

  SL.log = (...args) => {
    if (window.sl && window.sl.log) window.sl.log(...args);
    else console.log(...args);
  };

  /* ── тосты ── */

  SL.toast = (message, kind = 'info', ms = 3600) => {
    const box = SL.$('#toasts');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `toast toast--${kind}`;
    el.textContent = message;
    box.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .2s, transform .2s';
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      setTimeout(() => el.remove(), 220);
    }, ms);
  };

  /* ── экраны ── */

  SL.showScreen = (name) => {
    for (const el of SL.$$('.screen')) {
      el.classList.toggle('is-active', el.dataset.screen === name);
    }
    document.body.dataset.screen = name;
    SL.currentScreen = name;
  };

  /* ── мелкие утилиты ── */

  /** Цвет аватара из id/имени — стабильный, как в Discord. */
  SL.avatarColor = (seed) => {
    const text = String(seed || 'user');
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 360;
    return `hsl(${hash} 62% 52%)`;
  },

  /** Гарантируем, что у пользователя есть аккаунт (хотя бы имя). */
  SL.ensureProfile = async () => {
    const p = { ...(SL.settings.profile || {}) };
    let changed = false;
    if (!p.id) {
      p.id = 'u_' + Math.random().toString(36).slice(2, 10);
      changed = true;
    }
    if (!p.color) {
      p.color = '';
      changed = true;
    }
    if (changed) {
      SL.settings.profile = p;
      try {
        await window.sl.setSettings({ profile: p });
      } catch {
        /* ignore */
      }
    }
    return SL.settings.profile;
  };

  /** Аватары участников: vid -> dataURL. */
  SL.avatars = {};

  SL.displayName = () => (SL.settings.profile && SL.settings.profile.name) || SL.settings.nickname || 'Гость';

  SL.initials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 1).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  SL.sleep = sleep;

  /**
   * Виртуальные локальные сети (Radmin VPN, Hamachi, Tailscale, ZeroTier).
   * Если оба компьютера в одной такой сети — WebRTC соединится напрямую,
   * TURN не нужен, потому что адреса видны друг другу.
   */
  SL.virtualNet = (addr) => {
    const ip = String(addr || '');
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return '';
    const [a, b] = ip.split('.').map(Number);
    if (a === 26) return 'Radmin VPN';
    if (a === 25) return 'Hamachi';
    if (a === 100 && b >= 64 && b <= 127) return 'Tailscale';
    if (a === 10 && (b === 147 || b === 242)) return 'ZeroTier';
    return '';
  };

  /* ── шифрование сигнализации ── */

  const sigKeys = new Map();
  const sigCacheKey = (code, password) => String(code || '') + '|' + String(password || '');

  /** Ключ AES-GCM из кода комнаты (+пароль). Кэшируется по паре code|password. */
  SL.signalKey = async (code, password) => {
    const id = sigCacheKey(code, password);
    if (sigKeys.has(id)) return sigKeys.get(id);
    const enc = new TextEncoder();
    const base = await crypto.subtle.importKey('raw', enc.encode(String(code || '') + '|' + String(password || '')), 'PBKDF2', false, [
      'deriveKey',
    ]);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: enc.encode('screenlink/sig/v1'), iterations: 120000, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    sigKeys.set(id, key);
    return key;
  };

  /** Запечатать строку: e1:<base64 iv>.<base64 cipher> */
  SL.sealText = async (text, key) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(text);
    const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
    return 'e1:' + SL.b64encode(iv) + '.' + SL.b64encode(new Uint8Array(buf));
  };

  SL.unsealText = async (text, key) => {
    const body = String(text || '').slice(3);
    const dot = body.indexOf('.');
    if (dot < 0) throw new Error('битый формат');
    const iv = SL.b64decode(body.slice(0, dot));
    const data = SL.b64decode(body.slice(dot + 1));
    const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
    return new TextDecoder().decode(buf);
  };

  /* ── WebRTC: конфигурация и ожидание ICE ── */

  SL.pcConfig = () => {
    const customStun = String(SL.settings.stunUrl || '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    const iceServers = [
      {
        urls: customStun.length
          ? customStun
          : ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'],
      },
    ];

    const turn = SL.settings.turn || {};
    if (turn.url) {
      iceServers.push({
        urls: String(turn.url)
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean),
        username: turn.username || undefined,
        credential: turn.credential || undefined,
      });
    }

    // Публичные бесплатные TURN (openrelay и подобные) больше не работают —
    // проверено пробником: relay-кандидаты не собираются. Используем только
    // явно настроенный TURN или кэш Cloudflare.
    const cache = SL.settings.turnCache;
    if (turn.provider === 'cloudflare' && cache && Array.isArray(cache.iceServers) && cache.iceServers.length) {
      for (const srv of cache.iceServers) iceServers.push(srv);
    }

    return {
      sdpSemantics: 'unified-plan',
      iceServers,
      // Через VPN/DPI иногда проходит только TURN-релей — включается в настройках.
      iceTransportPolicy: SL.settings.forceRelay ? 'relay' : 'all',
      iceCandidatePoolSize: 2,
      bundlePolicy: 'max-bundle',
    };
  };

  /*
   * Trickle ICE: кандидаты уходят по мере появления. Ждать полного сбора нельзя —
   * публичные STUN отвечают через 5-10 секунд, и без trickle собеседник получает
   * SDP только с приватными адресами, из-за чего соединение не устанавливается.
   */
  SL.trickle = (pc, sendFn) => {
    let batch = [];
    let timer = null;
    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!batch.length) return;
      const cands = batch;
      batch = [];
      try {
        sendFn({ cands });
      } catch {
        /* ignore */
      }
    };
    const onCand = (e) => {
      if (!e.candidate) {
        flush();
        try {
          sendFn({ end: true });
        } catch {
          /* ignore */
        }
        return;
      }
      const c = e.candidate;
      batch.push({ c: c.candidate, m: c.sdpMid, i: c.sdpMLineIndex, u: c.usernameFragment });
      if (!timer) timer = setTimeout(flush, 250);
    };
    pc.addEventListener('icecandidate', onCand);
    return () => {
      pc.removeEventListener('icecandidate', onCand);
      if (timer) clearTimeout(timer);
      timer = null;
    };
  };

  /** Приём кандидатов: до setRemoteDescription складываем в очередь. */
  SL.applyIce = (pc, cands) => {
    if (!Array.isArray(cands) || !cands.length) return;
    if (!pc.remoteDescription) {
      pc.__pendingIce = (pc.__pendingIce || []).concat(cands);
      return;
    }
    for (const c of cands) {
      try {
        pc.addIceCandidate({ candidate: c.c, sdpMid: c.m, sdpMLineIndex: c.i, usernameFragment: c.u }).catch(() => {});
      } catch {
        /* ignore */
      }
    }
  };

  /** Разбираем накопленные кандидаты — вызывать сразу после setRemoteDescription. */
  SL.flushIce = (pc) => {
    const pending = pc.__pendingIce || [];
    pc.__pendingIce = [];
    if (pending.length) SL.applyIce(pc, pending);
  };

  SL.waitIce = (pc, timeoutMs = 3000) =>
    new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', check);
        resolve();
      };
      const check = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      pc.addEventListener('icegatheringstatechange', check);
    });

  /* ── упаковка сообщений сигнализации (gzip + base64) ── */

  SL.gzip = async (bytes) => {
    if (typeof CompressionStream === 'undefined') return null;
    try {
      const cs = new CompressionStream('gzip');
      const stream = new Blob([bytes]).stream().pipeThrough(cs);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
      return null;
    }
  };

  SL.gunzip = async (bytes) => {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };

  SL.b64encode = (bytes) => {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  };

  SL.b64decode = (text) => {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  };

  SL.packMessage = async (obj) => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    const packed = await SL.gzip(bytes);
    const useGzip = packed && packed.length < bytes.length - 32;
    return (useGzip ? 'z' : 'r') + SL.b64encode(useGzip ? packed : bytes);
  };

  SL.unpackMessage = async (text) => {
    const flag = text[0];
    let bytes = SL.b64decode(text.slice(1));
    if (flag === 'z') bytes = await SL.gunzip(bytes);
    return JSON.parse(new TextDecoder().decode(bytes));
  };
})();
