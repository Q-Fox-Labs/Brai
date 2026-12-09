# Память в сценарии Приёма

Hermes принимает `brai.hermes.v1.intake.memory` только от Приёма. Квитанция
`{accepted,ownerId,operationId,provenance,receiptRef}` подтверждает запись задания
в постоянном журнале. Она не подтверждает запись в MemOS.

Исполнитель получает полную неизменяемую версию у Понимания через
`brai.understanding.v1.result.get`. Он сверяет owner, resultRef, provenance,
ссылку Входящих и направление сообщения. Снимок источника
`event.data.sourceRef.auth` определяет профиль и поколение, а закрытый шлюз
проверяет действующие полномочия через root-only RPC `intake.memory-authorize`.

Шлюз записывает результат штатным API MemOS `/product/add` в личный физический
куб `main`. В факте хранятся текст, исходная версия Понимания, связь с пакетом и
SHA-256 результата. Служебный event ID определяется владельцем, происхождением и
resultRef Понимания. Read-back проверяет принадлежность, поколение, куб,
канонический результат и текст. Только после этого исполнитель публикует
`operation.result` со статусом `succeeded` в JetStream. В результате выдаются
`{resultRef,provenance,understandingRef}`; `resultRef` содержит префикс `memos:`
и проверенный ID записи MemOS.

Шлюз сохраняет намерение до вызова add. При неизвестном исходе он проверяет
прежний event ID и не добавляет копию при отсутствии доказательства. Поздняя
запись может завершить то же задание. Если результат остаётся неизвестным,
Приём видит `unknown` и ожидает сверки той же операции. Подтверждённый отказ
публикуется как `failed`. Callback сохраняется до публикации, а потерянный
ответ JetStream приводит к повтору того же envelope и message ID.

## Запуск и восстановление

- Программа — `node services/hermes/identity/intake_memory.mjs`. Один экземпляр
  на комплект Приёма получает путь `HERMES_INTAKE_MEMORY_CONFIG` к защищённому
  root-owned JSON с режимом 0600. Путь `stateDirectory` хранит `pending` и
  `done`. В этих каталогах нет текста Понимания.
- В конфиг входят `nats.servers` как массив, `nats.optionsFile` с
  `{user,pass,inboxPrefix}` или `nats.credsFile`, `gatewaySocket` для существующего
  root-only administrative listener, `stateDirectory`, `resultSource` и
  `trustedOwner`. Для разных владельцев используйте `resultSource: "memory"`
  и `trustedOwner: true` с точным NATS ACL. Callback идёт на
  `brai.intake.v1.ingress.memory`.
- В конфиге Hermes Memory Gateway укажите защищённый постоянный
  `intakeLedgerDirectory`. Без этой настройки порт записи Приёма недоступен.
  Личные клиентские операции MemOS продолжают использовать свой сокет.
- Копируйте базы MemOS, журналы worker и шлюза согласованно при остановленном
  исполнителе и закрытом входе записи. При восстановлении сохраните физический
  куб, epoch и оба журнала. Сброс журнала при неизвестном исходе может привести
  к повторной записи. Рабочие данные и экземпляры эти проверки не затрагивают.

## Готовность без записи

Оператор запрашивает `brai.hermes.v1.intake.memory.status`. Пустой объект
проверяет права и доступность журналов, JetStream stream для callback и
защищённый пустой поток MemOS до PostgreSQL. С ключом
`scope: {userId,profileId,role,generation,authorTelegramId}` проверка также
сверяет действующего владельца, профиль, поколение и разрешённый куб.

Ответ содержит `ready`, `journal`, `gatewayJournal`, `jetstream`, `memos`
и `ownerWriteAdmission`. Последнее поле равно null без scope. Отказ любой
запрошенной проверки даёт `ready: false`. Запрос не создаёт файл журнала,
не посылает пробный callback и не добавляет запись в память. Проверку
возможности записи и чтения новой записи выполняют отдельно на синтетическом
стенде.

NATS ACL позволяет оператору публиковать запрос статуса. Для worker нужны
подписка на этот subject и право запросить
`$JS.API.STREAM.INFO.BRAI_INTAKE_INGRESS_V1`.
