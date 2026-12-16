'use strict';
/* Связка UI: главный экран, демонстрация, просмотр, настройки, обновления. */
(function () {
  const SL = window.SL;
  const $ = (s) => SL.$(s);

  let recTimer = null;
  let controlState = 'none';
  let chatLog = [];
  let chatRoom = '';
  let channelId = 'general';

  // Чат живёт в localStorage по коду комнаты: не стирается при выходе/возврате.
  const CHAT_KEY = 'screenlink.chat.v1';
  const CHAT_MAX = 1000;
  let chatStores = {};
  const loadChatStores = () => {
    try {
      chatStores = JSON.parse(localStorage.getItem(CHAT_KEY) || '{}') || {};
    } catch {
      chatStores = {};
    }
  };
  const saveChatStores = () => {
    try {
      localStorage.setItem(CHAT_KEY, JSON.stringify(chatStores));
      return true;
    } catch {
      // Переполнение: сохраняем без картинок.
      try {
        const slim = {};
        for (const [code, list] of Object.entries(chatStores)) {
          slim[code] = list.map((m) => (m.image ? { ...m, image: '', text: m.text || '[скриншот]' } : m));
        }
        localStorage.setItem(CHAT_KEY, JSON.stringify(slim));
        return true;
      } catch {
        return false;
      }
    }
  };
  loadChatStores();
  let knownPeers = new Map(); // vid -> nick, для уведомлений о входе/выходе
  let pttHeld = false;
  let reactionsSeen = 0;
  let autoApprove = false;
  let roomStartedAt = 0;
  let timerLoop = null;

  async function grabFrame(media) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = media;
    try {
      await video.play();
    } catch {
      /* автоплей без жеста может не сработать */
    }
    await new Promise((r) => setTimeout(r, 900));
    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let mean = 0;
    let colors = 0;
    try {
      ctx.drawImage(video, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      const step = 4 * 97;
      let sum = 0;
      let n = 0;
      const seen = new Set();
      for (let i = 0; i < data.length; i += step) {
        sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
        n++;
        seen.add(((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3));
      }
      mean = n ? +(sum / n).toFixed(2) : 0;
      colors = seen.size;
    } catch (err) {
      console.warn('frame grab failed', err);
    }
    video.pause();
    video.srcObject = null;
    return { width: w, height: h, mean, colors };
  }

  async function rtcProbe(media) {
    const pc = new RTCPeerConnection(SL.pcConfig());
    try {
      for (const track of media.getTracks()) pc.addTrack(track, media);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await SL.waitIce(pc, 4000);
      const sdp = (pc.localDescription && pc.localDescription.sdp) || '';
      const packed = await SL.packMessage({ sdp });
      const types = {};
      for (const line of sdp.split('\r\n')) {
        const m = line.match(/^a=candidate:.* typ (\w+)/);
        if (m) types[m[1]] = (types[m[1]] || 0) + 1;
      }
      return { sdpLen: sdp.length, packedLen: packed.length, candidates: types };
    } catch (err) {
      return { error: String((err && err.message) || err) };
    } finally {
      pc.close();
    }
  }

  window.__slErrors = [];
  window.addEventListener('error', (e) => {
    window.__slErrors.push(String((e && e.message) || e));
  });
  window.addEventListener('unhandledrejection', (e) => {
    window.__slErrors.push('promise: ' + String((e && e.reason && e.reason.message) || (e && e.reason) || e));
  });

  const App = (SL.App = {
    get channel() {
      return channelId;
    },
    set channel(v) {
      channelId = String(v || 'general');
    },

    levels: { system: 0, mic: 0 },

    async init() {
      try {
        SL.info = await window.sl.info();
      } catch {
        /* defaults */
      }
      const ver = $('#app-version');
      if (ver) ver.textContent = 'v' + (SL.info.version || '1.1.0');
      await SL.loadSettings();
      const signalOverride = new URLSearchParams(location.search).get('signal');
      if (signalOverride) {
        SL.settings.signaling = { ...(SL.settings.signaling || {}), server: signalOverride };
      }

      SL.Player.init();
      SL.Picker.init();
      this.wireHome();
      this.wireShare();
      this.wireWatch();
      this.wireSettings();
      this.wireUpdates();
      this.wireRoomControls();

      SL.Host.setOnChange(() => this.renderHost());
      SL.Viewer.setControlHooks({
        onState: (state) => this.renderControlState(state),
      });

      await SL.ensureProfile();
      window.sl && SL.Viewer.setControlHooks && null;
      this.applyAudioDevices();
      if (SL.Noise && SL.settings.micGain) SL.Noise.setGain(SL.settings.micGain);
      // Масштаб интерфейса (для 4K/маленьких экранов).
      const scale = Number(SL.settings.uiScale) || 1;
      if (window.sl && window.sl.setZoom) window.sl.setZoom(scale);
      // Приём личных сообщений (друзья).
      SL.Friends.start((msg) => this.onDm(msg)).catch(() => {});
      // Ключи Cloudflare TURN живут 24 часа — обновляем заранее.
      this.refreshTurn(false).catch(() => {});
      this.renderProfile();
      this.renderMyRooms();
      this.renderRecentRooms();

      this.renderPresetLabels();
      this.showJoin();
      SL.showScreen('home');
      this.renderControlState('none');
      this.startRecordTimer();

      this.wireHotkeys();
      this.startRoomTimer();

      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (SL.Picker.isOpen()) {
          SL.Picker.close();
          return;
        }
        for (const id of ['#modal-settings', '#modal-qr']) {
          const m = $(id);
          if (m && !m.hidden) {
            m.hidden = true;
            return;
          }
        }
        if (window.__slFullscreen) {
          window.__slFullscreen = false;
          window.sl.setFullScreen(false);
        }
      });

      // Ссылка screenlink://join/CODE и «Смотреть в новом окне».
      window.sl.onDeepLink((code) => this.joinCode(code));
      const params = new URLSearchParams(location.search);
      const join = params.get('join');
      if (join) this.joinCode(join);

      window.sl.onTrayCommand((cmd) => {
        if (cmd === 'stop-share') {
          SL.Host.stop();
          this.go('home');
          SL.toast('Демонстрация остановлена из трея', 'info', 2600);
        }
        if (cmd === 'quit') {
          SL.Host.stop();
          SL.Viewer.leave();
        }
      });
    },

    startRoomTimer() {
      if (timerLoop) clearInterval(timerLoop);
      timerLoop = setInterval(() => {
        const inRoom = !!(SL.Host.code || SL.Viewer.active);
        if (inRoom && !roomStartedAt) roomStartedAt = Date.now();
        if (!inRoom) roomStartedAt = 0;
        const text = roomStartedAt
          ? `${Math.floor((Date.now() - roomStartedAt) / 60000)}:${String(Math.floor(((Date.now() - roomStartedAt) % 60000) / 1000)).padStart(2, '0')}`
          : '0:00';
        for (const id of ['#room-timer', '#watch-timer']) {
          const el = $(id);
          if (el) el.textContent = text;
        }
      }, 1000);
    },

    /** Панель управления внизу комнаты (как в Discord). */
    wireRoomControls() {
      const isOwner = () => SL.Host.voiceOnly || SL.Host.sharing;
      const bind = (id, fn) => {
        const el = $(id);
        if (el) el.addEventListener('click', fn);
      };

      bind('#ctl-screen', () => SL.Picker.open('new'));
      bind('#ctl-camera', () => SL.Picker.openCamera('new'));
      bind('#ctl-mic', () => this.toggleMic());
      bind('#ctl-sound', () => this.toggleMasterMute());
      bind('#ctl-stop-demo', () => this.stopDemo());
      bind('#ctl-leave', () => this.leaveRoom());
      bind('#ctl-mic-watch', () => this.toggleMic());
      bind('#ctl-sound-watch', () => this.toggleMasterMute());
      bind('#ctl-fullscreen-watch', () => {
        window.__slFullscreen = true;
        window.sl.setFullScreen(true);
      });
      bind('#ctl-leave-watch', () => this.leaveRoom());

      const toggleChat = (roomId) => {
        const room = $(roomId);
        if (room) room.classList.toggle('no-chat');
      };
      bind('#ctl-chat', () => toggleChat('#share-room'));
      bind('#ctl-chat-watch', () => toggleChat('#watch-room'));

      const invite = async () => {
        const code = this.currentCode();
        if (!code) return;
        await window.sl.copyText('screenlink://join/' + SL.normalizeCode(code));
        SL.toast('Ссылка-приглашение скопирована', 'ok', 2600);
      };
      bind('#btn-invite', invite);
      bind('#btn-invite-watch', invite);
    },

    wireHotkeys() {
      const typing = (e) => {
        const el = e.target;
        return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
      };

      document.addEventListener('keydown', (e) => {
        if (typing(e)) return;
        const inRoom = !!(SL.Host.code || SL.Viewer.active);
        if (!inRoom) return;

        const hk = SL.settings.hotkeys || {};
        const hit = (combo, def) => {
          const c = combo && combo.code ? combo : def;
          return (
            e.code === c.code &&
            !!e.ctrlKey === !!c.ctrl &&
            !!e.shiftKey === !!c.shift &&
            !!e.altKey === !!c.alt
          );
        };
        if (hit(hk.mic, { code: 'KeyM', ctrl: true, shift: true })) {
          e.preventDefault();
          this.toggleMic();
          return;
        }
        if (hit(hk.sound, { code: 'KeyD', ctrl: true, shift: true })) {
          e.preventDefault();
          this.toggleMasterMute();
          return;
        }
        // Push-to-talk: удерживаем клавишу — говорим.
        const pttCombo = (SL.settings.hotkeys && SL.settings.hotkeys.ptt) || { code: 'KeyV', ctrl: false, shift: false, alt: false };
        if (
          SL.settings.pttEnabled !== false &&
          e.code === pttCombo.code &&
          !e.repeat &&
          !!e.ctrlKey === !!pttCombo.ctrl &&
          !!e.altKey === !!pttCombo.alt &&
          !!e.shiftKey === !!pttCombo.shift &&
          !e.metaKey
        ) {
          const micOn = SL.Voice && SL.Voice.micOn;
          if (!micOn) return;
          e.preventDefault();
          pttHeld = true;
          SL.Voice.setMuted(false);
          this.renderMicButtons(SL.Host.voiceOnly || SL.Host.sharing);
          this.renderParticipants();
        }
      });

      document.addEventListener('keyup', (e) => {
        const pttComboUp = (SL.settings.hotkeys && SL.settings.hotkeys.ptt) || { code: 'KeyV' };
        if (!pttHeld || e.code !== pttComboUp.code) return;
        pttHeld = false;
        if (SL.Voice && SL.Voice.micOn) {
          SL.Voice.setMuted(true);
          this.renderMicButtons(SL.Host.voiceOnly || SL.Host.sharing);
          this.renderParticipants();
        }
      });
    },

    go(name) {
      SL.showScreen(name);
      if (name === 'home') this.renderPresetLabels();
      if (name === 'watch' && !SL.Viewer.active) this.showJoin();
    },

    renderPresetLabels() {
      const P = SL.PRESETS[SL.settings.preset] || SL.PRESETS['1080p60'];
      const el = $('#home-preset');
      if (el) el.textContent = P.short;
      const audio = $('#home-audio');
      if (audio) {
        audio.textContent =
          SL.info.audioLoopback === false ? 'нет (не Windows)' : SL.settings.shareAudio ? 'системный' : 'выключен';
      }
    },

    setAudioLevel(kind, level) {
      this.levels[kind] = level;
      const meter = kind === 'mic' ? $('#mic-meter') : $('#audio-meter');
      if (meter) meter.style.width = Math.round(Math.max(0.01, level) * 100) + '%';
    },

    /* ── главный экран ── */

    wireHome() {
      $('#btn-share').addEventListener('click', () => SL.Picker.open('new'));
      $('#btn-watch').addEventListener('click', () => this.go('watch'));
      $('#btn-voice').addEventListener('click', () => this.createVoiceRoom());
      $('#btn-new-room').addEventListener('click', () => this.openRoomModal());
      this.on('#btn-open-room', 'click', async () => {
        await SL.saveSettings({ roomPassword: '', requireApproval: false });
        this.renderRoomProtection();
        SL.toast('Доступ открыт: хватит только кода', 'ok', 3200);
      });

      const banner = $('#home-room-banner');
      if (banner) {
        $('#home-room-back').addEventListener('click', () => this.go('share'));
        $('#home-room-invite').addEventListener('click', () => this.openQr());
        $('#home-room-leave').addEventListener('click', () => this.leaveRoom());
        $('#home-room-share').addEventListener('click', () => {
          this.go('share');
          SL.Picker.open('new');
        });
        $('#home-room-invite').addEventListener('click', () => this.openQr());
      }
      $('#btn-room-create').addEventListener('click', () => this.createRoomFromModal());
      $('#modal-room').addEventListener('click', (e) => {
        if (e.target === $('#modal-room') || e.target.closest('[data-close]')) $('#modal-room').hidden = true;
      });
      $('#btn-profile-save').addEventListener('click', () => this.saveProfile());
      $('#btn-profile-edit').addEventListener('click', () => {
        const chip = $('#profile-chip');
        const setup = $('#profile-setup');
        if (setup) setup.hidden = false;
        if (chip) chip.hidden = true;
        const input = $('#profile-input');
        if (input) {
          input.value = SL.displayName();
          input.focus();
        }
      });
    },

    /** Код текущей комнаты (хост или зритель). */
    currentCode() {
      if (SL.Host.code) return SL.Host.code;
      return SL.Viewer.code || '';
    },

    /** Универсальный выход из комнаты. */
    leaveRoom() {
      if (SL.Host.code) SL.Host.stop();
      if (SL.Viewer.active) SL.Viewer.leave();
      SL.Player.clear();
      knownPeers = new Map();
      this._autoMicDone = false;
      this._reconnecting = false;
      this.renderChat();
      const voice = $('#voice-room');
      if (voice) voice.hidden = true;
      this.renderRoomChrome();
      this.go('home');
    },

    /** Баннер на главном экране: «ты в комнате» + код + приглашение. */
    renderRoomBanner() {
      const banner = $('#home-room-banner');
      if (!banner) return;
      const inRoom = !!(SL.Host.code || SL.Viewer.active);
      banner.hidden = !inRoom;
      if (!inRoom) return;
      const isOwner = !!SL.Host.code;
      const name = (isOwner ? SL.Host.roomName : SL.Viewer.roomName) || (isOwner ? 'Комната' : 'Голосовая комната');
      const code = this.currentCode();
      const title = $('#home-room-title');
      const codeEl = $('#home-room-code');
      if (title) title.textContent = 'Ты в комнате «' + name + '»';
      if (codeEl) codeEl.textContent = code ? SL.formatCode(code) : '';
      const shareBtn = $('#home-room-share');
      if (shareBtn) shareBtn.hidden = !isOwner;
    },

    /** Шапка: код комнаты и кнопка «Выйти» — видны в любом режиме комнаты. */
    renderRoomProtection() {
      const box = $('#room-protect');
      if (!box) return;
      const host = SL.Host;
      const locked = !!SL.settings.roomPassword || !!SL.settings.requireApproval;
      box.hidden = !host.code;
      box.classList.toggle('is-locked', locked);
      const text = $('#room-protect-text');
      if (text) {
        text.textContent = locked
          ? (SL.settings.roomPassword ? 'Комната с паролем' : '') +
            (SL.settings.roomPassword && SL.settings.requireApproval ? ' + зал ожидания' : '') +
            (!SL.settings.roomPassword && SL.settings.requireApproval ? 'Зал ожидания' : '')
          : 'Открыта для всех';
      }
      const btn = $('#btn-open-room');
      if (btn) btn.hidden = !locked;
    },

    renderRoomChrome() {
      const inRoom = !!(SL.Host.code || SL.Viewer.active);
      this.renderRoomBanner();
      this.renderRoomProtection();
      const hint = $('#hotkey-hint');
      if (hint) hint.hidden = !inRoom;
      const exit = $('#btn-room-exit');
      const badge = $('#room-badge');
      if (exit) exit.hidden = !inRoom;
      if (badge) {
        badge.hidden = !inRoom;
        badge.textContent = inRoom ? 'комната ' + SL.formatCode(this.currentCode()) : '';
      }
      const codeEl = $('#voice-code');
      if (codeEl) codeEl.textContent = this.currentCode() ? SL.formatCode(this.currentCode()) : '····-····';
      this.renderRail();
      this.renderChannels();
      this.syncChannelState();
      this.loadRoomChat();
      if (inRoom) this.autoEnableMic();
    },

    /** Активность голосового канала в списке каналов. */
    /** Список текстовых каналов комнаты. */
    getChannels() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing || !!SL.Host.code;
      const list = isOwner ? SL.Host.channels : SL.Viewer.channels;
      return Array.isArray(list) && list.length ? list : [{ id: 'general', name: 'чат' }];
    },

    renderChannels() {
      const list = this.getChannels();
      if (!list.some((c) => c.id === this.channel)) this.channel = list[0].id;
      for (const boxId of ['#chan-list', '#chan-list-watch']) {
        const box = $(boxId);
        if (!box) continue;
        box.textContent = '';
        for (const ch of list) {
          const btn = document.createElement('button');
          btn.className = 'chan' + (ch.id === this.channel ? ' is-active' : '');
          btn.innerHTML = '<span class="chan-ico">#</span><span class="chan-name"></span>';
          btn.querySelector('.chan-name').textContent = ch.name;
          btn.onclick = () => this.setChannel(ch.id);
          box.appendChild(btn);
        }
      }
    },

    setChannel(id) {
      if (!id || id === this.channel) return;
      this.channel = id;
      chatRoom = '';
      this.loadRoomChat();
      this.renderChannels();
    },

    /** Создать текстовый канал (хост создаёт, зритель просит хоста). */
    async createChannel(name) {
      const clean = String(name || '').trim().slice(0, 24);
      if (!clean) return;
      const id = 'c' + Math.random().toString(36).slice(2, 7);
      const isOwner = !!(SL.Host.code || SL.Host.voiceOnly || SL.Host.sharing);
      if (isOwner) await SL.Host.addChannel(id, clean);
      else if (SL.Viewer.addChannel) await SL.Viewer.addChannel(id, clean);
      this.channel = id;
      this.renderChannels();
    },

    /** Предупреждение про эхо: голос и захват на одном устройстве. */
    checkEchoRisk() {
      if (this.echoHintShown) return;
      const sinks = SL.settings.outputDeviceIds || [];
      const sharingWithSound = !!(SL.Host.code || SL.Host.sharing) && (SL.Host.sources || []).some((s) => s.role === 'system');
      if (sinks.length || !sharingWithSound) return;
      this.echoHintShown = true;
      SL.toast(
        'Голос играет на устройстве по умолчанию, а оно же захватывается — собеседник услышит сам себя. Выбери для голоса наушники в настройках',
        'warn',
        9000,
      );
    },

    /** Включить микрофон при входе в комнату (если так настроено). */
    async autoEnableMic() {
      if (SL.settings.autoMic === false) return;
      if (this._autoMicDone) return;
      if (!SL.Voice || SL.Voice.micOn) return;
      this._autoMicDone = true;
      try {
        const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
        if (!isOwner && !SL.Viewer.active) return;
        if (isOwner) await SL.Host.enableMic(SL.settings.micDeviceId || undefined);
        else await SL.Viewer.enableMic(SL.settings.micDeviceId || undefined);
        if (SL.log) SL.log('[app] microphone auto-enabled');
      } catch (err) {
        if (SL.log) SL.log('[app] auto mic failed', String((err && err.message) || err));
      }
    },

    syncChannelState() {
      const micOn = !!(SL.Voice && SL.Voice.micOn && !SL.Voice.muted);
      for (const id of ['#chan-voice', '#chan-voice-watch']) {
        const el = $(id);
        if (!el) continue;
        el.classList.toggle('is-active', micOn);
        const name = el.querySelector('.chan-name');
        if (name) name.textContent = micOn ? 'Голосовая комната · в эфире' : 'Голосовая комната';
      }
    },

    /** «Выключить звук»: не слышу никого и меня не слышно. */
    toggleMasterMute() {
      const next = !(SL.Voice && SL.Voice.masterMuted);
      if (SL.Voice) SL.Voice.setMasterMute(next);
      if (SL.Voice && SL.Voice.micOn) SL.Voice.setMuted(next);
      SL.Player.setMuted(next);
      for (const id of ['#btn-master-mute', '#btn-voice-master']) {
        const btn = $(id);
        if (!btn) continue;
        btn.textContent = next ? 'Включить звук' : 'Выключить звук';
        btn.classList.toggle('is-mic-muted', next);
      }
      SL.toast(next ? 'Звук выключен: ты никого не слышишь и тебя не слышно' : 'Звук включён', 'info', 3000);
      this.broadcastMyState();
    },

    async createVoiceRoom() {
      try {
        await SL.Host.start({ voiceOnly: true, preset: SL.settings.preset });
        this.go('share');
        this.renderRoomChrome();
        this.renderHost();
        this.renderParticipants();
        SL.toast('Голосовая комната создана — отправь код друзьям', 'ok', 4200);
      } catch (err) {
        SL.toast('Не удалось создать комнату: ' + ((err && err.message) || err), 'err', 6000);
        if (!SL.Host.code) this.go('home');
      }
    },

    captureFrame() {
      const video = (SL.Host.code ? $('#host-preview') : $('#remote-video')) || $('#remote-video');
      if (!video || !video.videoWidth) return null;
      const maxW = 1280;
      const scale = Math.min(1, maxW / video.videoWidth);
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      try {
        canvas.getContext('2d').drawImage(video, 0, 0, w, h);
        return canvas.toDataURL('image/jpeg', 0.7);
      } catch {
        return null;
      }
    },

    async sendShot() {
      const data = this.captureFrame();
      if (!data) {
        SL.toast('Нечего снимать: нет картинки', 'warn', 2600);
        return;
      }
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      if (isOwner) SL.Host.sendShot(data);
      else SL.Viewer.sendShot(data);
      this.onShot({ nick: SL.settings.nickname || (isOwner ? 'Хост' : 'Гость'), data });
      SL.toast('Скриншот отправлен в чат', 'ok', 2200);
    },

    onShot(msg) {
      if (!msg || !msg.data) return;
      this.pushChat({ nick: msg.nick || 'Гость', image: msg.data, at: Date.now() }, msg.ch);
    },

    broadcastMyState() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      try {
        if (isOwner) SL.Host.broadcastState();
        else if (SL.Viewer.active) SL.Viewer.broadcastState();
      } catch {
        /* ignore */
      }
    },

    /** Соединение с комнатой пропало — пробуем вернуться сами (аккуратно). */
    onViewerLost() {
      // Не дёргаем переподключение, если только что вошли, уже переподключаемся
      // или комната не активна. Иначе получается шторм join/bye.
      // По умолчанию выключено: автоматический re-join давал шторм join/bye,
      // пока не подтверждено, что именно обрывается. Включается в настройках.
      if (SL.settings.autoReconnect !== true) return;
      if (!SL.Viewer.active || this._reconnecting) return;
      if (this._joinedAt && Date.now() - this._joinedAt < 10000) return;
      const code = SL.Viewer.code || this.currentCode();
      if (!code) return;
      this._reconnecting = true;
      const delays = [4000, 8000, 15000, 25000];
      let attempt = 0;
      const tryJoin = async () => {
        attempt += 1;
        if (!this._reconnecting) return;
        SL.toast('Связь пропала — переподключаюсь (' + attempt + '/' + delays.length + ')…', 'info', 3000);
        try {
          await SL.Viewer.join(code, SL.displayName());
          this._joinedAt = Date.now();
          await new Promise((r) => setTimeout(r, 2000));
          if (SL.Viewer.active) {
            this._reconnecting = false;
            SL.toast('Снова в комнате', 'ok', 3000);
            return;
          }
        } catch (err) {
          if (SL.log) SL.log('[app] reconnect failed', String((err && err.message) || err));
        }
        if (attempt < delays.length) setTimeout(tryJoin, delays[attempt - 1]);
        else {
          this._reconnecting = false;
          SL.toast('Не удалось вернуться в комнату — зайди по коду заново', 'error', 6000);
        }
      };
      setTimeout(tryJoin, delays[0]);
    },

    async sendChat(text, which) {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      const clean = String(text || '').trim();
      if (!clean) return;
      try {
        const ok = isOwner ? await SL.Host.sendChat(clean) : await SL.Viewer.sendChat(clean);
        if (ok === false) {
          SL.toast('Чат недоступен: комната не открыта или нет связи с сервером', 'err', 5000);
          return;
        }
      } catch (err) {
        SL.toast('Сообщение не отправлено: ' + ((err && err.message) || err), 'err', 5000);
        return;
      }
      // Показываем своё сообщение сразу, не дожидаясь возврата с сервера.
      this.onChat({ from: this.localId(), nick: SL.displayName(), text: clean, local: true });
      const input = which === 'watch' ? $('#chat-input-watch') : $('#chat-input');
      if (input) input.value = '';
    },

    async sendReaction(emoji) {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      try {
        if (isOwner) await SL.Host.sendReaction(emoji);
        else await SL.Viewer.sendReaction(emoji);
      } catch {
        /* ignore */
      }
      this.floatReaction(emoji, 'Ты');
    },

    onReaction(msg) {
      this.floatReaction(String(msg.emoji || '👍'), msg.nick || 'Гость');
    },

    floatReaction(emoji, nick) {
      reactionsSeen += 1;
      const stage = SL.currentScreen === 'share' ? $('.room-stage') : $('.room-stage');
      if (!stage) return;
      const el = document.createElement('div');
      el.className = 'reaction-float';
      el.textContent = emoji;
      el.style.left = 10 + Math.random() * 80 + '%';
      el.title = nick;
      stage.appendChild(el);
      setTimeout(() => el.remove(), 2600);
    },

    onChat(msg) {
      if (msg.local) {
        // уже добавлено локально
      }
      if (msg.from === this.localId() && !msg.local) return;
      const roster = (SL.Host.code ? SL.Host.participants : SL.Viewer.participants) || [];
      const person = roster.find((p) => p.vid === msg.from);
      const nick = (person && person.nick) || msg.nick || 'Гость';
      chatLog.push({ nick, text: String(msg.text || '').slice(0, 400), at: Date.now() });
      if (chatLog.length > 100) chatLog.shift();
      this.renderChat();
    },

    /** Добавить сообщение и сохранить историю этой комнаты. */
    /** Уведомление в системе (не спамим чаще раза в 5 секунд). */
    trayNotify(title, body) {
      try {
        if (document.hasFocus()) return;
        const now = Date.now();
        if (this._lastNotifyAt && now - this._lastNotifyAt < 5000) return;
        this._lastNotifyAt = now;
        if (window.sl && window.sl.notify) window.sl.notify(title, String(body || '').slice(0, 120));
      } catch {
        /* ignore */
      }
    },

    /** Уведомление участникам о записи (приходит от хоста). */
    onRecordNotice(on, by) {
      const badge = $('#rec-badge');
      if (badge) {
        badge.hidden = !on;
        const t = $('#rec-timer');
        if (t && on) t.textContent = 'REC';
      }
      if (on) SL.toast((by || 'Хост') + ' начал(а) запись комнаты', 'info', 5000);
    },

    /** Диагностика голоса: ICE, байты, устройства. */
    async showVoiceDiag(onViewer) {
      const box = onViewer ? $('#voice-diag-viewer') : $('#voice-diag');
      if (!box) return;
      if (!SL.Voice || !SL.Voice.diag) {
        box.hidden = false;
        box.textContent = 'Голосовой модуль не запущен';
        return;
      }
      const d = await SL.Voice.diag();
      const lines = [];
      lines.push('микрофон: ' + (d.mic ? 'включён' : 'ВЫКЛЮЧЕН') + ' · mute=' + d.muted + ' · тишина=' + d.masterMuted);
      lines.push('динамики: ' + (d.sinks.length ? d.sinks.join(', ') : 'по умолчанию'));
      if (!d.peers.length) lines.push('собеседников в голосе нет');
      for (const p of d.peers) {
        lines.push('');
        lines.push('собеседник ' + p.vid);
        lines.push('  соединение: ' + p.conn + ' / ' + p.ice + (p.conn !== 'connected' ? '  ⚠' : ''));
        lines.push('  пара: ' + (p.pair || '—') + (p.relay ? ' (через relay)' : ''));
        lines.push('  пришло: ' + p.bytesIn + ' Б · ушло: ' + p.bytesOut + ' Б');
        lines.push('  плеер: ' + (p.audioEl ? 'есть' : 'НЕТ') + ' · громкость ' + p.volume + ' · mute=' + p.muted);
      }
      box.hidden = false;
      box.textContent = lines.join('\n');
      if (SL.log) SL.log('[voice] diag', JSON.stringify({ mic: d.mic, peers: d.peers }));
      return d;
    },

    /** Диагностика демонстрации: источник, разрешение, битрейт, звук, зрители. */
    async showShareDiag(onViewer) {
      const box = onViewer ? $('#share-diag-viewer') : $('#share-diag');
      if (!box) return;
      const lines = [];
      try {
        if (onViewer) {
          const st = SL.Viewer.stats ? SL.Viewer.stats() : null;
          lines.push('экран: ' + ($('#player') && !$('#player').hidden ? 'показывается' : 'ещё не пришёл'));
          if (st) {
            lines.push('кадр: ' + (st.width || 0) + '×' + (st.height || 0) + ' · ' + (st.fps || 0) + ' fps · ' + (st.kbps || 0) + ' кбит/с');
            lines.push('соединение: ' + (st.connectionState || '?') + ' · получено ' + (st.bytes || 0) + ' Б');
          }
        } else if (SL.Host.shareDiag) {
          const d = await SL.Host.shareDiag();
          lines.push('источники: ' + d.sources.length);
          for (const s of d.sources) {
            lines.push('  ' + s.role + ': ' + s.label + ' · ' + s.trackW + '×' + s.trackH + ' · ' + Math.round(s.fps) + ' fps · ' + s.state);
          }
          lines.push('');
          lines.push('зрители: ' + d.viewers.length);
          for (const v of d.viewers) {
            lines.push('  ' + v.nick + ' (' + v.vid + ')');
            lines.push('    соединение: ' + v.conn + ' / ' + v.ice + (v.conn !== 'connected' ? '  ⚠' : ''));
            lines.push('    пара: ' + (v.pair || '—') + ' · кадр ' + (v.res || '—') + ' · кадров ' + v.frames + (v.fps ? ' · ' + v.fps + ' fps' : ''));
            lines.push('    отправлено: ' + Math.round(v.bytes / 1024) + ' КБ');
            if (v.trackRes) lines.push('    источник: ' + v.trackRes + (v.sendParams ? ' → ' + v.sendParams.maxBitrateKbps + ' кбит/с, масштаб ' + v.sendParams.scale + ', макс ' + v.sendParams.maxFps + ' fps' : ''));
            lines.push('    звук отправлено: ' + Math.round((v.audioBytes || 0) / 1024) + ' КБ');
          }
        } else {
          lines.push('демонстрация не идёт');
        }
      } catch (err) {
        lines.push('ошибка диагностики: ' + ((err && err.message) || err));
      }
      box.hidden = false;
      box.textContent = lines.join('\n');
      if (SL.log) SL.log('[share] diag', lines.join(' | '));
    },

    /** Мастер сети: пошаговая проверка сигнализации, ICE и TURN. */
    openNetWizard() {
      const modal = $('#modal-net');
      if (!modal) return;
      modal.hidden = false;
      const log = $('#net-log');
      if (log && !log.dataset.done) log.textContent = 'Нажми «Проверить сеть»';
    },

    async runNetWizard() {
      const log = $('#net-log');
      const lines = [];
      const out = (s) => {
        lines.push(s);
        if (log) log.textContent = lines.join('\n');
        if (SL.log) SL.log('[net] ' + s);
      };
      out('Шаг 1. Серверы сигнализации');
      try {
        const owner = SL.Host.voiceOnly || SL.Host.sharing;
        const st = owner ? SL.Host.signalState : SL.Viewer.signalState;
        out('  на связи: ' + (st.online || 0) + ' из ' + (st.total || 0) + ((st.online || 0) > 0 ? '  ✓' : '  ✗'));
      } catch {
        out('  не удалось получить состояние');
      }
      out('Шаг 2. Локальные адреса (ICE)');
      try {
        const types = {};
        const virtual = new Set();
        await new Promise(async (resolve) => {
          const pc = new RTCPeerConnection(SL.pcConfig());
          pc.createDataChannel('x');
          pc.onicecandidate = (e) => {
            if (!e.candidate) return;
            const m = / typ (host|srflx|prflx|relay)/.exec(e.candidate.candidate || '');
            if (m) types[m[1]] = (types[m[1]] || 0) + 1;
            const addr = (e.candidate.candidate || '').split(' ')[4] || '';
            const vn = SL.virtualNet ? SL.virtualNet(addr) : '';
            if (vn) virtual.add(vn + ' ' + addr);
          };
          try {
            await pc.setLocalDescription(await pc.createOffer());
          } catch {
            /* ignore */
          }
          setTimeout(() => {
            try {
              pc.close();
            } catch {
              /* ignore */
            }
            resolve();
          }, 6000);
        });
        out('  host: ' + (types.host || 0) + ' · srflx: ' + (types.srflx || 0) + ' · relay: ' + (types.relay || 0));
        out(virtual.size ? '  виртуальная сеть: ' + [...virtual].join(', ') + '  ✓' : '  виртуальных сетей не найдено (Radmin/Tailscale не запущены)');
      } catch (err) {
        out('  ошибка: ' + ((err && err.message) || err));
      }
      out('Шаг 3. TURN');
      try {
        const r = await this.checkTurn();
        out('  ' + (r && r.ok ? 'relay-кандидаты есть ✓' : 'TURN не работает (' + ((r && r.reason) || 'нет') + ')'));
      } catch (err) {
        out('  ошибка: ' + ((err && err.message) || err));
      }
      if (log) log.dataset.done = '1';
      return lines.join('\n');
    },

    /** Друзья и личные сообщения. */
    async openFriends() {
      const modal = $('#modal-friends');
      if (!modal) return;
      modal.hidden = false;
      const code = await SL.Friends.ensureCode();
      const myCode = $('#my-friend-code');
      if (myCode) myCode.textContent = code;
      await SL.Friends.start((msg) => {
        this.onDm(msg);
      });
      this.renderFriends();
    },

    renderFriends() {
      const list = SL.Friends.list();
      const box = $('#friends-items');
      if (!box) return;
      box.textContent = '';
      if (!list.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'Пока никого — добавь друга по коду';
        box.appendChild(li);
        return;
      }
      for (const f of list) {
        const li = document.createElement('li');
        li.className = 'friend-item' + (this.dmWith === f.code ? ' is-active' : '');
        li.textContent = f.nick;
        const un = SL.Friends.unread(f.code);
        if (un) {
          const b = document.createElement('span');
          b.className = 'friend-badge';
          b.textContent = String(un);
          li.appendChild(b);
        }
        li.onclick = () => this.openDm(f.code);
        box.appendChild(li);
      }
    },

    openDm(code) {
      this.dmWith = code;
      const friend = SL.Friends.list().find((f) => f.code === code);
      const head = $('#dm-head');
      if (head) head.textContent = (friend && friend.nick) || code;
      SL.Friends.clearUnread(code);
      const input = $('#dm-input');
      const send = $('#dm-send');
      if (input) {
        input.disabled = false;
        input.value = '';
        input.focus();
      }
      if (send) send.disabled = false;
      this.renderDm();
      this.renderFriends();
    },

    renderDm() {
      const box = $('#dm-list');
      if (!box || !this.dmWith) return;
      const list = SL.Friends.history(this.dmWith);
      box.textContent = '';
      if (!list.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'Сообщений пока нет';
        box.appendChild(li);
        return;
      }
      for (const m of list.slice(-100)) {
        const li = document.createElement('li');
        if (m.mine) li.className = 'mine';
        const who = document.createElement('span');
        who.className = 'chat-author';
        who.textContent = (m.mine ? 'Ты' : m.nick || 'Друг') + ': ';
        li.appendChild(who);
        li.appendChild(document.createTextNode(m.text));
        box.appendChild(li);
      }
      box.scrollTop = box.scrollHeight;
    },

    async sendDm() {
      const input = $('#dm-input');
      const text = input ? input.value.trim() : '';
      if (!text || !this.dmWith) return;
      if (input) input.value = '';
      SL.Friends.pushHistory(this.dmWith, { mine: true, text, at: Date.now() });
      this.renderDm();
      try {
        await SL.Friends.send(this.dmWith, text);
      } catch (err) {
        SL.toast('Не удалось отправить: ' + ((err && err.message) || err), 'error', 5000);
      }
    },

    onDm(msg) {
      SL.Friends.pushHistory(msg.code, { mine: false, nick: msg.nick, text: msg.text, at: msg.at });
      if (this.dmWith === msg.code && !$('#modal-friends').hidden) this.renderDm();
      this.renderFriends();
      this.trayNotify(msg.nick || 'Друг', msg.text);
    },

    /** Меню участника: роли и кик. */
    openRoleMenu(person, anchor, isMe) {
      if (isMe) return;
      const isOwner = !!(SL.Host.code || SL.Host.voiceOnly || SL.Host.sharing);
      const myRole = isOwner ? 'host' : (SL.Viewer.myRole || 'viewer');
      const canPromote = isOwner;
      const canKick = isOwner || myRole === 'mod';
      if (!canPromote && !canKick) return;
      const old = $('#role-menu');
      if (old) old.remove();

      const menu = document.createElement('div');
      menu.id = 'role-menu';
      menu.className = 'role-menu';
      const role = person.role || 'viewer';

      const add = (label, fn) => {
        const b = document.createElement('button');
        b.className = 'role-item';
        b.textContent = label;
        b.onclick = () => {
          menu.remove();
          fn();
        };
        menu.appendChild(b);
      };

      if (canPromote) {
        if (role !== 'mod') add('Сделать модератором', () => SL.Host.setRole(person.vid, 'mod'));
        if (role === 'mod') add('Снять модератора', () => SL.Host.setRole(person.vid, 'viewer'));
      }
      if (canKick && role !== 'host' && !(role === 'mod' && myRole !== 'host')) {
        add('Исключить из комнаты', () => {
          if (isOwner) SL.Host.kick(person.vid);
          else SL.Viewer.requestKick(person.vid);
        });
      }
      if (!menu.children.length) return;
      document.body.appendChild(menu);
      const r = anchor.getBoundingClientRect();
      menu.style.left = Math.min(window.innerWidth - 200, Math.max(8, r.left - 60)) + 'px';
      menu.style.top = Math.min(window.innerHeight - 120, r.bottom + 4) + 'px';
      const close = (ev) => {
        if (!menu.contains(ev.target)) {
          menu.remove();
          document.removeEventListener('mousedown', close);
        }
      };
      setTimeout(() => document.addEventListener('mousedown', close), 0);
    },

    /** Ключ истории чата: комната + канал. */
    chatKey(channel) {
      return (this.currentCode() || 'lobby') + '#' + (channel || this.channel || 'general');
    },

    pushChat(entry, channel) {
      const code = this.chatKey(channel);
      const isCurrent = !channel || channel === this.channel;
      let list = chatStores[code] || [];
      list.push(entry);
      while (list.length > CHAT_MAX) list.shift();
      chatStores[code] = list;
      if (isCurrent) {
        chatLog = list;
        chatRoom = code;
        this.renderChat();
      }
      // Держим не больше 20 «комната#канал» историй.
      const keys = Object.keys(chatStores);
      if (keys.length > 20) {
        for (const old of keys.slice(0, keys.length - 20)) delete chatStores[old];
      }
      saveChatStores();
    },

    /** Подхватить историю чата при входе в комнату. */
    loadRoomChat() {
      const code = this.chatKey();
      if (code === chatRoom) return;
      chatRoom = code;
      chatLog = chatStores[code] || [];
      this.renderChat();
    },

    /** Очистить историю текущей комнаты (по кнопке). */
    clearRoomChat() {
      const code = this.chatKey();
      chatStores[code] = [];
      if (chatRoom === code) chatLog = [];
      saveChatStores();
      this.renderChat();
      SL.toast('Чат этой комнаты очищен', 'info', 2600);
    },

    renderChat() {
      const boxes = [$('#chat-list'), $('#chat-list-watch')].filter(Boolean);
      for (const box of boxes) {
        box.innerHTML = '';
        if (!chatLog.length) {
          const empty = document.createElement('li');
          empty.className = 'empty';
          empty.textContent = 'Сообщений пока нет';
          box.appendChild(empty);
          continue;
        }
        for (const item of chatLog.slice(-50)) {
          const li = document.createElement('li');
          const author = document.createElement('span');
          author.className = 'chat-author';
          author.textContent = item.nick + ': ';
          li.appendChild(author);
          if (item.image) {
            const img = document.createElement('img');
            img.className = 'chat-img';
            img.src = item.image;
            img.alt = 'скриншот';
            li.appendChild(img);
          } else {
            const text = document.createElement('span');
            text.textContent = item.text;
            li.appendChild(text);
          }
          box.appendChild(li);
        }
        box.scrollTop = box.scrollHeight;
      }
    },

    beep(freq, volume, duration) {
      if (SL.settings.sounds === false) return;
      try {
        const ctx = this._beepCtx || new (window.AudioContext || window.webkitAudioContext)();
        this._beepCtx = ctx;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq || 880;
        gain.gain.value = Math.min(0.02, volume || 0.015);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + (duration || 0.08));
      } catch {
        /* ignore */
      }
    },

    /** Следим за составом комнаты: уведомления о входе/выходе. */
    syncRoster(roster) {
      this.renderRoomChrome();
      const next = new Map((roster || []).map((p) => [p.vid, p.nick]));
      for (const [vid, nick] of next) {
        if (!knownPeers.has(vid) && vid !== this.localId()) {
          SL.toast(nick + ' зашёл в комнату', 'info', 2600);
          this.beep(660, 0.015, 0.06);
        }
      }
      for (const [vid, nick] of knownPeers) {
        if (!next.has(vid) && vid !== this.localId()) {
          SL.toast(nick + ' вышел из комнаты', 'info', 2400);
          this.beep(440, 0.012, 0.06);
        }
      }
      knownPeers = next;
    },

    localId() {
      return SL.Host.selfId || SL.Viewer.selfId || null;
    },

    /* ── аккаунт ── */

    renderProfile() {
      const name = (SL.settings.profile && SL.settings.profile.name) || '';
      const chip = $('#profile-chip');
      const setup = $('#profile-setup');
      if (chip) chip.hidden = !name;
      if (setup) setup.hidden = !!name;
      const av = $('#profile-avatar');
      const label = $('#profile-name');
      if (av) {
        av.textContent = SL.initials(name || 'Гость');
        av.style.background = SL.avatarColor((SL.settings.profile && SL.settings.profile.id) || name);
      }
      if (label) label.textContent = name || 'Гость';
      const input = $('#profile-input');
      if (input && !input.value) input.value = name;
    },

    async saveProfile() {
      const input = $('#profile-input');
      const name = String((input && input.value) || '').trim().slice(0, 24);
      if (!name) {
        SL.toast('Введи имя', 'warn', 2200);
        return;
      }
      const profile = { ...(SL.settings.profile || {}), name };
      await SL.saveSettings({ profile, nickname: name });
      this.renderProfile();
      SL.toast('Привет, ' + name + '!', 'ok', 2400);
    },

    /* ── комнаты: создание с названием и постоянным кодом ── */

    openRoomModal(room) {
      const modal = $('#modal-room');
      if (!modal) return;
      $('#room-name').value = room ? room.name || '' : '';
      $('#room-password').value = room ? room.password || '' : '';
      $('#room-approve').checked = room ? !!room.requireApproval : !!SL.settings.requireApproval;
      const note = $('#room-modal-note');
      if (note) note.textContent = room ? 'комната уже существует, код: ' + SL.formatCode(room.code) : '';
      modal.dataset.editCode = room ? room.code : '';
      modal.hidden = false;
    },

    async createRoomFromModal() {
      const modal = $('#modal-room');
      const name = String($('#room-name').value || '').trim().slice(0, 40) || 'Без названия';
      const password = String($('#room-password').value || '');
      const requireApproval = $('#room-approve').checked;
      const existingCode = modal.dataset.editCode || '';
      const code = existingCode || SL.makeCode();

      const rooms = Array.isArray(SL.settings.myRooms) ? SL.settings.myRooms.slice() : [];
      const idx = rooms.findIndex((r) => r.code === code);
      const entry = { code, name, password, requireApproval, createdAt: (rooms[idx] && rooms[idx].createdAt) || Date.now() };
      if (idx >= 0) rooms[idx] = entry;
      else rooms.unshift(entry);
      await SL.saveSettings({ myRooms: rooms.slice(0, 12), roomPassword: password, requireApproval });
      modal.hidden = true;
      this.renderMyRooms();

      await this.startNamedRoom(entry);
    },

    async startNamedRoom(room) {
      if (SL.Host.code === room.code) {
        this.go('share');
        this.renderHost();
        this.openQr();
        return;
      }
      try {
        await SL.Host.start({
          voiceOnly: true,
          code: room.code,
          roomName: room.name,
          preset: SL.settings.preset,
        });
        this.go('share');
        this.renderRoomChrome();
        this.renderHost();
        this.openQr();
        SL.toast(`Комната «${room.name}» открыта · код ${SL.formatCode(room.code)}`, 'ok', 4200);
      } catch (err) {
        SL.toast('Не удалось открыть комнату: ' + ((err && err.message) || err), 'err', 6000);
        if (!SL.Host.code) {
          this.go('home');
          this.renderMyRooms();
          this.renderRoomChrome();
        }
      }
    },

    renderMyRooms() {
      const box = $('#my-rooms');
      const list = $('#my-rooms-list');
      if (!box || !list) return;
      const rooms = Array.isArray(SL.settings.myRooms) ? SL.settings.myRooms : [];
      box.hidden = !rooms.length;
      list.innerHTML = '';
      for (const room of rooms) {
        const li = document.createElement('li');
        li.className = 'room-item';
        const title = document.createElement('span');
        title.className = 'room-item-name';
        title.textContent = room.name || 'Без названия';
        const code = document.createElement('span');
        code.className = 'room-item-code';
        code.textContent = SL.formatCode(room.code);
        const open = document.createElement('button');
        open.className = 'btn btn--tiny btn--discord';
        open.textContent = 'Открыть';
        open.addEventListener('click', () => this.startNamedRoom(room));
        const del = document.createElement('button');
        del.className = 'btn btn--tiny';
        del.textContent = 'Удалить';
        del.addEventListener('click', async () => {
          const next = rooms.filter((r) => r.code !== room.code);
          await SL.saveSettings({ myRooms: next });
          this.renderMyRooms();
        });
        const invite = document.createElement('button');
        invite.className = 'btn btn--tiny';
        invite.textContent = 'Пригласить';
        invite.addEventListener('click', async () => {
          await window.sl.copyText('screenlink://join/' + SL.normalizeCode(room.code));
          SL.toast('Ссылка-приглашение скопирована', 'ok', 2600);
        });
        li.append(title, code, invite, open, del);
        list.appendChild(li);
      }
    },

    renderRecentRooms() {
      const list = $('#recent-rooms');
      if (!list) return;
      const rooms = Array.isArray(SL.settings.recentRooms) ? SL.settings.recentRooms : [];
      list.innerHTML = '';
      for (const room of rooms.slice(0, 6)) {
        const li = document.createElement('li');
        li.className = 'room-item';
        const title = document.createElement('span');
        title.className = 'room-item-name';
        title.textContent = room.name || SL.formatCode(room.code);
        const code = document.createElement('span');
        code.className = 'room-item-code';
        code.textContent = SL.formatCode(room.code);
        const join = document.createElement('button');
        join.className = 'btn btn--tiny btn--discord';
        join.textContent = 'Войти';
        join.addEventListener('click', () => {
          const input = $('#join-code');
          if (input) input.value = SL.formatCode(room.code);
          this.joinFromUi();
        });
        li.append(title, code, join);
        list.appendChild(li);
      }
    },

    async rememberRoom(code, name) {
      if (!code) return;
      const rooms = (Array.isArray(SL.settings.recentRooms) ? SL.settings.recentRooms : []).filter(
        (r) => r.code !== code,
      );
      rooms.unshift({ code: SL.normalizeCode(code), name: name || '', at: Date.now() });
      await SL.saveSettings({ recentRooms: rooms.slice(0, 8) });
      this.renderRecentRooms();
    },

    /** Рендер участников комнаты (с индикаторами речи и громкостью). */
    renderParticipants(...args) {
      try {
        return this._renderParticipants(...args);
      } catch (err) {
        if (SL.log) SL.log('[app] renderParticipants failed', (err && err.message) || err);
        return undefined;
      }
    },

    _renderParticipants() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      const roster = isOwner ? SL.Host.participants : SL.Viewer.participants;
      const localId = isOwner ? SL.Host.selfId : SL.Viewer.selfId;
      const levels = (SL.Voice && SL.Voice.levels) || {};
      const targets = [isOwner ? $('#participants') : $('#voice-participants'), isOwner ? $('#stage-participants') : null].filter(Boolean);

      for (const box of targets) {
        const isGrid = box.classList.contains('participants-grid');
        box.innerHTML = '';
        if (!roster || !roster.length) {
          const empty = document.createElement(isGrid ? 'div' : 'li');
          empty.className = 'empty';
          empty.textContent = 'В комнате только ты';
          box.appendChild(empty);
          continue;
        }
        for (const person of roster) {
          const isMe = person.vid === localId;
          const level = levels[isMe ? 'self' : person.vid] || 0;
          const speaking = level > 0.12;

          if (isGrid) {
            const card = document.createElement('div');
            card.className = 'participant-card' + (speaking ? ' is-speaking' : '');
            const av = document.createElement('span');
            av.className = 'participant-avatar' + (speaking ? ' is-speaking' : '');
            av.textContent = SL.initials(person.nick);
            const name = document.createElement('span');
            name.className = 'participant-name';
            const roleMark = person.host ? ' · хост' : person.role === 'mod' ? ' · модератор' : '';
          name.textContent = person.nick + roleMark + (isMe ? ' (ты)' : '');
            card.append(av, name);
            box.appendChild(card);
            continue;
          }

          const li = document.createElement('li');
          const av = document.createElement('span');
          av.className = 'participant-avatar' + (speaking ? ' is-speaking' : '');
          const voicePeer = (SL.Voice && SL.Voice.peers ? SL.Voice.peers : []).find((p) => p.vid === person.vid);
          if (voicePeer && !voicePeer.connected) {
            av.classList.add('needs-click');
            av.title = 'Голос с этим человеком не соединился (NAT/фаервол)';
          }
          av.textContent = SL.initials(person.nick);
          if (isMe && (!SL.Voice || !SL.Voice.micOn || SL.Voice.muted)) {
            const off = document.createElement('span');
            off.className = 'mic-off';
            av.appendChild(off);
          }

          const name = document.createElement('span');
          name.className = 'participant-name';
          name.textContent = person.nick + (person.host ? ' · хост' : '') + (isMe ? ' (ты)' : '');

          const badges = document.createElement('span');
          badges.className = 'p-badges';
          const micState = isMe
            ? (SL.Voice && SL.Voice.micOn ? (SL.Voice.muted ? 'muted' : 'on') : 'off')
            : person.mic;
          const deafState = isMe ? !!(SL.Voice && SL.Voice.masterMuted) : !!person.deaf;
          if (micState === 'off' || micState === 'muted') {
            const b = document.createElement('span');
            b.className = 'p-badge';
            b.title = micState === 'muted' ? 'Микрофон выключен' : 'Микрофон не включён';
            b.innerHTML = '<svg class="ic"><use href="#i-mic-off"/></svg>';
            badges.appendChild(b);
          }
          if (deafState) {
            const b = document.createElement('span');
            b.className = 'p-badge p-badge--deaf';
            b.title = 'Не слышит других (выключил звук)';
            b.innerHTML = '<svg class="ic"><use href="#i-headphones-off"/></svg>';
            badges.appendChild(b);
          }
          const right = document.createElement('span');
          right.style.display = 'flex';
          right.style.alignItems = 'center';
          right.style.gap = '8px';
          right.appendChild(badges);
          const lvl = document.createElement('span');
          lvl.className = 'participant-level';
          const fill = document.createElement('span');
          fill.style.width = Math.round(level * 100) + '%';
          lvl.appendChild(fill);
          right.appendChild(lvl);

          if (!isMe && person.vid) {
            const isOwner = !!(SL.Host.code || SL.Host.voiceOnly || SL.Host.sharing);
            const myRole = isOwner ? 'host' : (SL.Viewer.myRole || 'viewer');
            if (isOwner || myRole === 'mod') {
              const more = document.createElement('button');
              more.className = 'participant-btn';
              more.title = 'Роли и действия';
              more.textContent = '⋯';
              more.onclick = (ev) => {
                ev.stopPropagation();
                this.openRoleMenu(person, more, false);
              };
              right.appendChild(more);
            }
          }

          if (!isMe && isOwner) {
            const kick = document.createElement('button');
            kick.className = 'participant-btn';
            kick.title = 'Исключить из комнаты';
            kick.textContent = '✕';
            kick.addEventListener('click', () => {
              SL.Host.kick(person.vid);
              SL.toast(person.nick + ' исключён', 'info', 2400);
            });
            right.appendChild(kick);
          }

          if (!isMe) {
            const muteBtn = document.createElement('button');
            muteBtn.className = 'participant-btn';
            const peer = (SL.Voice.peers || []).find((x) => x.vid === person.vid);
            const muted = peer && peer.volume === 0;
            muteBtn.textContent = muted ? '🔇' : '🔊';
            muteBtn.title = muted ? 'Включить звук участника' : 'Заглушить участника';
            muteBtn.classList.toggle('is-off', !!muted);
            muteBtn.addEventListener('click', () => {
              SL.Voice.setPeerVolume(person.vid, muted ? 1 : 0);
              this.renderParticipants();
            });
            right.appendChild(muteBtn);

            const vol = document.createElement('input');
            vol.type = 'range';
            vol.min = '0';
            vol.max = '100';
            const peerState = (SL.Voice.peers || []).find((x) => x.vid === person.vid);
            vol.value = String(Math.round((peerState ? peerState.volume : 1) * 100));
            vol.title = 'Громкость';
            vol.className = 'participant-vol';
            vol.addEventListener('input', () => SL.Voice.setPeerVolume(person.vid, Number(vol.value) / 100));
            right.appendChild(vol);
          }

          li.append(av, name, right);
          box.appendChild(li);
        }
      }

      this.renderMicButtons(isOwner);
    },

    renderMicButtons(isOwner) {
      const micOn = !!(SL.Voice && SL.Voice.micOn);
      const muted = !!(SL.Voice && SL.Voice.muted);
      const label = !micOn ? 'Включить микрофон' : muted ? 'Микрофон выключен' : 'Микрофон включён';
      for (const id of ['#btn-mic', '#btn-mic-watch']) {
        const btn = $(id);
        if (!btn) continue;
        btn.title = label;
        btn.classList.toggle('is-mic-on', micOn && !muted);
        btn.classList.toggle('is-mic-muted', !micOn || muted);
      }
      const playerBtn = $('#btn-mic-player');
      if (playerBtn) {
        playerBtn.textContent = label;
        playerBtn.classList.toggle('is-mic-on', micOn && !muted);
        playerBtn.classList.toggle('is-mic-muted', !micOn || muted);
      }
      const sub = isOwner ? $('#host-sub') : $('#watch-sub');
      if (sub) {
        const deaf = !!(SL.Voice && SL.Voice.masterMuted);
        sub.textContent = !micOn
          ? 'микрофон выключен — нажми иконку'
          : muted
            ? 'микрофон выключен'
            : deaf
              ? 'не слышу других'
              : 'микрофон включён';
      }
      for (const id of ['#ctl-mic', '#ctl-mic-watch']) {
        const btn = $(id);
        if (!btn) continue;
        btn.classList.toggle('is-mic-on', micOn && !muted);
        btn.classList.toggle('is-mic-muted', !micOn || muted);
        btn.querySelector('span').textContent = !micOn ? 'Микрофон' : muted ? 'Микрофон выкл' : 'Микрофон';
      }
    },

    async toggleMic() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      try {
        if (isOwner) await SL.Host.toggleMic();
        else await SL.Viewer.toggleMic();
      } catch (err) {
        SL.toast('Микрофон недоступен: ' + ((err && err.message) || err), 'err', 5000);
      }
      if (SL.Voice && SL.Voice.micOn) {
        const lvl = (SL.Noise && SL.Noise.LEVELS[SL.Noise.level] && SL.Noise.LEVELS[SL.Noise.level].label) || 'выкл';
        SL.toast('Микрофон включён · шумоизоляция: ' + lvl, 'info', 2600);
      }
      this.broadcastMyState();
      this.renderParticipants();
    },

    /** Зритель: обновление состава комнаты. */
    /** Индикатор сигнализации: сколько серверов на связи + версия собеседника. */
    renderSignalStatus() {
      const box = $('#sig-status') || $('#sig-status-viewer');
      if (!box) return;
      const owner = SL.Host.voiceOnly || SL.Host.sharing;
      const st = owner ? SL.Host.signalState : (SL.Viewer.active ? SL.Viewer.signalState : null);
      if (!st || !st.total) {
        box.hidden = true;
        return;
      }
      box.hidden = false;
      const twin = box.id === 'sig-status' ? $('#sig-status-viewer') : $('#sig-status');
      if (twin) {
        twin.hidden = false;
        twin.className = box.className;
        twin.textContent = box.textContent;
        twin.title = box.title;
      }
      const myVer = (SL.info && SL.info.version) || '';
      const peers = (SL.Viewer.active ? SL.Viewer.participants : []) || [];
      const otherVer = (peers.find((p) => p && p.ver && p.ver !== myVer) || {}).ver || '';
      const bad = st.online === 0;
      box.className = 'sig-status' + (bad ? ' sig-status--bad' : st.online < st.total ? ' sig-status--warn' : '');
      const names = (st.servers || []).map((s) => s.url.replace(/^https?:\/\//, '')).join(', ');
      let text = 'Связь: ' + st.online + '/' + st.total;
      if (bad) text = 'Сигнализация недоступна (0/' + st.total + ') — проверь интернет';
      if (otherVer) text += ' · у собеседника версия ' + otherVer;
      box.textContent = text;
      box.title = 'Серверы: ' + names + '\nТвоя версия: ' + myVer + (otherVer ? '\nВерсия собеседника: ' + otherVer : '');
    },

    onParticipants(roster, meta) {
      this.renderSignalStatus();
      this.renderRoomChrome();
      this.syncRoster(roster);
      if (!SL.Viewer.active) {
        this.renderParticipants();
        return;
      }
      const room = $('#watch-room');
      if (room) room.hidden = false;
      const wtitle = $('#watch-title');
      if (wtitle && SL.Viewer.roomName) wtitle.textContent = SL.Viewer.roomName;
      this.broadcastMyState();
      const hasVideo = SL.Player.videoCount > 0;
      const voice = $('#voice-room');
      if (voice) voice.hidden = hasVideo;
      const player = $('#player');
      if (player) player.hidden = !hasVideo;
      $('#join-box').hidden = SL.Viewer.active;
      const hint = $('#voice-hint');
      if (hint) {
        hint.textContent = meta && meta.sharing
          ? 'Хост включает демонстрацию — сейчас появится картинка'
          : 'Хост ещё не включил демонстрацию — общаемся голосом';
      }
      this.renderParticipants();
    },

    /* ── экран демонстрации ── */

    /** Безопасная привязка: нет элемента — нет исключения. */
    on(selector, event, handler) {
      const el = $(selector);
      if (el) el.addEventListener(event, handler);
    },

    wireShare() {
      $('#btn-copy-code').addEventListener('click', async () => {
        const text = SL.Host.codeText;
        if (!text) return;
        await window.sl.copyText(text);
        SL.toast('Код скопирован: ' + text, 'ok', 2200);
      });

      $('#btn-copy-link').addEventListener('click', async () => {
        const link = SL.Host.inviteLink;
        if (!link) return;
        await window.sl.copyText(link);
        SL.toast('Ссылка скопирована', 'ok', 2200);
      });

      $('#btn-qr').addEventListener('click', () => this.openQr());

      const wireChat = (inputId, sendId, which) => {
        const input = $(inputId);
        const send = $(sendId);
        if (!input || !send) return;
        send.addEventListener('click', () => this.sendChat(input.value, which));
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            this.sendChat(input.value, which);
          }
        });
      };
      wireChat('#chat-input', '#chat-send', 'share');
      wireChat('#chat-input-watch', '#chat-send-watch', 'watch');
      const shotBtn = $('#chat-shot');
      if (shotBtn) shotBtn.addEventListener('click', () => this.sendShot());
      const shotBtn2 = $('#chat-shot-watch');
      if (shotBtn2) shotBtn2.addEventListener('click', () => this.sendShot());

      this.on('#btn-stop-share', 'click', async () => {
        if (SL.Host.sharing) {
          await SL.Host.stopSharing();
          this.renderHost();
          SL.toast('Показ остановлен — голосовая комната осталась', 'info', 3200);
          return;
        }
        SL.Host.stop();
        this.go('home');
        SL.toast('Ты вышел из комнаты', 'info', 2200);
      });

      this.on('#btn-start-sharing', 'click', () => SL.Picker.open('new'));
      for (const bar of ['#reactions-share', '#reactions-watch']) {
        const el = $(bar);
        if (!el) continue;
        el.addEventListener('click', (e) => {
          const btn = e.target.closest('.reaction-btn');
          if (!btn) return;
          this.sendReaction(btn.dataset.emoji);
        });
      }

      this.on('#btn-mic', 'click', () => this.toggleMic());
      this.on('#btn-master-mute', 'click', () => this.toggleMasterMute());
      this.on('#btn-voice-master', 'click', () => this.toggleMasterMute());
      this.on('#btn-voice-leave', 'click', () => this.leaveRoom());
      this.on('#btn-voice-copy', 'click', async () => {
        await window.sl.copyText(SL.formatCode(this.currentCode()));
        SL.toast('Код скопирован', 'ok', 2000);
      });
      this.on('#btn-voice-link', 'click', async () => {
        await window.sl.copyText('screenlink://join/' + SL.normalizeCode(this.currentCode()));
        SL.toast('Ссылка скопирована — отправь её другу', 'ok', 2600);
      });
      this.on('#btn-room-exit', 'click', () => this.leaveRoom());

      $('#btn-switch-source').addEventListener('click', () => SL.Picker.open('switch'));

      $('#btn-record').addEventListener('click', async () => {
        try {
          await SL.Host.toggleRecording();
        } catch (err) {
          SL.toast('Запись не удалась: ' + ((err && err.message) || err), 'err', 6000);
        }
      });

      this.on('#btn-copy-qr-link', 'click', async () => {
        const link = SL.Host.code ? SL.Host.inviteLink : 'screenlink://join/' + SL.normalizeCode(this.currentCode());
        await window.sl.copyText(link);
        SL.toast('Ссылка скопирована: ' + link, 'ok', 3000);
      });
      this.on('#btn-copy-qr-code', 'click', async () => {
        const code = this.currentCode();
        await window.sl.copyText(SL.formatCode(code));
        SL.toast('Код скопирован: ' + SL.formatCode(code), 'ok', 2600);
      });
      this.on('#qr-link-input', 'focus', (e) => e.target.select());
      $('#modal-qr').addEventListener('click', (e) => {
        if (e.target === $('#modal-qr') || e.target.closest('[data-close]')) $('#modal-qr').hidden = true;
      });
    },

    openQr() {
      const modal = $('#modal-qr');
      const code = SL.Host.codeText;
      const link = SL.Host.inviteLink;
      if (!code) return;
      const codeEl = $('#qr-code');
      if (codeEl) codeEl.textContent = code;
      const linkInput = $('#qr-link-input');
      if (linkInput) linkInput.value = link;
      const hidden = $('#qr-link');
      if (hidden) hidden.value = link;
      const holder = $('#qr-canvas');
      holder.innerHTML = '';
      try {
        const qr = window.qrcode(0, 'M');
        qr.addData(link);
        qr.make();
        holder.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
      } catch (err) {
        holder.textContent = 'Не удалось построить QR';
        console.warn('[qr]', err);
      }
      modal.hidden = false;
    },

    startRecordTimer() {
      if (recTimer) clearInterval(recTimer);
      recTimer = setInterval(() => {
        const active = SL.Host.recording;
        const badge = $('#rec-badge');
        const label = $('#record-label');
        const btn = $('#btn-record');
        if (badge) badge.hidden = !active;
        if (label) label.textContent = active ? 'Стоп' : 'Запись';
        if (btn) btn.classList.toggle('is-recording', active);
        if (active) {
          const secs = SL.Host.recordingSeconds;
          const el = $('#rec-timer');
          if (el) el.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
        }
      }, 500);
    },

    /** Остановить демонстрацию, оставаясь в комнате (голос и чат продолжаются). */
    async stopDemo() {
      if (!SL.Host.sharing) return;
      try {
        await SL.Host.stopSharing();
      } catch (err) {
        if (SL.log) SL.log('[app] stopDemo failed', String((err && err.message) || err));
      }
      this.renderHost();
      SL.toast('Демонстрация остановлена — комната и голос остались', 'info', 3200);
    },

    renderHost() {
      const host = SL.Host;
      const voiceOnly = host.voiceOnly;
      const stageVoice = $('#stage-voice');
      const stageStatus = $('#stage-status');
      if (stageVoice) stageVoice.hidden = !voiceOnly;
      const preview = $('#host-preview');
      if (preview) preview.style.visibility = voiceOnly ? 'hidden' : 'visible';
      if (stageStatus) stageStatus.textContent = voiceOnly ? 'Голосовая комната' : 'Демонстрация идёт';
      const title = $('#room-title');
      if (title) title.textContent = host.roomName || (voiceOnly ? 'Голосовая комната' : 'Демонстрация');
      const badge = $('#room-badge');
      if (badge && host.roomName) badge.textContent = host.roomName + ' · ' + SL.formatCode(host.code || '');
      const stopDemoBtn = $('#ctl-stop-demo');
      if (stopDemoBtn) stopDemoBtn.hidden = !host.sharing;
      const stopBtn = $('#btn-stop-share');
      if (stopBtn) {
        stopBtn.textContent = '';
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        icon.setAttribute('class', 'ic');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', host.sharing ? '#i-stop' : '#i-x');
        icon.appendChild(use);
        stopBtn.append(icon, document.createTextNode(host.sharing ? 'Остановить показ' : 'Выйти'));
      }
      this.renderRoomChrome();
      this.syncRoster(host.participants);
      this.renderParticipants();
      const preview2 = $('#host-preview');
      if (preview && host.stream && preview.srcObject !== host.stream) {
        preview.srcObject = host.stream;
        preview.play().catch(() => {});
      }

      const codeEl = $('#room-code');
      if (codeEl) codeEl.textContent = host.codeText || '— нет связи —';

      const srcEl = $('#host-source-name');
      if (srcEl) {
        const srcs = host.sources;
        const video = srcs.filter((s) => s.kind === 'video');
        const label = video.length > 1 ? `${video.length} источника` : video[0] ? video[0].label : '—';
        srcEl.textContent = label;
      }

      const srcCount = $('#source-count');
      if (srcCount) srcCount.textContent = String(host.sources.length);

      const list = $('#source-list');
      if (list) {
        list.innerHTML = '';
        for (const s of host.sources) {
          const li = document.createElement('li');
          const role =
            s.role === 'camera' ? 'камера' : s.role === 'mic' ? 'микрофон' : s.role === 'system' ? 'звук' : 'экран';
          li.innerHTML = `<span class="src-role">${role}</span>`;
          const name = document.createElement('span');
          name.className = 'src-label';
          name.textContent = s.label || '';
          li.appendChild(name);
          list.appendChild(li);
        }
      }

      const pill = $('#viewer-count');
      if (pill) pill.textContent = String(host.viewers.length);

      const viewers = $('#viewer-list');
      if (viewers) {
        viewers.innerHTML = '';
        if (!host.viewers.length) {
          const li = document.createElement('li');
          li.className = 'empty';
          li.textContent = 'Пока никого — отправь код другу';
          viewers.appendChild(li);
        } else {
          for (const v of host.viewers) {
            const li = document.createElement('li');
            const av = document.createElement('span');
            av.className = 'viewer-avatar';
            av.textContent = SL.initials(v.nick);
            const nm = document.createElement('span');
            nm.className = 'viewer-name';
            nm.textContent = v.nick + (v.controlAllowed ? ' · управляет' : '');
            const st = document.createElement('span');
            st.className = 'viewer-stat';
            const bits = [];
            if (v.stat.kbps) bits.push(SL.fmtKbps(v.stat.kbps));
            if (v.stat.fps) bits.push(v.stat.fps + ' fps');
            if (v.stat.rtt != null) bits.push(v.stat.rtt + ' мс');
            if (v.stat.adaptive) bits.push(`авто ${v.stat.adaptive}`);
            st.textContent = bits.join(' · ') || 'подключается…';
            li.append(av, nm, st);
            viewers.appendChild(li);
          }
        }
      }

      const audioPill = $('#audio-state');
      const hasSystem = host.sources.some((s) => s.role === 'system');
      if (audioPill) {
        audioPill.textContent = hasSystem ? 'вкл' : 'выкл';
        audioPill.style.color = hasSystem ? '#7ef0c0' : '';
      }
      const micPill = $('#mic-state');
      if (micPill) {
        micPill.textContent = host.hasMic ? 'вкл' : 'выкл';
        micPill.style.color = host.hasMic ? '#7ef0c0' : '';
      }

      // Уходим с экрана комнаты только если комната действительно закрыта,
      // а не просто «пока ничего не демонстрируем».
      if (!host.code && SL.currentScreen === 'share') this.go('home');
    },

    /** Хост: кто-то просит войти в комнату. */
    onJoinRequest(vid, nick, answer) {
      if (autoApprove || new URLSearchParams(location.search).get('autoapprove') === '1') {
        answer(true);
        return;
      }
      const panel = $('#participants');
      if (!panel) return;
      const box = document.createElement('li');
      box.className = 'control-ask';
      const text = document.createElement('span');
      text.textContent = nick + ' просит войти';
      const yes = document.createElement('button');
      yes.className = 'btn btn--tiny btn--discord';
      yes.textContent = 'Впустить';
      const no = document.createElement('button');
      no.className = 'btn btn--tiny';
      no.textContent = 'Нет';
      yes.addEventListener('click', () => {
        answer(true);
        box.remove();
        SL.toast(nick + ' в комнате', 'ok', 2400);
      });
      no.addEventListener('click', () => {
        answer(false);
        box.remove();
      });
      box.append(text, yes, no);
      panel.prepend(box);
      this.beep(760, 0.02, 0.08);
    },

    onSignalError() {
      const now = Date.now();
      if (this._signalErrAt && now - this._signalErrAt < 30000) return;
      this._signalErrAt = now;
      SL.toast(
        'Сервер сигнализации не принял сообщение (лимит запросов). Работают зеркала — комната должна продолжать работать.',
        'warn',
        6000,
      );
    },

    onPong(msg) {
      const hook = this._pongHook;
      this._pongHook = null;
      if (hook) hook(msg);
      const info = $('#join-status');
      if (info) info.textContent = 'Хост отвечает — комната существует';
    },

    onPongHook(fn) {
      this._pongHook = fn;
    },

    /** Кнопка «Проверить связь» на экране входа. */
    /** Показ полей под выбранный способ TURN. */
    renderTurnUi() {
      const turn = SL.settings.turn || {};
      const provider = (($('#set-turn-provider') || {}).value) || turn.provider || 'none';
      const cf = provider === 'cloudflare';
      const custom = provider === 'custom';
      for (const [id, show] of [
        ['#turn-cloudflare-box', cf],
        ['#turn-cloudflare-token-box', cf],
        ['#turn-url-box', custom],
        ['#turn-user-box', custom],
        ['#turn-pass-box', custom],
      ]) {
        const el = $(id);
        if (el) el.hidden = !show;
      }
    },

    /** Получить временные ключи Cloudflare TURN и сохранить их. */
    async refreshTurn(force) {
      const turn = SL.settings.turn || {};
      if (turn.provider !== 'cloudflare') return { ok: false, reason: 'не выбран Cloudflare' };
      if (!turn.keyId || !turn.apiToken) return { ok: false, reason: 'нужны Key ID и API Token' };
      const cache = SL.settings.turnCache;
      if (!force && cache && Date.now() - (cache.at || 0) < 6 * 3600 * 1000) return { ok: true, cached: true };
      if (!window.sl || !window.sl.turnCloudflare) return { ok: false, reason: 'нет доступа к запросу' };
      const res = await window.sl.turnCloudflare(turn.keyId, turn.apiToken);
      if (!res || !res.ok) return { ok: false, reason: (res && res.error) || 'ошибка запроса' };
      await SL.saveSettings({ turnCache: { at: Date.now(), iceServers: res.iceServers } });
      return { ok: true, count: res.iceServers.length };
    },

    /** Проверка: собираются ли relay-кандидаты с текущим TURN. */
    async checkTurn() {
      const status = $('#turn-status');
      const setStatus = (text) => {
        if (status) status.textContent = text;
      };
      setStatus('Проверяю…');
      try {
        if ((SL.settings.turn || {}).provider === 'cloudflare') {
          const r = await this.refreshTurn(true);
          if (!r.ok) {
            setStatus('Cloudflare: ' + (r.reason || 'ошибка'));
            return { ok: false, reason: r.reason };
          }
        }
        const config = SL.pcConfig();
        const turns = (config.iceServers || []).filter((s) => String(s.urls).includes('turn'));
        if (!turns.length) {
          setStatus('TURN не настроен — прямое соединение возможно только без строгого NAT');
          return { ok: false, reason: 'нет TURN' };
        }
        const types = await new Promise(async (resolve) => {
          const pc = new RTCPeerConnection(config);
          const seen = {};
          pc.onicecandidate = (e) => {
            if (!e.candidate) return;
            const m = / typ (host|srflx|relay)/.exec(e.candidate.candidate || '');
            if (m) seen[m[1]] = (seen[m[1]] || 0) + 1;
          };
          try {
            pc.createDataChannel('x');
            await pc.setLocalDescription(await pc.createOffer());
          } catch {
            /* ignore */
          }
          setTimeout(() => {
            try { pc.close(); } catch {}
            resolve(seen);
          }, 9000);
        });
        const ok = (types.relay || 0) > 0;
        setStatus(
          ok
            ? 'TURN работает: relay-кандидатов ' + types.relay + ' ✓ (можно звонить)'
            : 'TURN не отвечает: relay-кандидатов нет. Проверь ключи/URL.',
        );
        return { ok, types };
      } catch (err) {
        setStatus('Ошибка проверки: ' + ((err && err.message) || err));
        return { ok: false, reason: String((err && err.message) || err) };
      }
    },

    /** Рейл комнат слева — как список серверов в Discord. */
    renderRail() {
      const rooms = (SL.settings.myRooms || []).slice(0, 8);
      const current = SL.Host.code || SL.Viewer.code || '';
      for (const id of ['#rail-list', '#rail-list-watch']) {
        const box = $(id);
        if (!box) continue;
        box.textContent = '';
        for (const room of rooms) {
          const btn = document.createElement('button');
          btn.className = 'rail-btn' + (room.code === current ? ' is-active' : '');
          btn.title = (room.name || 'Комната') + ' · ' + SL.formatCode(room.code);
          btn.innerHTML = '<span class="rail-badge">' + SL.initials(room.name || room.code) + '</span>';
          btn.onclick = () => this.openRailRoom(room);
          box.appendChild(btn);
        }
      }
    },

    /** Переход в комнату из рейла. */
    async openRailRoom(room) {
      if (!room || !room.code) return;
      const wasHost = !!(SL.Host.sharing || SL.Host.voiceOnly);
      this.leaveRoom();
      await new Promise((r) => setTimeout(r, 400));
      if (wasHost) {
        await this.startNamedRoom(room);
        return;
      }
      await this.go('watch');
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(room.code);
      await this.joinFromUi();
    },

    async checkRoom() {
      const code = SL.normalizeCode($('#join-code').value);
      if (code.length !== 8) {
        this.onViewerStatus('Сначала введи код из 8 символов', true);
        return;
      }
      this.onViewerStatus('Проверяю связь с комнатой ' + SL.formatCode(code) + '…');
      try {
        const res = await SL.Viewer.probe(code, 8000);
        const sig = 'Серверов сигнализации: ' + res.online + '/' + res.total + '.';
        if (res.ok) {
          this.onViewerStatus(
            'Хост на связи' + (res.room ? ' (комната «' + res.room + '»)' : '') + '. ' + sig + ' Можно заходить.',
          );
        } else {
          this.onViewerStatus(
            'Никто не ответил. ' + sig +
              ' Проверь: тот же код? у друга включена демонстрация или комната?',
            true,
          );
        }
        return res;
      } catch (err) {
        this.onViewerStatus('Не удалось проверить: ' + ((err && err.message) || err), true);
        return { ok: false, reason: String((err && err.message) || err) };
      }
    },

    onViewerWaiting() {
      this.onViewerStatus('Ожидаем подтверждения хоста…');
    },

    /** Хост спрашивает подтверждение на удалённое управление. */
    onControlRequest(vid, nick, answer) {
      if (new URLSearchParams(location.search).get('autoallow') === '1') {
        answer(true);
        return;
      }
      const panel = $('#viewer-list');
      if (!panel) return;
      const box = document.createElement('li');
      box.className = 'control-ask';
      const text = document.createElement('span');
      text.textContent = `${nick} просит управление`;
      const yes = document.createElement('button');
      yes.className = 'btn btn--tiny btn--primary';
      yes.textContent = 'Разрешить';
      const no = document.createElement('button');
      no.className = 'btn btn--tiny';
      no.textContent = 'Нет';
      yes.addEventListener('click', () => {
        answer(true);
        box.remove();
        SL.toast('Управление разрешено: ' + nick, 'ok', 3000);
      });
      no.addEventListener('click', () => {
        answer(false);
        box.remove();
      });
      box.append(text, yes, no);
      panel.prepend(box);
    },

    /* ── просмотр ── */

    wireWatch() {
      const input = $('#join-code');
      input.addEventListener('input', () => {
        const pos = input.selectionStart;
        const before = input.value.length;
        input.value = SL.formatCode(input.value);
        const after = input.value.length;
        const next = Math.max(0, Math.min(after, pos + (after - before)));
        input.setSelectionRange(next, next);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') this.joinFromUi();
      });
      this.on('#btn-join', 'click', () => this.joinFromUi());
      this.on('#btn-check-room', 'click', () => this.checkRoom());
      this.on('#btn-voice-diag', 'click', () => this.showVoiceDiag());
      this.on('#btn-share-diag', 'click', () => this.showShareDiag());
      this.on('#chan-add', 'click', () => { const r = $('#chan-new'); if (r) { r.hidden = !r.hidden; const i = $('#chan-new-name'); if (i) i.focus(); } });
      this.on('#chan-add-watch', 'click', () => { const r = $('#chan-new-watch'); if (r) { r.hidden = !r.hidden; const i = $('#chan-new-name-watch'); if (i) i.focus(); } });
      const createFrom = async (inputId, rowId) => {
        const input = $(inputId);
        const name = input ? input.value : '';
        if (input) input.value = '';
        const row = $(rowId);
        if (row) row.hidden = true;
        await this.createChannel(name);
      };
      this.on('#chan-new-ok', 'click', () => createFrom('#chan-new-name', '#chan-new'));
      this.on('#chan-new-ok-watch', 'click', () => createFrom('#chan-new-name-watch', '#chan-new-watch'));
      this.on('#chan-new-name', 'keydown', (e) => { if (e.key === 'Enter') createFrom('#chan-new-name', '#chan-new'); });
      this.on('#chan-new-name-watch', 'keydown', (e) => { if (e.key === 'Enter') createFrom('#chan-new-name-watch', '#chan-new-watch'); });
      this.on('#ctl-guest-share', 'click', () => this.toggleGuestShare());
      this.on('#ctl-draw', 'click', () => this.toggleDraw());
      this.on('#ann-pen', 'click', () => this.setAnnTool('pen'));
      this.on('#ann-arrow', 'click', () => this.setAnnTool('arrow'));
      this.on('#ann-rect', 'click', () => this.setAnnTool('rect'));
      this.on('#ann-clear', 'click', () => SL.Ann && SL.Ann.clear());
      this.on('#ann-color', 'input', (e) => SL.Ann && SL.Ann.setColor(e.target.value));
      this.on('#btn-net-wizard', 'click', () => this.openNetWizard());
      this.on('#btn-net-wizard-viewer', 'click', () => this.openNetWizard());
      this.on('#btn-net-run', 'click', () => this.runNetWizard());
      this.on('#btn-net-copy', 'click', () => {
        const log = $('#net-log');
        if (log && window.sl && window.sl.copy) {
          window.sl.copy(log.textContent || '');
          SL.toast('Отчёт скопирован', 'ok', 2200);
        }
      });
      this.on('#btn-share-diag-viewer', 'click', () => this.showShareDiag(true));
      this.on('#chan-chat', 'click', () => { const i = $('#chat-input'); if (i) i.focus(); });
      this.on('#chan-voice', 'click', () => this.toggleMic());
      this.on('#chan-invite', 'click', () => { const b = $('#btn-invite'); if (b) b.click(); });
      this.on('#chan-diag', 'click', () => this.showVoiceDiag());
      this.on('#chan-clear', 'click', () => this.clearRoomChat());
      this.on('#btn-diag-head', 'click', () => this.showVoiceDiag());
      this.on('#btn-clear-chat', 'click', () => this.clearRoomChat());
      this.on('#btn-user-settings', 'click', () => this.openSettings());
      this.on('#btn-rail-home', 'click', () => { this.leaveRoom(); this.go('home'); });
      this.on('#btn-rail-add', 'click', async () => { await this.go('home'); const b = $('#btn-new-room'); if (b) b.click(); });

      this.on('#chan-chat-watch', 'click', () => { const i = $('#chat-input-watch'); if (i) i.focus(); });
      this.on('#chan-voice-watch', 'click', () => this.toggleMic());
      this.on('#chan-invite-watch', 'click', () => { const b = $('#btn-invite-watch'); if (b) b.click(); });
      this.on('#chan-diag-watch', 'click', () => this.showVoiceDiag(true));
      this.on('#chan-clear-watch', 'click', () => this.clearRoomChat());
      this.on('#btn-diag-head-watch', 'click', () => this.showVoiceDiag(true));
      this.on('#btn-clear-chat-watch', 'click', () => this.clearRoomChat());
      this.on('#btn-user-settings-watch', 'click', () => this.openSettings());
      this.on('#btn-rail-home-watch', 'click', () => { this.leaveRoom(); this.go('home'); });
      this.on('#btn-rail-add-watch', 'click', async () => { await this.go('home'); const b = $('#btn-new-room'); if (b) b.click(); });
      this.on('#btn-voice-diag-viewer', 'click', () => this.showVoiceDiag(true));
      // Глобальное закрытие любых модалок: крестик [data-close] и клик по фону.
      if (!this.globalModalClose) {
        this.globalModalClose = true;
        document.addEventListener('click', (e) => {
          const closer = e.target.closest && e.target.closest('[data-close]');
          if (closer) {
            const modal = closer.closest('.modal');
            if (modal) modal.hidden = true;
            return;
          }
          if (e.target.classList && e.target.classList.contains('modal')) e.target.hidden = true;
        });
        document.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape') return;
          document.querySelectorAll('.modal:not([hidden])').forEach((m) => {
            m.hidden = true;
          });
        });
      }
      this.wireAvatarAndHotkeys();
      this.on('#btn-turn-check', 'click', () => this.checkTurn());
      this.on('#btn-turn-open', 'click', () =>
        window.sl.openExternal('https://dash.cloudflare.com/?to=/:account/realtime/turn-keys'),
      );
      this.on('#btn-turn-setup', 'click', () => this.openTurnSettings());
      this.on('#btn-turn-setup-viewer', 'click', () => this.openTurnSettings());
      this.on('#set-turn-provider', 'change', () => this.renderTurnUi());
      this.on('#btn-back-home', 'click', () => this.go('home'));

      this.on('#btn-mute', 'click', () => {
        const muted = !SL.Player.snapshot().muted;
        SL.Player.setMuted(muted);
        this.setMutedUi(muted, true);
      });

      this.on('#vol', 'input', () => {
        const muted = SL.Player.setVolume(Number($('#vol').value) / 100);
        this.setMutedUi(muted, false);
      });

      this.on('#btn-fullscreen', 'click', () => {
        window.__slFullscreen = true;
        window.sl.setFullScreen(true);
      });

      this.on('#btn-grid', 'click', () => {
        const mode = SL.Player.toggleGrid();
        $('#btn-grid').classList.toggle('is-active', mode === 'grid');
      });

      this.on('#btn-stats-toggle', 'click', () => {
        const box = $('#stats-box');
        box.hidden = !box.hidden;
        this.renderViewerStats();
      });

      this.on('#btn-control', 'click', () => {
        if (controlState === 'allowed') {
          SL.Viewer.releaseControl();
          this.renderControlState('none');
          return;
        }
        if (controlState === 'requested') {
          SL.toast('Запрос отправлен, ждём подтверждения хоста', 'info', 2600);
          return;
        }
        SL.Viewer.requestControl();
        this.renderControlState('requested');
      });

      this.on('#btn-new-demo', 'click', () => {
        window.sl.openViewerWindow('');
      });

      this.on('#btn-mic-watch', 'click', () => this.toggleMic());
      this.on('#btn-mic-player', 'click', () => this.toggleMic());

      this.on('#btn-leave', 'click', () => {
        SL.Viewer.leave();
        SL.Player.clear();
        const voice = $('#voice-room');
        if (voice) voice.hidden = true;
        this.go('home');
      });
    },

    renderControlState(state) {
      controlState = state || 'none';
      const btn = $('#btn-control');
      const allowed = controlState === 'allowed';
      SL.Player.setControlAllowed(allowed);
      if (btn) {
        btn.classList.toggle('is-active', allowed);
        btn.title = allowed
          ? 'Управление включено — нажми, чтобы отключить'
          : controlState === 'requested'
            ? 'Ожидаем подтверждения хоста'
            : 'Запросить удалённое управление';
        btn.textContent = allowed ? 'управление вкл' : controlState === 'requested' ? 'ждём…' : '';
        if (!btn.textContent) btn.innerHTML = '<svg class="ic"><use href="#i-mouse" /></svg>';
      }
      if (controlState === 'allowed') SL.toast('Управление разрешено — мышь и клавиатура идут на хост', 'ok', 4000);
      if (controlState === 'denied') {
        SL.toast('Хост отклонил запрос управления', 'warn', 3200);
        setTimeout(() => this.renderControlState('none'), 200);
      }
    },

    setMutedUi(muted, persist) {
      const use = $('#btn-mute use');
      if (use) use.setAttribute('href', muted ? '#i-mute' : '#i-volume');
      const overlay = $('#player-overlay');
      if (overlay) overlay.classList.toggle('is-muted', !!muted);
      if (persist) SL.saveSettings({ viewerMuted: !!muted });
    },

    showJoin() {
      const join = $('#join-box');
      const player = $('#player');
      if (join) join.hidden = false;
      if (player) player.hidden = true;
      const msg = $('#player-msg');
      if (msg) msg.hidden = true;
      this.onViewerStatus('');
    },

    onNeedPassword() {
      this.onViewerStatus('Комната защищена паролем — введи его и нажми «Смотреть»');
      const pw = $('#join-password');
      if (pw) pw.focus();
    },

    onViewerStatus(text, isError) {
      const el = $('#join-status');
      if (!el) return;
      el.textContent = text || '';
      el.classList.toggle('is-error', !!isError);
    },

    onViewerWelcome(data) {
      const name = $('#ov-host-name');
      if (name) name.textContent = (data && data.host) || 'Хост';
    },

    async joinCode(code) {
      this.go('watch');
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(code);
      await this.joinFromUi();
    },

    async joinFromUi() {
      const raw = $('#join-code').value;
      const code = SL.normalizeCode(raw);
      if (code.length !== 8) {
        this.onViewerStatus('Код должен состоять из 8 символов', true);
        return;
      }
      const btn = $('#btn-join');
      btn.disabled = true;
      this.onViewerStatus('Ищем хоста…');
      try {
        const pw = $('#join-password');
        SL.Viewer.setPassword(pw ? pw.value : '');
        await SL.Viewer.join(code, SL.displayName());
        await this.rememberRoom(code, '');
        this.onViewerStatus('Подключаемся к потоку…');
      } catch (err) {
        this.onViewerStatus((err && err.message) || String(err), true);
      } finally {
        btn.disabled = false;
      }
    },

    /** Пришли дорожки: рисуем плеер. */
    onViewerTracks(tracks, meta) {
      const videos = tracks.filter((t) => t.kind === 'video');
      if (SL.debug) SL.log('[app] onViewerTracks', tracks.length, 'video', videos.length);
      if (!videos.length) {
        // Демонстрацию остановили — остаёмся в голосовой комнате.
        SL.Player.clear();
        this.onVoiceOnlyState(false);
        return;
      }
      $('#join-box').hidden = true;
      const room = $('#watch-room');
      if (room) room.hidden = false;
      const voice = $('#voice-room');
      if (voice) voice.hidden = true;
      const player = $('#player');
      if (player.hidden) {
        player.hidden = false;
        $('#player-msg').hidden = true;
        const vol = $('#vol');
        SL.Player.setVolume(Number(vol.value) / 100);
        SL.Player.setMuted(!!SL.settings.viewerMuted);
        this.setMutedUi(!!SL.settings.viewerMuted, false);
      }
      const host = $('#ov-host-name');
      if (host) host.textContent = (meta && meta.hostName) || SL.Viewer.hostName || 'Хост';
      SL.Player.setTracks(tracks, meta);
      if (!meta || !meta.hasAudio) SL.toast('Хост не передаёт звук', 'info', 2600);
      else if (SL.settings.viewerMuted) SL.toast('Звук выключен — нажми 🔊, чтобы слышать', 'info', 3200);
      this.renderViewerStats();
    },

    onVoiceOnlyState(hasVideo) {
      const voice = $('#voice-room');
      if (voice) voice.hidden = hasVideo;
      const player = $('#player');
      if (player) player.hidden = !hasVideo;
      this.renderParticipants();
    },

    onViewerClosed(message) {
      if (SL.log) SL.log('[app] viewer closed:', message, 'code=' + (SL.Viewer.code || ''), 'hostId=' + (SL.Viewer.hostId || ''));
      SL.Viewer.leave();
      SL.Player.clear();
      const player = $('#player');
      const box = $('#player-msg');
      if (!player || player.hidden) {
        this.go('watch');
        this.onViewerStatus(message, true);
        return;
      }
      box.hidden = false;
      box.innerHTML = '';
      const text = document.createElement('div');
      const server = (SL.Host && SL.Host.serverUrl) || (SL.Viewer && SL.Viewer.serverUrl) || '';
      text.textContent = message + (server ? '\nСервер сигнализации: ' + server : '');
      const retry = document.createElement('button');
      retry.className = 'btn btn--primary';
      retry.textContent = 'Попробовать снова';
      const code = SL.Viewer.code || this.currentCode();
      retry.addEventListener('click', () => {
        box.hidden = true;
        if (code) {
          $('#join-code').value = SL.formatCode(code);
          this.joinFromUi();
        } else {
          this.go('watch');
        }
      });
      const home = document.createElement('button');
      home.className = 'btn';
      home.textContent = 'В главное меню';
      home.addEventListener('click', () => this.go('home'));
      box.append(text, retry, home);
    },

    renderViewerStats() {
      const box = $('#stats-box');
      if (!box || box.hidden) return;
      const s = SL.Viewer.stats;
      const snap = SL.Player.snapshot();
      const stateMap = {
        idle: 'ожидание',
        connecting: 'подключение',
        waiting: 'ждём поток',
        live: 'идёт',
        connected: 'идёт',
        disconnected: 'обрыв',
        failed: 'ошибка',
        closed: 'закрыто',
      };
      box.textContent = [
        `состояние : ${stateMap[s.state] || s.state}`,
        `источники : ${snap.videos} видео, режим ${snap.mode}`,
        `разрешение: ${SL.fmtRes(s.width, s.height)}`,
        `кадры     : ${s.fps || 0} fps`,
        `битрейт   : ${SL.fmtKbps(s.kbps)}`,
        `задержка  : ${s.rtt != null ? s.rtt + ' мс' : '—'}`,
        `джиттер   : ${s.jitter != null ? s.jitter + ' мс' : '—'}`,
        `потери    : ${s.lost || 0}`,
        `управление: ${s.control === 'allowed' ? 'есть' : s.control === 'requested' ? 'запрошено' : 'нет'}`,
      ].join('\n');
    },

    /* ── настройки ── */

    wireSettings() {
      const modal = $('#modal-settings');
      this.on('#btn-settings', 'click', () => this.openSettings());
      this.on('#btn-friends', 'click', () => this.openFriends());
      this.on('#friend-add', 'click', async () => {
        const codeInput = $('#friend-code');
        const nickInput = $('#friend-nick');
        try {
          await SL.Friends.add(codeInput.value, nickInput.value);
          if (codeInput) codeInput.value = '';
          if (nickInput) nickInput.value = '';
          this.renderFriends();
          SL.toast('Друг добавлен', 'ok', 2500);
        } catch (err) {
          SL.toast(String((err && err.message) || err), 'error', 4000);
        }
      });
      this.on('#dm-send', 'click', () => this.sendDm());
      this.on('#dm-input', 'keydown', (e) => {
        if (e.key === 'Enter') this.sendDm();
      });
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-close]')) modal.hidden = true;
      });

      this.on('#btn-save-settings', 'click', async () => {
        const bitrateRaw = $('#set-bitrate').value.trim();
        // Поле теперь в кбит/с (как в OBS): 300 … 80000
        const rawKbps = bitrateRaw === '' ? 0 : Number(bitrateRaw) || 0;
        const bitrateKbps = rawKbps > 0 ? Math.max(300, Math.min(80000, Math.round(rawKbps))) : null;
        const bitrate = bitrateKbps ? Math.round(bitrateKbps / 100) / 10 : null;
        await SL.saveSettings({
          nickname: $('#set-nick').value.trim().slice(0, 24),
          preset: $('#set-preset').value,
          shareAudio: $('#set-audio').checked,
          noiseLevel: $('#set-noise').value,
          micDeviceId: ($('#set-mic-device') || {}).value || '',
          micGain: Math.round(Number(($('#set-mic-gain') || {}).value || 100)) / 100,
          outputDeviceIds: Array.from(($('#set-outputs') || { selectedOptions: [] }).selectedOptions)
            .map((o) => o.value)
            .filter(Boolean),
          roomPassword: ($('#set-room-pass') || {}).value || '',
          requireApproval: !!(($('#set-approve') || {}).checked),
          sounds: !!(($('#set-sounds') || {}).checked),
          pttEnabled: $('#set-ptt').checked,
          customBitrateKbps: bitrateKbps,
          customBitrateMbps: bitrate,
          closeToTray: $('#set-tray').checked,
          forceRelay: $('#set-relay').checked,
          autoMic: !!($('#set-automic') || {}).checked,
          autoReconnect: !!($('#set-autoreconnect') || {}).checked,
          uiScale: Number(($('#set-zoom') || {}).value) || 1,
          stunUrl: $('#set-stun').value.trim(),
          signaling: { server: $('#set-signal-server').value.trim() || SL.Signal.defaultServer },
          turn: {
            provider: ($('#set-turn-provider') || {}).value || 'none',
            keyId: ($('#set-turn-keyid') || {}).value?.trim() || '',
            apiToken: ($('#set-turn-token') || {}).value?.trim() || (SL.settings.turn || {}).apiToken || '',
            url: ($('#set-turn-url') || {}).value?.trim() || '',
            username: ($('#set-turn-user') || {}).value?.trim() || '',
            credential: ($('#set-turn-pass') || {}).value || '',
          },
        });

        const autostart = await window.sl.autostart($('#set-autostart').checked);
        if (autostart && autostart.dev) SL.toast('Автозапуск доступен только в установленной версии', 'info', 4200);
        if ($('#set-relay').checked && !$('#set-turn-url').value.trim()) {
          SL.toast('Режим «только TURN» включён, но TURN не задан — соединения не будет', 'warn', 7000);
        }
        modal.hidden = true;
        this.renderPresetLabels();
        // Если микрофон уже включён — перезапускаем его с новым уровнем шумоизоляции.
        if (SL.Voice && SL.Voice.micOn) {
          try {
            const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
            const dev = SL.settings.micDeviceId || null;
            if (isOwner) await SL.Host.enableMic(dev);
            else await SL.Viewer.enableMic(dev);
          } catch {
            /* ignore */
          }
        }
        this.applyAudioDevices();
        SL.toast('Настройки сохранены', 'ok', 2000);
      });

      this.on('#btn-open-logs', 'click', () => this.openLogs());
      this.on('#btn-logs-refresh', 'click', () => this.loadLogs());
      this.on('#btn-logs-open', 'click', async () => {
        const res = await window.sl.openLogs();
        const info = $('#logs-path');
        if (info && res && res.path) info.textContent = res.path;
        SL.toast(
          res && res.openError ? 'Не удалось открыть папку: ' + res.openError : 'Открыл папку с логами',
          res && res.openError ? 'warn' : 'ok',
          4000,
        );
      });
      this.on('#btn-logs-clear', 'click', async () => {
        const res = await window.sl.clearLogs();
        await this.loadLogs();
        SL.toast(res && res.ok ? 'Логи очищены' : 'Не удалось очистить логи', res && res.ok ? 'ok' : 'err', 2200);
      });
      this.on('#btn-logs-copy', 'click', async () => {
        const text = await window.sl.logsTail(400);
        await window.sl.copyText(text || '');
        SL.toast('Логи скопированы в буфер', 'ok', 2600);
      });
      this.on('#modal-logs', 'click', (e) => {
        if (e.target === $('#modal-logs') || e.target.closest('[data-close]')) $('#modal-logs').hidden = true;
      });

      this.on('#btn-check-updates', 'click', async () => {
        const res = await window.sl.checkUpdates();
        if (res.status === 'dev') SL.toast(res.message, 'info', 4200);
        else if (res.status === 'ok') SL.toast(res.version ? `Последняя версия: ${res.version}` : 'Обновлений нет', 'ok');
        else SL.toast('Ошибка проверки: ' + (res.message || ''), 'err', 5000);
      });
    },

    async fillDeviceLists() {
      const micSel = $('#set-mic-device');
      const outSel = $('#set-outputs');
      if (!micSel || !outSel) return;
      let devices = [];
      try {
        devices = await navigator.mediaDevices.enumerateDevices();
      } catch {
        /* ignore */
      }
      const mics = devices.filter((d) => d.kind === 'audioinput');
      const outs = devices.filter((d) => d.kind === 'audiooutput');

      micSel.innerHTML = '';
      const defMic = document.createElement('option');
      defMic.value = '';
      defMic.textContent = 'По умолчанию';
      micSel.appendChild(defMic);
      mics.forEach((m, i) => {
        const opt = document.createElement('option');
        opt.value = m.deviceId;
        opt.textContent = m.label || 'Микрофон ' + (i + 1);
        micSel.appendChild(opt);
      });
      micSel.value = SL.settings.micDeviceId || '';

      outSel.innerHTML = '';
      const defOut = document.createElement('option');
      defOut.value = '';
      defOut.textContent = 'По умолчанию';
      outSel.appendChild(defOut);
      outs.forEach((o, i) => {
        const opt = document.createElement('option');
        opt.value = o.deviceId;
        opt.textContent = o.label || 'Устройство вывода ' + (i + 1);
        outSel.appendChild(opt);
      });
      const saved = Array.isArray(SL.settings.outputDeviceIds) ? SL.settings.outputDeviceIds : [];
      Array.from(outSel.options).forEach((o) => {
        o.selected = saved.includes(o.value);
      });
    },

    applyAudioDevices() {
      const outs = Array.isArray(SL.settings.outputDeviceIds) ? SL.settings.outputDeviceIds : [];
      if (SL.Voice && SL.Voice.setSinks) SL.Voice.setSinks(outs.filter(Boolean));
      if (SL.Player && SL.Player.setSink) SL.Player.setSink(outs[0] || '');
    },

    async openLogs() {
      const modal = $('#modal-logs');
      if (!modal) return;
      const settings = $('#modal-settings');
      if (settings && !settings.hidden) settings.hidden = true;
      modal.hidden = false;
      await this.loadLogs();
    },

    async loadLogs() {
      const view = $('#logs-view');
      const pathEl = $('#logs-modal-path');
      try {
        const [text, path] = await Promise.all([window.sl.logsTail(300), window.sl.logsPath()]);
        if (view) {
          view.textContent = String(text || '').trim() || 'Логов пока нет — зайди в комнату и вернись сюда.';
          view.scrollTop = view.scrollHeight;
        }
        if (pathEl) pathEl.textContent = path || '';
      } catch (err) {
        if (view) view.textContent = 'Не удалось прочитать логи: ' + ((err && err.message) || err);
      }
    },

    /** Открыть настройки сразу на разделе TURN. */
    async openTurnSettings() {
      await this.openSettings();
      const sel = $('#set-turn-provider');
      if (sel && (sel.value === 'none' || !sel.value)) {
        sel.value = 'cloudflare';
        this.renderTurnUi();
      }
      const box = $('#set-turn-keyid');
      const parent = box && box.closest('details');
      if (parent) parent.open = true;
      if (box) {
        box.scrollIntoView({ block: 'center' });
        box.focus();
      }
      SL.toast('Вставь Cloudflare TURN Key ID и API Token, затем нажми «Проверить TURN»', 'info', 7000);
    },

    /** Аватар, масштаб, папка записей, горячие клавиши. */
    wireAvatarAndHotkeys() {
      const file = $('#set-avatar-file');
      this.on('#btn-avatar-pick', 'click', () => file && file.click());
      this.on('#set-avatar-file', 'change', async () => {
        const f = file && file.files && file.files[0];
        if (!f) return;
        const dataUrl = await new Promise((resolve) => {
          const img = new Image();
          const url = URL.createObjectURL(f);
          img.onload = () => {
            const size = 64;
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            const side = Math.min(img.width, img.height);
            ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/jpeg', 0.7));
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            resolve('');
          };
          img.src = url;
        });
        if (!dataUrl) return;
        const profile = { ...(SL.settings.profile || {}), avatar: dataUrl };
        await SL.saveSettings({ profile });
        this.renderAvatar();
        SL.toast('Аватар сохранён', 'ok', 2500);
      });
      this.on('#btn-avatar-clear', 'click', async () => {
        const profile = { ...(SL.settings.profile || {}), avatar: '' };
        await SL.saveSettings({ profile });
        this.renderAvatar();
      });

      this.on('#set-zoom', 'change', async (e) => {
        const scale = Number(e.target.value) || 1;
        await SL.saveSettings({ uiScale: scale });
        if (window.sl && window.sl.setZoom) window.sl.setZoom(scale);
      });

      this.on('#btn-record-dir', 'click', async () => {
        const res = await window.sl.pickFolder();
        if (!res || !res.ok) return;
        await SL.saveSettings({ recordDir: res.dir });
        const label = $('#record-dir-label');
        if (label) label.textContent = res.dir;
        SL.toast('Записи будут сохраняться в выбранную папку', 'ok', 3000);
      });

      // Горячие клавиши: перехватываем нажатие в поле
      const capture = (input, key) => {
        if (!input) return;
        input.addEventListener('keydown', async (e) => {
          e.preventDefault();
          if (e.code === 'Escape') return;
          if (['ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft'].includes(e.code)) return;
          const combo = {
            code: e.code,
            ctrl: e.ctrlKey || e.metaKey,
            shift: e.shiftKey,
            alt: e.altKey,
          };
          const hotkeys = { ...(SL.settings.hotkeys || {}), [key]: combo };
          await SL.saveSettings({ hotkeys });
          input.value = this.hotkeyLabel(combo);
        });
      };
      capture($('#set-hk-mic'), 'mic');
      capture($('#set-hk-sound'), 'sound');
      capture($('#set-hk-ptt'), 'ptt');
      this.on('#btn-hk-reset', 'click', async () => {
        await SL.saveSettings({ hotkeys: {} });
        this.fillHotkeys();
        SL.toast('Горячие клавиши сброшены', 'info', 2500);
      });
    },

    hotkeyLabel(hk) {
      if (!hk || !hk.code) return '';
      const parts = [];
      if (hk.ctrl) parts.push('Ctrl');
      if (hk.shift) parts.push('Shift');
      if (hk.alt) parts.push('Alt');
      const codeMap = { KeyV: 'V', KeyM: 'M', KeyD: 'D', Space: 'Пробел', Numpad0: 'Num0' };
      parts.push(codeMap[hk.code] || hk.code.replace(/^Key|^Digit/, ''));
      return parts.join('+');
    },

    fillHotkeys() {
      const hk = SL.settings.hotkeys || {};
      if ($('#set-hk-mic')) $('#set-hk-mic').value = this.hotkeyLabel(hk.mic) || 'Ctrl+Shift+M';
      if ($('#set-hk-sound')) $('#set-hk-sound').value = this.hotkeyLabel(hk.sound) || 'Ctrl+Shift+D';
      if ($('#set-hk-ptt')) $('#set-hk-ptt').value = this.hotkeyLabel(hk.ptt) || 'V';
    },

    renderAvatar() {
      const profile = SL.settings.profile || {};
      const box = $('#set-avatar-preview');
      if (box) {
        box.textContent = profile.avatar ? '' : SL.initials(profile.name || 'Я');
        box.style.backgroundImage = profile.avatar ? 'url(' + profile.avatar + ')' : '';
      }
      for (const id of ['#host-avatar', '#watch-avatar']) {
        const el = $(id);
        if (!el) continue;
        el.style.backgroundImage = profile.avatar ? 'url(' + profile.avatar + ')' : '';
        if (profile.avatar) el.textContent = '';
        else el.textContent = SL.initials(profile.name || 'Я');
      }
    },

    openSettings() {
      const modal = $('#modal-settings');
      $('#set-nick').value = SL.settings.nickname || '';

      const sel = $('#set-preset');
      sel.innerHTML = '';
      for (const [key, p] of Object.entries(SL.PRESETS)) {
        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = p.label;
        sel.appendChild(opt);
      }
      sel.value = SL.PRESETS[SL.settings.preset] ? SL.settings.preset : '1080p60';

      const curKbps = SL.settings.customBitrateKbps || (SL.settings.customBitrateMbps ? Math.round(SL.settings.customBitrateMbps * 1000) : null);
      $('#set-bitrate').value = curKbps == null ? '' : String(curKbps);
      const audio = $('#set-audio');
      audio.checked = !!SL.settings.shareAudio;
      audio.disabled = SL.info.audioLoopback === false;
      audio.parentElement.classList.toggle('is-disabled', SL.info.audioLoopback === false);

      this.fillDeviceLists();
      this.applyAudioDevices();
      if ($('#set-zoom')) $('#set-zoom').value = String(Number(SL.settings.uiScale) || 1);
      if ($('#record-dir-label')) {
        $('#record-dir-label').textContent = SL.settings.recordDir || 'по умолчанию (Видео)';
      }
      this.fillHotkeys();
      this.renderAvatar();
      const gain = $('#set-mic-gain');
      if (gain) {
        gain.value = String(Math.round((Number(SL.settings.micGain) || 1) * 100));
        const label = $('#mic-gain-value');
        if (label) label.textContent = gain.value + '%';
        gain.oninput = () => {
          if (label) label.textContent = gain.value + '%';
          if (SL.Noise) SL.Noise.setGain(Number(gain.value) / 100);
          SL.settings.micGain = Number(gain.value) / 100;
        };
      }
      const noise = $('#set-noise');
      if (noise) noise.value = SL.settings.noiseLevel || 'medium';
      const ptt = $('#set-ptt');
      if (ptt) ptt.checked = SL.settings.pttEnabled !== false;
      const roomPass = $('#set-room-pass');
      if (roomPass) roomPass.value = SL.settings.roomPassword || '';
      const appr = $('#set-approve');
      if (appr) appr.checked = !!SL.settings.requireApproval;
      const snd = $('#set-sounds');
      if (snd) snd.checked = SL.settings.sounds === true;
      $('#set-tray').checked = SL.settings.closeToTray !== false;
      $('#set-relay').checked = !!SL.settings.forceRelay;
      $('#set-stun').value = SL.settings.stunUrl || '';
      $('#set-autostart').checked = !!SL.settings.autostart;
      window.sl
        .getAutostart()
        .then((res) => {
          if (res && !res.dev) {
            $('#set-autostart').checked = !!res.openAtLogin;
          } else {
            $('#set-autostart').disabled = true;
            $('#set-autostart').parentElement.classList.add('is-disabled');
          }
        })
        .catch(() => {});

      const sig = SL.settings.signaling || {};
      $('#set-signal-server').value = sig.server || SL.Signal.defaultServer;
      const turn = SL.settings.turn || {};
      $('#set-turn-url').value = turn.url || '';
      $('#set-turn-user').value = turn.username || '';
      $('#set-turn-pass').value = turn.credential || '';

      window.sl
        .logsPath()
        .then((p) => {
          const el = $('#logs-path');
          if (el) el.textContent = p;
        })
        .catch(() => {});

      const info = $('#settings-info');
      info.textContent = `ScreenLink ${SL.info.version} · Electron ${SL.info.electron || '?'} · ${
        SL.info.platform === 'win32' ? 'Windows' : SL.info.platform
      } · системный звук: ${SL.info.audioLoopback ? 'да' : 'нет'}`;

      modal.hidden = false;
    },

    /* ── обновления ── */

    wireUpdates() {
      const btn = $('#btn-update');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        if (btn.dataset.ready === '1') {
          await window.sl.installUpdate();
          return;
        }
        if (btn.dataset.busy === '1') {
          SL.toast('Обновление скачивается, подожди немного', 'info', 3000);
          return;
        }
        // Ручная проверка: кнопка видна всегда.
        btn.dataset.busy = '1';
        const label = $('#update-label');
        if (label) label.textContent = 'Проверяем…';
        try {
          const res = await window.sl.checkUpdates();
          if (!res || res.status === 'dev') {
            SL.toast('Проверка обновлений работает только в установленной версии', 'info', 4000);
          } else if (res.status === 'error') {
            SL.toast('Не удалось проверить обновления: ' + (res.message || 'нет сети'), 'error', 5000);
          } else if (res.version && res.version === SL.info.version) {
            SL.toast('У тебя последняя версия ' + SL.info.version, 'ok', 3500);
          } else if (res.version) {
            SL.toast('Найдено обновление ' + res.version + ' — качаем…', 'info', 3500);
          }
        } catch (err) {
          SL.toast('Ошибка проверки: ' + ((err && err.message) || err), 'error', 5000);
        } finally {
          btn.dataset.busy = '0';
          const l2 = $('#update-label');
          if (l2 && btn.dataset.ready !== '1') l2.textContent = 'Обновления';
        }
      });
      window.sl.onUpdate((d) => this.onUpdateEvent(d));
    },

    onUpdateEvent(data) {
      const btn = $('#btn-update');
      const label = $('#update-label');
      if (!btn || !data) return;
      // Кнопка больше не скрывается: она либо предлагает обновление, либо проверяет его.
      btn.hidden = false;
      if (data.status === 'checking') {
        if (btn.dataset.ready !== '1') label.textContent = 'Проверяем…';
      } else if (data.status === 'available') {
        label.textContent = 'Качаем обновление…';
      } else if (data.status === 'progress') {
        label.textContent = `Обновление ${data.percent}%`;
      } else if (data.status === 'ready') {
        label.textContent = `Обновить до ${data.version}`;
        btn.dataset.ready = '1';
        btn.classList.add('is-ready');
        SL.toast(`Готово обновление ${data.version} — нажми «Обновить»`, 'ok', 7000);
      } else if (data.status === 'none') {
        if (btn.dataset.ready !== '1') {
          label.textContent = 'Обновлений нет';
          setTimeout(() => {
            if (btn.dataset.ready !== '1') label.textContent = 'Обновления';
          }, 4000);
        }
      } else if (data.status === 'error') {
        if (btn.dataset.ready !== '1') label.textContent = 'Обновления';
        console.warn('update error', data.message);
      }
    },
  });

  /* ───────────────────────── автотесты ───────────────────────── */

  SL.test = {
    async codec() {
      const out = { hasCS: typeof CompressionStream !== 'undefined', hasDS: typeof DecompressionStream !== 'undefined' };
      const text = JSON.stringify({ sdp: 'x'.repeat(12000), n: 42 });
      try {
        const bytes = new TextEncoder().encode(text);
        const gz = await SL.gzip(bytes);
        out.gzipLen = gz ? gz.length : null;
        out.rawLen = bytes.length;
        const packed = await SL.packMessage({ sdp: 'x'.repeat(12000), n: 42 });
        out.packedLen = packed.length;
        out.flag = packed[0];
        const back = await SL.unpackMessage(packed);
        out.unpackOk = back && back.n === 42;
        try {
          const gun = await SL.gunzip(gz);
          out.gunzipLen = gun ? gun.length : null;
        } catch (e) {
          out.gunzipError = String(e && e.message || e);
        }
      } catch (e) {
        out.error = String(e && e.message || e);
      }
      return out;
    },

    async startVoiceRoom(code) {
      await SL.loadSettings();
      await SL.saveSettings({ roomPassword: '', requireApproval: false });
      const res = await SL.Host.start({ voiceOnly: true, code, preset: '720p30' });
      SL.showScreen('share');
      SL.App.renderHost();
      SL.App.renderParticipants();
      return { ...res, participants: SL.Host.participants.length };
    },

    async masterMute() {
      $('#btn-master-mute').click();
      return {
        masterMuted: !!(SL.Voice && SL.Voice.masterMuted),
        micMuted: !!(SL.Voice && SL.Voice.muted),
        label: ($('#btn-master-mute') || {}).textContent,
      };
    },

    async sendChatTest(text) {
      await SL.App.sendChat(text, 'share');
      return chatLog.length;
    },

    /** Проверка: чат не стирается при выходе и возврате в комнату (без реального выхода). */
    async chatPersistTest() {
      const code = SL.App.chatKey();
      const before = chatLog.length;
      SL.App.pushChat({ nick: 'Тест', text: 'проверка сохранения', at: Date.now() });
      const saved = (chatStores[code] || []).map((m) => m.text).filter(Boolean);
      // Имитируем выход и повторный вход: чистим вид и подхватываем историю.
      chatRoom = '';
      chatLog = [];
      SL.App.loadRoomChat();
      const restored = chatLog.map((m) => m.text).filter(Boolean);
      return {
        code,
        before,
        total: chatLog.length,
        restored: restored.slice(-3),
        stored: saved.some((t) => t.includes('проверка сохранения')),
      };
    },

    async chatLog() {
      return chatLog.slice(-5).map((c) => c.nick + ': ' + c.text);
    },

    async kickGuest() {
      // Исключаем последнего гостя, чтобы первый остался для проверок.
      const guests = SL.Host.participants.filter((p) => !p.host);
      const guest = guests[guests.length - 1];
      if (!guest) return { ok: false };
      SL.Host.kick(guest.vid);
      return { ok: true, vid: guest.vid, left: SL.Host.participants.length };
    },

    async hostShareUi() {
      const preview = $('#host-preview');
      return {
        sharing: SL.Host.sharing,
        voiceOnly: SL.Host.voiceOnly,
        previewWidth: preview ? preview.videoWidth : 0,
        previewHeight: preview ? preview.videoHeight : 0,
        previewVisibility: preview ? preview.style.visibility : null,
        voiceStageHidden: $('#stage-voice') ? $('#stage-voice').hidden : null,
        sourceLabel: ($('#host-source-name') || {}).textContent,
        sources: SL.Host.sources,
        screen: SL.currentScreen,
      };
    },

    async sendReactionTest(emoji) {
      await SL.App.sendReaction(emoji || '👍');
      return reactionsSeen;
    },

    async reactionsSeen() {
      return reactionsSeen;
    },

    async recordToggleTest() {
      await SL.Host.toggleRecording();
      return SL.Host.recording;
    },

    async masterMuteDirect() {
      try {
        SL.App.toggleMasterMute();
        const after = SL.Voice ? SL.Voice.masterMuted : null;
        SL.App.toggleMasterMute();
        return { after, has: typeof SL.App.toggleMasterMute };
      } catch (e) {
        return { error: String((e && e.message) || e), has: typeof SL.App.toggleMasterMute };
      }
    },

    async createRoomTest(name) {
      await SL.loadSettings();
      $('#btn-new-room').click();
      $('#room-name').value = name;
      $('#room-password').value = '';
      $('#room-approve').checked = false;
      $('#btn-room-create').click();
      await new Promise((r) => setTimeout(r, 2500));
      return {
        code: SL.Host.code,
        roomName: SL.Host.roomName,
        myRooms: (SL.settings.myRooms || []).map((r) => ({ code: r.code, name: r.name })),
        participants: SL.Host.participants.length,
      };
    },

    async roomsState() {
      return {
        code: SL.Host.code,
        roomName: SL.Host.roomName,
        myRooms: (SL.settings.myRooms || []).map((r) => ({ code: r.code, name: r.name })),
        recent: (SL.settings.recentRooms || []).map((r) => ({ code: r.code, name: r.name })),
        participants: SL.Host.participants.length,
      };
    },

    async reopenFromMyRooms() {
      const room = (SL.settings.myRooms || [])[0];
      if (!room) return { error: 'нет сохранённых комнат' };
      await SL.App.startNamedRoom(room);
      await new Promise((r) => setTimeout(r, 2200));
      return { code: SL.Host.code, roomName: SL.Host.roomName };
    },

    async pingRoom() {
      return SL.Viewer.ping(6000);
    },

    async rejoinTest(code) {
      SL.App.leaveRoom();
      await new Promise((r) => setTimeout(r, 800));
      await SL.App.go('watch');
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(code);
      await SL.App.joinFromUi();
      // Ростер приходит не мгновенно, особенно через публичные серверы.
      for (let i = 0; i < 14 && SL.Viewer.participants.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
      return { active: SL.Viewer.active, participants: SL.Viewer.participants.length };
    },

    async setAutoApprove(on) {
      autoApprove = !!on;
      return autoApprove;
    },

    async startRoomWithApproval(code) {
      await SL.loadSettings();
      await SL.saveSettings({ roomPassword: '', requireApproval: true });
      const res = await SL.Host.start({ voiceOnly: true, code, preset: '720p30' });
      SL.showScreen('share');
      SL.App.renderHost();
      return { ...res, approval: SL.settings.requireApproval };
    },

    async buttonsProbe() {
      const out = { errors: window.__slErrors.slice(0, 8) };
      const settingsBtn = $('#btn-settings');
      out.settingsBtn = !!settingsBtn;
      if (settingsBtn) {
        settingsBtn.click();
        await new Promise((r) => setTimeout(r, 250));
        out.settingsOpen = !$('#modal-settings').hidden;
        $('#modal-settings').hidden = true;
      }
      const updateBtn = $('#btn-update');
      out.updateHidden = updateBtn ? updateBtn.hidden : null;
      if (updateBtn) {
        let toasted = false;
        const origToast = SL.toast;
        SL.toast = (...args) => {
          toasted = true;
          return origToast(...args);
        };
        updateBtn.click();
        await new Promise((r) => setTimeout(r, 250));
        SL.toast = origToast;
        out.updateClickHandled = toasted || updateBtn.dataset.ready === '1';
      }
      const clicks = {};
      const tryClick = async (id, check) => {
        const el = $(id);
        if (!el) {
          clicks[id] = 'нет элемента';
          return;
        }
        try {
          el.click();
          await new Promise((r) => setTimeout(r, 200));
          clicks[id] = check ? check() : 'ok';
        } catch (e) {
          clicks[id] = 'ошибка: ' + ((e && e.message) || e);
        }
      };

      await tryClick('#btn-new-room', () => ($('#modal-room').hidden ? 'модал не открылся' : 'модал открыт'));
      $('#modal-room').hidden = true;
      await tryClick('#btn-profile-edit', () => ($('#profile-setup').hidden ? 'форма не открылась' : 'форма открыта'));
      await tryClick('#btn-mic-watch', () => 'нажато');
      await tryClick('#btn-voice-master', () => (SL.Voice.masterMuted ? 'звук выкл' : 'звук вкл'));
      await tryClick('#chat-send', () => 'нажато');
      await tryClick('#btn-invite', () => 'нажато');
      out.clicks = clicks;

      // Сценарий комнаты: создали → остались в комнате → видно приглашение
      const created = await SL.test.createRoomTest('Проверка баннера');
      out.room = created;
      out.screenAfterCreate = SL.currentScreen;
      out.sideCode = ($('#room-code') || {}).textContent;
      out.hostCodeText = SL.Host.codeText;
      out.hostCode = SL.Host.code;
      out.signalMode = SL.Host.signalMode;
      out.roomTitle = ($('#room-title') || {}).textContent;
      // повторное «Открыть» той же комнаты не должно её пересоздавать
      const beforeCode = SL.Host.code;
      const saved = (SL.settings.myRooms || [])[0];
      await SL.App.startNamedRoom(saved);
      await new Promise((r) => setTimeout(r, 500));
      out.reopenStable = beforeCode === SL.Host.code && ($('#room-code') || {}).textContent === SL.Host.codeText;
      out.inviteModalOpen = !$('#modal-qr').hidden;
      out.qrCode = ($('#qr-code') || {}).textContent;
      out.inviteLinkShown = ($('#qr-link-input') || {}).value;

      // кнопки копирования реально копируют код и ссылку
      const toasts = [];
      $('#btn-copy-qr-code').click();
      await new Promise((r) => setTimeout(r, 250));
      toasts.push((SL.$('#toasts') && SL.$('#toasts').textContent) || '');
      $('#btn-copy-qr-link').click();
      await new Promise((r) => setTimeout(r, 250));
      toasts.push((SL.$('#toasts') && SL.$('#toasts').textContent) || '');
      out.toasts = toasts;
      out.qrRendered = !!$('#qr-canvas').querySelector('svg');
      $('#modal-qr').hidden = true;

      // Ушли на главный — виден баннер «ты в комнате» с кодом
      SL.App.go('home');
      await new Promise((r) => setTimeout(r, 200));
      out.bannerVisible = !$('#home-room-banner').hidden;
      out.bannerCode = ($('#home-room-code') || {}).textContent;
      out.bannerTitle = ($('#home-room-title') || {}).textContent;

      // Вернуться в комнату
      $('#home-room-back').click();
      await new Promise((r) => setTimeout(r, 200));
      out.backToRoom = SL.currentScreen;

      // состояние защиты комнаты
      out.protectFresh = ($('#room-protect-text') || {}).textContent;
      await SL.saveSettings({ roomPassword: 'x', requireApproval: true });
      SL.App.renderRoomProtection();
      out.protectLocked = ($('#room-protect-text') || {}).textContent;
      out.openBtnVisible = !$('#btn-open-room').hidden;
      $('#btn-open-room').click();
      await new Promise((r) => setTimeout(r, 200));
      out.protectAfterOpen = ($('#room-protect-text') || {}).textContent;
      out.passwordCleared = !SL.settings.roomPassword && !SL.settings.requireApproval;

      // устройства в настройках
      SL.App.openSettings();
      await new Promise((r) => setTimeout(r, 600));
      out.micOptions = $('#set-mic-device') ? $('#set-mic-device').options.length : 0;
      $('#btn-open-logs').click();
      await new Promise((r) => setTimeout(r, 700));
      out.logsModalOpen = !$('#modal-logs').hidden;
      out.logsTextLen = ($('#logs-view') || {}).textContent ? $('#logs-view').textContent.length : 0;
      out.logsPathShown = ($('#logs-modal-path') || {}).textContent;
      $('#modal-logs').hidden = true;
      out.outputOptions = $('#set-outputs') ? $('#set-outputs').options.length : 0;
      out.outputMultiple = $('#set-outputs') ? $('#set-outputs').multiple : null;
      $('#modal-settings').hidden = true;

      SL.App.leaveRoom();
      out.errorsAfter = window.__slErrors.slice(0, 8);
      return out;
    },

    async setMicGainTest(value) {
      await SL.saveSettings({ micGain: value });
      if (SL.Noise) SL.Noise.setGain(value);
      return SL.Noise ? SL.Noise.stats() : null;
    },

    async shareDiagTest() {
      return SL.Host.shareDiag ? SL.Host.shareDiag() : null;
    },

    async voiceDiagTest() {
      return SL.Voice && SL.Voice.diag ? SL.Voice.diag() : null;
    },

    async checkRoomTest(code) {
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(code);
      const res = await SL.App.checkRoom();
      return { res: res || null, text: ($('#join-status') || {}).textContent || '' };
    },

    async turnTest() {
      const status = () => (($('#turn-status') || {}).textContent) || '';
      const r1 = await SL.App.checkTurn();
      const s1 = status();
      const prev = JSON.parse(JSON.stringify(SL.settings.turn || {}));
      await SL.saveSettings({ turn: { provider: 'cloudflare', keyId: 'fake-key', apiToken: 'fake-token', url: '', username: '', credential: '' } });
      const r2 = await SL.App.refreshTurn(true);
      const r3 = await SL.App.checkTurn();
      const s3 = status();
      await SL.saveSettings({ turn: prev });
      return { noTurn: r1, noTurnStatus: s1, cf: r2, cfCheck: r3, cfStatus: s3 };
    },

    async updateBtnTest() {
      const btn = document.querySelector('#btn-update');
      if (!btn) return { error: 'кнопки нет' };
      const label = document.querySelector('#update-label');
      const r = btn.getBoundingClientRect();
      const before = { hidden: btn.hidden, label: label ? label.textContent : '', w: Math.round(r.width) };
      // Имитируем событие «доступно обновление» и «обновлений нет».
      SL.App.onUpdateEvent({ status: 'available' });
      const afterAvailable = { hidden: btn.hidden, label: label ? label.textContent : '' };
      SL.App.onUpdateEvent({ status: 'none' });
      const afterNone = { hidden: btn.hidden, label: label ? label.textContent : '' };
      // Ручная проверка (в dev вернёт status=dev)
      let manual = null;
      try {
        manual = await window.sl.checkUpdates();
      } catch (err) {
        manual = { error: String((err && err.message) || err) };
      }
      return { before, afterAvailable, afterNone, manual };
    },

    /** Проверка рисования: включение, штрих, приём у зрителя, очистка. */
    /** Проверка каналов: создание, переключение, отдельная история. */
    async channelsTest() {
      const before = SL.App.getChannels().length;
      await SL.App.createChannel('тест-' + Math.random().toString(36).slice(2, 5));
      const after = SL.App.getChannels().length;
      const current = SL.App.channel;
      const prev = SL.App.getChannels()[0].id;
      SL.App.setChannel(prev);
      const switched = SL.App.channel === prev;
      const key = SL.App.chatKey(prev);
      SL.App.setChannel(current);
      return { before, after, created: after > before, switched, key };
    },

    /** Проверка ролей, друзей и гостевой демонстрации (API и хранилище). */
    async socialTest() {
      const code = await SL.Friends.ensureCode();
      await SL.Friends.add('ABCDEFGH', 'Тест');
      const list = SL.Friends.list();
      const hist = SL.Friends.pushHistory('ABCDEFGH', { mine: true, text: 'привет', at: Date.now() });
      SL.Friends.clearUnread('ABCDEFGH');
      const hist2 = SL.Friends.history('ABCDEFGH');
      await SL.Friends.remove('ABCDEFGH');
      return {
        code,
        codeLen: code.length,
        friendsAdded: list.some((f) => f.code === 'ABCDEFGH'),
        history: hist.length,
        historyRestored: hist2.length >= 1,
        roleApi: typeof SL.Host.setRole === 'function' && typeof SL.Viewer.requestKick === 'function',
        guestApi: typeof SL.Host.startGuestShare === 'function' && typeof SL.Player.addGuestTrack === 'function',
      };
    },

    async annTest() {
      if (!SL.Ann) return { error: 'нет модуля рисования' };
      SL.Ann.init({ host: true, send: (m) => { this._annSent = (this._annSent || []).concat([m]); } });
      const on = SL.Ann.setActive(true);
      const canvas = document.querySelector('#share-room canvas.ann');
      if (!canvas) return { error: 'нет canvas' };
      const r = canvas.getBoundingClientRect();
      const fire = (type, x, y) => canvas.dispatchEvent(new PointerEvent(type, { clientX: r.left + x, clientY: r.top + y, bubbles: true }));
      fire('pointerdown', 10, 10);
      fire('pointermove', 60, 40);
      fire('pointermove', 120, 80);
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      const sent = (this._annSent || []).filter((m) => m.op === 'stroke').length;
      // у зрителя: приём
      const before = SL.Ann.count;
      SL.Ann.receive({ t: 'ann', op: 'stroke', tool: 'pen', color: '#fff', width: 3, pts: [[0.1, 0.1], [0.5, 0.5]] });
      const after = SL.Ann.count;
      SL.Ann.clear();
      const cleared = SL.Ann.count;
      SL.Ann.setActive(false);
      return { active: on, sent, received: after > before, cleared, tool: SL.Ann.tool };
    },

    async layoutProbe() {
      const sel = ['.dc-rail', '.dc-channels', '.dc-center', '.dc-members', '.dc-chat', '.room-controls'];
      const out = {};
      for (const s of sel) {
        const el = document.querySelector('#share-room ' + s);
        if (!el) {
          out[s] = null;
          continue;
        }
        const r = el.getBoundingClientRect();
        out[s] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      }
      // пересечения колонок
      const cols = ['.dc-rail', '.dc-channels', '.dc-center', '.dc-members']
        .map((s) => [s, document.querySelector('#share-room ' + s)])
        .filter(([, el]) => el)
        .map(([s, el]) => [s, el.getBoundingClientRect()]);
      const overlaps = [];
      for (let i = 0; i < cols.length; i++) {
        for (let j = i + 1; j < cols.length; j++) {
          const [n1, r1] = cols[i];
          const [n2, r2] = cols[j];
          const ox = Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left);
          const oy = Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top);
          if (ox > 2 && oy > 2) overlaps.push(n1 + ' ↔ ' + n2 + ' (' + Math.round(ox) + '×' + Math.round(oy) + ')');
        }
      }
      out.overlaps = overlaps;
      out.window = { w: innerWidth, h: innerHeight };
      const ub = document.querySelector('#share-room .room-userbar');
      out.userbar = ub
        ? {
            w: Math.round(ub.getBoundingClientRect().width),
            clipped: ub.scrollWidth > ub.clientWidth + 1,
            kids: Array.from(ub.children).map((c) => Math.round(c.getBoundingClientRect().right - ub.getBoundingClientRect().right)),
          }
        : null;
      const ctl = document.querySelector('#share-room .room-controls');
      out.controls = ctl
        ? {
            w: Math.round(ctl.getBoundingClientRect().width),
            sw: ctl.scrollWidth,
            cw: ctl.clientWidth,
            kids: Array.from(ctl.children).map((c) => ({
              id: c.id,
              w: Math.round(c.getBoundingClientRect().width),
              right: Math.round(c.getBoundingClientRect().right),
            })),
            clipped: ctl.scrollWidth > ctl.clientWidth + 1,
          }
        : null;
      const roomEl = document.querySelector('#share-room');
      out.roomOverflowX = roomEl ? roomEl.scrollWidth - roomEl.clientWidth : 0;
      out.labelsVisible = Array.from(document.querySelectorAll('#share-room .ctl-btn span')).filter(
        (e) => e.offsetParent !== null,
      ).length;
      // Кнопка обновления: временно показываем и проверяем, что она целиком в окне.
      const upd = document.querySelector('#btn-update');
      if (upd) {
        const wasHidden = upd.hidden;
        upd.hidden = false;
        const r = upd.getBoundingClientRect();
        out.updateBtn = {
          visible: r.width > 0 && r.height > 0,
          inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
          x: Math.round(r.left),
          y: Math.round(r.top),
          w: Math.round(r.width),
        };
        upd.hidden = wasHidden;
      }
      const sub = document.querySelector('#host-sub');
      out.statusVisible = !!(sub && sub.offsetParent !== null);
      return out;
    },

    async signalTest() {
      const owner = SL.Host.voiceOnly || SL.Host.sharing;
      const st = owner ? SL.Host.signalState : SL.Viewer.signalState;
      return {
        ...st,
        myVer: (SL.info && SL.info.version) || '',
        peers: (SL.Viewer.active ? SL.Viewer.participants : SL.Host.participants).map((p) => ({ nick: p.nick, ver: p.ver || '' })),
        peerVersions: owner ? SL.Host.peerVersions : [],
      };
    },

    async rosterStates() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      const roster = isOwner ? SL.Host.participants : SL.Viewer.participants;
      return roster.map((p) => ({ nick: p.nick, mic: p.mic, deaf: p.deaf }));
    },

    async roomUi() {
      return {
        voiceRoomVisible: $('#voice-room') ? !$('#voice-room').hidden : null,
        code: ($('#voice-code') || {}).textContent,
        buttons: SL.$$('#voice-room .btn').map((b) => b.textContent.trim()),
        headerExit: $('#btn-room-exit') ? !$('#btn-room-exit').hidden : null,
        headerBadge: ($('#room-badge') || {}).textContent,
        participants: SL.$$('#voice-participants .participant-card').length,
      };
    },

    async startRoomWithPassword(code, password) {
      await SL.loadSettings();
      await SL.saveSettings({ roomPassword: password });
      const res = await SL.Host.start({ voiceOnly: true, code, preset: '720p30' });
      SL.showScreen('share');
      SL.App.renderHost();
      return { ...res, password: SL.settings.roomPassword };
    },

    async joinWithPassword(code, password) {
      await SL.loadSettings();
      SL.App.go('watch');
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(code);
      const pw = $('#join-password');
      if (pw) pw.value = password;
      await SL.App.joinFromUi();
      await new Promise((r) => setTimeout(r, 3000));
      return { active: SL.Viewer.active, participants: SL.Viewer.participants.length };
    },

    async micOn() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      if (isOwner) await SL.Host.enableMic();
      else await SL.Viewer.enableMic();
      SL.App.renderParticipants();
      return SL.Voice.stats();
    },

    async roomSnapshot() {
      const isOwner = SL.Host.voiceOnly || SL.Host.sharing;
      return {
        role: isOwner ? 'host' : 'viewer',
        signalMode: isOwner ? SL.Host.signalMode : SL.Viewer.signalMode,
        participants: isOwner ? SL.Host.participants : SL.Viewer.participants,
        voice: SL.Voice.stats(),
        traffic: await SL.Voice.traffic(),
        micOn: SL.Voice.micOn,
        playerHidden: $('#player') ? $('#player').hidden : null,
        voiceRoomHidden: $('#voice-room') ? $('#voice-room').hidden : null,
        videos: SL.Player.videoCount,
        player: SL.Player.snapshot(),
      };
    },

    async startSharingInRoom() {
      const sources = await window.sl.listSources();
      const screen = sources.find((s) => s.kind === 'screen');
      return SL.Host.startSharing({
        screens: [{ id: screen.id, name: screen.name }],
        camera: null,
        systemAudio: true,
        preset: '720p30',
      });
    },

    async stopSharingRoom() {
      await SL.Host.stopSharing();
      return { sharing: SL.Host.sharing, voiceOnly: SL.Host.voiceOnly };
    },

    async uiHome() {
      const share = $('#btn-share');
      return {
        screen: SL.currentScreen,
        version: ($('#app-version') || {}).textContent,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        title: ($('.hero h1') || {}).textContent,
        shareBtn: share ? share.textContent.replace(/\s+/g, ' ').trim() : null,
      };
    },

    async uiPicker() {
      $('#btn-share').click();
      await new Promise((r) => setTimeout(r, 3000));
      const cards = SL.$$('#picker-grid .src');
      const notSelected = cards.find((c) => !c.classList.contains('is-selected')) || cards[0];
      if (notSelected) notSelected.click();
      return {
        open: SL.Picker.isOpen(),
        cards: cards.length,
        withThumbnails: cards.filter((c) => /data:image/.test((c.querySelector('.src-thumb') || {}).style.backgroundImage || '')).length,
        tabs: SL.$$('#picker-tabs .seg-btn').map((b) => b.textContent),
        startEnabledAfterSelect: !$('#btn-start-share').disabled,
        hint: $('#picker-hint').textContent,
      };
    },

    async uiCamera() {
      const tab = Array.from(document.querySelectorAll('#picker-tabs .seg-btn')).find(
        (b) => b.dataset.kind === 'camera',
      );
      // Камера убрана из демонстрации: вкладки больше нет.
      if (!tab) return { removed: true };
      tab.click();
      await new Promise((r) => setTimeout(r, 2500));
      const video = $('#cam-preview-video');
      return {
        paneVisible: !$('#picker-camera').hidden,
        gridHidden: $('#picker-grid').hidden,
        devices: $('#picker-camera-device').options.length,
        previewWidth: video ? video.videoWidth : 0,
        note: ($('#cam-preview-note') || {}).textContent,
        startEnabled: !$('#btn-start-share').disabled,
      };
    },

    async uiShare() {
      SL.Picker.close();
      await SL.loadSettings();
      const sources = await window.sl.listSources();
      const screen = sources.find((s) => s.kind === 'screen');
      await SL.Host.start({
        screens: [{ id: screen.id, name: screen.name }],
        camera: null,
        mic: null,
        systemAudio: true,
        preset: '1080p60',
        code: 'UISHOT22',
      });
      SL.showScreen('share');
      SL.App.renderHost();
      await new Promise((r) => setTimeout(r, 1200));
      SL.App.openQr();
      await new Promise((r) => setTimeout(r, 400));
      const qrSvg = $('#qr-canvas').querySelector('svg');
      $('#modal-qr').hidden = true;
      await new Promise((r) => setTimeout(r, 400));
      return {
        screen: SL.currentScreen,
        code: $('#room-code').textContent,
        sources: SL.Host.sources.length,
        previewReady: !!$('#host-preview').videoWidth,
        qrRendered: !!qrSvg,
        inviteLink: SL.Host.inviteLink,
        timer: ($('#room-timer') || {}).textContent,
        muteProbe: await (async () => {
          const btn = $('#btn-master-mute');
          if (!btn) return { error: 'no button' };
          btn.click();
          await new Promise((r) => setTimeout(r, 150));
          const on = SL.Voice ? SL.Voice.masterMuted : null;
          btn.click();
          await new Promise((r) => setTimeout(r, 150));
          const off = SL.Voice ? SL.Voice.masterMuted : null;
          return { on, off };
        })(),
        controls: ['#ctl-screen', '#ctl-camera', '#ctl-mic', '#ctl-sound', '#ctl-leave'].filter((id) => !!$(id)).length,
        stageParticipants: SL.$('#stage-participants .participant-card').length,
      };
    },

    async uiVoiceRoom(code) {
      SL.App.go('watch');
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(code);
      await SL.App.joinFromUi();
      await new Promise((r) => setTimeout(r, 3000));
      return {
        screen: SL.currentScreen,
        voiceRoomVisible: $('#voice-room') ? !$('#voice-room').hidden : null,
        code: ($('#voice-code') || {}).textContent,
        headerExit: $('#btn-room-exit') ? !$('#btn-room-exit').hidden : null,
        headerBadge: ($('#room-badge') || {}).textContent,
        buttons: SL.$('#voice-room .btn').map((b) => b.textContent.trim()),
      };
    },

    async uiWatch() {
      SL.App.go('watch');
      $('#join-code').value = 'ABCD-EFGH';
      $('#btn-join').click();
      await new Promise((r) => setTimeout(r, 2500));
      const status = ($('#join-status') || {}).textContent;
      SL.Viewer.leave();
      SL.App.showJoin();
      return { screen: SL.currentScreen, status, joinVisible: !$('#join-box').hidden };
    },

    async uiSettings() {
      SL.App.go('home');
      SL.App.openSettings();
      await new Promise((r) => setTimeout(r, 300));
      return {
        open: !$('#modal-settings').hidden,
        preset: $('#set-preset').value,
        signalServer: $('#set-signal-server').value,
        tray: $('#set-tray').checked,
      };
    },

    async captureProbe() {
      const sources = await window.sl.listSources();
      if (!sources.length) return { ok: false, error: 'нет источников захвата' };

      // Каждый экран захватываем так же, как в комнате, и сверяем пропорции.
      const captures = [];
      for (const src of sources.filter((s) => s.kind === 'screen')) {
        try {
          await window.sl.selectSource(src.id, false);
          const m = await navigator.mediaDevices.getDisplayMedia({
            video: { resizeMode: 'none', frameRate: { ideal: 30, max: 30 } },
          });
          const t = m.getVideoTracks()[0];
          const st = t ? t.getSettings() : {};
          const f = await grabFrame(m);
          captures.push({
            id: src.id,
            size: src.size ? src.size.width + '×' + src.size.height : '',
            settings: st.width + '×' + st.height,
            frame: f.width + '×' + f.height,
            aspectMatch:
              !!st.width && !!st.height && !!f.width && !!f.height
                ? Math.abs(st.width / st.height - f.width / f.height) < 0.02
                : false,
          });
          for (const tr of m.getTracks()) tr.stop();
        } catch (err) {
          captures.push({ id: src.id, error: String((err && err.message) || err) });
        }
      }

      const screen = sources.find((s) => s.kind === 'screen') || sources[0];
      await window.sl.selectSource(screen.id, true);
      const t0 = performance.now();
      const media = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 60, max: 60 } },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          restrictOwnAudio: true,
          suppressLocalAudioPlayback: true,
        },
      });
      const grabMs = Math.round(performance.now() - t0);
      const vt = media.getVideoTracks()[0];
      const at = media.getAudioTracks()[0];
      // Проверяем, применяется ли подавление эха к системному звуку.
      let ecProbe = null;
      try {
        const m2 = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 10, max: 10 } },
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        const t2 = m2.getAudioTracks()[0];
        const s2 = t2 ? t2.getSettings() : {};
        const c2 = t2 && t2.getCapabilities ? t2.getCapabilities() : {};
        ecProbe = {
          echoCancellation: s2.echoCancellation,
          noiseSuppression: s2.noiseSuppression,
          autoGainControl: s2.autoGainControl,
          capEC: c2.echoCancellation,
          capRestrict: c2.restrictOwnAudio,
        };
        for (const tr of m2.getTracks()) tr.stop();
      } catch (err) {
        ecProbe = { error: String((err && err.message) || err) };
      }
      const frame = await grabFrame(media);
      const sdp = await rtcProbe(media);
      for (const t of media.getTracks()) t.stop();
      return {
        ok: !!vt && frame.mean > 1,
        platform: window.sl.platform,
        screens: sources.filter((s) => s.kind === 'screen').length,
        windows: sources.filter((s) => s.kind === 'window').length,
        audio: at ? { label: at.label, settings: at.getSettings() } : null,
        frame,
        sdp,
        captures,
        ecProbe,
        captureOk: captures.length > 0 && captures.every((c) => !c.error && c.aspectMatch),
        grabMs,
      };
    },

    /** Зум плеера: кнопки, подпись процентов, сброс. */
    async zoomTest() {
      const zin = document.querySelector('#btn-zoom-in');
      const zout = document.querySelector('#btn-zoom-out');
      const zr = document.querySelector('#btn-zoom-reset');
      const box = document.querySelector('#zoom-box');
      if (!zin || !zout || !zr || !box) return { error: 'нет кнопок зума' };
      const snap = () => ({ label: zr.textContent, transform: box.style.transform });
      const before = snap();
      zin.click();
      zin.click();
      const zoomed = snap();
      zout.click();
      const afterOut = snap();
      zr.click();
      const reset = snap();
      return { before, zoomed, afterOut, reset };
    },

    async startHost(code) {
      await SL.loadSettings();
      await SL.saveSettings({ roomPassword: '' });
      const params = new URLSearchParams(location.search);
      const preset = params.get('preset') || '720p30';
      const sourceMode = params.get('source') || 'screen';
      const screensCount = Number(params.get('screens') || 0);
      const withMic = params.get('mic') === '1';

      const sources = await window.sl.listSources();
      const screens = sources.filter((s) => s.kind === 'screen');
      let payload;
      if (sourceMode === 'camera') {
        payload = { screens: [], camera: { deviceId: null }, mic: withMic ? { deviceId: null } : null };
      } else {
        const take = screensCount > 0 ? screens.slice(0, screensCount) : screens.slice(0, 1);
        payload = {
          screens: take.map((s) => ({ id: s.id, name: s.name })),
          camera: params.get('camera') === '1' ? { deviceId: null } : null,
          mic: withMic ? { deviceId: null } : null,
        };
      }
      const res = await SL.Host.start({ ...payload, systemAudio: true, preset, code });
      SL.showScreen('share');
      SL.App.renderHost();
      return { ...res, sources: SL.Host.sources, viewers: SL.Host.viewers.length };
    },

    async join(code) {
      await SL.loadSettings();
      SL.App.go('watch');
      const input = $('#join-code');
      if (input) input.value = SL.formatCode(code);
      await SL.App.joinFromUi();
      return { code, screen: SL.currentScreen, self: !!SL.Viewer.active };
    },

    async hostStats() {
      const v = SL.Host.viewers[0];
      return {
        sharing: SL.Host.sharing,
        code: SL.Host.code,
        sources: SL.Host.sources,
        viewers: SL.Host.viewers.length,
        perViewer: SL.Host.viewers.map((x) => ({
          nick: x.nick,
          kbps: x.stat.kbps,
          fps: x.stat.fps,
          rtt: x.stat.rtt,
          state: x.pc.connectionState,
        })),
        sentKbps: v ? v.stat.kbps : 0,
        fps: v ? v.stat.fps : 0,
        rtt: v ? v.stat.rtt : null,
        res: v ? [v.stat.width, v.stat.height] : null,
        limit: v ? v.stat.limit : null,
        maxKbps: v ? v.stat.maxKbps : null,
        codec: v ? v.stat.codec : null,
      };
    },

    async viewerStats() {
      return SL.Viewer.stats;
    },

    async viewerUi() {
      const snap = SL.Player.snapshot();
      return {
        videoWidth: snap.mainWidth,
        playerVisible: $('#player') ? !$('#player').hidden : false,
        joinHidden: $('#join-box') ? $('#join-box').hidden : false,
        hostName: ($('#ov-host-name') || {}).textContent,
        screen: SL.currentScreen,
        player: snap,
        chips: SL.$$('#player-chips .chip').length,
      };
    },

    async playerMode(mode) {
      return SL.Player.setMode(mode);
    },

    async applySourcesTest(kind) {
      const sources = await window.sl.listSources();
      if (kind === 'camera') {
        return SL.Host.applySources({ screens: [], camera: { deviceId: null }, mic: null, systemAudio: false });
      }
      const target = sources.find((s) => s.kind === 'window') || sources.find((s) => s.kind === 'screen');
      return SL.Host.applySources({
        screens: [{ id: target.id, name: target.name }],
        camera: null,
        mic: null,
        systemAudio: true,
      });
    },

    async controlUi() {
      return { state: SL.Viewer.control, hostAllowed: SL.Host.viewers.some((v) => v.controlAllowed) };
    },

    async requestControl() {
      $('#btn-control').click();
      return SL.Viewer.control;
    },

    async sendTestInput() {
      // Только перемещение: тест не должен «кликать» по рабочему столу.
      SL.Viewer.sendInput([{ type: 'move', x: 0.5, y: 0.5 }]);
      return true;
    },

    async inputCount() {
      return window.sl.inputCount();
    },

    async recordToggle() {
      await SL.Host.toggleRecording();
      return { recording: SL.Host.recording };
    },

    async toggleRecord() {
      await SL.Host.toggleRecording();
      return { recording: SL.Host.recording };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => App.init());
  } else {
    App.init();
  }
})();
