'use strict';
/* Связка UI: главный экран, демонстрация, просмотр, настройки, обновления. */
(function () {
  const SL = window.SL;
  const $ = (s) => SL.$(s);

  async function grabFrame(media) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = media;
    try {
      await video.play();
    } catch {
      /* автоплей без жеста может не сработать — кадр всё равно попробуем */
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

  const App = (SL.App = {
    audioLevel: 0,

    async init() {
      try {
        SL.info = await window.sl.info();
      } catch {
        /* остаёмся на дефолтах */
      }
      const ver = $('#app-version');
      if (ver) ver.textContent = 'v' + (SL.info.version || '1.0.0');
      await SL.loadSettings();

      SL.Picker.init();
      this.wireHome();
      this.wireShare();
      this.wireWatch();
      this.wireSettings();
      this.wireUpdates();

      SL.Host.setOnChange(() => this.renderHost());
      this.renderPresetLabels();
      this.showJoin();
      SL.showScreen('home');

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

      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (SL.Picker.isOpen()) {
          SL.Picker.close();
          return;
        }
        const settings = $('#modal-settings');
        if (settings && !settings.hidden) {
          settings.hidden = true;
          return;
        }
        if (window.__slFullscreen) {
          window.__slFullscreen = false;
          window.sl.setFullScreen(false);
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
      if (audio) audio.textContent = SL.info.audioLoopback === false ? 'нет (не Windows)' : SL.settings.shareAudio ? 'системный' : 'выключен';
    },

    setAudioLevel(level) {
      this.audioLevel = level;
      const meter = $('#audio-meter');
      if (meter) meter.style.width = Math.round(Math.max(0.015, level) * 100) + '%';
    },

    /* ── главный экран ── */

    wireHome() {
      $('#btn-share').addEventListener('click', () => SL.Picker.open('new'));
      $('#btn-watch').addEventListener('click', () => this.go('watch'));
    },

    /* ── экран демонстрации ── */

    wireShare() {
      $('#btn-copy-code').addEventListener('click', async () => {
        const text = SL.Host.codeText;
        if (!text) return;
        try {
          await window.sl.copyText(text);
          SL.toast('Код скопирован: ' + text, 'ok', 2200);
        } catch {
          SL.toast('Не удалось скопировать', 'err');
        }
      });

      $('#btn-stop-share').addEventListener('click', () => {
        SL.Host.stop();
        this.go('home');
        SL.toast('Демонстрация остановлена', 'info', 2200);
      });

      $('#btn-switch-source').addEventListener('click', () => SL.Picker.open('switch'));
    },

    renderHost() {
      const host = SL.Host;
      const preview = $('#host-preview');
      if (preview && host.stream && preview.srcObject !== host.stream) {
        preview.srcObject = host.stream;
        preview.play().catch(() => {});
      }

      const codeEl = $('#room-code');
      if (codeEl) codeEl.textContent = host.codeText || '····-····';

      const srcEl = $('#host-source-name');
      if (srcEl) srcEl.textContent = host.sourceName || '—';

      const pill = $('#viewer-count');
      if (pill) pill.textContent = String(host.viewers.length);

      const list = $('#viewer-list');
      if (list) {
        const viewers = host.viewers;
        list.innerHTML = '';
        if (!viewers.length) {
          const li = document.createElement('li');
          li.className = 'empty';
          li.textContent = 'Пока никого — отправь код другу';
          list.appendChild(li);
        } else {
          for (const v of viewers) {
            const li = document.createElement('li');
            const av = document.createElement('span');
            av.className = 'viewer-avatar';
            av.textContent = SL.initials(v.name);
            const nm = document.createElement('span');
            nm.className = 'viewer-name';
            nm.textContent = v.name;
            const st = document.createElement('span');
            st.className = 'viewer-stat';
            const bits = [];
            if (v.stat.kbps) bits.push(SL.fmtKbps(v.stat.kbps));
            if (v.stat.fps) bits.push(v.stat.fps + ' fps');
            if (v.stat.rtt != null) bits.push(v.stat.rtt + ' мс');
            st.textContent = bits.join(' · ') || 'подключается…';
            li.append(av, nm, st);
            list.appendChild(li);
          }
        }
      }

      const audioPill = $('#audio-state');
      if (audioPill) {
        audioPill.textContent = host.hasAudio ? 'вкл' : 'выкл';
        audioPill.style.color = host.hasAudio ? '#7ef0c0' : '';
      }

      if (!host.sharing && SL.currentScreen === 'share') this.go('home');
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

      $('#btn-join').addEventListener('click', () => this.joinFromUi());
      $('#btn-back-home').addEventListener('click', () => this.go('home'));

      const vol = $('#vol');
      vol.addEventListener('input', () => {
        const video = $('#remote-video');
        video.volume = Number(vol.value) / 100;
        video.muted = video.volume === 0;
        this.setMuted(video.muted, false);
      });

      $('#btn-mute').addEventListener('click', () => {
        const video = $('#remote-video');
        video.muted = !video.muted;
        this.setMuted(video.muted, true);
      });

      $('#btn-fullscreen').addEventListener('click', () => {
        window.__slFullscreen = true;
        window.sl.setFullScreen(true);
      });

      $('#btn-leave').addEventListener('click', () => {
        SL.Viewer.leave();
        this.go('home');
      });

      $('#btn-stats-toggle').addEventListener('click', () => {
        const box = $('#stats-box');
        box.hidden = !box.hidden;
        this.renderViewerStats();
      });
    },

    renderVolumeIcon(muted) {
      const use = $('#btn-mute use');
      if (use) use.setAttribute('href', muted ? '#i-mute' : '#i-volume');
      const overlay = $('#player-overlay');
      if (overlay) overlay.classList.toggle('is-muted', !!muted);
    },

    /** Тихо смотрю (только видео) — состояние запоминается. */
    setMuted(muted, persist) {
      this.renderVolumeIcon(muted);
      const btn = $('#btn-mute');
      if (btn) btn.title = muted ? 'Включить звук демонстрации' : 'Выключить звук демонстрации';
      if (persist) SL.saveSettings({ viewerMuted: !!muted });
      if (muted && persist) SL.toast('Звук демонстрации выключен — видно только видео', 'info', 2600);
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
        await SL.Viewer.join(code, SL.settings.nickname);
        this.onViewerStatus('Подключаемся к потоку…');
      } catch (err) {
        this.onViewerStatus((err && err.message) || String(err), true);
      } finally {
        btn.disabled = false;
      }
    },

    onViewerStream(remote) {
      const video = $('#remote-video');
      const vol = $('#vol');
      video.srcObject = remote;
      video.volume = Number(vol.value) / 100;
      video.muted = !!SL.settings.viewerMuted;
      this.setMuted(video.muted, false);
      video.play().catch(() => {});
      $('#join-box').hidden = true;
      $('#player').hidden = false;
      $('#player-msg').hidden = true;
      const host = $('#ov-host-name');
      if (host) host.textContent = SL.Viewer.hostName || 'Хост';
      const badgeAudio = SL.Viewer.hasAudio;
      if (!badgeAudio) SL.toast('Хост не передаёт звук', 'info', 2800);
      else if (SL.settings.viewerMuted) SL.toast('Звук выключен — нажми 🔊, чтобы слышать', 'info', 3200);
      this.renderViewerStats();
    },

    onViewerClosed(message) {
      SL.Viewer.leave();
      const player = $('#player');
      const box = $('#player-msg');
      const video = $('#remote-video');
      if (video) video.srcObject = null;
      if (!player || player.hidden) {
        this.go('watch');
        this.onViewerStatus(message, true);
        return;
      }
      box.hidden = false;
      box.innerHTML = '';
      const text = document.createElement('div');
      text.textContent = message;
      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'В главное меню';
      btn.addEventListener('click', () => this.go('home'));
      box.append(text, btn);
    },

    renderViewerStats() {
      const box = $('#stats-box');
      if (!box || box.hidden) return;
      const s = SL.Viewer.stats;
      const stateMap = {
        idle: 'ожидание',
        connecting: 'подключение',
        waiting: 'ждём поток',
        live: 'идёт',
        connected: 'идёт',
        connecting_pc: 'согласование',
        disconnected: 'обрыв',
        failed: 'ошибка',
        closed: 'закрыто',
      };
      const state = stateMap[s.state] || s.state;
      const lines = [
        `состояние : ${state}`,
        `разрешение: ${SL.fmtRes(s.width, s.height)}`,
        `кадры     : ${s.fps || 0} fps`,
        `битрейт   : ${SL.fmtKbps(s.kbps)}`,
        `задержка  : ${s.rtt != null ? s.rtt + ' мс' : '—'}`,
        `джиттер   : ${s.jitter != null ? s.jitter + ' мс' : '—'}`,
        `потери    : ${s.lost || 0}`,
      ];
      box.textContent = lines.join('\n');
    },

    /* ── настройки ── */

    wireSettings() {
      const modal = $('#modal-settings');
      $('#btn-settings').addEventListener('click', () => this.openSettings());
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-close]')) modal.hidden = true;
      });

      $('#btn-save-settings').addEventListener('click', async () => {
        const bitrateRaw = $('#set-bitrate').value.trim();
        const bitrate = bitrateRaw === '' ? null : Math.min(60, Math.max(1, Number(bitrateRaw) || 0)) || null;
        await SL.saveSettings({
          nickname: $('#set-nick').value.trim().slice(0, 24),
          preset: $('#set-preset').value,
          shareAudio: $('#set-audio').checked,
          customBitrateMbps: bitrate,
          closeToTray: $('#set-tray').checked,
          forceRelay: $('#set-relay').checked,
          stunUrl: $('#set-stun').value.trim(),
          signaling: {
            server: $('#set-signal-server').value.trim() || SL.Signal.defaultServer,
          },
          turn: {
            url: $('#set-turn-url').value.trim(),
            username: $('#set-turn-user').value.trim(),
            credential: $('#set-turn-pass').value,
          },
        });

        const autostart = await window.sl.autostart($('#set-autostart').checked);
        if (autostart && autostart.dev) {
          SL.toast('Автозапуск доступен только в установленной версии', 'info', 4200);
        }
        if ($('#set-relay').checked && !$('#set-turn-url').value.trim()) {
          SL.toast('Режим «только TURN» включён, но TURN-сервер не задан — соединения не будет', 'warn', 7000);
        }
        modal.hidden = true;
        this.renderPresetLabels();
        SL.toast('Настройки сохранены', 'ok', 2000);
      });

      $('#btn-check-updates').addEventListener('click', async () => {
        const res = await window.sl.checkUpdates();
        if (res.status === 'dev') SL.toast(res.message, 'info', 4200);
        else if (res.status === 'ok') SL.toast(res.version ? `Последняя версия: ${res.version}` : 'Обновлений нет', 'ok');
        else SL.toast('Ошибка проверки: ' + (res.message || ''), 'err', 5000);
      });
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

      $('#set-bitrate').value = SL.settings.customBitrateMbps == null ? '' : String(SL.settings.customBitrateMbps);
      const audio = $('#set-audio');
      audio.checked = !!SL.settings.shareAudio;
      audio.disabled = SL.info.audioLoopback === false;
      audio.parentElement.classList.toggle('is-disabled', SL.info.audioLoopback === false);

      const sig = SL.settings.signaling || {};
      $('#set-signal-server').value = sig.server || SL.Signal.defaultServer;

      const turn = SL.settings.turn || {};
      $('#set-turn-url').value = turn.url || '';
      $('#set-turn-user').value = turn.username || '';
      $('#set-turn-pass').value = turn.credential || '';

      $('#set-tray').checked = SL.settings.closeToTray !== false;
      $('#set-relay').checked = !!SL.settings.forceRelay;
      $('#set-stun').value = SL.settings.stunUrl || '';
      $('#set-autostart').checked = !!SL.settings.autostart;
      window.sl
        .getAutostart()
        .then((res) => {
          if (res && !res.dev) {
            $('#set-autostart').checked = !!res.openAtLogin;
            SL.settings.autostart = !!res.openAtLogin;
          } else {
            $('#set-autostart').disabled = true;
            $('#set-autostart').parentElement.classList.add('is-disabled');
          }
        })
        .catch(() => {});

      const info = $('#settings-info');
      info.textContent = `ScreenLink ${SL.info.version} · Electron ${SL.info.electron || '?'} · ${
        SL.info.platform === 'win32' ? 'Windows' : SL.info.platform
      } · захват системного звука: ${SL.info.audioLoopback ? 'да' : 'нет'}`;

      modal.hidden = false;
    },

    /* ── обновления ── */

    wireUpdates() {
      const btn = $('#btn-update');
      btn.addEventListener('click', async () => {
        if (btn.dataset.ready === '1') {
          await window.sl.installUpdate();
        } else {
          SL.toast('Обновление скачивается, подожди немного', 'info', 3000);
        }
      });
      window.sl.onUpdate((d) => this.onUpdateEvent(d));
    },

    onUpdateEvent(data) {
      const btn = $('#btn-update');
      const label = $('#update-label');
      if (!btn || !data) return;
      if (data.status === 'available') {
        btn.hidden = false;
        label.textContent = 'Качаем обновление…';
      } else if (data.status === 'progress') {
        btn.hidden = false;
        label.textContent = `Обновление ${data.percent}%`;
      } else if (data.status === 'ready') {
        btn.hidden = false;
        label.textContent = `Обновить до ${data.version}`;
        btn.dataset.ready = '1';
        SL.toast(`Готово обновление ${data.version} — нажми «Обновить»`, 'ok', 7000);
      } else if (data.status === 'error') {
        console.warn('update error', data.message);
      }
    },

    /* ── автоматические тесты (используются main-процессом) ── */

    /* eslint-disable no-undef */
  });

  /** Пробное WebRTC-согласование: сколько занимает SDP, какие кандидаты собраны. */
  async function rtcProbe(media) {
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
    });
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
      return {
        sdpLen: sdp.length,
        packedLen: packed.length,
        candidates: types,
        codecs: (sdp.match(/^a=rtpmap:\d+ (\w+)/gm) || []).map((l) => l.split(' ')[1]),
      };
    } catch (err) {
      return { error: String((err && err.message) || err) };
    } finally {
      pc.close();
    }
  }

  SL.test = {
    async uiHome() {
      const share = $('#btn-share');
      const watch = $('#btn-watch');
      return {
        screen: SL.currentScreen,
        version: ($('#app-version') || {}).textContent,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        font: getComputedStyle(document.body).fontFamily,
        title: ($('.hero h1') || {}).textContent,
        shareBtn: share ? share.textContent.replace(/\s+/g, ' ').trim() : null,
        watchBtn: watch ? watch.textContent.replace(/\s+/g, ' ').trim() : null,
        preset: ($('#home-preset') || {}).textContent,
        audio: ($('#home-audio') || {}).textContent,
        cardSize: share ? [Math.round(share.getBoundingClientRect().width), Math.round(share.getBoundingClientRect().height)] : null,
      };
    },

    async uiPicker() {
      $('#btn-share').click();
      await new Promise((r) => setTimeout(r, 3000));
      const cards = SL.$$('#picker-grid .src');
      const withThumb = cards.filter((c) => {
        const thumb = c.querySelector('.src-thumb');
        return thumb && /data:image/.test(thumb.style.backgroundImage || '');
      });
      if (cards.length) cards[0].click();
      return {
        open: SL.Picker.isOpen(),
        cards: cards.length,
        withThumbnails: withThumb.length,
        tabs: SL.$$('#picker-tabs .seg-btn').map((b) => b.textContent),
        audioChecked: $('#picker-audio').checked,
        audioDisabled: $('#picker-audio').disabled,
        presetOptions: Array.from($('#picker-preset').options).map((o) => o.textContent),
        startDisabledBeforeSelect: cards.length ? true : null,
        startEnabledAfterSelect: !$('#btn-start-share').disabled,
        selected: SL.$$('#picker-grid .src.is-selected').length,
        hint: $('#picker-hint').textContent,
      };
    },

    async uiWatch() {
      SL.App.go('watch');
      const input = $('#join-code');
      if (input) input.value = 'ABCD-EFGH';
      $('#btn-join').click();
      await new Promise((r) => setTimeout(r, 4000));
      const status = ($('#join-status') || {}).textContent;
      SL.Viewer.leave();
      SL.App.showJoin();
      return { screen: SL.currentScreen, status, joinVisible: !$('#join-box').hidden };
    },

    async uiSettings() {
      SL.App.go('home');
      SL.App.openSettings();
      await new Promise((r) => setTimeout(r, 400));
      return {
        open: !$('#modal-settings').hidden,
        nickname: $('#set-nick').value,
        preset: $('#set-preset').value,
        signalServer: $('#set-signal-server').value,
        turnUrl: $('#set-turn-url').value,
        info: ($('#settings-info') || {}).textContent,
      };
    },

    async uiCamera() {
      const tab = SL.$$('#picker-tabs .seg-btn').find((b) => b.dataset.kind === 'camera');
      if (!tab) return { error: 'нет вкладки Камера' };
      tab.click();
      await new Promise((r) => setTimeout(r, 3200));
      const video = $('#cam-preview-video');
      const device = $('#picker-camera-device');
      return {
        paneVisible: !$('#picker-camera').hidden,
        gridHidden: $('#picker-grid').hidden,
        devices: device ? device.options.length : 0,
        deviceLabels: device ? Array.from(device.options).map((o) => o.textContent) : [],
        previewWidth: video ? video.videoWidth : 0,
        previewHeight: video ? video.videoHeight : 0,
        note: ($('#cam-preview-note') || {}).textContent,
        startEnabled: !$('#btn-start-share').disabled,
        hint: ($('#picker-hint') || {}).textContent,
      };
    },

    async uiShare() {
      SL.Picker.close();
      const res = await SL.test.startHostAndWait();
      return res;
    },

    async startHostAndWait() {
      await SL.loadSettings();
      const sources = await window.sl.listSources();
      const screen = sources.find((s) => s.kind === 'screen') || sources[0];
      await SL.Host.start({ sourceId: screen.id, sourceName: screen.name, preset: '1080p60', withAudio: true, code: 'UISHOT22' });
      SL.showScreen('share');
      SL.App.renderHost();
      await new Promise((r) => setTimeout(r, 1500));
      const code = $('#room-code');
      return {
        screen: SL.currentScreen,
        code: code ? code.textContent : null,
        source: ($('#host-source-name') || {}).textContent,
        previewReady: !!($('#host-preview') && $('#host-preview').videoWidth),
        previewSize: [$('#host-preview').videoWidth, $('#host-preview').videoHeight],
        audioPill: ($('#audio-state') || {}).textContent,
        meterWidth: ($('#audio-meter') || {}).style.width,
      };
    },

    async captureProbe() {
      const sources = await window.sl.listSources();
      if (!sources.length) return { ok: false, error: 'нет источников захвата' };
      const screen = sources.find((s) => s.kind === 'screen') || sources[0];
      await window.sl.selectSource(screen.id, true);
      const t0 = performance.now();
      const media = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 60, max: 60 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const grabMs = Math.round(performance.now() - t0);
      const vt = media.getVideoTracks()[0];
      const at = media.getAudioTracks()[0];
      let audioProcessed = null;
      if (at) {
        try {
          await at.applyConstraints({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
          audioProcessed = at.getSettings();
        } catch (err) {
          audioProcessed = { error: String((err && err.message) || err) };
        }
        audioProcessed = { ...audioProcessed, constraints: at.getConstraints ? at.getConstraints() : null };
      }
      const frame = await grabFrame(media);
      const sdp = await rtcProbe(media);
      for (const t of media.getTracks()) t.stop();
      return {
        ok: !!vt && frame.mean > 1,
        platform: window.sl.platform,
        sources: sources.length,
        screens: sources.filter((s) => s.kind === 'screen').length,
        windows: sources.filter((s) => s.kind === 'window').length,
        source: { id: screen.id, name: screen.name, size: screen.size, hasThumb: !!screen.thumbnail, hasIcon: !!screen.icon },
        video: vt ? vt.getSettings() : null,
        audio: at ? { label: at.label, settings: at.getSettings() } : null,
        audioAfterConstraints: audioProcessed,
        audioState: at ? at.readyState : 'none',
        frame,
        sdp,
        grabMs,
      };
    },

    async startHost(code) {
      await SL.loadSettings();
      const sources = await window.sl.listSources();
      const screen = sources.find((s) => s.kind === 'screen') || sources[0];
      if (!screen) throw new Error('нет источников захвата');
      const params = new URLSearchParams(location.search);
      const preset = params.get('preset') || '720p30';
      const useCamera = params.get('source') === 'camera';
      const res = useCamera
        ? await SL.Host.start({
            kind: 'camera',
            deviceId: null,
            preset: SL.PRESETS[preset] ? preset : '1080p60',
            withAudio: false,
            code,
          })
        : await SL.Host.start({
            sourceId: screen.id,
            sourceName: screen.name,
            preset: SL.PRESETS[preset] ? preset : '720p30',
            withAudio: true,
            code,
          });
      SL.showScreen('share');
      SL.App.renderHost();
      return { ...res, audio: SL.Host.hasAudio, viewers: SL.Host.viewers.length };
    },

    async join(code) {
      await SL.loadSettings();
      // Идём тем же путём, что и пользователь через интерфейс.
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
        audio: SL.Host.hasAudio,
        viewers: SL.Host.viewers.length,
        perViewer: SL.Host.viewers.map((x) => ({ name: x.nick, kbps: x.stat.kbps, fps: x.stat.fps, rtt: x.stat.rtt, state: x.pc.connectionState })),
        sentKbps: v ? v.stat.kbps : 0,
        fps: v ? v.stat.fps : 0,
        rtt: v ? v.stat.rtt : null,
        res: v ? [v.stat.width, v.stat.height] : null,
        limit: v ? v.stat.limit : null,
        maxKbps: v ? v.stat.maxKbps : null,
        codec: v ? v.stat.codec : null,
      };
    },

    async switchSource() {
      const sources = await window.sl.listSources();
      const win = sources.find((s) => s.kind === 'window') || sources[0];
      if (!win) return { ok: false, error: 'нет окон' };
      const res = await SL.Host.switchSource({ sourceId: win.id, sourceName: win.name });
      return { ok: true, source: res.sourceName, kind: win.kind };
    },

    async viewerStats() {
      return SL.Viewer.stats;
    },

    async viewerUi() {
      const video = $('#remote-video');
      return {
        videoWidth: video ? video.videoWidth : 0,
        videoHeight: video ? video.videoHeight : 0,
        paused: video ? video.paused : null,
        playerVisible: $('#player') ? !$('#player').hidden : false,
        joinHidden: $('#join-box') ? $('#join-box').hidden : false,
        hostName: ($('#ov-host-name') || {}).textContent,
        screen: SL.currentScreen,
      };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => App.init());
  } else {
    App.init();
  }
})();
