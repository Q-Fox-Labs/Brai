#!/usr/bin/env bash
# ABOUTME: Runs the Intake, Channels and Contacts fixtures on an isolated loopback stack.
# ABOUTME: Uses caller-provided binaries and stops only the processes started by this run.
set -euo pipefail

script=$(realpath -- "$0")
root=$(git -C "$(dirname -- "$script")" rev-parse --show-toplevel)
cd -- "$root"

if [[ $# == 0 ]]; then
    node deploy/components/cli.mjs build channels contacts intake artifacts history
    mkdir -p tmp
    [[ ! -L "$root/tmp" ]] || { printf 'Checkout tmp must be a real directory.\n' >&2; exit 1; }
    fixture=$(mktemp -d /tmp/brai-intake-fixture.XXXXXXXX)
    sandbox_pid=
    cleanup_parent() {
        local rc=$?
        trap - EXIT INT TERM
        if [[ -n "$sandbox_pid" ]]; then
            kill -TERM "$sandbox_pid" 2>/dev/null || true
            wait "$sandbox_pid" 2>/dev/null || true
        fi
        rm -r -- "$fixture" || rc=1
        exit "$rc"
    }
    trap cleanup_parent EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    mkdir "$fixture/checkout-tmp"
    # All test processes and their fixed loopback ports are private to this namespace.
    /usr/bin/bwrap --die-with-parent --unshare-net --unshare-pid --new-session \
        --ro-bind / / --proc /proc --dev /dev --tmpfs /dev/shm \
        --bind "$fixture" "$fixture" --bind "$fixture/checkout-tmp" "$root/tmp" \
        --chdir "$root" -- \
        /usr/bin/bash "$script" --isolated "$fixture" "$(readlink /proc/self/ns/net)" &
    sandbox_pid=$!
    status=0
    wait "$sandbox_pid" || status=$?
    sandbox_pid=
    exit "$status"
fi
if [[ $# != 3 || "$1" != --isolated || "$2" != /tmp/brai-intake-fixture.* ||
      ! "$3" =~ ^net:\[[0-9]+\]$ || "$3" == "$(readlink /proc/self/ns/net)" ||
      "$(awk -F: 'NR > 2 {gsub(/[[:space:]]/,"",$1); print $1}' /proc/net/dev)" != lo ]]; then
    printf 'The integration suite requires its own network namespace.\n' >&2
    exit 1
fi
fixture=$2
parent_netns=$3
pg_bin=${INTAKE_FIXTURE_PG_BIN:-$(pg_config --bindir)}
pg_share=${INTAKE_FIXTURE_PG_SHARE:-}
pg_lib=${INTAKE_FIXTURE_PG_LIB:-}
nats=$(command -v -- "${INTAKE_FIXTURE_NATS:-nats-server}")
temporal=$(command -v -- "${INTAKE_FIXTURE_TEMPORAL:-temporal}")
node=$(command -v -- node)
for program in initdb pg_ctl psql; do
    test -x "$pg_bin/$program" || { printf 'Missing fixture binary: %s\n' "$pg_bin/$program" >&2; exit 1; }
done
if (( EUID == 0 )); then
    printf 'Run the synthetic fixture as an unprivileged user.\n' >&2
    exit 1
fi

pg_data=$fixture/pg
nats_pid=
temporal_pid=
test_pid=

pg() {
    if [[ -n "$pg_lib" ]]; then
        env -i PATH="$PATH" LD_LIBRARY_PATH="$pg_lib" "$@"
    else
        env -i PATH="$PATH" "$@"
    fi
}

stop() {
    if [[ -n "$1" ]]; then
        kill -- "$1" 2>/dev/null || true
        wait "${1#-}" 2>/dev/null || true
    fi
}

cleanup() {
    local rc=$?
    trap - EXIT
    stop "${test_pid:+-$test_pid}"
    stop "$temporal_pid"
    stop "$nats_pid"
    if [[ -s "$pg_data/postmaster.pid" ]] && ! pg "$pg_bin/pg_ctl" -w -D "$pg_data" stop; then
        printf 'Fixture PostgreSQL did not stop cleanly.\n' >&2
        rc=1
    fi
    if (( rc != 0 )); then
        for log in "$fixture"/{postgres,nats,temporal}.log; do
            if [[ -f "$log" ]]; then
                tail -n 20 -- "$log" >&2
            fi
        done
    fi
    exit "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# The historical test files use fixed loopback ports for SQL, NATS and owners.
# Keep Temporal off its usual port, which belongs to the installed instance.
if [[ -n $(ss -H -ltn '( sport = :25643 or sport = :24343 or sport = :17233 or sport = :38114 or sport = :38115 )') ]]; then
    printf 'A fixture port is occupied. Existing listeners were left alone.\n' >&2
    exit 1
fi
wait_for_listener() {
    local port=$1 pid=$2 listener
    while true; do
        listener=$(ss -H -ltnp "sport = :$port")
        if [[ -n "$listener" ]]; then
            if [[ "$listener" != *"127.0.0.1:$port"* ||
                  ( "$listener" == *"pid="* && "$listener" != *"pid=$pid,"* ) ]]; then
                printf 'Port %s was claimed by a process outside the fixture.\n' "$port" >&2
                exit 1
            fi
            # A new listener can appear in netlink before ss sees the process fd.
            if [[ "$listener" == *"pid=$pid,"* ]]; then return; fi
        fi
        kill -0 "$pid"
        sleep 1
    done
}

mkdir "$fixture/socket"
share_args=()
if [[ -n "$pg_share" ]]; then share_args=(-L "$pg_share"); fi
pg "$pg_bin/initdb" "${share_args[@]}" -D "$pg_data" -U postgres \
    --locale=C --encoding=UTF8 --auth-local=trust --auth-host=scram-sha-256
pg "$pg_bin/pg_ctl" -w -D "$pg_data" -l "$fixture/postgres.log" \
    -o "-h 127.0.0.1 -p 25643 -k $fixture/socket" start
read -r postgres_pid < "$pg_data/postmaster.pid"
wait_for_listener 25643 "$postgres_pid"
pg "$pg_bin/psql" -X -v ON_ERROR_STOP=1 -U postgres -h "$fixture/socket" -p 25643 \
    -d postgres -f deploy/intake-test-database.sql

sed -e 's|^port: 4222$|listen: "127.0.0.1:24343"|' \
    -e "s|store_dir: \"/data\"|store_dir: \"$fixture/nats\"|" \
    deploy/intake-test-nats.conf > "$fixture/nats.conf"
env -i PATH="$PATH" "$nats" --config "$fixture/nats.conf" > "$fixture/nats.log" 2>&1 &
nats_pid=$!
touch "$fixture/temporal.toml"
env -i PATH="$PATH" "$temporal" --config-file "$fixture/temporal.toml" server start-dev \
    --headless --ip 127.0.0.1 --port 17233 --namespace intake_test \
    --db-filename "$fixture/temporal.db" > "$fixture/temporal.log" 2>&1 &
temporal_pid=$!

wait_for_listener 24343 "$nats_pid"
wait_for_listener 17233 "$temporal_pid"
until env -i PATH="$PATH" "$temporal" --config-file "$fixture/temporal.toml" \
    operator cluster health --address 127.0.0.1:17233 > /dev/null 2>&1; do
    kill -0 "$temporal_pid"
    sleep 1
done

run_suite() {
    local code=0
    setsid env -i PATH="$PATH" TMPDIR="$fixture" \
        INTAKE_TEST_DISPOSABLE=1 INTAKE_TEST_PARENT_NETNS="$parent_netns" \
        INTAKE_TEST_DATABASE_URL=postgresql://intake_test:intake-test@127.0.0.1:25643/brai_intake_test \
        INTAKE_TEST_OWNER_DATABASE_URL=postgresql://intake_test_owner:intake-test@127.0.0.1:25643/brai_intake_test \
        INTAKE_TEST_NATS_URL=nats://fixture:intake-test@127.0.0.1:24343 \
        INTAKE_TEST_ROLE=intake_test INTAKE_TEST_TEMPORAL_ADDRESS=127.0.0.1:17233 \
        "$node" --test --test-concurrency=1 --test-reporter=tap "$@" > "$fixture/suite.tap" 2>&1 &
    test_pid=$!
    wait "$test_pid" || code=$?
    test_pid=
    cat "$fixture/suite.tap"
    if (( code != 0 )); then return "$code"; fi
    grep -qx '# skipped 0' "$fixture/suite.tap"
}

run_suite services/intake/tests/integration/{intake,workflow,owners,benchmark,recovery}.test.mjs
run_suite services/channels/tests/integration/{service,uuid}.test.mjs services/intake/tests/integration/channels.test.mjs
run_suite services/contacts/tests/integration/service.test.mjs services/intake/tests/integration/contacts.test.mjs
