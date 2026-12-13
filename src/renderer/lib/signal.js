'use strict';
/*
 * Signal — канал сигнализации для WebRTC без своего сервера.
 *
 * Транспорт: публичные ntfy-серверы (HTTP + WebSocket). Аккаунт не нужен.
 * Работаем СРАЗУ С НЕСКОЛЬКИМИ серверами: публикуем на все, слушаем все,
 * дубликаты отсекаем по id сообщения. Если один сервер ограничил запросы (429)
 * или недоступен — остальные продолжают работать, комната не ломается.
 *
 * Топик выводится из кода комнаты через SHA-256, полезная нагрузка сжимается
 * (gzip + base64) и при необходимости режется на части.
 */
(function () {
  const SL = window.SL;

  const DEFAULT_SERVER = 'https://ntfy.sh';
  const DEFAULT_MIRRORS = ['https://ntfy.envs.net', 'https://ntfy.adminforge.de', 'https://ntfy.hostux.net'];
  const MAX_TEXT = 3400; // ntfy режет сообщения больше ~4 КБ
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

  function serverList() {
    const cfg = SL.settings.signaling || {};
    const primary = normalizeServer(cfg.server);
    const mirrors = Array.isArray(cfg.mirrors) ? cfg.mirrors : DEFAULT_MIRRORS;
    const all = [primary, ...mirrors.map(normalizeServer)].filter(Boolean);
    return Array.from(new Set(all));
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
    defaultMirrors: DEFAULT_MIRRORS,

    /**
     * @param {{code:string, role:'host'|'viewer', onMessage:Function, onStatus?:Function, selfId?:string}} opts
     */
    async open(opts) {
      const servers = serverList();
      const topic = await topicFor(opts.code);
      const selfId = opts.selfId || (opts.role === 'host' ? 'h' : 'v') + randomId(10);
      const code = opts.code;
      const status = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};

      let sigKey = null; // AES-ключ содержимого (код + пароль комнаты)
      // В открытом виде — только рукопожатие (чтобы понятно было «неверный пароль»).
      const PLAIN_TYPES = new Set(['hello', 'auth', 'auth-reply', 'denied', 'ping', 'pong']);
      const state = {
        closed: false,
        chunks: new Map(),
        seen: new Set(),
        reconnectTimer: null,
        sendChain: Promise.resolve(),
        conns: new Map(), // server -> { ws, polling, attempts, since }
      };

      const connOf = (server) => {
        if (!state.conns.has(server)) {
          state.conns.set(server, { ws: null, polling: false, attempts: 0, since: Math.floor(Date.now() / 1000) - 1 });
        }
        return state.conns.get(server);
      };

      /* ────────── приём ────────── */

      function dispatch(msg) {
        if (!msg || typeof msg !== 'object') return;
        if (msg.from === selfId) return;
        if (msg.to && msg.to !== selfId) return;
        if (SL.log) SL.log('[sig] recv', msg.t, 'from', msg.from, '->', msg.to || '*');
        if (msg.id) {
          if (state.seen.has(msg.id)) return;
          state.seen.add(msg.id);
          if (state.seen.size > 1200) state.seen.clear();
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
          let env;
          try {
            env = JSON.parse(text);
          } catch {
            return;
          }
          if (env && env.k === 'c' && Number.isInteger(env.n) && Number.isInteger(env.i)) {
            const entry =
              state.chunks.get(env.id) || { parts: new Array(env.n).fill(null), n: env.n, t: Date.now() };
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
          if (SL.debug) SL.log('[sig] unpack fail', String((err && err.message) || err));
          return;
        }
        // Зашифрованный конверт: { k:'e1', t, to, from, id, ts, d }
        if (msg && msg.k === 'e1') {
          try {
            const key = await ensureKey();
            if (!key) throw new Error('нет ключа');
            const inner = JSON.parse(await SL.unsealText(msg.d, key));
            msg = { ...inner, t: msg.t, to: msg.to, from: msg.from, id: msg.id, ts: msg.ts };
          } catch (err) {
            if (SL.debug) SL.log('[sig] unseal fail', msg.t, String((err && err.message) || err));
            return;
          }
        }
        dispatch(msg);
      }

      function onWsEvent(raw, conn) {
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          return;
        }
        if (!ev || ev.event !== 'message') return;
        if (ev.time) conn.since = ev.time;
        handleText(ev.message);
      }

      /* ────────── подключение к одному серверу ────────── */

      function connectWs(server) {
        const conn = connOf(server);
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
            conn.ws = ws;
            conn.attempts = 0;
            if (SL.log) SL.log('[sig] server up', server);
            resolve(ws);
          });
          ws.addEventListener('message', (e) => onWsEvent(e.data, conn));
          ws.addEventListener('error', () => {
            clearTimeout(timer);
            reject(new Error('WebSocket недоступен'));
          });
          ws.addEventListener('close', () => {
            clearTimeout(timer);
            conn.ws = null;
            if (SL.log) SL.log('[sig] server down', server);
            if (!state.closed) scheduleReconnect(server);
          });
        });
      }

      async function pollOnce(server) {
        const conn = connOf(server);
        const url = `${server}/${topic}/json?poll=1&since=${conn.since}`;
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error('опрос: HTTP ' + res.status);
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
          if (ev.time) conn.since = ev.time;
          await handleText(ev.message);
        }
      }

      async function pollLoop(server) {
        const conn = connOf(server);
        if (conn.polling) return;
        conn.polling = true;
        status('poll');
        let fails = 0;
        while (!state.closed && conn.polling) {
          try {
            await pollOnce(server);
            fails = 0;
          } catch (err) {
            fails += 1;
            const msg = String((err && err.message) || err);
            // 429 — лимит запросов: резко снижаем частоту, иначе станет только хуже.
            const limited = /429/.test(msg);
            const wait = limited
              ? Math.min(30000, 4000 * Math.pow(2, Math.min(fails - 1, 3)))
              : Math.min(15000, 2000 * fails);
            if (SL.debug) SL.log('[sig] poll failed', server, msg, 'retry in', wait);
            await sleep(wait);
            continue;
          }
          await sleep(fails ? 4000 : 1500);
        }
      }

      async function startServer(server) {
        for (let attempt = 0; attempt < 2 && !state.closed; attempt++) {
          try {
            await connectWs(server);
            if (SL.debug) SL.log('[sig] ws open', server);
            return;
          } catch (err) {
            if (SL.debug) SL.log('[sig] ws attempt failed', server, String((err && err.message) || err));
            await sleep(500 + attempt * 900);
          }
        }
        if (!state.closed) {
          if (SL.debug) SL.log('[sig] fallback to poll', server);
          pollLoop(server);
        }
      }

      function scheduleReconnect(server) {
        if (state.closed) return;
        const conn = connOf(server);
        conn.attempts += 1;
        if (conn.attempts > 10) {
          pollLoop(server);
          return;
        }
        const delay = Math.min(8000, 700 * conn.attempts);
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = setTimeout(async () => {
          if (state.closed) return;
          try {
            await connectWs(server);
          } catch {
            scheduleReconnect(server);
          }
        }, delay);
        status('reconnect');
      }

      /* ────────── отправка на все серверы ────────── */

      let lastPost = 0;

      async function postTo(server, text) {
        const wait = 80 - (Date.now() - lastPost);
        if (wait > 0) await sleep(wait);
        lastPost = Date.now();
        const res = await fetch(`${server}/${topic}`, {
          method: 'POST',
          body: text,
          headers: { 'Content-Type': 'text/plain' },
          cache: 'no-store',
        });
        if (!res.ok) {
          const err = new Error(server + ': HTTP ' + res.status);
          err.status = res.status;
          throw err;
        }
      }

      /** Публикуем на все серверы; достаточно одного успеха. */
      async function ensureKey() {
        if (sigKey || !SL.signalKey) return sigKey;
        try {
          sigKey = await SL.signalKey(code, opts.password || '');
        } catch {
          sigKey = null;
        }
        return sigKey;
      }

      async function postEverywhere(text) {
        // Одна попытка + до 2 повторов: серверы ntfy периодически отвечают 5xx.
        for (let attempt = 0; attempt < 3; attempt++) {
          const results = await Promise.allSettled(servers.map((s) => postTo(s, text)));
          const ok = results.some((r) => r.status === 'fulfilled');
          if (ok) return true;
          if (attempt < 2) await sleep(400 + attempt * 600);
        }
        if (SL.log) SL.log('[sig] send failed after retries');
        const results = await Promise.allSettled(servers.map((s) => postTo(s, text)));
        const ok = results.some((r) => r.status === 'fulfilled');
        if (ok) return true;
        const first = results.find((r) => r.status === 'rejected');
        const err = new Error('все серверы сигнализации недоступны');
        err.status = first && first.reason && first.reason.status;
        status('error');
        throw err;
      }

      async function send(obj) {
        if (state.closed) throw new Error('сигнализация закрыта');
        let payload = { ...obj, from: selfId, id: randomId(10), ts: Date.now() };
        // Содержимое (SDP, чат, ICE) не отдаём серверу в открытом виде.
        if (!PLAIN_TYPES.has(obj.t)) {
          const key = await ensureKey();
          if (key) {
            const { t, to, from, id, ts, ...body } = payload;
            const sealed = await SL.sealText(JSON.stringify(body), key);
            payload = { k: 'e1', t, to, from, id, ts, d: sealed };
          }
        }
        const packed = await SL.packMessage(payload);
        if (SL.log) SL.log('[sig] send', obj.t, '->', obj.to || '*', 'len', packed.length);

        const task = async () => {
          if (packed.length <= MAX_TEXT) {
            await postEverywhere(packed);
            return;
          }
          const id = randomId(8);
          const n = Math.ceil(packed.length / MAX_TEXT);
          for (let i = 0; i < n; i++) {
            await postEverywhere(JSON.stringify({ k: 'c', id, i, n, d: packed.slice(i * MAX_TEXT, (i + 1) * MAX_TEXT) }));
          }
        };
        const result = state.sendChain.then(task, task);
        state.sendChain = result.catch(() => {});
        return result;
      }

      // Поднимаем все серверы параллельно — кто ответит первым, тот и доставит.
      await Promise.all(servers.map((s) => startServer(s)));

      return {
        topic,
        server: servers[0],
        servers,
        /** Состояние каждого сервера: ws / poll / offline. */
        serverStates() {
          return servers.map((url) => {
            const conn = state.conns.get(url);
            const mode = conn && conn.ws && conn.ws.readyState === 1 ? 'ws' : conn && conn.polling ? 'poll' : 'offline';
            return { url, mode };
          });
        },
        get onlineCount() {
          return servers.filter((url) => {
            const conn = state.conns.get(url);
            return conn && conn.ws && conn.ws.readyState === 1;
          }).length;
        },
        selfId,
        get mode() {
          const anyWs = Array.from(state.conns.values()).some((c) => c.ws && c.ws.readyState === 1);
          return anyWs ? 'ws' : 'poll';
        },
        get online() {
          return Array.from(state.conns.values()).some((c) => c.ws && c.ws.readyState === 1);
        },
        send,
        close() {
          state.closed = true;
          clearTimeout(state.reconnectTimer);
          state.chunks.clear();
          for (const conn of state.conns.values()) {
            conn.polling = false;
            if (conn.ws) {
              try {
                conn.ws.close();
              } catch {
                /* ignore */
              }
              conn.ws = null;
            }
          }
        },
      };
    },
  };
})();
