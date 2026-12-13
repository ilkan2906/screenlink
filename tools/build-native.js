'use strict';
/**
 * Сборка нативного WASAPI-хелпера перед упаковкой.
 * Windows: ищет MSVC (vswhere / vcvars64.bat) и вызывает cl.
 * Если компилятора нет — сборка продолжается без хелпера (функция просто скрыта).
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'native', 'wasapi-helper');
const out = path.join(root, 'native', 'bin');

if (process.platform !== 'win32') {
  console.log('[native] не Windows — хелпер не собираем');
  process.exit(0);
}
if (fs.existsSync(path.join(out, 'wasapi-helper.exe')) && !process.env.SL_REBUILD_NATIVE) {
  console.log('[native] wasapi-helper.exe уже есть');
  process.exit(0);
}
fs.mkdirSync(out, { recursive: true });

// Ищем установку Visual Studio через vswhere (есть на всех раннерах GitHub).
function vsFromVswhere() {
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  try {
    if (!fs.existsSync(vswhere)) return '';
    const out = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' });
    const dir = String(out || '').trim();
    if (!dir) return '';
    return path.join(dir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  } catch {
    return '';
  }
}

const candidates = [
  vsFromVswhere(),
  process.env.VCINSTALLDIR && path.join(process.env.VCINSTALLDIR, 'Auxiliary', 'Build', 'vcvars64.bat'),
  'C:\\Program Files\\Microsoft Visual Studio\\2022\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat',
  'C:\\Program Files\\Microsoft Visual Studio\\18\\Community\\VC\\Auxiliary\\Build\\vcvars64.bat',
  'C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools\\VC\\Auxiliary\\Build\\vcvars64.bat',
].filter(Boolean);

const vcvars = candidates.find((p) => {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
});
if (!vcvars) {
  console.warn('[native] vcvars64.bat не найден — пропускаю сборку хелпера');
  process.exit(0);
}

// Через временный .bat — иначе кавычки в путях ломают cmd /c.
const bat = path.join(out, '_build.bat');
fs.writeFileSync(
  bat,
  ['@echo off', `call "${vcvars}" >nul`, `cd /d "${src}"`, 'call build.bat', ''].join('\r\n'),
  'utf8',
);
try {
  execFileSync('cmd', ['/c', bat], { stdio: 'inherit' });
  console.log('[native] собран native/bin/wasapi-helper.exe');
} catch (err) {
  console.warn('[native] сборка не удалась:', err.message);
} finally {
  try {
    fs.unlinkSync(bat);
  } catch {
    /* ignore */
  }
}
