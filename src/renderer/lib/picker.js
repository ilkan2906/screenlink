'use strict';
/* Пикер источников: несколько экранов, окно, камера, микрофон, звук системы. */
(function () {
  const SL = window.SL;

  const st = {
    sources: [],
    kind: 'screen',
    selectedIds: new Set(),
    intent: 'new',
    loading: false,
    forceCode: null,
    cameraOn: false,
    cameraDeviceId: '',
    micOn: false,
    micDeviceId: '',
  };

  const el = {};
  let camStream = null;

  function grab() {
    el.modal = SL.$('#modal-picker');
    el.grid = SL.$('#picker-grid');
    el.tabs = SL.$('#picker-tabs');
    el.search = SL.$('#picker-search');
    el.audio = SL.$('#picker-audio');
    el.audioWrap = SL.$('#audio-wrap');
    el.preset = SL.$('#picker-preset');
    el.start = SL.$('#btn-start-share');
    el.hint = SL.$('#picker-hint');
    el.refresh = SL.$('#btn-refresh');
    el.title = SL.$('#picker-title');
    el.cameraPane = SL.$('#picker-camera');
    el.camVideo = SL.$('#cam-preview-video');
    el.camDevice = SL.$('#picker-camera-device');
    el.camNote = SL.$('#cam-preview-note');
    el.camOn = SL.$('#picker-camera-on');
    el.mic = SL.$('#picker-mic');
    el.micDevice = SL.$('#picker-mic-device');
    el.screenNote = SL.$('#picker-screen-note');
  }

  function buildPresetOptions() {
    el.preset.innerHTML = '';
    for (const [key, p] of Object.entries(SL.PRESETS)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = p.label;
      el.preset.appendChild(opt);
    }
    el.preset.value = SL.PRESETS[SL.settings.preset] ? SL.settings.preset : '1080p60';
  }

  function syncControls() {
    const loopback = SL.info.audioLoopback !== false;
    el.audio.checked = !!SL.settings.shareAudio && loopback;
    el.audio.disabled = !loopback;
    el.audioWrap.classList.toggle('is-disabled', !loopback);
    el.audioWrap.title = loopback
      ? 'Звук, который играет на компьютере (музыка, видео, игра)'
      : 'Системный звук захватывается только в Windows';
  }

  function filtered() {
    const q = el.search.value.trim().toLowerCase();
    return st.sources.filter((s) => s.kind === st.kind && (!q || s.name.toLowerCase().includes(q)));
  }

  /* ── карточки источников ── */

  function makeCard(src) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const selected = st.selectedIds.has(src.id);
    btn.className = 'src' + (selected ? ' is-selected' : '');
    btn.dataset.id = src.id;

    const thumb = document.createElement('span');
    thumb.className = 'src-thumb';
    if (src.thumbnail) thumb.style.backgroundImage = `url("${src.thumbnail}")`;

    const check = document.createElement('span');
    check.className = 'src-check';
    check.innerHTML = '<svg class="ic"><use href="#i-check"/></svg>';
    thumb.appendChild(check);

    const meta = document.createElement('span');
    meta.className = 'src-meta';
    if (src.icon) {
      const icon = document.createElement('img');
      icon.className = 'src-icon';
      icon.src = src.icon;
      icon.alt = '';
      meta.appendChild(icon);
    }
    const name = document.createElement('span');
    name.className = 'src-name';
    name.textContent = src.name || 'Без названия';
    name.title = src.name || '';
    meta.appendChild(name);

    const sub = document.createElement('span');
    sub.className = 'src-sub';
    sub.textContent = src.size ? `${src.size.width}×${src.size.height}` : src.kind === 'window' ? 'окно' : '';
    meta.appendChild(sub);

    btn.append(thumb, meta);
    btn.addEventListener('click', () => {
      if (st.kind === 'screen') {
        // Мультивыбор экранов: до двух одновременно.
        // Только один экран.
      if (st.selectedIds.has(src.id)) st.selectedIds.delete(src.id);
        else {
          st.selectedIds.clear();
          st.selectedIds.add(src.id);
        }
      } else {
        st.selectedIds.clear();
        st.selectedIds.add(src.id);
      }
      render();
    });
    btn.addEventListener('dblclick', () => start());
    return btn;
  }

  function render() {
    if (st.kind === 'camera') {
      updateFoot();
      return;
    }
    const list = filtered();
    el.grid.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'grid-empty';
      empty.textContent = st.loading ? 'Ищем…' : 'Ничего не найдено';
      el.grid.appendChild(empty);
    } else {
      for (const src of list) el.grid.appendChild(makeCard(src));
    }
    updateFoot();
  }

  function selectedSources() {
    return st.sources.filter((s) => st.selectedIds.has(s.id));
  }

  /** Варианты звука: системный, «без эха» (Win11), устройство (VB-Cable), приложение. */
  async function loadAudioModes() {
    const modeSel = SL.$('#picker-audio-mode');
    if (!modeSel) return;
    const info = SL.ProcAudio ? await SL.ProcAudio.info() : null;
    modeSel.innerHTML = '';
    const add = (value, label) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      modeSel.appendChild(o);
    };
    add('system', 'Звук: весь системный');
    if (info && info.excludeSupported) add('exclude', 'Звук: системный без эха (как в Discord)');
    add('device', 'Звук: с устройства (кабель/наушники)');
    modeSel.hidden = false;
    modeSel.onchange = () => {
      const v = modeSel.value;
      const appSel = SL.$('#picker-audio-app');
      const devSel = SL.$('#picker-audio-device');
      if (appSel) appSel.hidden = v !== 'app';
      if (devSel) devSel.hidden = v !== 'device';
      if (v === 'device') loadAudioDevices().then(() => {
        const dev = SL.$('#picker-audio-device');
        if (dev && dev.value) probeDeviceLevel(dev.value).catch(() => {});
      }).catch(() => {});
      else stopProbe();
      updateFoot();
    };
    if (info && info.excludeSupported) modeSel.value = 'exclude';
    // Сразу ищем виртуальный кабель: если он есть, переключимся на «с устройства».
    setTimeout(() => {
      loadAudioDevices().catch(() => {});
    }, 50);
  }

  /** Устройства ввода как источник звука демонстрации (VB-Cable и т.п.). */
  async function loadAudioDevices() {
    const sel = SL.$('#picker-audio-device');
    if (!sel) return;
    try {
      // Имена устройств скрыты, пока не было доступа к микрофону — берём его на миг.
      let list = await navigator.mediaDevices.enumerateDevices();
      if (list.some((d) => d.kind === 'audioinput' && !d.label)) {
        try {
          const tmp = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          for (const t of tmp.getTracks()) t.stop();
          list = await navigator.mediaDevices.enumerateDevices();
        } catch {
          /* ignore */
        }
      }
      const inputs = list.filter((d) => d.kind === 'audioinput');
      sel.innerHTML = '';
      for (const d of inputs) {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || 'Устройство ' + (sel.options.length + 1);
        sel.appendChild(o);
      }
      sel.hidden = !inputs.length;
      sel.onchange = () => {
        if (SL.$('#picker-audio-mode') && SL.$('#picker-audio-mode').value === 'device') {
          probeDeviceLevel(sel.value).catch(() => {});
        }
      };
      // Нашли виртуальный кабель (VB-Audio и подобные) — сразу предлагаем его.
      const cable = inputs.find((d) => /cable output|vb-audio|virtual cable|стерио микшер|stereo mix/i.test(d.label || ''));
      const modeSel = SL.$('#picker-audio-mode');
      if (cable) {
        if (sel.value !== cable.deviceId) sel.value = cable.deviceId;
        if (modeSel && modeSel.value === 'system') {
          modeSel.value = 'device';
          modeSel.dispatchEvent(new Event('change'));
        } else {
          probeDeviceLevel(cable.deviceId).catch(() => {});
        }
      }
    } catch {
      sel.hidden = true;
    }
  }

  /** Проверка сигнала с выбранного устройства: показываем «звук идёт / тишина». */
  let probeCtx = null;
  let probeTimer = null;
  let probeStream = null;

  async function probeDeviceLevel(deviceId) {
    const note = SL.$('#picker-audio-note');
    if (!note) return;
    stopProbe();
    note.hidden = false;
    note.textContent = 'Проверяю сигнал с устройства…';
    try {
      probeStream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        video: false,
      });
      probeCtx = new (window.AudioContext || window.webkitAudioContext)();
      const src = probeCtx.createMediaStreamSource(probeStream);
      const an = probeCtx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      const buf = new Float32Array(an.fftSize);
      let peak = 0;
      let peaks = 0;
      probeTimer = setInterval(() => {
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        if (rms > 0.002) peaks++;
        peak = Math.max(peak, rms);
        if (peaks > 2) {
          note.textContent = '✓ Звук идёт с устройства (уровень ' + Math.round(peak * 100) + '%)';
          note.style.color = '#6ee7b7';
        } else {
          note.textContent = 'Тишина на устройстве. Направь игру/браузер в «CABLE Input» в микшере громкости Windows (Параметры → Система → Звук → Микшер громкости)';
          note.style.color = '#ffcf8a';
        }
      }, 250);
    } catch (err) {
      note.textContent = 'Не удалось открыть устройство: ' + ((err && err.message) || err);
    }
  }

  function stopProbe() {
    if (probeTimer) clearInterval(probeTimer);
    probeTimer = null;
    if (probeStream) {
      for (const t of probeStream.getTracks()) t.stop();
      probeStream = null;
    }
    if (probeCtx) {
      try {
        probeCtx.close();
      } catch {
        /* ignore */
      }
      probeCtx = null;
    }
  }

  function selectedAudioMode() {
    const sel = SL.$('#picker-audio-mode');
    return sel && !sel.hidden ? sel.value : 'system';
  }

  function selectedAudioDevice() {
    const sel = SL.$('#picker-audio-device');
    return sel && !sel.hidden ? sel.value : '';
  }

  /** Заполнить список приложений со звуком (Windows 11+). */
  async function loadProcAudio() {
    const sel = SL.$('#picker-audio-app');
    if (!sel) return;
    const info = SL.ProcAudio ? await SL.ProcAudio.info() : { available: false, supported: false };
    if (!info || !info.available || !info.supported) {
      sel.hidden = true;
      sel.dataset.unsupported = '1';
      return;
    }
    const res = await SL.ProcAudio.list();
    if (!res || !res.ok || !res.apps || !res.apps.length) {
      sel.hidden = true;
      return;
    }
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = '0';
    all.textContent = 'Звук: весь системный';
    sel.appendChild(all);
    for (const app of res.apps) {
      const opt = document.createElement('option');
      opt.value = String(app.pid);
      opt.textContent = 'Звук: ' + app.name;
      sel.appendChild(opt);
    }
    sel.hidden = false;
    sel.value = '0';
  }

  function selectedAudioApp() {
    const sel = SL.$('#picker-audio-app');
    if (!sel || sel.hidden) return 0;
    return Number(sel.value) || 0;
  }

  function updateFoot() {
    // Предупреждаем про эхо: без наушников голос собеседника попадёт в системный звук.
    try {
      const audioOn = el.audio && el.audio.checked;
      const hint = SL.$('#picker-hint');
      if (audioOn && hint && st.kind === 'screen') {
        hint.dataset.audio = '1';
      } else if (hint) {
        delete hint.dataset.audio;
      }
    } catch {
      /* ignore */
    }
    const isCamera = st.kind === 'camera';
    const picked = selectedSources();
    const cameraReady = st.cameraOn ? !!camStream : true;
    const hasSomething = isCamera ? st.cameraOn && !!camStream : picked.length > 0 || st.cameraOn;

    el.start.disabled = st.loading || !hasSomething || !cameraReady;
    el.start.textContent = st.intent === 'switch' ? 'Показать это' : 'Начать демонстрацию';

    const parts = [];
    if (isCamera) {
      const opt = el.camDevice && el.camDevice.options[el.camDevice.selectedIndex];
      parts.push(`Камера: ${opt ? opt.textContent : 'по умолчанию'}`);
    } else if (picked.length === 1) {
      parts.push(`${st.kind === 'screen' ? 'Экран' : 'Окно'}: ${picked[0].name}`);
    } else if (picked.length > 1) {
      parts.push(`Экраны (${picked.length}): ${picked.map((p) => p.name).join(' + ')}`);
    } else if (st.cameraOn) {
      parts.push('Камера');
    } else {
      parts.push('Выбери источник');
    }
    if (st.micOn) parts.push('микрофон');
    if (el.audio.checked && !isCamera) parts.push('звук системы');
    el.hint.textContent = parts.join(' · ');

    if (el.screenNote) {
      el.screenNote.textContent = st.kind === 'screen' && st.selectedIds.size ? `${st.selectedIds.size} из 2 экранов` : '';
    }
  }

  /* ── камера ── */

  async function stopCameraPreview() {
    if (camStream) {
      for (const t of camStream.getTracks()) {
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      }
      camStream = null;
    }
    if (el.camVideo) el.camVideo.srcObject = null;
  }

  async function fillDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      const mics = devices.filter((d) => d.kind === 'audioinput');

      if (el.camDevice) {
        const current = el.camDevice.value || st.cameraDeviceId || '';
        el.camDevice.innerHTML = '';
        if (!cams.length) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'Камера не найдена';
          opt.disabled = true;
          el.camDevice.appendChild(opt);
        } else {
          cams.forEach((cam, i) => {
            const opt = document.createElement('option');
            opt.value = cam.deviceId;
            opt.textContent = cam.label || `Камера ${i + 1}`;
            el.camDevice.appendChild(opt);
          });
          const pick = cams.find((c) => c.deviceId === current) || cams[0];
          el.camDevice.value = pick.deviceId;
          st.cameraDeviceId = pick.deviceId;
        }
      }

      if (el.micDevice) {
        const current = el.micDevice.value || st.micDeviceId || '';
        el.micDevice.innerHTML = '';
        if (!mics.length) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'Микрофон не найден';
          opt.disabled = true;
          el.micDevice.appendChild(opt);
        } else {
          mics.forEach((mic, i) => {
            const opt = document.createElement('option');
            opt.value = mic.deviceId;
            opt.textContent = mic.label || `Микрофон ${i + 1}`;
            el.micDevice.appendChild(opt);
          });
          const pick = mics.find((m) => m.deviceId === current) || mics[0];
          el.micDevice.value = pick.deviceId;
          st.micDeviceId = pick.deviceId;
        }
      }
    } catch (err) {
      console.warn('[picker] enumerateDevices failed', err && err.message);
    }
  }

  async function startCameraPreview(deviceId) {
    await stopCameraPreview();
    if (!el.camVideo) return false;
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      el.camVideo.srcObject = camStream;
      el.camVideo.play().catch(() => {});
      const track = camStream.getVideoTracks()[0];
      if (el.camNote) el.camNote.textContent = (track && track.label) || 'Предпросмотр камеры';
      st.cameraDeviceId = (track && track.getSettings().deviceId) || deviceId || '';
      return true;
    } catch (err) {
      if (el.camNote) el.camNote.textContent = 'Камера недоступна: ' + ((err && err.message) || err);
      return false;
    }
  }

  function setTab(kind) {
    const prev = st.kind;
    st.kind = kind;
    for (const b of SL.$$('.seg-btn', el.tabs)) b.classList.toggle('is-active', b.dataset.kind === kind);
    el.search.placeholder = kind === 'window' ? 'Поиск окна…' : kind === 'camera' ? 'Камера' : 'Поиск экрана…';

    if (prev === 'camera' && kind !== 'camera') {
      stopCameraPreview();
      st.cameraOn = false;
      if (el.camOn) el.camOn.checked = false;
      updateFoot();
    }

    const isCamera = kind === 'camera';
    el.grid.hidden = isCamera;
    if (el.cameraPane) el.cameraPane.hidden = !isCamera;
    el.search.disabled = isCamera;
    if (el.audioWrap) el.audioWrap.style.opacity = isCamera ? '0.4' : '';
    if (el.audio) el.audio.disabled = isCamera || SL.info.audioLoopback === false;

    if (isCamera) {
      st.cameraOn = true;
      if (el.camOn) el.camOn.checked = true;
      fillDevices()
        .then(() => startCameraPreview(el.camDevice.value || st.cameraDeviceId))
        .then(updateFoot);
      updateFoot();
      return;
    }

    if (kind !== 'screen') {
      // Для окон оставляем только первый выбранный экран-совместимый id.
      const keep = Array.from(st.selectedIds)[0];
      st.selectedIds = new Set(keep ? [keep] : []);
      if (keep && !st.sources.some((s) => s.id === keep && s.kind === kind)) st.selectedIds.clear();
    }
    if (!st.selectedIds.size) {
      const first = st.sources.find((s) => s.kind === kind);
      if (first) st.selectedIds.add(first.id);
    }
    render();
  }

  async function load() {
    st.loading = true;
    render();
    try {
      st.sources = await window.sl.listSources();
    } catch (err) {
      st.sources = [];
      SL.toast('Не удалось получить список окон: ' + (err && err.message ? err.message : err), 'err');
    }
    st.loading = false;
    if (!st.selectedIds.size) {
      const first = st.sources.find((s) => s.kind === st.kind);
      if (first) st.selectedIds.add(first.id);
    }
    render();
  }

  async function open(intent) {
    loadAudioModes().catch(() => {});
    loadProcAudio().catch(() => {});
    grab();
    st.intent = intent || 'new';
    st.kind = 'screen';
    st.selectedIds.clear();
    st.cameraOn = false;
    st.micOn = false;
    if (el.camOn) el.camOn.checked = false;
    el.search.value = '';
    el.search.disabled = false;
    el.grid.hidden = false;
    if (el.cameraPane) el.cameraPane.hidden = true;
    el.title.textContent = st.intent === 'switch' ? 'Сменить источник' : 'Что показать?';
    buildPresetOptions();
    syncControls();
    for (const b of SL.$$('.seg-btn', el.tabs)) b.classList.toggle('is-active', b.dataset.kind === 'screen');
    el.search.placeholder = 'Поиск экрана…';
    el.modal.hidden = false;
    if (st.intent === 'switch' && SL.Host.sharing) {
      // предзаполняем текущим составом
      st.cameraOn = SL.Host.sources.some((s) => s.role === 'camera');
      if (el.camOn) el.camOn.checked = st.cameraOn;
      st.micOn = SL.Host.sources.some((s) => s.role === 'mic');
      if (el.mic) el.mic.checked = st.micOn;
      updateFoot();
    }
    await load();
    fillDevices().then(() => {
      if (el.mic) el.mic.checked = st.micOn;
      el.micDevice.disabled = !st.micOn;
      updateFoot();
    });
  }

  function close() {
    stopProbe();
    stopCameraPreview();
    if (el.modal) el.modal.hidden = true;
  }

  function buildPayload() {
    const picked = selectedSources();
    return {
      screens: picked.map((s) => ({ id: s.id, name: s.name })),
      camera: st.cameraOn ? { deviceId: st.cameraDeviceId || null } : null,
      mic: st.micOn ? { deviceId: st.micDeviceId || null } : null,
      systemAudio: el.audio.checked && SL.info.audioLoopback !== false,
      audioAppPid: selectedAudioApp(),
      audioMode: selectedAudioMode(),
      audioDeviceId: selectedAudioDevice(),
      preset: el.preset.value,
    };
  }

  async function start() {
    const isCamera = st.kind === 'camera';
    if (isCamera && !st.cameraOn) {
      st.cameraOn = true;
      if (el.camOn) el.camOn.checked = true;
    }
    const payload = buildPayload();
    const hasSource = payload.screens.length || payload.camera || payload.mic;
    if (!hasSource) return;

    // Выбранную камеру отпускаем: захват откроет её заново.
    await stopCameraPreview();

    el.start.disabled = true;
    el.start.textContent = 'Запуск…';

    try {
      await SL.saveSettings({ preset: payload.preset, shareAudio: payload.systemAudio });

      if (SL.Host.voiceOnly) {
        await SL.Host.startSharing(payload);
        SL.toast('Демонстрация началась', 'ok', 2200);
        close();
        SL.showScreen('share');
        SL.App.renderHost();
        return;
      }

      // Комната уже есть — меняем источники НА МЕСТЕ. Раньше здесь вызывался
      // Host.start(), который закрывал комнату и создавал новую с другим кодом:
      // зрителя выкидывало («вылетает при смене окна»).
      if (SL.Host.code || SL.Host.sharing) {
        try {
          await SL.Host.applySources(payload);
          SL.toast(SL.Host.sharing ? 'Источники обновлены' : 'Демонстрация началась', 'ok', 2200);
          close();
          if (!SL.Host.voiceOnly) SL.showScreen('share');
          SL.App.renderHost();
          return;
        } catch (err) {
          if (SL.log) SL.log('[picker] applySources failed', String((err && err.message) || err));
          // Комнату НЕ трогаем: раньше после ошибки код шёл в Host.start(),
          // который закрывал комнату и выкидывал зрителя.
          SL.toast('Не удалось сменить источник: ' + ((err && err.message) || err) + '. Комната осталась.', 'error', 6000);
          close();
          return; // комнату не трогаем
        }
      }

      await SL.Host.start({ ...payload, code: st.forceCode });
      st.forceCode = null;
      close();
      SL.showScreen('share');
      SL.App.renderHost();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      SL.toast('Не удалось начать демонстрацию: ' + msg, 'err', 6000);
      console.error(err);
    } finally {
      if (el.start) {
        el.start.disabled = false;
        updateFoot();
      }
    }
  }

  async function unlockMicLabels() {
    try {
      const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
      tmp.getTracks().forEach((t) => t.stop());
    } catch {
      /* пользователь запретил — не критично */
    }
    await fillDevices();
  }

  SL.Picker = {
    init() {
      grab();
      el.tabs.addEventListener('click', (e) => {
        const btn = e.target.closest('.seg-btn');
        if (btn) setTab(btn.dataset.kind);
      });
      el.search.addEventListener('input', render);
      el.refresh.addEventListener('click', load);
      el.start.addEventListener('click', start);
      el.audio.addEventListener('change', () => {
        SL.saveSettings({ shareAudio: el.audio.checked });
        updateFoot();
      });
      el.preset.addEventListener('change', () => {
        SL.saveSettings({ preset: el.preset.value });
        updateFoot();
      });

      if (el.camDevice) {
        el.camDevice.addEventListener('change', async () => {
          st.cameraDeviceId = el.camDevice.value;
          await startCameraPreview(st.cameraDeviceId);
          updateFoot();
        });
      }

      if (el.camOn) {
        el.camOn.addEventListener('change', async () => {
          st.cameraOn = el.camOn.checked;
          if (st.cameraOn) {
            // Короткий доступ, чтобы Windows разрешил камеру и отдал названия устройств.
            if (!st.cameraDeviceId) await startCameraPreview();
            await stopCameraPreview();
            await fillDevices();
          }
          updateFoot();
        });
      }

      if (el.mic) {
        el.mic.addEventListener('change', async () => {
          st.micOn = el.mic.checked;
          el.micDevice.disabled = !st.micOn;
          if (st.micOn) {
            if (!el.micDevice.options.length || !el.micDevice.value) await unlockMicLabels();
            SL.toast('Микрофон будет передаваться зрителям', 'info', 3000);
          }
          updateFoot();
        });
      }
      if (el.micDevice) {
        el.micDevice.addEventListener('change', () => {
          st.micDeviceId = el.micDevice.value;
          updateFoot();
        });
      }

      el.modal.addEventListener('click', (e) => {
        if (e.target === el.modal || e.target.closest('[data-close]')) close();
      });
    },

    /** Включить камеру программно (для вкладки «Камера»). */
    enableCamera(on) {
      st.cameraOn = !!on;
      updateFoot();
    },

    async openCamera(intent) {
      await this.open(intent || 'new');
      setTab('camera');
    },
    open,
    close,
    isOpen: () => el.modal && !el.modal.hidden,
    get cameraOn() {
      return st.cameraOn;
    },
    setCameraOn(on) {
      st.cameraOn = !!on;
    },
    setForceCode(code) {
      st.forceCode = code || null;
    },
  };
})();
