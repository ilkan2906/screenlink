'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const DEFAULTS = {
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
  signaling: {
    server: 'https://ntfy.sh',
    mirrors: ['https://ntfy.envs.net', 'https://ntfy.adminforge.de', 'https://ntfy.hostux.net'],
  },
  closeToTray: true,
  autostart: false,
  forceRelay: false,
  stunUrl: '',
  viewerMuted: false,
  turn: {
    provider: 'none',
    keyId: '',
    apiToken: '',
    url: '',
    username: '',
    credential: '',
  },
};

function file() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function read() {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return {
      ...DEFAULTS,
      ...raw,
      signaling: { ...DEFAULTS.signaling, ...(raw.signaling || {}) },
      turn: { ...DEFAULTS.turn, ...(raw.turn || {}) },
    };
  } catch {
    return {
      ...DEFAULTS,
      signaling: { ...DEFAULTS.signaling },
      turn: { ...DEFAULTS.turn },
    };
  }
}

function write(patch) {
  const prev = read();
  const next = {
    ...prev,
    ...patch,
    signaling: { ...prev.signaling, ...(patch && patch.signaling) },
    turn: { ...prev.turn, ...(patch && patch.turn) },
  };
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(next, null, 2), 'utf8');
  } catch (err) {
    console.error('[settings] write failed:', err);
  }
  return next;
}

module.exports = { DEFAULTS, read, write, file };
