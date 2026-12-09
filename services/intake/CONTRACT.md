# Контракт Приёма v1

Приём владеет регистрацией, первичной классификацией, неизменяемым оригиналом,
снимками назначения и связью со сквозным процессом. Вход обоих режимов — JetStream.
Основной маршрут использует защищённый шлюз Telegram и реальные порты владельцев.
Установка включает маршрут только после совместной приёмки.

## Вход и доверие

Схема: [messages.schema.json](schemas/messages.schema.json), Draft-07.
Источник публикует в brai.intake.v1.ingress.<sourceId>. NATS ACL разрешает только
его subject. Runtime сопоставляет suffix с защищённым sources; source payload
обязан совпасть. Обычная привязка фиксирует `ownerId` в защищённой конфигурации
и запрещает поле `ownerId` в событии. Привязка `trustedOwner:true` не содержит
фиксированного `ownerId`. Её точный subject выделяется доверенному gateway или
назначенному исполнителю через отдельную NATS identity и ACL. Требуемый `ownerId`
в верхнем уровне события доверен только на таком subject. Клиенты Telegram и
произвольные издатели не получают эти права.

Для общего входа Telegram `data.sourceRef.auth` закрепляет `userId`, `profileId`,
`actorTelegramId`, `authorTelegramId`, `role`, `generation` из решения Auth.
`userId` совпадает с `ownerId`, `actorTelegramId` с фактическим `author.id`;
`sourceRef.chatGeneration` закрепляет поколение native маршрута. Приём хранит
снимок неизменяемо. Действующие права повторно сверяют владельцы RPC и доставки.
Исходящий источник отдельно allowlisted через `ports.hermes.outputSource`.
Исходящий пакет должен ссылаться на исходный пакет того же владельца, сохранённый
ID Входящих, ту же беседу, корреляцию, Auth binding и маршрут.
message.incoming допускает human; message.outgoing — agent и готовые artifact IDs.
event.recorded содержит recipient и payload; recipient входит в allowlist привязки.
operation.result и processing.resume адресуются существующему пакету владельца.
Unknown types, чужой owner, результат не назначенного исполнителя запрещены.

eventId устойчив и уникален в пределах источника, включая источники с несколькими владельцами. Хеш включает каноническое событие целиком,
сортирует ключи объектов и сохраняет порядок массивов. Строковые ID не меняются.
Одинаковый ключ/хеш возвращает прежнюю регистрацию; иной хеш — EVENT_ID_CONFLICT.
Это относится также к operation.result и processing.resume: их идентичность
фиксируется атомарно с изменением пакета. Повтор после потерянного Signal доводит
уведомление, не применяя переход повторно. Переход unknown → определённый результат
использует новый eventId и прежний operationId; общий ключ source/eventId не может
быть переиспользован обычным или другим управляющим событием.
Альбом — одно сообщение с упорядоченными вложениями. Новое содержимое имеет новый
eventId и revision; повтор вложения сохраняет своё место. Первый API не собирает
отдельные Telegram updates.

Для сообщения causationId может ссылаться на внутренний packet ID исходного
обращения; replyToMessageId — на сохранённое сообщение Входящих. correlationId
объединяет связанные сообщения без общего ожидающего родительского workflow.
Точные внешние Telegram IDs сохраняются в sourceRef.

## Передача ответственности

PubAck издателю означает сохранение брокером, не успешную обработку.
Приём сохраняет пакет и версию сценария, затем запускает `intakeMessageV2` с ID
`intake/v1/<packetId>`. После подтверждения старта следует ACK входа. Для уже
сохранённых пакетов без версии сохраняются имя `intakeMessageV1` и порядок
команд ранее запущенного workflow. Старые непроверяемые квитанции сохраняются.
Открытый шаг с такой квитанцией останавливается без повтора неизвестной операции;
уже завершённые пакеты не переоткрываются и не переписываются. Разрыв COMMIT/start восстанавливает JetStream;
потерянный ACK переиспользует тот же процесс. БД защищает и после retention Temporal.
В режиме без Temporal ACK следует за PubAck выходной публикации.
forwarded не означает бизнес-завершение получателя.

Streams BRAI_INTAKE_INGRESS_V1 и BRAI_INTAKE_DISPATCH_V1: File, WorkQueue,
DiscardNew, MaxAge=0, MaxBytes=268435456, MaxMsgSize=131072, без MaxMsgs/PerSubject.
Durable intake_ingress: pull, Explicit ACK, AckWait=30s, MaxAckPending=8,
MaxDeliver=-1, filter brai.intake.v1.ingress.*. Получатели dispatch используют
непересекающиеся filters по своему recipientId и сохраняют ключ перед ACK.
Переполнение отклоняет новые публикации, сохраняя принятые. Приём не создаёт
и не исправляет broker resources; несовпадение — NOT_READY.
Переданные dispatch headers Brai-Owner-Id и Brai-Intake-Packet-Id назначает Приём;
только его runtime identity имеет право публиковать в эти subjects.
Временный отказ — NAK с задержкой 5s; во время handoff — working каждые 10s.
Невалидный вход ACK только после записи безопасного отказа без сырого payload.

## Отдельные процессы сообщений

Вход: контекст канала/расположение/правила → контакт → файлы → Входящие.
Текстовый ход Hermes начинается параллельно с Пониманием. При наличии вложений
Hermes ждёт сохранённое представление из Понимания. Ветка памяти получает итог
Понимания после готовности материала и работает независимо от Hermes.
Выход: контекст → проверка готовых файлов → Входящие →
параллельно Telegram-доставка и Понимание → память.
Hermes подтверждает свою операцию после надёжной публикации всех ответов в общий
вход. Входящий процесс не ждёт доставки этих ответов: у каждого отдельный workflow.
Аналитический результат является operation.result, не содержательным ответом.
Содержательный ответ не запускает новый пользовательский ход.

Внешние порты задаются адресами config. `inbox` принимает подготовленный
материал, адрес, закреплённый контекст и снимок автора. Квитанция
`{ownerId,operationId,provenance,messageId}` подтверждает сохранение точной
версии и содержит устойчивый ID Входящих.
channel использует узкий ResolveRequest и полный Resolution владельца
[Каналов](../channels/CONTRACT.md), asOf=receivedAt; версии фиксируются.
contact использует узкий resolve и полный ContactResolution по
[контракту Контактов](../contacts/CONTRACT.md). Схемы владельцев входят в поставку
Приёма как объявленные зависимости, их runtime и копии схем не включаются.

Для входа человека Приём сохраняет contactRequest до RPC, затем проверяет и
сохраняет contact неизменяемо. Snapshot совпадает с этим наблюдением, а не текущим
профилем. owner/source/packet/identity/time, UUID и факты Истории проверяются.
Пустые name/username пропускаются с EMPTY_PROFILE_FIELD, null сохраняется,
непустые строки не обрезаются. Original не меняется. Старый contact без полного
contactRequest явно останавливается CONTACT_CONTEXT_VERSION_UNSUPPORTED.
Ответ агента и event.recorded не требуют Контактов; creatorRef правил не меняет
отправителя. Безопасный предметный код отказа сохраняется в dependencyFailure.
Соседние сервисы обязаны сохранять устойчивый operationId и точное содержимое.
Вызовы изолированы NATS ACL; ownerId в вызове является доверенным контекстом
Приёма для downstream, а не полномочием произвольного издателя.

`hermes`, `understand`, `memory`, `deliver` получают стабильный `operationId`,
`workflowVersion`, origin packet и `provenance:{packetId,materialId,revision,inputHash}`.
Ответ `{accepted:true,ownerId,operationId,provenance,receiptRef}` подтверждает только
долговечный приём задания владельцем. Приём сохраняет эту квитанцию и не вызывает
задание повторно после неё. При неизвестном исходе первичного RPC он повторяет
тот же ключ и вход. Ранний callback ожидает сохранения квитанции и повторной
доставки события. Результат публикует только сохранённый при приёме `resultSource`:
`{packetId,operationId,outcome,result}`. `outcome` равен `succeeded`, `failed` или
`unknown`. Для промежуточной готовности Понимания доступен `ready`.

`HermesResult` подтверждает `{ownerId,operationId,provenance,receiptRef,outputs}`.
Каждая запись `{source,eventId}` должна иметь реально зарегистрированный исходящий
пакет того же хода. Поздняя регистрация после PubAck вызывает технический повтор.
Пустой `outputs` разрешён только с `noReply:{reason:'suppressed'|'no_reply'}`,
установленным в квитанции владельца. `DeliveryResult` подтверждает ту же операцию
и точный адрес `telegram:{botId,chatId,threadId,messageIds}`. Список содержит
подтверждённые Telegram message IDs; пустой список, другой адрес и `accepted`
порта не подтверждают доставку.
Успешный understand возвращает MaterialResult из owner JSON Schema:
{resultRef,provenance:{packetId,materialId,revision,inputHash}}. Все поля происхождения
совпадают с зарегистрированным пакетом; inputHash — SHA-256 исходного события,
не хеш текста или prepared. resultRef — непустая устойчивая ссылка на сохранённый
результат. Успешный memory возвращает MemoryResult с теми же полями и
understandingRef, равным resultRef успешного текущего understand.
Для `outcome:'ready'` Понимание сохраняет готовые представления и возвращает
`MaterialResult` с `agentReady:true` и положительным целым `version`. Приём
закрепляет первую доступную версию без завершения задания. Hermes читает
точную пару `resultRef/version`, а память получает окончательный `succeeded`.
Финальный результат той же операции подтверждает тот же `resultRef` с той же
или более новой версией. Если финальный ответ приходит первым, он одновременно
устанавливает готовность. Общие DTO определены в
`schemas/messages.schema.json#/definitions`; выбор схемы
делается по сохранённому kind задания, а не по заявлению отправителя.
Пустой/чужой/неполный результат отвергается INVALID_JOB_RESULT до изменения состояния;
completed повторно проверяет результаты актуальных попыток.
Повтор подтверждённого результата должен совпадать. Сначала сохраняется intent,
затем выполняется вызов; потерянный ответ повторяется с прежним ключом.
Сервис отвечает за идемпотентность собственной операции. Такой общий DTO описывает
требования порта Приёма и не объявляет существующим API ещё не созданного сервиса.

Temporal ждёт результат без занятой долгим ожиданием Activity. unknown не создаёт
новую попытку; ожидается определённый результат того же задания.
Подтверждённый failed останавливает ветку. Авторизованный resume с
expectedResumeVersion разрешает новую явную бизнес-попытку с тем же input;
предыдущие задания сохраняются. Потеря completion Activity после COMMIT не меняет
границу уже записанной остановки и не поглощает принятый resume. Повтор retryJob
для того же failed operationId сохраняет ту же следующую бизнес-попытку;
технический retry не увеличивает её номер. STEP_REQUIRES_ATTENTION сохраняет остановку
неповторяемого шага. Технические transient ошибки повторяет Temporal.
Ни retry Activity, ни redelivery не являются новой версией материала.

## Файлы

Входящий `fileId` разрешается только относительно фиксированного `fileBaseUrl`
источника, без redirect. Для `trustedOwner` используется отдельный `fileTokenFile`
и заголовки `Authorization`, `Brai-Owner-Id` и `Brai-Bot-Id`. Токен Telegram и
upstream URL остаются у шлюза. Сервисный токен передаётся только в его fixed origin.
fileId является одним непрозрачным сегментом пути: . и .. запрещены схемой и
адаптером до побочных эффектов, остальные символы кодируются; нормализованный
URL обязан оставаться внутри согласованного pathbase и origin.
Приём использует Artifacts prepare с устойчивым requestId, HTTP PUT и get.
Созданный Hermes файл приходит с готовым artifactId и не публикуется повторно.
Владелец и ready проверяются. Байты не проходят через JetStream или Temporal.
Максимум 2 GiB соответствует Артефактам; таймаут передачи 30 минут.
Фотография отправителя не является обязательным вложением: необязательный get
проверяет owner/ready/ID за срок до одной секунды без скачивания. Недоступная
ссылка исключается из проверенного prepared.author и ContactRequest, сохраняется
PHOTO_UNAVAILABLE; она не превращается в null и не блокирует сообщение.
Решение фиксируется вместе с contactRequest, повторы его не пересобирают.
Неподтверждённая отправка в Telegram не повторяется автоматически: исполнитель
обязан сохранять квитанции, выдавать unknown и разрешать восстановление по контракту.

## Хранение и История

intake_receipts — логический материал; intake_packets — исходник, контекст,
подготовленный пакет, jobs и итоги; intake_rejections — безопасные отказы; intake_control_events — source/eventId,
owner/input hash и packet ID принятых управляющих событий. Отдельная таблица
не является очередью и не содержит сырые результаты. Запись управляющего ключа
и изменение пакета входят в одну PostgreSQL транзакцию.
Доступ других сервисов к таблицам запрещён. Runtime получает DML пакетов и только SELECT/INSERT реестра управляющих событий;
миграции 001 и 002 идут
отдельной owner-ролью. Автоочистки оригиналов/ключей в v1 нет.
receivedAt фиксирует время приёма брокером и сохраняется один раз в БД; prepared и original не меняются.

История: source service_intake, scope user/ownerId, object intake_packet/id.
receive 1105 — регистрация, deliver 1106 — завершённая передача обязательным
получателям. Детерминированный UUID и время факта сохраняют точный повтор.
Нет текстов сообщений, файлов или credentials в data.
Получение пишется независимой веткой; завершающий факт — после бизнес-веток.
Недоступность Истории не задерживает уже готовую доставку, но workflow ждёт журнал.
Сохранённые Contact historyEvents доставляет существующий audit/complete после
бизнес-веток, перед собственным complete-фактом. ID и содержимое при повторе
прежние; подтверждение Истории сверяется с фактом и source=service_contacts.
После потерянного ответа безопасен точный повтор. COMMIT Контактов не является
подтверждением Истории, completed ожидает весь аудит; граф workflow не меняется.
Потоковые event.recorded не создают дублирующий предметный аудит v1.

## Read API и эксплуатация

NATS Services service_intake 1.0.0 поддерживает PING/INFO/STATS.
get.<callerId> принимает {source,eventId,expectedHash?} либо {source,sequence}
для безопасной диагностики отказа по квитанции входного брокера; callerId связан с read
привязкой, доступ только своему owner. Для отдельно разрешённого `trustedOwner`
читателя `ownerId` обязателен в запросе. Чужое и отсутствующее дают NOT_FOUND.
Тот же read endpoint принимает отдельный запрос `{ownerId,packetId,operationId}`
только при `trustedOwner:true,jobRead:true`. Ответ содержит ровно эти три ID,
`botId` исходного пакета и `expectedSource` сохранённого задания. Разрешение
`jobRead` само по себе не даёт права читать исходные сообщения. Шлюз использует
этот readback до публикации любого результата, включая `failed` и `unknown`.
`status` возвращает `{jetstream:boolean,temporal:boolean}` с готовностью режимов.
`dist/health.js api` проверяет установленный API. `dist/health.js worker` запускается
в namespace процесса worker, проверяет БД, очереди JetStream и реальный poll
очередей Workflow и Activity в Temporal. Квитанцию poller прежнего процесса
отличает сохранённый PID и время старта Linux.
Сервисные ошибки — Nats-Service-Error и Nats-Service-Error-Code.
Коды: INVALID_ARGUMENT/400, FORBIDDEN/403, NOT_FOUND/404,
EVENT_ID_CONFLICT/409, INVALID_JOB_RESULT/400, BUSY/503, NOT_READY/503. Входной отказ хранит безопасный код. Глубина JSON ограничена 64 уровнями;
ревизия — положительным PostgreSQL integer. Пустое сообщение без текста/файлов
не является поддержанным профилем v1.
Read API: до 8 запросов, вход до 128 KiB, ответ до 1 MiB.
Runtime: INTAKE_CONFIG; миграции: INTAKE_OWNER_DATABASE_URL и INTAKE_RUNTIME_ROLE.
Отдельные main/worker; пул до 4 на программу, worker до 4 Activity/8 Workflow Tasks,
кеш до 32 workflow. Временные ресурсы и тестовые соседи не входят в runtime.

Конфигурация содержит databaseUrl, natsUrl, optional natsOptionsFile,
temporalAddress, temporalNamespace, taskQueue, artifactBaseUrl, sources, ports.
Порты: channel, contact, inbox, hermes, understand, memory, deliver; каждому subject,
долгим также resultSource. Отсутствующий исполнитель остаётся ошибкой/ожиданием,
а не синтетическим успехом. Секреты держатся в защищённом файле вне Git.

## Порт Каналов v1

Порт channel использует ResolveRequest по [owner-схеме Каналов](../channels/schemas/common.schema.json).
Он передаёт trusted source/owner, receivedAt, строковые Telegram IDs, author,
признаки текста/подписей и модальности вложений без содержимого и файлов.
initialFields пока пусты. Ответ Hermes ссылается на исходные packetId/resolutionId;
его source остаётся отдельным источником Hermes.

Полный Resolution проверяется по схеме и привязке к пакету/назначению и сохраняется
неизменяемо. assignments и fieldOrigins входят в prepared отдельно от original.
Безопасный отказ сохраняется в dependencyFailure: stage=channel.resolve, code,
retryable. Технические ошибки повторяет прежний Temporal workflow.
Старые context без resolutionId останавливаются с
CHANNEL_CONTEXT_VERSION_UNSUPPORTED; автоматического пересчёта нет.

Исполнитель доставки вызывает delivery.check непосредственно перед эффектом.
Приём сам Telegram не отправляет. event.recorded сохраняет JetStream-путь
без resolve; граф фиксированных message workflows не расширен.

## Отдельное целевое дополнение: наблюдение

[SHADOW_CONTRACT.md](https://github.com/Q-Fox-Labs/Brai/blob/69b9f153f3d98a853576171fcf2a006f34d025a3/services/intake/SHADOW_CONTRACT.md) задаёт будущие message.observed,
shadow.v1/observe.v1 и intakeObservationV1. Они ещё не реализованы и не входят
в действующую схему выше. Этот профиль не вызывает отсутствующие сервисы
и не использует intakeMessageV1. Семантика текущего v1 остаётся прежней.
