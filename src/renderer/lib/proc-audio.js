'use strict';
/**
 * Звук отдельного приложения (Windows 11+).
 * main-процесс запускает native/bin/wasapi-helper.exe, тот отдаёт PCM float32
 * 48кГц стерео в stdout. Здесь PCM превращается в MediaStreamTrack через
 * AudioWorklet с кольцевым буфером.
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

  SL.ProcAudio = {
    async info() {
      if (!window.sl || !window.sl.procAudioInfo) return { available: false, supported: false };
      return window.sl.procAudioInfo();
    },

    async list() {
      if (!window.sl || !window.sl.procAudioList) return { ok: false, apps: [] };
      return window.sl.procAudioList();
    },

    /** Начать захват звука процесса; возвращает аудиодорожку. */
    async start(targetPid) {
      if (!window.sl || !window.sl.procAudioStart) throw new Error('нет доступа к хелперу');
      await ensureWorklet();
      if (ctx.state === 'suspended') await ctx.resume();
      const res = await window.sl.procAudioStart(targetPid);
      if (!res || !res.ok) throw new Error((res && res.error) || 'не удалось запустить захват');
      pid = Number(targetPid) || 0;
      running = true;
      if (!unsubscribe) {
        unsubscribe = window.sl.onProcAudio((msg) => {
          if (msg.type === 'end') {
            running = false;
            if (msg.error) lastError = msg.error;
            if (SL.log) SL.log('[proc-audio] end', msg.code, msg.error || '');
            return;
          }
          if (!node || !msg.buf) return;
          const bytes = msg.buf;
          const view = new DataView(bytes.buffer ? bytes.buffer : bytes, bytes.byteOffset || 0, bytes.byteLength || bytes.length);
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
      return track;
    },

    async stop() {
      running = false;
      pid = 0;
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
    get error() {
      return lastError;
    },
  };
})();
