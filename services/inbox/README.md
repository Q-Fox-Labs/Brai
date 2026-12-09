# Входящие

Сервис хранит сообщения пользователей и ответы агента на них. Приём передаёт подготовленный
материал, проверенное назначение Каналов и снимок отправителя. Файлы хранятся в Артефактах.
Во Входящих сохранены ссылки на эти файлы, их порядок и подписи в сообщении.

Контракт операций, условия повтора и права описаны в [CONTRACT.md](CONTRACT.md).
Формы запросов публикуют [AsyncAPI](asyncapi.yaml) и [JSON Schema](schemas/api.schema.json).
Сервис запускает NATS Services и подключается к собственной PostgreSQL. Temporal и Telegram
остаются у своих владельцев.

## Поставка

Команда миграции `node dist/migrate.js` получает `INBOX_OWNER_DATABASE_URL` и
`INBOX_RUNTIME_ROLE`. Отдельная программа `node dist/main.js` читает файл
`INBOX_CONFIG`. Runtime-конфигурация содержит `databaseUrl`, `natsUrl`,
`natsOptionsFile` и `callers`. В `callers` перечислены разрешённые операции и
области владельцев, источников и каналов. NATS credentials подключаются отдельно
от SQL owner credentials. Действующий оператор отвечает за сеть, секреты, отдельную
БД, резервирование и проверенное восстановление таблиц Inbox.

[Compose](compose.yml) раздельно запускает runtime и миграцию из принятого образа.
`node dist/health.js` отправляет `{}` на `brai.inbox.v1.status` и проверяет
ответ по схеме. NATS identity runtime должна публиковать запрос на этот subject
и подписываться на собственный динамический `_INBOX`.
Для ответа о готовности сервис проверяет чтение всех собственных таблиц.

## Проверки

Из корня подготовленного дерева выполни `node deploy/components/cli.mjs check inbox`.
Интеграционный тест запускает реальные программы миграции и NATS-адаптера с
одноразовой PostgreSQL и NATS. Ему нужны отдельное сетевое пространство с одним
loopback-интерфейсом, synthetic-права PostgreSQL для `brai_inbox_test` и NATS
identities `fixture` и `inbox`. Переменные перечислены в
[интеграционном тесте](tests/integration.test.mjs).
