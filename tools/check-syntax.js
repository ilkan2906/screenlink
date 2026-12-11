'use strict';
/**
 * Проверка синтаксиса всех JS-файлов проекта без зависимостей.
 * Запуск: npm run check
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'dist', 'test-output', 'out']);
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|mjs|cjs)$/.test(entry.name)) files.push(full);
  }
}

walk(ROOT);

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed += 1;
    console.error('SYNTAX ERROR:', path.relative(ROOT, file));
    console.error(String(err.stderr || err.message));
  }
}

console.log(`проверено файлов: ${files.length}, ошибок: ${failed}`);
process.exit(failed ? 1 : 0);
