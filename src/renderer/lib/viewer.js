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
  let roster = [];
  let hostId = null;
  let shareEpoch = -1;
  let channels = [{ id: 'general', name: 'чат' }];
  let roomName = '';
  let roomPassword = '';
  let lastSentState = '';
  let lastChallenge = null;
  let shareActive = false;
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
        if (inbound.framesPerSecond) {
          stats.fps = Math.round(inbound.framesPerSecond);
          updateFpsChip(stats.fps);
        }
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

  function updateFpsChip(fps) {
    const chip = document.getElementById('fps-chip');
    if (!chip) return;
    const n = Math.round(Number(fps) || 0);
    chip.textContent = n > 0 ? n + ' fps' : '— fps';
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
    if (helloTimer) {
      clearInterval(helloTimer);
      clearTimeout(helloTimer);
    }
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
      if (!msg) return;
      if (msg.t === 'ann') {
        if (SL.Ann) SL.Ann.receive(msg);
        return;
      }
      if (msg.t === 'shot') {
        if (SL.App && SL.App.onShot) SL.App.onShot({ ...msg, nick: msg.nick || 'Хост' });
        return;
      }
      if (msg.t !== 'allow') return;
      setControlState(msg.ok ? 'allowed' : 'denied');
    };
    chan.onclose = () => setControlState('none');
  }

  /* ── сигнализация ── */

  async function handleOffer(msg) {
    // Новое поколение демонстрации: старые соединения закрываем сразу.
    if (typeof msg.epoch === 'number' && msg.epoch !== shareEpoch) {
      shareEpoch = msg.epoch;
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
      if (SL.log) SL.log('[viewer] new share epoch', shareEpoch);
    }
    hostId = msg.from || hostId;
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
          if (SL.App && SL.App.onViewerLost) SL.App.onViewerLost();
        }
      if (pc.connectionState === 'connected') {
          SL.App.hideTurnWarning && SL.App.hideTurnWarning();
        }
      };
      pc.ontrack = () => scheduleFlush();
      pc.ondatachannel = (event) => {
        if (event.channel && event.channel.label === 'screenlink-input') setupChannel(event.channel);
      };
      if (controlUiHooks && controlUiHooks.attach) controlUiHooks.attach(pc);
      // Trickle ICE в сторону хоста.
      if (SL.trickle) {
        SL.trickle(pc, (payload) => signal.send({ t: 'ice', to: hostId || '', ...payload }).catch(() => {}));
      }
      startStats();
      // Если за 12 с соединение не встало — это NAT, а не «медленно грузится».
      setTimeout(() => {
        if (pc && pc.connectionState !== 'connected') {
          SL.App.onViewerStatus(
            'Соединение не устанавливается (NAT). Нужен TURN-сервер или общая сеть (например, Tailscale).',
          );
          SL.App.showTurnWarning && SL.App.showTurnWarning();
        }
      }, 12000);
    }

    if (SL.App && SL.App.onViewerWelcome) SL.App.onViewerWelcome({ host: hostName, audio: hasAudio, mic: hasMic });

    const conn = pc;
    try {
      await conn.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      if (SL.flushIce) SL.flushIce(conn);
      if (pc !== conn) return;
      const answer = await conn.createAnswer();
      if (pc !== conn) return;
      await conn.setLocalDescription(answer);
      if (pc !== conn) return;
      await SL.waitIce(conn, 1200);
      if (pc !== conn || !conn.localDescription) return;
      if (SL.debug) SL.log('[viewer] answer ice', conn.iceGatheringState, 'tracks', descriptors.length);
      await signal.send({ t: 'answer', to: msg.from, vid: selfId, sdp: conn.localDescription.sdp });
      scheduleFlush();
    } catch (err) {
      // Соединение могло быть заменено или закрыто во время пересогласования.
      if (pc !== conn) return;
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
          ver: SL.info ? SL.info.version : '',
          nick: String(helloNick || (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Гость').slice(0, 24),
        })
        .catch((err) => console.warn('[viewer] hello failed', err && err.message));
    };
    hello();
    // Повторяем всё реже: 1.5 с → 3 с → 6 с → 12 с → 20 с, максимум 6 раз.
    // Как только пришёл roster, повторы прекращаются (это делает обработчик roster).
    let attempt = 0;
    const schedule = (ms) => {
      helloTimer = setTimeout(() => {
        if (!signal) return;
        attempt += 1;
        hello();
        if (attempt < 5) schedule(Math.min(20000, 3000 * Math.pow(2, attempt - 1)));
      }, ms);
    };
    schedule(1500);
    timeoutTimer = setTimeout(() => {
      if (pc || roster.length) return;
      SL.App.onViewerClosed('Хост не отвечает: проверь код или попроси друга начать демонстрацию');
    }, 16000);
  }

  async function sha256hex(text) {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function answerChallenge() {
    if (!lastChallenge || !signal) return;
    const { nonce, from } = lastChallenge;
    const proof = await sha256hex(nonce + ':' + (roomPassword || ''));
    await signal.send({ t: 'auth-reply', to: from, vid: selfId, proof });
  }

  async function onSignal(msg) {
    if (!msg || !msg.t) return;

    if (msg.t === 'state') {
      if (msg.from === selfId) return;
      const person = roster.find((p) => p.vid === msg.from);
      if (person) {
        person.mic = msg.mic || 'off';
        person.deaf = !!msg.deaf;
      }
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: shareActive });
      return;
    }

    if (msg.t === 'auth') {
      hostId = msg.from || hostId;
      lastChallenge = { nonce: msg.nonce, from: msg.from };
      if (!roomPassword) {
        if (SL.App && SL.App.onNeedPassword) SL.App.onNeedPassword();
        return;
      }
      await answerChallenge();
      return;
    }

    if (msg.t === 'waiting') {
      if (SL.App && SL.App.onViewerWaiting) SL.App.onViewerWaiting();
      return;
    }

    if (msg.t === 'denied') {
      SL.App.onViewerClosed(msg.reason === 'approval' ? 'Хост отклонил вход в комнату' : 'Неверный пароль комнаты');
      return;
    }

    if (msg.t === 'voice-offer' || msg.t === 'voice-answer') {
      await SL.Voice.handleSignal(msg);
      return;
    }

    if (msg.t === 'avatars') {
      if (Array.isArray(msg.list)) {
        for (const it of msg.list) if (it && it.vid && it.a) SL.avatars[it.vid] = it.a;
      }
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: shareActive });
      return;
    }

    if (msg.t === 'rec') {
      if (SL.App && SL.App.onRecordNotice) SL.App.onRecordNotice(!!msg.on, msg.by || '');
      return;
    }

    if (msg.t === 'chat') {
      if (SL.App && SL.App.onChat) SL.App.onChat(msg);
      return;
    }

    if (msg.t === 'reaction') {
      if (SL.App && SL.App.onReaction) SL.App.onReaction(msg);
      return;
    }

    if (msg.t === 'kick') {
      SL.App.onViewerClosed('Хост исключил тебя из комнаты');
      return;
    }

    if (msg.t === 'pong') {
      if (SL.App && SL.App.onPong) SL.App.onPong(msg);
      return;
    }

    if (msg.t === 'roster') {
      hostId = msg.from || hostId;
      if (msg.room && msg.room.name) roomName = String(msg.room.name).slice(0, 40);
      roster = Array.isArray(msg.peers) ? msg.peers : [];
      if (Array.isArray(msg.channels) && msg.channels.length) channels = msg.channels;
      if (SL.log) SL.log('[viewer] roster', roster.length, 'sharing', !!msg.sharing, 'hostId', hostId);
      // Связь есть — бесконечные hello больше не нужны.
      stopHello();
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      shareActive = !!msg.sharing;
      try {
        SL.Voice.setRoster(roster);
      } catch (err) {
        console.warn('[viewer] voice roster failed', err && err.message);
      }
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: shareActive });
      // Разбор видеосессии — только по явному share-stop, иначе запоздавший
      // roster может снести только что поднятую демонстрацию.
      return;
    }

    if (msg.t === 'share-start') {
      shareActive = true;
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: true });
      SL.App.onViewerStatus('Хост начал демонстрацию…');
      return;
    }

    if (msg.t === 'share-stop') {
      shareActive = false;
      if (SL.debug) SL.log('[viewer] share-stop -> clear', tracks.length);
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
      stopStats();
      if (SL.App && SL.App.onViewerTracks) SL.App.onViewerTracks([], { hostName, hasAudio: false });
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: false });
      if (SL.debug) SL.log('[viewer] after clear videos', tracks.length);
      SL.App.onViewerStatus('Демонстрация остановлена, голос остался включён');
      return;
    }

    if (msg.t === 'ice') {
      if (pc) SL.applyIce(pc, msg.cands);
      return;
    }

    if (msg.t === 'offer') {
      await handleOffer(msg);
      return;
    }
    if (msg.t === 'restart') {
      if (SL.log) SL.log('[viewer] restart from host');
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
      // hello здесь НЕ отправляем: повторный hello заставляет хоста пересоздать
      // соединение, из-за чего зритель «выпадал» из комнаты при смене источников.
      SL.App.onViewerStatus('Хост меняет источники, переподключаемся…');
      return;
    }
    if (msg.t === 'bye') {
      if (SL.log) SL.log('[viewer] bye from', msg.from, 'hostId', hostId);
      // Если id хоста ещё неизвестен — не верим случайному bye (иначе выкидывает
      // из-за выхода другого участника или старого сообщения).
      if (!hostId) return;
      if (msg.from !== hostId) return;
      SL.App.onViewerClosed('Хост закрыл комнату');
    }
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
      return !!(SL.Voice && SL.Voice.micOn);
    },
    /** Попросить хоста исключить участника (для модераторов). */
    async requestKick(vid) {
      if (!signal || !vid) return false;
      await signal.send({ t: 'kick-req', vid }).catch(() => {});
      return true;
    },

    /** Отправить произвольное сообщение сигнализации (для гостевой демонстрации). */
    async sendRaw(obj) {
      if (!signal) throw new Error('нет соединения с комнатой');
      return signal.send(obj);
    },

    get myId() {
      return selfId;
    },

    get hostId() {
      return hostId;
    },

    /** Своя роль в комнате (для прав в интерфейсе). */
    get myRole() {
      const me = (roster || []).find((p) => p && p.vid === selfId);
      return (me && me.role) || 'viewer';
    },

    get channels() {
      return channels.slice();
    },

    async addChannel(id, name) {
      if (!signal || !id || !name) return channels;
      await signal.send({ t: 'chan-add', id, name }).catch(() => {});
      return channels;
    },

    get signalState() {
      if (!signal) return { online: 0, total: 0, servers: [] };
      const servers = signal.serverStates ? signal.serverStates() : [];
      return { online: signal.onlineCount || 0, total: servers.length, servers };
    },

    get hostVersion() {
      const me = (roster || []).find((p) => p.host);
      return me && me.ver ? me.ver : '';
    },

    get signalMode() {
      return signal ? signal.mode : 'off';
    },
    get selfId() {
      return selfId;
    },
    get hostId() {
      return hostId;
    },
    get roomName() {
      return roomName;
    },
    get participants() {
      return roster;
    },
    get sharing() {
      return shareActive;
    },
    get active() {
      return !!signal;
    },
    get code() {
      return code;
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

    async sendChat(text, channel) {
      if (!signal) return false;
      const clean = String(text || '').slice(0, 400).trim();
      if (!clean) return false;
      await signal.send({
        t: 'chat',
        ch: channel || 'general',
        text: clean,
        at: Date.now(),
        nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Гость',
      });
      return true;
    },

    async enableMic(deviceId) {
      await SL.Voice.enableMic(deviceId);
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: shareActive });
      return true;
    },

    toggleMic() {
      if (!SL.Voice.micOn) return this.enableMic();
      SL.Voice.setMuted(!SL.Voice.muted);
      if (SL.App && SL.App.onParticipants) SL.App.onParticipants(roster, { sharing: shareActive });
      return SL.Voice.muted;
    },

    /** Скриншот хосту (и он перешлёт остальным). */
    sendShot(dataUrl) {
      if (!chan || chan.readyState !== 'open') return false;
      try {
        chan.send(JSON.stringify({ t: 'shot', data: dataUrl, nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Гость', at: Date.now() }));
        return true;
      } catch {
        return false;
      }
    },

    /** Своё состояние: микрофон и «не слышу других» (только при изменении). */
    broadcastState() {
      if (!signal) return;
      const micOn = !!(SL.Voice && SL.Voice.micOn);
      const muted = !!(SL.Voice && SL.Voice.muted);
      const deaf = !!(SL.Voice && SL.Voice.masterMuted);
      const key = (micOn ? (muted ? 'muted' : 'on') : 'off') + '|' + deaf;
      if (key === lastSentState) return;
      lastSentState = key;
      signal
        .send({
          t: 'state',
          mic: micOn ? (muted ? 'muted' : 'on') : 'off',
          deaf,
          nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Гость',
        })
        .catch(() => {});
    },

    async sendReaction(emoji) {
      if (!signal) return false;
      await signal.send({ t: 'reaction', emoji: String(emoji || '').slice(0, 4), nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Гость' });
      return true;
    },

    /** Проверка комнаты без входа: отправляем ping и ждём pong от хоста. */
    async probe(rawCode, timeoutMs = 7000) {
      const normalized = SL.normalizeCode(rawCode);
      if (normalized.length !== 8) throw new Error('код должен состоять из 8 символов');
      let got = null;
      const sig = await SL.Signal.open({ code: normalized, role: 'viewer', onMessage: (m) => { if (m.t === 'pong') got = m; } });
      try {
        await sig.send({ t: 'ping', vid: sig.selfId });
        const started = Date.now();
        while (Date.now() - started < timeoutMs) {
          if (got) {
            return {
              ok: true,
              host: !!got.host,
              room: got.room && got.room.name ? got.room.name : '',
              server: sig.server,
              online: sig.onlineCount,
              total: (sig.serverStates ? sig.serverStates().length : 1),
            };
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        return {
          ok: false,
          reason: 'никто не ответил',
          server: sig.server,
          online: sig.onlineCount,
          total: (sig.serverStates ? sig.serverStates().length : 1),
        };
      } finally {
        try { sig.close(); } catch { /* ignore */ }
      }
    },

    /** Проверка связи: есть ли кто-то в комнате (пинг-понг через сигнализацию). */
    async ping(timeoutMs = 5000) {
      if (!signal) return { ok: false, reason: 'нет соединения с сервером сигнализации' };
      return new Promise((resolve) => {
        let done = false;
        const finish = (res) => {
          if (done) return;
          done = true;
          resolve(res);
        };
        if (SL.App && SL.App.onPongHook) SL.App.onPongHook((msg) => finish({ ok: true, host: !!msg.host }));
        setTimeout(() => finish({ ok: false, reason: 'никто не ответил' }), timeoutMs);
        signal.send({ t: 'ping', vid: selfId }).catch((err) => finish({ ok: false, reason: String((err && err.message) || err) }));
      });
    },

    get serverUrl() {
      return signal ? signal.server : '';
    },

    /** Пароль комнаты (если хост его задал). */
    setPassword(pw) {
      roomPassword = String(pw || '');
    },

    async retryPassword() {
      await answerChallenge();
    },

    async join(rawCode, nick) {
      this.leave();
      const normalized = SL.normalizeCode(rawCode);
      if (normalized.length !== 8) throw new Error('Код должен состоять из 8 символов');

      code = normalized;
      resetStats();
      stats.state = 'connecting';

      try {
        signal = await SL.Signal.open({
          code,
          role: 'viewer',
          password: roomPassword || '',
          onMessage: onSignal,
          onStatus: (state) => {
            if (state === 'error' && SL.App && SL.App.onSignalError) SL.App.onSignalError();
            // Переподключились к серверу — заново представляемся, иначе хост про нас не узнает.
            if (state === 'reconnect' && code) startHello();
          },
        });
        selfId = signal.selfId;
      } catch (err) {
        this.leave();
        throw new Error('нет связи с сервером сигнализации: ' + ((err && err.message) || err));
      }

      if (SL.log) SL.log('[viewer] join', code, 'selfId', selfId);
      SL.Voice.init({
        selfId,
        send: (m) => signal.send(m),
        onPeersChanged: () => SL.App && SL.App.onParticipants && SL.App.onParticipants(roster, { sharing: shareActive }),
        onLevels: () => SL.App && SL.App.onParticipants && SL.App.onParticipants(roster, { sharing: shareActive }),
      });

      startHello(nick);
      // свой аватар — отдельным сообщением (шифруется)
      const myAvatar = (SL.settings.profile && SL.settings.profile.avatar) || '';
      if (myAvatar) signal.send({ t: 'avatar', a: myAvatar }).catch(() => {});

      return { code, selfId };
    },

    leave(reason) {
      if (SL.log) {
        const where = new Error().stack.split('\n')[2] || '';
        SL.log('[viewer] leave', reason || 'manual', where.trim().slice(0, 80));
      }
      lastChallenge = null;
      lastSentState = '';
      stopStats();
      stopHello();
      try {
        if (SL.Voice) SL.Voice.stop();
      } catch {
        /* ignore */
      }
      roster = [];
      roomName = '';
      shareActive = false;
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
