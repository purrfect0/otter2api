# Otter2API

![Otter2API: задания идут от агента через локальный шлюз в Otter Work, ответы возвращаются обратно](docs/bridge.svg)

Локальный шлюз между **Codex**, **Antigravity** и **Otter Work**. Агент отправляет задание через [MCP](https://modelcontextprotocol.io/), расширение выполняет его в уже открытой сессии Otter, а результат возвращается агенту для проверки.

[Установка](#установка) · [Headless-режим](#работа-без-вкладок-и-окна-headless) · [Подключение агента](#подключение-агента) · [Промпты и навык](#промпты-и-навык-агента) · [Первое задание](#первое-задание) · [Если что-то не работает](#если-что-то-не-работает)

## Установка

Нужен аккаунт с доступом к [Otter Work](https://help.otter.ai/hc/en-us/articles/19682180167575-Otter-AI-Chat-Overview). Для работы через обычный браузер нужен Chromium 120+; для фонового режима без окна `Start-Headless.cmd` при необходимости скачивает собственный Chromium.

### Windows

1. [Скачайте ZIP](https://github.com/purrfect0/otter2api/archive/refs/heads/main.zip), распакуйте его и дважды нажмите `Install.cmd`. Скрипт использует Node.js 22.1+ с npm, если он уже доступен. Иначе он скачает [Node.js 24 LTS](https://nodejs.org/en/blog/release/v24.23.0) для x64 или ARM64, проверит SHA‑256 и распакует его в `.runtime`. Права администратора не нужны.
2. Выберите `1` для Codex, `2` для Antigravity или `3` для обоих — установщик автоматически пропишет MCP `otter2api` и скопирует навык `.agents/skills/otter2api/SKILL.md` в домашний профиль агента. Откройте новый чат в Codex или обновите список MCP в Antigravity. Если у агента уже есть запись `otter2api` с другим путём, проверьте её по [ручной инструкции](#подключение-агента).
3. Выберите способ запуска браузера:
   - **Обычный браузер:** войдите в [Otter](https://otter.ai/), в том же профиле откройте `chrome://extensions`, включите **Режим разработчика**, нажмите **Загрузить распакованное расширение** и вставьте скопированный установщиком путь `.runtime\extension`. В следующий раз запускайте `Start.cmd`. [Инструкция Chromium](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)
   - **Без окна и вкладок (headless):** закройте окно `Install.cmd` и запустите `Start-Headless.cmd`. Подробности — ниже.

Для переустановки или обновления сначала закройте окно шлюза и запустите `Install.cmd` в той же папке — существующие ключи, сессия и конфигурация headless сохраняются. Оставьте папку на месте, поскольку браузер и MCP используют её абсолютный путь.

### Работа без вкладок и окна (headless)

`Start-Headless.cmd` запускает шлюз и отдельный фоновый Chromium с профилем в `.runtime\otter-browser-profile` и сборкой расширения в `.runtime\headless-extension`. Рабочие вкладки создаются внутри этого процесса и не мешают в обычном окне браузера.

1. После `Install.cmd` закрой окно шлюза (или оставь его открытым) и запусти `Start-Headless.cmd`.
2. На первом запуске скрипт при необходимости скачает Chromium через Playwright, затем откроет окно входа в Otter.
3. Войди в свой аккаунт Otter и убедись, что на странице нового диалога открывается режим **Work** (если аккаунт совсем новый без истории чатов, отправь один любой короткий вопрос в режиме Work). Если вход через Google отклоняется в этом Chromium, войди по email и паролю Otter. Если пароля ещё нет, добавь его по email аккаунта. [Как добавить пароль в Otter](https://help.otter.ai/hc/en-us/articles/360047845154-Change-or-reset-your-password)
4. Закрой окно входа. Если ранее расширение **Otter2API** было загружено в обычный браузер, отключи его в `chrome://extensions`, потому что шлюз принимает одно подключение worker.
5. Дальше шлюз и фоновый Chromium работают в окне `Start-Headless.cmd` — держи его открытым. Проверить связь из другого терминала можно командой `npm.cmd run ask -- --status` (`"browser_connected":true` и `"browser_work_ready":true`).

Если сессия Otter истечёт позже, закрой `Start-Headless.cmd` и запусти `.\Start-Headless.cmd -Login` из PowerShell (или `npm.cmd run browser -- login`), войди снова, закрой окно и запусти `Start-Headless.cmd`.

### Ручная установка на macOS и Linux

Установите [Node.js](https://nodejs.org/) 22.1 или новее и выполните в папке проекта:

```sh
npm ci --ignore-scripts
npm run setup
npm start
```

Для обычного браузера загрузите расширение из `.runtime/extension`. Для headless-режима установите Chromium и войдите один раз в отдельный профиль:

```sh
npx playwright-core install chromium --no-shell --no-remove
npm run browser -- login
npm run browser -- headless
```

Подключите агента по инструкции ниже. Проверить связь можно командой `npm run ask -- --status`. Поля `browser_connected` и `browser_work_ready` должны быть `true`.

## Подключение агента

Эти шаги нужны при ручной установке или если автоматическое подключение пропущено.

### Codex

Выполните из папки проекта в PowerShell, если установлен Codex CLI.

```powershell
$node = (Get-Command node.exe).Source
$server = (Resolve-Path .\src\mcp.mjs).Path
codex mcp add otter2api -- "$node" "$server"
```

На macOS и Linux используйте `codex mcp add otter2api -- "$(command -v node)" "$PWD/src/mcp.mjs"`.

Откройте новый чат Codex. Если используете настройку вручную, добавьте `[mcp_servers.otter2api]` в конфигурацию Codex и укажите абсолютный путь к Node.js в `command`, затем абсолютный путь к `src/mcp.mjs` в массиве `args`.

### Antigravity

В IDE откройте **MCP Servers → Manage MCP Servers → View raw config**. Добавьте запись `otter2api` внутрь существующего объекта `mcpServers`. Ниже полный пример файла для одной записи. Замените пути на свои и обновите список MCP-серверов. [Документация Antigravity](https://antigravity.google/docs/mcp?tab=ide)

```json
{
  "mcpServers": {
    "otter2api": {
      "command": "C:/Program Files/nodejs/node.exe",
      "args": ["C:/Tools/otter2api/src/mcp.mjs"]
    }
  }
}
```

Если установщик скачал Node.js, используйте `node.exe` из `.runtime/node-v24.23.0-win-x64` или `.runtime/node-v24.23.0-win-arm64`.

## Промпты и навык агента

- [docs/OTTER-PERSONA.txt](docs/OTTER-PERSONA.txt) — системная инструкция для Otter (**Your persona → Edit** на сайте Otter; задаёт поддержку `PRIMER`, строгий `VERDICT:`, UI-ревью по скриншотам и сигнал ротации `rotate chat`).
- [docs/AGENT-PROMPT.txt](docs/AGENT-PROMPT.txt) — готовый промпт для запуска задачи у агента с подключённым MCP `otter2api`.
- [.agents/skills/otter2api/SKILL.md](.agents/skills/otter2api/SKILL.md) — навык `otter2api` для Antigravity и Codex (`Install.cmd` ставит его автоматически в `~/.gemini/config/skills/otter2api`, `~/.agents/skills/otter2api` и `~/.codex/skills/otter2api`; если в отдельном проекте лежит локальная копия `.agents/skills/otter2api/SKILL.md`, обновите её до v0.7.0). В v0.7.0 параметры `google_docs` и `drive_files` удалены — для любых вложений используйте `files` (а в CLI `npm run ask` — относительные или абсолютные пути в `--file`).

## Первое задание

> Передай в Otter через `otter_submit` фрагмент кода и попроси найти ошибки в обработке таймаутов. Дождись `ready_for_review` через `otter_status` и проверь замечания по исходникам.

| Инструмент | Когда использовать |
| --- | --- |
| `otter_submit` | Поставить задачу в очередь и получить `job_id`. До 4 разных чатов выполняются параллельно, раньше запускается то, что раньше поставлено (следующий ход диалога не обгоняется новыми темами; если один агент уже занял 2 слота, вперёд пропускается другой агент). Внутри одного `conversation_key` (формат `агент:проект-тема`, например `codex:my-project-auth`) ходы идут строго по очереди. Повтор того же текста в тот же `conversation_key`, пока первый ещё не завершён, возвращает прежнее задание (`deduplicated: true`). |
| `otter_status` | Прочитать тот же `job_id` (пока в очереди — видна позиция `queue_position` и `blocking_job_id`, при `ready_for_review` доступны `result.answer`, ссылка на чат и `phase: completed`). Поле `next_action` подсказывает следующий шаг: `wait`, `review`, `fetch_thread`, `resubmit_safe`, `rotate_chat`, `check_history`. |
| `otter_fetch_thread` | Прочитать ответ в существующем чате (передавать только `job_id` или `thread_uuid`; в ответе возвращается `scope`: `"matched_job_turn"` или `"latest_in_thread"`). Работает параллельно с активной генерацией без ошибки `browser_busy`. Если задание не было отправлено (`otter_not_submitted`), чтение отказывает вместо возврата чужого ответа. |
| `otter_ask` | Задать короткий синхронный вопрос в отдельном чате. |

Для нового задания используйте новый `request_id`. Повтор с тем же идентификатором и входными данными возвращает прежнее задание. Без `conversation_key` создаётся отдельный чат Work.

**Автоматическое восстановление (v0.8).** Если ход уже отправлен в Otter, но браузер перестал его отслеживать (`otter_timeout`, `otter_idle_timeout`, обрыв расширения, перезапуск шлюза), задание не падает: оно остаётся в `status: running` с `phase: recovering`, а шлюз сам перечитывает именно этот ход из чата Otter по идентификатору сообщения (через 30 с, 1, 2, 4, затем каждые 5 минут, до 45 минут). Следующие ходы того же `conversation_key` ждут, чтобы не попасть в чат, где Otter ещё пишет ответ. Готовый ответ приходит как `ready_for_review` с `recovered: true`; повторно отправлять задание не нужно. Если чат занят (`otter_thread_busy`), неотправленный ход сам возвращается в начало своей очереди через минуту (до 5 раз).

Короткие материалы передавайте в `context`, скриншоты или большие диффы/файлы — в массиве `files` (абсолютные пути к локальным файлам: до **10** штук на сообщение и не более **~10 файлов суммарно на один чат Otter по всем ходам**, после чего ротируйте `conversation_key` на `-r2`; до **25 МБ** на файл и **100 МБ** суммарно; поддерживаются `png`, `jpg`, `jpeg`, `webp`, `pdf`, `docx`, `pptx`, `xlsx`, `csv`, `txt`, `md` — при необходимости список разрешённых директорий ограничивается переменной среды `OTTER2API_UPLOAD_ROOTS`, а в CLI доступна команда `npm.cmd run ask -- "Вопрос" --file "путь"`). Параметры `effort` и `reasoning_effort` передавать не нужно (максимальное усилие выставляется расширением автоматически, а схема MCP отклоняет лишние поля). На Windows POSIX-режимы `0o600`/`0o700` не ограничивают NTFS ACL, поэтому устанавливайте Otter2API внутри профиля пользователя; формат записей задач v0.6/v0.7 с `attachments`/`uploading_files` не читается старой версией v0.5 при откате, а при откате на v0.6 существующие задачи совместимы. Текстовая часть (`prompt` + `context`) ограничена 10 000 единицами UTF‑16.

## Если что-то не работает

| Что видно | Что проверить |
| --- | --- |
| `browser_offline` | Запущен ли `Start.cmd` с открытым браузером или `Start-Headless.cmd`. Проверь, что не запущены два профиля с расширением одновременно. |
| `browser_upgrade_required` или `incompatible_queued_jobs` в `/health` | Повтори `Install.cmd` и перезагрузи карточку расширения в `chrome://extensions` или перезапусти `Start-Headless.cmd`. Задания очереди, которые устаревшее расширение выполнить не может, не падают, а ждут обновления (до 1 часа). |
| `EADDRINUSE` / gateway could not start | Закрой ранее запущенное окно `Start.cmd` или `Start-Headless.cmd` и запусти нужный режим заново. |
| `Another Otter2API worker is connected` | Отключи распакованное расширение в обычном браузере (`chrome://extensions`) или закрой второе окно headless-режима. |
| `browser profile is already open` | Закрой открытое окно входа Otter или останови уже запущенный процесс `Start-Headless.cmd`. |
| `otter_login` или `otter_work_unavailable` | В обычном браузере войди в Otter и проверь режим Work; в headless-режиме запусти `.\Start-Headless.cmd -Login`. |
| `otter_thread_empty` | Otter показал экран нового чата по старой ссылке. Проверь аккаунт и доступ к истории. |
| `otter_unavailable` / `otter_not_submitted` | Вкладка чата не загрузилась до отправки — сообщение **не отправлялось**, можно безопасно повторить новое задание. |
| `otter_network_error` | Браузер не смог достучаться до `otter.ai` (упал VPN, интернет или системный прокси Windows). Проверь сеть/VPN и параметры прокси в Windows и повтори задание. |
| `otter_thread_generating` / `otter_thread_busy` | Otter ещё генерирует ответ в этом чате. Проверь `otter_fetch_thread` чуть позже вместо повторного `otter_submit`. |
| `otter_remote_error` | Сам Otter завершил ход с ошибкой (`is_error`). Открой чат по ссылке или отправь задание заново. |
| `phase: recovering` | Ход отправлен, шлюз сам дочитывает ответ. Продолжай `otter_status`, не отправляй задание заново. Так же шлюз поступает, если пойманный ответ относится к другому сообщению чата (`reason: query_uuid_mismatch`): чужой ответ заданию не возвращается. |
| `otter_read_lost` без `submitted: true` | Скрипт на странице оборвался (например, `frame_removed`), и неизвестно, ушёл ли промпт. Открой чат и проверь историю (`next_action: check_history`), прежде чем отправлять заново. |
| `requeues` в статусе задания | Шлюз сам вернул неотправленное задание в очередь: чат был занят или не прогрузился, браузер подтвердил `sent: false` при кратковременном сбое (до 2 повторов через 30 с) или выдача на паузе. Переотправлять не нужно. |
| `/health` показывает `dispatch_paused: true` | За 2 минуты было 3 сбоя браузера до отправки у разных заданий (`otter_work_unavailable`, `otter_unavailable`, `otter_network_error`, `otter_interface`, `otter_classic_shell`, `otter_login`) — чаще всего упал VPN или вход в Otter. Шлюз приостанавливает выдачу на 1, 2, затем 5 минут (`resume_at`), задания, для которых браузер подтвердил `sent: false`, ждут в очереди (`requeues`), потом идёт одно пробное задание; первая успешная отправка снимает паузу. Проверь VPN и вход; переотправлять задания не нужно. |
| `otter_timeout` или `otter_idle_timeout` | С v0.8 такие ходы сначала восстанавливаются автоматически; ошибка остаётся, только если за 45 минут ответ не нашёлся или у хода нет идентификатора сообщения. Тогда следуй `next_action` (`fetch_thread` — открой чат или прочитай его через `otter_fetch_thread`). Текст больше ~300 КБ в одном задании часто не укладывается в 15 минут — дели дифф на несколько заданий. |
| `otter_work_unavailable` | Страница Otter открылась, но режим Work не выбрался (нет кнопки AI Chat, остался классический чат или нет переключателя Work). Чаще всего это нестабильная сеть/VPN в момент загрузки страницы или истёкший вход. Сообщение не отправлялось — повтори задание; если повторяется, проверь VPN и вход в Otter. |
| `otter_upload_failed` | Уникальные ли имена у файлов (`basename`), не превышен ли кумулятивный лимит **~10 файлов на один чат Otter** (ротируй `conversation_key` на `-r2`; в этом случае `error.reason = upload_partial_limit` и `next_action = rotate_chat`) и размер вложений. |
| `invalid_request` или `otter_prompt_too_long` | Проверь lowercase-формат `conversation_key` (`agent:project`), отсутствие лишних полей (`effort`/`reasoning_effort`) и валидность локальных путей в `files`; длинный текст вынеси в `.md`/`.txt` файл и передай через `files`. |

## Для разработки

- `src/mcp.mjs` связывает MCP-клиент со шлюзом на `127.0.0.1:17865`.
- `src/gateway.mjs` принимает запросы и передаёт их расширению. `src/jobs.mjs` хранит очередь, результаты и привязки к чатам.
- Повреждённая или более новая по формату запись задания не останавливает шлюз: она переименовывается в `*.json.quarantine`, а число таких записей видно в `/health` (`quarantined_records`). Формат записей v0.8 (`recovering`, `error.reason`) не читается версиями до 0.8, поэтому для отката используйте 0.8.0 или новее.
- `src/setup.mjs` генерирует ключи и собирает `.runtime/extension` и `.runtime/headless-extension`. `src/browser.mjs` запускает вход и headless Chromium через `playwright-core`.
- `extension/worker.js` управляет вкладками. `extension/otter.js` выбирает Work, вводит задание и считывает готовый ответ.
- `npm.cmd test` запускает тесты. `npm.cmd audit --omit=dev` проверяет зависимости.

Шлюз слушает только локальный адрес. Команда `setup` создаёт ключи подключения для этой установки, а очередь, профиль и результаты хранятся в `.runtime`. Эта папка исключена из Git. В Otter передаются текст задания, явно переданный контекст и локальные файлы из `files`.

Otter2API — независимый проект. Он использует веб-интерфейс Otter Work, поэтому доступ к функциям зависит от аккаунта и изменений на сайте.
