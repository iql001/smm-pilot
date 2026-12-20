// Cloudflare Worker для «Пилот»: прокси DeepSeek + авторизация Telegram + история генераций.
//
// Секреты (Settings → Variables and Secrets, тип Secret):
//   DEEPSEEK_API_KEY     — ключ DeepSeek
//   TELEGRAM_BOT_TOKEN   — токен бота @BotFather (например, бота @Zxcmimimi_bot)
//   SESSION_SECRET       — любая длинная случайная строка (подпись сессий)
// Переменные (тип Text):
//   ADMIN_IDS            — числовые Telegram ID администраторов через запятую (видят все генерации)
//   ALLOWED_ORIGINS      — необязательно; по умолчанию https://iql001.github.io
//   BOT_USERNAME         — необязательно; имя бота для кнопки входа (по умолчанию Zxcmimimi_bot)
// Привязка (Bindings → KV namespace):
//   HISTORY              — хранилище истории генераций
//
// Маршруты:
//   POST /chat/completions (или /)  — прокси к DeepSeek (ключ подставляется здесь)
//   GET  /api/health                — что настроено
//   POST /api/auth/telegram         — вход по данным Telegram Login Widget (проверка HMAC)
//   POST /api/auth/webapp           — вход по initData Telegram Mini App (проверка HMAC)
//   GET  /api/me                    — профиль по токену сессии
//   GET  /api/history               — свои генерации
//   GET  /api/history/all           — все генерации (только ADMIN_IDS)
//   GET  /api/history/item?key=...  — полная запись генерации (своя или админу)
//   DELETE /api/history/item?key=...— удалить запись (свою или админу)
//   POST /api/history               — сохранить генерацию

const DEFAULT_ORIGINS = ['https://iql001.github.io', 'http://localhost:8788', 'http://127.0.0.1:8788'];
const MODELS = new Set(['deepseek-flash', 'deepseek-v4-pro']);
const RATE_LIMIT = 30;
const RATE_WINDOW = 900;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_TOKENS = 24000;
const SESSION_TTL = 60 * 24 * 3600;     // 30 дней
const AUTH_MAX_AGE = 7 * 24 * 3600;     // 7 дней для данных входа
const START_BALANCE = 999;              // алмазов при первом входе (пока всем 999)
const GENERATION_COST = 50;             // стоимость одной генерации

const enc = new TextEncoder();

// ---------- CORS ----------
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || DEFAULT_ORIGINS.join(','))
    .split(',').map(s => s.trim()).filter(Boolean);
  let allowOrigin = '';
  if (!origin) allowOrigin = '*';
  else if (allowed.includes('*')) allowOrigin = '*';
  else if (allowed.includes(origin)) allowOrigin = origin;
  return {
    allowOrigin,
    headers: allowOrigin ? {
      'Access-Control-Allow-Origin': allowOrigin,
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Max-Age': '86400',
    } : { 'Vary': 'Origin' }
  };
}
function jsonResponse(obj, status, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }
  });
}

// ---------- Криптография (Web Crypto) ----------
function toHex(u8) { return [...new Uint8Array(u8)].map(b => b.toString(16).padStart(2, '0')).join(''); }
function b64url(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64urlEncodeStr(s) { return b64url(enc.encode(s)); }
function b64urlDecodeStr(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  const bin = atob(s); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
async function hmacSha256(keyBytes, msg) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return new Uint8Array(sig);
}
async function sha256(bytes) { return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); }
function safeEq(a, b) {
  a = String(a); b = String(b); if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}

// ---------- Telegram auth ----------
// Проверка данных Telegram Login Widget: secret = SHA256(bot_token), hash = HMAC_SHA256(secret, data_check_string)
async function verifyLoginWidget(data, botToken) {
  if (!data || typeof data !== 'object') return false;
  const hash = data.hash; if (!hash) return false;
  const pairs = Object.keys(data).filter(k => k !== 'hash' && data[k] !== undefined && data[k] !== null)
    .sort().map(k => k + '=' + data[k]);
  const secret = await sha256(enc.encode(botToken));
  const calc = toHex(await hmacSha256(secret, pairs.join('\n')));
  if (!safeEq(calc, String(hash))) return false;
  const authDate = Number(data.auth_date || 0);
  if (!authDate || Math.floor(Date.now() / 1000) - authDate > AUTH_MAX_AGE) return false;
  return true;
}
// Проверка initData Mini App: secret = HMAC_SHA256("WebAppData", bot_token), hash = HMAC_SHA256(secret, data_check_string)
async function verifyWebAppInitData(initData, botToken) {
  let params; try { params = new URLSearchParams(String(initData || '')); } catch (e) { return null; }
  const hash = params.get('hash'); if (!hash) return null;
  const pairs = [];
  for (const [k, v] of params) { if (k !== 'hash') pairs.push(k + '=' + v); }
  pairs.sort();
  const secret = await hmacSha256(enc.encode('WebAppData'), botToken);
  const calc = toHex(await hmacSha256(secret, pairs.join('\n')));
  if (!safeEq(calc, hash)) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Math.floor(Date.now() / 1000) - authDate > AUTH_MAX_AGE) return null;
  let user = null; try { user = JSON.parse(params.get('user') || 'null'); } catch (e) { return null; }
  return user && user.id ? user : null;
}
async function signSession(payload, secret) {
  const body = b64urlEncodeStr(JSON.stringify(payload));
  const sig = b64url(await hmacSha256(enc.encode(secret), body));
  return body + '.' + sig;
}
async function verifySession(token, secret) {
  if (!token || !secret) return null;
  const parts = String(token).split('.'); if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expSig = b64url(await hmacSha256(enc.encode(secret), body));
  if (!safeEq(expSig, sig)) return null;
  try {
    const p = JSON.parse(b64urlDecodeStr(body));
    if (!p || !p.uid || (p.exp && p.exp < Math.floor(Date.now() / 1000))) return null;
    return p;
  } catch (e) { return null; }
}
function isAdminUid(uid, env) {
  const ids = String(env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  return ids.includes(String(uid));
}
async function getBalance(env, uid) {
  if (!env.HISTORY) return null;
  try {
    const rec = await env.HISTORY.get('bal:' + uid, 'json');
    if (rec && typeof rec.balance === 'number') return rec.balance;
  } catch (e) {}
  return START_BALANCE;
}
async function setBalance(env, uid, balance) {
  await env.HISTORY.put('bal:' + uid, JSON.stringify({ balance, updated: Date.now() }));
  return balance;
}
async function makeSessionAndRespond(tgUser, env, cors) {
  const uid = Number(tgUser.id); if (!uid) return jsonResponse({ error: 'bad_user' }, 400, cors);
  const user = {
    id: uid, first_name: tgUser.first_name || '', last_name: tgUser.last_name || '',
    username: tgUser.username || '', photo_url: tgUser.photo_url || ''
  };
  const now = Math.floor(Date.now() / 1000);
  const token = await signSession({ uid: user.id, fn: user.first_name, un: user.username, exp: now + SESSION_TTL }, env.SESSION_SECRET);
  const balance = await getBalance(env, user.id);
  return jsonResponse({ ok: true, token, user, isAdmin: isAdminUid(user.id, env), balance, startBalance: START_BALANCE, generationCost: GENERATION_COST, botUsername: env.BOT_USERNAME || 'Zxcmimimi_bot' }, 200, cors);
}

// ---------- DeepSeek proxy ----------
async function rateLimited(request, ctx) {
  try {
    const cache = caches.default;
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const key = new Request('https://rate-limit.internal/smm-pilot/' + encodeURIComponent(ip), { method: 'GET' });
    const hit = await cache.match(key);
    let count = 0;
    if (hit) count = parseInt(await hit.text(), 10) || 0;
    if (count >= RATE_LIMIT) return true;
    const put = cache.put(key, new Response(String(count + 1), { headers: { 'Cache-Control': 'public, max-age=' + RATE_WINDOW } }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(put.catch(() => {}));
    return false;
  } catch (e) { return false; }
}
async function handleDeepSeek(request, env, ctx, cors) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return jsonResponse({ error: 'server_not_configured', message: 'Не задан секрет DEEPSEEK_API_KEY' }, 500, cors);
  if (await rateLimited(request, ctx)) return jsonResponse({ error: 'rate_limited', message: 'Слишком много запросов. Попробуйте через 15 минут.' }, 429, cors);
  const cl = Number(request.headers.get('Content-Length') || 0);
  if (cl > MAX_BODY) return jsonResponse({ error: 'body_too_large' }, 413, cors);
  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return jsonResponse({ error: 'body_too_large' }, 413, cors);
    body = JSON.parse(text);
  } catch (e) { return jsonResponse({ error: 'invalid_json' }, 400, cors); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonResponse({ error: 'invalid_body' }, 400, cors);

  const payload = {
    model: MODELS.has(body.model) ? body.model : 'deepseek-flash',
    messages: Array.isArray(body.messages) ? body.messages : [],
    stream: false,
    max_tokens: Math.min(MAX_TOKENS, Math.max(16, parseInt(body.max_tokens, 10) || 4000)),
  };
  if (body.reasoning_effort) payload.reasoning_effort = String(body.reasoning_effort);
  if (body.thinking && typeof body.thinking === 'object') payload.thinking = body.thinking;
  if (body.response_format && typeof body.response_format === 'object') payload.response_format = body.response_format;
  if (!payload.messages.length) return jsonResponse({ error: 'empty_messages' }, 400, cors);

  let upstream;
  try {
    upstream = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return jsonResponse({ error: 'upstream_unreachable', message: String(e && e.message || e) }, 502, cors);
  }
  const respHeaders = { ...cors, 'Content-Type': upstream.headers.get('Content-Type') || 'application/json; charset=utf-8' };
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}

// ---------- API авторизации и истории ----------
async function readJson(request) { try { return await request.json(); } catch (e) { return null; } }
function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i); return m ? m[1].trim() : '';
}
function trimMeta(s, n) { return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n); }

function randomId(len = 10) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(len); crypto.getRandomValues(bytes);
  let out = ''; for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}
async function handlePublished(request, env, url) {
  const id = url.pathname.replace(/^\/p\//, '').replace(/\/+$/, '');
  const notFound = () => new Response('<!doctype html><meta charset="utf-8"><title>Страница не найдена</title><body style="font-family:system-ui;padding:40px;text-align:center"><h2>404</h2><p>Такой страницы нет или она была удалена.</p></body>', { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (!/^[a-z0-9]{5,20}$/.test(id)) return notFound();
  if (!env.HISTORY) return new Response('Хранилище не настроено', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const html = await env.HISTORY.get('p:' + id);
  if (!html) return notFound();
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=120', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' } });
}

async function handleApi(request, env, ctx, cors, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/api';
  const method = request.method;
  const tk = env.TELEGRAM_BOT_TOKEN;
  const ss = env.SESSION_SECRET;
  const kv = env.HISTORY;

  if (path === '/api/health' && method === 'GET') {
    return jsonResponse({
      ok: true, service: 'pilot',
      authConfigured: !!(tk && ss),
      historyConfigured: !!kv,
      botUsername: env.BOT_USERNAME || 'Zxcmimimi_bot'
    }, 200, cors);
  }

  if (path === '/api/auth/telegram' && method === 'POST') {
    if (!tk || !ss) return jsonResponse({ error: 'auth_not_configured', message: 'На сервере не заданы TELEGRAM_BOT_TOKEN и SESSION_SECRET' }, 503, cors);
    const body = await readJson(request);
    const data = body && (body.data || body);
    if (!(await verifyLoginWidget(data, tk))) return jsonResponse({ error: 'invalid_auth', message: 'Подпись Telegram не прошла проверку' }, 401, cors);
    return makeSessionAndRespond(data, env, cors);
  }

  if (path === '/api/auth/webapp' && method === 'POST') {
    if (!tk || !ss) return jsonResponse({ error: 'auth_not_configured', message: 'На сервере не заданы TELEGRAM_BOT_TOKEN и SESSION_SECRET' }, 503, cors);
    const body = await readJson(request);
    const initData = body && body.initData;
    const user = await verifyWebAppInitData(initData, tk);
    if (!user) return jsonResponse({ error: 'invalid_auth', message: 'initData Telegram не прошла проверку' }, 401, cors);
    return makeSessionAndRespond(user, env, cors);
  }

  // Всё ниже требует сессию
  const sess = await verifySession(bearer(request), ss);
  if (!sess) return jsonResponse({ error: 'unauthorized', message: 'Нужно войти через Telegram' }, 401, cors);
  const admin = isAdminUid(sess.uid, env);
  const user = { id: sess.uid, first_name: sess.fn || '', username: sess.un || '' };

  if (path === '/api/me' && method === 'GET') {
    const balance = await getBalance(env, user.id);
    return jsonResponse({ ok: true, user, isAdmin: admin, balance, startBalance: START_BALANCE, generationCost: GENERATION_COST }, 200, cors);
  }

  if (path === '/api/credits/generate' && method === 'POST') {
    if (!kv) return jsonResponse({ error: 'history_not_configured', message: 'В воркере не привязан KV namespace HISTORY' }, 503, cors);
    const cur = await getBalance(env, sess.uid);
    if (cur < GENERATION_COST) {
      return jsonResponse({ error: 'insufficient_credits', message: 'Недостаточно алмазов для генерации', balance: cur, cost: GENERATION_COST }, 402, cors);
    }
    const next = await setBalance(env, sess.uid, cur - GENERATION_COST);
    return jsonResponse({ ok: true, balance: next, spent: GENERATION_COST }, 200, cors);
  }

  if (path === '/api/credits/grant' && method === 'POST') {
    if (!admin) return jsonResponse({ error: 'forbidden', message: 'Начислять алмазы может только администратор' }, 403, cors);
    if (!kv) return jsonResponse({ error: 'history_not_configured', message: 'В воркере не привязан KV namespace HISTORY' }, 503, cors);
    const body = await readJson(request);
    const targetUid = Number(body && body.uid ? body.uid : sess.uid);
    const amount = parseInt(body && body.amount, 10);
    if (!targetUid || !Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) return jsonResponse({ error: 'bad_amount' }, 400, cors);
    const cur = await getBalance(env, targetUid);
    const next = Math.max(0, cur + amount);
    await setBalance(env, targetUid, next);
    return jsonResponse({ ok: true, uid: targetUid, balance: next }, 200, cors);
  }

  if (path === '/api/publish' && method === 'POST') {
    if (!kv) return jsonResponse({ error: 'history_not_configured', message: 'В воркере не привязан KV namespace HISTORY' }, 503, cors);
    const body = await readJson(request);
    const html = body && body.html;
    if (typeof html !== 'string' || html.length < 500) return jsonResponse({ error: 'bad_html' }, 400, cors);
    if (html.length > 2000000) return jsonResponse({ error: 'html_too_large', message: 'Страница больше 2 МБ' }, 413, cors);
    const id = randomId(10);
    const ts = Date.now();
    const meta = { ts, uid: sess.uid, name: trimMeta(sess.fn || '', 40), username: trimMeta(sess.un || '', 30),
      project: trimMeta(body.name || '', 42), title: trimMeta(body.title || '', 70) };
    try { await kv.put('p:' + id, html, { metadata: meta }); }
    catch (e) { return jsonResponse({ error: 'kv_error', message: String(e && e.message || e) }, 500, cors); }
    return jsonResponse({ ok: true, id, url: url.origin + '/p/' + id }, 200, cors);
  }

  if (path === '/api/history' && method === 'POST') {
    if (!kv) return jsonResponse({ error: 'history_not_configured', message: 'В воркере не привязан KV namespace HISTORY' }, 503, cors);
    const body = await readJson(request);
    if (!body || !body.entry || !body.entry.brief) return jsonResponse({ error: 'bad_entry' }, 400, cors);
    const entry = body.entry;
    const raw = JSON.stringify(entry);
    if (raw.length > 900000) return jsonResponse({ error: 'entry_too_large' }, 413, cors);
    const ts = Date.now();
    const id = ts.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const b = entry.brief;
    const meta = {
      ts, uid: sess.uid, name: trimMeta((sess.fn || '') + '', 40), username: trimMeta(sess.un || '', 30),
      id, project: trimMeta(b.name || '', 42), title: trimMeta(b.heroTitle || '', 70), niche: trimMeta(b.niche || '', 64),
      palette: trimMeta(b.palette || '', 14), kind: trimMeta(b.kind || '', 10), artOnly: !!entry.artOnly
    };
    const key = 'g:' + sess.uid + ':' + id;
    try {
      await kv.put(key, JSON.stringify({ id, ts, uid: sess.uid, user, ...entry }), { metadata: meta });
    } catch (e) { return jsonResponse({ error: 'kv_error', message: String(e && e.message || e) }, 500, cors); }
    return jsonResponse({ ok: true, id, key }, 200, cors);
  }

  if (path === '/api/history' && method === 'GET') {
    if (!kv) return jsonResponse({ error: 'history_not_configured', message: 'В воркере не привязан KV namespace HISTORY' }, 503, cors);
    const res = await kv.list({ prefix: 'g:' + sess.uid + ':', limit: 100 });
    const items = (res.keys || []).map(k => ({ key: k.name, ...(k.metadata || {}) })).sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return jsonResponse({ ok: true, items }, 200, cors);
  }

  if (path === '/api/history/all' && method === 'GET') {
    if (!admin) return jsonResponse({ error: 'forbidden', message: 'Доступно только администраторам (ADMIN_IDS)' }, 403, cors);
    if (!kv) return jsonResponse({ error: 'history_not_configured', message: 'В воркере не привязан KV namespace HISTORY' }, 503, cors);
    let items = [], cursor = undefined, pages = 0;
    while (pages < 4) {
      const res = await kv.list({ prefix: 'g:', limit: 1000, cursor });
      for (const k of (res.keys || [])) items.push({ key: k.name, ...(k.metadata || {}) });
      pages++;
      if (res.list_complete || !res.cursor) break;
      cursor = res.cursor;
    }
    items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const users = {};
    for (const it of items) { const u = users[it.uid] || (users[it.uid] = { id: it.uid, name: it.name, username: it.username, count: 0 }); u.count++; if ((it.ts || 0) > (u.last || 0)) u.last = it.ts; }
    return jsonResponse({ ok: true, items: items.slice(0, 500), users: Object.values(users) }, 200, cors);
  }

  if (path === '/api/history/item') {
    if (!kv) return jsonResponse({ error: 'history_not_configured' }, 503, cors);
    const key = url.searchParams.get('key') || '';
    const parts = key.split(':');
    if (parts.length !== 3 || parts[0] !== 'g' || !parts[1] || !parts[2]) return jsonResponse({ error: 'bad_key' }, 400, cors);
    const ownerUid = parts[1];
    if (String(sess.uid) !== String(ownerUid) && !admin) return jsonResponse({ error: 'forbidden' }, 403, cors);
    if (method === 'GET') {
      const item = await kv.get(key, 'json');
      if (!item) return jsonResponse({ error: 'not_found' }, 404, cors);
      return jsonResponse({ ok: true, item }, 200, cors);
    }
    if (method === 'DELETE') {
      await kv.delete(key);
      return jsonResponse({ ok: true }, 200, cors);
    }
  }

  return jsonResponse({ error: 'not_found', message: 'Неизвестный маршрут API' }, 404, cors);
}

export default {
  async fetch(request, env, ctx) {
    const { allowOrigin, headers: cors } = corsHeaders(request, env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname.startsWith('/p/') && request.method === 'GET') {
      return handlePublished(request, env, url);
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return handleApi(request, env, ctx, cors, url);
    }

    if (request.method === 'GET' && !url.pathname.startsWith('/chat')) {
      return jsonResponse({ ok: true, service: 'pilot', hint: 'POST /chat/completions, GET /api/health' }, 200, cors);
    }

    if (request.method !== 'POST') return jsonResponse({ error: 'method_not_allowed' }, 405, cors);

    const origin = request.headers.get('Origin') || '';
    if (origin && !allowOrigin) return jsonResponse({ error: 'origin_not_allowed', message: 'Origin ' + origin + ' не разрешён' }, 403, cors);
    if (url.pathname !== '/' && url.pathname !== '/chat/completions') {
      return jsonResponse({ error: 'not_found', message: 'Используйте POST /chat/completions или /api/*' }, 404, cors);
    }
    return handleDeepSeek(request, env, ctx, cors);
  }
};
