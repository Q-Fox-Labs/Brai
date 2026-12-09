#!/usr/bin/env bash
# ABOUTME: Создаёт отдельные PG, JetStream и Temporal для прогона настоящих сервисов.
# ABOUTME: Тестовые БД и журналы существуют только в tmpfs собственного namespace.
set -euo pipefail
script=$(realpath "$0")
root=$(git -C "$(dirname "$script")" rev-parse --show-toplevel)
if [[ ${1:-} != --inside ]]; then
    [[ $# == 0 ]] || exit 2
    : "${INTAKE_FIXTURE_PG_BIN:?Directory with initdb, postgres and psql binaries}"
    : "${INTAKE_FIXTURE_NATS:?Path to nats-server}"
    : "${INTAKE_FIXTURE_TEMPORAL:?Path to temporal}"
    : "${PRIMARY_PTB_SOFTWARE:?Read-only admitted software tree (python, venv)}"
    : "${PRIMARY_TEST_WAIT_MS:?Test observation deadline in milliseconds}"
    exec /usr/bin/bwrap --die-with-parent --unshare-net --unshare-pid --new-session \
      --ro-bind / / --proc /proc --dev /dev --perms 1777 --tmpfs /dev/shm --perms 0700 --tmpfs /run \
      --chdir "$root" -- /usr/bin/env -i PATH="$PATH" HOME=/dev/shm TMPDIR=/dev/shm \
      INTAKE_TEST_PARENT_NETNS="$(readlink /proc/self/ns/net)" INTAKE_TEST_DISPOSABLE=1 \
      INTAKE_FIXTURE_PG_BIN="$INTAKE_FIXTURE_PG_BIN" INTAKE_FIXTURE_PG_LIB="${INTAKE_FIXTURE_PG_LIB:-}" \
      INTAKE_FIXTURE_PG_SHARE="${INTAKE_FIXTURE_PG_SHARE:-}" INTAKE_FIXTURE_NATS="$INTAKE_FIXTURE_NATS" \
      INTAKE_FIXTURE_TEMPORAL="$INTAKE_FIXTURE_TEMPORAL" PRIMARY_TEST_WAIT_MS="$PRIMARY_TEST_WAIT_MS" \
      PRIMARY_PTB_SOFTWARE="$PRIMARY_PTB_SOFTWARE" /bin/bash "$script" --inside
fi
[[ $# == 1 && $EUID != 0 && ${INTAKE_TEST_PARENT_NETNS:-} != "$(readlink /proc/self/ns/net)" ]]
[[ $(awk -F: 'NR>2{gsub(/[[:space:]]/,"",$1); print $1}' /proc/net/dev) == lo ]]
stand=$(mktemp -d /dev/shm/primary.XXXXXXXX)
export PRIMARY_DIR="$stand"
pgbin=$INTAKE_FIXTURE_PG_BIN
pg() { LD_LIBRARY_PATH="$INTAKE_FIXTURE_PG_LIB" "$@"; }
pg_args=()
[[ -z $INTAKE_FIXTURE_PG_SHARE ]] || pg_args=(-L "$INTAKE_FIXTURE_PG_SHARE")
pg "$pgbin/initdb" "${pg_args[@]}" -D "$stand/pg" -U postgres --auth-host=scram-sha-256 --auth-local=trust --locale=C --encoding=UTF8 >/dev/null
pg "$pgbin/pg_ctl" -w -D "$stand/pg" -l "$stand/postgres.log" -o "-h 127.0.0.1 -p 25643 -k $stand -c jit=off" start >/dev/null
trap 'pg "$pgbin/pg_ctl" -w -D "$stand/pg" stop >/dev/null' EXIT
psql() { pg "$pgbin/psql" -X -U postgres -d postgres -h "$stand" -p 25643 -v ON_ERROR_STOP=1 "$@" >/dev/null; }
psql -f deploy/intake-test-database.sql
for service in auth inbox understanding; do
    psql -c "CREATE ROLE ${service}_test_owner LOGIN PASSWORD 'intake-test'"
    psql -c "CREATE ROLE ${service}_test LOGIN PASSWORD 'intake-test'"
    psql -c "CREATE DATABASE brai_${service}_test OWNER ${service}_test_owner"
    psql -c "REVOKE ALL ON DATABASE brai_${service}_test FROM PUBLIC"
    psql -c "GRANT CONNECT ON DATABASE brai_${service}_test TO ${service}_test"
done
node services/intake/tests/primary/owners.mjs
