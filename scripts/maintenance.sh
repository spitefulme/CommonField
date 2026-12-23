#!/bin/sh
# Existing schema-24 maintenance only. A fresh install uses normal Compose.
set -eu
umask 077
cd "$(dirname "$0")/.."

fail() { printf '%s\n' "Maintenance refused: $1" >&2; exit 1; }
action=${1:-}
test "$#" -eq 1 || fail arguments
case "$action" in validate-backup|restore-start|restore-load-standalone-v1|check|start|enable-restart) ;; *) fail arguments ;; esac
: "${COMPOSE_PROJECT_NAME:?Set the exact existing project}"
: "${COMPOSE_FILE:?Set the exact existing Compose file set}"
: "${COMMONFIELD_VERIFIED_IMAGE_ID:?Set the independently verified immutable local image ID}"
: "${BACKUP:?Set the checked coordinated backup directory}"
: "${MAINTENANCE_RUN:?Set a new private attempt directory}"
case "$COMPOSE_PROJECT_NAME" in [a-z0-9]* ) ;; *) fail project ;; esac
case "$COMPOSE_PROJECT_NAME" in *[!a-z0-9_-]*) fail project ;; esac
test "${COMPOSE_PATH_SEPARATOR:-:}" = : || fail compose-separator
case ":$COMPOSE_FILE:" in *compose.maintenance.yaml:*) fail duplicated-override ;; esac
base_files=$COMPOSE_FILE
export COMPOSE_FILE="$base_files:$(pwd)/compose.maintenance.yaml"
export COMMONFIELD_VERIFIED_IMAGE_ID COMPOSE_PROJECT_NAME

image=$COMMONFIELD_VERIFIED_IMAGE_ID
hex64() {
  test "${#1}" -eq 64 || return 1
  case "$1" in *[!0-9a-f]*) return 1 ;; esac
}
case "$image" in sha256:*) hex64 "${image#sha256:}" || fail image-id ;; *) fail image-id ;; esac
# The expected ID comes from separate review, never from resolving a mutable tag.
local_image() {
  actual=$(docker image inspect --format '{{.Id}}' "$image") || fail local-image
  test "$actual" = "$image" || fail local-image
  image_entrypoint=$(docker image inspect --format '{{json .Config.Entrypoint}}' "$image") || fail image-entrypoint
  test -n "$image_entrypoint" || fail image-entrypoint
}
for directory in "$BACKUP" "$MAINTENANCE_RUN"; do
  case "$directory" in /*) ;; *) fail path ;; esac
  test "$directory" = "$(realpath -m -- "$directory")" || fail path
done
case "$MAINTENANCE_RUN/" in "$BACKUP/"*) fail nested-attempt ;; esac
case "$BACKUP/" in "$MAINTENANCE_RUN/"*) fail nested-attempt ;; esac
private_dir() {
  test -d "$1" && test ! -L "$1" && test "$(stat -c '%u:%a' -- "$1")" = "$(id -u):700"
}
private_file() {
  test -f "$1" && test ! -L "$1" && test "$(stat -c '%u:%a:%h' -- "$1")" = "$(id -u):600:1"
}
private_dir "$BACKUP" || fail backup-directory
verify_backup() {
  for member in SHA256SUMS ledger.before writer.before database.before privileges.before installation.before commonfield.dump roles.sql state.tar operator.tar dump.toc; do
    test -s "$BACKUP/$member" && private_file "$BACKUP/$member" || fail backup-member
  done
  awk '
    NF!=2 || length($1)!=64 || $1 ~ /[^0-9a-f]/ ||
      $2 !~ /^(commonfield[.]dump|dump[.]toc|roles[.]sql|ledger[.]before|writer[.]before|database[.]before|privileges[.]before|installation[.]before|state[.]tar|operator[.]tar|installation[.]env)$/ || seen[$2]++ {bad=1}
    END {exit bad}
  ' "$BACKUP/SHA256SUMS" || fail backup-manifest
  if test -e "$BACKUP/installation.env" || grep -q '  installation[.]env$' "$BACKUP/SHA256SUMS"; then
    private_file "$BACKUP/installation.env" &&
      grep -q '  installation[.]env$' "$BACKUP/SHA256SUMS" || fail backup-environment
  fi
  (cd "$BACKUP" && sha256sum -c --status SHA256SUMS) || fail backup-integrity
  # These exact snapshot names must themselves be covered.
  for member in ledger.before writer.before database.before privileges.before installation.before commonfield.dump roles.sql state.tar operator.tar dump.toc; do
    test "$(awk -v name="$member" '$2==name {n++} END {print n+0}' "$BACKUP/SHA256SUMS")" = 1 || fail backup-membership
  done
}
if test "$action" = restore-start; then
  # Even direct invocation of the helper must pass this script's existing
  # validate-backup entrance before any restore effect.
  COMPOSE_FILE="$base_files" python3 -S scripts/maintenance-binding.py restore-start || fail restore-start
  exit 0
fi
if test "$action" = restore-load-standalone-v1; then
  # The versioned loader authenticates the restore-start receipt, all archive
  # members and the isolated target. It uses the original Compose file set.
  COMPOSE_FILE="$base_files" exec python3 -S scripts/restore-load-standalone-v1.py
fi
verify_backup
local_image
if test "$action" = validate-backup; then
  test ! -e "$MAINTENANCE_RUN" && test ! -L "$MAINTENANCE_RUN" || fail attempt-used
  test ! -e "$MAINTENANCE_RUN.restore-preflight" && test ! -L "$MAINTENANCE_RUN.restore-preflight" || fail restore-used
  exit 0
fi

service_id() {
  result=$(docker compose ps --all -q "$1") || fail service-read
  hex64 "$result" || fail service-identity
  printf '%s\n' "$result"
}
inspect() { docker container inspect --format "$2" "$1"; }
owned() {
  want="$1 $image $COMPOSE_PROJECT_NAME $2"
  got=$(inspect "$1" '{{.Id}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}') || return 1
  test "$got" = "$want"
}
state() { inspect "$1" '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{.RestartCount}}'; }
exact() {
  owned "$1" "$2" && test "$(state "$1")" = "$3" && test "$(service_id "$2")" = "$1"
}
no_app_writer() {
  for service in app migrate; do
    prior=$(docker compose ps --all -q "$service") || fail "$service-read"
    if test -n "$prior"; then
      hex64 "$prior" || fail "$service-identity"
      prior_state=$(inspect "$prior" '{{.State.Status}}') || fail "$service-state"
      case "$prior_state" in exited|created) ;; *) fail "$service-active" ;; esac
    fi
  done
  drain=$(docker compose exec -T postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield -c "
    SELECT NOT EXISTS (
      SELECT FROM pg_stat_activity WHERE datname=current_database()
        AND usename IN ('commonfield_app','commonfield_writer','commonfield_migration')
    ) AND NOT EXISTS (
      SELECT FROM pg_locks WHERE locktype='advisory'
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND classid=0 AND objid IN (741920,741921,741922) AND objsubid=1
    );") || fail writer-read
  test "$drain" = t || fail writer-active
}
psql_read() {
  # Fixed database/role, no secrets in the arguments or output.
  docker compose exec -T -e "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog" postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield "$@"
}
snapshot() {
  mkdir -m 700 "$1" || fail snapshot-directory
  psql_read -c "SELECT name,sha256,applied_at AT TIME ZONE 'UTC' FROM public.schema_migrations ORDER BY name;" > "$1/ledger" || fail ledger-read
  psql_read -c 'SELECT generation,owner_nonce FROM public.writer_epoch WHERE singleton;' > "$1/writer" || fail writer-read
  psql_read -f - < docker/database-contract.sql > "$1/database" || fail database-read
  psql_read -f - < docker/privilege-contract.sql > "$1/privileges" || fail privileges-read
  for member in ledger database privileges; do
    test -s "$1/$member" && cmp -s "$BACKUP/$member.before" "$1/$member" || fail "$member-drift"
  done
  test -s "$1/writer" || fail writer-read
  if test "${2:-stopped}" = stopped; then
    cmp -s "$BACKUP/writer.before" "$1/writer" || fail writer-drift
  fi
}
fresh_writer() {
  # PostgreSQL bigint and UUID output, one singleton row. Never log the nonce.
  test "$(wc -l < "$BACKUP/writer.before")" -eq 1 &&
    test "$(wc -l < "$1")" -eq 1 || return 1
  IFS='|' read -r before_gen before_nonce before_extra < "$BACKUP/writer.before" || return 1
  IFS='|' read -r after_gen after_nonce after_extra < "$1" || return 1
  test -z "$before_extra$after_extra" || return 1
  for gen in "$before_gen" "$after_gen"; do
    case "$gen" in ''|*[!0-9]*|0[0-9]*) return 1 ;; esac
    test "${#gen}" -le 19 || return 1
  done
  # Reject values beyond signed bigint and overflow before shell arithmetic.
  test "$before_gen" -lt 9223372036854775807 && test "$after_gen" -ge 0 || return 1
  for nonce in "$before_nonce" "$after_nonce"; do
    case "$nonce" in ????????-????-????-????-????????????) ;; *) return 1 ;; esac
    case "$nonce" in *[!0-9a-f-]*) return 1 ;; esac
  done
  test "$after_gen" -eq "$((before_gen+1))" && test "$before_nonce" != "$after_nonce"
}
pg_id=$(service_id postgres)
test "$(inspect "$pg_id" '{{.State.Status}}')" = running || fail postgres-state
manifest=$(sha256sum "$BACKUP/SHA256SUMS")
manifest=${manifest%% *}
installation() {
  COMMONFIELD_MAINTENANCE_COMPOSE_FILE="$COMPOSE_FILE" COMPOSE_FILE="$base_files"     python3 -S scripts/maintenance-binding.py "$@"
}
installation_id=$(installation current) || fail installation-binding
binding() { printf '%s\n' "$COMPOSE_PROJECT_NAME" "$base_files" "$image" "$pg_id" "$BACKUP" "$manifest" "$installation_id"; }
require_run() {
  private_dir "$MAINTENANCE_RUN" || fail attempt-directory
  for member in binding check-complete migrate.id migrate-times; do
    private_file "$MAINTENANCE_RUN/$member" || fail incomplete-check
  done
  test "$(cat "$MAINTENANCE_RUN/binding")" = "$(binding)" || fail attempt-binding
  check_id=$(cat "$MAINTENANCE_RUN/migrate.id")
  hex64 "$check_id" && test "$(cat "$MAINTENANCE_RUN/check-complete")" = "$check_id" && exact "$check_id" migrate 'exited no 0' || fail checker-identity
  test "$(inspect "$check_id" '{{.State.ExitCode}}')" = 0 || fail checker-exit
  test "$(inspect "$check_id" '{{.State.StartedAt}} {{.State.FinishedAt}}')" = "$(cat "$MAINTENANCE_RUN/migrate-times")" || fail checker-restarted
}
create() {
  # Compose creates a stopped container, cannot pull or build, and cannot start dependencies.
  local_image
  docker compose up --no-start --no-deps --no-build --pull never --force-recreate "$1" >&2 || fail create
  created=$(service_id "$1")
  exact "$created" "$1" 'created no 0' || fail created-identity
  test "$(inspect "$created" '{{json .Config.Entrypoint}}')" = "$image_entrypoint" || fail created-entrypoint
  printf '%s\n' "$created"
}
# A failed/uncertain launch keeps maintenance in force. Stop only this pinned
# container if it actually started; never restart or destroy its evidence.
stop_failed() {
  if owned "$1" "$2" && test "$(service_id "$2")" = "$1" &&
     test "$(inspect "$1" '{{.HostConfig.RestartPolicy.Name}}')" = no; then
    stopped=$(inspect "$1" '{{.State.Status}}') || return 1
    case "$stopped" in
      created|exited) ;;
      *) timeout --signal=TERM --kill-after=5s 30s docker stop "$1" >/dev/null || return 1 ;;
    esac
    case "$(state "$1")" in 'created no 0'|'exited no 0') return 0 ;; esac
  fi
  return 1
}
failed_launch() {
  if stop_failed "$1" "$2"; then
    outcome=stopped
  else
    outcome=uncertain
  fi
  # An unavailable journal cannot erase the actual stop/uncertainty verdict.
  # Keep the redirection in a tested subshell even under errexit.
  if ! (printf '%s\n' "$1" > "$MAINTENANCE_RUN/$2-failed-$outcome") 2>/dev/null; then
    printf '%s\n' "Maintenance $2-launch: $outcome; failure receipt unavailable." >&2 || :
  fi
  fail "$2-launch"
}
healthy() {
  test "$(inspect "$1" '{{.State.Health.Status}}')" = healthy
}
same_process() {
  # RestartCount does not count a deliberate external manual restart. Bind the
  # engine's original start time and host PID as well as the container ID.
  private_file "$MAINTENANCE_RUN/app-process" &&
    test "$(inspect "$1" '{{.State.StartedAt}} {{.State.Pid}}')" = "$(cat "$MAINTENANCE_RUN/app-process")"
}
if test "$action" = check; then
  no_app_writer
  mkdir -m 700 "$MAINTENANCE_RUN" || fail attempt-used
  binding > "$MAINTENANCE_RUN/binding"
  snapshot "$MAINTENANCE_RUN/check-before"
  checker=$(create migrate)
  printf '%s\n' "$checker" > "$MAINTENANCE_RUN/migrate.id"
  test "$(inspect "$checker" '{{json .Config.Cmd}}')" = '["node","docker/migrate.mjs","--check-installed"]' || fail checker-command
  exact "$checker" migrate 'created no 0' || fail checker-start-cut
  installation mount migrate "$checker" "$installation_id" "$manifest" || fail checker-mount
  if ! timeout --signal=TERM --kill-after=5s 300s docker start --attach "$checker"; then
    failed_launch "$checker" migrate
  fi
  exact "$checker" migrate 'exited no 0' && test "$(inspect "$checker" '{{.State.ExitCode}}')" = 0 || failed_launch "$checker" migrate
  inspect "$checker" '{{.State.StartedAt}} {{.State.FinishedAt}}' > "$MAINTENANCE_RUN/migrate-times"
  no_app_writer
  snapshot "$MAINTENANCE_RUN/check-after"
  test "$(service_id postgres)" = "$pg_id" || fail postgres-replaced
  test "$(installation current)" = "$installation_id" || fail installation-drift
  printf '%s\n' "$checker" > "$MAINTENANCE_RUN/check-complete"
elif test "$action" = start; then
  require_run
  no_app_writer
  # Consumed before creating the app. A previous partial/failed attempt is never replayed.
  mkdir -m 700 "$MAINTENANCE_RUN/app-start" || fail start-used
  snapshot "$MAINTENANCE_RUN/pre-start"
  app=$(create app)
  printf '%s\n' "$app" > "$MAINTENANCE_RUN/app.id"
  no_app_writer
  snapshot "$MAINTENANCE_RUN/start-cut"
  test "$(service_id postgres)" = "$pg_id" || fail postgres-replaced
  exact "$app" app 'created no 0' || fail app-start-cut
  test "$(inspect "$app" '{{json .Config.Cmd}}')" = '["node","docker/start.mjs"]' || fail app-command
  installation mount app "$app" "$installation_id" "$manifest" || fail app-mount
  if ! timeout --signal=TERM --kill-after=5s 30s docker start "$app" >/dev/null; then failed_launch "$app" app; fi
  process=$(inspect "$app" '{{.State.StartedAt}} {{.State.Pid}}') || failed_launch "$app" app
  pid=${process##* }
  case "$pid" in ''|0|*[!0-9]*) failed_launch "$app" app ;; esac
  case "$process" in 0001-01-01*|"$pid") failed_launch "$app" app ;; esac
  if ! (printf '%s\n' "$process" > "$MAINTENANCE_RUN/app-process") 2>/dev/null; then
    failed_launch "$app" app
  fi
  # Bound health polling by the existing healthcheck period, retries and
  # timeout (10 + 12*(10+5) seconds, plus five seconds of observation margin).
  if ! timeout --signal=TERM --kill-after=5s 195s sh -eu -c '
    while :; do
      status=$(docker container inspect --format "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}} {{.RestartCount}}" "$1")
      case "$status" in "running healthy 0") exit 0 ;; "running starting 0") sleep 1 ;; *) exit 1 ;; esac
    done
  ' sh "$app"; then failed_launch "$app" app; fi
  exact "$app" app 'running no 0' && healthy "$app" && same_process "$app" || failed_launch "$app" app
  if ! timeout --signal=TERM --kill-after=5s 30s docker exec "$app" node docker/verify-database.mjs; then failed_launch "$app" app; fi
  exact "$app" app 'running no 0' && healthy "$app" && same_process "$app" || failed_launch "$app" app
  test "$(service_id postgres)" = "$pg_id" || failed_launch "$app" app
  if ! (snapshot "$MAINTENANCE_RUN/post-start" running) ||
     ! fresh_writer "$MAINTENANCE_RUN/post-start/writer"; then failed_launch "$app" app; fi
  exact "$app" app 'running no 0' && healthy "$app" && same_process "$app" || failed_launch "$app" app
  if ! installation mount app "$app" "$installation_id" "$manifest"; then failed_launch "$app" app; fi
  if ! (printf '%s\n' "$app" > "$MAINTENANCE_RUN/app-ready") 2>/dev/null; then
    failed_launch "$app" app
  fi
else
  # Separate explicit operation after independent acceptance. Restore policy
  # in place on the very same container, with no create, pull, build or start.
  require_run
  for member in app-failed-stopped app-failed-uncertain; do
    test ! -e "$MAINTENANCE_RUN/$member" && test ! -L "$MAINTENANCE_RUN/$member" || fail app-acceptance-cut
  done
  private_file "$MAINTENANCE_RUN/app.id" && private_file "$MAINTENANCE_RUN/app-ready" || fail app-acceptance-cut
  app=$(cat "$MAINTENANCE_RUN/app.id")
  # Require complete receipt bytes, including the final newline; cat alone
  # would accept a short write containing only the container ID.
  hex64 "$app" && printf '%s\n' "$app" | cmp -s - "$MAINTENANCE_RUN/app-ready" &&
    exact "$app" app 'running no 0' && healthy "$app" && same_process "$app" || fail app-acceptance-cut
  mkdir -m 700 "$MAINTENANCE_RUN/policy-update" || fail policy-used
  if ! (snapshot "$MAINTENANCE_RUN/policy-update/before" running) ||
     ! cmp -s "$MAINTENANCE_RUN/post-start/writer" "$MAINTENANCE_RUN/policy-update/before/writer"; then
    failed_launch "$app" app
  fi
  exact "$app" app 'running no 0' && healthy "$app" && same_process "$app" || fail app-policy-cut
  installation mount app "$app" "$installation_id" "$manifest" || fail app-policy-binding
  docker update --restart=unless-stopped "$app" >/dev/null || fail policy-update
  exact "$app" app 'running unless-stopped 0' && healthy "$app" && same_process "$app" || fail policy-readback
  if ! (printf '%s\n' "$app" > "$MAINTENANCE_RUN/restart-enabled") 2>/dev/null; then
    # The update and its readback have already succeeded. Do not perform any
    # further container action because the final evidence could not persist.
    printf '%s\n' 'Maintenance: restart policy already applied and verified; restart-enabled receipt failed. Read-only reconciliation required.' >&2 || :
    exit 1
  fi
fi
