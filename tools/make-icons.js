'use strict';
/**
 * Генерирует иконки приложения без внешних зависимостей:
 *   assets/icon.png   (512x512)
 *   assets/icon.ico   (16..256, PNG-сжатые записи — Windows Vista+)
 *   assets/icon.icns  (16..512, PNG-записи — macOS)
 *
 * Запуск: npm run icons
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT = path.join(__dirname, '..', 'assets');

/* ─────────────────────────── PNG ─────────────────────────── */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ────────────────────────── отрисовка ────────────────────────── */

const clamp = (v, a = 0, b = 1) => (v < a ? a : v > b ? b : v);
const mix = (a, b, t) => a + (b - a) * t;

function sdRoundRect(px, py, hx, hy, r) {
  const qx = Math.abs(px) - hx + r;
  const qy = Math.abs(py) - hy + r;
  return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
}

function inTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Цвет точки в нормализованных координатах 0..1 → [r,g,b,a] (0..255) */
function shade(u, v) {
  // фон: скруглённый квадрат с диагональным градиентом
  const bgSdf = sdRoundRect(u - 0.5, v - 0.5, 0.5, 0.5, 0.235);
  if (bgSdf > 0) return [0, 0, 0, 0];

  const t = clamp(u * 0.35 + v * 0.65);
  let r = mix(124, 62, t);
  let g = mix(92, 168, t);
  let b = mix(255, 255, t);

  // мягкий блик сверху-слева
  const glow = clamp(1 - Math.hypot(u - 0.22, v - 0.12) / 0.85);
  r = mix(r, 255, glow * 0.16);
  g = mix(g, 255, glow * 0.16);
  b = mix(b, 255, glow * 0.16);

  // тёмная «рамка» по краю — читаемость на светлом фоне
  const edge = clamp(-bgSdf * 26);
  r = mix(r, 24, 1 - edge);
  g = mix(g, 26, 1 - edge);
  b = mix(b, 38, 1 - edge);

  // монитор (белая обводка)
  const stroke = 0.031;
  const screenSdf = sdRoundRect(u - 0.5, v - 0.452, 0.263, 0.181, 0.045);
  const outline = Math.abs(screenSdf) - stroke;
  let white = outline < 0;

  // подставка
  const standSdf = sdRoundRect(u - 0.5, v - 0.657, 0.036, 0.032, 0.012);
  const baseSdf = sdRoundRect(u - 0.5, v - 0.706, 0.118, 0.023, 0.016);
  if (standSdf < 0 || baseSdf < 0) white = true;

  // треугольник «плей» внутри экрана
  if (inTriangle(u, v, 0.462, 0.402, 0.462, 0.502, 0.552, 0.452)) white = true;

  if (white) return [255, 255, 255, 255];
  return [Math.round(r), Math.round(g), Math.round(b), 255];
}

function render(size, ss = 4) {
  const out = Buffer.alloc(size * size * 4);
  const inv = 1 / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((x + (sx + 0.5) / ss) * inv, (y + (sy + 0.5) / ss) * inv);
          const a = c[3] / 255;
          pr += c[0] * a;
          pg += c[1] * a;
          pb += c[2] * a;
          pa += a;
        }
      }
      const n = ss * ss;
      const alpha = pa / n;
      const i = (y * size + x) * 4;
      if (pa > 0) {
        out[i] = Math.round(pr / pa);
        out[i + 1] = Math.round(pg / pa);
        out[i + 2] = Math.round(pb / pa);
      }
      out[i + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

/* ─────────────────────────── ICO / ICNS ─────────────────────────── */

function buildIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  const entries = [];
  let offset = 6 + pngs.length * 16;
  for (const { size, data } of pngs) {
    const e = Buffer.alloc(16);
    e[0] = size >= 256 ? 0 : size;
    e[1] = size >= 256 ? 0 : size;
    e[2] = 0; // palette
    e[3] = 0;
    e.writeUInt16LE(1, 4); // planes
    e.writeUInt16LE(32, 6); // bpp
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]);
}

function buildIcns(pngs) {
  const TYPES = { 16: 'icp4', 32: 'icp5', 64: 'icp6', 128: 'ic07', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };
  const parts = [];
  for (const { size, data } of pngs) {
    const type = TYPES[size];
    if (!type) continue;
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    parts.push(head, data);
  }
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

/* ─────────────────────────── main ─────────────────────────── */

fs.mkdirSync(OUT, { recursive: true });

const sizes = [16, 32, 48, 64, 128, 256, 512];
const cache = new Map();
const pngOf = (size) => {
  if (!cache.has(size)) cache.set(size, encodePng(size, render(size, size >= 128 ? 2 : 4)));
  return cache.get(size);
};

const png512 = pngOf(512);
fs.writeFileSync(path.join(OUT, 'icon.png'), png512);

const ico = buildIco([16, 32, 48, 64, 128, 256].map((s) => ({ size: s, data: pngOf(s) })));
fs.writeFileSync(path.join(OUT, 'icon.ico'), ico);

const icns = buildIcns(sizes.map((s) => ({ size: s, data: pngOf(s) })));
fs.writeFileSync(path.join(OUT, 'icon.icns'), icns);

console.log('assets/icon.png ', png512.length, 'bytes');
console.log('assets/icon.ico ', ico.length, 'bytes');
console.log('assets/icon.icns', icns.length, 'bytes');
