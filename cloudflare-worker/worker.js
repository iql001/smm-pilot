// Cloudflare Worker: прокси к DeepSeek API для SMM-пилот.
// Создайте Worker, вставьте этот код в редактор, затем:
//   Settings → Variables and Secrets → Add secret: DEEPSEEK_API_KEY = ваш ключ DeepSeek (Secret)
//   (необязательно) Add variable: ALLOWED_ORIGINS = https://iql001.github.io
// Затем Deploy и скопируйте адрес вида https://smm-pilot-ai.<ваш-поддомен>.workers.dev
//
// Что делает:
//   POST /chat/completions (или /) → пересылает запрос в https://api.deepseek.com/chat/completions,
//   подставляя ключ из секрета DEEPSEEK_API_KEY. Ключ никогда не попадает в браузер.
// Ограничения: только POST, тело ≤ 4 МБ, модели deepseek-flash / deepseek-v4-pro,
// max_tokens ≤ 24000, не больше 30 запросов за 15 минут с одного IP.

const DEFAULT_ORIGINS = ['https://iql001.github.io', 'http://localhost:8788', 'http://127.0.0.1:8788'];
const MODELS = new Set(['deepseek-flash', 'deepseek-v4-pro']);
const RATE_LIMIT = 30;          // запросов на IP
const RATE_WINDOW = 900;        // секунд (15 минут)
const MAX_BODY = 4 * 1024 * 1024;
const MAX_TOKENS = 24000;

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
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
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

async function rateLimited(request, ctx) {
  try {
    const cache = caches.default;
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const key = new Request('https://rate-limit.internal/smm-pilot/' + encodeURIComponent(ip), { method: 'GET' });
    const hit = await cache.match(key);
    let count = 0;
    if (hit) count = parseInt(await hit.text(), 10) || 0;
    if (count >= RATE_LIMIT) return true;
    const put = cache.put(key, new Response(String(count + 1), {
      headers: { 'Cache-Control': 'public, max-age=' + RATE_WINDOW }
    }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(put.catch(() => {}));
    return false;
  } catch (e) {
    return false; // если кэш недоступен — не блокируем запрос
  }
}

export default {
  async fetch(request, env, ctx) {
    const { allowOrigin, headers: cors } = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method === 'GET' && !new URL(request.url).pathname.startsWith('/chat')) {
      return jsonResponse({ ok: true, service: 'smm-pilot-deepseek-proxy', hint: 'POST /chat/completions' }, 200, cors);
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, cors);
    }

    const origin = request.headers.get('Origin') || '';
    if (origin && !allowOrigin) {
      return jsonResponse({ error: 'origin_not_allowed', message: 'Origin ' + origin + ' не разрешён' }, 403, cors);
    }

    const path = new URL(request.url).pathname;
    if (path !== '/' && path !== '/chat/completions') {
      return jsonResponse({ error: 'not_found', message: 'Используйте POST /chat/completions' }, 404, cors);
    }

    const apiKey = env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      return jsonResponse({ error: 'server_not_configured', message: 'Не задан секрет DEEPSEEK_API_KEY в настройках Worker' }, 500, cors);
    }

    if (await rateLimited(request, ctx)) {
      return jsonResponse({ error: 'rate_limited', message: 'Слишком много запросов. Попробуйте через 15 минут.' }, 429, cors);
    }

    const cl = Number(request.headers.get('Content-Length') || 0);
    if (cl > MAX_BODY) return jsonResponse({ error: 'body_too_large' }, 413, cors);

    let body;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return jsonResponse({ error: 'body_too_large' }, 413, cors);
      body = JSON.parse(text);
    } catch (e) {
      return jsonResponse({ error: 'invalid_json' }, 400, cors);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ error: 'invalid_body' }, 400, cors);
    }

    // Приводим запрос к безопасному виду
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
};
