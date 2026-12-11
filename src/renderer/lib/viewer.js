'use strict';
/*
 * Зритель: находит комнату через сигнализацию, принимает поток хоста по WebRTC.
 */
(function () {
  const SL = window.SL;

  let signal = null;
  let pc = null;
  let stream = null;
  let code = null;
  let hostName = '';
  let hasAudio = false;
  let statsTimer = null;
  let helloTimer = null;
  let timeoutTimer = null;
  let selfId = null;
  let connectionState = 'idle';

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
    stats.t = performance.now();
    connectionState = 'idle';
  }

  async function collect() {
    if (!pc) return;
    connectionState = pc.connectionState || connectionState;
    stats.state = connectionState;
    try {
      const report = await pc.getStats();
      let inbound = null;
      let pair = null;
      report.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') inbound = r;
        if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded') pair = r;
      });
      const now = performance.now();
      const bytes = inbound && inbound.bytesReceived ? inbound.bytesReceived : 0;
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

  async function setupPeer(offerMsg) {
    pc = new RTCPeerConnection(SL.pcConfig());
    pc.onconnectionstatechange = () => {
      connectionState = pc.connectionState;
      stats.state = connectionState;
      if (pc.connectionState === 'failed') {
        SL.App.onViewerStatus('Не удалось установить прямое соединение (NAT/фаервол)');
      }
    };
    pc.ontrack = (event) => {
      const remote = event.streams && event.streams[0] ? event.streams[0] : new MediaStream([event.track]);
      stream = remote;
      startStats();
      if (SL.App && SL.App.onViewerStream) SL.App.onViewerStream(remote);
    };

    if (SL.debug) SL.log('[viewer] offer len', (offerMsg.sdp || '').length, 'cands', ((offerMsg.sdp || '').match(/a=candidate/g) || []).length);
    await pc.setRemoteDescription({ type: 'offer', sdp: offerMsg.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await SL.waitIce(pc, 2500);

    if (SL.debug) SL.log('[viewer] answer ice', pc.iceGatheringState, 'cands', (pc.localDescription.sdp.match(/a=candidate/g) || []).length);
    await signal.send({
      t: 'answer',
      to: offerMsg.from,
      vid: selfId,
      sdp: pc.localDescription.sdp,
    });
  }

  async function onSignal(msg) {
    if (!msg || !msg.t) return;
    if (msg.t === 'offer') {
      if (pc && pc.connectionState !== 'failed' && pc.connectionState !== 'closed') return;
      if (pc) {
        try {
          pc.close();
        } catch {
          /* ignore */
        }
        pc = null;
      }
      hostName = msg.host || 'Хост';
      hasAudio = !!msg.audio;
      stopHello();
      connectionState = 'connecting';
      stats.state = 'connecting';
      if (SL.App && SL.App.onViewerWelcome) SL.App.onViewerWelcome({ host: hostName, audio: hasAudio });
      try {
        await setupPeer(msg);
      } catch (err) {
        console.warn('[viewer] setup failed', err);
        SL.App.onViewerClosed('Не удалось подключиться: ' + ((err && err.message) || err));
      }
      return;
    }
    if (msg.t === 'bye') {
      SL.App.onViewerClosed('Хост остановил демонстрацию');
    }
  }

  SL.Viewer = {
    get stats() {
      return { ...stats, connectionState };
    },
    get stream() {
      return stream;
    },
    get hostName() {
      return hostName;
    },
    get hasAudio() {
      return hasAudio;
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
          onMessage: onSignal,
          onStatus: () => {},
        });
        selfId = signal.selfId;
      } catch (err) {
        this.leave();
        throw new Error('нет связи с сервером сигнализации: ' + ((err && err.message) || err));
      }

      const hello = () => {
        if (!signal) return;
        signal
          .send({ t: 'hello', vid: selfId, nick: String(nick || SL.settings.nickname || 'Гость').slice(0, 24) })
          .catch((err) => console.warn('[viewer] hello failed', err && err.message));
      };

      hello();
      helloTimer = setInterval(hello, 2500);
      timeoutTimer = setTimeout(() => {
        if (pc) return;
        SL.App.onViewerClosed('Хост не отвечает: проверь код или попроси друга начать демонстрацию');
      }, 16000);

      return { code, selfId };
    },

    leave() {
      stopStats();
      stopHello();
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
      if (stream) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        stream = null;
      }
      code = null;
      hostName = '';
      hasAudio = false;
      selfId = null;
      resetStats();
    },
  };
})();
