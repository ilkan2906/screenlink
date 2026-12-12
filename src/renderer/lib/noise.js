'use strict';
/*
 * Шумоизоляция микрофона: WebAudio-цепочка "высокочастотный фильтр → шумовые ворота →
 * компрессор". Уровни как в Discord: выкл / мягко / средне / сильно.
 *
 * Без внешних зависимостей и нейросетей: ворота работают по уровню сигнала (RMS) с плавными
 * огибающими, поэтому клавиатура, вентилятор и улица уходят вниз, а речь остаётся.
 * Итог — новый MediaStreamTrack, который подменяется в голосовом соединении.
 */
(function () {
  const SL = window.SL;

  const LEVELS = {
    off: { label: 'Выключена', threshold: 0, floor: 1, attack: 0.004, release: 0.2 },
    soft: { label: 'Мягко', threshold: 0.004, floor: 0.6, attack: 0.005, release: 0.25 },
    medium: { label: 'Средне', threshold: 0.01, floor: 0.35, attack: 0.004, release: 0.18 },
    strong: { label: 'Сильно', threshold: 0.022, floor: 0.12, attack: 0.003, release: 0.12 },
  };

  let ctx = null;
  let source = null;
  let highpass = null;
  let gate = null;
  let compressor = null;
  let destination = null;
  let gainNode = null;
  let micGain = 1;
  let analyser = null;
  let monitor = null;
  let loop = null;
  let rawStream = null;
  let processedTrack = null;
  let levelKey = 'medium';
  let openRatio = 1;
  let lastRms = 0;

  function rmsOf(buf) {
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    return Math.sqrt(sum / buf.length);
  }

  function tick() {
    if (!analyser || !gate || !ctx) return;
    const buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    const rms = rmsOf(buf);
    lastRms = rms;
    const preset = LEVELS[levelKey] || LEVELS.medium;

    // Плавный экспандер: чем тише сигнал относительно порога, тем сильнее глушим.
    let target = 1;
    if (preset.threshold > 0) {
      if (rms >= preset.threshold) target = 1;
      else if (rms <= preset.threshold * 0.35) target = preset.floor;
      else {
        const t = (rms - preset.threshold * 0.35) / (preset.threshold * 0.65);
        target = preset.floor + (1 - preset.floor) * Math.max(0, Math.min(1, t));
      }
    }
    const tau = target > openRatio ? preset.attack : preset.release;
    openRatio = target;
    gate.gain.setTargetAtTime(target, ctx.currentTime, Math.max(0.005, tau / 3));
  }

  SL.Noise = {
    LEVELS,

    get level() {
      return levelKey;
    },

    get active() {
      return !!ctx;
    },

    /** Обработанная дорожка или null, если фильтр не нужен. */
    process(stream, key, gain = 1) {
      this.dispose();
      levelKey = LEVELS[key] ? key : 'medium';
      micGain = Math.max(0, Math.min(3, Number(gain) || 1));
      rawStream = stream;

      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        ctx = new AudioCtor({ sampleRate: 48000 });
        source = ctx.createMediaStreamSource(stream);

        highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 90;
        highpass.Q.value = 0.7;

        gate = ctx.createGain();
        gate.gain.value = 1;

        gainNode = ctx.createGain();
        gainNode.gain.value = micGain;

        compressor = ctx.createDynamicsCompressor();
        compressor.threshold.value = -20;
        compressor.knee.value = 8;
        compressor.ratio.value = 3;
        compressor.attack.value = 0.003;
        compressor.release.value = 0.15;

        destination = ctx.createMediaStreamDestination();

        // Анализатор слушает вход до ворот — по нему решаем, открывать ли.
        analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.6;

        source.connect(analyser);
        source.connect(highpass);
        highpass.connect(gate);
        gate.connect(gainNode);
        gainNode.connect(compressor);
        compressor.connect(destination);

        loop = setInterval(tick, 20);
        processedTrack = destination.stream.getAudioTracks()[0];
        if (processedTrack) {
          processedTrack.contentHint = 'speech';
          processedTrack.enabled = true;
        }
        return processedTrack;
      } catch (err) {
        console.warn('[noise] не удалось включить шумоизоляцию:', err && err.message);
        this.dispose();
        return null;
      }
    },

    /** Громкость своего микрофона (0..3, где 1 — 100 %). */
    setGain(value) {
      micGain = Math.max(0, Math.min(3, Number(value) || 0));
      if (gainNode && ctx) gainNode.gain.setTargetAtTime(micGain, ctx.currentTime, 0.05);
      return micGain;
    },

    get gain() {
      return micGain;
    },

    setLevel(key) {
      if (!LEVELS[key]) return;
      levelKey = key;
      if (key === 'off') {
        this.dispose();
        return;
      }
      if (gate && ctx) {
        gate.gain.setTargetAtTime(1, ctx.currentTime, 0.05);
        openRatio = 1;
      }
    },

    stats() {
      return {
        level: levelKey,
        active: !!ctx,
        gain: micGain,
        rms: Math.round(lastRms * 1000) / 1000,
        gate: Math.round(openRatio * 100) / 100,
        track: processedTrack ? processedTrack.readyState : null,
      };
    },

    dispose() {
      if (loop) clearInterval(loop);
      loop = null;
      if (monitor) clearInterval(monitor);
      monitor = null;
      for (const node of [source, highpass, gate, gainNode, compressor, analyser]) {
        try {
          node && node.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (ctx) {
        ctx.close().catch(() => {});
        ctx = null;
      }
      source = null;
      gainNode = null;
      highpass = null;
      gate = null;
      compressor = null;
      analyser = null;
      destination = null;
      processedTrack = null;
      rawStream = null;
      openRatio = 1;
      lastRms = 0;
    },
  };
})();
