#!/usr/bin/env node
/**
 * ЛОКАЛЬНЫЙ СЕРВЕР САЙТА + АВТООБНОВЛЕНИЕ КАТАЛОГА ЛЕМАКС
 * --------------------------------------------------------
 * Без внешних зависимостей: нужен только Node.js >= 18.
 *
 *   node server.js
 *   -> сайт:  http://localhost:8765
 *   -> данные каталога автоматически обновляются КАЖДЫЕ 10 МИНУТ
 *      (а также один раз при старте)
 *
 * API:
 *   GET  /api/lemax       — текущие данные каталога + статус
 *   POST /api/lemax/sync  — принудительное обновление сейчас
 *   GET  /api/health      — статус сервера
 *
 * Настройки (в .env):
 *   PORT                     — порт сервера (по умолчанию 8765)
 *   LEMAX_SYNC_INTERVAL_MIN  — интервал автообновления в минутах (по умолчанию 10)
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { sync, DATA_FILE, SYNC_INTERVAL_MS } = require('./lemax-parser');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8765);
const INTERVAL_MS = Number(process.env.LEMAX_SYNC_INTERVAL_MIN || 10) * 60 * 1000;

const state = {
  lastSync: null,
  lastError: null,
  syncRunning: false,
  lastCount: 0,
};

function readData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (_) {
    return { updatedAt: null, count: 0, products: [] };
  }
}

async function runSync() {
  if (state.syncRunning) return { ok: false, skipped: true };
  state.syncRunning = true;
  try {
    const data = await sync();
    state.lastSync = data.updatedAt;
    state.lastError = null;
    state.lastCount = data.count;
    return { ok: true, count: data.count };
  } catch (e) {
    state.lastError = e.message;
    console.error('[LEMAX] Ошибка синхронизации:', e.message);
    return { ok: false, error: e.message };
  } finally {
    state.syncRunning = false;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (p === '/api/lemax') {
      const data = readData();
      return sendJson(res, 200, {
        ...data,
        lastSync: state.lastSync,
        lastError: state.lastError,
        syncRunning: state.syncRunning,
      });
    }

    if (p === '/api/lemax/sync' && req.method === 'POST') {
      const result = await runSync();
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (p === '/api/health') {
      return sendJson(res, 200, { ok: true, ...state });
    }

    // статические файлы из этой же папки
    let file = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const abs = path.normalize(path.join(ROOT, file));
    if (!abs.startsWith(ROOT)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }
    fs.readFile(abs, (err, buf) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      const ext = path.extname(abs).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(buf);
    });
  } catch (e) {
    try {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Server error: ' + e.message);
    } catch (_) { /* ignore */ }
  }
});

server.listen(PORT, () => {
  console.log('==================================================');
  console.log(' Сайт:           http://localhost:' + PORT);
  console.log(' Каталог Лемакс: автообновление каждые ' + Math.round(INTERVAL_MS / 60000) + ' минут');
  console.log(' Файл данных:    ' + path.basename(DATA_FILE));
  console.log('==================================================');
  runSync();
  setInterval(() => {
    runSync().catch(e => console.error('[LEMAX] Ошибка автообновления:', e.message));
  }, INTERVAL_MS);
});
