# Контракт сервиса transcription

Владелец границы — `services/transcription`. Сервис включает четыре независимо запускаемые программы. [JSON Schema Draft-07](schemas/messages.schema.json) — единственный источник DTO; [карта методов](contracts/methods.json) связывает метод с парой `[params,result]`. [Registry](contracts/index.mjs) проверяет DTO без преобразования и без выдачи подробностей невалидного payload. Все прикладные объекты закрыты. Проверка схем не подтверждает соответствие работающих программ.

## Программы и путь данных

| Программа | Ответственность и связи |
| --- | --- |
| Coordinator | Проверяет trusted principal и вход; читает каталог/проверяет артефакт через owner API; выбирает модель; вызывает helper и исполнителя; отправляет факты history; держит оперативный результат. Внешние технологии подключаются адаптерами в сборке. |
| Helper | Единственный владелец PostgreSQL метаданных: настройки, запросы, попытки, revision/fence/lease и outbox истории. Не вызывает NATS и не получает текст/сегменты. |
| Local executor | Одна команда `execute` через опубликованный [owner local-ai](../local-ai/CONTRACT.md); не выбирает модель или замену. |
| External executor | Вызывает закрытый порт Providers для `groq_first`. Без выделенного подключения сообщает `EXTERNAL_ROUTE_UNAVAILABLE`. |

Клиент → coordinator → helper admission → fenced dispatch intent → local executor → local-ai. Ответ executor содержит текст только в памяти coordinator; helper атомарно получает terminal metadata и состояние буфера. Coordinator доставляет helper outbox через [owner history](../history/CONTRACT.md). В режиме `groq_first` перед локальным исполнителем вызывается внешний. Подтверждённый отказ Local AI принять распознавание допускает повторный допуск той же попытки до её исходного дедлайна.

Coordinator проверяет владельца и `ready` через [owner artifacts](../artifacts/CONTRACT.md); executor получает ID артефакта, а не URL, путь или байты. Готовность артефакта не гарантирует удержание его байтов до invoke. Собственная БД, outbox, история, логи и долговечные очереди не содержат аудио, текста или сегментов. Public NATS передаёт только небольшие метаданные. Private owner local-ai Core NATS reply может эфемерно вернуть текст/сегменты: executor передаёт их по stdio в volatile-буфер coordinator. Этот reply не помещается в JetStream, долговечную очередь, outbox или историю. Только HTTP/MCP `result.get` выдаёт текст владельцу, пока жив ограниченный оперативный буфер.

## Доступ, настройки и выбор модели

Principal задаёт проверенный транспорт/сессия или доверенное сопоставление caller в конфигурации runtime. Клиент не задаёт owner, scope, permissions, snapshot или selected model. Trusted owner/scope — ограниченные opaque ID; свободный текст запрещён. Helper доступен coordinator через доверенный локальный канал. Обычные операции требуют `transcription:use`; `settings.set` отдельно требует `transcription:settings:write`.

`PublicSubmitParams` требует UUID `clientIdempotencyKey`, UUID `audioArtifactId`, `requestedModel` и `deadlineAt`; два последних поля допускают `null`. Requested model — `{route,selection,modelId?}`: local требует modelId; external допускает отсутствие modelId и возвращает `EXTERNAL_ROUTE_UNAVAILABLE`. `selection:required` требует указанную модель; `preferred` не разрешает скрытую замену. Только явный маршрут `groq_first` разрешает Groq и требует modelId локального резерва. Для остальных маршрутов внешний вызов закрыт. Язык, произвольные параметры, bytes, URL и errorMessage не входят в DTO.

Coordinator сверяет modelId с фактическим каталогом и до admission фиксирует полный выбранный `{modelId,revision,profileId}`. Для исполнения selector должен быть поддержан и установлен; `ready:false` не исключает admission, поскольку owner local-ai `invoke.transcribe` через lifecycle при необходимости загружает установленную модель. `models.list` сохраняет фактическое значение `ready`. Для недоступной требуемой/default локальной модели admission допускает selectedModel:null при проверенном артефакте и актуальном frozen snapshot. Это устойчивый отказ с историей: coordinator выполняет fenced start/finish failed с MODEL_UNAVAILABLE без invoke, без отложенного выбора или фиктивного selector. Сам null не означает MODEL_MISMATCH. Selector допускает канонические `/`, `:`, `.`, `_`, `@`, `+`, `-`, но не свободный текст; безопасный синтаксис не заменяет точную проверку каталога. Requested reference, selected selector и actual selector сохраняются отдельно. Snapshot неизменяем: полный default selector/null, settings, version и SHA-256. Для локального ответа при non-null выбранном selector `actualModel` должен совпадать с ним; иначе `MODEL_MISMATCH`, без принятия текста другой модели.

`models.list` использует опубликованные owner `models.list/get` через явный адаптер coordinator; возвращает только selector и declared `supported/installed/ready`. Наличие ready не доказывает успешный invoke. Неподдержанные owner карточки без полного profile не выдаются как исполняемые selector. Недоступная зависимость даёт typed `MODEL_CATALOG_UNAVAILABLE`/`DEPENDENCY_UNAVAILABLE`, не фиктивный успешный пустой каталог. `externalItems:[]`, `externalAvailable:false`. Состояние `unverified` честно обозначает отсутствие проверки runtime.

Helper связывает `clientIdempotencyKey` с trusted owner/scope и SHA-256 нормализованного клиентского input. Canonical input — объект `{audioArtifactId,requestedModel,deadlineAt}`: UUID артефакта переводится в lowercase; requestedModel сохраняется как закрытое значение без смены регистра modelId; deadlineAt сохраняется точной валидной строкой или null без разбора через Date, округления и усечения. Ключ и principal в хеш не входят; verified artifact facts, selected model и policy также исключены. Канонизация рекурсивно сортирует ASCII-ключи объектов лексикографически, сохраняет порядок массивов и сериализует компактным `JSON.stringify`; SHA-256 считается по UTF-8 байтам, результат — lowercase hex. `clientIdempotencyKey` отдельно нормализуется как lowercase UUID. Snapshot hash отдельно вычисляется от `{version:settings.policyVersion,defaultLocalModel,externalEnabled,allowReplacement:false}` тем же алгоритмом, без поля `sha256` внутри входа.

`request.lookup` — read-only операция по trusted owner/scope, ключу и ожидаемому нормализованному hash. Она вызывается до чтения artifacts, каталога и текущих settings: при совпадении возвращает прежний RequestRecord, при отсутствии — `{request:null}`, при том же ключе и другом hash — `IDEMPOTENCY_CONFLICT`. Helper повторяет ту же проверку атомарно внутри `request.accept` до проверки новых artifact/model/policy facts, поэтому параллельные lookup/admission не допускают регистрации изменившегося запроса. Повтор с тем же input возвращает сохранённые факты и snapshot, даже если внешние зависимости или policy изменились. Fake artifact, selected model или policy запрещено использовать для решения о повторе. Новая вычислительная попытка после потери требует нового явного запроса и ключа.

## Выполнение, lease и восстановление

Вычисление: `accepted → dispatching → running → succeeded | failed | outcome_unknown | cancelled`. Наличие/выдача текста независимо: `not_ready | available | delivery_unknown | lost | expired`. Helper использует revision CAS и проверяет requestId/attemptId/claimToken/fenceGeneration; поздний или устаревший ответ не меняет активную попытку.

`request.claim` возвращает весь RequestRecord с owner, артефактом, deadline, выбранной моделью и полным snapshot, а также token, fence, revision и expiry. `request.renew` обязателен для законного долгого execute; долгий invoke не блокирует renew/cancel/control RPC. Время и lease определяет БД helper, caller не присылает arbitrary now. Renew использует текущую revision, новую revision передают последующим CAS.

Перед фактическим invoke `attempt.start` устойчиво фиксирует dispatch intent. Только свежий успешный ответ `created:true` разрешает отправить **одну** команду. Повтор start, stale CAS, прочитанная запись intent или повторный receipt не разрешают отправку. Отдельное исключение действует для явного ответа Local AI `BUSY` (`OVERLOADED`) до начала распознавания: координатор сохраняет attempt и lease, ждёт между обращениями по действующему интервалу продления и передаёт тот же operationId. Дедлайн не продлевается. Остальные ошибки и потерянный ответ в этот путь не попадают. Потерянный ответ start оставляет dispatch неоднозначным: coordinator не повторяет compute. attempt.start может зафиксировать fresh intent при уже истёкшем deadline. Если deadline истёк до invoke после зафиксированного dispatch intent, coordinator не вызывает модель, а завершает attempt как failed с `DEADLINE_EXCEEDED`; он не оставляет accepted request и резерв навсегда и не выдаёт deadline за отмену. Разрыв/timeout после возможной отправки и просроченный lease dispatching/running дают `outcome_unknown`. Автоматический invoke, новая попытка и замена запрещены. До dispatch допускается повторное получение accepted работы только при доказанном отсутствии intent.

`attempt.finish` одной транзакцией фиксирует terminal request/attempt metadata, resultState/resultExpiresAt/bufferOwnerInstanceId и заполняет зарезервированный terminal history slot. Outcome `succeeded` допустим только когда coordinator уже удерживает конечный TTL буфер; исходная выдача ставит `available` или `delivery_unknown`. Потеря/истечение буфера после этого переводит resultState в `lost`/`expired`; `result.setState` не воскрешает эти состояния и отклоняет `delivery_unknown` с `STATE_CONFLICT`, если DB TTL уже истёк. При потерянном ответе finish coordinator читает metadata и не повторяет invoke. `recovery.run` получает coordinatorInstanceId; startup единственного coordinator помечает результат другого экземпляра `lost`, сохраняя computed metadata. Recovery по времени БД переводит expired leases в unknown, результаты по TTL — в expired; прежние metadata не запускают модель заново.

До dispatch cancel отзывает claim, атомарно завершает request/history и возвращает `accepted:true,stopConfirmed:true`. In-flight cancel нынешнего выпуска отвечает `false/false`: не переводит running/dispatching в cancelled, не отбрасывает корректный активный ответ и не обещает остановку local-ai. Timeout сам по себе не является подтверждённой отменой.

HTTP завершение и RPC response не доказывают получения текста клиентом. Пока буфер жив, повторное чтение разрешено без compute, в том числе после неизвестной доставки. После потери/TTL возвращается typed result state. Неизвестная доставка не означает неизвестный исход вычисления. Текст не усекается для соблюдения лимита.

## Метаданные, ресурсы и история

RequestRecord сохраняет проверенные mimeType/sizeBytes и `audioDurationSeconds:null`, пока source duration неизвестна. `durationMs` — время обработки, не длина исходного аудио; его нельзя выводить из segments. Неизвестные usage/cost/duration равны `null`, а не нулю. Известная стоимость — точная неотрицательная decimal string с валютой. Local-ai не выдаёт usage/cost: local executor возвращает оба `null`. Helper сохраняет известные usage/cost в DTO и метаданных независимо от route; неизвестное остаётся null.

Конфигурация выпуска обязательно задаёт конечные execute concurrency, число ожидающих результатов, совокупные bytes буфера, bytes одного ответа, TTL, capacity pending history + reserves, claim lease/control timeout и bytes строки RPC/HTTP/NATS. Лимит строки проверяется до newline/JSON parse. Oversized batch не запускает handlers; корректные non-notification вызовы получают OVERLOADED с прежним id, невалидные — стандартную ошибку, notifications остаются без ответа. Если ограниченный response не помещается, канал закрывается без усечения; caller сохраняет неизвестный исход. Control RPC имеют отдельный резерв, поэтому долгий execute не блокирует renew/cancel. Переполнение возвращает typed `INPUT_TOO_LARGE`, `RESULT_TOO_LARGE` или `OVERLOADED`; текст не усекается и новый invoke не начинается. Сервис не вводит собственного ограничения длительности аудио; реальные ограничения выбранного owner runtime возвращаются как явная ошибка.

Admission атомарно записывает accepted event и резерв terminal slot с заранее назначенным ID; оба учитываются в capacity. Заполненный outbox отклоняет admission до регистрации/вычисления. `settings.set` также атомарно меняет настройки и резервирует событие; нехватка места не допускает частичной записи. Terminal slot заполняется успехом, отказом, unknown или отменой, не вытесняется accepted событием.

History envelope ссылается `allOf` на канонический owner `appendRequest`; локальный закрытый `HistoryFact` сужает data и исключает текст/произвольное сообщение. Accepted/dispatching/running имеют `outcome:null`; terminal/cancel — фактический enum outcome. Settings fact содержит phase/version/hash и допускает requestId:null без фиктивного UUID. Актуальные типы history: execute `1201`, cancel `1202`, configure `1301`. Source задаёт доверенный subject `brai.history.v1.append.transcription`; scope/request owner и actor проходят trusted mapping.

`history.claim` возвращает стабильный delivery ID и lease token. Ack/fail требуют актуальный token; stale подтверждение отклоняется. Coordinator повторяет delivery с прежними source/id/DTO; постоянный отказ остаётся учтённым и влияет на backlog/readiness. `HISTORY_DELIVERY_FAILED` означает временный отказ или неизвестный исход append истории: событие остаётся pending и повторяется с прежними source/id/DTO. `HISTORY_REJECTED` означает постоянный owner-отказ; событие остаётся failed, учтено в backlog и ухудшает готовность. Эти коды описывают доставку метаданных, не исход вычисления. Ошибка истории не запускает compute. History append/commit подтверждает сохранение факта владельцем, не доставку текста пользователю.

## Машинные интерфейсы и ошибки

| Граница | Описание |
| --- | --- |
| Helper RPC | [helper.openrpc.json](contracts/helper.openrpc.json): health, settings.get/set, request.accept/lookup/get/cancel/claim/renew, attempt.start/markRunning/finish, result.setState, recovery.run, history.claim/ack/fail, alerts.claim/ack/fail/observe. |
| Local/external RPC | [local.openrpc.json](contracts/local.openrpc.json), [external.openrpc.json](contracts/external.openrpc.json): execute, health, cancel. |
| Public NATS | [asyncapi.json](contracts/asyncapi.json): шесть `brai.transcription.v1.*` subjects request.submit/get/cancel, models.list, settings.get/set; result/text subject отсутствует. |
| HTTP | [http.openapi.json](contracts/http.openapi.json): семь POST `/v1/transcription/{method}`, включая dotted `/v1/transcription/result.get`. |
| MCP | [mcp.json](contracts/mcp.json): семь `transcription_request_submit/get/cancel`, `transcription_models_list`, `transcription_settings_get/set`, `transcription_result_get`. |

RPC — JSON-RPC 2.0, UTF-8 stdio NDJSON; только RPC в stdout, безопасная диагностика в stderr. Именованные закрытые params, batch, notifications без ответов, совпадающий id, result/error взаимоисключаются. Parse error `-32700`, Invalid Request `-32600`, Method not found `-32601`, Invalid params `-32602`, Internal error `-32603`; неопределимый id равен null. Прикладная ошибка `-32000` с generic message и закрытым `ErrorResponse` в data. Raw handler exception нормализуется в фиксированную `-32603` без деталей. Транспорт не выводит payload, AJV errors или соседние exception messages. Удалённые `-32603` и `-32000` для операции с побочным эффектом консервативно оставляют исход неизвестным: handler мог уже изменить состояние. Доказанный pre-handler отказ стандартной проверки или гарантированный capacity rejection означает known rejected. Прикладная ошибка никогда не разрешает повтор вычисления. JSON-RPC id сопоставляет ответ и не обеспечивает идемпотентность compute.

NATS Services имеет имя/queue group `brai_transcription`, версию и instance ID, PING/INFO/STATS. Успех — прямой DTO. Ошибка — закрытый `{errorCode}` и оба заголовка `Nats-Service-Error` (safe code), `Nats-Service-Error-Code` (числовой статус). PING не означает готовность всех зависимостей. Ни один adapter не логирует request/result payload. HTTP выдача текста содержит `Cache-Control: no-store`. HTTP/MCP используют те же public DTO; HTTP ошибка содержит ErrorResponse, статус 400/401/403/404/409/413/429/503/504/500 по причине. `DEADLINE_EXCEEDED` возвращается как 504; `HISTORY_DELIVERY_FAILED`, если выходит на публичную границу, — как 503. HTTP deadline не доказывает отмену или отсутствие побочного эффекта. MCP tools/list получает разрешённые owner schema refs, tools/call возвращает structured DTO; tool error не раскрывает сырой exception. Обычный transcript текст не помещается в NATS ошибку или history.

## Local-ai mapping и ограничения проверки

При настроенном Local AI координатор до запуска отклоняет `TRANSCRIPTION_LOCAL_AI_HOP_TIMEOUT_MS`, меньший `TRANSCRIPTION_DEFAULT_EXECUTION_TIMEOUT_MS`: транспорт не должен прекращать ожидание ещё действующего вычисления. Оператор согласует общий срок с допуском Local AI, включая холодную загрузку, вычисление и доставку ответа. HTTP submit/status остаются короткими асинхронными операциями.

Local executor получает service requestId и уникальный operationId = attemptId. На owner `invoke.transcribe` requestId сохраняет service requestId, а operationId равен attemptId; эти идентификаторы обязаны различаться. Adapter отклоняет совпадающие ID до вызова owner, проверяет оба owner response ID и selector, затем возвращает прежние service requestId и attempt operationId. Один operationId обозначает одну попытку без повторного вычисления. Переданный deadlineAt не переписывается и должен укладываться в явно настроенный предел owner; hop timeout отдельно ограничивает ожидание транспорта. Owner transcribe response `model` становится actualModel, segments и processing durationMs передаются как есть; usage/cost остаются null. Cancel нынешнего выпуска не вызывает owner cancel, всегда false/false; owner `cancellation_requested` не доказывает остановку. Исполнитель не читает/меняет settings, БД, каталог или историю.

Owner local-ai CONTRACT и схемы опубликованы, но реальный invoke/runtime и остановка обработки здесь не проверены. Наличие descriptors/runner adapters не подтверждает работающий local-ai. Принятие внутренних портов возможно отдельно от реальной интеграционной проверки test runtime; форматы, сопоставление IDs, model readiness и byte/resource limits требуют проверки actual сборки. Artifacts может удалить байты до чтения; ошибка нормализуется без повторного invoke. Raw owner history schemas поставляются source side assets рядом с registry; отдельная копия wire DTO в dist не создаётся.

## Уведомления

Helper атомарно заполняет alerts outbox при failed (type 1), outcome_unknown и аварийном lost (type 3), включая recovery. Admission резервирует одно место; успех удерживает его до lost/expired, отмена и штатный TTL освобождают без события. TRANSCRIPTION_ALERTS_CAPACITY задаёт ёмкость резервов и неподтверждённых событий. Переполнение отклоняет новые admission с OVERLOADED до вычисления; прежние запросы завершаются. Миграция 2 резервирует действующие запросы и живые результаты, прошлые ошибки не рассылаются.

Поток: helper → coordinator → JetStream brai.alerts.v1.ingest → owner alerts. AlertEvent ссылается на owner ingest schema и сужает data до закрытой проекции. service_id=transcription. Для user scope адресат — trusted ownerId, data содержит только requestId/attemptId/errorCode. Для system/global IDs и личные данные исключены. Текста, аудио, путей, токенов и сырых exceptions нет.

alerts.claim выдаёт стабильное событие с lease. alerts.ack после PubAck удаляет его; ack/fail требуют актуального claimToken. alerts.fail откладывает неизменный повтор на 1–30 секунд по БД. Lease использует TRANSCRIPTION_HISTORY_LEASE_MS, publisher — TRANSCRIPTION_DEPENDENCY_REQUEST_TIMEOUT_MS. PubAck подтверждает брокер, не COMMIT alerts. Потерянный PubAck/ack и перезапуск повторяют исходный ID/данные, никогда compute. Последовательная доставка использует TRANSCRIPTION_HISTORY_POLL_INTERVAL_MS. Ошибка publisher не меняет taskState.

Условия создания событий следуют [правилу источников alerts](../alerts/CONTRACT.md#когда-источники-создают-уведомления). Запуск, health/readiness, чтение models.list, периодические проверки зависимостей, recovery и опрос пустой очереди не открывают инциденты. Недоступность helper при реальном публичном вызове или выполнении полученной задачи, отказ artifacts или каталога при request.submit, отказ local executor при execute и отказ доставки уже созданного history/alerts события могут создавать уведомления. Recovery сохраняет проблемные события конкретных ранее принятых задач (failed/outcome_unknown/lost), но не создаёт общую тревогу из-за отказа собственного цикла. Фоновые проверки продолжают обновлять readiness и могут закрыть существующий эпизод после успеха. Общий статус local-ai используется для диагностики, а уведомление о распознавании возникает по фактической ошибке нужной операции.

alerts.observe принимает закрытые ключи storage, local_ai, artifacts, history, recovery, delivery, capacity и available. Первый сбой реальной операции создаёт одно system/global уведомление (type 2; capacity — type 3); повтор активного эпизода молчит. Успешное наблюдение закрывает эпизод без события. Для каждого ключа есть отдельное место вне request capacity; пока событие не доставлено, колебания объединяются. Успех, отмена, TTL, обычные повторы, ошибки входа/доступа и CAS-конфликты уведомлений не создают.

При недоступном helper общие события удерживаются в ограниченной памяти (до семи ключей) и отправляются напрямую с прежним ID; после восстановления этот же ID закрепляется helper. Потеря процесса до сохранения требует внешнего мониторинга. Fallback повторяется с задержкой 1–30 секунд. Отказ доставки не порождает рекурсивных уведомлений. Runtime status содержит alertsAvailable отдельно от вычислительного исхода.

Внутренний метод `health` сообщает, есть ли место в очередях (`capacityAvailable`)
и есть ли события, которые История отклонила окончательно (`historyRejected`).
Окончательный отказ всегда даёт `historyRejected=true`. Если отказов нет,
но есть события в состоянии `claimed` или события `pending` с ошибкой предыдущей
передачи, помощник опускает поле до выяснения исхода. Резерв и новые события
без попытки передачи в эту проверку не входят. При запуске и после сбоя
координатор подтверждает восстановление только при `storageAvailable=true`
и явном `historyRejected=false`.
Заполненность очереди проверяется отдельно.

## Делегирование личного principal из Identity Root

Закрытый HTTP POST `/internal/identity/transcription` принимает `IdentityDelegateParams` из owner schemas: `{method,params,principal}`. method — одна из семи публичных операций; params проверяются по прежней публичной схеме этой операции. Ответ и ошибки используют её прежние DTO. Публичные HTTP/MCP и NATS не принимают делегированный principal и не меняют семантику. Текст результата остаётся HTTP, нового NATS subject нет.

Делегирование выключено по умолчанию. Оператор явно добавляет отдельное поле `permissions:["identity:delegate"]` к выбранному binding в защищённом `TRANSCRIPTION_AUTH_BINDINGS_JSON`. Это полномочие транспорта, оно не входит в TrustedPrincipal и не передаётся helper. Нужны существующий bearer binding и это явное полномочие; обычный bearer, включая settings writer, не разрешает делегирование.

Identity Root хранит bearer вне worker и строит principal только из проверенного профиля: `scopeType:user`, `scopeId:serviceDataScope(profileId)`, `ownerId:userId`, `permissions:["transcription:use"]`. Worker не выбирает principal, область или права. Делегирование system scope запрещено. Для settings.set Root дополнительно проверяет свежую роль Auth admin и только тогда добавляет `transcription:settings:write`; binding делегатора также должен иметь это прикладное право. Настройки остаются общей политикой сервиса, requests и текст результата остаются личными.

Маршрут использует прежние Host/Origin, JSON, byte, deadline и shared capacity ограничения HTTP. При неизвестном исходе запись не повторяется автоматически. Ответы no-store; bearer, текст и исходные exceptions не журналируются. Доступность маршрута в сети сама по себе не даёт полномочий: доверенная роль Root определяется отдельным opt-in binding.

### Готовность и восстановление соединения

Соединения координатора с NATS автоматически переподключаются после обрыва.
Если первоначальное соединение с Local AI не состоялось, следующее чтение
каталога создаёт новое соединение. Переподключение не повторяет вызов модели
с неизвестным исходом. Закрытый `POST /internal/readiness` принимает пустой
JSON и обычный bearer сервиса; он возвращает `{ready:true}` только при
готовности хранилища, восстановления, обоих соединений и local executor.
При недоступности возвращается HTTP 503 и `{ready:false}`. Проверка сама не
запускает распознавание.

Если опрос пустой очереди завершился ошибкой, координатор восстанавливает
готовность после успешного опроса и проверки хранилища. Новое задание для
этого не требуется. При обрыве свободного соединения с PostgreSQL помощник
продолжает работу и получает новое соединение для следующего запроса.

Пустой ответ `history.claim` сам по себе не подтверждает доставку. При запуске,
а также после сбоя опроса, передачи или подтверждения координатор сверяет
очередь с хранилищем. Успех другой передачи не снимает предыдущий отказ.
Штатное ожидание ответа на текущую передачу и её подтверждение само по себе
не меняет готовность. После ошибки или при запуске проверка возвращает 503,
пока в очереди есть события с неизвестным исходом или окончательным отказом.
Если подтверждение уже записано,
повторять передачу не требуется. Иначе после истечения срока захвата
координатор повторяет передачу исходного события с тем же ID.

Перед отправкой проверяется синхронное состояние transport закреплённого NATS
2.29.3. При разрыве новые запросы не попадают в буфер переподключения;
отсутствие распознанного состояния считается недоступностью. Уже отправленный
запрос с потерянным ответом сохраняет неизвестный исход.

## Распознавание через Groq и локальный резерв

В снимке запроса `externalEnabled` истинно только для `groq_first`.
Внешний исполнитель передаёт Providers ID попытки, владельца, аудиоартефакта
и срок. На ответ действует существующий срок запроса к зависимости в пределах
срока попытки. Проверяются ID и точная модель `whisper-large-v3-turbo/v3/groq`.
Отказ, неверный ответ, пустой текст, потеря связи или квота сразу переводят
ту же попытку на выбранную локальную модель. Поздний ответ не замещает результат.
Если локальный каталог недоступен, Groq всё равно может дать ответ.

Поле `externalFailure` содержит безопасный код отказа. Миграция 003 сохраняет
одно состояние Groq на установку в отдельной nullable-колонке
`transcription.settings.groq_unavailable`. Смена состояния не меняет JSON
и ревизию настроек. Версии 1 и 2 отмечены в migrations, готовность расширения
003 определяется наличием колонки. При переходе в отказ helper атомарно ставит
`externalIncident=true` в квитанции первого запроса с `requestedModel.reportIncident=true`.
Этот признак указывает, что клиент ведёт сохраняемую очередь отчётов Hermes.
После подтверждения записи координатор выводит в журнал контейнера одно
событие с полями `service=transcription`, `operation=groq_first`,
`request_id` и `error_code`. Hermes передаёт тот же идентификатор в `run_id`.
В журнал не попадают аудио, текст и ответ поставщика. Сбой журнала
не меняет результат распознавания. Чтение квитанции не создаёт событие.
Ручной запрос без очереди не забирает право на отчёт.
Успешное распознавание через Groq закрывает эпизод. Проверка
подключения сама по себе эпизод не закрывает.
