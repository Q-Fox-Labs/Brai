# Матрица инструментов первого этапа ролей

Таблица фиксирует поставляемые имена и разрешения. Фактическое наличие зависит от включённых компонентов и зарегистрированного каталога: разрешение не включает выключенный сервис. Каждая операция сохраняет проверку владельца и области данных. Creator наследует продуктовые права admin, без новых полномочий ОС.

У MCP-имён в native Hermes есть префикс `mcp__brai__`. В столбцах «Да» означает разрешение политики; handler выполняется только после актуальной проверки Auth. Неизвестная роль запрещена. Имя без зарегистрированного handler не исполняется; guest дополнительно ограничен точным списком `tool-policy.json`. При отказе Auth каталог и dispatch не расширяются. Общий executor и direct API проверяют фактическое имя до inline-обработчика и пользовательских hooks; одного guard в Registry недостаточно. Автоматическое исправление неизвестных имён для guest отключено: запрещённое имя не заменяется похожим разрешённым.

## Продуктовый MCP-каталог

Источники: `catalog.mjs`, `runtime.mjs`, `files/metadata.mjs`, `planning-read.mjs`, `identity/control.mjs` и `tool-policy.json`. `publish_file`/`fetch_file` исключены из remote Control и добавляются личным клиентом ниже.
Личный runtime исключает `local_ai_invoke_transcribe` из каталога и dispatch. В личном профиле распознавание идёт через операции Transcription.

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `alerts_get` | Да | Да | Да | Нет |
| `alerts_list` | Да | Да | Да | Нет |
| `alerts_read` | Да | Да | Да | Нет |
| `alerts_read_all` | Да | Да | Да | Нет |
| `alerts_summary` | Да | Да | Да | Нет |
| `dialogues_context_ack` | Да | Да | Да | Да |
| `dialogues_exchange` | Да | Да | Да | Да |
| `files_get` | Да | Да | Да | Да |
| `files_list` | Да | Да | Да | Да |
| `files_prepare` | Да | Да | Да | Да |
| `game_core_element_activate` | Да | Да | Да | Нет |
| `game_core_element_create` | Да | Да | Да | Нет |
| `game_core_element_reclassify` | Да | Да | Да | Нет |
| `game_core_element_revise` | Да | Да | Да | Нет |
| `game_core_graph_get` | Да | Да | Да | Нет |
| `game_core_move_claim` | Да | Да | Да | Нет |
| `game_core_move_complete` | Да | Да | Да | Нет |
| `game_core_move_create` | Да | Да | Да | Нет |
| `game_core_move_fail` | Да | Да | Да | Нет |
| `game_core_move_link` | Да | Да | Да | Нет |
| `game_core_moves_available` | Да | Да | Да | Нет |
| `game_core_planning_apply` | Да | Да | Да | Нет |
| `game_core_planning_bind` | Да | Да | Да | Нет |
| `game_core_planning_build` | Да | Да | Да | Нет |
| `game_core_planning_expand_repeat` | Да | Да | Да | Нет |
| `game_core_planning_packet` | Да | Да | Да | Нет |
| `game_core_planning_packet_read` | Да | Да | Да | Нет |
| `game_core_request_human_action` | Да | Да | Да | Нет |
| `game_core_result_review_skip` | Да | Да | Да | Нет |
| `game_core_structure_create` | Да | Да | Да | Нет |
| `game_core_timeline_get` | Да | Да | Да | Нет |
| `history_categories_list` | Да | Да | Да | Нет |
| `history_get` | Да | Да | Да | Нет |
| `history_list` | Да | Да | Да | Нет |
| `history_type_get` | Да | Да | Да | Нет |
| `history_types_list` | Да | Да | Да | Нет |
| `local_ai_cancel` | Да | Да | Нет | Нет |
| `local_ai_catalog_search` | Да | Да | Да | Нет |
| `local_ai_invoke_embed` | Да | Да | Да | Нет |
| `local_ai_invoke_synthesize` | Да | Да | Да | Нет |
| `local_ai_invoke_transcribe` | Да | Да | Да | Нет |
| `local_ai_models_configure` | Да | Да | Нет | Нет |
| `local_ai_models_get` | Да | Да | Да | Нет |
| `local_ai_models_install` | Да | Да | Нет | Нет |
| `local_ai_models_list` | Да | Да | Да | Нет |
| `local_ai_models_load` | Да | Да | Нет | Нет |
| `local_ai_models_remove` | Да | Да | Нет | Нет |
| `local_ai_models_unload` | Да | Да | Нет | Нет |
| `local_ai_operations_get` | Да | Да | Да | Нет |
| `local_ai_status` | Да | Да | Да | Нет |
| `timer_command_get` | Да | Да | Да | Нет |
| `timer_delete` | Да | Да | Да | Нет |
| `timer_edit` | Да | Да | Да | Нет |
| `timer_history_get` | Да | Да | Да | Нет |
| `timer_snapshot_get` | Да | Да | Да | Нет |
| `timer_start` | Да | Да | Да | Нет |
| `timer_statistics_get` | Да | Да | Да | Нет |
| `timer_stop` | Да | Да | Да | Нет |
| `transcription_models_list` | Да | Да | Да | Нет |
| `transcription_request_cancel` | Да | Да | Да | Нет |
| `transcription_request_get` | Да | Да | Да | Нет |
| `transcription_request_submit` | Да | Да | Да | Нет |
| `transcription_result_get` | Да | Да | Да | Нет |
| `transcription_settings_get` | Да | Да | Да | Нет |
| `transcription_settings_set` | Да | Да | Нет | Нет |

## Дополнения личного MCP-клиента

Источник: `identity/tool_client.py`. Private файловые порты повторно проверяют UID/owner/Auth; каталог сам по себе не даёт право вызова.

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `brai_development_start` | DEV, личное поручение | Нет | Нет | Нет |
| `brai_login` | Код | Код для веб-раздела хранилища | Отказ по роли | Нет |
| `brai_telegram_link_account` | Да | Да | Да | Нет |
| `brai_telegram_unlink_account` | Да | Да | Да | Нет |
| `publish_file` | Да | Да | Да | Нет |
| `fetch_file` | Да | Да | Да | Да |
| `create_document_file` | Да | Да | Да | Да, ограниченный DOCX |
| `create_spreadsheet_file` | Да | Да | Да | Да, ограниченный XLSX |
| `create_text_file` | Да | Да | Да | Да |
| `read_text_file` | Да | Да | Да | Да |

## Инструменты личных проектов в DEV

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `personal_project` — список, создание, запуск команд и навыков | Свои | Свои | Свои | Нет |
| `project_application` — app.* | Свои | Свои | Свои | Нет |
| `project_application` — compose.* | Свои | Свои | Нет | Нет |
| `project_publication` — публикация, откат и снятие | Свои | Свои | Свои | Нет |
| `storage_usage`, `storage_files`, `storage_delete` | Свои | Свои | Свои | Свои артефакты и очистка сохранённых данных прежней роли |
| `storage_send_project_file` | Свои проекты в личном чате | Свои проекты в личном чате | Свои проекты в личном чате | — |

`personal_project(action="create", project="video")` подготавливает постоянный каталог. Для исполняемого навыка в этом проекте передают `action="run"`, `project="video"`, `argv=["/usr/bin/python3","skills/render.py"]` и новый UUID `requestId`. Один и тот же UUID с теми же аргументами возвращает состояние прежней операции. При ответе `outcome_unknown` агент проверяет результаты в проекте до решения о новом запуске. Порт определяет владельца по UID worker и действующему Auth. Проект хранится отдельно от личной конфигурации Hermes.

## Native Hermes

Ниже перечислен базовый набор Telegram платформы закреплённого движка `a6a705983d77be85fa50121eb5f7768f4f6c321d` (`tools/toolsets.py`) и owner-bound MemOS provider. Это инвентаризация исходников движка, а не подтверждение запущенного экземпляра. Platform/toolset, provider и действующая изоляция могут дополнительно сужать набор. Опциональные desktop/другие каналы и произвольные внешние плагины не являются базовой поставкой Telegram Brai.

Для creator, admin и user доступен зарегистрированный native-каталог. Перед каждым вызовом проверяются роль и поколение доступа. Для guest доступны только имена из `guestNative` в `tool-policy.json`. Они разрешают операции MemOS, поиск `web_search`, ограниченные действия в публичном браузере, генерацию изображений и синтез речи. Терминал, исполнение кода, произвольные пути к файлам, расписания, навыки и помощники недоступны гостю, в том числе при прямом вызове. Приглашение, `USER.md`, `SOUL.md` и личные настройки не расширяют этот список.

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `browser_back` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_cdp` | Да | Да | Да | Нет |
| `browser_click` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_dialog` | Да | Да | Да | Да, ограниченные аргументы |
| `browser_exec` | Да | Да | Да | Нет |
| `browser_get_images` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_navigate` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_press` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_scroll` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_snapshot` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_type` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_vault` | Да | Да | Да | Нет |
| `browser_vision` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `clarify` | Да | Да | Да | Нет |
| `computer_use` | Вне DEV | Вне DEV | Вне DEV | Нет |
| `cronjob_manage` | Да | Да | Да | Нет |
| `delegate_task` | Да | Да | Да | Нет |
| `execute_code` | Вне DEV | Вне DEV | Вне DEV | Нет |
| `image_generate` | Да | Да | Да | Да, ограниченные аргументы |
| `kanban_attach` | Да | Да | Да | Нет |
| `kanban_attach_url` | Да | Да | Да | Нет |
| `kanban_attachments` | Да | Да | Да | Нет |
| `kanban_block` | Да | Да | Да | Нет |
| `kanban_comment` | Да | Да | Да | Нет |
| `kanban_complete` | Да | Да | Да | Нет |
| `kanban_create` | Да | Да | Да | Нет |
| `kanban_heartbeat` | Да | Да | Да | Нет |
| `kanban_link` | Да | Да | Да | Нет |
| `kanban_list` | Да | Да | Да | Нет |
| `kanban_request_changes` | Да | Да | Да | Нет |
| `kanban_request_review` | Да | Да | Да | Нет |
| `kanban_show` | Да | Да | Да | Нет |
| `kanban_unblock` | Да | Да | Да | Нет |
| `manage_connections` | Вне DEV | Вне DEV | Вне DEV | Нет |
| `memory` | Да | Да | Да | Нет |
| `memos_forget` | Да | Да | Да | Да |
| `memos_read` | Да | Да | Да | Да |
| `memos_remember` | Да | Да | Да | Да |
| `memos_replace` | Да | Да | Да | Да |
| `memos_search` | Да | Да | Да | Да |
| `memos_status` | Да | Да | Да | Да |
| `patch` | Да | Да | Да | Нет |
| `process_manage` | Процессы навыка | Процессы навыка | Процессы навыка | Нет |
| `read_file` | Да | Да | Да | Нет |
| `search_files` | Да | Да | Да | Нет |
| `session_search` | Да | Да | Да | Нет |
| `skill_manage` | Да | Да | Да | Нет |
| `skill_view` | Да | Да | Да | Нет |
| `skills_list` | Да | Да | Да | Нет |
| `terminal` | Программы поставки в DEV | Программы поставки в DEV | Программы поставки в DEV | Нет |
| `text_to_speech` | Да | Да | Да | Да, ограниченные аргументы |
| `todo_list` | Да | Да | Да | Нет |
| `vision_analyze` | Да | Да | Да | Нет |
| `web_extract` | Да | Да | Да | Нет |
| `web_search` | Да | Да | Да | Да, ограниченные аргументы |
| `write_file` | Да | Да | Да | Нет |

В DEV `terminal` принимает установленный Python helper для таблиц, видео, транскрипции и MemOS. Он получает аргументы программы напрямую. Произвольную команду передают через `personal_project`. `cronjob_manage` поддерживает поручение агента с вызовом этого инструмента. Скрипт и мониторный скрипт старого задания возвращают сообщение о переносе в проект. Загрузка текста навыка также оставляет inline shell буквальным текстом.

## Служебные границы

Административные просмотры Control требуют creator/admin и аудита до чтения. `identity.get` доступен только доверенному root stdio для обновления профиля; Unix worker его не получает. `permissions.bootstrap` и `native.catalog` дают при подготовке только сведения и каталог. `native.authorize`, фактические data/tool ports и cron требуют active Auth и подходящего применённого поколения.

Гостевой `files.publish` разрешает только точные входные байты с root-owned ingress-квитанцией. Создание нового файла идёт через `files.create-text`, а доставка — по собственному artifactId. Общая публикация произвольного пути запрещена. Ни один из этих служебных портов не добавляет модели shell, ownerId или выбор чужого профиля.

## Виртуальный каталог MCP движка

Native SDK при отложенной выдаче схем использует метаинструменты. Это отдельный слой поверх зарегистрированных MCP-инструментов. Для guest trusted config задаёт `tools.tool_search.enabled: off`: модель получает непосредственно разрешённые `mcp__brai__*` схемы, а общие метаимена ей не выдаются.

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `tool_search` | Да, если включён режим | Да, если включён режим | Да, если включён режим | Нет |
| `tool_describe` | Да, если включён режим | Да, если включён режим | Да, если включён режим | Нет |
| `tool_call` | Да, если включён режим | Да, если включён режим | Да, если включён режим | Нет |

Метаинструменты используют уже подключённые MCP-серверы; права и владелец каждого фактического вызова повторно проверяются соответствующим портом. Источники закреплённого native SDK: `model_tools.py` и `tools/tool_search.py`; настройки роли — `profiles.py`.

Гостевой браузер использует отдельный заблокированный Unix-аккаунт и отдельный
каталог вне HOME worker. Chrome получает только публичный proxy18081: внутренние
адреса, смешанные DNS-ответы и внутренние маршруты model/search/image запрещены.
Поиск `web_search` использует отдельный типизированный Root-порт поиска.
CDP закреплён за личным Chrome; browser_exec, browser_cdp, browser_console,
vault и произвольные сочетания клавиш гостю не выдаются.

Для Hermes 1 адаптер `guest_browser_cdp.py` регистрирует те же десять действий
из `guestNative` в процессе гостя. Он получает адрес соединения только от личного
Chromium. Ссылки на элементы действуют в пределах документа и сеанса последнего
снимка. Для получения изображений адаптер выполняет фиксированный запрос к странице.
Модель не задаёт код, метод CDP, адрес отладчика или путь к снимку. Снимок проходит
через тот же билет, что и в прежнем обработчике. Выбор версии движка остаётся
за установщиком.

`create_document_file({filename,document,requestId})` и
`create_spreadsheet_file({filename,workbook,requestId})` создают DOCX/XLSX
из ограниченного JSON (до1МиБ, 20000ячеек) в Root staging и публикуют точные байты.
Пути, шаблоны, программы и формулы не принимаются. Текстовый writer также
создаёт Markdown/CSV/JSON/HTML как буквальный UTF-8 без исполнения.

`image_generate` принимает только prompt/aspect_ratio;
`text_to_speech` — text до900символов, speed и instructions без output_path.
Результат генератора/снимок браузера передаётся через одноразовый Root-билет
на фиксированный файл и затем Artifacts. Билет ограничивает путь, владельца,
поколение и снимок байтов; он не является аттестацией происхождения против
скомпрометированного worker. Общая публикация произвольного пути гостю закрыта.
