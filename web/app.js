'use strict';
/*
 * Веб-версия зрителя (GitHub Pages): без установки приложения.
 * Использует те же модули сигнализации, WebRTC и плеера, что и десктоп.
 */
(function () {
  const SL = window.SL;
  const $ = (sel) => SL.$(sel);

  let controlState = 'none';

  const App = (SL.App = {
    async init() {
      SL.Player.init();
      this.wire();
      SL.Viewer.setControlHooks({ onState: (state) => this.renderControlState(state) });

      const params = new URLSearchParams(location.search);
      const code = params.get('code') || params.get('join');
      if (code) {
        $('#join-code').value = SL.formatCode(code);
        this.join();
      }
    },

    wire() {
      const input = $('#join-code');
      input.addEventListener('input', () => {
        const pos = input.selectionStart;
        const before = input.value.length;
        input.value = SL.formatCode(input.value);
        const after = input.value.length;
        const next = Math.max(0, Math.min(after, pos + (after - before)));
        input.setSelectionRange(next, next);
      });

      $('#join-form').addEventListener('submit', (e) => {
        e.preventDefault();
        this.join();
      });

      $('#btn-mute').addEventListener('click', () => {
        const muted = !SL.Player.snapshot().muted;
        SL.Player.setMuted(muted);
        this.mutedUi(muted);
      });

      $('#vol').addEventListener('input', () => {
        const muted = SL.Player.setVolume(Number($('#vol').value) / 100);
        this.mutedUi(muted);
      });

      $('#btn-fullscreen').addEventListener('click', () => {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen().catch(() => {});
      });

      $('#btn-grid').addEventListener('click', () => {
        const mode = SL.Player.toggleGrid();
        $('#btn-grid').classList.toggle('is-active', mode === 'grid');
      });

      $('#btn-stats-toggle').addEventListener('click', () => {
        const box = $('#stats-box');
        box.hidden = !box.hidden;
        this.renderViewerStats();
      });

      $('#btn-control').addEventListener('click', () => {
        if (controlState === 'allowed') {
          SL.Viewer.releaseControl();
          this.renderControlState('none');
          return;
        }
        if (controlState === 'requested') {
          this.status('Запрос отправлен, ждём подтверждения хоста');
          return;
        }
        SL.Viewer.requestControl();
        this.renderControlState('requested');
      });

      for (const id of ['#btn-mic-watch', '#btn-mic-player']) {
        const btn = $(id);
        if (btn) btn.addEventListener('click', () => this.toggleMic());
      }

      $('#btn-leave').addEventListener('click', () => {
        SL.Viewer.leave();
        SL.Player.clear();
        $('#player').hidden = true;
        $('#join-box').hidden = false;
        this.status('');
      });
    },

    status(text, isError) {
      const el = $('#join-status');
      el.textContent = text || '';
      el.classList.toggle('is-error', !!isError);
    },

    mutedUi(muted) {
      $('#btn-mute').textContent = muted ? '🔇' : '🔊';
      const overlay = $('#player-overlay');
      if (overlay) overlay.classList.toggle('is-muted', !!muted);
    },

    renderControlState(state) {
      controlState = state || 'none';
      const btn = $('#btn-control');
      const allowed = state === 'allowed';
      SL.Player.setControlAllowed(allowed);
      btn.classList.toggle('is-active', allowed);
      btn.textContent = allowed ? 'Управление вкл' : state === 'requested' ? 'Ждём…' : 'Управление';
      if (allowed) this.status('Управление разрешено: мышь и клавиатура идут на компьютер хоста');
      if (state === 'denied') {
        this.status('Хост отклонил запрос управления', true);
        setTimeout(() => this.renderControlState('none'), 300);
      }
    },

    async join() {
      const code = SL.normalizeCode($('#join-code').value);
      if (code.length !== 8) {
        this.status('Код должен состоять из 8 символов', true);
        return;
      }
      const btn = $('#btn-join');
      btn.disabled = true;
      this.status('Ищем хоста…');
      try {
        await SL.Viewer.join(code, '');
        this.status('Подключаемся к потоку…');
      } catch (err) {
        this.status((err && err.message) || String(err), true);
      } finally {
        btn.disabled = false;
      }
    },

    onViewerStatus(text, isError) {
      this.status(text, isError);
    },

    onParticipants(roster) {
      const hasVideo = SL.Player.videoCount > 0;
      const voice = $('#voice-room');
      if (voice) voice.hidden = hasVideo;
      const player = $('#player');
      if (player) player.hidden = !hasVideo;
      $('#join-box').hidden = SL.Viewer.active;
      this.renderParticipants();
      this.renderMicButtons();
    },

    onViewerWelcome(data) {
      const name = $('#ov-host-name');
      if (name) name.textContent = (data && data.host) || 'Хост';
    },

    async toggleMic() {
      try {
        await SL.Viewer.toggleMic();
      } catch (err) {
        this.status('Микрофон недоступен: ' + ((err && err.message) || err), true);
      }
      this.renderParticipants();
      this.renderMicButtons();
    },

    renderMicButtons() {
      const micOn = !!(SL.Voice && SL.Voice.micOn);
      const muted = !!(SL.Voice && SL.Voice.muted);
      const label = !micOn ? 'Включить микрофон' : muted ? 'Микрофон выключен' : 'Микрофон включён';
      for (const id of ['#btn-mic-watch', '#btn-mic-player']) {
        const btn = $(id);
        if (!btn) continue;
        btn.textContent = label;
      }
    },

    renderParticipants() {
      const box = $('#voice-participants');
      if (!box) return;
      const roster = SL.Viewer.participants || [];
      const levels = (SL.Voice && SL.Voice.levels) || {};
      box.innerHTML = '';
      for (const person of roster) {
        const isMe = person.vid === SL.Viewer.selfId;
        const level = levels[isMe ? 'self' : person.vid] || 0;
        const card = document.createElement('div');
        card.className = 'participant-card' + (level > 0.12 ? ' is-speaking' : '');
        const av = document.createElement('span');
        av.className = 'participant-avatar' + (level > 0.12 ? ' is-speaking' : '');
        av.textContent = SL.initials(person.nick);
        const name = document.createElement('span');
        name.className = 'participant-name';
        name.textContent = person.nick + (person.host ? ' · хост' : '') + (isMe ? ' (ты)' : '');
        card.append(av, name);
        box.appendChild(card);
      }
    },

    onViewerTracks(tracks, meta) {
      const videos = tracks.filter((t) => t.kind === 'video');
      if (!videos.length) return;
      $('#join-box').hidden = true;
      const voiceRoom = $('#voice-room');
      if (voiceRoom) voiceRoom.hidden = true;
      const player = $('#player');
      if (player.hidden) {
        player.hidden = false;
        $('#player-msg').hidden = true;
        SL.Player.setVolume(Number($('#vol').value) / 100);
      }
      const host = $('#ov-host-name');
      if (host) host.textContent = (meta && meta.hostName) || SL.Viewer.hostName || 'Хост';
      SL.Player.setTracks(tracks, meta);
      const voice = $('#voice-room');
      if (voice) voice.hidden = true;
      this.renderViewerStats();
    },

    onViewerClosed(message) {
      SL.Viewer.leave();
      SL.Player.clear();
      const player = $('#player');
      const box = $('#player-msg');
      if (!player || player.hidden) {
        this.status(message, true);
        return;
      }
      box.hidden = false;
      box.innerHTML = '';
      const text = document.createElement('div');
      text.textContent = message;
      const btn = document.createElement('button');
      btn.className = 'btn btn--primary';
      btn.textContent = 'Ввести другой код';
      btn.addEventListener('click', () => {
        $('#player').hidden = true;
        $('#join-box').hidden = false;
        box.hidden = true;
      });
      box.append(text, btn);
    },

    renderViewerStats() {
      const box = $('#stats-box');
      if (!box || box.hidden) return;
      const s = SL.Viewer.stats;
      const snap = SL.Player.snapshot();
      box.textContent = [
        `состояние : ${s.state}`,
        `источники : ${snap.videos} видео, режим ${snap.mode}`,
        `разрешение: ${SL.fmtRes(s.width, s.height)}`,
        `кадры     : ${s.fps || 0} fps`,
        `битрейт   : ${SL.fmtKbps(s.kbps)}`,
        `задержка  : ${s.rtt != null ? s.rtt + ' мс' : '—'}`,
        `потери    : ${s.lost || 0}`,
        `управление: ${s.control === 'allowed' ? 'есть' : s.control === 'requested' ? 'запрошено' : 'нет'}`,
      ].join('\n');
    },
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => App.init());
  else App.init();
})();
