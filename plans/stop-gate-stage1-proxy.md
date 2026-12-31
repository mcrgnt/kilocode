# Plan: Stop-Gate Stage 1 — proxy-прослойка (shadow mode)

Ветка: `feat/stop-gate-stage1-proxy` (база: main@4a0e60b, затем ребейз на актуальный main).
Связанный этап: `feat/stop-gate-stage2-enforce` (исполнение команд).

## Цель

Stateless-gate («stop-gate») на пути приёма сообщений в **busy**-сессию: одиночный запрос к
basalt (второй слот, та же модель qwen4) классифицирует сообщение в вердикт
`PROXY | STOP_WAIT | STOP_KILL`. Stage 1 — shadow-режим: вердикты только классифицируются
и логируются, **ничего не исполняются** (executor'ы = noop|log). Это даёт eval-данные для
Stage 2 и нулевое влияние на UX.

Контекст решения (из обсуждения 2026-12-31):
- Одна модель, второй слот: VRAM на счету, второй файл весов не добавляем. KV pool у
  basalt растёт по требованию (docs/configuration/gpus.md), gate-запрос ~100-200 токенов —
  пренебрежимо мал.
- Gate stateless: без истории и сессии, только system-prompt с определением вердиктов +
  сам message. temperature 0, max_tokens ~8.
- Вызов в Stage 1 асинхронный (fire-and-forget): нулевая задержка для доставки сообщений.
- Fail-open: любая ошибка gate → `PROXY`, доставка сообщений не должна ломаться.

## Prerequisites (basalt, вне репо kilocode)

1. В `/cache/basalt/data/basalt_config.json` (в контейнере `/data/basalt_config.json`)
   в запись модели добавить `"max-running": 2` (per-model слоты; см.
   docs/configuration/adapters.md, docs/configuration/gpus.md:163).
2. Рестарт контейнера basalt; проверить:
   - `GET http://127.0.0.1:11435/props` → `total_slots: 2`;
   - стартовая строка `slots 2 × up to M ctx` (slots_text, serve/config.py:579) —
     основной контекст 170667 не порезался пополам. Если порезался — стоп, обсудить
     варианты (kv-pool) до продолжения.
3. Бенчмарк латентности stateless classify-запроса (короткий промпт + enum-вывод):
   p50/p95 **под нагрузкой** (когда слот 0 генерит) и в простое. Результат записать
   в PR/план Stage 2 — от него зависит sync-vs-async решение Stage 2.

## Шаги (kilocode)

1. **Gate-модуль**: новый файл `packages/opencode/src/kilocode/session/stop-gate.ts`
   (путь kilocode-owned — `kilocode_change`-маркеры не нужны):
   - `classify(input): Promise<Verdict>` — один fetch в basalt
     `POST {baseURL}/chat/completions` (OpenAI-compatible, как провайдер `basalt`
     в kilo.jsonc);
   - system prompt: определения `PROXY | STOP_WAIT | STOP_KILL` + пара few-shot
     примеров (включая русские формулировки и ложные срабатывания вроде
     «не останавливай тесты, они мне нравятся» → PROXY);
   - user message = только текст входящего сообщения;
   - temperature 0, max_tokens 8-16;
   - строгий enum-вывод: если доступна per-request грамматика (basalt `--grammar on`
     глобально, per-request GBNF требует `--gbnf-grammar` — проверить) — использовать;
     иначе строгий парсинг первого токена + fallback;
   - таймаут 1-2 с (конфиг), при ошибке/таймауте → `PROXY` (fail-open);
   - `logprobs` (capabilities basalt их поддерживают) → confidence в лог.
2. **Конфиг**: секция gate в конфиге kilocode (schema в
   `packages/opencode/src/config/config.ts`): `enabled` (по умолчанию **false**),
   `baseURL`/`model` (по умолчанию тот же basalt), `timeout`, `mode: "shadow"`.
   Отдельный провайдер-запись не обязательна — gate ходит в baseURL напрямую.
3. **Точка вставки**: prompt admission в `packages/opencode/src/session/prompt.ts`
   (участок перед `KiloSessionPromptQueue.enqueue`, ~строки 1572-1610, рядом с уже
   существующим `KiloSessionSteering.notify`). Одно место покрывает все источники
   (web-ui, CLI, оркестратор). Правило вызова:
   - сессия busy (есть running turn) И флаг включён → асинхронный classify (не
     блокировать путь сообщения);
   - сессия не busy → не вызывать вообще (сообщение и так начнёт новый ход).
   Файл shared — правки аннотировать `kilocode_change`-маркерами.
4. **Логирование вердиктов** (это eval-датасет для Stage 2): structured log
   (Log service, как в auto-routing) с полями: sessionID, messageID, исходный текст
   сообщения (или хэш+excerpt по политике приватности), вердикт, confidence
   (logprobs), латентность классификации, busy-состояние сессии, были ли живые
   spawned-процессы сессии (если доступно дешёво).
5. **Команды noop|log**: контракт исполнения вердиктов уже Definировать как
   `executor: (verdict) => void`, в Stage 1 реализация — noop (пишет в тот же лог
   «would execute X»). В Stage 2 подменяется реализация, контракт не меняется.

## Ограничения

- Ничего не исполнять: STOP_* вердикты в Stage 1 — только лог.
- Ноль влияния на задержку доставки сообщений (async, fire-and-forget).
- Fail-open везде: недоступность basalt/таймаут/парсинг → PROXY.
- Не тащить контекст между запросами: gate stateless, один запрос = одно сообщение.
- Флаг по умолчанию выключен; при выключенном gate поведение системы байт-в-байт
  как сейчас.
- Одна модель (qwen4), без второго файла модели.
- Не ломать существующую очередь (KiloSessionPromptQueue) и handoff-логику
  (superseded) — gate только добавляет наблюдение.

## Проверки

- Unit-тесты gate-модуля (mock fetch): парсинг enum-вывода (включая мусор),
  таймаут → PROXY, ошибка сети → PROXY, trigger только при busy, флаг off → ноль
  вызовов, few-shot промпт содержит все три вердикта.
- `bun turbo typecheck` из корня; `bun test` из `packages/opencode/` (не из корня).
- Ручная проверка: запустить сессию с длинной задачей, в разгар отправки
  «стоп»-сообщения → в логе вердикт + латентность; задержка доставки сообщения не
  изменилась (async).
- basalt-проверки (из prerequisites): total_slots=2, контекст не порезан,
  бенчмарк записан.
- Проверка конвенций репо: `bun run check-kilocode-change` не должен ругаться;
  kilocode_change-маркеры только в shared-файлах.

## Статус Stage 1

Реализовано:

- `packages/opencode/src/kilocode/session/stop-gate.ts` — stateless `classify` (один
  `POST {baseURL}/chat/completions`, temperature 0, max_tokens 12, logprobs → confidence), строгий
  enum-парсинг первого токена с fallback, таймаут через `AbortSignal.timeout`, fail-open → PROXY на
  любом пути (сеть / HTTP-статус / таймаут / мусор / пустое сообщение), structured log вердикта и
  noop-executor (`would execute X`).
- Конфиг `gate` (`packages/core/src/v1/config/config.ts`): `enabled` (default false), `baseURL`,
  `model`, `timeout`, `mode: "shadow"`.
- Точка вставки — prompt admission в `packages/opencode/src/session/prompt.ts` перед
  `KiloSessionPromptQueue.enqueue`; вызов только при busy и включённом флаге, правки аннотированы
  `kilocode_change`.
- Unit-тесты: `packages/opencode/test/kilocode/session-stop-gate.test.ts`.

Не выполнено (prerequisites вне репо):

- **Бенчмарк латентности classify-запроса не проведён**, `max-running: 2` в basalt не выставлен.
  Код от этого не зависит (вызов async, fail-open), но p50/p95 под нагрузкой нужны для решения
  sync-vs-async в Stage 2.

## Бенчмарк basalt (2026-12-31)

Локальный basalt 0.12.0 (`127.0.0.1:11435`, модель `qwen4`):

- Латентность classify-запроса в idle: ~35–100 мс; пик под нагрузкой (параллельная генерация) —
  ~118 мс.
- `timeout: 1500 мс` достаточен с запасом ~12×; менять `DEFAULT_TIMEOUT_MS` не нужно.
- Применён фикс `enable_thinking`: без него reasoning-модель tратит весь бюджет completion-токенов
  на `reasoning_content`, `content` приходит `null` → вердикт не парсится → gate всегда fail-open'ится
  в `PROXY` и eval-данные молча не копятся. С `"chat_template_kwargs": {"enable_thinking": false}`
  получаем `reasoning_tokens: 0`, `content: "STOP_WAIT"`, `finish_reason: "stop"`, ~3 completion-
  токена. Текстовый `/no_think` в промпте не работает (content всё ещё `null`).
- `MAX_TOKENS` поднят с 12 до 32 как страховка (фактический расход ~3 токена).

Этот пункт prerequisites закрыт; остаётся зафиксировать `max-running: 2` в конфиге basalt.
