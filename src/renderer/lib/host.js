'use strict';
/*
 * Хост: захват набора источников (экраны, камера, микрофон, звук системы),
 * комната на ntfy-сигнализации, раздача напрямую по WebRTC нескольким зрителям.
 *
 * Модель источников: sources = [{ role: 'screen'|'camera'|'system'|'mic', label, track }].
 * Порядок sources одинаков у всех добавленных дорожек — по нему зритель сопоставляет
 * дескрипторы из сигнализации с пришедшими треками.
 */
(function () {
  const SL = window.SL;

  let signal = null;
  let stream = null;
  let code = null;
  let roomName = '';
  let preset = '1080p60';
  let viewers = new Map(); // vid -> { vid, nick, pc, stat, joined, offerSdp, chan, controlAllowed }
  const participants = new Map(); // vid -> { vid, nick } — все в комнате, включая голос-онли
  const pendingAuth = new Map(); // vid -> { nonces, nick } — ждём ответ на пароль
  const waitingRoom = new Map(); // vid -> { nick, at } — просят войти
  const peerStates = new Map(); // vid -> { mic, deaf }
  const roles = new Map(); // vid -> 'mod' | 'viewer'
  let lastAvatarsJson = '';
  let lastSentState = '';
  const peerVersions = new Map(); // vid -> версия приложения
  let sources = [];
  let shareEpoch = 0;
  let channels = [{ id: 'general', name: 'чат' }];
  let guestPc = null; // наша демонстрация как зрителя
  let guestStream = null;
  let guestInPc = null; // чужая демонстрация, которую мы релеим
  const guestTracks = []; // растёт при каждой смене состава источников
  let statsTimer = null;
  let meterTimer = null;
  let micMeterTimer = null;
  let audioCtx = null;
  let micCtx = null;
  let onChange = () => {};
  let selfId = null;
  let adaptiveTimer = null;
  let recorder = null;
  let recChunks = [];
  let recStartedAt = 0;
  let recMime = '';
  let mixCtx = null;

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
    adaptive: null,
    controlling: false,
  });

  const videoSenders = (pc) => pc.getSenders().filter((s) => s.track && s.track.kind === 'video');

  /* ────────────────────────── кодеки и битрейт ────────────────────────── */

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

  function presetTargetMbps() {
    const kbps = SL.bitrateKbpsFor ? SL.bitrateKbpsFor(preset) : SL.bitrateFor(preset) * 1000;
    return kbps / 1000;
  }

  async function setSenderBudget(sender, mbps) {
    const P = SL.PRESETS[preset] || SL.PRESETS['1080p60'];
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    params.encodings[0].maxBitrate = Math.round(mbps * 1e6);
    params.encodings[0].maxFramerate = P.fps;
    // Если источник больше пресета — уменьшаем в кодировщике (пропорции сохраняются).
    let down = 1;
    try {
      const tr = sender.track;
      const st = tr && tr.getSettings ? tr.getSettings() : {};
      const sw = Number(st.width) || 0;
      const sh = Number(st.height) || 0;
      if (sw && sh) down = Math.max(1, Math.min(sw / P.w, sh / P.h));
    } catch {
      down = 1;
    }
    params.encodings[0].scaleResolutionDownBy = Math.max(1, Math.round(down * 100) / 100);
    const isCamera = sender.track && sender.track.contentHint === 'motion';
    params.degradationPreference = isCamera ? 'maintain-framerate' : 'maintain-resolution';
    try {
      await sender.setParameters(params);
      return true;
    } catch {
      return false;
    }
  }

  async function tuneWithRetry(pc) {
    for (let i = 0; i < 20; i++) {
      const senders = videoSenders(pc);
      if (senders.length) {
        let ok = true;
        for (const s of senders) ok = (await setSenderBudget(s, presetTargetMbps())) && ok;
        if (ok) return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /* ─────────────────── адаптивный битрейт (по обратной связи) ─────────────────── */

  function startAdaptive() {
    stopAdaptive();
    adaptiveTimer = setInterval(async () => {
      for (const v of viewers.values()) {
        if (!v.pc || v.pc.connectionState !== 'connected') continue;
        for (const sender of videoSenders(v.pc)) {
          try {
            const report = await sender.getStats();
            let out = null;
            report.forEach((r) => {
              if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
            });
            if (!out) continue;
            const params = sender.getParameters();
            const enc = params.encodings && params.encodings[0];
            if (!enc) continue;
            const target = presetTargetMbps();
            const current = (enc.maxBitrate || target * 1e6) / 1e6;
            const limited = out.qualityLimitationReason === 'bandwidth';
            let next = current;
            if (limited) next = Math.max(0.8, current * 0.82);
            else if (current < target * 0.985) next = Math.min(target, current * 1.07);
            if (Math.abs(next - current) / target > 0.02) {
              await setSenderBudget(sender, next);
              v.stat.adaptive = Math.round(next * 10) / 10;
            }
          } catch {
            /* ignore */
          }
        }
      }
    }, 2000);
  }

  function stopAdaptive() {
    if (adaptiveTimer) clearInterval(adaptiveTimer);
    adaptiveTimer = null;
  }

  /* ────────────────────────── зрители ────────────────────────── */

  /** Дескрипторы по mid трансивера: зритель сопоставляет их с пришедшими дорожками. */
  function descriptorList(pc) {
    const list = [];
    for (const tx of pc.getTransceivers()) {
      const sender = tx.sender;
      if (!sender || !sender.track) continue;
      const src = sources.find((s) => s.track === sender.track);
      list.push({
        mid: tx.mid,
        role: src ? src.role : sender.track.kind === 'audio' ? 'system' : 'screen',
        label: src ? src.label : sender.track.label,
        kind: sender.track.kind,
      });
    }
    return list;
  }

  function dropViewer(vid, fromPc) {
    const v = viewers.get(vid);
    if (!v) return;
    // Игнорируем события от старого (уже заменённого) соединения.
    if (fromPc && v.pc !== fromPc) return;
    if (SL.log) SL.log('[host] drop viewer', vid);
    viewers.delete(vid);
    try {
      v.pc.close();
    } catch {
      /* ignore */
    }
    notify();
  }

  async function sendOffer(v, renegotiate) {
    const pc = v.pc;
    let offer;
    try {
      offer = await pc.createOffer(renegotiate ? { iceRestart: false } : undefined);
      await pc.setLocalDescription(offer);
      await SL.waitIce(pc, 1200);
    } catch (err) {
      console.warn('[host] offer failed', err);
      dropViewer(v.vid);
      return;
    }
    v.offerSdp = pc.localDescription.sdp;
    v.offerAt = Date.now();
    if (SL.debug) SL.log('[host] offer ->', v.vid, 'tracks', sources.length, 'reneg', !!renegotiate);
    try {
      await signal.send({
        t: 'offer',
        to: v.vid,
        sdp: v.offerSdp,
        epoch: shareEpoch,
        host: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост',
        tracks: descriptorList(pc),
        preset,
        system: hasRole('system'),
        mic: hasRole('mic'),
      });
    } catch (err) {
      console.warn('[host] send offer failed', err);
      return;
    }
    tuneWithRetry(pc);

    // Если ответа нет — оффер мог потеряться в сигнализации. Повторяем пару раз.
    if (v.answerTimer) clearTimeout(v.answerTimer);
    v.offerTries = renegotiate ? v.offerTries || 0 : 0;
    v.answerTimer = setTimeout(() => {
      if (!viewers.has(v.vid)) return;
      const st = pc.connectionState;
      if (st === 'connected') return;
      if (v.offerTries >= 2) {
        if (SL.log) SL.log('[host] no answer from', v.vid, 'state', st, '— сдаёмся');
        return;
      }
      v.offerTries = (v.offerTries || 0) + 1;
      if (SL.log) SL.log('[host] no answer from', v.vid, '— повтор оффера', v.offerTries);
      sendOffer(v, false).catch(() => {});
    }, 4000);
  }

  function attachControlChannel(v, chan) {
    v.chan = chan;
    const parse = (data) => {
      if (typeof data !== 'string') return null;
      try {
        return JSON.parse(data);
      } catch {
        return null;
      }
    };
    chan.onmessage = (event) => {
      const msg = parse(event.data);
      if (!msg || typeof msg !== 'object') return;

      if (msg.t === 'shot') {
        if (SL.App && SL.App.onShot) SL.App.onShot({ ...msg, from: v.vid, nick: v.nick });
        // пересылаем остальным зрителям
        for (const other of viewers.values()) {
          if (other.vid === v.vid || !other.chan || other.chan.readyState !== 'open') continue;
          try {
            other.chan.send(JSON.stringify(msg));
          } catch {
            /* ignore */
          }
        }
        return;
      }
      if (msg.t === 'req') {
        SL.App.onControlRequest(v.vid, v.nick, (allow) => {
          v.controlAllowed = !!allow;
          v.stat.controlling = !!allow;
          try {
            chan.send(JSON.stringify({ t: 'allow', ok: !!allow }));
          } catch {
            /* ignore */
          }
          notify();
        });
        return;
      }
      if (msg.t === 'input' && v.controlAllowed) {
        const screen = sources.find((s) => s.role === 'screen') || sources.find((s) => s.role === 'camera');
        try {
          window.sl.sendInput(msg.events || [], screen ? screen.sourceId || null : null);
        } catch {
          /* ignore */
        }
      }
      if (msg.t === 'stop') {
        v.controlAllowed = false;
        v.stat.controlling = false;
        notify();
      }
    };
    chan.onclose = () => {
      v.controlAllowed = false;
      v.stat.controlling = false;
      notify();
    };
  }

  async function addViewer(vid, nick) {
    if (!sources.length || viewers.has(vid)) return;
    const pc = new RTCPeerConnection(SL.pcConfig());
    const viewer = {
      vid,
      nick: String(nick || '').slice(0, 24) || 'Гость',
      offerAt: 0,
      pc,
      joined: Date.now(),
      stat: freshStat(),
      offerSdp: null,
      chan: null,
      controlAllowed: false,
    };
    viewers.set(vid, viewer);

    pc.onconnectionstatechange = () => {
      viewer.stat.state = pc.connectionState;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') dropViewer(vid, pc);
      notify();
    };
    pc.ondatachannel = (event) => {
      if (event.channel && event.channel.label === 'screenlink-input') attachControlChannel(viewer, event.channel);
    };

    // Trickle ICE: кандидаты отправляем по мере появления.
    if (SL.trickle) {
      viewer.untrickle = SL.trickle(pc, (payload) => signal.send({ t: 'ice', to: vid, ...payload }).catch(() => {}));
    }
    pc.addEventListener('icecandidate', (e) => {
      const c = e.candidate;
      if (!c || !SL.log) return;
      const m = / typ (host|srflx|prflx|relay)/.exec(c.candidate || '');
      const addr = (c.candidate || '').split(' ')[4] || '';
      SL.log('[video] peer', vid, 'cand', (m ? m[1] : '?') + ' ' + addr);
      const vnet = SL.virtualNet ? SL.virtualNet(addr) : '';
      if (vnet && SL.App && SL.App.onVirtualNet) SL.App.onVirtualNet(vnet, addr);
    });

    for (const src of sources) pc.addTrack(src.track, stream);
    preferCodecs(pc);

    // Канал управления создаёт хост: в SDP-ответе добавить m-line нельзя.
    try {
      attachControlChannel(viewer, pc.createDataChannel('screenlink-input', { ordered: true }));
    } catch (err) {
      console.warn('[host] data channel failed', err && err.message);
    }

    await sendOffer(viewer, false);
    notify();
  }

  async function sha256hex(text) {
    const data = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function onSignal(msg) {
    if (!msg || !msg.t) return;

    if (msg.t === 'auth-reply') {
      const pending = pendingAuth.get(msg.vid);
      if (!pending) return;
      // Повторные hello могли выдать несколько nonce — принимаем любой свежий.
      let okProof = false;
      for (const nonce of pending.nonces) {
        const expected = await sha256hex(nonce + ':' + SL.settings.roomPassword);
        if (msg.proof === expected) {
          okProof = true;
          break;
        }
      }
      if (!okProof) {
        signal.send({ t: 'denied', to: msg.vid }).catch(() => {});
        return;
      }
      pendingAuth.delete(msg.vid);
      if (SL.settings.requireApproval) {
        requestJoin(msg.vid, pending.nick);
        return;
      }
      await admit(msg.vid, pending.nick);
      return;
    }

    if (msg.t === 'voice-offer' || msg.t === 'voice-answer') {
      await SL.Voice.handleSignal(msg);
      return;
    }

    if (msg.t === 'guest-ice') {
      if (guestInPc) SL.applyIce(guestInPc, msg.cands);
      return;
    }

    if (msg.t === 'guest-offer') {
      // Зритель хочет показать свой экран — принимаем и релеим остальным.
      if (!msg.from || !msg.sdp) return;
      if (SL.log) SL.log('[host] guest share from', msg.from);
      try {
        if (guestInPc) guestInPc.close();
        const pc = new RTCPeerConnection(SL.pcConfig());
        guestInPc = pc;
        pc.onicecandidate = (e) => {
          if (!e.candidate) return;
          signal
            .send({ t: 'guest-ice', to: msg.from, cands: [{ c: e.candidate.candidate, m: e.candidate.sdpMid, i: e.candidate.sdpMLineIndex, u: e.candidate.usernameFragment }] })
            .catch(() => {});
        };
        pc.ontrack = (event) => {
          const track = event.track;
          if (!track || guestTracks.some((t) => t.id === track.id)) return;
          guestTracks.push(track);
          if (SL.log) SL.log('[host] guest track -> relay to viewers', viewers.size);
          // Добавляем дорожку во все соединения зрителей и пересогласуем.
          for (const viewer of viewers.values()) {
            try {
              viewer.pc.addTrack(track, new MediaStream([track]));
              sendOffer(viewer, true).catch(() => {});
            } catch (err) {
              if (SL.log) SL.log('[host] relay failed', String((err && err.message) || err));
            }
          }
          if (SL.App && SL.App.onGuestTrack) SL.App.onGuestTrack(track, msg.nick || 'Гость');
        };
        pc.onconnectionstatechange = () => {
          if (SL.log) SL.log('[host] guest pc', pc.connectionState);
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
            guestTracks.length = 0;
            if (SL.App && SL.App.onGuestStop) SL.App.onGuestStop();
          }
        };
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        if (SL.flushIce) SL.flushIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await SL.waitIce(pc, 1200);
        await signal.send({ t: 'guest-answer', to: msg.from, sdp: pc.localDescription.sdp });
      } catch (err) {
        if (SL.log) SL.log('[host] guest offer failed', String((err && err.message) || err));
      }
      return;
    }

    if (msg.t === 'guest-stop') {
      guestTracks.length = 0;
      if (guestInPc) {
        try {
          guestInPc.close();
        } catch {
          /* ignore */
        }
        guestInPc = null;
      }
      if (SL.App && SL.App.onGuestStop) SL.App.onGuestStop();
      return;
    }

    if (msg.t === 'kick-req') {
      // Кикать может хост и модераторы; модератор не может кикнуть хоста/модератора.
      const fromRole = roles.get(msg.from) || 'viewer';
      const targetRole = msg.vid === selfId ? 'host' : roles.get(msg.vid) || 'viewer';
      if (fromRole === 'mod' && targetRole === 'viewer' && participants.has(msg.vid)) {
        if (SL.log) SL.log('[host] kick-req от модератора', msg.from, '->', msg.vid);
        signal.send({ t: 'kick', to: msg.vid, vid: msg.vid, reason: 'moderator' }).catch(() => {});
        participants.delete(msg.vid);
        peerStates.delete(msg.vid);
        roles.delete(msg.vid);
        dropViewer(msg.vid);
        broadcastRoster(true);
      }
      return;
    }

    if (msg.t === 'chan-add') {
      const id = String(msg.id || '').slice(0, 16);
      const name = String(msg.name || '').trim().slice(0, 24);
      if (id && name && !channels.some((c) => c.id === id)) {
        channels.push({ id, name });
        broadcastRoster(true);
      }
      return;
    }

    if (msg.t === 'avatar') {
      if (msg.a) SL.avatars[msg.from] = msg.a;
      broadcastAvatars();
      return;
    }

    if (msg.t === 'state') {
      peerStates.set(msg.from, { mic: msg.mic || 'off', deaf: !!msg.deaf });
      broadcastRoster();
      return;
    }

    if (msg.t === 'ping') {
      if (SL.log) SL.log('[host] ping from', msg.from);
      signal.send({ t: 'pong', to: msg.from, host: true, room: { name: roomName } }).catch(() => {});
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

    if (msg.t === 'hello') {
      const nick = String(msg.nick || '').slice(0, 24) || 'Гость';
      peerVersions.set(msg.vid, String(msg.ver || '?'));
      if (SL.log) SL.log('[host] hello from', msg.vid, nick, 'ver=' + (msg.ver || '?'));

      // Если у комнаты есть пароль — сначала проверяем доказательство знания пароля.
      const password = String(SL.settings.roomPassword || '');
      if (password) {
        let pending = pendingAuth.get(msg.vid);
        // Пока идёт проверка, не выдаём новый nonce на каждый повтор hello.
        if (!pending || Date.now() - pending.at > 15000) {
          const nonce = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
          pending = { nonces: [nonce], nick, at: Date.now() };
          pendingAuth.set(msg.vid, pending);
        } else {
          pending.nick = nick;
          if (pending.nonces.length > 3) pending.nonces.shift();
        }
        const last = pending.nonces[pending.nonces.length - 1];
        signal.send({ t: 'auth', to: msg.vid, nonce: last }).catch(() => {});
        return;
      }

      if (SL.settings.requireApproval && !waitingRoom.has(msg.vid) && !participants.has(msg.vid)) {
        requestJoin(msg.vid, nick);
        return;
      }
      if (waitingRoom.has(msg.vid)) {
        // повторный hello, пока хост не ответил — просто напоминаем
        signal.send({ t: 'waiting', to: msg.vid }).catch(() => {});
        return;
      }

      participants.set(msg.vid, { vid: msg.vid, nick });
      broadcastRoster();

      const existing = viewers.get(msg.vid);
      if (existing) {
        const st = existing.pc.connectionState;
        if (st !== 'failed' && st !== 'closed') {
          // Повторный hello приходит каждые пару секунд: не пересобираем оффер заново.
          if (existing.offerSdp && Date.now() - (existing.offerAt || 0) < 3000) return;
          if (existing.offerSdp) {
            try {
              await signal.send({
                t: 'offer',
                to: msg.vid,
                sdp: existing.offerSdp,
                host: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост',
                tracks: descriptorList(existing.pc),
                preset,
                system: hasRole('system'),
                mic: SL.Voice.micOn,
              });
            } catch {
              /* ignore */
            }
          }
          return;
        }
        const fresh = viewers.get(msg.vid);
        if (fresh && Date.now() - (fresh.joined || 0) < 8000) {
          if (SL.log) SL.log('[host] hello повторно от', msg.vid, '— соединение уже есть, игнорирую');
          return;
        }
        dropViewer(msg.vid);
      }

      // Видео отправляем только когда есть что показывать — комната живёт и без него.
      if (sources.length) await addViewer(msg.vid, nick);
      broadcastAvatars();
      return;
    }

    if (msg.t === 'ice') {
      const v = viewers.get(msg.from);
      if (v) SL.applyIce(v.pc, msg.cands);
      return;
    }

    if (msg.t === 'answer') {
      const viewer = viewers.get(msg.vid);
      if (!viewer) return;
      if (viewer.pc.signalingState !== 'have-local-offer') return;
      try {
        if (SL.debug) SL.log('[host] answer <-', msg.vid, 'len', (msg.sdp || '').length);
        await viewer.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
        if (viewer.answerTimer) {
          clearTimeout(viewer.answerTimer);
          viewer.answerTimer = null;
        }
        if (SL.flushIce) SL.flushIce(viewer.pc);
        if (SL.log) SL.log('[host] answer applied', msg.vid, 'state', viewer.pc.connectionState);
        tuneWithRetry(viewer.pc);
      } catch (err) {
        console.warn('[host] setRemoteDescription failed', err && err.message);
      }
      return;
    }

    if (msg.t === 'bye') {
      if (SL.log) SL.log('[host] bye from', msg.vid, msg.nick || '');
      participants.delete(msg.vid);
      dropViewer(msg.vid);
      broadcastRoster();
    }
  }

  /* ────────────────────────── статистика ────────────────────────── */

  async function collectStats() {
    for (const v of viewers.values()) {
      if (!v.pc || v.pc.connectionState === 'closed') continue;
      let kbps = 0;
      let fps = 0;
      let width = null;
      let height = null;
      let limit = '';
      let codec = null;
      let bytes = 0;
      let maxKbps = 0;
      let rtt = null;
      let lost = 0;

      for (const sender of v.pc.getSenders()) {
        if (!sender.track) continue;
        try {
          const report = await sender.getStats();
          let out = null;
          let remote = null;
          report.forEach((r) => {
            if (r.type === 'outbound-rtp') out = r;
            if (r.type === 'remote-inbound-rtp') remote = r;
          });
          if (sender.track.kind === 'video' && out) {
            bytes += out.bytesSent || 0;
            if (out.framesPerSecond) fps = Math.max(fps, Math.round(out.framesPerSecond));
            if (out.frameWidth) {
              width = out.frameWidth;
              height = out.frameHeight;
            }
            if (out.qualityLimitationReason) limit = out.qualityLimitationReason;
            if (out.codecId) {
              const c = report.get(out.codecId);
              if (c && c.mimeType) codec = c.mimeType;
            }
            const params = sender.getParameters();
            const enc = params.encodings && params.encodings[0];
            if (enc && enc.maxBitrate) maxKbps += Math.round(enc.maxBitrate / 1000);
          }
          if (remote) {
            if (remote.roundTripTime != null) rtt = Math.round(remote.roundTripTime * 1000);
            if (remote.packetsLost != null) lost += remote.packetsLost;
          }
        } catch {
          /* ignore */
        }
      }

      const now = performance.now();
      const dt = (now - v.stat.t) / 1000;
      if (dt >= 0.2) {
        kbps = Math.max(0, Math.round(((bytes - v.stat.bytes) * 8) / dt / 1000));
        v.stat.kbps = kbps;
        v.stat.bytes = bytes;
        v.stat.t = now;
      }
      v.stat.fps = fps;
      updateHostFps(fps, width, height);
      v.stat.width = width || v.stat.width;
      v.stat.height = height || v.stat.height;
      v.stat.limit = limit;
      v.stat.codec = codec || v.stat.codec;
      v.stat.maxKbps = maxKbps || v.stat.maxKbps;
      v.stat.rtt = rtt != null ? rtt : v.stat.rtt;
      v.stat.lost = lost;
      v.stat.state = v.pc.connectionState;
    }
    notify();
  }

  let rosterHeartbeat = null;

  /** Раз в 5 секунд повторяем состав комнаты: ntfy периодически теряет сообщения. */
  function startRosterHeartbeat() {
    if (rosterHeartbeat) return;
    rosterHeartbeat = setInterval(() => {
      if (!signal) return;
      if (!participants.size) return;
      broadcastRoster(true);
    }, 5000);
  }

  function stopRosterHeartbeat() {
    if (rosterHeartbeat) clearInterval(rosterHeartbeat);
    rosterHeartbeat = null;
  }

  function updateHostFps(fps, width, height) {
    const chip = document.getElementById('host-fps-chip');
    if (!chip) return;
    const n = Math.round(Number(fps) || 0);
    const res = width && height ? width + '×' + height + ' · ' : '';
    chip.textContent = res + (n > 0 ? n + ' fps' : '— fps');
  }

  function startStats() {
    stopStats();
    startRosterHeartbeat();
    statsTimer = setInterval(collectStats, 1000);
  }

  function stopStats() {
    if (statsTimer) clearInterval(statsTimer);
    statsTimer = null;
    stopRosterHeartbeat();
  }

  /* ────────────────────────── уровни звука ────────────────────────── */

  function makeMeter(tracks, onLevel) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(new MediaStream(tracks));
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.7;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 4.2));
      }, 100);
      return { ctx, timer };
    } catch (err) {
      console.warn('[host] meter failed', err && err.message);
      return null;
    }
  }

  function startMeters() {
    stopMeters();
    const sysTracks = sources.filter((s) => s.role === 'system').map((s) => s.track);
    if (sysTracks.length) {
      const m = makeMeter(sysTracks, (lvl) => SL.App && SL.App.setAudioLevel && SL.App.setAudioLevel('system', lvl));
      if (m) {
        audioCtx = m.ctx;
        meterTimer = m.timer;
      }
    }
  }

  function stopMeters() {
    if (meterTimer) clearInterval(meterTimer);
    if (micMeterTimer) clearInterval(micMeterTimer);
    meterTimer = null;
    micMeterTimer = null;
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (micCtx) {
      micCtx.close().catch(() => {});
      micCtx = null;
    }
    if (SL.App && SL.App.setAudioLevel) {
      SL.App.setAudioLevel('system', 0);
      SL.App.setAudioLevel('mic', 0);
    }
  }

  /* ────────────────────────── захват ────────────────────────── */

  const hasRole = (role) => sources.some((s) => s.role === role);

  async function captureScreen(sourceId, withSystemAudio) {
    const P = SL.PRESETS[preset] || SL.PRESETS['1080p60'];
    await window.sl.selectSource(sourceId, withSystemAudio);
    const videoConstraints = {
      // resizeMode 'none' — источник отдаётся целиком, без обрезки под пресет.
      frameRate: { ideal: P.fps, max: P.fps },
      width: { ideal: P.w },
      height: { ideal: P.h },
      resizeMode: 'none',
    };
    // restrictOwnAudio: звук самого ScreenLink (голос собеседника) не попадает в захват —
    // иначе при колонках у хоста зритель слышит собственный голос (эхо).
    const audioConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      restrictOwnAudio: true,
      suppressLocalAudioPlayback: true,
    };
    let media;
    try {
      media = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints,
        audio: withSystemAudio ? audioConstraints : false,
      });
    } catch (err) {
      // Старые сборки Chromium не знают этих ограничений — повторяем без них.
      if (SL.log) SL.log('[host] capture retry without audio flags:', String((err && err.message) || err));
      media = await navigator.mediaDevices.getDisplayMedia({
        video: videoConstraints,
        audio: withSystemAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      });
    }
    const video = media.getVideoTracks()[0];
    if (!video) throw new Error('система не отдала видеопоток');
    video.contentHint = 'detail';
    // ВАЖНО: не задаём max по width/height — для захвата экрана Chromium в этом
    // случае обрезает кадр вместо масштабирования (демонстрация «обрезалась»,
    // когда пресет меньше демонстрируемого экрана).
    try {
      await video.applyConstraints({ frameRate: { ideal: P.fps, max: P.fps }, resizeMode: 'none' });
    } catch {
      try {
        await video.applyConstraints({ frameRate: { ideal: P.fps, max: P.fps } });
      } catch {
        /* не все источники принимают ограничения */
      }
    }
    try {
      const st = video.getSettings();
      if (SL.log) SL.log('[host] capture', sourceId, st.width + 'x' + st.height, 'fps', st.frameRate);
      const at = media.getAudioTracks()[0];
      if (at && SL.log) {
        const as = at.getSettings();
        SL.log('[host] capture audio', JSON.stringify({ restrictOwnAudio: as.restrictOwnAudio, suppress: as.suppressLocalAudioPlayback }));
      }
    } catch {
      /* ignore */
    }
    // Окончание захвата (окно закрыли/свернули) — останавливаем только показ,
    // комнату и голос НЕ трогаем. Раньше здесь был Host.stop() — зрителей
    // выкидывало из комнаты с «Хост закрыл комнату».
    video.addEventListener('ended', () => {
      if (!sources.some((s) => s.track === video)) return;
      if (SL.log) SL.log('[host] capture ended — stopping share only');
      SL.toast('Источник закрыт — показ остановлен, комната осталась', 'warn', 5000);
      try {
        SL.Host.stopSharing();
      } catch (err) {
        if (SL.log) SL.log('[host] stopSharing failed', String((err && err.message) || err));
      }
    });
    return media;
  }

  async function captureCamera(deviceId) {
    const P = SL.PRESETS[preset] || SL.PRESETS['1080p60'];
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
      if (sources.some((s) => s.track === track)) {
        SL.toast('Камера отключена', 'warn');
        try {
          SL.Host.stopSharing();
        } catch {
          /* ignore */
        }
      }
    });
    return media;
  }

  async function captureMic(deviceId) {
    const media = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    const track = media.getAudioTracks()[0];
    if (!track) throw new Error('микрофон недоступен');
    return media;
  }

  function stopAllSources() {
    for (const s of sources) {
      try {
        s.track.stop();
      } catch {
        /* ignore */
      }
    }
    sources = [];
    stream = null;
  }

  /** Полный набор заново: экраны (1..N), камера, микрофон, звук системы. */
  async function buildSources(opts) {
    const list = [];
    // Только один экран: мультиэкран и камера отключены (ломали соединение).
    const screens = Array.isArray(opts.screens) ? opts.screens.slice(0, 1) : [];
    const withSystem = !!opts.systemAudio && SL.info.audioLoopback !== false;
    // Звук отдельного приложения (Windows 11+): берём дорожку из нативного хелпера.
    const appPid = Number(opts.audioAppPid) || 0;
    const mode = opts.audioMode || '';
    const excludeOwn = !!opts.audioExcludeOwn || mode === 'exclude';
    const audioDeviceId = opts.audioDeviceId || '';
    let procTrack = null;
    if (mode === 'device' && audioDeviceId) {
      try {
        const m = await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: { exact: audioDeviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
        procTrack = m.getAudioTracks()[0] || null;
        if (SL.log) {
          const s = procTrack && procTrack.getSettings ? procTrack.getSettings() : {};
          SL.log('[host] audio device source', audioDeviceId, 'label=' + ((procTrack && procTrack.label) || '?'), 'settings=' + JSON.stringify({ ch: s.channelCount, sr: s.sampleRate, mute: procTrack && procTrack.muted, state: procTrack && procTrack.readyState }));
        }
      } catch (err) {
        if (SL.log) SL.log('[host] audio device failed', String((err && err.message) || err));
        SL.toast('Не удалось открыть аудиоустройство — будет системный звук', 'warn', 5000);
      }
    } else if (excludeOwn && SL.ProcAudio && SL.ProcAudio.startExclude) {
      try {
        procTrack = await SL.ProcAudio.startExclude();
        if (SL.log) SL.log('[host] system audio without our app (exclude mode)');
      } catch (err) {
        if (SL.log) SL.log('[host] exclude audio failed', String((err && err.message) || err));
        SL.toast('Режим «без эха» недоступен — будет обычный системный звук', 'warn', 5000);
      }
    } else if (appPid && SL.ProcAudio) {
      try {
        procTrack = await SL.ProcAudio.start(appPid);
        if (SL.log) SL.log('[host] process audio started', appPid);
      } catch (err) {
        if (SL.log) SL.log('[host] process audio failed', String((err && err.message) || err));
        SL.toast('Не удалось взять звук приложения — будет системный звук', 'warn', 5000);
      }
    }
    let systemAdded = false;

    for (const [i, src] of screens.entries()) {
      const media = await captureScreen(src.id, withSystem && !systemAdded && !procTrack);
      const video = media.getVideoTracks()[0];
      list.push({ role: 'screen', label: src.name || `Экран ${i + 1}`, track: video, sourceId: src.id });
      const audio = media.getAudioTracks()[0];
      if (audio) {
        list.push({ role: 'system', label: 'Звук системы', track: audio });
        systemAdded = true;
      }
    }

    if (procTrack) {
      list.push({ role: 'system', label: excludeOwn ? 'Звук системы (без ScreenLink)' : 'Звук приложения', track: procTrack });
      systemAdded = true;
    }

    // Камера отключена: добавление второго видеотрека рвало соединение.
    // Микрофон в демонстрацию тоже не попадает — голос идёт через голосовую комнату.

    if (!list.length) throw new Error('не выбран ни один источник');
    return list;
  }

  /* ────────────────────────── запись ────────────────────────── */

  function pickRecMime() {
    const variants = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    for (const v of variants) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(v)) return v;
    }
    return '';
  }

  /* ──────────────── комната и голос ──────────────── */

  async function admit(vid, nick) {
    if (SL.log) SL.log('[host] admit', vid, nick);
    participants.set(vid, { vid, nick });
    broadcastRoster();
    if (sources.length) await addViewer(vid, nick);
  }

  function requestJoin(vid, nick) {
    waitingRoom.set(vid, { nick, at: Date.now() });
    signal.send({ t: 'waiting', to: vid }).catch(() => {});
    if (SL.App && SL.App.onJoinRequest) {
      SL.App.onJoinRequest(vid, nick, async (allow) => {
        if (!waitingRoom.has(vid)) return;
        waitingRoom.delete(vid);
        if (allow) {
          await admit(vid, nick);
        } else {
          signal.send({ t: 'denied', to: vid, reason: 'approval' }).catch(() => {});
        }
        notify();
      });
    }
  }

  function myState() {
    const micOn = !!(SL.Voice && SL.Voice.micOn);
    const muted = !!(SL.Voice && SL.Voice.muted);
    return { mic: micOn ? (muted ? 'muted' : 'on') : 'off', deaf: !!(SL.Voice && SL.Voice.masterMuted) };
  }

  /** Рассылаем аватары отдельным сообщением (редко, чтобы не раздувать roster). */
  function broadcastAvatars(force) {
    if (!signal) return;
    const list = [{ vid: selfId, a: (SL.settings.profile && SL.settings.profile.avatar) || '' }];
    for (const [vid, a] of Object.entries(SL.avatars)) if (a) list.push({ vid, a });
    // Не отправляем одно и то же по кругу: только когда набор изменился.
    const json = JSON.stringify(list);
    if (!force && json === lastAvatarsJson) return;
    lastAvatarsJson = json;
    signal.send({ t: 'avatars', list }).catch(() => {});
  }

  function rosterList() {
    const me = {
      vid: selfId,
      nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост',
      host: true,
      role: 'host',
      ...myState(),
    };
    const others = Array.from(participants.values()).map((p) => ({
      vid: p.vid,
      nick: p.nick,
      host: false,
      role: roles.get(p.vid) || 'viewer',
      ver: peerVersions.get(p.vid) || '',
      ...(peerStates.get(p.vid) || { mic: 'off', deaf: false }),
    }));
    return [me, ...others];
  }

  let lastRosterJson = '';

  function broadcastRoster(force) {
    if (!signal) return;
    const peers = rosterList();
    const json = JSON.stringify(peers);
    if (!force && json === lastRosterJson) return;
    lastRosterJson = json;
    try {
      SL.Voice.setRoster(peers);
    } catch (err) {
      console.warn('[host] voice roster failed', err && err.message);
    }
    if (SL.log) SL.log('[host] broadcast roster peers=' + peers.length + ' sharing=' + (sources.length > 0));
    signal
      .send({
        t: 'roster',
        peers,
        channels,
        sharing: sources.length > 0,
        code,
        room: { name: roomName },
        ver: SL.info ? SL.info.version : '',
        host: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост',
      })
      .catch(() => {});
  }

  SL.Host = {
    get sharing() {
      return sources.length > 0;
    },
    /** Комната без демонстрации (только голос). */
    get voiceOnly() {
      return !!signal && sources.length === 0;
    },
    /** Все в комнате: [{ vid, nick, host }]. */
    get participants() {
      return rosterList();
    },
    get code() {
      return code;
    },
    get codeText() {
      return code ? SL.formatCode(code) : '';
    },
    get roomName() {
      return roomName;
    },
    get inviteLink() {
      return code ? `screenlink://join/${SL.normalizeCode(code)}` : '';
    },
    get sourceName() {
      const main = sources.find((s) => s.role === 'screen') || sources.find((s) => s.role === 'camera');
      return main ? main.label : '';
    },
    get sources() {
      return sources.map((s) => ({ role: s.role, label: s.label, kind: s.track.kind }));
    },
    get preset() {
      return preset;
    },
    get hasAudio() {
      return hasRole('system');
    },
    get hasMic() {
      return !!(SL.Voice && SL.Voice.micOn);
    },
    get stream() {
      return stream;
    },
    get viewers() {
      return Array.from(viewers.values());
    },
    get selfId() {
      return selfId;
    },
    get serverUrl() {
      return signal ? signal.server : '';
    },
    /** Диагностика демонстрации: источник, размер кадра и состояние зрителей. */
    async shareDiag() {
      const out = { sources: [], viewers: [] };
      for (const src of sources) {
        const t = src.track;
        let st = {};
        try {
          st = t && t.getSettings ? t.getSettings() : {};
        } catch {
          st = {};
        }
        out.sources.push({
          role: src.role,
          label: src.label,
          kind: src.kind,
          trackW: st.width || 0,
          trackH: st.height || 0,
          dispW: st.displaySurface ? (t.getSettings().width || 0) : st.width || 0,
          fps: st.frameRate || 0,
          state: t ? t.readyState : 'none',
          live: !!t && !t.muted,
        });
      }
      for (const v of viewers.values()) {
        const info = { vid: v.vid, nick: v.nick, conn: v.pc.connectionState, ice: v.pc.iceConnectionState, bytes: 0, pair: '', frames: 0, res: '', kbps: 0, fps: 0, sendParams: null, audioBytes: 0 };
        try {
          const rep = await v.pc.getStats();
          const pairs = [];
          rep.forEach((r) => {
            if (r.type === 'outbound-rtp' && r.kind === 'video') {
              info.bytes += r.bytesSent || 0;
              info.frames += r.framesSent || 0;
              info.res = (r.frameWidth || 0) + '×' + (r.frameHeight || 0);
              if (r.framesPerSecond != null) info.fps = Math.round(r.framesPerSecond);
            }
            if (r.type === 'outbound-rtp' && r.kind === 'audio') {
              info.audioBytes += r.bytesSent || 0;
            }
            if (r.type === 'candidate-pair' && r.state === 'succeeded') pairs.push(r);
          });
          const pair = pairs[pairs.length - 1];
          if (pair) {
            const l = rep.get(pair.localCandidateId);
            const r2 = rep.get(pair.remoteCandidateId);
            info.pair = (l ? l.candidateType : '?') + '/' + (r2 ? r2.candidateType : '?');
          }
          // Виртуальная сеть (Radmin/Hamachi/Tailscale/ZeroTier) = прямой путь без TURN.
          rep.forEach((r) => {
            if (r.type === 'local-candidate' && r.address) {
              const kind = SL.virtualNet ? SL.virtualNet(r.address) : '';
              if (kind) {
                info.virtual = kind;
                info.virtualAddr = r.address;
              }
            }
          });
        } catch {
          /* ignore */
        }
        try {
          const s = videoSenders(v.pc)[0];
          if (s) {
            const pr = s.getParameters();
            const e0 = pr.encodings && pr.encodings[0];
            info.sendParams = e0
              ? { maxBitrateKbps: Math.round((e0.maxBitrate || 0) / 1000), scale: e0.scaleResolutionDownBy || 1, maxFps: e0.maxFramerate || 0 }
              : null;
            const st = s.track && s.track.getSettings ? s.track.getSettings() : {};
            info.trackRes = (st.width || 0) + '×' + (st.height || 0);
          }
        } catch {
          /* ignore */
        }
        out.viewers.push(info);
      }
      return out;
    },

    /** Назначить роль участнику (только хост). */
    setRole(vid, role) {
      if (!vid || vid === selfId) return null;
      const next = role === 'mod' ? 'mod' : 'viewer';
      if (next === 'viewer') roles.delete(vid);
      else roles.set(vid, next);
      broadcastRoster(true);
      return next;
    },

    getRole(vid) {
      return vid === selfId ? 'host' : roles.get(vid) || 'viewer';
    },

    get roles() {
      const out = { [selfId]: 'host' };
      for (const [vid, role] of roles) out[vid] = role;
      return out;
    },

    /** Демонстрация от зрителя: захватываем экран и отдаём поток хосту. */
    async startGuestShare(opts = {}) {
      if (!SL.Viewer.active) throw new Error('ты не в комнате');
      const src = opts.source || null;
      const media = await captureScreen(src && src.id ? src.id : 'screen:0:0', false);
      const stream = new MediaStream(media.getVideoTracks());
      const pc = new RTCPeerConnection(SL.pcConfig());
      guestPc = pc;
      guestStream = stream;
      for (const track of stream.getTracks()) pc.addTrack(track, stream);
      if (SL.trickle) {
        SL.trickle(pc, (payload) => SL.Viewer.sendRaw({ t: 'guest-ice', ...payload }).catch(() => {}));
      }
      pc.onconnectionstatechange = () => {
        if (SL.log) SL.log('[guest] share state', pc.connectionState);
        if (pc.connectionState === 'failed') {
          SL.toast('Демонстрация не соединилась — нужен TURN или общая сеть', 'error', 6000);
        }
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await SL.waitIce(pc, 1200);
      await SL.Viewer.sendRaw({ t: 'guest-offer', sdp: pc.localDescription.sdp, nick: SL.displayName() });
      SL.toast('Демонстрация отправлена в комнату', 'ok', 3000);
      return { ok: true, tracks: stream.getTracks().length };
    },

    stopGuestShare() {
      if (guestPc) {
        try {
          guestPc.close();
        } catch {
          /* ignore */
        }
        guestPc = null;
      }
      if (guestStream) {
        for (const t of guestStream.getTracks()) {
          try {
            t.stop();
          } catch {
            /* ignore */
          }
        }
        guestStream = null;
      }
      try {
        SL.Viewer.sendRaw({ t: 'guest-stop' }).catch(() => {});
      } catch {
        /* ignore */
      }
    },

    get guestSharing() {
      return !!guestPc;
    },

    get channels() {
      return channels.slice();
    },

    async addChannel(id, name) {
      if (!id || !name || channels.some((c) => c.id === id)) return channels;
      channels.push({ id, name });
      broadcastRoster(true);
      return channels;
    },

    get signalState() {
      if (!signal) return { online: 0, total: 0, servers: [] };
      const servers = signal.serverStates ? signal.serverStates() : [];
      return { online: signal.onlineCount || 0, total: servers.length, servers };
    },
    get peerVersions() {
      return Array.from(peerVersions.entries()).map(([vid, ver]) => ({ vid, ver }));
    },
    get signalMode() {
      return signal ? signal.mode : 'off';
    },
    get signalOnline() {
      return !!(signal && signal.online);
    },
    get recording() {
      return !!recorder;
    },
    get recordingSeconds() {
      return recorder ? Math.round((Date.now() - recStartedAt) / 1000) : 0;
    },
    setOnChange(fn) {
      onChange = typeof fn === 'function' ? fn : () => {};
    },

    async start(opts = {}) {
      // Если комната с таким же кодом уже открыта — просто остаёмся в ней.
      const wanted = opts.code ? SL.normalizeCode(opts.code) : null;
      if (signal && wanted && code === wanted) {
        if (opts.roomName) roomName = String(opts.roomName).slice(0, 40);
        notify();
        return { code, codeText: SL.formatCode(code), reusable: true };
      }
      if (signal) this.stop();
      preset = SL.PRESETS[opts.preset] ? opts.preset : '1080p60';

      const voiceOnly = !!opts.voiceOnly;
      if (voiceOnly) {
        sources = [];
        stream = null;
      } else {
        sources = await buildSources(opts);
        stream = new MediaStream(sources.map((s) => s.track));
        startMeters();
      }
      notify();

      roomName = String(opts.roomName || '').slice(0, 40);
      const forced = opts.code ? SL.normalizeCode(opts.code) : '';
      code = forced.length === 8 ? forced : SL.makeCode();
      try {
        signal = await SL.Signal.open({
          code,
          role: 'host',
          password: (SL.settings && SL.settings.roomPassword) || '',
          onMessage: onSignal,
          onStatus: (state) => {
            if (state === 'error' && SL.App && SL.App.onSignalError) SL.App.onSignalError();
            notify();
          },
        });
        selfId = signal.selfId;
      } catch (err) {
        this.stop();
        throw new Error('нет связи с сервером сигнализации: ' + ((err && err.message) || err));
      }

      if (SL.log) SL.log('[host] start room', code, 'voiceOnly=' + (sources.length === 0), 'name=' + roomName);
      startStats();
      startAdaptive();

      SL.Voice.init({
        selfId,
        send: (m) => signal.send(m),
        onPeersChanged: () => notify(),
        onLevels: () => notify(),
      });
      broadcastRoster();

      try {
        window.sl.setShareState(sources.length > 0);
      } catch {
        /* ignore */
      }
      notify();
      return { code, codeText: SL.formatCode(code), voiceOnly: sources.length === 0 };
    },

    /** Включить микрофон в голосовом канале. */
    async enableMic(deviceId) {
      await SL.Voice.enableMic(deviceId);
      broadcastRoster(true);
      notify();
      return true;
    },

    toggleMic() {
      if (!SL.Voice.micOn) return this.enableMic();
      SL.Voice.setMuted(!SL.Voice.muted);
      broadcastRoster(true);
      notify();
      return SL.Voice.muted;
    },

    /** Сообщить всем своё состояние (микрофон / «не слышу») — только при изменении. */
    broadcastState() {
      if (!signal) return;
      const st = myState();
      const key = st.mic + '|' + st.deaf;
      if (key === lastSentState) return;
      lastSentState = key;
      const me = (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост';
      signal.send({ t: 'state', mic: st.mic, deaf: st.deaf, nick: me }).catch(() => {});
      broadcastRoster(true);
    },

    /** Начать демонстрацию в уже созданной комнате. */
    /** Отправить скриншот зрителям (через каналы управления). */
    sendShot(dataUrl) {
      let sent = 0;
      for (const v of viewers.values()) {
        if (!v.chan || v.chan.readyState !== 'open') continue;
        try {
          v.chan.send(JSON.stringify({ t: 'shot', data: dataUrl, nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост', at: Date.now() }));
          sent += 1;
        } catch {
          /* ignore */
        }
      }
      return sent;
    },

    /** Реакция (эмодзи), летит всем участникам. */
    async sendReaction(emoji) {
      if (!signal) return false;
      await signal.send({ t: 'reaction', emoji: String(emoji || '').slice(0, 4), nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост' });
      return true;
    },

    /** Текст в чат комнаты (идёт через сигнализацию, не через медиаканал). */
    async sendChat(text, channel) {
      if (!signal) return false;
      const clean = String(text || '').slice(0, 400).trim();
      if (!clean) return false;
      await signal.send({
        t: 'chat',
        ch: channel || 'general',
        text: clean,
        at: Date.now(),
        nick: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост',
      });
      return true;
    },

    /** Исключить участника из комнаты. */
    kick(vid) {
      if (!signal || !vid) return;
      const v = viewers.get(vid);
      if (v) {
        try {
          v.chan && v.chan.close();
        } catch {
          /* ignore */
        }
        try {
          v.pc.close();
        } catch {
          /* ignore */
        }
        viewers.delete(vid);
      }
      participants.delete(vid);
      signal.send({ t: 'kick', to: vid }).catch(() => {});
      broadcastRoster(true);
      notify();
    },

    async startSharing(opts = {}) {
      if (!signal) throw new Error('комната не создана');
      if (sources.length) return this.applySources(opts);

      sources = await buildSources({ ...opts, preset });
      stream = new MediaStream(sources.map((s) => s.track));
      startMeters();
      startStats();
      startAdaptive();

      // Слой рисования поверх демонстрации (виден зрителям через data-канал).
      if (SL.Ann) {
        SL.Ann.init({
          host: true,
          send: (payload) => {
            for (const v of viewers.values()) {
              if (v.chan && v.chan.readyState === 'open') {
                try {
                  v.chan.send(JSON.stringify(payload));
                } catch {
                  /* ignore */
                }
              }
            }
          },
        });
      }
      for (const p of participants.values()) await addViewer(p.vid, p.nick);
      if (hasRole('system') && SL.toast && !SL.__sysAudioHint) {
        SL.__sysAudioHint = true;
        SL.toast('Системный звук идёт в демонстрацию. Без наушников собеседник услышит сам себя', 'info', 6000);
      }
      try {
        await signal.send({ t: 'share-start', code, host: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост' });
      } catch {
        /* ignore */
      }
      try {
        window.sl.setShareState(true);
      } catch {
        /* ignore */
      }
      broadcastRoster();
      notify();
      return { code, codeText: SL.formatCode(code) };
    },

    /** Остановить демонстрацию, остаться в голосовой комнате. */
    async stopSharing() {
      if (!sources.length) return;
      for (const v of viewers.values()) {
        try {
          v.chan && v.chan.close();
        } catch {
          /* ignore */
        }
        try {
          v.pc.close();
        } catch {
          /* ignore */
        }
        try {
          await signal.send({ t: 'share-stop', to: v.vid });
        } catch {
          /* ignore */
        }
      }
      viewers.clear();
      if (recorder) this.stopRecording(true);
      stopAllSources();
      stopMeters();
      stopStats();
      stopAdaptive();
      try {
        window.sl.setShareState(false);
      } catch {
        /* ignore */
      }
      broadcastRoster();
      notify();
    },

    /** Добавить/убрать источник без полного перезапуска. */
    async applySources(opts = {}) {
      if (!signal) throw new Error('комната не создана');
      if (!sources.length) return this.startSharing(opts);
      let next;
      try {
        next = await buildSources({ ...opts, preset });
      } catch (err) {
        // старые источники не трогаем, комната продолжает работать
        if (SL.log) SL.log('[host] applySources: capture failed, keeping old sources', String((err && err.message) || err));
        throw err;
      }
      const sameShape =
        next.length === sources.length && next.every((s, i) => s.role === sources[i].role);

      const old = sources;
      sources = next;
      stream = new MediaStream(sources.map((s) => s.track));

      if (sameShape) {
        for (const v of viewers.values()) {
          const senders = v.pc.getSenders().filter((s) => s.track);
          let i = 0;
          for (const sender of senders) {
            const replacement = sources[i++] && sources[i - 1].track;
            if (replacement) {
              try {
                await sender.replaceTrack(replacement);
              } catch (err) {
                console.warn('[host] replaceTrack failed', err && err.message);
              }
            }
          }
          tuneWithRetry(v.pc);
        }
      } else {
        // Меняется состав дорожек (камера, второй экран): пересоздаём ТОЛЬКО видео-
        // соединения. Комнату и голос не трогаем, зрителей не выкидываем.
        for (const s of old) {
          try {
            s.track.stop();
          } catch {
            /* ignore */
          }
        }
        shareEpoch += 1;
        // 1) просим зрителей закрыть свои старые соединения (без bye!)
        try {
          await signal.send({ t: 'restart', epoch: shareEpoch });
        } catch {
          /* ignore */
        }
        // 2) закрываем наши
        for (const vid of Array.from(viewers.keys())) dropViewer(vid);
        // 3) даём зрителям время на закрытие, затем собираем заново
        await new Promise((r) => setTimeout(r, 400));
        startMeters();
        startStats();
        startAdaptive();
        for (const p of participants.values()) await addViewer(p.vid, p.nick);
        try {
          await signal.send({
            t: 'share-start',
            epoch: shareEpoch,
            code,
            host: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост',
          });
        } catch {
          /* ignore */
        }
        try {
          window.sl.setShareState(true);
        } catch {
          /* ignore */
        }
        broadcastRoster();
        notify();
        return { sameShape: false, count: sources.length };
      }

      for (const s of old) {
        if (!sources.some((n) => n.track === s.track)) {
          try {
            s.track.stop();
          } catch {
            /* ignore */
          }
        }
      }

      startMeters();
      notify();
      return { sameShape, count: sources.length };
    },

    stop() {
      if (SL.log) SL.log('[host] stop room', code);
      if (recorder) this.stopRecording(true);
      if (signal) {
        const dying = signal;
        try {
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
      stopAdaptive();
      stopMeters();
      stopAllSources();
      participants.clear();
      try {
        SL.Voice.stop();
      } catch {
        /* ignore */
      }

      code = null;
      selfId = null;
      try {
        window.sl.setShareState(false);
      } catch {
        /* ignore */
      }
      notify();
    },

    /* ── запись демонстрации ── */

    async toggleRecording() {
      if (recorder) return this.stopRecording();
      const main = sources.find((s) => s.role === 'screen') || sources.find((s) => s.role === 'camera');
      if (!main) throw new Error('нечего записывать');

      // Микшируем звук системы, голоса собеседников и свой микрофон в одну дорожку.
      const audioStreams = [];
      const sysAudio = sources.filter((s) => s.role === 'system').map((s) => s.track);
      if (sysAudio.length) audioStreams.push(new MediaStream(sysAudio));
      try {
        if (SL.Voice && SL.Voice.remoteStreams) audioStreams.push(...SL.Voice.remoteStreams());
        const local = SL.Voice && SL.Voice.localStream && SL.Voice.localStream();
        if (local) audioStreams.push(local);
      } catch {
        /* ignore */
      }

      let mixedAudio = null;
      try {
        if (audioStreams.length) {
          const ctx = new (window.AudioContext || window.webkitAudioContext)();
          const dest = ctx.createMediaStreamDestination();
          for (const stream of audioStreams) {
            const src = ctx.createMediaStreamSource(stream);
            src.connect(dest);
          }
          mixCtx = ctx;
          mixedAudio = dest.stream.getAudioTracks()[0];
        }
      } catch (err) {
        console.warn('[host] audio mix failed', err && err.message);
      }

      const audio = mixedAudio ? [mixedAudio] : sources.filter((s) => s.track.kind === 'audio').map((s) => s.track);
      const recStream = new MediaStream([main.track, ...audio]);
      recMime = pickRecMime();
      const options = { videoBitsPerSecond: Math.round(presetTargetMbps() * 1e6) };
      if (recMime) options.mimeType = recMime;
      recorder = new MediaRecorder(recStream, options);
      recChunks = [];
      recStartedAt = Date.now();
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) recChunks.push(e.data);
      };
      recorder.onstop = async () => {
        const blob = new Blob(recChunks, { type: recMime || 'video/webm' });
        recChunks = [];
        const buffer = await blob.arrayBuffer();
        const name = `ScreenLink-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.webm`;
        try {
          const res = await window.sl.saveRecording(name, new Uint8Array(buffer));
          if (res && res.path) SL.toast('Запись сохранена: ' + res.path, 'ok', 6000);
          else if (res && res.canceled) SL.toast('Сохранение записи отменено', 'info');
        } catch (err) {
          SL.toast('Не удалось сохранить запись: ' + (err.message || err), 'err', 6000);
        }
        notify();
      };
      recorder.start(1000);
      // Предупреждаем участников, что идёт запись.
      try {
        await signal.send({ t: 'rec', on: true, by: (SL.displayName ? SL.displayName() : SL.settings.nickname) || 'Хост' });
      } catch {
        /* ignore */
      }
      SL.toast('Запись: экран + системный звук + голос', 'ok', 2800);
      notify();
      return true;
    },

    stopRecording(silent) {
      if (!recorder) return;
      const rec = recorder;
      recorder = null;
      try {
        signal.send({ t: 'rec', on: false }).catch(() => {});
      } catch {
        /* ignore */
      }
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      if (mixCtx) {
        mixCtx.close().catch(() => {});
        mixCtx = null;
      }
      if (!silent) SL.toast('Запись остановлена, сохраняю…', 'info', 2500);
      notify();
    },
  };
})();
