'use strict';
/**
 * Звук отдельного приложения и режим «без эха» (как в Discord).
 * main-процесс запускает native/bin/wasapi-helper.exe:
 *   --pid N     → звук только этого процесса
 *   --exclude N → весь системный звук, кроме процесса N (сам ScreenLink)
 * Хелпер отдаёт PCM float32 48кГц стерео в stdout, здесь он превращается в
 * MediaStreamTrack через AudioWorklet с кольцевым буфером.
 */
(() => {
  const SL = (window.SL = window.SL || {});

  let ctx = null;
  let node = null;
  let dest = null;
  let track = null;
  let unsubscribe = null;
  let running = false;
  let pid = 0;
  let lastError = '';
  let mode = ''; // 'app' | 'exclude'

  const WORKLET = `
    class PcmFeeder extends AudioWorkletProcessor {
      constructor() {
        super();
        this.buf = new Float32Array(48000 * 2 * 2);
        this.read = 0;
        this.write = 0;
        this.port.onmessage = (e) => {
          const data = e.data;
          if (!data || !data.length) return;
          for (let i = 0; i < data.length; i++) {
            this.buf[this.write] = data[i];
            this.write = (this.write + 1) % this.buf.length;
          }
        };
      }
      process(inputs, outputs) {
        const out = outputs[0];
        const ch0 = out[0];
        const ch1 = out[1] || out[0];
        const size = ch0.length;
        for (let i = 0; i < size; i++) {
          if (this.read === this.write) {
            ch0[i] = 0;
            ch1[i] = 0;
            continue;
          }
          const v = this.buf[this.read];
          this.read = (this.read + 1) % this.buf.length;
          ch0[i] = v;
          ch1[i] = v;
        }
        return true;
      }
    }
    registerProcessor('pcm-feeder', PcmFeeder);
  `;

  async function ensureWorklet() {
    if (ctx) return ctx;
    ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    node = new AudioWorkletNode(ctx, 'pcm-feeder', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    dest = ctx.createMediaStreamDestination();
    node.connect(dest);
    track = dest.stream.getAudioTracks()[0];
    return ctx;
  }

  /** Подписка на PCM-чанки из main-процесса. */
  function attach() {
    if (unsubscribe) return;
    if (!window.sl || !window.sl.onProcAudio) return;
    unsubscribe = window.sl.onProcAudio((msg) => {
      if (msg.type === 'end') {
        running = false;
        if (msg.error) lastError = msg.error;
        if (SL.log) SL.log('[proc-audio] end', msg.code, msg.error || '');
        return;
      }
      if (!node || !msg.buf) return;
      const bytes = msg.buf;
      const view = new DataView(
        bytes.buffer ? bytes.buffer : bytes,
        bytes.byteOffset || 0,
        bytes.byteLength || bytes.length,
      );
      const count = Math.floor((bytes.byteLength || bytes.length) / 4);
      const floats = new Float32Array(count);
      for (let i = 0; i < count; i++) floats[i] = view.getFloat32(i * 4, true);
      try {
        node.port.postMessage(floats);
      } catch {
        /* ignore */
      }
    });
  }

  async function begin(arg, kind) {
    if (!window.sl || !window.sl.procAudioStart) throw new Error('нет доступа к хелперу');
    await ensureWorklet();
    if (ctx.state === 'suspended') await ctx.resume();
    const res = await window.sl.procAudioStart(arg);
    if (!res || !res.ok) throw new Error((res && res.error) || 'не удалось запустить захват');
    running = true;
    mode = kind;
    attach();
    return track;
  }

  SL.ProcAudio = {
    async info() {
      if (!window.sl || !window.sl.procAudioInfo) return { available: false, supported: false, excludeSupported: false };
      const info = await window.sl.procAudioInfo();
      if (info && info.available && window.sl.procAudioProbeExclude) {
        try {
          info.excludeSupported = await window.sl.procAudioProbeExclude();
        } catch {
          info.excludeSupported = false;
        }
      }
      return info;
    },

    async list() {
      if (!window.sl || !window.sl.procAudioList) return { ok: false, apps: [] };
      return window.sl.procAudioList();
    },

    /** Звук одного приложения. */
    async start(targetPid) {
      pid = Number(targetPid) || 0;
      return begin(targetPid, 'app');
    },

    /** «Как в Discord»: весь системный звук, кроме самого ScreenLink. */
    async startExclude() {
      pid = 0;
      return begin({ exclude: true }, 'exclude');
    },

    async stop() {
      running = false;
      pid = 0;
      mode = '';
      if (window.sl && window.sl.procAudioStop) await window.sl.procAudioStop().catch(() => {});
      return true;
    },

    get track() {
      return track;
    },
    get running() {
      return running;
    },
    get pid() {
      return pid;
    },
    get mode() {
      return mode;
    },
    get error() {
      return lastError;
    },
  };
})();
