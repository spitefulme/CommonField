# Installation

## Commonfield v0.3.0

For a new installation, use a Linux host with Docker Engine, Compose v2 and curl. Allow internet access for the first build. You do not need to install Node.js or PostgreSQL on the host.

1. [Download the v0.3.0 ZIP](https://github.com/spitefulme/CommonField/archive/refs/tags/v0.3.0.zip) and extract it, or clone the tag using the [quick start](../README.md#local-installation). Run commands from the folder containing `compose.yaml`.
2. Follow the quick start to build the image, create the first administrator in a private terminal and initialise a new database. The administrator directory must be separate from the checkout. The example assumes rootful Docker on Linux without user remapping.
3. Check `curl -fsS http://localhost:8080/api/ready` for `"ready":true`. Open `http://localhost:8080/bootstrap` privately and enter your team name, then sign in. On a remote host, use the SSH tunnel below before exposing the site.
4. Invite a second team member. By default invitations go to the local inbox at `http://localhost:8025`. Open the invitation in a separate browser profile on the same machine and join the same board to check live cursors. Configure [SMTP](smtp.md) before sending external invitations.

**Existing installs:** Do not repeat first-time setup. Keep the original Compose project name, database volume, `.commonfield/` directory and protected operator record. Back up before changing images. For the previous schema 24 release, follow the [upgrade instructions](operations.md#upgrade-from-the-previously-delivered-schema-24-version). Older databases or installs without a protected operator record need a separately tested migration. Do not point a fresh install at them.

If startup fails, run `docker compose ps -a` and inspect `docker compose logs --tail=50 app migrate` locally. Check the image name, operator directory permissions and port availability. Do not delete the database volume or share raw logs containing invitation links.

## Protected operator record

The server requires a protected operator record before startup. Its fixed input is `/run/secrets/bootstrap/first-admin.json`, in a read-only, immutable protected directory owned by service UID/GID 1000:1000. The directory must be mode 0700 and the regular file mode 0400 or 0600; symlinks, aliases, exposed permissions and invalid records fail startup closed before database pools or writer ownership open. Existing database-role, origin and invitation-key checks remain.

The record contains exactly `normalizedEmail`, `displayName` and `passwordHash`. Run the [README operator provisioning commands](../README.md#local-installation) before starting the stack. The one-shot, network-disabled Docker container prompts privately, uses the runtime image's Argon2 implementation, and publishes the record without overwriting an existing file. Keep the output outside the repository, image and browser. Keep the chosen credentials for login. For rootless or user-namespace-remapped Docker, set the host directory ownership to the IDs that the daemon maps to container 1000:1000. Never change ownership of an existing populated installation merely to rerun provisioning. Require normalized identity and Argon2id v19 with memory at least 64 MiB, at least three iterations, parallelism one, a CSPRNG salt of at least 16 bytes and 32 output bytes. The provisioning process must enforce the originating password's 12–128 Unicode-scalar policy; the encoded record cannot prove that length. Never print or copy credential material into support logs or source control.

`POST /api/bootstrap` accepts exactly `teamName`. Identity, password, hash aliases and extra properties are rejected; no browser credential fallback exists. A successful bootstrap atomically creates the provisioned User, exact normalized Team name, sole administrator membership, default private Board and singleton marker. It returns only board/team identifiers, without an authenticated session; use ordinary login afterward.

Compose mounts the **directory**, read-only, into the app only. The host path defaults to `/var/lib/commonfield/bootstrap`. Set `COMMONFIELD_BOOTSTRAP_DIR` to an absolute directory outside the checkout if you use a different path. Use a dedicated protected directory containing only `first-admin.json`, and maintain the required owner and modes on the host with the service's UID/GID mapping. Compose does not create a missing directory. `./setup.sh` provisions the database and invitation secrets only.

Keep bootstrap private and enter only the team name at `/bootstrap`. Sign in separately using the identity and password established during provisioning. Additive migration 010 gives the bootstrap transaction a fixed epoch read/row-lock function while keeping the app role's epoch-table access SELECT-only.

## Local setup

Run the README commands from the repository root for a new, empty installation only. To update the previously delivered schema-24 installation, use the [coordinated backup and upgrade](operations.md#upgrade-from-the-previously-delivered-schema-24-version) with the existing project, volumes and protected inputs. `setup.sh` uses a network-isolated Node container to generate five cryptographically random secret files without printing them. By default they live in `.commonfield/`; set `COMMONFIELD_STATE_DIR` to a dedicated absolute directory for disposable QA so setup does not reuse the installed instance's secrets. Setup and Compose use the same selected directory, protected with mode 0700. `COMMONFIELD_IMAGE` can similarly select a dedicated QA image tag instead of overwriting `commonfield:local`. These options do not provision or rotate the separate administrator record. Files are readable by the non-root container via Compose secret mounts; the surrounding host directory prevents other ordinary host users from traversing them. Docker administrators can access these secrets. Compose local secrets are file mounts, not an encrypted secret manager.

Database initialisation creates distinct `commonfield_migration`, `commonfield_app` and `commonfield_writer` login roles. Only the migration role owns schema objects; the app has required table DML and the writer can select/update fencing state, not users or credentials. No application role has superuser, database creation, role creation or bypass-RLS authority. The migration service sees only its credential; the application sees app/writer credentials and the invitation key, never the database administrator or migration password. The database administrator remains available only in the PostgreSQL container for recovery.

`postgres_data` and `mailpit_data` are project-scoped named volumes. Never run `docker compose down -v` on an installation you intend to keep. Setup is not a credential-rotation mechanism; existing database passwords are retained by PostgreSQL after first initialisation.

## Server with HTTPS

Use a DNS hostname under your control pointing at the host, with TCP 80/443 reachable for Caddy certificates and normal HTTPS access. Do not publish PostgreSQL, SMTP or the capture inbox. Do not expose an unclaimed bootstrap endpoint publicly: a submitter can claim the one-time team setup for the pre-provisioned administrator.

1. Clone, provision the protected operator record, run `./setup.sh`, and start the base stack with `docker compose up -d --build --wait`. Keep the default loopback bind and do **not** start Caddy yet. Keep the public firewall closed until step 4.
2. From your own computer, open an SSH tunnel: `ssh -L 8080:127.0.0.1:8080 your-server`. Open `http://localhost:8080/bootstrap` locally, enter the team name, and sign in with your provisioned operator credentials. On the server, verify the one-time bootstrap claim without disclosing account information:

   ```sh
   docker compose exec -T postgres psql -U postgres -d commonfield -Atc 'SELECT count(*) FROM bootstrap_state'
   # Must return 1. Do not proceed with 0.
   ```

3. Before issuing any invitations, create `.env` with your actual hostname and ACME account email:

   ```dotenv
   COMMONFIELD_HOST=board.example.com
   ACME_EMAIL=admin@example.com
   PUBLIC_ORIGIN=https://board.example.com
   ```

4. Start HTTPS using the override, then permit inbound 80/443:

   ```sh
   docker compose -f compose.yaml -f compose.https.yaml up -d --build --wait
   ```

5. Open your exact `https://board.example.com` URL and sign in again. Caddy proxies both HTTP and WebSocket upgrades. The app uses its configured HTTPS origin for invitation URLs, CSRF and WebSocket origin checks, and sets HttpOnly, SameSite=Lax, **Secure** session cookies for HTTPS. No wildcard origins or trusted forwarded-host origin inference are used. Existing HTTP cookies are not migration credentials: sign in through HTTPS. If using SSH to view Mailpit, tunnel local 8025 to the server's 127.0.0.1:8025.

Use the same pair of Compose files on every subsequent server operation. `COMMONFIELD_HOST` must be a plain hostname, not a URL, path or wildcard; the override constructs the exact HTTPS origin. App startup rejects malformed/noncanonical origins. For a different reverse proxy, preserve WebSocket Upgrade handling and the exact `PUBLIC_ORIGIN`; keep its upstream on loopback/private Docker networking.

The app's loopback HTTP port remains available to local operators in HTTPS mode; mutation requests from that HTTP browser origin are refused after switching to HTTPS. Do not change the bind to 0.0.0.0. Do not start an unclaimed server behind an already-live public reverse proxy.

## Invitation delivery

Mailpit is the default `capture` transport. No internal SMTP port is published. Capture message state is persisted and its web UI is localhost-only; messages contain sensitive invitation links. To enable real outbound email, follow [SMTP setup](smtp.md): opt into `compose.smtp.yaml`, provision private username/password files, select required STARTTLS or implicit TLS, and verify your provider sender/domain. Invalid SMTP configuration fails startup without fallback. UI status distinguishes local capture from SMTP acceptance; neither implies external inbox delivery.
