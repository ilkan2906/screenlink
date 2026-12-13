'use strict';
/*
 * Плеер зрителя (общий для приложения и веб-версии):
 * несколько видеодорожек (экраны + камера), режимы «один» и «сетка»,
 * масштаб/панорама, звук отдельным <audio>, удалённое управление мышью/клавиатурой.
 */
(function () {
  const SL = window.SL;

  const st = {
    tracks: [],
    videos: new Map(), // key -> video element (для сетки)
    mode: 'single',
    mainKey: null,
    zoom: 1,
    panX: 0,
    panY: 0,
    dragging: false,
    controlAllowed: false,
    muted: false,
    volume: 1,
    lastMove: 0,
  };

  const el = {};

  function grab() {
    el.stage = SL.$('#player-stage');
    el.zoomBox = SL.$('#zoom-box');
    el.main = SL.$('#remote-video');
    el.pipWrap = SL.$('#player-pip');
    el.pip = SL.$('#remote-pip');
    el.tiles = SL.$('#player-tiles');
    el.chips = SL.$('#player-chips');
    el.audio = SL.$('#remote-audio');
    el.hint = SL.$('#control-hint');
  }

  const videoTracks = () => st.tracks.filter((t) => t.kind === 'video');
  const findVideo = (key) => videoTracks().find((t) => t.key === key) || null;

  function streamOf(track) {
    return new MediaStream([track.track]);
  }

  /* ── раскладка ── */

  function applyMode() {
    const videos = videoTracks();
    const mainTrack = findVideo(st.mainKey) || videos[0] || null;
    st.mainKey = mainTrack ? mainTrack.key : null;
    const camera = videos.find((t) => t.role === 'camera');

    if (st.mode === 'grid') {
      el.stage.classList.remove('mode-single');
      el.stage.classList.add('mode-grid');
      el.tiles.hidden = false;
      el.pipWrap.hidden = true;
      el.main.srcObject = null;
      el.main.pause();
      rebuildTiles(videos);
      return;
    }

    el.stage.classList.add('mode-single');
    el.stage.classList.remove('mode-grid');
    el.tiles.hidden = true;
    for (const v of st.videos.values()) {
      if (v.srcObject) v.srcObject = null;
      v.pause();
    }

    if (mainTrack) {
      el.main.srcObject = streamOf(mainTrack);
      el.main.play().catch(() => {});
    }
    const pipTrack = camera && mainTrack && camera.key !== mainTrack.key ? camera : null;
    el.pipWrap.hidden = !pipTrack;
    if (pipTrack) {
      el.pip.srcObject = streamOf(pipTrack);
      el.pip.play().catch(() => {});
    } else {
      el.pip.srcObject = null;
    }
    resetView();
  }

  function rebuildTiles(videos) {
    el.tiles.innerHTML = '';
    for (const v of st.videos.values()) {
      if (v.srcObject) v.srcObject = null;
      v.pause();
    }
    st.videos.clear();
    if (!videos.length) return;
    el.tiles.style.gridTemplateColumns = videos.length > 1 ? '1fr 1fr' : '1fr';
    for (const t of videos) {
      const tile = document.createElement('div');
      tile.className = 'tile';
      const video = document.createElement('video');
      video.autoplay = true;
      video.muted = true;
      video.playsInline = true;
      video.srcObject = streamOf(t);
      video.play().catch(() => {});
      video.addEventListener('dblclick', () => {
        st.mainKey = t.key;
        st.mode = 'single';
        applyMode();
        renderChips();
      });
      const label = document.createElement('span');
      label.className = 'tile-label';
      label.textContent = t.label || 'Источник';
      tile.append(video, label);
      el.tiles.appendChild(tile);
      st.videos.set(t.key, video);
    }
  }

  function renderChips() {
    if (!el.chips) return;
    const videos = videoTracks();
    el.chips.innerHTML = '';
    if (videos.length < 2) {
      el.chips.hidden = true;
      return;
    }
    el.chips.hidden = false;
    for (const t of videos) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip' + (t.key === st.mainKey ? ' is-active' : '');
      btn.textContent = t.role === 'camera' ? 'Камера' : t.label || 'Экран';
      btn.addEventListener('click', () => {
        st.mainKey = t.key;
        if (st.mode !== 'single') st.mode = 'single';
        applyMode();
        renderChips();
      });
      el.chips.appendChild(btn);
    }
  }

  /* ── масштаб и панорама ── */

  function applyView() {
    if (!el.zoomBox) return;
    el.zoomBox.style.transform = `translate(${st.panX}px, ${st.panY}px) scale(${st.zoom})`;
    el.zoomBox.style.cursor = st.zoom > 1 ? (st.dragging ? 'grabbing' : 'grab') : 'default';
    const label = document.getElementById('btn-zoom-reset');
    if (label) label.textContent = Math.round(st.zoom * 100) + '%';
  }

  /** Плавное изменение масштаба с сохранением точки под курсором. */
  function setZoom(next, anchor) {
    const clamped = Math.max(1, Math.min(6, next));
    const prev = st.zoom;
    if (clamped === prev) {
      applyView();
      return st.zoom;
    }
    if (anchor && el.stage) {
      // Держим точку под курсором на месте.
      const rect = el.stage.getBoundingClientRect();
      const cx = anchor.x - rect.left - rect.width / 2;
      const cy = anchor.y - rect.top - rect.height / 2;
      const k = clamped / prev;
      st.panX = cx - (cx - st.panX) * k;
      st.panY = cy - (cy - st.panY) * k;
    }
    st.zoom = clamped;
    if (st.zoom === 1) {
      st.panX = 0;
      st.panY = 0;
    } else {
      clampPan();
    }
    applyView();
    return st.zoom;
  }

  function resetView() {
    st.zoom = 1;
    st.panX = 0;
    st.panY = 0;
    applyView();
  }

  function clampPan() {
    if (!el.stage) return;
    const rect = el.stage.getBoundingClientRect();
    const maxX = (rect.width * (st.zoom - 1)) / 2;
    const maxY = (rect.height * (st.zoom - 1)) / 2;
    st.panX = Math.max(-maxX, Math.min(maxX, st.panX));
    st.panY = Math.max(-maxY, Math.min(maxY, st.panY));
  }

  /* ── удалённое управление ── */

  const VK_MAP = {
    Enter: 13,
    NumpadEnter: 13,
    Escape: 27,
    Backspace: 8,
    Tab: 9,
    Space: 32,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Delete: 46,
    Insert: 45,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    ShiftLeft: 16,
    ShiftRight: 16,
    ControlLeft: 17,
    ControlRight: 17,
    AltLeft: 18,
    AltRight: 18,
    MetaLeft: 91,
    MetaRight: 92,
    CapsLock: 20,
    Minus: 189,
    Equal: 187,
    BracketLeft: 219,
    BracketRight: 221,
    Backslash: 220,
    Semicolon: 186,
    Quote: 222,
    Backquote: 192,
    Comma: 188,
    Period: 190,
    Slash: 191,
    NumpadAdd: 107,
    NumpadSubtract: 109,
    NumpadMultiply: 106,
    NumpadDivide: 111,
    NumpadDecimal: 110,
  };

  function vkFromEvent(e) {
    if (VK_MAP[e.code]) return VK_MAP[e.code];
    if (/^Key[A-Z]$/.test(e.code)) return e.code.charCodeAt(3);
    if (/^Digit[0-9]$/.test(e.code)) return e.code.charCodeAt(5);
    if (/^Numpad[0-9]$/.test(e.code)) return 96 + Number(e.code.slice(6));
    if (/^F([1-9]|1[0-2])$/.test(e.code)) return 111 + Number(e.code.slice(1));
    return 0;
  }

  /** Координаты внутри реального кадра (учитывая object-fit: contain). */
  function normalizedPoint(clientX, clientY) {
    const rect = el.stage.getBoundingClientRect();
    const video = el.main;
    const vw = video.videoWidth || rect.width;
    const vh = video.videoHeight || rect.height;
    const boxW = rect.width;
    const boxH = rect.height;
    const scale = Math.min(boxW / vw, boxH / vh);
    const drawW = vw * scale;
    const drawH = vh * scale;
    const offX = (boxW - drawW) / 2;
    const offY = (boxH - drawH) / 2;
    const zoom = st.zoom;
    const cx = boxW / 2 + (clientX - rect.left - boxW / 2 - st.panX) / zoom;
    const cy = boxH / 2 + (clientY - rect.top - boxH / 2 - st.panY) / zoom;
    const nx = (cx - offX) / drawW;
    const ny = (cy - offY) / drawH;
    return { x: Math.min(1, Math.max(0, nx)), y: Math.min(1, Math.max(0, ny)) };
  }

  function sendControl(events) {
    if (!st.controlAllowed || !SL.Viewer || !SL.Viewer.sendInput) return;
    SL.Viewer.sendInput(events);
  }

  function wireStage() {
    el.stage.addEventListener('wheel', (e) => {
      if (st.mode !== 'single') return;
      if (!e.ctrlKey && st.zoom === 1 && Math.abs(e.deltaY) > 0 && !e.shiftKey && !st.zoomCaptured) {
        // обычная прокрутка при масштабе 1 — отдаём её странице/плееру
      }
      e.preventDefault();
      setZoom(st.zoom * (e.deltaY < 0 ? 1.12 : 0.89), { x: e.clientX, y: e.clientY });
      if (st.controlAllowed) {
        const p = normalizedPoint(e.clientX, e.clientY);
        sendControl([{ type: 'wheel', delta: e.deltaY < 0 ? 120 : -120, ...p }]);
      }
    }, { passive: false });

    el.stage.addEventListener('mousedown', (e) => {
      if (st.mode !== 'single') return;
      if (st.controlAllowed) {
        const p = normalizedPoint(e.clientX, e.clientY);
        sendControl([{ type: 'down', button: e.button, ...p }]);
        e.preventDefault();
        return;
      }
      if (st.zoom > 1) {
        st.dragging = true;
        st.dragStart = { x: e.clientX - st.panX, y: e.clientY - st.panY };
        applyView();
      }
    });

    window.addEventListener('mousemove', (e) => {
      if (st.dragging) {
        st.panX = e.clientX - st.dragStart.x;
        st.panY = e.clientY - st.dragStart.y;
        clampPan();
        applyView();
        return;
      }
      if (!st.controlAllowed || st.mode !== 'single') return;
      const now = performance.now();
      if (now - st.lastMove < 25) return;
      st.lastMove = now;
      const p = normalizedPoint(e.clientX, e.clientY);
      sendControl([{ type: 'move', ...p }]);
    });

    window.addEventListener('mouseup', (e) => {
      if (st.dragging) {
        st.dragging = false;
        applyView();
      }
      if (st.controlAllowed) sendControl([{ type: 'up', button: e.button }]);
    });

    el.stage.addEventListener('dblclick', () => {
      if (!st.controlAllowed) resetView();
    });

    // Кнопки масштаба в плеере (как в Discord)
    const zin = document.getElementById('btn-zoom-in');
    const zout = document.getElementById('btn-zoom-out');
    const zreset = document.getElementById('btn-zoom-reset');
    if (zin) zin.onclick = () => setZoom(st.zoom * 1.25);
    if (zout) zout.onclick = () => setZoom(st.zoom / 1.25);
    if (zreset) zreset.onclick = () => resetView();

    window.addEventListener('keydown', (e) => {
      if (st.mode !== 'single') return;
      if (e.target && /input|textarea/i.test(e.target.tagName)) return;
      if (e.ctrlKey && (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '0')) {
        e.preventDefault();
        if (e.key === '0') resetView();
        else setZoom(st.zoom * (e.key === '-' ? 1 / 1.25 : 1.25));
      }
    });

    window.addEventListener('keydown', (e) => {
      if (!st.controlAllowed) return;
      const vk = vkFromEvent(e);
      if (!vk) return;
      e.preventDefault();
      sendControl([{ type: 'keydown', vk }]);
    });

    window.addEventListener('keyup', (e) => {
      if (!st.controlAllowed) return;
      const vk = vkFromEvent(e);
      if (!vk) return;
      e.preventDefault();
      sendControl([{ type: 'keyup', vk }]);
    });
  }

  /* ── публичный API ── */

  const guestTiles = new Map(); // id -> { track, el, nick }

  function renderGuestTiles() {
    const tiles = SL.$('#player-tiles');
    if (!tiles) return;
    for (const [id, g] of guestTiles) {
      let box = document.getElementById('guest-' + id);
      if (!box) {
        box = document.createElement('div');
        box.className = 'tile';
        box.id = 'guest-' + id;
        const video = document.createElement('video');
        video.autoplay = true;
        video.playsInline = true;
        video.muted = true;
        video.style.width = '100%';
        video.style.height = '100%';
        video.style.objectFit = 'contain';
        video.srcObject = new MediaStream([g.track]);
        box.appendChild(video);
        const label = document.createElement('span');
        label.className = 'tile-label';
        label.textContent = g.nick;
        box.appendChild(label);
        tiles.hidden = false;
        tiles.appendChild(box);
        g.el = box;
        video.play().catch(() => {});
      }
    }
  }

  SL.Player = {
    /** Показать чужую (гостевую) демонстрацию плиткой. */
    addGuestTrack(track, nick) {
      if (!track) return;
      guestTiles.set(track.id, { track, nick: nick || 'Гость', el: null });
      renderGuestTiles();
      try {
        SL.Player.setMode('grid');
      } catch {
        /* ignore */
      }
    },

    removeGuestTracks() {
      for (const [, g] of guestTiles) {
        if (g.el) {
          const v = g.el.querySelector('video');
          if (v) v.srcObject = null;
          g.el.remove();
        }
      }
      guestTiles.clear();
    },

    get guestCount() {
      return guestTiles.size;
    },

    init() {
      grab();
      if (!el.stage) return;
      wireStage();
      applyView();
    },

    setTracks(tracks, meta = {}) {
      grab();
      st.tracks = Array.isArray(tracks) ? tracks : [];
      if (SL.debug) SL.log('[player] setTracks', st.tracks.length, 'video', videoTracks().length, st.tracks.map((t) => t.kind).join(','));

      const audioTracks = st.tracks.filter((t) => t.kind === 'audio').map((t) => t.track);
      if (el.audio) {
        el.audio.srcObject = audioTracks.length ? new MediaStream(audioTracks) : null;
        el.audio.muted = st.muted;
        el.audio.volume = st.volume;
        if (audioTracks.length) el.audio.play().catch(() => {});
      }

      const videos = videoTracks();
      // Если основной дорожки больше нет — берём первый экран.
      if (!videos.some((t) => t.key === st.mainKey)) {
        const screen = videos.find((t) => t.role === 'screen') || videos[0];
        st.mainKey = screen ? screen.key : null;
      }
      if (videos.length > 1 && st.mode === 'grid') {
        el.tiles.hidden = false;
      }
      applyMode();
      renderChips();
      if (el.hint) el.hint.hidden = !st.controlAllowed;
      return { videos: videos.length, audio: audioTracks.length, meta };
    },

    clear() {
      st.tracks = [];
      st.mainKey = null;
      st.mode = 'single';
      if (el.main) el.main.srcObject = null;
      if (el.pip) el.pip.srcObject = null;
      if (el.audio) el.audio.srcObject = null;
      if (el.tiles) el.tiles.innerHTML = '';
      if (el.chips) el.chips.innerHTML = '';
      st.videos.clear();
      resetView();
    },

    setMode(mode) {
      st.mode = mode === 'grid' ? 'grid' : 'single';
      applyMode();
      renderChips();
      return st.mode;
    },

    toggleGrid() {
      return this.setMode(st.mode === 'grid' ? 'single' : 'grid');
    },

    get mode() {
      return st.mode;
    },

    get videoCount() {
      return videoTracks().length;
    },

    setSink(sinkId) {
      el.audio = el.audio || SL.$('#remote-audio');
      const audioEl = el.audio;
      if (audioEl && audioEl.setSinkId) audioEl.setSinkId(sinkId || '').catch(() => {});
    },

    setMuted(muted) {
      st.muted = !!muted;
      if (el.audio) el.audio.muted = st.muted;
    },

    setVolume(v) {
      st.volume = Math.max(0, Math.min(1, v));
      if (el.audio) {
        el.audio.volume = st.volume;
        el.audio.muted = st.volume === 0;
      }
      st.muted = st.volume === 0;
      return st.muted;
    },

    setControlAllowed(allowed) {
      st.controlAllowed = !!allowed;
      if (el.hint) {
        el.hint.hidden = !st.controlAllowed;
        el.hint.textContent = st.controlAllowed
          ? 'Управление включено — мышь и клавиатура идут на компьютер хоста'
          : '';
      }
      if (!st.controlAllowed) resetView();
    },

    /** Сколько видеодорожек реально пришло (для тестов). */
    snapshot() {
      return {
        mode: st.mode,
        mainKey: st.mainKey,
        videos: videoTracks().map((t) => t.key),
        mainWidth: el.main ? el.main.videoWidth : 0,
        tiles: el.tiles ? el.tiles.children.length : 0,
        zoom: st.zoom,
        muted: st.muted,
      };
    },
  };
})();
