'use strict';
/**
 * Сборка веб-версии зрителя в docs/ (оттуда её отдаёт GitHub Pages).
 * Копирует страницу и переиспользует общие модули из src/renderer/lib.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'renderer', 'lib');
const WEB = path.join(ROOT, 'web');
const OUT = path.join(ROOT, 'docs');

const SHARED = ['state.js', 'signal.js', 'player.js', 'noise.js', 'voice.js', 'viewer.js'];

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const file of fs.readdirSync(WEB)) {
  copy(path.join(WEB, file), path.join(OUT, file));
}

for (const file of SHARED) {
  const from = path.join(SRC, file);
  if (!fs.existsSync(from)) throw new Error('нет общего модуля: ' + file);
  copy(from, path.join(OUT, 'lib', file));
}

// Значок для вкладки — из общих ассетов.
const icon = path.join(ROOT, 'assets', 'icon.png');
if (fs.existsSync(icon)) copy(icon, path.join(OUT, 'icon.png'));

console.log('web build ->', path.relative(ROOT, OUT), ':', fs.readdirSync(OUT).join(', '));
