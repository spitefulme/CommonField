# Unit 4: board lifecycle and account safety

## Boards and team access

Sign-in opens **Your boards**. Active team members can create a board and rename a live board. A newly created board opens immediately after creation is confirmed. Only active administrators of that team can delete boards or restore them from **Deleted boards**. The team-role checks, session checks and revision comparisons run on the server. Desktop cards and 56 × 40 px compact thumbnails use the same bounded projection of persisted notes, text and connector routes between sampled items. The miniature simplifies connector styling; it does not draw links with a free or omitted endpoint or invent geometry for legacy links. An empty board shows a neutral fallback. The board link and action button remain separate controls. Deleted entries never include a content preview.

Deletion is reversible while the board remains eligible. It retains the board ID and content, invalidates tab proofs and edit leases, and stops ordinary board access. Restoration starts with fresh tabs and leases. It is not a backup restore, purge or erasure. An expired board is not shown as restorable; data retained beyond that point by this Unit is inaccessible through ordinary app routes. Unit 4 does not delete retained content, backups or WAL.

Legacy spatial create, move and colour requests use an opaque tab proof from the board load, tied to the session, board and lifecycle revision. A queued save from an earlier revision cannot apply after restore. Reopen the board if a save reports that the tab is stale. Board library previews are handed off from an authorized board cut after text layout is ready; a deletion that commits during layout loading removes the preview from that response.

A named confirmation is required for delete, restore and member removal. Cancellation does not write. Member removal cannot leave zero active administrators; a stale last-administrator conflict asks the administrator to refresh the roster. There is no role editor. Lifecycle commands carry immutable operation IDs; ambiguous responses are reconciled using a content-free receipt. Confirmed creation opens that exact board; other successful lifecycle actions refresh the board list. A receipt is not proof that the board is still in the state left by that operation.

## Configurable local defaults

Set these environment variables on the **app container**, not the PostgreSQL or migration container. The base installation needs no changes when using defaults. For a different threshold, supply the variables through the `services.app.environment` block of a private Compose override.

| Environment key | Default | Allowed range and effect |
| --- | ---: | --- |
| `BOARD_RETENTION_DAYS` | 30 | 1–30; each day is 24 hours. A board stores the restore deadline at deletion. A new setting affects subsequent deletions only. |
| `LOGIN_IDENTITY_LIMIT` | 5 | 1–100 credential-check reservations per normalized address window. |
| `LOGIN_IDENTITY_SECONDS` | 900 | 1–86,400 seconds; cooldown ends at the database deadline, with no sliding extension on blocked attempts. |
| `LOGIN_GLOBAL_LIMIT` | 120 | 1–1,000 installation-wide login reservations per global window, across addresses. |
| `LOGIN_GLOBAL_SECONDS` | 60 | 1–3,600 seconds for the installation-wide window. |

The login limits are implementation defaults, not separately approved security-design numbers. PostgreSQL serializes reservations across independent requests. The per-address key is a domain-separated HMAC of the trimmed, lowercased address; the application does not store a plaintext attempted address, password, or supplied IP header in the limiter. The installation-wide budget charges valid-shaped attempts before the per-address result, including attempts on an already-saturated address. Sign-in success does not clear either bucket; this avoids allowing successful attempts to reset enforcement for a burst. At most eight Argon2 checks run concurrently in the app process; if that capacity is full, sign-in fails closed rather than queuing password verification. A denied, unknown or limited sign-in returns the same generic denial and never creates or renews a session. Retention of bucket rows is bounded by expiry and the global budget; expired rows are pruned on a subsequent global admission.

## Controlled password replacement

Only an installation operator who already controls the private Compose installation and its migration role may perform a replacement. Do not use this command against a preview or production installation without separate operational authorization. For an authorized installed environment using the Unit 4 app image and schema, run interactively from the installation's Compose project:

```sh
docker compose run --rm --no-deps migrate node docker/replace-password.mjs
```

The command refuses non-terminal input, extra command-line arguments, the wrong runtime UID/GID, and a non-migration database identity. It prompts for the account and a new password twice; password input is hidden and not accepted through arguments or environment variables. Do not put passwords in shell history or share terminal recordings. A replacement must satisfy the existing password rule and differ from the current password. One transaction updates the Argon2id hash, revokes all older sessions for that account and retires their tab/edit proofs. Concurrent old-password sign-in cannot mint a session after replacement. An unconfirmed command outcome is not proof of either failure or success; the operator should verify through the normal sign-in workflow without disclosing password or session values. There is no public or email reset path.

The packaged app reserves one bounded, read-only PostgreSQL connection for socket session checks. Signed-in Teams and legacy sockets are closed with `4401/session_invalid` after committed revocation, even when ordinary application connections are occupied. If the session check cannot reach the database, the app closes the affected sockets without claiming revocation. This check does not authorize content delivery; the normal session, membership and board checks still apply.

## Isolated qualification

Run the packaged migration service before the app. The app refuses startup and fails readiness unless the applied Unit 4 migration digests match the packaged bytes and the app role can resolve and use the required schema. The migrator grants the app read-only access to the migration names and digests, not ledger write or migration authority.

Use the ordinary `pnpm` typecheck, lint, build and file-isolated release suite. The separate `tests/integration/u4/vitest.config.ts` suite is not discovered as part of the release suite by design: it requires disposable PostgreSQL 17 data and refuses absent/surprising socket or existing database state. Use the engineering receipt for the exact private fixture and command. Its optional `COMMONFIELD_U4_BROWSER=1` case uses compiled web assets, sandboxed Chromium on a loopback listener, explicit network origin fencing, and synthetic records only. This is not native acceptance or deployment evidence.
