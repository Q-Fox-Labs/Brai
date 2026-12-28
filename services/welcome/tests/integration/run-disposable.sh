#!/usr/bin/env bash
# ABOUTME: Создаёт одноразовые базы для проверки обрыва связи с Welcome.
# ABOUTME: Запускает только локальные процессы в отдельной сети и временной файловой системе.
set -euo pipefail
umask 077
cd "$(dirname "$(realpath "$0")")/../../../.."
if (( EUID == 0 )); then
    echo 'Запустите проверку от непривилегированного пользователя.' >&2
    exit 1
fi
if [[ $# == 0 ]]; then
    pg_bin=${WELCOME_FIXTURE_PG_BIN:-$(pg_config --bindir)}
    nats=$(command -v -- "${WELCOME_FIXTURE_NATS_BIN:-nats-server}")
    exec env -i PATH="$PATH" HOME=/tmp LANG=C.UTF-8 PG_BIN="$pg_bin" NATS_EXE="$nats" \
        LD_LIBRARY_PATH="${WELCOME_FIXTURE_PG_LIB:-}" NET_OUTER="$(readlink /proc/self/ns/net)" \
        bwrap --die-with-parent --new-session --unshare-net --unshare-ipc --unshare-pid \
        --ro-bind / / --proc /proc --dev /dev --perms 1777 --tmpfs /dev/shm --tmpfs /tmp \
        --tmpfs /run --chdir "$PWD" -- bash services/welcome/tests/integration/run-disposable.sh --isolated
fi
[[ $# == 1 && $1 == --isolated && "$NET_OUTER" =~ ^net:\[[0-9]+\]$ ]]
[[ "$NET_OUTER" != "$(readlink /proc/self/ns/net)" ]]
[[ "$(awk -F: 'NR>2{gsub(/[[:space:]]/,"",$1);print $1}' /proc/net/dev)" == lo ]]
export PGHOST=/tmp/socket PGPORT=15324 PGUSER=welcome_fixture_root PGDATABASE=postgres
mkdir -m 700 "$PGHOST"
"$PG_BIN/initdb" -D /tmp/db -U "$PGUSER" -A trust --locale=C.UTF-8 --encoding=UTF8 >/dev/null
"$PG_BIN/pg_ctl" -D /tmp/db -l /tmp/pglog -o "-k $PGHOST -h 127.0.0.1 -p $PGPORT -F" -w start
trap '"$PG_BIN/pg_ctl" -D /tmp/db -m fast -w stop' EXIT
"$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -f services/auth/tests/integration/init.sql
"$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE welcome_owner LOGIN;
CREATE ROLE welcome_app LOGIN;
CREATE DATABASE brai_welcome_test OWNER welcome_owner;
CREATE ROLE welcome_dialogues_owner LOGIN NOINHERIT;
CREATE ROLE welcome_dialogues_a LOGIN NOINHERIT;
CREATE DATABASE welcome_dialogues_fixture OWNER welcome_dialogues_owner;
SQL
AUTH_DATABASE_URL="postgresql://auth_owner@127.0.0.1:$PGPORT/brai_auth_test" \
    AUTH_SECRET=synthetic-internal-fixture-auth-secret AUTH_ORIGIN=https://fixture.example \
    AUTH_APP_ROLE=auth_app AUTH_OWNER_ROLE=auth_owner AUTH_IDENTITY_MODE=telegram node services/auth/dist/migrate.js
WELCOME_MIGRATION_DATABASE_URL="postgresql://welcome_owner@127.0.0.1:$PGPORT/brai_welcome_test" \
    WELCOME_DATABASE_ROLE=welcome_app WELCOME_ENABLE_ON_FIRST_INSTALL=true node services/welcome/src/migrate.mjs
node services/welcome/tests/integration/recovery.mjs
