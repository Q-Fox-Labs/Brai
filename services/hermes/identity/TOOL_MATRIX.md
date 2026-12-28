# Инструменты Hermes и права ролей

Таблица фиксирует поставляемые имена и разрешения. Фактическое наличие зависит от включённых компонентов и зарегистрированного каталога: разрешение не включает выключенный сервис. Каждая операция сохраняет проверку владельца и области данных. Creator наследует продуктовые права admin, без новых полномочий ОС.

У MCP-имён в native Hermes есть префикс `mcp__brai__`. В столбцах «Да» означает разрешение политики; handler выполняется только после актуальной проверки Auth. Неизвестная роль запрещена. Имя без зарегистрированного handler не исполняется; guest дополнительно ограничен точным списком `tool-policy.json`. При отказе Auth каталог и dispatch не расширяются. Общий executor и direct API проверяют фактическое имя до inline-обработчика и пользовательских hooks; одного guard в Registry недостаточно. Автоматическое исправление неизвестных имён для guest отключено: запрещённое имя не заменяется похожим разрешённым.

## Продуктовый MCP-каталог

Источники: `catalog.mjs`, `runtime.mjs`, `files/metadata.mjs`, `planning-read.mjs`, `identity/control.mjs` и `tool-policy.json`. `publish_file`/`fetch_file` исключены из remote Control и добавляются личным клиентом ниже.
В личном Telegram-профиле прямой вызов `local_ai_invoke_transcribe` закрыт. Для распознавания используй операции Transcription. Строки `game_core_*` относятся к общему каталогу. В личном профиле Telegram Game Core отключён.

Возможности справочной доступны при подключённом пакете. Bug Hunt проверяет владельца наблюдения и доступ к результату. Для Timeline и Дневника нужна привязка владельца к личному профилю. В групповом ходе личные записи недоступны.

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `alerts_get` | Да | Да | Да | Нет |
| `alerts_list` | Да | Да | Да | Нет |
| `alerts_read` | Да | Да | Да | Нет |
| `alerts_read_all` | Да | Да | Да | Нет |
| `alerts_summary` | Да | Да | Да | Нет |
| `bug_hunt_enrichment` | Да | Да | Да | Нет |
| `bug_hunt_get` | Да | Да | Да | Нет |
| `bug_hunt_groups_get` | Да | Да | Да | Нет |
| `bug_hunt_groups_list` | Да | Да | Да | Нет |
| `bug_hunt_help` | Да | Да | Да | Да |
| `bug_hunt_list` | Да | Да | Да | Нет |
| `bug_hunt_report` | Да | Да | Да | Да |
| `bug_hunt_search` | Да | Да | Да | Нет |
| `bug_hunt_similar` | Да | Да | Да | Нет |
| `bug_hunt_verification_evidence` | Да | Да | Да | Нет |
| `bug_hunt_verification_get` | Да | Да | Да | Нет |
| `bug_hunt_verification_list` | Да | Да | Да | Нет |
| `bug_hunt_verification_run` | Да | Да | Да | Нет |
| `capabilities_list` | Да | Да | Да | Да |
| `capabilities_read` | Да | Да | Да | Да |
| `capabilities_search` | Да | Да | Да | Да |
| `dialogues_context_ack` | Да | Да | Да | Да |
| `dialogues_exchange` | Да | Да | Да | Да |
| `diary_create_text` | Да | Да | Да | Нет |
| `diary_get` | Да | Да | Да | Нет |
| `diary_list` | Да | Да | Да | Нет |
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
| `local_ai_invoke_transcribe` | Вне личного профиля | Вне личного профиля | Вне личного профиля | Нет |
| `local_ai_models_configure` | Да | Да | Нет | Нет |
| `local_ai_models_get` | Да | Да | Да | Нет |
| `local_ai_models_install` | Да | Да | Нет | Нет |
| `local_ai_models_list` | Да | Да | Да | Нет |
| `local_ai_models_load` | Да | Да | Нет | Нет |
| `local_ai_models_remove` | Да | Да | Нет | Нет |
| `local_ai_models_unload` | Да | Да | Нет | Нет |
| `local_ai_operations_get` | Да | Да | Да | Нет |
| `local_ai_status` | Да | Да | Да | Нет |
| `timeline_get` | Да | Да | Да | Нет |
| `timeline_record` | Да | Да | Да | Нет |
| `timeline_search` | Да | Да | Да | Нет |
| `timeline_search_time` | Да | Да | Да | Нет |
| `timeline_turn` | Да | Да | Да | Нет |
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
| `brai_dev_release` | DEV | DEV | Нет | Нет |
| `brai_development_start` | DEV, личное поручение | Нет | Нет | Нет |
| `brai_login` | Код | Код для веб-раздела хранилища | Отказ по роли | Нет |
| `brai_telegram_access` | Личный чат | Личный чат | Нет | Нет |
| `brai_telegram_accounts` | Да | Да | Да | Нет |
| `brai_telegram_link_account` | Да | Да | Да | Нет |
| `brai_telegram_unlink_account` | Да | Да | Да | Нет |
| `notification_preferences` | Личный чат | Личный чат | Личный чат | Нет |
| `telegram_rename_current_topic` | Текущая тема | Текущая тема | Текущая тема | Текущая тема |
| `publish_file` | Да | Да | Да | Нет |
| `fetch_file` | Да | Да | Да | Да |
| `create_document_file` | Да | Да | Да | Да, ограниченный DOCX |
| `create_spreadsheet_file` | Да | Да | Да | Да, ограниченный XLSX |
| `create_text_file` | Да | Да | Да | Да |
| `read_text_file` | Да | Да | Да | Да |

Чтобы получить все заявки, вызови `brai_telegram_access` с `action="applications"` без `cursor`. Если `nextCursor` содержит непустую строку, передай её в `cursor` следующего вызова с тем же действием. Продолжай даже после пустой страницы. При `nextCursor=null` список закончен. Вызов требует действующей привязки и полномочий в личном ходе. Выбор анкеты для решения выполняется отдельно от чтения.

## Инструменты личных проектов в DEV и RELEASE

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

В DEV и RELEASE с изоляцией проектов `broker.py` исключает инструменты из `projectWorkerDenied` как при выдаче каталога, так и при вызове. В таблице их доступ в других конфигурациях обозначен «Без изоляции проектов». Для пользовательского кода в изолированном профиле используй `personal_project`. Отсутствие настроенного исполнителя проектов не открывает произвольный запуск в личном процессе.

Таблица охватывает инструменты Telegram в закреплённой версии Hermes `a6a705983d77be85fa50121eb5f7768f4f6c321d` (`tools/toolsets.py`), личную память MemOS и дополнительный набор `kanban`. Точный состав зависит от подключённых наборов, исполнителей и настроек профиля.

Для creator, admin и user доступен зарегистрированный native-каталог. Перед каждым вызовом проверяются роль и поколение доступа. Для guest доступны только имена из `guestNative` в `tool-policy.json`. Они разрешают операции MemOS, поиск `web_search`, ограниченные действия в публичном браузере, генерацию изображений и синтез речи. Терминал, исполнение кода, произвольные пути к файлам, расписания, навыки и помощники недоступны гостю, в том числе при прямом вызове. Приглашение, `USER.md`, `SOUL.md` и личные настройки не расширяют этот список.

| Имя | creator | admin | user | guest |
| --- | --- | --- | --- | --- |
| `browser_back` | Через browser_exec | Через browser_exec | Через browser_exec | Да, ограниченные аргументы |
| `browser_cdp` | С адресом CDP | С адресом CDP | С адресом CDP | Нет |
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
| `computer_use` | Без изоляции проектов | Без изоляции проектов | Без изоляции проектов | Нет |
| `cronjob_manage` | Да | Да | Да | Нет |
| `delegate_task` | Да | Да | Да | Нет |
| `execute_code` | Без изоляции проектов | Без изоляции проектов | Без изоляции проектов | Нет |
| `image_generate` | Да | Да | Да | Да, ограниченные аргументы |
| `kanban_attach` | При включении | При включении | При включении | Нет |
| `kanban_attach_url` | При включении | При включении | При включении | Нет |
| `kanban_attachments` | При включении | При включении | При включении | Нет |
| `kanban_block` | При включении | При включении | При включении | Нет |
| `kanban_comment` | При включении | При включении | При включении | Нет |
| `kanban_complete` | При включении | При включении | При включении | Нет |
| `kanban_create` | При включении | При включении | При включении | Нет |
| `kanban_heartbeat` | При включении | При включении | При включении | Нет |
| `kanban_link` | При включении | При включении | При включении | Нет |
| `kanban_list` | При включении | При включении | При включении | Нет |
| `kanban_request_changes` | При включении | При включении | При включении | Нет |
| `kanban_request_review` | При включении | При включении | При включении | Нет |
| `kanban_schedule` | При включении | При включении | При включении | Нет |
| `kanban_show` | При включении | При включении | При включении | Нет |
| `kanban_unblock` | При включении | При включении | При включении | Нет |
| `manage_catalog` | Без изоляции проектов | Без изоляции проектов | Без изоляции проектов | Нет |
| `manage_connections` | Без изоляции проектов | Без изоляции проектов | Без изоляции проектов | Нет |
| `memory` | Отключена | Отключена | Отключена | Нет |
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
| `terminal` | По правилам ниже | По правилам ниже | По правилам ниже | Нет |
| `text_to_speech` | Да | Да | Да | Да, ограниченные аргументы |
| `todo_list` | Да | Да | Да | Нет |
| `vision_analyze` | Да | Да | Да | Нет |
| `web_extract` | С провайдером чтения | С провайдером чтения | С провайдером чтения | Нет |
| `web_search` | Да | Да | Да | Да, ограниченные аргументы |
| `write_file` | Да | Да | Да | Нет |

Для личной памяти используй `memos_*`. Файловая память `memory` отключена в поставке. Команды `kanban_*` требуют отдельного подключения набора `kanban` в профиле. Состав команд зависит от роли исполнителя на доске. Для `kanban_schedule` нужен этот набор даже при наличии остальных имён в исходном списке Telegram.

Плагин Codex CLI обеспечивает `web_search`. Для `web_extract` нужен готовый провайдер извлечения текста. Если он не подключён, публичную страницу можно открыть в доступном браузере. В личном браузере применяется `browser_exec`. Для отдельного инструмента `browser_cdp` укажи адрес подключения в настройках браузера. Одного `BU_CDP_URL` для появления этого инструмента недостаточно.

При изоляции проектов в DEV и RELEASE `terminal` запускает установленные программы Python для таблиц, видео YouTube и субтитров, Instagram, контекстных GIF, транскрипции и MemOS. Он получает аргументы программы напрямую. Подключения к внешним сервисам проверяются отдельно. Для фоновой программы навыка `process_manage` поддерживает действия `list`, `poll`, `log`, `wait` и `kill` в исходном разговоре.

Произвольную команду передают через `personal_project`. `cronjob_manage` поддерживает поручение агента с вызовом этого инструмента. Для скрипта или мониторного скрипта из старого задания агент получит сообщение о переносе в проект. При загрузке навыка встроенные команды оболочки остаются текстом.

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
