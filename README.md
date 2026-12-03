# Otter2API

![Otter2API: задания идут от агента через локальный шлюз в Otter Work, ответы возвращаются обратно](docs/bridge.svg)

Локальный шлюз между **Codex**, **Antigravity** и **Otter Work**. Агент отправляет задание через [MCP](https://modelcontextprotocol.io/), расширение выполняет его в уже открытой сессии Otter, а результат возвращается агенту для проверки.

[Установка](#установка) · [Подключение агента](#подключение-агента) · [Пример задания](#первое-задание) · [Если что-то не работает](#если-что-то-не-работает)

## Установка

Нужны [Node.js](https://nodejs.org/) 22.1 или новее, браузер на Chromium 120+ и аккаунт с доступом к [Otter Work](https://help.otter.ai/hc/en-us/articles/19682180167575-Otter-AI-Chat-Overview).

1. Склонируйте репозиторий или выберите **Code → Download ZIP** и распакуйте архив. Откройте PowerShell в папке с `package.json`.

   ```powershell
   npm.cmd ci --ignore-scripts
   npm.cmd run setup
   npm.cmd start
   ```

   Оставьте это окно открытым. На macOS и Linux в этих командах используется `npm`.

2. Откройте [Otter](https://otter.ai/) и войдите в аккаунт. В том же профиле браузера откройте `chrome://extensions`, включите **Режим разработчика** и нажмите **Загрузить распакованное расширение**. Вставьте полный путь к папке `.runtime/extension`, который вывела команда `setup`. [Инструкция Chromium](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#load-unpacked)

3. Во втором окне PowerShell из папки проекта проверьте связь.

   ```powershell
   npm.cmd run ask -- --status
   ```

   Ожидаемые поля — `"browser_connected": true` и `"browser_work_ready": true`. Для сквозного теста выполните `npm.cmd run ask -- "Ответь одним словом OK."`. Он создаст один чат Work.

## Подключение агента

### Codex

Выполните из папки проекта, если установлен Codex CLI.

```powershell
$node = (Get-Command node.exe).Source
$server = (Resolve-Path .\src\mcp.mjs).Path
codex mcp add otter2api -- "$node" "$server"
```

Откройте новый чат Codex. Если используете настройку вручную, добавьте `[mcp_servers.otter2api]` в конфигурацию Codex и укажите абсолютный путь к Node.js в `command`, затем абсолютный путь к `src/mcp.mjs` в массиве `args`.

### Antigravity

В IDE откройте **MCP Servers → Manage MCP Servers → View raw config**. Добавьте запись `otter2api` внутрь существующего объекта `mcpServers`. Ниже полный пример файла для одной записи. Замените пути на свои и обновите список MCP-серверов. [Документация Antigravity](https://antigravity.google/docs/ide-mcp)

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

## Первое задание

> Передай в Otter через `otter_submit` фрагмент кода и попроси найти ошибки в обработке таймаутов. Дождись `ready_for_review` через `otter_status` и проверь замечания по исходникам.

| Инструмент | Когда использовать |
| --- | --- |
| `otter_submit` | Поставить задачу в очередь и получить `job_id`. Для проекта задайте постоянный ключ, например `codex:my-project`. |
| `otter_status` | Проверить тот же `job_id`. При `ready_for_review` доступны `result.answer` и ссылка на чат. |
| `otter_fetch_thread` | Прочитать последний готовый ответ в существующем чате. При восстановлении после таймаута сверяйте ответ с исходным заданием. |
| `otter_ask` | Задать короткий синхронный вопрос в отдельном чате. |

Для нового задания используйте новый `request_id`. Повтор с тем же идентификатором и входными данными возвращает прежнее задание. Без `conversation_key` создаётся отдельный чат Work.

Короткие материалы передавайте в `context`. Для больших материалов укажите ссылки в `google_docs` или `drive_files` и проверьте, что у аккаунта Otter есть к ним доступ. Шлюз принимает до 8 ссылок и 10 000 единиц UTF‑16 на всё сообщение.

## Если что-то не работает

| Что видно | Что проверить |
| --- | --- |
| `browser_offline` | Запущен ли шлюз, открыто ли окно нужного профиля и включено ли расширение из `.runtime/extension`. |
| `browser_upgrade_required` | Повторите `npm.cmd run setup` и перезагрузите карточку расширения в `chrome://extensions`. |
| `otter_login` или `otter_work_unavailable` | Вход в Otter в том же профиле и наличие режима Work на странице нового диалога. |
| `otter_thread_empty` | Otter показал экран нового чата по старой ссылке. Проверьте аккаунт и доступ к истории. |
| `otter_timeout` или `otter_idle_timeout` | Вызовите `otter_fetch_thread` по `job_id` и проверьте историю перед повторной отправкой. |

## Для разработки

- `src/mcp.mjs` связывает MCP-клиент со шлюзом на `127.0.0.1:17865`.
- `src/gateway.mjs` принимает запросы и передаёт их расширению. `src/jobs.mjs` хранит очередь, результаты и привязки к чатам.
- `extension/worker.js` управляет вкладками. `extension/otter.js` выбирает Work, вводит задание и считывает готовый ответ.
- `npm.cmd test` запускает тесты. `npm.cmd audit --omit=dev` проверяет зависимости.

Шлюз слушает только локальный адрес. Команда `setup` создаёт ключи подключения для этой установки, а очередь и результаты хранятся в `.runtime`. Эта папка исключена из Git. В Otter передаются текст задания, явно переданный контекст и ссылки.

Otter2API — независимый проект. Он использует веб-интерфейс Otter Work, поэтому доступ к функциям зависит от аккаунта и изменений на сайте.
