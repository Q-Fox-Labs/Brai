# Проверка основного Telegram-маршрута

## Вход через настоящий polling и восстановление Входящих

Из корня соответствующего worktree запустите `services/intake/tests/primary/launch-owners.sh` от непривилегированного пользователя. Требуются собранные пакеты Auth, Channels, Contacts, Inbox, Intake, Understanding, Artifacts и History, Bubblewrap с доступным network namespace, FFmpeg с flite и libopus, Node из окружения проекта и установленные зависимости. Укажите пути к программам в переменных окружения.

| Переменная | Вход |
| --- | --- |
| `INTAKE_FIXTURE_PG_BIN` | Каталог `initdb`, `postgres`, `pg_ctl` и `psql` |
| `INTAKE_FIXTURE_PG_SHARE`, `INTAKE_FIXTURE_PG_LIB` | Каталоги share и динамических библиотек при использовании перемещённой поставки PostgreSQL |
| `INTAKE_FIXTURE_NATS`, `INTAKE_FIXTURE_TEMPORAL` | Исполняемые `nats-server` с JetStream и `temporal` с `server start-dev` |
| `PRIMARY_PTB_SOFTWARE` | Каталог установленной программной поставки с `python/bin/python3.14` и `site-packages/telegram` |
| `PRIMARY_TEST_WAIT_MS` | Время, отведённое на каждое ожидание проверяемого события |

Стенд создаёт новую loopback-сеть, PID namespace и временные базы. Python Telegram Bot получает два текста, документ и синтезированное голосовое сообщение на локальном Bot API. ReleaseGate и журнал gateway сохраняют исходные события, а штатный мост Hermes публикует их в JetStream после взаимной проверки Unix peer. Проверка останавливает Inbox, дожидается регистрации четырёх пакетов и возвращает процесс на прежнюю базу. После этого она сверяет идентификаторы тех же пакетов, каналы, контакты, собственные и чужие права чтения, ссылки на вложения, SHA-256 и размеры оригиналов и четыре квитанции Understanding.

Значение `verified-through-inbox` означает прохождение этих проверок. Последние три поля результата сообщают об охвате нативного Hermes, памяти и исходящей доставки. Исходный код драйвера связывает настоящий ReleaseGate с отобранными PTB updates и создаёт описание события для IntakeIngress. Проверка полного адаптера и личных worker требует следующего прогона.

## Полный прогон

Команда `node services/intake/tests/primary/run.mjs /var/lib/brai-tests/telegram/<UUID>/workflow/primary.json` предназначена для одноразового операторского процесса. Ей нужны два активных синтетических профиля с разными системными UID и темами, настоящий GatewayRunner с локальным Telegram Bot API, личные Hermes workers, профильный модельный порт, защищённый memory gateway с реальным MemOS, тестовый NATS и Temporal. Полевой контракт входных данных проверяет функция `validate` в `run.mjs`. Для чтения журналов и памяти каждого искусственного профиля процесс меняет UID перед запуском `owner.py`.

Проверяются два отдельных владельца, реальные ответы из личных native sessions, память и ACL, успешная доставка, потеря внешней квитанции, повтор, защита от второго сообщения и конфликт входа. Признак успешного полного прогона — итоговая запись `state=verified` с `nativeAndMemory=true` и `deliveryUnknown=true`. У штатной квалификации native-кандидата в Admin собственная квитанция, содержащая точный Git SHA и digest закрытого входа.

Локальный HTTP-протокол Telegram можно проверить отдельно:

```sh
node --test services/intake/tests/primary/telegram.test.mjs
```
