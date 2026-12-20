# Прокси DeepSeek для SMM-пилот на Cloudflare Workers

Воркер прячет ключ DeepSeek на сервере Cloudflare: сайт на GitHub Pages обращается к
воркеру, а тот добавляет ключ и пересылает запрос в `https://api.deepseek.com/chat/completions`.
Ключ никогда не попадает в браузер и в публичный репозиторий.

## Что понадобится

- Аккаунт Cloudflare (бесплатного плана достаточно: 100 000 запросов в день).
- Ключ DeepSeek (`sk-…`).

## Шаги в панели Cloudflare (без компьютера, с телефона)

1. Откройте **Workers & Pages → Create → Create Worker**.
2. Имя, например `smm-pilot-ai`. Нажмите **Deploy** (создастся заготовка).
3. Нажмите **Edit code** (или «Редактировать код»), удалите весь шаблон, вставьте
   содержимое файла [`worker.js`](./worker.js) и нажмите **Deploy**.
4. Откройте **Settings → Variables and Secrets → Add**:
   - Type: **Secret**, Variable name: `DEEPSEEK_API_KEY`, Value: ваш ключ DeepSeek. Save.
   - Необязательно: Type **Text**, имя `ALLOWED_ORIGINS`, значение
     `https://iql001.github.io` (по умолчанию этот адрес уже разрешён).
5. Нажмите **Deploy** ещё раз (чтобы настройки применились).
6. Скопируйте адрес воркера вверху страницы — он выглядит так:
   `https://smm-pilot-ai.<ваш-поддомен>.workers.dev`.
   Если открыть его в браузере, он ответит `{"ok":true,"service":"smm-pilot-deepseek-proxy",...}`.

## Подключение к приложению

- **Для всех посетителей сайта:** впишите адрес воркера в `window.SMM_CONFIG.deepseekProxy`
  в `index.html` и сделайте `git push` — GitHub Pages пересоберётся, и генерация будет
  работать у всех без ввода ключа.
- **Без изменения кода:** в приложении откройте ⚙ → «URL прокси (Cloudflare Worker)»,
  вставьте адрес воркера и сохраните. Он останется только в вашем браузере.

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
