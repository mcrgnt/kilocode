# Plan: Stop-Gate Stage 2 — исполнение команд stop-gate

Ветка: `feat/stop-gate-stage2-enforce` (база: main@4a0e60b, затем ребейз на актуальный
main). Зависит от Stage 1 (`feat/stop-gate-stage1-proxy`): контракт verdict-enum,
gate-модуль, логи, eval-данные.

## Цель

Превратить shadow-классификацию Stage 1 в исполнение: команды `STOP_WAIT` (отменить
выполнение, прогресс остаётся незавершённым) и `STOP_KILL` (отменить + убить процессы,
порождённые сессией), плюс детерминированный fast-path и пороги уверенности.

Ключевой сценарий: сабагент/основная сессия запустила сервис, который переполняет
RAM/CPU/SSD; пользователь с web-ui или сообщением (без кнопки стоп) останавливает
исполнение и убивает жрующий ресурсы процесс **немедленно**, не дожидаясь конца шага.

## Компоненты

### 1. Реестр процессов сессии (ядро Stage 2)

Текущее состояние (факты из кода):
- shell-тул спавнит команды с `detached: true` — свой process group на POSIX
  (`cmd()` в `packages/opencode/src/tool/shell.ts`);
- при abort/timeout убивается **вся группа**: `killProcessGroup`
  (`process.kill(-pid, SIGTERM)`, fallback одиночный процесс) → SIGKILL через
  forceKillAfter 3s (@effect/platform-node-shared NodeChildProcessSpawner;
  `src/kilocode/command-timeout.ts wait()`);
- **дыра**: процесс, переживший tool call (`npm run dev &`, nohup, демон) — хендл
  потерян, при стопе сессии не убивается.

Сделать:
- реестр pid/pgid, порождаемых shell-тулом **на сессию**, живущий дольше tool call'а
  (запись при спавне, удаление при естественном выходе процесса);
- модуль в kilocode-owned пути (`packages/opencode/src/kilocode/`), shell-тул
  регистрирует группы через него (правку shared-файла аннотировать
  `kilocode_change`);
- cleanup: при завершении сессии реестр чистится (best-effort kill оставшихся групп —
  решение зафиксировать в PR: убивать или leave-orphan; рекомендация: убивать, иначе
  сценарий «сервис жрёт память после стопа» не закрыт);
- kill-семантика переиспользуется существующая: SIGTERM в группу → SIGKILL через 3s.

### 2. Исполнители вердиктов (замена noop из Stage 1)

- `STOP_WAIT` → существующий путь отмены: `SessionPrompt.cancel` /
  `KiloSessionControl.stop` (`src/session/prompt.ts` cancelTree,
  `src/kilocode/session/control.ts`). Процессы не трогаются. Делать **первым** —
  риск низкий, код уже есть.
- `STOP_KILL` → тот же cancel + добивание всех зарегистрированных process groups
  сессии из реестра. Blast radius ограничен: только процессы, порождённые shell-тулом
  самой сессии, не системные.

### 3. Перевод gate из shadow в enforce

- Вызов становится **синхронным** с тем же таймаутом (1-2 с): сообщение ждёт вердикт
  перед enqueue. Решение sync-vs-async подтвердить бенчмарком латентности из Stage 1
  (p50/p95 под нагрузкой). Fail-open сохраняется: таймаут/ошибка → PROXY.
- Пороги уверенности по logprobs: неуверенный `STOP_KILL` → понижение до
  `STOP_WAIT` или запрос подтверждения (стратегия — конфиг; рекомендация: KILL только
  при высокой уверенности, иначе WAIT).

### 4. Детерминированный fast-path

- Явная команда (например `/stop`, `/kill` — точный синтаксис зафиксировать в PR)
  исполняется **без обращения к модели**, мгновенно: `/stop` = STOP_WAIT,
  `/kill` = STOP_KILL. Это страховка от недоступности gate и от ложных срабатываний
  модели на явные намерения.

### 5. Eval перед включением kill

- Собрать датасет из логов Stage 1 (реальные сообщения + вердикты + confidence);
- разметить/проверить false-positive rate именно для STOP_KILL (ложный kill убивает
  работу);
- порог включения enforce-режима для STOP_KILL: FP ниже согласованного уровня;
  STOP_WAIT можно включать раньше (менее разрушителен).

## Порядок работ

1. Реестр процессов + cleanup (без исполнителей — сам по себе полезен: abort сессии
   начинает убивать фоновые процессы).
2. `STOP_WAIT` executor (существующий cancel-путь).
3. `STOP_KILL` executor (cancel + kill групп из реестра).
4. Fast-path команды.
5. Синхронный gate + пороги confidence (по данным бенчмарка Stage 1).
6. Eval на логах Stage 1 → включение enforce (флаги mode: "shadow" → "enforce").

## Ограничения

- Убивать только процессы, зарегистрированные shell-тулом данной сессии.
- STOP_KILL не включать до eval-подтверждения FP rate.
- Fail-open gate сохраняется в enforce-режиме (ошибка gate ≠ блокировка сообщений).
- Не регрессить существующее: очередь (KiloSessionPromptQueue), handoff superseded,
  abort-пути, cost propagation при cancel (#6321) — всё должно продолжать работать.
- Одна модель (qwen4), второй слот basalt — из Stage 1; без второго файла модели.
- Контракт вердиктов `PROXY | STOP_WAIT | STOP_KILL` не менять (введён в Stage 1).

## Проверки

- Unit-тесты реестра: регистрация при спавне, сохранение pgid после завершения
  tool call (фон-команда), kill при abort сессии, cleanup при завершении сессии.
- Unit-тесты исполнителей: STOP_WAIT вызывает cancel без kill; STOP_KILL — cancel +
  kill групп; неуверенный KILL понижается до WAIT (по порогу).
- Интеграционный тест: shell-тул запускает фоновый процесс-«жиртя» (sleep/alloc),
  затем STOP_KILL через gate/fast-path → процесс мёртв (проверить по pid/pgid),
  сессия отменена, статус cancelled корректно propagated родителю.
- Гонки: cancel во время running tool call; двойной стоп; стоп во время queue
  handoff (superseded); стоп при уже завершённой сессии.
- Fast-path: `/stop` и `/kill` исполняются без сетевого запроса к basalt
  (mock fetch не вызывался).
- Eval-отчёт: FP rate STOP_KILL на датасете из логов Stage 1 (приложение к PR).
- `bun turbo typecheck`; `bun test` из `packages/opencode/`;
  `bun run check-kilocode-change`; kilocode_change-маркеры в shared-файлах.
