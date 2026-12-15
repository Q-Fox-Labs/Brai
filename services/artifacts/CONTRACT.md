# Контракт сервиса artifacts

Владелец контракта — services/artifacts. AsyncAPI и потребители ссылаются на единое дерево Draft-07 в schemas/messages.schema.json, доступное через contracts/index.mjs. Общие правила заданы спецификациями contract-authoring и service-messaging проекта.

## Граница

NATS Service называется brai_artifacts, версия контракта — v1; экземпляры объявляют name, version и instance ID и поддерживают стандартные PING, INFO и STATS. Команды и metadata идут по request-reply через queue group brai_artifacts. Успешная нагрузка — прямой DTO без JSON-RPC или общей оболочки. NATS-ошибка передаётся заголовками Nats-Service-Error и Nats-Service-Error-Code; первое содержит краткую причину, второе — HTTP status строкой. 400 INVALID_ARGUMENT, 404 NOT_FOUND, 409 CONFLICT, 413 PAYLOAD_TOO_LARGE или LIMIT_EXCEEDED, 429 OVERLOADED, 500 INTERNAL, 503 STORAGE_UNAVAILABLE или SHARING_NOT_CONFIGURED.

HTTP передаёт только байты файла. prepare возвращает bearer URL PUT /upload/{token}. При успехе PUT отвечает 201 Created с пустым телом и заголовками X-Artifact-Id, X-Artifact-State: ready, X-Artifact-Size (десятичное число байтов), X-Artifact-SHA256 и Location (значение internalUrl); так инициатор сразу получает ID, состояние, размер, hash и постоянный URL без передачи metadata JSON. Их единая схема — UploadResponseHeaders в schemas/messages.schema.json. Внутренняя выдача — GET/HEAD /files/{key}; готовы Range и условные запросы. key детерминированно выводится из UUID artifactId; имя файла не входит в путь. internalUrl существует только при статусе ready и равен internalBaseURL + /files/{key}. NATS доступен только доверенным внутренним сервисам; consumer сверяет ownerId с проверенной сессией до get/update/delete и не считает артефактный ID полномочием. Внешняя выдача — GET /share/{token} с проверкой отдельного разрешения; ссылка создаётся только link.create. GET/HEAD и ошибки HTTP не содержат metadata JSON; GET отдаёт байты, HEAD — пустое тело. Upload token и внешние URL не попадают в логи.

## DTO и операции

Artifact хранит UUID artifactId, ownerId, requestId, kind (original|copy), состояние (pending|ready|deleting|deleted|failed), редактируемые title, исходное filename, extension, mimeType, source, необязательные geotag, materialCreatedAt, details, вычисленные sizeBytes и sha256, createdAt, updatedAt, необязательный deletedAt, и при ready — internalUrl. До готовности размер и SHA-256 равны null. Готовое содержимое неизменно; новая версия создаёт новый ID.

| Subject | Запрос | Успешный ответ |
| --- | --- | --- |
| brai.artifacts.v1.prepare | {requestId,ownerId,kind,metadata} | {artifact,uploadUrl} |
| brai.artifacts.v1.get | {artifactId} | Artifact |
| brai.artifacts.v1.update | {requestId,artifactId,metadata} | Artifact |
| brai.artifacts.v1.list | {filter:{ownerId,kind?,status?,source?},sort,order,limit,offset} | {items,total,limit,offset,sort,order} |
| brai.artifacts.v1.stats | {ownerId} | {originalCount,copyCount,totalCount,originalBytes,copyBytes,totalBytes} |
| brai.artifacts.v1.delete | {requestId,artifactId} | Artifact со статусом deleted |
| brai.artifacts.v1.relation.add / .remove | {requestId,modelArtifactId,originalArtifactId} | {relation} |
| brai.artifacts.v1.relation.list | {artifactId} | {items} |
| brai.artifacts.v1.reference.reserve | {scope,clientUserMessageId,commandHash,attachments} | {created,reference} |
| brai.artifacts.v1.reference.get | {scope} | {reference} |
| brai.artifacts.v1.reference.confirm | {scope,clientUserMessageId,turnId,itemId} | {reference} |
| brai.artifacts.v1.reference.list | {scope,nativeItemIds} | {items} |
| brai.artifacts.v1.reference.update-state | {scope,state} | {reference} |
| brai.artifacts.v1.output.bind | {ownerId,projectId,threadId,turnId,itemId,artifactIds} | {binding} |
| brai.artifacts.v1.output.list | {ownerId,projectId,threadId,itemIds} | {bindings} |
| brai.artifacts.v1.link.create | {requestId,artifactId,expiresAt?} | {link} |
| brai.artifacts.v1.link.revoke | {requestId,linkId} | {link} |

prepare.metadata требует title, исходное filename, extension, mimeType, source; геометка, UTC materialCreatedAt и произвольный объект details необязательны. Ограничения длины строк считаются в Unicode code points. Непредставимые в PostgreSQL NUL и непарные UTF-16 surrogates в строках и JSON ключах дают 400 INVALID_ARGUMENT; они не означают недоступность хранилища. update.metadata — непустой patch этих полей без ownerId, размера, hash, состояния или байтов. list всегда ограничен ownerId, сортируется стабильно по createdAt или sizeBytes с artifactId как tie-breaker; order — asc или desc. stats включает только ready; deleting исключён с начала удаления. Размер deleted записи сохраняется для истории.

Relation — уникальная пара model/copy → original. Повторное добавление не создаёт дубликат; удаление отсутствующей связи успешно. Обе записи должны принадлежать одному owner. Reference scope — {ownerId,projectId,threadId,operationId}. Attachment — упорядоченная пара {originalArtifactId,modelArtifactId}. Все ID должны принадлежать owner. commandHash — SHA-256 канонического native payload; clientUserMessageId сохраняет точное значение native-команды.

reference.reserve атомарен и возвращает created=true только первому исполнителю. Точный повтор scope, clientUserMessageId, hash и attachments возвращает сохранённую запись с created=false; другое содержимое для занятого ключа даёт 409 CONFLICT. Состояние pending или unknown после перезапуска не разрешает повторно отправить native-команду. Клиент сначала читает запись через get; новую operationId выбирает владелец команды. Состояния — pending, unknown, confirmed и not-sent. confirm привязывает точные scope и clientUserMessageId к turnId/itemId; повтор той же пары идемпотентен, другая привязка даёт конфликт. confirmed нельзя откатить. update-state может явно установить только unknown или not-sent; unknown автоматически не становится not-sent. list принимает owner/project/thread и точные nativeItemIds, чтобы искать references для страницы истории.

Output binding хранит {ownerId,projectId,threadId,turnId,itemId,artifactIds,createdAt} в отдельной таблице artifact_output_bindings; incoming reference ledger не меняется. Ключ — owner/project/thread/item. artifactIds — непустой упорядоченный массив уникальных UUID; регистр UUID незначим, сохранённые ID имеют нижний регистр. Дубликаты, включая разные регистры одного UUID, дают 400 INVALID_ARGUMENT. Первый output.bind проверяет, что каждый ID существует, принадлежит owner и ready; отсутствующий ID даёт 404 NOT_FOUND, чужой или неготовый — 409 CONFLICT. Запись атомарна под межпроцессными блокировками ключа и файлов. Точный повтор turnId и artifactIds возвращает прежнюю binding с тем же createdAt, включая повтор после удаления байтов. Изменение turnId, состава или порядка даёт 409 CONFLICT. Связь неизменяема и сохраняется после удаления файлов. Потеря ответа имеет неизвестный исход; безопасен точный повтор.

output.list ограничен точной областью owner/project/thread и указанными itemIds. Ответ следует порядку первого появления ID в запросе; отсутствующие записи пропускаются, повторённый itemId возвращается один раз. Пустой запрос возвращает bindings=[]. Выдача не фильтрует deleted ссылки и не создаёт внешних разрешений. Caller сверяет owner и доступ к project/thread с проверенной сессией; ID сообщения сам по себе не даёт доступа. Массивы output ограничены существующими wire-бюджетами, без отдельного count limit: по умолчанию запрос 128 KiB, ответ 1 MiB; переполнение даёт 413 PAYLOAD_TOO_LARGE без усечения.

prepare и link.create используют устойчивый непрозрачный requestId длиной 1–256 символов. Точный повтор возвращает тот же результат; тот же ключ с другими параметрами даёт 409. update не обещает долговременную дедупликацию patch. delete и revoke безопасно повторять; удаление сохраняет запись. При потере NATS-ответа исход неизвестен: prepare/link.create повторяют с тем же ключом, для прочих сначала читают состояние или повторяют идемпотентную операцию. Core NATS не обеспечивает сохранение или однократность; JetStream не используется.

Жизненный цикл файла: pending → ready после полного потока, вычисления размера и SHA-256, публикации объекта и фиксации записи. Обрыв или отмена PUT не делает частичный объект доступным; запись остаётся pending либо переходит в failed, а временные байты очищаются по настроенному TTL. Остановка сервиса не отменяет уже сохранённый ready объект. До публикации готовый ключ недоступен. Во время deleting Caddy может ещё отдавать файл до удаления байтов: управляющий сервис сначала unlink-ит объект и лишь затем фиксирует deleted. После unlink GET/HEAD возвращают not found; ответ об успешном delete приходит только после unlink и записи deleted. Удаление проходит ready → deleting → deleted; успех означает, что байты физически удалены и запись сохранена. Связи остаются. Если PUT завершился неизвестно клиенту, повтор для уже ready неизменного объекта отвечает 409; клиент проверяет get по artifactId из prepare.

Если внешняя sharing-база не настроена, link.create возвращает 503 SHARING_NOT_CONFIGURED. Истёкшая или отозванная ссылка и ссылка на удалённый файл не выдаются. Обычная загрузка, чтение, list и MCP не создают внешнюю ссылку. limit и nativeItemIds ограничиваются настроенным пределом входного NATS payload и максимальным ответом сервиса; превышение даёт 413 PAYLOAD_TOO_LARGE. Сервис не закрепляет число сверх настроенной HTTP и NATS ёмкости.

Максимальный размер upload — 2 GiB (2147483648 байтов), включая ровно этот размер. ARTIFACTS_MAX_UPLOAD_BYTES может уменьшить предел; больше 2 GiB конфигурация не допускает. ARTIFACTS_UPLOAD_TIMEOUT_MS задаёт отдельный абсолютный deadline загрузки, по умолчанию 1800000 ms (30 минут). ARTIFACTS_RECEIVE_TIMEOUT_MS ограничивает простой входящего потока, по умолчанию 30 s. Встроенный Node request timeout не короче upload deadline. NATS и sharing сохраняют ARTIFACTS_REQUEST_TIMEOUT_MS (15 s); остановка сервиса отменяет активные загрузки. Максимум параллельных HTTP uploads — 4; ARTIFACTS_MAX_CONCURRENT_UPLOADS допускает только 1–4.

При исчерпании файловой квоты владельца PUT и PATCH отвечают 413 с заголовком `X-Artifact-Error: OWNER_QUOTA_EXCEEDED` и таким же кодом в теле. Клиент может предложить освободить место в личных проектах и артефактах. Заполнение всего тома остаётся ошибкой хранилища.

## Дозагрузка

Прежний PUT остаётся совместимым. Тот же bearer URL принимает HEAD и PATCH.
HEAD возвращает 200 без тела и заголовки Upload-Offset (подтверждённые байты),
Upload-Length (весь размер либо пустая строка до первой части), Upload-Chain
(64 lowercase hex), Upload-Chunk-Size=1048576 и Upload-Complete=true|false.
PATCH требует Upload-Length (1..maxUploadBytes), Upload-Offset (кратен 1048576,
меньше размера) и Upload-Chain, совпадающие с сохранённым состоянием.
Тело — ровно 1 MiB, последняя часть равна остатку. Ответ без тела:
204 для части, 201 после публикации; те же заголовки состояния.
Ошибки: 400 INVALID_ARGUMENT, 404 NOT_FOUND, 409 CONFLICT,
413 PAYLOAD_TOO_LARGE, 429 OVERLOADED, 503 STORAGE_UNAVAILABLE.

Начальная цепочка — 32 нулевых байта. Новая цепочка =
SHA256(previousChainBytes || SHA256(chunkBytes)). Клиент сверяет принятый префикс,
чтобы одинаковые имя/размер/mtime не смешивали разные файлы.
При неизвестном результате сначала HEAD; несовпадающая позиция или цепочка
не меняет байты. После ready байты неизменяемы; PUT не заменяет дозагрузку.

Checkpoint хранится во внутреннем JSON artifacts, без миграции схемы.
Часть fsync-ится до сохранения offset/chain под межпроцессной блокировкой.
Незавершённый или неподтверждённый хвост отсекается перед следующим PATCH.
Префикс остаётся приватным в tmp и не передаётся расшифровке.
После последней части считаются размер и полный SHA-256; используется прежняя
публикация без перезаписи и запись ready. HEAD после рестарта завершает полностью
принятый префикс даже при остановке до намерения публикации.

Срок хранения — ARTIFACTS_STALE_TEMP_AGE_MS после последнего checkpoint,
по умолчанию 1 час. HEAD его не продлевает. Истечение удаляет префикс под той же
блокировкой; HEAD явно возвращает offset=0 и пустой Upload-Length.
Deadline и предел одновременных загрузок применяются к каждому PATCH.
Upload token остаётся секретным; Diary проверяет Auth и owner до вызова Artifacts.

Личный каталог получает версию из `list` с `includeStorage: true`. Для выбранного файла доверенный consumer добавляет к `delete` поле `guard: {ownerId, version}`. Владелец определяется из сессии. Artifacts сверяет владельца и версию под той же блокировкой, что и докачка. Чужой владелец получает 404 NOT_FOUND, устаревшая версия — 409 CONFLICT. Если непроверенная старая привязка или несогласованные опубликованные байты обнаружены до начала удаления, сервис возвращает 409 DELETE_DATA_UNVERIFIED и сохраняет файл. Такой отказ требует проверки хранилища оператором. Запрос без guard сохраняет прежнее поведение для готовых артефактов.

Удаление с guard поддерживает также pending и failed. Для отменённой докачки sizeBytes и sha256 удалённой записи описывают подтверждённый префикс, для незаписанного файла — пустую последовательность. Успех означает, что запись перешла в deleted и её подтверждённые байты в хранилище Artifacts удалены. Повторите операцию с тем же requestId, ownerId и version при потере ответа. При сетевой ошибке исход неизвестен; пользователь не должен получить преждевременное подтверждение удаления. Сохранённые на устройстве копии и локальные кэши потребителей Artifacts обслуживают их владельцы. При переходе в deleting запись уже содержит размер и SHA-256 подтверждённых байтов. Временные файлы отменённой загрузки освобождаются при продолжении удаления или ближайшей штатной сверке после перезапуска и отката.
