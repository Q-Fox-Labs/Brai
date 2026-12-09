# Каналы

Самостоятельный сервис подключений, адресов каналов и исторических правил Brai.
Первый профиль — telegram/1: бот, чат и явная тема либо null.

[Контракт v1](CONTRACT.md), [AsyncAPI](asyncapi.yaml),
[общие DTO Draft-07](schemas/common.schema.json),
[15 операций](schemas/api.schema.json), [поставка](DEPLOYMENT.md).

Одна программа main соединяет прикладное ядро, чистый вычислитель правил,
PostgreSQL и NATS Services. Миграция — отдельная команда owner-роли.
Temporal, Telegram, собственная очередь и фоновые повторы внутри Каналов отсутствуют.
Повтор вызова выполняет существующий Temporal-сценарий Приёма.

Семь таблиц схемы channels: sys_channel_types, channel_connections,
channel_connection_versions, channels, channel_versions, channel_resolutions,
channel_operation_receipts. Правила входят в полную версию канала.
Runtime не может менять исторические записи и удалять данные.

Квитанция подтверждает COMMIT Каналов. Сохранённый historyEvent передаёт Истории
внешний долговечный координатор; полный административный координатор в этап не входит.

Каналы входят в комплект общего Telegram ingress для DEV. Доверенный Root
gateway проверяет Telegram-аккаунт через Auth перед созданием маршрута владельца.
Доставка сверяет текущее подключение, адрес, версию канала и право исходного
автора. Команда `node dist/health.js` проверяет экземпляр NATS Services и его
доступ к PostgreSQL.
