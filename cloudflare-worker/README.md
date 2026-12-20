# Прокси DeepSeek для SMM-пилот на Cloudflare Workers

Воркер прячет ключ DeepSeek на сервере Cloudflare: сайт на GitHub Pages обращается к
воркеру, а тот добавляет ключ и пересылает запрос в `https://api.deepseek.com/chat/completions`.
Ключ никогда не попадает в браузер и в публичный репозиторий.

## Что понадобится

- Аккаунт Cloudflare (бесплатного плана достаточно: 100 000 запросов в день).
- Ключ DeepSeek (`sk-…`).

## Что умеет воркер

- `POST /chat/completions` (или `/`) — прокси к DeepSeek API (ключ `DEEPSEEK_API_KEY`).
- `POST /api/auth/telegram` — проверка подписи Telegram Login Widget (`TELEGRAM_BOT_TOKEN`).
- `POST /api/auth/webapp` — проверка `initData` Telegram Mini App.
- `GET /api/me` — профиль по токену сессии (`SESSION_SECRET`).
- `POST /api/history`, `GET /api/history`, `GET /api/history/all`, `GET|DELETE /api/history/item?key=…`
  — история генераций в KV namespace `HISTORY`; `…/all` доступно только ID из `ADMIN_IDS`.
- `POST /api/publish` — сохраняет автономный HTML лендинга в KV (`p:<id>`) и возвращает ссылку;
  `GET /p/<id>` — отдаёт опубликованную страницу (без авторизации).
- `POST /api/credits/generate` — списывает 50 алмазов за генерацию (стартовый баланс 999,
  ключ `bal:<uid>` в KV); при нехватке отвечает 402 `insufficient_credits`.
- `POST /api/credits/grant` — начисление алмазов (только для `ADMIN_IDS`).

## Настройка в панели Cloudflare (с телефона)

1. Откройте свой воркер `smm-pilot-ai` → **Edit code** → удалите старый код, вставьте
   содержимое [`worker.js`](./worker.js) → **Deploy**.
2. **Settings → Variables and Secrets → Add**:
   - `DEEPSEEK_API_KEY` — Secret, ключ DeepSeek (уже есть);
   - `TELEGRAM_BOT_TOKEN` — Secret, токен бота от @BotFather (для @Zxcmimimi_bot — нажмите Copy в BotFather);
   - `SESSION_SECRET` — Secret, любая длинная случайная строка (30+ символов);
   - `ADMIN_IDS` — Text, ваш числовой Telegram ID (несколько — через запятую). Его видно в приложении после входа: «Аккаунт → Telegram ID → Скопировать».
3. **Settings → Bindings → Add binding → KV namespace**: создайте namespace (например, `smm-history`) в разделе Storage & Databases → KV, затем выберите его и укажите имя переменной `HISTORY`. **Deploy**.
4. В Telegram откройте @BotFather → `/setdomain` → выберите бота → отправьте `iql001.github.io` (нужно для кнопки «Войти через Telegram» на сайте).
5. Проверка: откройте `https://smm-pilot-ai.<ваш-поддомен>.workers.dev/api/health` — должно быть
   `{"ok":true,"authConfigured":true,"historyConfigured":true,...}`.

## Подключение к приложению

Адрес воркера прописан в `window.SMM_CONFIG.deepseekProxy` в `index.html` — генерация
работает у всех посетителей без ввода ключа. Чтобы сменить воркер, поменяйте этот адрес
и сделайте `git push` (GitHub Pages пересоберётся).

## Что ограничивает воркер

- только `POST /chat/completions` (и `/`), GET отвечает информацией о сервисе;
- тело запроса ≤ 4 МБ (у нас уходит максимум ~1–2 МБ с картинками для визуального отбора);
- модели только `deepseek-flash` и `deepseek-v4-pro`, `max_tokens` ≤ 24000, `stream: false`;
- не больше 30 запросов за 15 минут с одного IP (одна генерация — 3–4 запроса);
- CORS только для `https://iql001.github.io` (и localhost), чужие Origin получают 403.

## Проверка из терминала

```bash
curl -s -X POST "https://smm-pilot-ai.<ваш-поддомен>.workers.dev/chat/completions" \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"Ответь JSON {\"ok\":true}"}],"response_format":{"type":"json_object"},"max_tokens":40}'
```

Ответ должен содержать `"choices"`.
