#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
EXPECTED_BRANCH='backend-dev'
EXPECTED_HEAD='e9f40524b39b5fee48fd7e94e8f887cb35118584'
IMPLEMENTATION_CHECKPOINT="$HOME/62.2-6-checkpoints/62.2-6-20261217-1328-final-implementation/TASK_62.2-6-final-checkpoint.tar.gz"
EXPECTED_IMPLEMENTATION_CHECKPOINT_SHA='c39f3221706978731c49fe018aa50271e08e24704969822f72ae754fcec4a83d'
LATEST_CLOSURE_CHECKPOINT="$HOME/62.2-6-checkpoints/62.2-6b-20261218-final/TASK_62.2-6B-final-source-and-evidence.tar.gz"
EXPECTED_LATEST_CLOSURE_CHECKPOINT_SHA='91e4e890525ed1dfcfb0a464354131cacd95d13e78e851623515b92e0e0de74d'
EXPECTED_IMAGE_ID='sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c'
# Current hashes for the owner-authorized correctness fix and integration coverage.
EXPECTED_CONSUME_SERVICE_SHA='ae261dfa9fe6489c52d1901221899e9fc16c5b3f378ec5f1cf99176936a04e3e'
EXPECTED_INTEGRATION_TEST_SHA='50af94ed499abd3526c4f9a853f4dae64d935718660fda2e061937da107b6658'
EXPECTED_ACCEPTANCE_DOC_SHA='f5abb3efdae083154470896c794e853f25b7d27fb947b2e43731a2e4afb06e18'
EXPECTED_BACKEND_PACKAGE_SHA='d2a4837d187bbe20dc9aec99387001d80796f87cef8361e9a4231eb13e7abe66'
MIN_START_KIB=20971520
MIN_FLOOR_KIB=10485760
MAX_STEP_SECONDS=900
DOCKER=(docker --context desktop-linux)

for docker_override in DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_API_VERSION DOCKER_CONFIG; do
  if [[ -n "${!docker_override:-}" ]]; then
    echo "BLOCKED: clear unsafe ambient Docker override ${docker_override} before running acceptance" >&2
    exit 19
  fi
done
if [[ -n "${DOCKER_CONTEXT:-}" && "$DOCKER_CONTEXT" != desktop-linux ]]; then
  echo 'BLOCKED: ambient DOCKER_CONTEXT must be desktop-linux' >&2; exit 19
fi
export DOCKER_CONTEXT=desktop-linux

if [[ "$(git -C "$ROOT" branch --show-current)" != "$EXPECTED_BRANCH" ]]; then
  echo 'BLOCKED: unexpected Git branch' >&2; exit 20
fi
if [[ "$(git -C "$ROOT" rev-parse HEAD)" != "$EXPECTED_HEAD" ]]; then
  echo 'BLOCKED: unexpected Git HEAD' >&2; exit 20
fi

available_kib() { df -Pk "$ROOT" | awk 'NR==2 {print $4}'; }
check_disk() {
  local free
  free="$(available_kib)"
  if (( free < MIN_FLOOR_KIB )); then echo "STOP: disk below 10 GiB floor (${free} KiB)" >&2; exit 21; fi
  if [[ "${1:-floor}" == start ]] && (( free < MIN_START_KIB )); then echo "BLOCKED: need 20 GiB free before acceptance (${free} KiB)" >&2; exit 21; fi
}
check_disk start

verify_source_integrity() {
  [[ -f "$IMPLEMENTATION_CHECKPOINT" ]] || { echo 'BLOCKED: original implementation checkpoint missing' >&2; return 22; }
  [[ "$(shasum -a 256 "$IMPLEMENTATION_CHECKPOINT" | awk '{print $1}')" == "$EXPECTED_IMPLEMENTATION_CHECKPOINT_SHA" ]] \
    || { echo 'BLOCKED: original implementation checkpoint hash mismatch' >&2; return 22; }
  [[ -f "$LATEST_CLOSURE_CHECKPOINT" ]] || { echo 'BLOCKED: latest durable TASK 62.2-6B checkpoint missing' >&2; return 22; }
  [[ "$(shasum -a 256 "$LATEST_CLOSURE_CHECKPOINT" | awk '{print $1}')" == "$EXPECTED_LATEST_CLOSURE_CHECKPOINT_SHA" ]] \
    || { echo 'BLOCKED: latest durable TASK 62.2-6B checkpoint hash mismatch' >&2; return 22; }

  tar -xOf "$IMPLEMENTATION_CHECKPOINT" ./source-hashes-after.txt \
    | awk '$2 != "backend/src/services/host-agent/launch-grant.service.ts" && $2 != "backend/tests/migrations.integration.test.mjs" && $2 != "docs/TASK_62.2-6_FINAL_ACCEPTANCE.md"' \
    | (cd "$ROOT" && shasum -a 256 -c -)
  tar -xOf "$LATEST_CLOSURE_CHECKPOINT" evidence/task-files.sha256 \
    | awk -v current_service_sha="$EXPECTED_CONSUME_SERVICE_SHA" '
      $2 == "backend/src/services/host-agent/launch-grant.service.ts" {
        print current_service_sha "  " $2
        next
      }
      $2 != "backend/package.json" &&
      $2 != "backend/tests/migrations.integration.test.mjs" &&
      $2 != "scripts/task-62.2-6b-postgres-acceptance.sh" &&
      $2 != "docs/TASK_62.2-6_FINAL_ACCEPTANCE.md" {
        print
      }
    ' \
    | (cd "$ROOT" && shasum -a 256 -c -)
  [[ "$(shasum -a 256 "$ROOT/backend/src/services/host-agent/launch-grant.service.ts" | awk '{print $1}')" == "$EXPECTED_CONSUME_SERVICE_SHA" ]] \
    || { echo 'BLOCKED: authorized consume-service source hash mismatch' >&2; return 23; }
  [[ "$(shasum -a 256 "$ROOT/backend/tests/migrations.integration.test.mjs" | awk '{print $1}')" == "$EXPECTED_INTEGRATION_TEST_SHA" ]] \
    || { echo 'BLOCKED: PostgreSQL integration test source hash mismatch' >&2; return 23; }
  [[ "$(shasum -a 256 "$ROOT/docs/TASK_62.2-6_FINAL_ACCEPTANCE.md" | awk '{print $1}')" == "$EXPECTED_ACCEPTANCE_DOC_SHA" ]] \
    || { echo 'BLOCKED: acceptance record hash mismatch' >&2; return 23; }
  [[ "$(shasum -a 256 "$ROOT/backend/package.json" | awk '{print $1}')" == "$EXPECTED_BACKEND_PACKAGE_SHA" ]] \
    || { echo 'BLOCKED: backend test-script package hash mismatch' >&2; return 23; }
}

verify_source_integrity

expected_migrations=$(cat <<'EOF'
b7fa23168ee626c0deb4ce5a66a67bf0b27d893b0a56b6c2ea2d41bfaa2136a5  backend/prisma/migrations/20260816170345_init_database/migration.sql
e7ae74a25210b5d816bd25ab0daaab43383feca0d864de048245b57c587023f3  backend/prisma/migrations/20260817071805_sync_schema_with_drawsql/migration.sql
4a6a1cb5d73287af8cc369a9569eca997996294a92dba00cefc22641e3e1a36f  backend/prisma/migrations/20260915073345_add_submission_result_output/migration.sql
4cd308337834c0eb8bf0c294f8025ccd5a346d8b0a1991f1778c9060d1b4e103  backend/prisma/migrations/20261013000000_add_roadmap_progress/migration.sql
ec740954151b383c328c920a830478fdbbe7ac7570a182e3447faf769c2775d5  backend/prisma/migrations/20261014000000_backend_reliability/migration.sql
a7b033ea34d427cd955c223246181b929946a89b84353dfc3bc7c2cbcf32e464  backend/prisma/migrations/20261019000000_account_security/migration.sql
68be7e5bbc88bf94e4b7737c330f20f295f7085ba09aa4a28550ec9f5cb9a252  backend/prisma/migrations/20261023000000_playground_run_history/migration.sql
1c97d51b3780aae2d2904e8b338fdb89d63381a30afe604efd2dc3dcd5e359f9  backend/prisma/migrations/20261209000000_execution_persistence_foundation/migration.sql
4f4b8726b2342ca309797a6de3c16e3de507e6972edfc088679fdcd53e6b8b7f  backend/prisma/migrations/20261210000000_worker_registry_identity/migration.sql
8165500b40e117e3a20036d929da870af07390aa553ac55f24f133e6603f34a3  backend/prisma/migrations/20261211000000_build_claim_idempotency/migration.sql
2f338b21c241294e7dfbdd01549338ca9f29df09c8feac7b29ea8a889c352a88  backend/prisma/migrations/20261212000000_host_agent_authority/migration.sql
2276ab1ec3b65d3cd9c59abbe692372f6541552aa9bdd5002efcd2ff14c68689  backend/prisma/migrations/20261216000000_host_agent_registration_authorization/migration.sql
f59ebcecfe81add6aa88722984d9bd976f8ad674da3f5cd82f4471f8defe4675  backend/prisma/migrations/20261217000000_host_agent_active_incarnation_unique_index/migration.sql
877864c071f4e6c292a1968dc89c3f52b27b754e92a0f7a91ede33f654233917  backend/prisma/migrations/20261217000001_host_agent_registration_status_lease_index/migration.sql
8b5b157f1c0ab6ae274f2077b4831fa4c4c2d3ced4b56256b953f84022b64889  backend/prisma/migrations/20261217193000_jhlp2_launch_grant_bindings/migration.sql
EOF
)
printf '%s\n' "$expected_migrations" | (cd "$ROOT" && shasum -a 256 -c -)
verify_migrations() {
  printf '%s\n' "$expected_migrations" | (cd "$ROOT" && shasum -a 256 -c -)
  [[ "$(find "$ROOT/backend/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" == 15 ]] \
    || { echo 'BLOCKED: expected exactly 15 migration directories' >&2; return 23; }
}
verify_migrations

docker_context_host="$("${DOCKER[@]}" context inspect desktop-linux --format '{{(index .Endpoints "docker").Host}}')"
[[ "$docker_context_host" == "unix://$HOME/.docker/run/docker.sock" ]] \
  || { echo "BLOCKED: desktop-linux context is not the local Docker Desktop socket ($docker_context_host)" >&2; exit 24; }
docker_context_server="$("${DOCKER[@]}" info --format '{{.ServerVersion}}')"
[[ "$docker_context_server" == '29.0.1' ]] || { echo "BLOCKED: Docker Server 29.0.1 required, observed $docker_context_server" >&2; exit 24; }
image_id="$("${DOCKER[@]}" image inspect "$EXPECTED_IMAGE_ID" --format '{{.Id}}')"
[[ "$image_id" == "$EXPECTED_IMAGE_ID" ]] || { echo 'BLOCKED: verified local image ID is unavailable; script will not pull images' >&2; exit 24; }
image_tags="$("${DOCKER[@]}" image inspect "$EXPECTED_IMAGE_ID" --format '{{range .RepoTags}}{{println .}}{{end}}')"
grep -Fxq 'postgres:15-alpine' <<<"$image_tags" || { echo 'BLOCKED: verified image ID is not associated with postgres:15-alpine' >&2; exit 24; }

RUN_ID="$(uuidgen | tr '[:upper:]' '[:lower:]' | tr -d '-')"
export ACCEPTANCE_RUN_ID="$RUN_ID"
NAME="judge-62-2-6b-${RUN_ID}"
LOG_DIR=''
TEMP_DIR=''
cleanup_preflight_files() {
  local rc=$?
  trap - EXIT INT TERM
  if [[ -n "$TEMP_DIR" && -d "$TEMP_DIR" ]]; then rm -rf "$TEMP_DIR" || rc=1; fi
  [[ -z "$LOG_DIR" ]] || echo "Acceptance logs: $LOG_DIR"
  exit "$rc"
}
trap cleanup_preflight_files EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
LOG_DIR="$(mktemp -d "$HOME/62.2-6b-acceptance-logs.XXXXXX")"
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/62.2-6b-acceptance.XXXXXX")"
chmod 700 "$LOG_DIR"
EXPECTED_HISTORY="$TEMP_DIR/expected-migrations.txt"
printf '%s\n' "$expected_migrations" | awk '{n=split($2,path,"/"); print path[n-1], $1}' | LC_ALL=C sort >"$EXPECTED_HISTORY"
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
ACTIVE_COMMAND_PID=''
ACTIVE_MONITOR_PID=''
GLOBAL_DISK_MONITOR_PID=''
OUTER_CONTAINER_ID=''
SCRIPT_PID="$$"

terminate_process_tree() {
  local parent="$1" child
  while IFS= read -r child; do
    [[ -n "$child" ]] || continue
    terminate_process_tree "$child"
  done < <(pgrep -P "$parent" 2>/dev/null || true)
  kill -TERM "$parent" 2>/dev/null || true
}

stop_active_processes() {
  if [[ -n "$ACTIVE_COMMAND_PID" ]] && kill -0 "$ACTIVE_COMMAND_PID" 2>/dev/null; then
    terminate_process_tree "$ACTIVE_COMMAND_PID"
    wait "$ACTIVE_COMMAND_PID" 2>/dev/null || true
  fi
  if [[ -n "$ACTIVE_MONITOR_PID" ]] && kill -0 "$ACTIVE_MONITOR_PID" 2>/dev/null; then
    terminate_process_tree "$ACTIVE_MONITOR_PID"
    wait "$ACTIVE_MONITOR_PID" 2>/dev/null || true
  fi
  ACTIVE_COMMAND_PID=''
  ACTIVE_MONITOR_PID=''
}

start_global_disk_guard() {
  local free
  (
    while kill -0 "$SCRIPT_PID" 2>/dev/null; do
      free="$(available_kib)"
      if (( free < MIN_FLOOR_KIB )); then
        echo "STOP: disk below 10 GiB floor (${free} KiB)" >"$LOG_DIR/disk-floor-stop.log"
        if [[ -n "$ACTIVE_COMMAND_PID" ]] && kill -0 "$ACTIVE_COMMAND_PID" 2>/dev/null; then
          terminate_process_tree "$ACTIVE_COMMAND_PID"
        fi
        kill -TERM "$SCRIPT_PID" 2>/dev/null || true
        exit 0
      fi
      sleep 1
    done
  ) &
  GLOBAL_DISK_MONITOR_PID=$!
}

cleanup_run_containers() {
  local ids id inspection
  ids="$("${DOCKER[@]}" ps -aq --no-trunc --filter 'label=judge.acceptance=task-62.2-6b' --filter "label=judge.acceptance.run=$RUN_ID")" || {
    echo 'Cleanup failure: could not list run-labeled Docker containers' >>"$LOG_DIR/cleanup.log"
    return 1
  }
  for id in $ids; do
    inspection="$("${DOCKER[@]}" inspect --type container --format \
      '{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "judge.acceptance"}}|{{index .Config.Labels "judge.acceptance.run"}}' "$id")" || {
      echo "Cleanup failure: could not inspect run-labeled container $id" >>"$LOG_DIR/cleanup.log"
      return 1
    }
    local actual_id name image acceptance_label run_label
    IFS='|' read -r actual_id name image acceptance_label run_label <<<"$inspection"
    [[ "$actual_id" == "$id" && "$image" == "$EXPECTED_IMAGE_ID" \
      && "$acceptance_label" == 'task-62.2-6b' && "$run_label" == "$RUN_ID" ]] || {
      echo "Cleanup failure: identity/image/labels did not match current run for $id; refused removal" >>"$LOG_DIR/cleanup.log"
      return 1
    }
    case "$name" in
      "/$NAME"|"/judge-be21-${RUN_ID}-"*) ;;
      *) echo "Cleanup failure: unexpected run-labeled container name $name; refused removal" >>"$LOG_DIR/cleanup.log"; return 1 ;;
    esac
    "${DOCKER[@]}" rm -f "$actual_id" >>"$LOG_DIR/cleanup.log" 2>&1 || {
      echo "Cleanup failure: failed to remove verified container $actual_id" >>"$LOG_DIR/cleanup.log"
      return 1
    }
  done
  local remaining
  remaining="$("${DOCKER[@]}" ps -aq --no-trunc --filter 'label=judge.acceptance=task-62.2-6b' --filter "label=judge.acceptance.run=$RUN_ID")" || return 1
  [[ -z "$remaining" ]] || { echo "Cleanup failure: run containers remain: $remaining" >>"$LOG_DIR/cleanup.log"; return 1; }
}

redact_logs() {
  local log_file
  for log_file in "$LOG_DIR"/*; do
    [[ -f "$log_file" ]] || continue
    [[ "$log_file" == *.redacted ]] && continue
    sed -E \
      -e "s/${POSTGRES_PASSWORD}/[REDACTED_DB_PASSWORD]/g" \
      -e 's#postgresql://postgres:[^@[:space:]]+@127[.]0[.]0[.]1:[0-9]+#postgresql://postgres:[REDACTED]@127.0.0.1:[PORT]#g' \
      "$log_file" >"${log_file}.redacted" || return 1
  done
}

cleanup() {
  local rc=$?
  local cleanup_failed=0
  trap - EXIT INT TERM
  if [[ -n "$GLOBAL_DISK_MONITOR_PID" ]] && kill -0 "$GLOBAL_DISK_MONITOR_PID" 2>/dev/null; then
    kill "$GLOBAL_DISK_MONITOR_PID" 2>/dev/null || true
    wait "$GLOBAL_DISK_MONITOR_PID" 2>/dev/null || true
  fi
  stop_active_processes || { echo 'Cleanup failure: active command tree did not stop' >&2; cleanup_failed=1; }
  if [[ -f "$LOG_DIR/disk-floor-stop.log" ]] && (( rc == 0 )); then rc=21; fi
  # Preserve startup/runtime diagnostics before removing the
  # exact outer disposable container on failed acceptance.
  if (( rc != 0 )) && [[ "${OUTER_CONTAINER_ID:-}" =~ ^[a-f0-9]{64}$ ]]; then
    local diagnostic_identity
    diagnostic_identity="$("${DOCKER[@]}" inspect --type container \
      --format '{{.Id}}|{{.Name}}|{{.Image}}|{{index .Config.Labels "judge.acceptance"}}|{{index .Config.Labels "judge.acceptance.run"}}' \
      "$OUTER_CONTAINER_ID" 2>/dev/null)" || diagnostic_identity=''

    if [[ "$diagnostic_identity" == "$OUTER_CONTAINER_ID|/$NAME|$EXPECTED_IMAGE_ID|task-62.2-6b|$RUN_ID" ]]; then
      "${DOCKER[@]}" logs --tail 300 "$OUTER_CONTAINER_ID" \
        >"$LOG_DIR/postgres-container.log" 2>&1 || true

      "${DOCKER[@]}" inspect --type container \
        --format '{{json .State}}' "$OUTER_CONTAINER_ID" \
        >"$LOG_DIR/postgres-container-state.txt" 2>&1 || true
    else
      echo 'Diagnostic capture skipped: container identity not verified' \
        >>"$LOG_DIR/postgres-readiness.log"
    fi
  fi

  cleanup_run_containers || { echo 'Cleanup failure: inspect cleanup.log; disposable containers may remain' >&2; cleanup_failed=1; }
  redact_logs || { echo 'Cleanup failure: could not create redacted sharing logs' >&2; cleanup_failed=1; }
  if [[ -n "${TEMP_DIR:-}" && -d "$TEMP_DIR" ]]; then rm -rf "$TEMP_DIR" || { echo 'Cleanup failure: temporary directory remains' >&2; cleanup_failed=1; }; fi
  echo "Acceptance logs: $LOG_DIR"
  if (( rc != 0 )); then
    echo "Acceptance execution failed (exit $rc); inspect execution logs." >&2
  fi
  if (( cleanup_failed != 0 )); then
    echo 'Acceptance cleanup reported a failure; inspect cleanup diagnostics.' >&2
    if (( rc == 0 )); then rc=1; fi
  else
    echo 'Acceptance cleanup completed successfully.'
  fi
  exit "$rc"
}
handle_signal() {
  local code="$1"
  trap - INT TERM
  stop_active_processes || true
  exit "$code"
}
trap cleanup EXIT
trap 'handle_signal 130' INT
trap 'handle_signal 143' TERM
start_global_disk_guard

OUTER_CONTAINER_ID="$("${DOCKER[@]}" create --pull=never --name "$NAME" \
  --label 'judge.acceptance=task-62.2-6b' --label "judge.acceptance.run=$RUN_ID" \
  --memory 1g --cpus 2 --pids-limit 256 \
  --tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=2g \
  -p 127.0.0.1::5432 -e "POSTGRES_PASSWORD=$POSTGRES_PASSWORD" \
  -e POSTGRES_DB=postgres "$EXPECTED_IMAGE_ID")"
[[ "$OUTER_CONTAINER_ID" =~ ^[a-f0-9]{64}$ ]] || { echo 'Invalid identity returned for outer disposable container' >&2; exit 25; }
"${DOCKER[@]}" start "$OUTER_CONTAINER_ID" >"$LOG_DIR/container-id.txt" 2>&1
# The official PostgreSQL entrypoint may start a temporary
# socket-only server during initialization.
# Require the final TCP listener and an authenticated SQL query.
POSTGRES_READY=0
POSTGRES_READY_DEADLINE=$(( $(date +%s) + 90 ))

while (( $(date +%s) < POSTGRES_READY_DEADLINE )); do
  check_disk floor

  if ! container_running="$("${DOCKER[@]}" inspect \
    --type container \
    --format '{{.State.Running}}' \
    "$OUTER_CONTAINER_ID")"; then
    echo 'PostgreSQL container inspection failed' >&2
    exit 25
  fi

  if [[ "$container_running" != 'true' ]]; then
    echo 'PostgreSQL container stopped before readiness' >&2
    exit 25
  fi

  if "${DOCKER[@]}" exec "$OUTER_CONTAINER_ID" \
    pg_isready -h 127.0.0.1 -p 5432 \
    -U postgres -d postgres -t 2 \
    >>"$LOG_DIR/postgres-readiness.log" 2>&1; then

    if readiness_result="$("${DOCKER[@]}" exec \
      "$OUTER_CONTAINER_ID" sh -c \
      'PGPASSWORD="$POSTGRES_PASSWORD" PGCONNECT_TIMEOUT=2 PGOPTIONS="-c statement_timeout=2000" exec psql -X -w -h 127.0.0.1 -p 5432 -U postgres -d postgres -v ON_ERROR_STOP=1 -At -c "SELECT 1"' \
      2>>"$LOG_DIR/postgres-readiness.log")"; then

      if [[ "$readiness_result" == '1' ]]; then
        POSTGRES_READY=1
        break
      fi
    fi
  fi

  sleep 0.5
done

if (( POSTGRES_READY != 1 )); then
  echo 'PostgreSQL TCP/SQL readiness deadline exceeded' >&2
  exit 25
fi

echo 'POSTGRES_TCP_SQL_READINESS_PASS' \
  | tee -a "$LOG_DIR/postgres-readiness.log"
PORT_TEXT="$("${DOCKER[@]}" port "$NAME" 5432/tcp)"
PORT="${PORT_TEXT##*:}"
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo 'Invalid loopback port mapping' >&2; exit 25; }
BASE_URL="postgresql://postgres:${POSTGRES_PASSWORD}@127.0.0.1:${PORT}"
"${DOCKER[@]}" exec "$OUTER_CONTAINER_ID" sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" PGCONNECT_TIMEOUT=2 PGOPTIONS="-c statement_timeout=2000" exec psql -X -w -h 127.0.0.1 -p 5432 -U postgres -d postgres -v ON_ERROR_STOP=1 -At -c "SELECT version()"' \
  >"$LOG_DIR/postgresql-version.txt" \
  2>>"$LOG_DIR/postgres-readiness.log"

[[ -s "$LOG_DIR/postgresql-version.txt" ]] || {
  echo 'PostgreSQL version query returned empty output' >&2
  exit 25
}

echo 'POSTGRES_VERSION_QUERY_PASS' 
verify_history() {
  local database="$1" expected_file="$2" actual_file="$3"
  "${DOCKER[@]}" exec "$NAME" psql -U postgres -d "$database" -v ON_ERROR_STOP=1 -At -c \
    "SELECT \"migration_name\" || ' ' || \"checksum\" FROM \"_prisma_migrations\" ORDER BY \"migration_name\"" >"$actual_file"
  diff -u "$expected_file" "$actual_file"
  "${DOCKER[@]}" exec "$NAME" psql -U postgres -d "$database" -v ON_ERROR_STOP=1 -At -c \
    'SELECT bool_and("finished_at" IS NOT NULL AND "rolled_back_at" IS NULL) FROM "_prisma_migrations"' | grep -qx t
}
capture_legacy_business_snapshot() {
  local database="$1" output="$2"
  local query
  query=$(cat <<'SQL'
    SELECT jsonb_build_object('kind', 'user', 'id', id::text, 'name', name, 'email', email, 'role', role::text,
      'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text AS record
    FROM users WHERE id = '10000000-0000-4000-8000-000000000001'::uuid
    UNION ALL
    SELECT jsonb_build_object('kind', 'problem', 'id', id::text, 'title', title, 'slug', slug, 'description', description,
      'difficulty', difficulty::text, 'timeLimit', "timeLimit", 'memoryLimit', "memoryLimit", 'isActive', "isActive", 'checkerType', "checkerType"::text)::text
    FROM problems WHERE id = '20000000-0000-4000-8000-000000000001'::uuid
    ORDER BY record
SQL
)
  "${DOCKER[@]}" exec "$NAME" psql -U postgres -d "$database" -v ON_ERROR_STOP=1 -At -c "$query" >"$output"
}
verify_migration_tap() {
  local log="$1"
  grep -Fxq '# Subtest: BE-2.1 migrations preserve legacy data and enforce persistence primitives' "$log" \
    && grep -Fxq 'ok 1 - BE-2.1 migrations preserve legacy data and enforce persistence primitives' "$log" \
    && grep -Fxq -e '# TASK_62.2-6B_JHLP2_COVERAGE_EXECUTED' -e '# \# TASK_62.2-6B_JHLP2_COVERAGE_EXECUTED' "$log" \
    && grep -Fxq '# tests 1' "$log" \
    && grep -Fxq '# pass 1' "$log" \
    && grep -Fxq '# fail 0' "$log" \
    && grep -Fxq '# cancelled 0' "$log" \
    && grep -Fxq '# skipped 0' "$log" || {
      echo 'BLOCKED: migration TAP output did not prove the required test and JHLP/2 coverage passed without skips' >&2
      return 30
    }
}

check_disk floor
# Static Prisma/compiler steps receive a deliberately unusable loopback URL so an
# ambient shell DATABASE_URL can never target a shared or production database.
export DATABASE_URL='postgresql://acceptance:acceptance@127.0.0.1:1/acceptance_static'
chmod 700 "$LOG_DIR"
run_guarded() {
  local log_name="$1"; shift
  local started_at="$(date +%s)"
  "$@" >"$LOG_DIR/$log_name.log" 2>&1 &
  ACTIVE_COMMAND_PID=$!
  (
    while kill -0 "$ACTIVE_COMMAND_PID" 2>/dev/null; do
      local free
      free="$(available_kib)"
      if (( free < MIN_FLOOR_KIB )); then
        echo "STOP: disk below 10 GiB floor during $log_name (${free} KiB)" >"$LOG_DIR/disk-floor-stop.log"
        terminate_process_tree "$ACTIVE_COMMAND_PID"
        exit 0
      fi
      if (( $(date +%s) - started_at >= MAX_STEP_SECONDS )); then
        echo "STOP: guarded command exceeded ${MAX_STEP_SECONDS}s during $log_name" >"$LOG_DIR/step-timeout-stop.log"
        terminate_process_tree "$ACTIVE_COMMAND_PID"
        exit 0
      fi
      sleep 1
    done
  ) &
  ACTIVE_MONITOR_PID=$!
  local command_rc=0
  wait "$ACTIVE_COMMAND_PID" || command_rc=$?
  kill "$ACTIVE_MONITOR_PID" 2>/dev/null || true
  wait "$ACTIVE_MONITOR_PID" 2>/dev/null || true
  ACTIVE_COMMAND_PID=''
  ACTIVE_MONITOR_PID=''
  if [[ -f "$LOG_DIR/disk-floor-stop.log" ]]; then return 21; fi
  if [[ -f "$LOG_DIR/step-timeout-stop.log" ]]; then return 124; fi
  return "$command_rc"
}
isolated_env() {
  local database_url="$1"; shift
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" DOTENV_CONFIG_PATH=/dev/null \
    NODE_ENV=test RATE_LIMIT_ENABLED=false JWT_SECRET='task-62-2-6b-local-test-only-secret' \
    DATABASE_URL="$database_url" REDIS_URL='redis://127.0.0.1:1/0' \
    AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=acceptance-local-only AWS_SECRET_ACCESS_KEY=acceptance-local-only \
    AWS_EC2_METADATA_DISABLED=true SQS_AUTO_CREATE=false SQS_ENDPOINT_URL=http://127.0.0.1:1 \
    SQS_QUEUE_URL=http://127.0.0.1:1/000000000000/acceptance-jobs \
    RESULT_QUEUE_URL=http://127.0.0.1:1/000000000000/acceptance-results \
    SMTP_HOST=127.0.0.1 SMTP_PORT=1 SMTP_USER= SMTP_PASS= \
    AI_API_URL= AI_API_KEY= AI_MODEL= GOOGLE_CLIENT_ID= \
    WORKER_GRPC_ENABLED=false WORKER_BUILD_CLAIM_ENABLED=false HOST_AGENT_API_ENABLED=false \
    HOST_AGENT_PERMIT_CRYPTO_ENABLED=false CANONICAL_PLAYGROUND_ENABLED=false CANONICAL_TRIAL_ENABLED=false CANONICAL_SUBMIT_ENABLED=false \
    DOCKER_CONTEXT=desktop-linux ACCEPTANCE_RUN_ID="$RUN_ID" POSTGRES_TEST_IMAGE="$EXPECTED_IMAGE_ID" "$@"
}
isolated_static_env() {
  isolated_env 'postgresql://acceptance:acceptance@127.0.0.1:1/acceptance_static' "$@"
}
run_guarded static-backend-validation isolated_static_env bash -c 'cd "$1/backend" && npm run db:validate && npm run db:generate && npm run typecheck && npm run build' _ "$ROOT"

check_disk floor
("${DOCKER[@]}" exec "$NAME" createdb -U postgres judge_62_2_6b_fresh)
export DATABASE_URL="${BASE_URL}/judge_62_2_6b_fresh"
run_guarded fresh-prisma-deploy isolated_env "${BASE_URL}/judge_62_2_6b_fresh" bash -c 'cd "$1/backend" && npm run db:deploy && npm run db:status' _ "$ROOT"
"${DOCKER[@]}" exec "$NAME" psql -U postgres \
  -d judge_62_2_6b_fresh -v ON_ERROR_STOP=1 -At -c \
  'SELECT count(*)::int FROM "_prisma_migrations"' \
  >"$LOG_DIR/fresh-history-count.txt"

[[ "$(cat "$LOG_DIR/fresh-history-count.txt")" == '15' ]] || {
  echo 'Fresh migration count assertion failed' >&2
  exit 26
}
verify_history judge_62_2_6b_fresh "$EXPECTED_HISTORY" "$LOG_DIR/fresh-history-before-redeploy.txt"
check_disk floor
run_guarded fresh-redeploy isolated_env "${BASE_URL}/judge_62_2_6b_fresh" bash -c 'cd "$1/backend" && npm run db:deploy && npm run db:status' _ "$ROOT"
verify_history judge_62_2_6b_fresh "$EXPECTED_HISTORY" "$LOG_DIR/fresh-history-after-redeploy.txt"
diff -u "$LOG_DIR/fresh-history-before-redeploy.txt" "$LOG_DIR/fresh-history-after-redeploy.txt"

# Apply the first 14 migrations through Prisma using a temporary project copy, then upgrade with the repository's full migration set.
mkdir -p "$TEMP_DIR/prisma/migrations"
ln -s "$ROOT/backend/node_modules" "$TEMP_DIR/node_modules"
cp "$ROOT/backend/prisma/schema.prisma" "$TEMP_DIR/prisma/schema.prisma"
count=0
while IFS= read -r migration_dir; do
  ((count+=1))
  (( count <= 14 )) || break
  cp -R "$migration_dir" "$TEMP_DIR/prisma/migrations/"
done < <(find "$ROOT/backend/prisma/migrations" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort)
[[ "$count" -ge 14 ]] || { echo 'Unable to stage the first 14 migrations' >&2; exit 27; }
cat >"$TEMP_DIR/prisma.config.ts" <<'EOF'
import { defineConfig } from '@prisma/config';
export default defineConfig({ schema: 'prisma/schema.prisma', datasource: { url: process.env.DATABASE_URL } });
EOF
"${DOCKER[@]}" exec "$NAME" createdb -U postgres judge_62_2_6b_legacy
export DATABASE_URL="${BASE_URL}/judge_62_2_6b_legacy"
check_disk floor
run_guarded legacy-first-14 isolated_env "${BASE_URL}/judge_62_2_6b_legacy" bash -c 'cd "$1" && ./node_modules/.bin/prisma migrate deploy --config "$1/prisma.config.ts"' _ "$TEMP_DIR"
"${DOCKER[@]}" exec "$NAME" psql -U postgres -d judge_62_2_6b_legacy -v ON_ERROR_STOP=1 -At -c 'SELECT count(*) FROM "_prisma_migrations"' >"$LOG_DIR/legacy-count-before-15.txt"
[[ "$(cat "$LOG_DIR/legacy-count-before-15.txt")" == '14' ]] || { echo 'Legacy database does not have exactly 14 applied migrations' >&2; exit 28; }
sed -n '1,14p' "$EXPECTED_HISTORY" >"$TEMP_DIR/expected-first14.txt"
verify_history judge_62_2_6b_legacy "$TEMP_DIR/expected-first14.txt" "$LOG_DIR/legacy-history-before-15.txt"

# Representative legacy rows; the migration integration test separately seeds a signed JHLP/1 grant and asserts byte preservation.
"${DOCKER[@]}" exec -i "$NAME" psql -U postgres -d judge_62_2_6b_legacy -v ON_ERROR_STOP=1 >"$LOG_DIR/legacy-seed.log" 2>&1 <<'SQL'
INSERT INTO users (id,name,email,pwd,role,"createdAt") VALUES ('10000000-0000-4000-8000-000000000001','Legacy Fixture','legacy-62-2-6b@example.test','hash','STUDENT',now());
INSERT INTO problems (id,title,slug,description,difficulty,"timeLimit","memoryLimit","isActive","checkerType") VALUES ('20000000-0000-4000-8000-000000000001','Legacy Fixture','legacy-62-2-6b','Fixture','EASY',1000,256,true,'TOKENS');
SQL
capture_legacy_business_snapshot judge_62_2_6b_legacy "$LOG_DIR/legacy-business-before-migration-15.txt"
export DATABASE_URL="${BASE_URL}/judge_62_2_6b_legacy"
run_guarded legacy-final-deploy isolated_env "${BASE_URL}/judge_62_2_6b_legacy" bash -c 'cd "$1/backend" && npm run db:deploy && npm run db:status' _ "$ROOT"
"${DOCKER[@]}" exec "$NAME" psql -U postgres -d judge_62_2_6b_legacy -v ON_ERROR_STOP=1 -At -c \
  'SELECT count(*)::int FROM "_prisma_migrations"' >"$LOG_DIR/legacy-history-count.txt"
[[ "$(cat "$LOG_DIR/legacy-history-count.txt")" == '15' ]] || { echo 'Legacy migration count assertion failed' >&2; exit 29; }
verify_history judge_62_2_6b_legacy "$EXPECTED_HISTORY" "$LOG_DIR/legacy-history-before-redeploy.txt"
capture_legacy_business_snapshot judge_62_2_6b_legacy "$LOG_DIR/legacy-business-after-migration-15.txt"
diff -u "$LOG_DIR/legacy-business-before-migration-15.txt" "$LOG_DIR/legacy-business-after-migration-15.txt"
run_guarded legacy-redeploy isolated_env "${BASE_URL}/judge_62_2_6b_legacy" bash -c 'cd "$1/backend" && npm run db:deploy && npm run db:status' _ "$ROOT"
verify_history judge_62_2_6b_legacy "$EXPECTED_HISTORY" "$LOG_DIR/legacy-history-after-redeploy.txt"
diff -u "$LOG_DIR/legacy-history-before-redeploy.txt" "$LOG_DIR/legacy-history-after-redeploy.txt"
capture_legacy_business_snapshot judge_62_2_6b_legacy "$LOG_DIR/legacy-business-after-redeploy.txt"
diff -u "$LOG_DIR/legacy-business-before-migration-15.txt" "$LOG_DIR/legacy-business-after-redeploy.txt"

check_disk floor
run_guarded postgres-integration isolated_env "${BASE_URL}/judge_62_2_6b_fresh" bash -c 'cd "$1/backend" && npm run test:migrations' _ "$ROOT"
verify_migration_tap "$LOG_DIR/postgres-integration.log"
grep -E '^# (tests|pass|fail|cancelled|skipped|todo) |^ok .*# SKIP|^# Subtest:' "$LOG_DIR/postgres-integration.log" \
  >"$LOG_DIR/postgres-integration-test-summary.txt" || true
check_disk floor
run_guarded backend-regression isolated_env "${BASE_URL}/judge_62_2_6b_fresh" bash -c 'cd "$1/backend" && npm run build && node --test --test-concurrency=1 tests/*.test.mjs' _ "$ROOT"
grep -E '^# (tests|pass|fail|cancelled|skipped|todo) |^ok .*# SKIP|^# Subtest:' "$LOG_DIR/backend-regression.log" \
  >"$LOG_DIR/backend-regression-test-summary.txt" || true
check_disk floor
shasum -a 256 "$ROOT/sandbox/worker/go.mod" "$ROOT/sandbox/worker/go.sum" >"$LOG_DIR/go-module-files-before.sha256"
run_guarded go-regression env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" GOFLAGS=-mod=readonly GOTOOLCHAIN=local \
  bash -c 'cd "$1/sandbox/worker" && go test ./... && go test -race ./... && go vet ./... && test -z "$(gofmt -d cmd/worker-control/main.go cmd/worker-control/main_test.go internal/build/*.go internal/hostagent/*.go)"' _ "$ROOT"
shasum -a 256 "$ROOT/sandbox/worker/go.mod" "$ROOT/sandbox/worker/go.sum" >"$LOG_DIR/go-module-files-after.sha256"
diff -u "$LOG_DIR/go-module-files-before.sha256" "$LOG_DIR/go-module-files-after.sha256"
verify_source_integrity
verify_migrations

echo 'TASK 62.2-6B acceptance run finished. Required migration TAP was verified; review all logs and cleanup status before recording PASS.'
echo "Raw private logs: $LOG_DIR"
echo "Redacted sharing logs: ${LOG_DIR}/*.redacted"
