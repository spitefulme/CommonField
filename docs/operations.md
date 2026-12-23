# Operations

## Protected operator and installation identity

The backend loads the pinned operator identity/Argon2id record from `/run/secrets/bootstrap/first-admin.json` before opening pools or acquiring writer ownership. Keep the external immutable read-only mount, directory mode 0700 and service UID/GID 1000:1000 (with the correct host mapping), and regular file mode 0400 or 0600. Preserve the record and trusted provisioning-policy evidence. Do not provision a replacement for an existing database.

These maintenance commands use a GNU/Linux administration shell with Docker Compose v2, GNU coreutils, Python 3.11 or later and access to the intended local Docker daemon. Run all Compose commands with the existing project name, exact same Compose file set and environment resolution. For HTTPS that includes `compose.https.yaml`, and for SMTP it includes `compose.smtp.yaml` if already used. Changing the checkout directory or project name can select different named volumes. Before maintenance, record the current immutable app image ID, source revision, PostgreSQL 17 container and named volume identity, actual origin, resolved state directory, external protected operator directory and active proxy configuration. Inspect only the intended installation and keep the records private. Keep a separate old image tag; do not overwrite or prune the installed image. No release here requires a PostgreSQL major-version upgrade.

## Coordinated backup

Use an exclusive maintenance window with all public ingress (including existing WebSocket sessions) fenced. Stop the sole app and verify the process has exited. Keep the dedicated installation PostgreSQL instance running. Prove that no application, writer or migration sessions and no writer or migration advisory locks remain before recording the backup. The following commands are for the already identified project. For additional Compose files, append the same `-f` arguments to **every** Compose command or set the exact existing `COMPOSE_FILE` first.

Set `BACKUP` to a **new absolute directory** under a protected backup location, `STATE_DIR` to the actual resolved existing state directory and `OPERATOR_DIR` to the actual externally provisioned operator directory. All three must be distinct. The operator with read access to each source must preserve the original owner and file modes in the archives. Do not run setup, generate a new key or use guessed default paths.

```sh
set -eu
umask 077
: "${BACKUP:?Set a new protected backup directory}"
: "${STATE_DIR:?Set the existing resolved state directory}"
: "${OPERATOR_DIR:?Set the existing protected operator directory}"
: "${COMPOSE_PROJECT_NAME:?Set the existing project}"
: "${COMPOSE_FILE:?Set the exact existing Compose file set}"
# Use canonical absolute paths; refuse aliases and nested archive sources.
for path in "$BACKUP" "$STATE_DIR" "$OPERATOR_DIR"; do
  case "$path" in /*) ;; *) exit 2 ;; esac
  test "$path" = "$(realpath -m -- "$path")"
done
case "$BACKUP/" in "$STATE_DIR/"*|"$OPERATOR_DIR/"*) exit 2 ;; esac
case "$STATE_DIR/" in "$OPERATOR_DIR/"*|"$BACKUP/"*) exit 2 ;; esac
case "$OPERATOR_DIR/" in "$STATE_DIR/"*|"$BACKUP/"*) exit 2 ;; esac
for name in admin_password app_password writer_password migration_password invitation_key; do
  test -f "$STATE_DIR/$name" && test ! -L "$STATE_DIR/$name" && test -r "$STATE_DIR/$name" || exit 2
done
test -f "$OPERATOR_DIR/first-admin.json" && test ! -L "$OPERATOR_DIR/first-admin.json" && test -r "$OPERATOR_DIR/first-admin.json" || exit 2
mkdir -m 700 -- "$BACKUP"
docker compose stop app
# Check that an existing app or migrator is stopped, not paused or restarting.
for service in app migrate; do
  existing=$(docker compose ps --all -q "$service")
  if [ -n "$existing" ]; then
    case "$(docker container inspect --format '{{.State.Status}}' "$existing")" in exited|created) ;; *) exit 2 ;; esac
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
  );")
test "$drain" = t
export BACKUP STATE_DIR OPERATOR_DIR COMPOSE_PROJECT_NAME COMPOSE_FILE
python3 -S scripts/maintenance-binding.py capture
docker compose exec -T postgres pg_dump -U postgres -d commonfield --format=custom > "$BACKUP/commonfield.dump"
docker compose exec -T postgres pg_restore --list < "$BACKUP/commonfield.dump" > "$BACKUP/dump.toc"
docker compose exec -T postgres pg_dumpall -U postgres --roles-only > "$BACKUP/roles.sql"
docker compose exec -T -e "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog" postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield -c "SELECT name,sha256,applied_at AT TIME ZONE 'UTC' FROM public.schema_migrations ORDER BY name;" > "$BACKUP/ledger.before"
docker compose exec -T -e "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog" postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield -c 'SELECT generation,owner_nonce FROM public.writer_epoch WHERE singleton;' > "$BACKUP/writer.before"
docker compose exec -T -e "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog" postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield -f - < docker/database-contract.sql > "$BACKUP/database.before"
docker compose exec -T -e "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog" postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield -f - < docker/privilege-contract.sql > "$BACKUP/privileges.before"
tar -cpf "$BACKUP/state.tar" -C "$STATE_DIR" .
tar -cpf "$BACKUP/operator.tar" -C "$OPERATOR_DIR" .
if [ -f .env ]; then cp .env "$BACKUP/installation.env"; chmod 600 "$BACKUP/installation.env"; fi
python3 -S scripts/maintenance-binding.py verify-capture
for member in commonfield.dump dump.toc roles.sql ledger.before writer.before database.before privileges.before installation.before state.tar operator.tar; do
  test -s "$BACKUP/$member"
done
(
  cd "$BACKUP"
  sha256sum commonfield.dump dump.toc roles.sql ledger.before writer.before database.before privileges.before installation.before state.tar operator.tar > SHA256SUMS
  if [ -f installation.env ]; then sha256sum installation.env >> SHA256SUMS; fi
  sha256sum -c SHA256SUMS
)
```

Retain the actual Compose file set, any external environment and SMTP/TLS files, operator-policy evidence, original runtime identity and compatible source/image with these archives. Protect all such records, including role hashes, encryption keys, invitation metadata and dumps. Archive optional external SMTP/CA material separately when used. This procedure leaves the application stopped; a failed check or incomplete backup must leave maintenance in effect. Retain any partial backup privately for diagnosis and use a new destination for a subsequent separately authorized attempt.

The database dump includes public and private schemas, stored routines, object grants, migration ledger, board state, history and receipts. Role definitions are retained separately for controlled recovery. The two additional read-only catalog contracts preserve the database properties/owner/tablespace/ACL/comment/security labels, database and global role settings, role flags and membership, application schema/relation/column/routine/type/default ACLs and row-level policies. The database contract excludes physical database OIDs and transaction IDs and never reads role passwords. Keep every member private. Any earlier backup missing these source-read snapshots is insufficient for this procedure; do not invent a baseline or recover it from the destination. A dump does not preserve the external protected operator input or invitation-encryption key without the matching archives. Archive Mailpit's named volume separately if you need captured messages. A checksum and dump table of contents prove archive integrity, not successful recovery.

## Restore to a separate clean installation

Rehearse only against a new empty PostgreSQL 17 volume and a distinct unused project, with no app, migration process or public ingress. Use the recorded matching source/image and capture-only synthetic mail when testing synthetic backups. Do not mount the original populated volume or alter the source instance. Verify archive checksums before restoring. Recover the matching actual state and protected operator records into new protected directories before starting PostgreSQL; preserve permissions, numeric service ownership mapping, origin and trusted provisioning-policy provenance. Never regenerate keys, run bootstrap again or broadly replay role definitions over an existing cluster. Restore matching role configuration through the fresh PostgreSQL initialization, which creates the three expected roles and the database. A precreated database restore does not restore database-level ACLs/properties or role-in-database settings. The source database/role contract must compare byte-for-byte with the target before loading the dump. An installation with differing database-level settings, properties, ownership, grants, roles or memberships requires a separately rehearsed recovery procedure; this procedure refuses rather than silently adapting them. Do not replay global roles or alter privileges to make the comparison pass.

```sh
set -eu
umask 077
: "${BACKUP:?Set the verified source backup directory}"
: "${MAINTENANCE_RUN:?Set a new private attempt directory outside BACKUP}"
: "${COMMONFIELD_VERIFIED_IMAGE_ID:?Set the reviewed matching local image ID}"
: "${COMPOSE_PROJECT_NAME:?Set the unused isolated project}"
: "${COMPOSE_FILE:?Set the exact Compose file set}"
export COMMONFIELD_VERIFIED_IMAGE_ID COMPOSE_PROJECT_NAME COMPOSE_FILE BACKUP MAINTENANCE_RUN
# Resolve the intended named volume and require a new project, no existing
# containers, and a genuinely new, token-labelled local volume. Create the
# postgres container stopped with the same fresh ownership token using
# Compose up --no-start --no-deps --no-build --pull never --no-recreate.
# Require independent postgres and Mailpit services before allocating the volume and
# recheck the resolved ownership-label overlay before creation. Verify
# its actual mounts, matching local PG image and exclusive volume attachment
# before starting it. A single networkless, read-only shell in that already
# local PG image checks the fresh volume directory is empty without launching
# PostgreSQL. Its removal and absence of other volume attachments are required.
# If this fails, retain the attempt and inspect the
# exact project; the fresh isolated PG container or volume may remain.
./scripts/maintenance.sh restore-start
# The load helper checks the database contract, revalidates the bound archive
# and passes an immutable, sealed dump stream to pg_restore -U postgres.
# It checks the empty target and exact ownership before loading, then starts
# only Mailpit with Compose up --no-deps after successful load and revalidation.
# For the eligible PostgreSQL 17 synthetic case below, use the versioned
# command INSTEAD of this ordinary load command. Never run both on one target.
python3 -S scripts/maintenance-binding.py restore-load
./scripts/maintenance.sh check
```

The load requires Linux anonymous file sealing and sufficient memory or swap for one copy of the compressed dump. It hashes the sealed stream against the original manifest bound at restore-start, passes that same descriptor to `pg_restore` with `--single-transaction --exit-on-error`, and closes it when the load returns. An unavailable seal, insufficient capacity, changed member or failed check stops the procedure. The existing exclusive maintenance window must cover the complete sequence, including Compose configuration and all access to the destination. Keep the failed attempt and original backup if a load or a later check fails. Do not repeat a partially executed restore on the same target. Mailpit must have no resolved service dependency or shared service/container/host namespace; its dependency-suppressing startup is checked against the same bound configuration. No other service is started by that command.

Prepare the matching image locally before this sequence. It is deliberately a schema-24 restore procedure. A mismatched local image, database contract, exact ledger, role or object privilege snapshot prevents application startup. Verify actual restored rows, schema ownership, private history and immutable receipts before using the separate one-shot startup procedure below.

### Isolated synthetic standalone restore: explicit private-schema ACL (v1)

On PostgreSQL 17 a logical dump can omit the explicit, owner-only `canvas_retention_private` ACL originally materialized by migration 020. The resulting implicit default is equivalent for access control, but it fails the required exact privilege comparison. For a **fresh, exclusively controlled internal-only synthetic project** with no application, migrator, capture mail service or published database port, select the versioned restore loader below instead of the ordinary `restore-load` command. Never use it on a live, existing, shared, or previously attempted destination; do not use it to repair arbitrary privilege drift. Keep the same `restore-start` and subsequent exact `check` and one-shot startup.

```sh
# At coordinated capture, after verifying every member, record
# sha256sum "$BACKUP/SHA256SUMS" in the independent capture record.
# After the shared verification, extraction and restore-start steps above,
# set the pin from that trusted record, never from the destination archive.
: "${COMMONFIELD_STANDALONE_MANIFEST_SHA256:?Set the trusted capture manifest SHA-256}"
export COMMONFIELD_STANDALONE_MANIFEST_SHA256
export COMMONFIELD_STANDALONE_SYNTHETIC_RESTORE=1
./scripts/maintenance.sh restore-load-standalone-v1
./scripts/maintenance.sh check
```

The variant performs the original authenticated dump load, then checks the bound archive and exclusive target again before starting Mailpit. In a single transaction it requires the original explicit owner-only `UC` ACL, exact `commonfield_migration` ownership, a NULL destination ACL, and the exact ledger, writer, database/role and privilege contracts except for that single expected NULL. As the schema owner it reruns migration 020's `REVOKE ALL ON SCHEMA canvas_retention_private FROM PUBLIC`, then requires the original exact contracts again before commit. No privilege is granted and no catalog is directly edited. Retain the private `acl-v1-intent` and `acl-v1-complete` in `$MAINTENANCE_RUN.restore-preflight`; an intent alone is not a completed transaction. A refusal leaves the app fenced; retain the archive and attempt directory and do not retry against that volume. The subsequent ordinary exact comparator, actual row checks, and separate readiness/least-privilege and one-shot startup controls remain mandatory. Run the no-Docker entry-point regression with `python3 -B -S tests/operations/test_standalone_restore.py -v` from the source root.

After startup verify one fresh writer generation (recorded stopped generation plus one with a new nonce), least privilege, existing operator sign-in, saved boards and text, old immutable receipt reads, invitation state and reconnect. Startup may recover interrupted invitations to their defined uncertain/expired states; check the exact affected rows against the stopped baseline and never resend automatically. The original snapshot remains untouched. No new claim of restore qualification follows from these instructions alone.

## Upgrade from the previously delivered schema 24 version

This Unit 3 source retains all 24 installed migration files from the preceding Teams version. It adds no schema migration. After qualification, build the reviewed revision under a new candidate local tag before maintenance, with the same Compose file set, and retain its immutable image ID. For example, choose a new tag and export `COMMONFIELD_IMAGE`, then run `docker compose build app migrate` and verify both service image references resolve to that exact ID. The existing running app must keep its recorded old image ID during this preparation. Keep the old image pinned until recovery and acceptance are complete. Use the same project, named volumes, secrets, external operator directory, exact origin and proxy configuration. Never run setup or bootstrap over that installation.

After the coordinated stop/drain/backup above, independently verify all inputs, including an actually rehearsed recovery path, unchanged stopped data and the exact new app/migrate image contents. Reconfirm ownership, maintenance and drain. Record the qualified local immutable image ID from independent build/qualification evidence, and set COMMONFIELD_VERIFIED_IMAGE_ID to that ID, not a tag resolved during this maintenance. Use the exact existing COMPOSE_PROJECT_NAME and COMPOSE_FILE list (colon-separated on GNU/Linux). The maintenance script appends the shipped compose.maintenance.yaml last. Do not include that override in the original file list.

The check-only migration container uses the migration role because the app role has no schema-ledger read permission. It is created without starting, building, pulling or starting dependencies. The helper checks the actual immutable image, Compose ownership, created state, zero restart count, no-restart policy, image entrypoint and exact check-only command before the one attached start. An older, newer, missing, gapped or different ledger refuses. The helper compares the stopped writer/ledger/database/privilege snapshots before and after this check against the genuine coordinated backup. The standard grant-refreshing migrator is deliberately excluded from this schema-24-to-schema-24 route; it is still used by an ordinary fresh install. No privilege changes are made to repair drift.

```sh
set -eu
: "${COMMONFIELD_VERIFIED_IMAGE_ID:?Set the independently qualified local image ID}"
: "${BACKUP:?Set the verified coordinated backup directory}"
: "${MAINTENANCE_RUN:?Set a new private attempt directory outside BACKUP}"
: "${COMPOSE_PROJECT_NAME:?Set the original project}"
: "${COMPOSE_FILE:?Set the original exact Compose file set}"
export COMMONFIELD_VERIFIED_IMAGE_ID BACKUP MAINTENANCE_RUN COMPOSE_PROJECT_NAME COMPOSE_FILE
./scripts/maintenance.sh check
```

The check directory is exclusive. Preserve all original backups and any failed attempt directories. A failure before the check-complete receipt prevents startup. Only after independently comparing stopped database rows, history, receipts and authorized recovery baseline against the coordinated backup, proceed to the one-shot application start below.

### Single application start for upgrade or restore

The helper requires the exact successful check, same project/file set, same immutable image, same PG container and backup manifest, resolved configuration, origin, actual mounted volume and retained input identities. The private installation.before member binds the original installation and fingerprints all configured secrets (including the invitation key) and read-only file inputs. The restore path permits a distinct project and relocated matching inputs only. A different state directory is rejected for an upgrade even if its contents are valid. Maintain exclusive control of the local daemon and input directories throughout; a conflicting change refuses, and a partial restore attempt must be retained. No input values are printed. It repeats read-only preservation checks, creates a stopped application from the pinned image with restart policy "no", verifies actual container ID/image/ownership/policy/zero restarts, the image entrypoint and the reviewed app command and repeats the stopped preservation comparison before the one start. The helper consumes the attempt before creation. It waits for actual healthy readiness under a finite bound and verifies the same container, original engine start timestamp/host PID and least-privilege readback. It rechecks ledger/database/object privileges after readiness and requires exactly one writer generation increment from the coordinated stopped snapshot, with a different nonce. If startup fails it stops only the verified owned container if needed, records stopped or uncertain state, leaves maintenance fenced, and never starts again. Do not invoke normal Compose up or start during this attempt.

```sh
set -eu
./scripts/maintenance.sh start
```

Check the actual new app image ID, unchanged PostgreSQL container/volume, migration container settlement, readiness, the new writer generation and nonce, exact durable data and authorized startup recovery transitions, reader/advisory-role grants, retained key/operator identity and existing-account sign-in. Verify the updated UI, saved boards/history, reconnect and peer presence before reopening the existing ingress. Do not run fresh bootstrap smoke against this populated installation. Keep capture-only or configured mail mode unchanged. Check the separate acceptance and capacity requirements before publication.

Only after accepted readback, restore the normal restart policy on the **same** verified healthy container. This is an explicit separate action with no recreate, pull, build, start or new writer acquisition. The helper verifies identity, original start timestamp/host PID, zero restart count and recorded readiness before and after the in-place policy update. The current database/privilege contract and exact ready writer record must still match before updating the policy. Keep the attempt directory and acceptance evidence.

```sh
set -eu
./scripts/maintenance.sh enable-restart
```

Do not run Compose up to restore the policy; changing the override and recreating the app would acquire a second writer generation. For later normal maintenance, return to the original Compose file list and record the accepted image as COMMONFIELD_IMAGE without launching anything now. The maintenance override is only applied inside the helper. If the policy update is uncertain, preserve evidence and keep ingress fenced.

### Read-only policy outcome reconciliation

A nonzero final policy-operation exit has three distinct outcomes:

- **policy-update** means the update command reported failure; whether the engine changed the policy is uncertain.
- **policy-readback** means the command reported success but exact post-update verification did not complete.
- **restart policy already applied and verified; restart-enabled receipt failed** means the helper verified the in-place update on the same healthy original process, but could not persist the final receipt. The policy was applied and verified at that observation, even though the command returns nonzero.

For these policy outcomes, preserve the original attempt directory, diagnostic and acceptance records. Keep ingress fenced while reconciling the current state. Do not retry enable-restart, write a replacement success receipt, roll the policy back, stop, recreate or start the app merely because the receipt failed. Use the original project, Compose file set, independently verified image ID and original maintenance-attempt directory. The following is a read-only policy observation, without any new receipt:

```sh
set -eu
: "${MAINTENANCE_RUN:?Set the original maintenance attempt directory}"
: "${COMPOSE_PROJECT_NAME:?Set the original project}"
: "${COMPOSE_FILE:?Set the original Compose file set}"
: "${COMMONFIELD_VERIFIED_IMAGE_ID:?Set the original verified image ID}"
test -d "$MAINTENANCE_RUN/policy-update"
test "$(sed -n '1p' "$MAINTENANCE_RUN/binding")" = "$COMPOSE_PROJECT_NAME"
test "$(sed -n '2p' "$MAINTENANCE_RUN/binding")" = "$COMPOSE_FILE"
test "$(sed -n '3p' "$MAINTENANCE_RUN/binding")" = "$COMMONFIELD_VERIFIED_IMAGE_ID"
app=$(cat "$MAINTENANCE_RUN/app.id")
pg=$(sed -n '4p' "$MAINTENANCE_RUN/binding")
for container_id in "$app" "$pg"; do
  test "${#container_id}" -eq 64
  case "$container_id" in *[!0-9a-f]*) exit 2 ;; esac
done
printf '%s\n' "$app" | cmp -s - "$MAINTENANCE_RUN/app-ready"
test "$(docker compose ps --all -q app)" = "$app"
test "$(docker container inspect --format '{{.Id}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' "$app")" = "$app $COMMONFIELD_VERIFIED_IMAGE_ID $COMPOSE_PROJECT_NAME app"
observed=$(docker container inspect --format '{{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{.RestartCount}}' "$app")
case "$observed" in 'running no 0'|'running unless-stopped 0') ;; *) exit 2 ;; esac
test "$(docker container inspect --format '{{.State.StartedAt}} {{.State.Pid}}' "$app")" = "$(cat "$MAINTENANCE_RUN/app-process")"
test "$(docker container inspect --format '{{.State.Health.Status}}' "$app")" = healthy
test "$(docker compose ps --all -q postgres)" = "$pg"
test "$(docker container inspect --format '{{.State.Status}}' "$pg")" = running
writer=$(docker compose exec -T -e "PGOPTIONS=-c default_transaction_read_only=on -c timezone=UTC -c datestyle=ISO -c search_path=pg_catalog" postgres psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d commonfield -c 'SELECT generation,owner_nonce FROM public.writer_epoch WHERE singleton;')
test "$writer" = "$(cat "$MAINTENANCE_RUN/post-start/writer")"
printf '%s\n' "Read-only reconciliation: $observed; restart-enabled untouched."
```

A successful observation establishes only the current policy, unchanged process/image/project, health and writer identity. Preserve it separately from the failed original receipt. If any comparison fails, keep the uncertainty and maintenance fence; do not alter the running state to obtain a clean readback. Further recovery, if needed, is a separate decision based on actual current state. A receipt failure after verified policy application alone is not a reason to stop the writer.

For failures outside this policy-outcome reconciliation, if any step fails or a later write is possible, keep ingress fenced, stop the app again, positively verify writer drain and capture a distinct later-write backup. Never overwrite the earlier backup, restore a dump over the current database, delete ledger rows or restart an old writer automatically. If the database was unchanged and no later writer could have acquired ownership, an independently checked compatible old image may be selected as a deliberate recovery decision. Otherwise prefer forward recovery on the verified current schema, with preserved intervening writes and an explicit recovery decision. Restoring the old backup is only for an isolated clean destination until later data is reconciled. The general migrator supports ordered additive SQL but this specific upgrade procedure refuses any previously incomplete or different ledger; other source/schema versions require a separately tested upgrade path.

## Keys, origins and delivery recovery

- Keep `.commonfield/invitation_key` across rebuilds, restarts, upgrades and restores. It encrypts retained invitation secrets; a lost key cannot be reconstructed from token hashes. Do not print it in logs or support messages.
- The Teams command service derives its receipt binding key from that same retained installation secret with a separate, versioned HKDF context. Restore the matching key with the database to preserve exact-operation replay. Independent key rotation for Teams receipts is currently unsupported.
- Invitation encryption is bound to the exact canonical origin as well as the invitation recipient, team and role. **Changing hostname, scheme or port invalidates redisclosure/delivery of old envelopes**. Existing copied URLs may also point to the old host. Complete local bootstrap before switching to HTTPS and issue invitations only after the final origin is configured. Revoke/reissue outstanding invitations after an intentional domain change; there is no automatic domain/key migration tool.
- Interrupted `sending`/`queued` attempts are recovered as `uncertain` only after writer ownership acquisition, under generation/nonce fencing and before readiness. They are never automatically resent or marked failed. Inspect the private capture inbox/provider log and confirm with the recipient before explicitly resending; duplicates remain possible. Terminal invitation membership state is not reopened. See [SMTP setup and outcome semantics](smtp.md).
- Setup refuses a partial retained-secret set instead of generating replacement keys. Restore the complete matching `.commonfield/` backup before rerunning setup. If **all** secret files were lost, setup cannot distinguish that loss from a fresh install: never run it to regenerate credentials for an existing database.
- Initial database init scripts run only for an empty database volume. If initialisation fails partway through, preserve diagnostics and investigate; for a disposable, empty install only, remove its project-specific resources and rerun. Never use this to repair a populated production database.

## Health and support

`docker compose ps` and `/api/ready` report readiness (database plus single-writer authority). Logs intentionally omit passwords and invitation URLs. New deployment scripts produce a sanitized diagnostic with release, run ID, phase, exception class, bounded stack locations and mutation uncertainty, never arbitrary exception messages or SQL. Migration/startup diagnostic paths are under the container's `/tmp` (ephemeral); retrieve the specific file with `docker compose cp` before recreating that container. Setup diagnostics are under private `.commonfield/`. Do not upload database dumps, config archives, raw capture messages or credentials for support.

One app replica only; no horizontal scaling, capacity guarantee, confirmed inbox delivery, automatic backup scheduling, or comprehensive production hardening is claimed. Restrict host access and monitor disk use, certificate renewal, database readiness and backups. Fresh-install Docker tags are version-pinned. The maintenance procedure separately requires the independently verified immutable local image ID; review upstream image/security updates deliberately.
