# Tests and release boundary

## Start with the standard local checks

This publication starts from the deployed Teams runtime and includes a separately owner-approved application-code and test-quality cleanup. It is not byte-identical to the deployed source and does not include the private native qualification apparatus. Unit 2 registered PostgreSQL/browser drivers and their registration-policy tests are excluded because they embed closed native authority and machine-specific paths. Unit 1's generic disposable registration helpers remain. The optional mobile timing observer is memory-only in this public tree; no private output paths or grants are published. See [Teams publication](teams-publication.md) for exact exclusions, source hashes and fresh public-tree checks. Historical native results do not qualify these changed application-source, test or packaging bytes.

From the application checkout, run:

```sh
pnpm run check
```

This runs the existing typecheck, lint, ordinary Vitest suite and production build in order, stopping at the first failure. It adds no custom runner, service, broker, signing key or resource provisioning. Fix a failing command directly and rerun it before repeating the complete check.

These local checks do not establish real PostgreSQL behaviour, browser collaboration, restart persistence or capacity. Keep those results separate and pending until exercised in an explicitly isolated test environment. Do not run the smoke commands below against the populated preview or use expired test grants. The separate sealed qualification and diagnostic prototypes are historical/supporting work, not prerequisites for this local build command; they must not be presented as a completed usable application.

## Current protected-bootstrap verification boundary

The loader unit suite mocks file operations and uses generated synthetic Argon2id material; it never reads real operator configuration. Bootstrap unit tests cover the server-sourced record, strict teamName body, normalization, origin and precommit authority loss. These checks cannot prove PostgreSQL transaction behavior.

The native integrated command is `pnpm run verify:u1`. Vitest selects 22 PostgreSQL cases: the unchanged original 17-case protected-bootstrap suite and five lifecycle/quota cases. Playwright then runs a separate two-session, rendered browser test, including foreign-board WebSocket denial and operation replay across app restart. The ordinary test command selects neither. Successful collection or inert tests do not establish integrated acceptance.

### Registered disposable Unit 1 run

Use this path only after explicit authorization for one fresh local QA project, its synthetic credentials, exact restart and retirement scope. Use the existing `miro-mvp-install-qa` Compose project only when it is verified unused, with fresh private state and operator directories, separate image tag and unused loopback ports. Keep the preview and any retained runs excluded. Compose the normal file with `compose.u1-qa.yaml` and set `COMMONFIELD_U1_PG_PORT` for PostgreSQL, `APP_PORT` for the app and `PUBLIC_ORIGIN=http://127.0.0.1:<app-port>`. Keep capture mode and do not run mail delivery. Start the fresh database and apply migrations, then create the app container without starting it. Keep the reviewed checkout and disposable fixture exclusive for the run. The QA override publishes PostgreSQL only on loopback and is for this verification only.

The authorized operator supplies an absolute, mode-0700 `COMMONFIELD_U1_REGISTRATION_DIR`. Inside it, provide `registration.json` with exactly `schema: 1`, `project: "miro-mvp-install-qa"`, full `appId` and `postgresId`, integer `pgPort` and `appPort`, PostgreSQL `databaseOid` as a decimal string, the database container's `serverAddress` on the Compose network, and `issuedAt` and `expiresAt` as epoch milliseconds. Record these from the exact fresh project. Supply owner-only `app_password`, `writer_password`, `migration_password`, `operator-record.json` (matching the QA app's protected input), `operator-password` and `member-password` in the same own directory. No database URL fallback exists. Keep these files private and outside the checkout. The registration binds targets and expiry and conveys no authority to run.

Run from the canonical checkout with the existing Chromium installation, no ambient PG connection configuration and approved access to the local Docker daemon:

```sh
COMMONFIELD_U1_REGISTRATION_DIR=/absolute/private/qa-registration pnpm run verify:u1
```

The parent owns the original maximum 900-second work window across the registered lifecycle and the separate maximum 300-second terminal window. Issue expiry from the original start, monitor the whole run, and stop on uncertainty or expiry; do not restart the clock on transition to Playwright. The fixture refuses an expired registration, wrong exact containers, host/port, target, version or role, non-empty database or unexpected clients before fixture writes. It runs the real writer authority and uses isolated table resets. After Vitest succeeds, the Playwright test starts and restarts only the registered app container, exercises private bootstrap, invitation acceptance, two independently authenticated rendered clients, bidirectional sticky collaboration, reload and restart persistence, cross-team denial and active member revocation. Browser tracing, screenshots and video are off to avoid capturing synthetic credentials or invitation links. Runtime checks are still pending. Keep all evidence and retained storage; the command makes no infrastructure removal or retry.

The installation smoke below uses the protected-record bootstrap contract. It requires fresh, disposable PostgreSQL and a matching test-only operator record and login. No real mail, existing customer database or unregistered fixture is authorized by these instructions.

The Docker build installs the pinned dependency lockfile (including Nodemailer and local-only SMTP test dependencies), verifies the pnpm distribution checksum, runs the ordinary suite file-by-file through `scripts/release-suite.mjs`, runs `pnpm run typecheck`, and compiles both backend and frontend. No host JavaScript tooling is needed. `docker build --target build .` reruns the build stage checks when inputs change.

Included tests cover core policies, invitation lifecycle and composition, sticky mutation ledger, generation delivery, session deadlines, bootstrap ownership, React board/access UI and portable deployment contracts. Tests needing private review registries, privileged test-database enrollment, machine-specific attestation, immutable historical evidence, external design snapshots and the old operational harness are deliberately excluded; they are not portable tests and their old results are not attributed to this release. The separate portable entrypoint reuses the actual application and PostgreSQL writer authority, rather than weakening that original protected harness.

The separate SMTP QA driver still uses the released baseline bootstrap contract. For that baseline’s authenticated TLS SMTP fixture tests, startup rejection, restart recovery and capture/SMTP mode-switch checks, use the separate [SMTP verification instructions](smtp-verification.md). They require no live credentials or external recipients; `openssl` and SMTP test dependencies are available only in the build/fixture stages, not the production runtime.

## Disposable fresh-install smoke

Never run the smoke against real user data: it claims a new administrator and writes board/invitation data. It refuses projects outside `miro-mvp-install-qa` or that prefix followed by a hyphen and exactly 16 lowercase hex characters; that name is not proof the project is unused, so abort if any existing resources already occupy it. Use a fresh suffix when earlier QA storage is retained; never reuse that storage. Choose currently unused loopback ports, a new private `COMMONFIELD_STATE_DIR`, and a dedicated `COMMONFIELD_IMAGE` tag. Do not copy or reuse installation secrets. Provision a disposable operator record as described in [installation](installation.md#protected-operator-record) and point `COMMONFIELD_BOOTSTRAP_DIR` at its host directory. In a separate protected file outside the checkout, supply the matching test-only login JSON with exactly the `email` and `password` fields. Pass that file on stdin, never on the command line or in the environment. The paths and ports below are examples:

```sh
export COMPOSE_PROJECT_NAME=miro-mvp-install-qa
export COMMONFIELD_STATE_DIR=/path/to/disposable/secrets
export COMMONFIELD_IMAGE=miro-mvp-install-qa:local
export COMMONFIELD_BOOTSTRAP_DIR=/path/to/disposable/bootstrap
export APP_PORT=18846 MAILPIT_PORT=18847 PUBLIC_ORIGIN=http://127.0.0.1:18846
./setup.sh
docker compose build
docker compose up -d --wait
./scripts/smoke.sh < /path/to/disposable/login.json
docker compose run --rm migrate  # verify no-op migration replay
# Retain volumes, credentials and evidence. Stop/remove only the recorded
# QA containers/network under the separately approved cleanup scope.
# Never use an installation-wide `down -v` as automatic cleanup.
```

The test runs inside the non-root app container and checks readiness, compiled frontend/SPA/error routing, first user-owned bootstrap and replay rejection, login/cookie/session, persisted board write, cross-origin mutation rejection, WebSocket subscription and cross-origin rejection, retained invitation URLs and delivery to the private capture service only. It never prints the supplied login, cookies or invitation URLs. It requires a fresh unclaimed database and intentionally fails on a used database. To repeat, create a disposable empty QA volume, not a reset of real data. `.commonfield/` may be retained for a fresh disposable QA cluster but must not be copied into source control.

## Local HTTPS proxy smoke

`docker/compose.qa-https.yaml` and `docker/Caddyfile.qa` are **test-only**: they use a private self-signed Caddy CA and an unused loopback port 18848, never public ACME or production trust settings. On a fresh disposable `miro-mvp-install-qa` database:

```sh
export COMPOSE_PROJECT_NAME=miro-mvp-install-qa
export COMMONFIELD_STATE_DIR=/path/to/disposable/secrets
export COMMONFIELD_IMAGE=miro-mvp-install-qa:local
export COMMONFIELD_BOOTSTRAP_DIR=/path/to/disposable/bootstrap
export APP_PORT=18846 MAILPIT_PORT=18847
./setup.sh
docker compose -f compose.yaml -f docker/compose.qa-https.yaml up -d --build --wait
./scripts/smoke-https.sh < /path/to/disposable/login.json
docker compose exec -T app node docker/verify-database.mjs
```

The same functional smoke is sent through real HTTPS Caddy reverse proxying and WSS; it verifies Secure cookies, successful subscriptions and rejection of a foreign origin. Only this explicitly selected QA transport accepts its self-signed certificate. Do not use the QA override for hosting. The HTTP and HTTPS smoke each need their own fresh disposable database (clean up only QA resources between them).

For a server deployment, inspect HTTPS certificates and Secure cookie flags in the browser and verify live WebSockets over your chosen proxy before relying on it. Public DNS/ACME provisioning is environment-specific and is not certified by the local smoke. Full end-user acceptance, accessibility across every workflow, all failure modes, and twenty-user capacity are not asserted by these checks.
