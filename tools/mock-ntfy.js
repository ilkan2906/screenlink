'use strict';
/**
 * Мини-сервер сигнализации, совместимый с протоколом ntfy (нужен для тестов
 * и для проверки работы со своим сервером):
 *   POST /<topic>          — опубликовать текстовое сообщение
 *   GET  /<topic>/ws       — подписка (WebSocket), сервер шлёт {event:'message', message}
 *   GET  /<topic>/json     — опрос (since не поддерживается, отдаём буфер)
 *
 * Ограничений и авторизации нет — это заглушка для локальных тестов.
 */
const http = require('node:http');
const crypto = require('node:crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function startMockNtfy(port = 0) {
  const topics = new Map(); // topic -> { subs:Set<socket>, history: [{time, message}] }

  const bucket = (topic) => {
    if (!topics.has(topic)) topics.set(topic, { subs: new Set(), history: [] });
    return topics.get(topic);
  };

  const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS).end();
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
    const parts = url.pathname.split('/').filter(Boolean);
    const topic = parts[0];
    if (url.pathname === '/stats') {
      const out = {};
      for (const [name, b] of topics) out[name] = { subs: b.subs.size, messages: b.history.length };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ topics: out }));
      return;
    }
    if (!topic) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"healthy":true}');
      return;
    }
    const b = bucket(topic);

    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const message = Buffer.concat(chunks).toString('utf8');
        const time = Math.floor(Date.now() / 1000);
        b.history.push({ time, message });
        if (b.history.length > 200) b.history.shift();
        const payload = JSON.stringify({ id: String(time), time, event: 'message', topic, message });
        for (const socket of b.subs) {
          try {
            socket.write(frame(payload));
          } catch {
            b.subs.delete(socket);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
      });
      return;
    }

    if (parts[1] === 'json') {
      // Опрос: отдаём всё, что накопилось (клиент дедуплицирует по id).
      const lines = b.history.map((h) => JSON.stringify({ id: String(h.time), time: h.time, event: 'message', topic, message: h.message }));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' }).end(lines.join('\n'));
      return;
    }

    res.writeHead(404).end('not found');
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);
    const topic = parts[0];
    const key = req.headers['sec-websocket-key'];
    if (!topic || !key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const b = bucket(topic);
    b.subs.add(socket);
    try {
      socket.write(frame(JSON.stringify({ event: 'open', topic })));
    } catch {
      /* ignore */
    }
    socket.on('data', (data) => {
      // Отвечаем на ping/pong и закрытие, остальное игнорируем.
      if (!data || !data.length) return;
      const opcode = data[0] & 0x0f;
      if (opcode === 0x8) {
        b.subs.delete(socket);
        socket.end();
      } else if (opcode === 0x9) {
        try {
          socket.write(Buffer.from([0x8a, 0x00]));
        } catch {
          /* ignore */
        }
      }
    });
    socket.on('close', () => b.subs.delete(socket));
    socket.on('error', () => b.subs.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({
        url: `http://127.0.0.1:${actual}`,
        port: actual,
        close: () => {
          for (const b of topics.values()) for (const s of b.subs) s.destroy();
          server.close();
        },
      });
    });
  });
}

module.exports = { startMockNtfy };

if (require.main === module) {
  startMockNtfy(Number(process.argv[2]) || 8080).then((s) => console.log('mock ntfy:', s.url));
}
