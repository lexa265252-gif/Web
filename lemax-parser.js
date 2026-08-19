#!/usr/bin/env node
/**
 * ЛОКАЛЬНЫЙ ПАРСЕР КАТАЛОГА ЛЕМАКС (личный кабинет lemax-kotel.ru)
 * -----------------------------------------------------------------
 * Работает БЕЗ внешних зависимостей: нужен только Node.js >= 18
 * (используется встроенный fetch). Браузер/Playwright не требуется.
 *
 * Как это работает:
 *   1. Читает логин/пароль из файла .env (LEMAX_LOGIN, LEMAX_PASSWORD)
 *   2. Авторизуется на https://lemax-kotel.ru/auth/ (обычный HTTP-запрос)
 *   3. Из страницы личного кабинета берёт токен REST API (userAuth)
 *   4. Загружает структуру каталога (personal.main.catalogStructure.get)
 *   5. Для каждого конечного раздела запрашивает товары
 *      (personal.traders.products.list) — название, артикул, цена, остаток
 *   6. Сохраняет результат в lemax-data.json (читает его index.html)
 *
 * Запуск вручную:   node lemax-parser.js
 * Автообновление:   node lemax-parser.js --watch   (каждые 10 минут)
 *                   либо просто node server.js — сервер сам обновляет
 *                   данные каждые 10 минут и показывает их в index.html
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const ENV_FILE = path.join(ROOT, '.env');
const DATA_FILE = path.join(ROOT, 'lemax-data.json');
const SYNC_INTERVAL_MS = 10 * 60 * 1000; // каждые 10 минут

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// ---------------- .env ----------------
function loadEnv() {
  const env = { ...process.env };
  try {
    for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch (_) { /* .env может отсутствовать */ }
  return env;
}

const ENV = loadEnv();
const LOGIN = ENV.LEMAX_LOGIN;
const PASSWORD = ENV.LEMAX_PASSWORD;
const AUTH_URL = ENV.LEMAX_AUTH_URL || 'https://lemax-kotel.ru/auth/';
const PERSONAL_URL = ENV.LEMAX_CATALOG_BASE_URL || 'https://lemax-kotel.ru/lemax-personal/';

// ---------------- cookies ----------------
class CookieJar {
  constructor() { this.map = new Map(); }
  absorb(res) {
    const list = (res.headers && res.headers.getSetCookie) ? res.headers.getSetCookie() : [];
    for (const sc of list) {
      const pair = sc.split(';')[0];
      const i = pair.indexOf('=');
      if (i > 0) this.map.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
  header() { return [...this.map.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
}

// ---------------- авторизация ----------------
async function login() {
  const jar = new CookieJar();
  const h = { 'User-Agent': UA };

  // 1) открытая страница авторизации (ставит сессионную cookie)
  let r = await fetch(AUTH_URL, { headers: h, redirect: 'follow' });
  jar.absorb(r);
  await r.text();

  // 2) отправка формы входа
  const form = new URLSearchParams({
    backurl: '/auth/',
    AUTH_FORM: 'Y',
    TYPE: 'AUTH',
    USER_LOGIN: LOGIN,
    USER_PASSWORD: PASSWORD,
    USER_REMEMBER: 'Y',
  });
  r = await fetch(AUTH_URL, {
    method: 'POST',
    headers: { ...h, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: jar.header() },
    body: form.toString(),
    redirect: 'follow',
  });
  jar.absorb(r);
  await r.text();

  // 3) страница личного кабинета — из неё берём appUrl и userAuth
  r = await fetch(PERSONAL_URL, { headers: { ...h, Cookie: jar.header() }, redirect: 'follow' });
  jar.absorb(r);
  const html = await r.text();

  const mUrl = html.match(/window\.appUrl\s*=\s*'([^']+)'/);
  const mAuth = html.match(/var\s+userAuth\s*=\s*'([^']+)'/);
  if (!mAuth) {
    throw new Error('Авторизация не прошла: токен userAuth не найден. Проверьте LEMAX_LOGIN / LEMAX_PASSWORD в .env');
  }
  const appUrl = mUrl ? mUrl[1] : 'https://crm.lemax-kotel.ru/rest/1744/c30f682l40j2ar4a/';
  return { appUrl, userAuth: mAuth[1], jar };
}

// ---------------- REST API ----------------
async function api(auth, method, data = {}, retry = true) {
  const url = auth.appUrl + 'personal.' + method + '?userAuth=' + encodeURIComponent(auth.userAuth);
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Cookie: auth.jar.header(),
      Referer: PERSONAL_URL,
    },
    body: JSON.stringify(data),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* не JSON */ }

  const isAuthError = r.status === 401 || (json && /AUTH_ERROR|invalid_token/i.test(json.error || ''));
  if (isAuthError && retry) {
    // сессия протухла — перелогиниваемся один раз
    const fresh = await login();
    return api(fresh, method, data, false);
  }
  if (!r.ok || !json || json.error) {
    const msg = (json && (json.error_description || json.error)) || ('HTTP ' + r.status);
    throw new Error(`API ${method}: ${msg}`);
  }
  return json.result;
}

// ---------------- структура каталога ----------------
function collectLeaves(structure) {
  const leaves = [];
  const walk = (node, topName, trail) => {
    const items = node.items || {};
    const trail2 = trail.concat(node.name);
    if (!Object.keys(items).length) {
      leaves.push({ id: Number(node.id), name: node.name, top: topName, trail: trail2 });
    } else {
      for (const child of Object.values(items)) walk(child, topName, trail2);
    }
  };
  for (const cat of Object.values(structure)) walk(cat, cat.name, []);
  return leaves;
}

// ---------------- нормализация товара ----------------
function normalizeProduct(p, leaf) {
  const q = (p.quantity === null || p.quantity === undefined) ? null : Number(p.quantity);
  const stock = (q !== null && Number.isFinite(q)) ? q : null;
  let stockText = '—';
  if (stock !== null) {
    stockText = stock > 0 ? `${stock} шт.` : 'Нет в наличии';
  }
  return {
    id: String(p.id),
    name: p.name || '',
    article: p.vendorCode || '',
    price: (p.price !== null && p.price !== undefined) ? Number(p.price) : null,
    basePrice: (p.allPrices && p.allPrices.basePrice != null) ? Number(p.allPrices.basePrice) : null,
    discount: (p.discount && p.discount.percent != null) ? Number(p.discount.percent) : null,
    stock,
    stockText,
    available: stock !== null && stock > 0,
    image: p.image || '',
    series: p.series || '',
    topCategory: leaf.top,
    category: leaf.name,
    categoryPath: leaf.trail.join(' / '),
  };
}

// ---------------- полная синхронизация ----------------
async function sync({ concurrency = 5, log = console.log } = {}) {
  const t0 = Date.now();
  if (!LOGIN || !PASSWORD) throw new Error('Не заданы LEMAX_LOGIN / LEMAX_PASSWORD в .env');

  log('[LEMAX] Авторизация в личном кабинете...');
  const auth = await login();

  log('[LEMAX] Загрузка структуры каталога...');
  const structure = await api(auth, 'main.catalogStructure.get');
  const leaves = collectLeaves(structure);
  log(`[LEMAX] Конечных разделов: ${leaves.length}. Загрузка товаров...`);

  const byId = new Map();
  const errors = [];
  let done = 0;
  const queue = leaves.slice();

  const worker = async () => {
    while (queue.length) {
      const leaf = queue.shift();
      if (!leaf) break;
      try {
        const res = await api(auth, 'traders.products.list', { sectionId: leaf.id });
        for (const p of res || []) {
          if (p && p.id !== undefined && !byId.has(p.id)) {
            byId.set(p.id, normalizeProduct(p, leaf));
          }
        }
      } catch (e) {
        errors.push(`${leaf.id} (${leaf.name}): ${e.message}`);
      } finally {
        done++;
        if (done % 50 === 0 || done === leaves.length) {
          log(`[LEMAX]   разделов: ${done}/${leaves.length}, товаров: ${byId.size}`);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, leaves.length) }, () => worker()));

  const products = [...byId.values()];
  const data = {
    updatedAt: new Date().toISOString(),
    count: products.length,
    categories: leaves.length,
    errors,
    products,
  };

  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);

  log(`[LEMAX] Готово: товаров ${products.length} за ${((Date.now() - t0) / 1000).toFixed(1)} c` +
      (errors.length ? ` (ошибок: ${errors.length})` : ''));
  return data;
}

module.exports = { sync, DATA_FILE, SYNC_INTERVAL_MS };

// ---------------- запуск из командной строки ----------------
if (require.main === module) {
  const watch = process.argv.includes('--watch');
  (async () => {
    try {
      await sync();
    } catch (e) {
      console.error('[LEMAX] Ошибка:', e.message);
      process.exitCode = 1;
    }
    if (watch) {
      console.log(`[LEMAX] Режим автообновления: каждые ${SYNC_INTERVAL_MS / 60000} минут`);
      setInterval(() => {
        sync().catch(e => console.error('[LEMAX] Ошибка обновления:', e.message));
      }, SYNC_INTERVAL_MS);
    }
  })();
}
