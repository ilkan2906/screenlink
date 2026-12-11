'use strict';
/*
 * Инъекция мыши и клавиатуры для удалённого управления (Windows).
 *
 * Без нативных модулей и без сборки: держим один постоянный процесс PowerShell,
 * в котором через Add-Type компилируется крошечная обёртка над user32!SendInput
 * (mouse_event / keybd_event). Команды идут построчно в stdin.
 *
 * Протокол команд (по одной в строке):
 *   mm <x> <y>      — переместить курсор в абсолютные пиксели виртуального стола
 *   md <btn> / mu   — нажать/отпустить кнопку (0 левая, 1 правая, 2 средняя)
 *   mw <delta>      — колесо (120 = один щелчок вверх)
 *   kd <vk> / ku    — виртуальная клавиша вниз/вверх
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { app, screen } = require('electron');

const PS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class SLInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, IntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, IntPtr dwExtraInfo);
}
"@
$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $p = $line.Trim() -split '\\s+'
  if ($p.Length -eq 0) { continue }
  try {
    switch ($p[0]) {
      'mm' {
        [SLInput]::SetCursorPos([int]$p[1], [int]$p[2]) | Out-Null
        $pos = [System.Windows.Forms.Cursor]::Position
        [Console]::Out.WriteLine("pos " + $pos.X + " " + $pos.Y)
      }
      'md' {
        $f = @(0x0002, 0x0008, 0x0020)[[int]$p[1]]
        [SLInput]::mouse_event([uint32]$f, 0, 0, 0, [IntPtr]::Zero)
      }
      'mu' {
        $f = @(0x0004, 0x0010, 0x0040)[[int]$p[1]]
        [SLInput]::mouse_event([uint32]$f, 0, 0, 0, [IntPtr]::Zero)
      }
      'mw' { [SLInput]::mouse_event(0x0800, 0, 0, [int]$p[1], [IntPtr]::Zero) }
      'kd' { [SLInput]::keybd_event([byte][int]$p[1], 0, 0, [IntPtr]::Zero); [Console]::Out.WriteLine("ack kd") }
      'ku' { [SLInput]::keybd_event([byte][int]$p[1], 0, 2, [IntPtr]::Zero); [Console]::Out.WriteLine("ack ku") }
    }
  } catch { }
}
`;

let child = null;
let queue = [];
const stats = { sent: 0, pos: null, acks: 0 };

function ensureChild() {
  if (child && !child.killed) return child;
  if (process.platform !== 'win32') return null;
  const debug = !!process.env.SL_INPUT_DEBUG;
  // Скрипт кладём файлом: '-Command -' в неинтерактивном режиме ломает here-string с C#.
  let scriptFile = path.join(app.getPath('temp'), 'screenlink-input.ps1');
  try {
    fs.writeFileSync(scriptFile, PS_SCRIPT, 'utf8');
  } catch (err) {
    console.warn('[input] cannot write helper script:', err && err.message);
    scriptFile = null;
  }
  if (!scriptFile) return null;
  child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
    { windowsHide: true, stdio: ['pipe', 'pipe', debug ? 'inherit' : 'ignore'] },
  );
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      if (line.startsWith('pos ')) {
        const [, x, y] = line.split(/\s+/);
        stats.pos = { x: Number(x), y: Number(y), at: Date.now() };
      } else if (line.startsWith('ack ')) {
        stats.acks += 1;
      }
      if (debug) console.log('[input]', line);
    }
  });
  child.on('exit', () => {
    child = null;
  });
  child.on('error', () => {
    child = null;
  });
  child.stdin.on('error', () => {});
  for (const line of queue.splice(0)) {
    child.stdin.write(line);
  }
  return child;
}

function send(line) {
  const proc = ensureChild();
  stats.sent += 1;
  if (!proc) return;
  if (proc.stdin.destroyed) return;
  try {
    proc.stdin.write(line + '\n');
  } catch {
    queue.push(line);
  }
}

/** Границы физических пикселей монитора, на котором находится источник screen:<id>:<n>. */
function boundsForSource(sourceId) {
  const match = /^screen:(\d+)/.exec(String(sourceId || ''));
  const displays = screen.getAllDisplays();
  const display =
    (match && displays.find((d) => String(d.id) === match[1])) ||
    displays.find((d) => d.bounds.x === 0 && d.bounds.y === 0) ||
    displays[0];
  if (!display) return { x: 0, y: 0, width: 1920, height: 1080 };
  const scale = display.scaleFactor || 1;
  return {
    x: Math.round(display.bounds.x * scale),
    y: Math.round(display.bounds.y * scale),
    width: Math.round(display.size.width * scale),
    height: Math.round(display.size.height * scale),
  };
}

/**
 * @param {Array} events события от зрителя: {type:'move'|'down'|'up'|'wheel'|'keydown'|'keyup', x,y (0..1), button, delta, vk}
 * @param {string|null} sourceId источник, по которому кликнул зритель
 */
function inject(events, sourceId) {
  if (process.platform !== 'win32' || !Array.isArray(events) || !events.length) return;
  const box = boundsForSource(sourceId);
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    switch (ev.type) {
      case 'move':
      case 'down':
      case 'up': {
        if (typeof ev.x === 'number' && typeof ev.y === 'number') {
          const px = Math.round(box.x + Math.min(1, Math.max(0, ev.x)) * box.width);
          const py = Math.round(box.y + Math.min(1, Math.max(0, ev.y)) * box.height);
          send(`mm ${px} ${py}`);
        }
        if (ev.type === 'down') send(`md ${ev.button === 2 ? 1 : ev.button === 1 ? 2 : 0}`);
        if (ev.type === 'up') send(`mu ${ev.button === 2 ? 1 : ev.button === 1 ? 2 : 0}`);
        break;
      }
      case 'wheel':
        send(`mw ${Math.max(-1200, Math.min(1200, Math.round(ev.delta || 120)))}`);
        break;
      case 'keydown':
        if (ev.vk) send(`kd ${Math.round(ev.vk)}`);
        break;
      case 'keyup':
        if (ev.vk) send(`ku ${Math.round(ev.vk)}`);
        break;
      default:
        break;
    }
  }
}

function dispose() {
  if (!child) return;
  try {
    child.stdin.end();
  } catch {
    /* ignore */
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  child = null;
}

module.exports = { inject, dispose, supported: process.platform === 'win32', boundsForSource, stats };
