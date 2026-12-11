'use strict';
/* Пикер источника: экраны и окна с миниатюрами, как в Discord. */
(function () {
  const SL = window.SL;
  const st = { sources: [], kind: 'screen', selectedId: null, intent: 'new', loading: false, forceCode: null };
  const el = {};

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

  function makeCard(src) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'src' + (src.id === st.selectedId ? ' is-selected' : '');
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
      st.selectedId = src.id;
      render();
    });
    btn.addEventListener('dblclick', () => start());
    return btn;
  }

  function render() {
    const list = filtered();
    el.grid.innerHTML = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'grid-empty';
      empty.textContent = st.loading ? 'Ищем окна…' : 'Ничего не найдено';
      el.grid.appendChild(empty);
    } else {
      for (const src of list) el.grid.appendChild(makeCard(src));
    }
    updateFoot();
  }

  function updateFoot() {
    const sel = st.sources.find((s) => s.id === st.selectedId);
    el.start.disabled = !sel || st.loading;
    el.start.textContent = st.intent === 'switch' ? 'Показать это' : 'Начать демонстрацию';
    el.hint.textContent = sel
      ? `${st.kind === 'screen' ? 'Экран' : 'Окно'}: ${sel.name}`
      : 'Выбери экран или окно';
  }

  function setTab(kind) {
    st.kind = kind;
    for (const b of SL.$$('.seg-btn', el.tabs)) b.classList.toggle('is-active', b.dataset.kind === kind);
    el.search.placeholder = kind === 'window' ? 'Поиск окна…' : 'Поиск экрана…';
    if (!st.sources.some((s) => s.id === st.selectedId && s.kind === kind)) {
      const first = st.sources.find((s) => s.kind === kind);
      st.selectedId = first ? first.id : null;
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
    if (!st.sources.some((s) => s.id === st.selectedId)) {
      const first = st.sources.find((s) => s.kind === st.kind) || st.sources[0];
      st.selectedId = first ? first.id : null;
    }
    render();
  }

  async function open(intent) {
    grab();
    st.intent = intent || 'new';
    st.kind = 'screen';
    st.selectedId = null;
    el.search.value = '';
    el.title.textContent = st.intent === 'switch' ? 'Сменить источник' : 'Что показать?';
    buildPresetOptions();
    syncControls();
    for (const b of SL.$$('.seg-btn', el.tabs)) b.classList.toggle('is-active', b.dataset.kind === 'screen');
    el.search.placeholder = 'Поиск экрана…';
    el.modal.hidden = false;
    await load();
  }

  function close() {
    if (el.modal) el.modal.hidden = true;
  }

  async function start() {
    const src = st.sources.find((s) => s.id === st.selectedId);
    if (!src || st.loading) return;
    const preset = el.preset.value;
    const withAudio = el.audio.checked && SL.info.audioLoopback !== false;

    el.start.disabled = true;
    el.start.textContent = 'Запуск…';

    try {
      await SL.saveSettings({ preset, shareAudio: withAudio });

      if (st.intent === 'switch' && SL.Host.sharing) {
        await SL.Host.switchSource({ sourceId: src.id, sourceName: src.name });
        SL.toast('Источник изменён', 'ok', 2200);
        close();
        return;
      }

      await SL.Host.start({
        sourceId: src.id,
        sourceName: src.name,
        preset,
        withAudio,
        code: st.forceCode,
      });
      st.forceCode = null;
      close();
      SL.showScreen('share');
      SL.App.renderHost();
      if (withAudio && !SL.Host.hasAudio) {
        SL.toast('Звук системы недоступен: Windows не отдал loopback', 'warn', 5000);
      }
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
      el.audio.addEventListener('change', () => SL.saveSettings({ shareAudio: el.audio.checked }));
      el.preset.addEventListener('change', () => SL.saveSettings({ preset: el.preset.value }));
      el.modal.addEventListener('click', (e) => {
        if (e.target === el.modal || e.target.closest('[data-close]')) close();
      });
    },
    open,
    close,
    isOpen: () => el.modal && !el.modal.hidden,
    setForceCode(code) {
      st.forceCode = code || null;
    },
  };
})();
