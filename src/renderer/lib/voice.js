'use strict';
/*
 * Голосовой канал: mesh-аудио между всеми участниками комнаты.
 *
 * Каждая пара участников держит отдельное аудио-соединение (Opus, ~32 Кбит/с).
 * Инициатор оффера выбирается детерминированно (меньший selfId), чтобы не было glare.
 * Микрофон можно включать/выключать в любой момент — пересогласование не нужно:
 * дорожка заранее объявлена как sendrecv-трансивер, дальше только replaceTrack.
 */
(function () {
  const SL = window.SL;

  let selfId = null;
  let send = null;
  let onPeersChanged = () => {};
  let onLevels = () => {};

  let micStream = null;
  let micTrack = null;
  let micDeviceId = null;
  let muted = false;
  let masterMuted = false;
  let sinkIds = [];
  let localLevel = 0;
  let localCtx = null;
  let localTimer = null;

  const peers = new Map(); // vid -> { vid, pc, audioEl, volume, level, analyser, ctx, timer }

  function makeRemoteEntry(vid, initiate) {
    const pc = new RTCPeerConnection(SL.pcConfig());
    const entry = {
      vid,
      pc,
      audioEl: null,
      volume: 0.7,
      level: 0,
      ctx: null,
      analyser: null,
      timer: null,
      connected: false,
    };

    // Трансивер добавляет только инициатор; отвечающий получит его из оффера.
    if (initiate) {
      pc.addTransceiver('audio', { direction: 'sendrecv' });
      const sender = pc.getSenders()[0];
      if (sender && micTrack) sender.replaceTrack(micTrack).catch(() => {});
    }

    pc.onconnectionstatechange = () => {
      entry.connected = pc.connectionState === 'connected';
      if (SL.log) SL.log('[voice] peer', vid, 'conn=' + pc.connectionState, 'ice=' + pc.iceConnectionState);
      if (pc.connectionState === 'connected' && SL.App && SL.App.hideTurnWarning) SL.App.hideTurnWarning();
      if (pc.connectionState === 'failed') {
        if (SL.log) SL.log('[voice] peer', vid, 'FAILED — нужен TURN');
        // Пробуем перезапустить ICE: иногда помогает при смене сети.
        entry.restarts = (entry.restarts || 0) + 1;
        if (entry.restarts <= 2 && String(selfId) < String(vid)) {
          setTimeout(() => {
            if (peers.get(vid) !== entry) return;
            entry.connected = false;
            callPeer(vid, true).catch(() => {});
          }, 1200);
        } else if (SL.App && SL.App.onVoiceFailed) SL.App.onVoiceFailed(vid);
      }
      notifyPeers();
    };

    pc.oniceconnectionstatechange = () => {
      if (SL.log) SL.log('[voice] peer', vid, 'ice=' + pc.iceConnectionState);
    };

    pc.onicecandidate = (e) => {
      const c = e.candidate;
      if (!c || !SL.log) return;
      const m = / typ (host|srflx|prflx|relay)/.exec(c.candidate || '');
      const addr = (c.candidate || '').split(' ')[4] || '';
      SL.log('[voice] peer', vid, 'cand', (m ? m[1] : '?') + ' ' + addr);
    };

    // Кандидаты отправляем сразу, не дожидаясь полного сбора.
    if (SL.trickle) {
      SL.trickle(pc, (payload) => send({ t: 'voice-ice', to: vid, ...payload }));
    }

    pc.ontrack = (event) => {
      const stream = event.streams && event.streams[0] ? event.streams[0] : new MediaStream([event.track]);
      attachAudio(entry, stream);
    };

    peers.set(vid, entry);
    return entry;
  }

  /** Один <audio> на каждое выбранное устройство вывода (или один по умолчанию). */
  function attachAudio(entry, stream) {
    const wanted = sinkIds.length ? sinkIds : [''];
    entry.audioEls = entry.audioEls || [];

    // лишние элементы убираем
    while (entry.audioEls.length > wanted.length) {
      const extra = entry.audioEls.pop();
      try {
        extra.srcObject = null;
        extra.remove();
      } catch {
        /* ignore */
      }
    }

    wanted.forEach((sinkId, i) => {
      let el = entry.audioEls[i];
      if (!el) {
        el = document.createElement('audio');
        el.autoplay = true;
        el.style.display = 'none';
        document.body.appendChild(el);
        entry.audioEls[i] = el;
      }
      el.srcObject = stream;
      el.volume = entry.volume;
      el.muted = masterMuted;
      if (el.setSinkId) el.setSinkId(sinkId || '').catch(() => {});
      el.play().catch(() => {});
    });

    const el = entry.audioEls[0];
    entry.audioEl = el;
    if (!el) return;

    // Индикатор «говорит» по уровню входящего сигнала.
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.75;
      src.connect(analyser);
      entry.ctx = ctx;
      entry.analyser = analyser;
      const buf = new Float32Array(analyser.fftSize);
      entry.timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        entry.level = Math.min(1, Math.sqrt(sum / buf.length) * 5);
        onLevels(levels());
      }, 120);
    } catch {
      /* без индикатора уровня голос всё равно работает */
    }
  }

  function closePeer(vid) {
    const entry = peers.get(vid);
    if (!entry) return;
    peers.delete(vid);
    if (entry.timer) clearInterval(entry.timer);
    if (entry.ctx) entry.ctx.close().catch(() => {});
    for (const el of entry.audioEls || []) {
      try {
        el.srcObject = null;
        el.remove();
      } catch {
        /* ignore */
      }
    }
    try {
      entry.pc.close();
    } catch {
      /* ignore */
    }
    notifyPeers();
  }

  function notifyPeers() {
    try {
      onPeersChanged(peerList());
    } catch (err) {
      console.warn('[voice] onPeersChanged failed', err);
    }
  }

  function peerList() {
    return Array.from(peers.values()).map((p) => ({
      vid: p.vid,
      connected: p.connected,
      volume: p.volume,
      level: p.level,
    }));
  }

  function levels() {
    const map = { self: localLevel };
    for (const p of peers.values()) map[p.vid] = p.level;
    return map;
  }

  async function callPeer(vid, iceRestart) {
    const entry = peers.get(vid) || makeRemoteEntry(vid, true);
    if (entry.pc.signalingState !== 'stable') return;
    entry.lastCall = Date.now();
    try {
      const offer = await entry.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      await entry.pc.setLocalDescription(offer);
      await SL.waitIce(entry.pc, 1200);
      await send({ t: 'voice-offer', to: vid, from: selfId, sdp: entry.pc.localDescription.sdp });
    } catch (err) {
      console.warn('[voice] call failed', vid, err && err.message);
    }
  }

  async function onSignal(msg) {
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'voice-ice') {
      const entry = peers.get(msg.from);
      if (entry) SL.applyIce(entry.pc, msg.cands);
      return;
    }
    if (msg.t === 'voice-offer') {
      const entry = peers.get(msg.from) || makeRemoteEntry(msg.from, false);
      try {
        await entry.pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        if (SL.flushIce) SL.flushIce(entry.pc);
        // По умолчанию Chromium создаёт для входящего оффера recvonly-трансивер:
        // без этого ответ не содержит нашего микрофона и собеседник нас не слышит.
        for (const tx of entry.pc.getTransceivers()) {
          if (tx.receiver && tx.receiver.track && tx.receiver.track.kind === 'audio') {
            tx.direction = 'sendrecv';
          }
        }
        if (micTrack) {
          for (const s of entry.pc.getSenders()) {
            if (!s.track) await s.replaceTrack(micTrack).catch(() => {});
          }
        }
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        await SL.waitIce(entry.pc, 1200);
        await send({ t: 'voice-answer', to: msg.from, from: selfId, sdp: entry.pc.localDescription.sdp });
      } catch (err) {
        console.warn('[voice] answer failed', err && err.message);
      }
      return;
    }
    if (msg.t === 'voice-answer') {
      const entry = peers.get(msg.from);
      if (!entry || entry.pc.signalingState !== 'have-local-offer') return;
      try {
        await entry.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        if (SL.flushIce) SL.flushIce(entry.pc);
      } catch (err) {
        console.warn('[voice] remote answer failed', err && err.message);
      }
    }
  }

  function startLocalLevel() {
    if (localTimer) clearInterval(localTimer);
    if (!micTrack) return;
    try {
      localCtx = localCtx || new (window.AudioContext || window.webkitAudioContext)();
      const src = localCtx.createMediaStreamSource(new MediaStream([micTrack]));
      const analyser = localCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.75;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      localTimer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        localLevel = muted ? 0 : Math.min(1, Math.sqrt(sum / buf.length) * 5);
        onLevels(levels());
      }, 120);
    } catch {
      /* ignore */
    }
  }

  function stopLocalLevel() {
    if (localTimer) clearInterval(localTimer);
    localTimer = null;
    localLevel = 0;
  }

  SL.Voice = {
    init(opts = {}) {
      selfId = opts.selfId || null;
      send = typeof opts.send === 'function' ? opts.send : async () => {};
      onPeersChanged = typeof opts.onPeersChanged === 'function' ? opts.onPeersChanged : () => {};
      onLevels = typeof opts.onLevels === 'function' ? opts.onLevels : () => {};
    },

    /** Состав комнаты: инициируем соединения с теми, кто «младше» нас по id. */
    setRoster(roster) {
      const list = Array.isArray(roster) ? roster.filter((p) => p && p.vid && p.vid !== selfId) : [];
      for (const vid of Array.from(peers.keys())) {
        if (!list.some((p) => p.vid === vid)) closePeer(vid);
      }
      for (const peer of list) {
        const entry = peers.get(peer.vid);
        // Уже договариваемся или соединение живое — новый оффер только всё сломает.
        if (entry) {
          // Уже соединены или идёт согласование — не мешаем.
          if (entry.pc.connectionState === 'connected') continue;
          if (entry.pc.signalingState !== 'stable') continue;
          // Не чаще раза в 3 секунды: если оффер потерялся, повторим.
          if (Date.now() - (entry.lastCall || 0) < 3000) continue;
        }
        if (String(selfId) < String(peer.vid)) {
          callPeer(peer.vid).catch(() => {});
        }
      }
      notifyPeers();
    },

    handleSignal(msg) {
      return onSignal(msg);
    },

    async enableMic(deviceId) {
      if (micStream) this.disableMic();
      micDeviceId = deviceId || null;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      micStream = stream;
      const rawTrack = stream.getAudioTracks()[0];
      if (rawTrack) rawTrack.contentHint = 'speech';

      // Шумоизоляция: обработанная дорожка подменяет микрофон в соединениях.
      const wanted = (SL.settings && SL.settings.noiseLevel) || 'medium';
      const gain = Number(SL.settings && SL.settings.micGain);
      let processed = null;
      try {
        // Цепочка нужна всегда: в ней же живёт регулятор громкости микрофона.
        processed = SL.Noise ? SL.Noise.process(stream, wanted, Number.isFinite(gain) ? gain : 1) : null;
      } catch (err) {
        console.warn('[voice] mic chain failed', err && err.message);
      }
      micTrack = processed || rawTrack;
      if (micTrack) {
        micTrack.contentHint = 'speech';
        micTrack.enabled = !muted;
      }
      for (const p of peers.values()) {
        for (const sender of p.pc.getSenders()) {
          try {
            await sender.replaceTrack(micTrack);
          } catch {
            /* ignore */
          }
        }
      }
      startLocalLevel();
      notifyPeers();
      return true;
    },

    disableMic() {
      if (SL.Noise) SL.Noise.dispose();
      if (micTrack) {
        for (const p of peers.values()) {
          for (const sender of p.pc.getSenders()) sender.replaceTrack(null).catch(() => {});
        }
        try {
          micTrack.stop();
        } catch {
          /* ignore */
        }
      }
      micTrack = null;
      if (micStream) {
        for (const t of micStream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        micStream = null;
      }
      stopLocalLevel();
      muted = false;
      notifyPeers();
    },

    get micOn() {
      return !!micTrack;
    },
    get muted() {
      return muted;
    },
    get deviceId() {
      return micDeviceId;
    },

    setMuted(value) {
      muted = !!value;
      if (micTrack) micTrack.enabled = !muted;
      if (muted) {
        localLevel = 0;
        onLevels(levels());
      }
      notifyPeers();
    },

    toggleMuted() {
      this.setMuted(!muted);
      return muted;
    },

    /** Полный «mute»: не слышим никого (микрофон глушится отдельно). */
    setMasterMute(on) {
      masterMuted = !!on;
      for (const p of peers.values()) {
        for (const el of p.audioEls || []) el.muted = masterMuted;
      }
      notifyPeers();
      return masterMuted;
    },

    get masterMuted() {
      return masterMuted;
    },

    setPeerVolume(vid, volume) {
      const entry = peers.get(vid);
      if (!entry) return;
      entry.volume = Math.max(0, Math.min(1, Number(volume)));
      for (const el of entry.audioEls || []) el.volume = entry.volume;
      notifyPeers();
    },

    mutePeer(vid, mute) {
      this.setPeerVolume(vid, mute ? 0 : 1);
    },

    /** Устройства вывода: можно указать несколько — звук пойдёт на каждое. */
    setSinks(ids) {
      sinkIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
      for (const p of peers.values()) {
        const stream = p.audioEl && p.audioEl.srcObject;
        if (stream) attachAudio(p, stream);
      }
      notifyPeers();
    },

    get sinks() {
      return sinkIds.slice();
    },

    get levels() {
      return levels();
    },
    get peers() {
      return peerList();
    },

    /** Потоки собеседников (для микширования в запись). */
    remoteStreams() {
      return Array.from(peers.values())
        .map((p) => p.audioEl && p.audioEl.srcObject)
        .filter(Boolean);
    },

    /** Локальный микрофон как поток. */
    localStream() {
      return micTrack ? new MediaStream([micTrack]) : null;
    },

    /** Подробная диагностика голоса: ICE, байты, устройства. */
    async diag() {
      const out = [];
      for (const p of peers.values()) {
        const info = {
          vid: p.vid,
          conn: p.pc.connectionState,
          ice: p.pc.iceConnectionState,
          gather: p.pc.iceGatheringState,
          audioEl: !!(p.audioEl && p.audioEl.srcObject),
          volume: p.audioEl ? p.audioEl.volume : null,
          muted: p.audioEl ? p.audioEl.muted : null,
          sink: (p.audioEl && p.audioEl.sinkId) || '',
          bytesIn: 0,
          bytesOut: 0,
          pair: '',
          relay: false,
        };
        try {
          const report = await p.pc.getStats();
          const pairs = [];
          report.forEach((r) => {
            if (r.type === 'inbound-rtp' && r.kind === 'audio') info.bytesIn += r.bytesReceived || 0;
            if (r.type === 'outbound-rtp' && r.kind === 'audio') info.bytesOut += r.bytesSent || 0;
            if (r.type === 'candidate-pair' && r.state === 'succeeded') pairs.push(r);
            if (r.type === 'local-candidate' && r.candidateType === 'relay') info.relay = true;
          });
          const pair = pairs[pairs.length - 1];
          if (pair) {
            const l = report.get(pair.localCandidateId);
            const r2 = report.get(pair.remoteCandidateId);
            info.pair = (l ? l.candidateType : '?') + '/' + (r2 ? r2.candidateType : '?');
          }
        } catch {
          /* ignore */
        }
        out.push(info);
      }
      return { peers: out, mic: !!micTrack, muted, masterMuted, sinks: sinkIds.slice() };
    },

    /** Байты входящего аудио по каждому пиру — для автотестов. */
    async traffic() {
      const out = {};
      for (const [vid, p] of peers) {
        try {
          const report = await p.pc.getStats();
          let bytes = 0;
          report.forEach((r) => {
            if (r.type === 'inbound-rtp' && r.kind === 'audio') bytes += r.bytesReceived || 0;
          });
          out[vid] = bytes;
        } catch {
          out[vid] = 0;
        }
      }
      return out;
    },

    /** Отдалённые дорожки получают все транзиверы: нужно для тестов. */
    stats() {
      return {
        selfId,
        mic: !!micTrack,
        noise: SL.Noise ? SL.Noise.stats() : null,
        muted,
        peers: Array.from(peers.values()).map((p) => ({
          vid: p.vid,
          state: p.pc.connectionState,
          audio: !!p.audioEl,
          volume: p.volume,
        })),
      };
    },

    stop() {
      for (const vid of Array.from(peers.keys())) closePeer(vid);
      this.disableMic();
      stopLocalLevel();
      if (localCtx) {
        localCtx.close().catch(() => {});
        localCtx = null;
      }
      selfId = null;
      send = null;
    },
  };
})();
