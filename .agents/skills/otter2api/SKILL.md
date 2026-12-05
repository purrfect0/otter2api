---
name: otter2api
description: >-
  Peer-review and brainstorming partner via local Otter2API MCP (`otter_submit`, `otter_status`,
  `otter_fetch_thread`, `otter_ask`). Use PROACTIVELY without waiting to be asked for: (1) second-opinion
  code reviews on non-trivial diffs, security/IPC/VPN/concurrency changes, or pre-completion audits;
  (2) brainstorming task ideas, architecture tradeoffs, edge cases, and technical plan reviews;
  (3) diagnosing tricky logs, specs, or stuck bugs. Also use whenever the user mentions Otter,
  checks an Otter job, or recovers a reply from an existing Otter chat.
---

# Otter2API (Peer Reviewer & Brainstorming Partner)

Используй `otter2api` **проактивно** (не дожидаясь напоминания пользователя) как второго независимого инженера для код-ревью и генерации идей по задачам, а также по прямому запросу пользователя.

## Когда вызывать проактивно vs когда пропускать

**Вызывай проактивно:**
- **Код-ревью нетривиальных правок:** новые фичи, рефакторинг нескольких файлов, security/auth/IPC/concurrency/lifecycle-код, финальная проверка диффа перед отчётом о готовности.
- **Идеи и планирование задач:** выбор архитектуры, поиск краевых случаев, генерация вариантов решения, критика технического плана (`PLAN.md`, `SPEC.md`).
- **Сложная отладка и разбор артефактов:** неочевидные логи/стектрейсы, длинные документы, поиск противоречий.

**Пропускай Otter (не создавай лишнюю очередь):**
- Тривиальные правки в 1–2 строки, опечатки, простое форматирование, элементарные справочные вопросы.
- Когда шлюз или браузер недоступен (`browser_offline`, `otter_login`, ошибка подключения к `127.0.0.1:17865`) — **не блокируй работу пользователя**: кратко отметь, что Otter сейчас офлайн, и заверши задачу локально.

## Как работает шлюз (v0.4.1)

Antigravity и Codex вызывают MCP-сервер `otter2api`. Он обращается к локальному шлюзу на `127.0.0.1:17865`. Расширение Chromium v0.4.1 отправляет промпт в Otter Work через авторизованный профиль (обычный браузер через `Start.cmd` или выделенный фоновый Chromium через `Start-Headless.cmd`) и считывает завершённый ответ.

Otter видит только `prompt`, `context` и переданные ссылки (`google_docs` / `drive_files`, доступные подключённому в Otter аккаунту Drive). Чтение локального репозитория, запуск команд, правки и верификацию выводов Otter **всегда** выполняет вызывающий агент своими инструментами — не принимай советы Otter вслепую, проверяй по реальному коду.

## Инструменты MCP

| Инструмент | Назначение и ключевые аргументы |
| --- | --- |
| `otter_submit` | **Основной инструмент** для ревью, планов и идей. Обязательно: `prompt`. Дополнительно: `conversation_key`, `request_id`, `context`, `google_docs`, `drive_files`. Возвращает `job_id`. |
| `otter_status` | Опрос того же `job_id`. Передавай `wait_ms: 25000` (до 25 с за вызов). Возвращает `status`, `phase`, `last_progress_at`, `otter_thread_url` и `result.answer` при `ready_for_review`. |
| `otter_fetch_thread` | Чтение ответа существующего чата по `job_id` (с привязкой к конкретному ходу задания `scope: "matched_job_turn"` или отказом `otter_not_submitted`, если отправка не состоялась) или по `thread_uuid` (`scope: "latest_in_thread"`). Без отправки нового сообщения. |
| `otter_ask` | Только для коротких синхронных вопросов в изолированном чате (без `conversation_key`, таймаут шлюза 105 с). |

## Протокол работы

1. **Сформируй компактный, предметный запрос.**
   - Для **код-ревью**: укажи цель изменения, файлы/символы, ключевой diff/фрагменты и попроси найти баги, гонки, регрессии, security-дыры и пропущенные edge cases (с условием воспроизведения и проверкой).
   - Для **идей/плана**: опиши задачу, ограничения стека и спроси про альтернативные подходы, риски и неочевидные улучшения.
2. **Контекст и большие материалы.**
   - Короткий diff/лог передавай в `context`.
   - Если суммарное сообщение превышает **10 000 единиц UTF-16** (включая `prompt`, `context`, ссылки и служебные заголовки шлюза), сократи контекст до релевантных фрагментов либо передай приватный Google Doc (`google_docs`) / TXT, MD, CSV в Drive (`drive_files`). При подключённых плагинах Google Drive можно создать приватный документ; попроси Otter явно перечислить прочитанные источники.
3. **Правильный `conversation_key` и `request_id` (ВАЖНО).**
   - `conversation_key` обязан соответствовать строгому шаблону `^[a-z0-9][a-z0-9_.-]{0,63}:[a-z0-9][a-z0-9_.-]{0,63}$` — **только строчные буквы, цифры, `.`, `_`, `-` без пробелов**! Всегда нормализуй имя проекта (например, `my-app` -> `antigravity:my-app`, `web-client` -> `codex:web-client`).
   - Один стабильный `conversation_key` переиспользует общий чат по проекту. Для изолированного одноразового вопроса опусти ключ.
   - Задавай уникальный `request_id` (`^[a-zA-Z0-9_.:-]{1,128}$`) для каждой логической задачи и повторяй его только при ретрае того же вызова после обрыва до получения `job_id`.
4. **Дождись ответа и верифицируй его.**
   - Пока `status` равен `queued` или `running`, повторяй `otter_status` с `wait_ms: 25000`.
   - При `ready_for_review` прочитай `result.answer`, проверь каждое замечание/идею по реальным файлам репозитория, примени только подтверждённые улучшения и укажи пользователю ключевые находки со ссылкой `otter_thread_url`.
5. **Восстановление после тайм-аута или обрыва (`otter_timeout`, `otter_idle_timeout`, `outcome_unknown`, `browser_disconnected`):**
   - Сначала проверь поле `submitted`: если `submitted === false` или ошибка `otter_unavailable`, сообщение **не отправлялось** в Otter — можно безопасно повторить новым заданием; не читай старый ответ из общего чата.
   - При `submitted !== false` вызови `otter_fetch_thread` по `job_id` (или `thread_uuid`). При `otter_thread_generating` / `otter_thread_pending` подожди и повтори чтение, не дублируя `otter_submit` вслепую; при `otter_not_submitted` или `otter_remote_error` отправляй новое задание.

## Технические ограничения v0.4.1

- Сообщение целиком: до **10 000 единиц UTF-16** (`otter_prompt_too_long`); ответ: до **200 000 символов**; ссылки: до **8 URL** суммарно (`docs.google.com/document/d/...` и `drive.google.com/file/d/...`).
- Клиентское поле `reasoning_effort` жёстко зафиксировано на `max` в расширении (параметр `reasoning_effort` в `otter_submit` не принимается).
- Конкурентность и очередь: **1 активная задача** в расширении, до **16 ожидающих задач** в очереди (`MAX_PENDING`), ожидание в очереди до **1 часа**, хранение завершённых записей локально до **7 дней**.
- Таймауты: фоновая задача (`otter_submit`) до **15 минут**; при активном стриминге до **7 минут** без видимых изменений (иначе **3 минуты**), затем финальная проверка до **20 секунд** (`phase: "final_check"`). Чтение треда (`otter_fetch_thread`) до **45 секунд**; синхронный `otter_ask` до **105 секунд**.
- Фазы `phase`: `opening_chat`, `preparing_message`, `waiting_for_response`, `generating`, `reading_response`, `final_check`.

## Типовые ошибки и действия

- **`browser_offline` / шлюз недоступен:** не падай и не стопори основную задачу — сообщи пользователю в одной строке (нужны запущенный шлюз и расширение через `Start.cmd` или фоновый браузер через `Start-Headless.cmd`) и продолжи работу локально.
- **`otter_login`:** для обычного браузера войди в Otter в профиле с расширением, для headless-режима запусти `.\Start-Headless.cmd -Login` из папки Otter2API.
- **`browser_upgrade_required`:** перезагрузи расширение в `chrome://extensions` или перезапусти `Start-Headless.cmd`.
- **`invalid_request` при `otter_submit`:** проверь lowercase-формат `conversation_key`, валидность URL и лимит 8 ссылок.
- **`otter_prompt_too_long`:** ужми diff/контекст или вынеси в Google Docs / Drive.
- **Нет инструмента в схеме MCP:** переподключи `otter2api` в настройках MCP или начни новый чат.
