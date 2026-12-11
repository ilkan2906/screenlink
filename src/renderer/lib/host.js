'use strict';
/*
 * Хост: захват экрана/окна, комната на ntfy-сигнализации, раздача потока зрителям
 * напрямую по WebRTC (P2P, без медиасервера).
 */
(function () {
  const SL = window.SL;

  let signal = null;
  let stream = null;
  let code = null;
  let sourceName = '';
  let preset = '1080p60';
  let wantAudio = false;
  let sourceKind = 'screen';
  let viewers = new Map(); // vid -> { vid, nick, pc, stat, joined }
  let statsTimer = null;
  let meterTimer = null;
  let audioCtx = null;
  let onChange = () => {};
  let selfId = null;

  const notify = () => {
    try {
      onChange();
    } catch (err) {
      console.warn('[host] onChange failed', err);
    }
  };

  const freshStat = () => ({
    kbps: 0,
    fps: 0,
    rtt: null,
    lost: 0,
    limit: '',
    width: null,
    height: null,
    maxKbps: null,
    codec: null,
    bytes: 0,
    t: performance.now(),
    state: 'new',
  });

  const videoSender = (pc) => pc.getSenders().find((s) => s.track && s.track.kind === 'video') || null;

  /** Приоритет кодеков: H.264 (аппаратный, лёгкий) → VP9 → VP8. */
  function preferCodecs(pc) {
    try {
      const caps = RTCRtpSender.getCapabilities('video');
      if (!caps || !caps.codecs || !caps.codecs.length) return;
      const codecs = caps.codecs;
      const order = ['video/H264', 'video/VP9', 'video/AV1', 'video/VP8'];
      const rtxByApt = new Map();
      for (const c of codecs) {
        const m = /apt=(\d+)/.exec(c.sdpFmtpLine || '');
        if (m && /\/rtx$/i.test(c.mimeType)) rtxByApt.set(m[1], c);
      }
      const used = new Set();
      const out = [];
      for (const mime of order) {
        for (const c of codecs) {
          if (c.mimeType !== mime || used.has(c)) continue;
          out.push(c);
          used.add(c);
          const rtx = rtxByApt.get(String(c.payloadType));
          if (rtx && !used.has(rtx)) {
            out.push(rtx);
            used.add(rtx);
          }
        }
      }
      for (const c of codecs) if (!used.has(c)) out.push(c);
      for (const tx of pc.getTransceivers()) {
        if (tx.sender && tx.sender.track && tx.sender.track.kind === 'video') {
          tx.setCodecPreferences(out);
        }
      }
    } catch (err) {
      console.warn('[host] setCodecPreferences failed', err && err.message);
    }
  }

  async function tuneSender(pc) {
    const sender = videoSender(pc);
    if (!sender) return false;
    const P = SL.PRESETS[preset] || SL.PRESETS['1080p60'];
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = Math.round(SL.bitrateFor(preset) * 1e6);
    params.encodings[0].maxFramerate = P.fps;
    params.encodings[0].scaleResolutionDownBy = 1;
    // Скриншот/текст: важнее сохранить разрешение, чем плавность.
    // Камера: наоборот — держим плавность движения.
    params.degradationPreference = sourceKind === 'camera' ? 'maintain-framerate' : 'maintain-resolution';
    try {
      await sender.setParameters(params);
      return true;
    } catch {
      return false;
    }
  }

  async function tuneWithRetry(pc) {
    for (let i = 0; i < 20; i++) {
      if (await tuneSender(pc)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  function dropViewer(vid) {
    const v = viewers.get(vid);
    if (!v) return;
    viewers.delete(vid);
    try {
      v.pc.close();
    } catch {
      /* ignore */
    }
    notify();
  }

  async function addViewer(vid, nick) {
    if (!stream || viewers.has(vid)) return;
    const pc = new RTCPeerConnection(SL.pcConfig());
    const viewer = { vid, nick: String(nick || '').slice(0, 24) || 'Гость', pc, joined: Date.now(), stat: freshStat(), offerSdp: null };
    viewers.set(vid, viewer);

    pc.onconnectionstatechange = () => {
      viewer.stat.state = pc.connectionState;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') dropViewer(vid);
      notify();
    };

    for (const track of stream.getTracks()) pc.addTrack(track, stream);
    preferCodecs(pc);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await SL.waitIce(pc, 2500);
      if (SL.debug) SL.log('[host] offer ->', vid, 'ice', pc.iceGatheringState, 'cands', (pc.localDescription.sdp.match(/a=candidate/g) || []).length);
      viewer.offerSdp = pc.localDescription.sdp;
      await signal.send({
        t: 'offer',
        to: vid,
        sdp: pc.localDescription.sdp,
        host: SL.settings.nickname || 'Хост',
        audio: hasAudio(),
        preset,
      });
      tuneWithRetry(pc);
    } catch (err) {
      console.warn('[host] offer failed', err);
      dropViewer(vid);
      return;
    }
    notify();
  }

  async function onSignal(msg) {
    if (!msg || !msg.t) return;
    if (msg.t === 'hello') {
      const existing = viewers.get(msg.vid);
      if (existing) {
        // Зритель переспрашивает (например, offer потерялся) — шлём тот же offer.
        const st = existing.pc.connectionState;
        if (st === 'failed' || st === 'closed') {
          dropViewer(msg.vid);
        } else {
          if (existing.offerSdp) {
            try {
              await signal.send({
                t: 'offer',
                to: msg.vid,
                sdp: existing.offerSdp,
                host: SL.settings.nickname || 'Хост',
                audio: hasAudio(),
                preset,
              });
            } catch {
              /* ignore */
            }
          }
          return;
        }
      }
      await addViewer(msg.vid, msg.nick);
      return;
    }
    if (msg.t === 'answer') {
      const viewer = viewers.get(msg.vid);
      if (!viewer) return;
      if (viewer.pc.signalingState !== 'have-local-offer') return;
      try {
        if (SL.debug) SL.log('[host] answer <-', msg.vid, 'len', (msg.sdp || '').length, 'state', viewer.pc.signalingState);
        await viewer.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        tuneWithRetry(viewer.pc);
      } catch (err) {
        console.warn('[host] setRemoteDescription failed', err && err.message);
      }
      return;
    }
    if (msg.t === 'bye') dropViewer(msg.vid);
  }

  async function collectStats() {
    for (const v of viewers.values()) {
      if (!v.pc || v.pc.connectionState === 'closed') continue;
      try {
        const report = await v.pc.getStats();
        let out = null;
        let remote = null;
        let pair = null;
        report.forEach((r) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
          if (r.type === 'remote-inbound-rtp' && r.kind === 'video') remote = r;
          if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded') pair = r;
        });

        const now = performance.now();
        const bytes = out && out.bytesSent ? out.bytesSent : 0;
        const dt = (now - v.stat.t) / 1000;
        if (dt >= 0.2) {
          v.stat.kbps = Math.max(0, Math.round(((bytes - v.stat.bytes) * 8) / dt / 1000));
          v.stat.bytes = bytes;
          v.stat.t = now;
        }
        if (out) {
          if (out.framesPerSecond) v.stat.fps = Math.round(out.framesPerSecond);
          if (out.frameWidth) v.stat.width = out.frameWidth;
          if (out.frameHeight) v.stat.height = out.frameHeight;
          v.stat.limit = out.qualityLimitationReason || '';
          if (out.codecId) {
            const codec = report.get(out.codecId);
            if (codec && codec.mimeType) v.stat.codec = codec.mimeType;
          }
        }
        if (remote) {
          if (remote.roundTripTime != null) v.stat.rtt = Math.round(remote.roundTripTime * 1000);
          if (remote.packetsLost != null) v.stat.lost = remote.packetsLost;
        } else if (pair && pair.currentRoundTripTime != null) {
          v.stat.rtt = Math.round(pair.currentRoundTripTime * 1000);
        }

        const sender = videoSender(v.pc);
        if (sender) {
          const params = sender.getParameters();
          const enc = params.encodings && params.encodings[0];
          v.stat.maxKbps = enc && enc.maxBitrate ? Math.round(enc.maxBitrate / 1000) : null;
        }
        v.stat.state = v.pc.connectionState;

        if (!v.stat.width) {
          const track = stream && stream.getVideoTracks()[0];
          const s = track && track.getSettings();
          if (s && s.width) {
            v.stat.width = s.width;
            v.stat.height = s.height;
          }
        }
      } catch {
        /* ignore */
      }
    }
    notify();
  }

  function startStats() {
    stopStats();
    statsTimer = setInterval(collectStats, 1000);
  }

  function stopStats() {
    if (statsTimer) clearInterval(statsTimer);
    statsTimer = null;
  }

  function startMeter() {
    stopMeter();
    if (!stream || !stream.getAudioTracks().length) return;
    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = audioCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.7;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      meterTimer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        if (SL.App && SL.App.setAudioLevel) SL.App.setAudioLevel(Math.min(1, rms * 4.2));
      }, 100);
    } catch (err) {
      console.warn('[host] meter failed', err && err.message);
      stopMeter();
    }
  }

  function stopMeter() {
    if (meterTimer) clearInterval(meterTimer);
    meterTimer = null;
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (SL.App && SL.App.setAudioLevel) SL.App.setAudioLevel(0);
  }

  function hasAudio() {
    return !!(stream && stream.getAudioTracks().length);
  }

  async function captureCamera(deviceId, presetKey) {
    const P = SL.PRESETS[presetKey] || SL.PRESETS['1080p60'];
    const media = await navigator.mediaDevices.getUserMedia({
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        width: { ideal: Math.min(P.w, 1920) },
        height: { ideal: Math.min(P.h, 1080) },
        frameRate: { ideal: Math.min(P.fps, 60), max: 60 },
      },
      audio: false,
    });
    const track = media.getVideoTracks()[0];
    if (!track) throw new Error('камера недоступна');
    track.contentHint = 'motion';
    track.addEventListener('ended', () => {
      if (stream && stream.getVideoTracks().includes(track)) {
        SL.toast('Камера отключена', 'warn');
        SL.Host.stop();
      }
    });
    sourceName = deviceId ? track.label || 'Камера' : track.label || 'Камера';
    return media;
  }

  async function capture(sourceId, name) {
    const P = SL.PRESETS[preset] || SL.PRESETS['1080p60'];
    await window.sl.selectSource(sourceId, wantAudio);
    const media = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: P.fps, max: P.fps }, width: { ideal: P.w }, height: { ideal: P.h } },
      // Просим без обработки речи сразу: loopback-звук иначе «дышит» от AGC.
      audio: wantAudio
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
        : false,
    });
    const videoTrack = media.getVideoTracks()[0];
    if (!videoTrack) throw new Error('система не отдала видеопоток');

    videoTrack.contentHint = 'detail';
    try {
      await videoTrack.applyConstraints({
        width: { ideal: P.w, max: P.w },
        height: { ideal: P.h, max: P.h },
        frameRate: { ideal: P.fps, max: P.fps },
      });
    } catch {
      /* не все источники принимают ограничения */
    }

    videoTrack.addEventListener('ended', () => {
      if (stream && stream.getVideoTracks().includes(videoTrack)) {
        SL.toast('Демонстрация остановлена системой', 'warn');
        SL.Host.stop();
      }
    });

    sourceName = name || sourceName;
    return media;
  }

  SL.Host = {
    get sharing() {
      return !!stream;
    },
    get code() {
      return code;
    },
    get codeText() {
      return code ? SL.formatCode(code) : '';
    },
    get sourceName() {
      return sourceName;
    },
    get kind() {
      return sourceKind;
    },
    get preset() {
      return preset;
    },
    get hasAudio() {
      return hasAudio();
    },
    get stream() {
      return stream;
    },
    get viewers() {
      return Array.from(viewers.values());
    },
    get signalOnline() {
      return !!(signal && signal.online);
    },
    setOnChange(fn) {
      onChange = typeof fn === 'function' ? fn : () => {};
    },

    async start(opts = {}) {
      if (stream) this.stop();
      preset = SL.PRESETS[opts.preset] ? opts.preset : '1080p60';
      sourceKind = opts.kind === 'camera' ? 'camera' : 'screen';
      wantAudio = sourceKind === 'screen' && !!opts.withAudio && SL.info.audioLoopback !== false;

      if (sourceKind === 'camera') {
        stream = await captureCamera(opts.deviceId, preset);
      } else {
        stream = await capture(opts.sourceId, opts.sourceName);
      }
      startMeter();
      notify();

      const forced = opts.code ? SL.normalizeCode(opts.code) : '';
      code = forced.length === 8 ? forced : SL.makeCode();
      try {
        signal = await SL.Signal.open({
          code,
          role: 'host',
          onMessage: onSignal,
          onStatus: () => notify(),
        });
        selfId = signal.selfId;
      } catch (err) {
        this.stop();
        throw new Error('нет связи с сервером сигнализации: ' + ((err && err.message) || err));
      }

      startStats();
      try {
        window.sl.setShareState(true);
      } catch {
        /* ignore */
      }
      notify();
      return { code, codeText: SL.formatCode(code) };
    },

    async switchSource(opts = {}) {
      if (!stream) throw new Error('демонстрация не запущена');
      sourceKind = opts.kind === 'camera' ? 'camera' : 'screen';
      const next =
        sourceKind === 'camera'
          ? await captureCamera(opts.deviceId, preset)
          : await capture(opts.sourceId, opts.sourceName);
      const nextVideo = next.getVideoTracks()[0];
      if (!nextVideo) throw new Error('система не отдала видеопоток');

      // Меняем дорожку на лету: пересогласование не нужно.
      for (const v of viewers.values()) {
        const sender = videoSender(v.pc);
        if (sender) {
          try {
            await sender.replaceTrack(nextVideo);
            tuneWithRetry(v.pc);
          } catch (err) {
            console.warn('[host] replaceTrack failed', err && err.message);
          }
        }
      }

      const oldVideo = stream.getVideoTracks()[0];
      if (oldVideo) {
        stream.removeTrack(oldVideo);
        oldVideo.stop();
      }
      stream.addTrack(nextVideo);
      notify();
      return { sourceName };
    },

    stop() {
      if (signal) {
        const dying = signal;
        try {
          // Даём сообщению уйти до закрытия канала.
          dying.send({ t: 'bye' }).catch(() => {});
        } catch {
          /* ignore */
        }
        setTimeout(() => {
          try {
            dying.close();
          } catch {
            /* ignore */
          }
        }, 400);
        signal = null;
      }
      for (const v of viewers.values()) {
        try {
          v.pc.close();
        } catch {
          /* ignore */
        }
      }
      viewers.clear();

      stopStats();
      stopMeter();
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
      sourceName = '';
      selfId = null;
      try {
        window.sl.setShareState(false);
      } catch {
        /* ignore */
      }
      notify();
    },
  };
})();
