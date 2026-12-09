#!/usr/bin/env bash
# ABOUTME: Готовит базы владельцев на новом локальном PostgreSQL для проверки Приёма.
# ABOUTME: Подключение доступно только через Unix socket созданного стендом кластера.
set -euo pipefail

export LD_LIBRARY_PATH="${INTAKE_FIXTURE_PG_LIB:-}"
pg_bin=${INTAKE_FIXTURE_PG_BIN:?Directory with PostgreSQL binaries}
socket=${1:?New PostgreSQL Unix socket directory}
auth=${2:?Specify whether to create the Auth database for the partial run}
[[ $socket == /* && $auth == yes || $socket == /* && $auth == no ]]

psql() { "$pg_bin/psql" -X -U postgres -d postgres -h "$socket" -p 25643 -v ON_ERROR_STOP=1 "$@" >/dev/null; }
psql -f deploy/intake-test-database.sql
owners=(inbox understanding)
if [[ $auth == yes ]]; then owners+=(auth); fi
for service in "${owners[@]}"; do
    psql -c "CREATE ROLE ${service}_test_owner LOGIN PASSWORD 'intake-test'"
    psql -c "CREATE ROLE ${service}_test LOGIN PASSWORD 'intake-test'"
    psql -c "CREATE DATABASE brai_${service}_test OWNER ${service}_test_owner"
    psql -c "REVOKE ALL ON DATABASE brai_${service}_test FROM PUBLIC"
    psql -c "GRANT CONNECT ON DATABASE brai_${service}_test TO ${service}_test"
done
