# Поставка Приёма

Штатный путь Telegram связывает Приём с Каналами, Контактами, Входящими,
Пониманием и Hermes. Оператор устанавливает их согласованным комплектом.
Существующий Telegram-шлюз сохраняет владение polling и проверяет Auth.
Мост принимает задания исполнения и доставки и возвращает подтверждения
через JetStream. Устройство транспорта описано в [контракте моста](../hermes/intake/README.md).

## Программы и права

Опубликованный OCI образ содержит main, worker, migrate и broker provision.
main и worker читают один runtime config; owner SQL credentials и NATS admin
options доступны только отдельным setup-профилям. Программы не выполняют
автоматические миграции, provisioning, установку пакетов или скачивание моделей.

Compose project имеет собственное имя окружения, приватную сеть без HTTP портов
и ограничения CPU/RAM. 256 MiB API и 512 MiB worker — начальные настраиваемые
лимиты контейнеров, не измеренный минимум и не память на workflow.
Worker ограничен 4 Activity, 8 Workflow Tasks, 32 cached workflows.
Все ссылки на конфигурацию находятся вне Git; payload не задаёт transport endpoints.

Owner migrate применяет 001.sql и 002.sql в одной транзакции. Перед запуском
исправленных main/worker требуется таблица intake_control_events; ready проверяет
её доступность. Миграция расширяет собственную схему без удаления старых пакетов.
Успешные результаты тестовых соседей должны соответствовать MaterialResult/MemoryResult
в обновлённой owner JSON Schema; старый пустой result не считается подтверждением.

Оператор сначала создаёт отдельную PostgreSQL БД с owner и ограниченной runtime
ролью, готовит NATS identities/ACL и Temporal namespace. Потом запускает migrate,
provision и обе программы из одного принятого образа. Provision создаёт только
отсутствующие ресурсы; несовместимая существующая конфигурация даёт отказ.
API identity получает read-only JS INFO/stream INFO/consumer INFO, NEXT/ACK своего
consumer, запросы разрешённых соседей, dispatch publish и служебные reply inbox.
У неё нет stream create/delete/purge или consumer management.

Подготовленный общий рецепт находится в Admin client/roles/brai_intake. Он не
подключён к текущей клиентской композиции или DEV автоматически. Запуск требует
принятого immutable image, явных защищённых inputs и пользовательской приёмки
через действующий операторский процесс Ansible.

## Проверки

[Стенд основного Telegram-маршрута](tests/primary/README.md) поднимает собственные
PostgreSQL, JetStream и Temporal и проверяет синтетический вход в штатный шлюз.
Квитанция указывает, какие части пути прошёл конкретный прогон.

Сборка и автономные проверки используют `node deploy/components/cli.mjs`
с командами `build` и `check` для `channels`, `contacts` и `intake`.
Интеграционные сценарии используют только отдельные loopback PostgreSQL и NATS,
синтетические данные из `deploy/intake-test-database.sql` и политики из
`deploy/intake-test-nats.conf`. Для workflow нужен отдельный тестовый сервер
Temporal с namespace `intake_test`. Артефакты и История запускаются как отдельные
процессы на пустых тестовых БД.

Запуск из отдельного checkout с установленными lockfile-зависимостями:

```sh
bash services/intake/tests/integration/run-disposable.sh
```

Скрипт использует PostgreSQL из `pg_config --bindir`, `nats-server` и
`temporal` из PATH. Нестандартные расположения можно передать через
`INTAKE_FIXTURE_PG_BIN`, `INTAKE_FIXTURE_PG_SHARE`, `INTAKE_FIXTURE_PG_LIB`,
`INTAKE_FIXTURE_NATS` и `INTAKE_FIXTURE_TEMPORAL`. Скрипт запускает процессы
через `/usr/bin/bwrap` в отдельном сетевом пространстве. В нём используются
loopback-порты 25643 (PostgreSQL), 24343 (NATS), 17233 (Temporal), 38114 и
38414 (Артефакты), 38115 и 38415 (История). Если bwrap не может создать
изоляцию, проверки останавливаются до запуска сервисов. Тестовые данные
хранятся в частных tmpfs этой среды и освобождаются ядром при её завершении.
Telegram и Hermes заменены синтетическими участниками из существующих тестов.
Скрипт печатает TAP для трёх групп проверок.

Исторические Admin playbooks `prepare_brai_intake_test.yml`,
`test_brai_intake.yml` и связанные входы Каналов и Контактов требуют
рабочее дерево и CLI выведенного Codeworks. Для применения на текущем DEV
их нужно адаптировать к действующему выпуску и отдельному тестовому Temporal.

Для owners API tests сначала собрать существующие components artifacts/history
в том же дереве. Benchmark сравнивает один и тот же PostgreSQL INSERT через
JetStream и отдельный контрольный Temporal workflow, с прогревом и 20 измерениями.
Это диагностика накладных расходов, а не нагрузочная приёмка всего Telegram-пути.
RSS относится к тестовому клиенту/worker, не серверу и не одному workflow.
В историческом Compose-варианте Ansible копирует синтетические inputs с
читаемыми контейнером режимами. В локальном сценарии данные временного
стенда не требуют изменения прав исходников.

## Каналы v1

Общий disposable стенд дополнен отдельной БД/ролями Каналов и ограниченными NATS
identities. prepare/test/remove_brai_channels_test.yml и scope brai_channels_test
используют собственную тестовую композицию без перенастройки рабочих служб.
Поставка Приёма содержит только common.schema.json владельца Каналов.
Runtime Каналов в образ Приёма не входит. Развёртывать Приём отдельно от
согласованного полного Telegram-комплекта по-прежнему запрещено.

## Контакты v1

prepare/test/remove_brai_contacts_test.yml и scope brai_contacts_test дополняют
тот же disposable стенд своей БД/ролями и ограниченными NATS identities.
По умолчанию test повторяет прежние Intake/Channels проверки; для адресного
ретеста новых сценариев есть contacts_test_only=true.

Приём получает только common/api схемы Контактов и необходимые схемы Истории.
Runtime Контактов не включается в образ Приёма. Для contact.resolve настраивается
brai.contacts.v1.resolve.<callerId>, а worker получает отдельное ограниченное
право append.service_contacts для сохранённых фактов audit/complete.
Старые неполные contact-контексты автоматически не переписываются.
Рабочий Telegram сохраняет прежний путь до приёмки полного комплекта.
