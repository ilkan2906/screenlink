'use strict';
/*
 * Зритель: комната через сигнализацию, приём набора дорожек (экраны + камера + звук),
 * пересогласование при смене источников, канал удалённого управления.
 */
(function () {
  const SL = window.SL;

  let signal = null;
  let pc = null;
  let code = null;
  let hostName = '';
  let hasAudio = false;
  let hasMic = false;
  let statsTimer = null;
  let helloTimer = null;
  let timeoutTimer = null;
  let selfId = null;
  let connectionState = 'idle';
  let descriptors = [];
  let tracks = [];
  let trampoline = null;
  let pktTimer = null;
  let inputQueue = [];
  let chan = null;
  let controlState = 'none'; // none | requested | allowed | denied
  let controlUiHooks = null;

  const stats = {
    state: 'idle',
    kbps: 0,
    fps: 0,
    width: null,
    height: null,
    rtt: null,
    lost: 0,
    jitter: null,
    bytes: 0,
    t: performance.now(),
    tracks: 0,
  };

  function resetStats() {
    stats.state = 'idle';
    stats.kbps = 0;
    stats.fps = 0;
    stats.width = null;
    stats.height = null;
    stats.rtt = null;
    stats.lost = 0;
    stats.jitter = null;
    stats.bytes = 0;
    stats.tracks = 0;
    stats.t = performance.now();
    connectionState = 'idle';
  }

  /* ── дорожки ── */

  function flushTracks() {
    if (!pc) return;
    const byMid = new Map();
    descriptors.forEach((d, i) => {
      if (d && d.mid != null) byMid.set(String(d.mid), d);
      else byMid.set('#' + i, d);
    });
    const receivers = pc.getReceivers().filter((r) => r.track && r.track.readyState === 'live');
    if (SL.debug) SL.log('[viewer] flush', 'receivers', receivers.length, 'desc', descriptors.length);
    const list = [];
    receivers.forEach((r, i) => {
      const mid = r.transceiver && r.transceiver.mid != null ? String(r.transceiver.mid) : '#' + i;
      // Состав дорожек фиксирован на одно соединение (смена состава = рестарт),
      // поэтому порядок приёма совпадает с порядком addTrack на хосте.
      const desc = descriptors[i] || {};
      const key = `${desc.role || (r.track.kind === 'audio' ? 'system' : 'video')}-${i}`;
      list.push({
        key,
        role: desc.role || (r.track.kind === 'audio' ? 'system' : 'screen'),
        label: desc.label || r.track.label || `Источник ${i + 1}`,
        kind: r.track.kind,
        track: r.track,
        mid,
      });
    });
    tracks = list;
    if (SL.debug) SL.log('[viewer] tracks', list.map((t) => t.key).join(','));
    stats.tracks = tracks.filter((t) => t.kind === 'video').length;
    if (SL.App && SL.App.onViewerTracks) {
      SL.App.onViewerTracks(tracks, { hostName, hasAudio, hasMic });
    }
  }

  function scheduleFlush() {
    clearTimeout(trampoline);
    trampoline = setTimeout(flushTracks, 200);
  }

  /* ── статистика ── */

  async function collect() {
    if (!pc) return;
    connectionState = pc.connectionState || connectionState;
    stats.state = connectionState;
    try {
      const report = await pc.getStats();
      let inbound = null;
      let pair = null;
      let bytes = 0;
      report.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') {
          bytes += r.bytesReceived || 0;
          if (!inbound || (r.frameWidth || 0) > (inbound.frameWidth || 0)) inbound = r;
        }
        if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded') pair = r;
      });
      const now = performance.now();
      const dt = (now - stats.t) / 1000;
      if (dt >= 0.2) {
        stats.kbps = Math.max(0, Math.round(((bytes - stats.bytes) * 8) / dt / 1000));
        stats.bytes = bytes;
        stats.t = now;
      }
      if (inbound) {
        if (inbound.framesPerSecond) stats.fps = Math.round(inbound.framesPerSecond);
        if (inbound.frameWidth) stats.width = inbound.frameWidth;
        if (inbound.frameHeight) stats.height = inbound.frameHeight;
        if (inbound.jitter != null) stats.jitter = Math.round(inbound.jitter * 1000);
        if (inbound.packetsLost != null) stats.lost = inbound.packetsLost;
      }
      if (pair && pair.currentRoundTripTime != null) stats.rtt = Math.round(pair.currentRoundTripTime * 1000);
    } catch {
      /* ignore */
    }
    if (SL.App && SL.App.renderViewerStats) SL.App.renderViewerStats();
  }

  function startStats() {
    stopStats();
    statsTimer = setInterval(collect, 1000);
    collect();
  }

  function stopStats() {
    if (statsTimer) clearInterval(statsTimer);
    statsTimer = null;
  }

  function stopHello() {
    if (helloTimer) clearInterval(helloTimer);
    helloTimer = null;
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = null;
  }

  /* ── удалённое управление ── */

  function setControlState(next) {
    controlState = next;
    if (controlUiHooks && controlUiHooks.onState) controlUiHooks.onState(next);
  }

  function sendInputEvents(events) {
    if (controlState !== 'allowed' || !chan || chan.readyState !== 'open') return;
    inputQueue.push(...events);
    if (pktTimer) return;
    pktTimer = setTimeout(() => {
      pktTimer = null;
      const batch = inputQueue.splice(0, 120);
      if (!batch.length) return;
      try {
        chan.send(JSON.stringify({ t: 'input', events: batch }));
      } catch {
        /* ignore */
      }
    }, 30);
  }

  function setupChannel(channel) {
    chan = channel;
    chan.onopen = () => {
      if (controlState === 'requested') {
        try {
          chan.send(JSON.stringify({ t: 'req' }));
        } catch {
          /* ignore */
        }
      }
    };
    chan.onmessage = (event) => {
      let msg = null;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || msg.t !== 'allow') return;
      setControlState(msg.ok ? 'allowed' : 'denied');
    };
    chan.onclose = () => setControlState('none');
  }

  /* ── сигнализация ── */

  async function handleOffer(msg) {
    descriptors = Array.isArray(msg.tracks) ? msg.tracks : [];
    hostName = msg.host || 'Хост';
    hasAudio = !!msg.system || !!msg.mic;
    hasMic = !!msg.mic;
    stopHello();
    connectionState = 'connecting';
    stats.state = 'connecting';

    if (!pc) {
      pc = new RTCPeerConnection(SL.pcConfig());
      pc.onconnectionstatechange = () => {
        connectionState = pc.connectionState;
        stats.state = connectionState;
        if (pc.connectionState === 'failed') {
          SL.App.onViewerStatus('Не удалось установить прямое соединение (NAT/фаервол)');
        }
      };
      pc.ontrack = () => scheduleFlush();
      pc.ondatachannel = (event) => {
        if (event.channel && event.channel.label === 'screenlink-input') setupChannel(event.channel);
      };
      if (controlUiHooks && controlUiHooks.attach) controlUiHooks.attach(pc);
      startStats();
    }

    if (SL.App && SL.App.onViewerWelcome) SL.App.onViewerWelcome({ host: hostName, audio: hasAudio, mic: hasMic });

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await SL.waitIce(pc, 2000);
      if (SL.debug) SL.log('[viewer] answer ice', pc.iceGatheringState, 'tracks', descriptors.length);
      await signal.send({ t: 'answer', to: msg.from, vid: selfId, sdp: pc.localDescription.sdp });
      scheduleFlush();
    } catch (err) {
      console.warn('[viewer] setup failed', err);
      SL.App.onViewerClosed('Не удалось подключиться: ' + ((err && err.message) || err));
    }
  }

  let helloNick = '';

  function startHello(nick) {
    if (typeof nick === 'string' && nick) helloNick = nick;
    stopHello();
    const hello = () => {
      if (!signal) return;
      signal
        .send({
          t: 'hello',
          vid: selfId,
          nick: String(helloNick || SL.settings.nickname || 'Гость').slice(0, 24),
        })
        .catch((err) => console.warn('[viewer] hello failed', err && err.message));
    };
    hello();
    helloTimer = setInterval(hello, 2500);
    timeoutTimer = setTimeout(() => {
      if (pc) return;
      SL.App.onViewerClosed('Хост не отвечает: проверь код или попроси друга начать демонстрацию');
    }, 16000);
  }

  async function onSignal(msg) {
    if (!msg || !msg.t) return;
    if (msg.t === 'offer') {
      await handleOffer(msg);
      return;
    }
    if (msg.t === 'restart') {
      // Хост меняет набор источников — соединение пересоздаётся.
      if (pc) {
        try {
          pc.close();
        } catch {
          /* ignore */
        }
        pc = null;
      }
      tracks = [];
      descriptors = [];
      if (SL.App && SL.App.onViewerTracks) SL.App.onViewerTracks([], { hostName, hasAudio: false, hasMic: false });
      startHello();
      SL.App.onViewerStatus('Хост меняет источники, переподключаемся…');
      return;
    }
    if (msg.t === 'bye') SL.App.onViewerClosed('Хост остановил демонстрацию');
  }

  SL.Viewer = {
    get stats() {
      return { ...stats, connectionState, control: controlState };
    },
    get tracks() {
      return tracks;
    },
    get hostName() {
      return hostName;
    },
    get hasAudio() {
      return hasAudio;
    },
    get hasMic() {
      return hasMic;
    },
    get active() {
      return !!signal;
    },
    get codeText() {
      return code ? SL.formatCode(code) : '';
    },
    get connectionState() {
      return connectionState;
    },
    get control() {
      return controlState;
    },

    /** Хуки UI для управления (кнопка «Запросить управление»). */
    setControlHooks(hooks) {
      controlUiHooks = hooks || null;
    },

    requestControl() {
      if (!chan || chan.readyState !== 'open') {
        SL.toast('Канал управления ещё не готов', 'warn');
        return false;
      }
      setControlState('requested');
      try {
        chan.send(JSON.stringify({ t: 'req' }));
      } catch {
        /* ignore */
      }
      return true;
    },

    releaseControl() {
      if (chan && chan.readyState === 'open') {
        try {
          chan.send(JSON.stringify({ t: 'stop' }));
        } catch {
          /* ignore */
        }
      }
      setControlState('none');
    },

    sendInput(events) {
      sendInputEvents(events);
    },

    async join(rawCode, nick) {
      this.leave();
      const normalized = SL.normalizeCode(rawCode);
      if (normalized.length !== 8) throw new Error('Код должен состоять из 8 символов');

      code = normalized;
      resetStats();
      stats.state = 'connecting';

      try {
        signal = await SL.Signal.open({ code, role: 'viewer', onMessage: onSignal, onStatus: () => {} });
        selfId = signal.selfId;
      } catch (err) {
        this.leave();
        throw new Error('нет связи с сервером сигнализации: ' + ((err && err.message) || err));
      }

      startHello(nick);

      return { code, selfId };
    },

    leave() {
      stopStats();
      stopHello();
      if (pktTimer) clearTimeout(pktTimer);
      pktTimer = null;
      inputQueue = [];
      controlState = 'none';
      chan = null;
      if (pc) {
        try {
          pc.close();
        } catch {
          /* ignore */
        }
        pc = null;
      }
      if (signal) {
        try {
          signal.send({ t: 'bye', vid: selfId });
        } catch {
          /* ignore */
        }
        try {
          signal.close();
        } catch {
          /* ignore */
        }
        signal = null;
      }
      tracks = [];
      descriptors = [];
      code = null;
      hostName = '';
      hasAudio = false;
      hasMic = false;
      selfId = null;
      resetStats();
    },
  };
})();
