'use strict';
/*
 * Signal — канал сигнализации для WebRTC без своего сервера.
 *
 * Транспорт: ntfy (https://ntfy.sh) — публичный pub/sub по HTTP + WebSocket.
 * Аккаунт не нужен, сервер можно заменить своим (свой ntfy) в настройках.
 * Топик выводится из кода комнаты через SHA-256, поэтому по имени топика
 * нельзя узнать код. Полезная нагрузка — сжатый JSON (gzip + base64).
 */
(function () {
  const SL = window.SL;

  const DEFAULT_SERVER = 'https://ntfy.sh';
  const MAX_TEXT = 3400; // ntfy.sh обрезает сообщения больше ~4 КБ
  const WS_TIMEOUT = 9000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomId = (n = 8) =>
    Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => (b % 36).toString(36)).join('');

  function normalizeServer(raw) {
    let s = String(raw || DEFAULT_SERVER).trim();
    if (!s) s = DEFAULT_SERVER;
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    return s.replace(/\/+$/, '');
  }

  /** Топик ntfy: sha256(код) — имя топика не выдаёт код. */
  async function topicFor(code) {
    const data = new TextEncoder().encode('screenlink/v1|' + SL.normalizeCode(code));
    const digest = await crypto.subtle.digest('SHA-256', data);
    const hex = Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
    return 'sl1' + hex;
  }

  SL.Signal = {
    defaultServer: DEFAULT_SERVER,

    /**
     * @param {{code:string, role:'host'|'viewer', onMessage:Function, onStatus?:Function, selfId?:string}} opts
     */
    async open(opts) {
      const server = normalizeServer((SL.settings.signaling || {}).server);
      const topic = await topicFor(opts.code);
      const selfId = opts.selfId || (opts.role === 'host' ? 'h' : 'v') + randomId(10);
      const status = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};

      const state = {
        closed: false,
        ws: null,
        chunks: new Map(),
        seen: new Set(),
        polling: false,
        since: Math.floor(Date.now() / 1000) - 1,
        reconnectTimer: null,
        attempts: 0,
        sendChain: Promise.resolve(),
      };

      if (SL.debug) SL.log('[sig] server', server, 'topic', topic);
      const dbg = (...a) => {
        if (SL.debug) SL.log('[sig]', ...a);
      };

      function dispatch(msg) {
        if (!msg || typeof msg !== 'object') return;
        if (msg.from === selfId) return;
        if (msg.to && msg.to !== selfId) return;
        if (SL.log) SL.log('[sig] recv', msg.t, 'from', msg.from, '->', msg.to || '*');
        dbg('recv', msg.t, msg.from, '->', msg.to || '*', msg.sdp ? msg.sdp.length : '');
        if (msg.id) {
          if (state.seen.has(msg.id)) return;
          state.seen.add(msg.id);
          if (state.seen.size > 800) state.seen.clear();
        }
        try {
          opts.onMessage(msg);
        } catch (err) {
          console.warn('[signal] handler error', err);
        }
      }

      async function handleText(text) {
        if (!text || typeof text !== 'string') return;
        if (text.charCodeAt(0) === 123) {
          // '{' — служебный конверт (фрагмент большого сообщения)
          let env;
          try {
            env = JSON.parse(text);
          } catch {
            return;
          }
          if (env && env.k === 'c' && Number.isInteger(env.n) && Number.isInteger(env.i)) {
            // fill(null): иначе every() пропускает дырки в разреженном массиве.
            const entry =
              state.chunks.get(env.id) ||
              { parts: new Array(env.n).fill(null), n: env.n, t: Date.now() };
            entry.parts[env.i] = env.d;
            state.chunks.set(env.id, entry);
            const ready = entry.parts.length === env.n && entry.parts.every((p) => typeof p === 'string');
            if (ready) {
              state.chunks.delete(env.id);
              await handleText(entry.parts.join(''));
            } else if (state.chunks.size > 40) {
              const oldest = [...state.chunks.entries()].sort((a, b) => a[1].t - b[1].t)[0];
              if (oldest) state.chunks.delete(oldest[0]);
            }
            return;
          }
          return;
        }
        let msg;
        try {
          msg = await SL.unpackMessage(text);
        } catch (err) {
          if (SL.debug) SL.log('[sig] unpack fail', 'len', text.length, 'head', JSON.stringify(text.slice(0, 16)), String(err && err.message || err));
          else console.warn('[signal] cannot unpack message', err);
          return;
        }
        dispatch(msg);
      }

      function onWsEvent(raw) {
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          return;
        }
        if (!ev || ev.event !== 'message') return;
        if (ev.time) state.since = ev.time;
        handleText(ev.message);
      }

      function connectWs() {
        return new Promise((resolve, reject) => {
          const url = server.replace(/^http/i, 'ws') + '/' + topic + '/ws';
          let ws;
          try {
            ws = new WebSocket(url);
          } catch (err) {
            reject(err);
            return;
          }
          const timer = setTimeout(() => {
            try {
              ws.close();
            } catch {
              /* ignore */
            }
            reject(new Error('таймаут WebSocket'));
          }, WS_TIMEOUT);

          ws.addEventListener('open', () => {
            clearTimeout(timer);
            state.ws = ws;
            resolve(ws);
          });
          ws.addEventListener('message', (e) => onWsEvent(e.data));
          ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('WebSocket недоступен'));
          });
          ws.addEventListener('close', () => {
            clearTimeout(timer);
            state.ws = null;
            if (!state.closed) scheduleReconnect();
          });
        });
      }

      async function pollOnce() {
        const url = `${server}/${topic}/json?poll=1&since=${state.since}`;
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error('опрос сигнализации: HTTP ' + res.status);
        const text = await res.text();
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev.event !== 'message') continue;
          if (ev.time) state.since = ev.time;
          await handleText(ev.message);
        }
      }

      async function pollLoop() {
        if (state.polling) return;
        state.polling = true;
        status('poll');
        while (!state.closed) {
          try {
            await pollOnce();
          } catch (err) {
            console.warn('[signal] poll failed', err && err.message);
          }
          await sleep(1500);
        }
      }

      async function start() {
        for (let attempt = 0; attempt < 3 && !state.closed; attempt++) {
          try {
            await connectWs();
            state.mode = 'ws';
            dbg('ws open');
            status('online');
            return;
          } catch (err) {
            console.warn('[signal] ws attempt failed:', err && err.message);
            await sleep(600 + attempt * 900);
          }
        }
        if (!state.closed) {
          console.warn('[signal] WebSocket недоступен, переключаюсь на HTTP-опрос');
          pollLoop();
        }
      }

      function scheduleReconnect() {
        if (state.closed) return;
        state.attempts += 1;
        if (state.attempts > 12) {
          pollLoop();
          return;
        }
        const delay = Math.min(8000, 800 * state.attempts);
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = setTimeout(async () => {
          if (state.closed) return;
          try {
            await connectWs();
            state.attempts = 0;
            status('online');
          } catch {
            scheduleReconnect();
          }
        }, delay);
        status('reconnect');
      }

      let lastPost = 0;

      async function post(text) {
        // ntfy.sh ограничивает частоту: держим минимальный интервал и повторяем на 429.
        const wait = 120 - (Date.now() - lastPost);
        if (wait > 0) await sleep(wait);
        lastPost = Date.now();
        const res = await fetch(`${server}/${topic}`, {
          method: 'POST',
          body: text,
          headers: { 'Content-Type': 'text/plain' },
          cache: 'no-store',
        });
        if (!res.ok) {
          const err = new Error('сигнализация: HTTP ' + res.status);
          err.status = res.status;
          throw err;
        }
      }

      async function postWithRetry(text) {
        let delay = 1200;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            await post(text);
            return;
          } catch (err) {
            const status = err && err.status;
            if (status !== 429 && status !== 503) throw err;
            await sleep(delay);
            delay *= 2;
          }
        }
        throw new Error('сигнализация: сервер перегружен (429)');
      }

      async function send(obj) {
        if (state.closed) throw new Error('сигнализация закрыта');
        const payload = { ...obj, from: selfId, id: randomId(10), ts: Date.now() };
        const packed = await SL.packMessage(payload);
        if (SL.log) SL.log('[sig] send', obj.t, '->', obj.to || '*', 'len', packed.length);
        dbg('send', obj.t, 'to', obj.to || '*', 'len', packed.length);
        const task = async () => {
          if (packed.length <= MAX_TEXT) {
            await postWithRetry(packed);
            return;
          }
          const id = randomId(8);
          const n = Math.ceil(packed.length / MAX_TEXT);
          for (let i = 0; i < n; i++) {
            await postWithRetry(JSON.stringify({ k: 'c', id, i, n, d: packed.slice(i * MAX_TEXT, (i + 1) * MAX_TEXT) }));
          }
        };
        const result = state.sendChain.then(task, task);
        state.sendChain = result.catch(() => {});
        return result;
      }

      await start();

      return {
        topic,
        server,
        selfId,
        get mode() {
          return state.polling ? 'poll' : 'ws';
        },
        send,
        get online() {
          return !!state.ws && state.ws.readyState === 1;
        },
        close() {
          state.closed = true;
          clearTimeout(state.reconnectTimer);
          state.chunks.clear();
          if (state.ws) {
            try {
              state.ws.close();
            } catch {
              /* ignore */
            }
            state.ws = null;
          }
        },
      };
    },
  };
})();
