# Commonfield

Commonfield is a self-hosted team whiteboard with sticky notes, standalone text, selection and resizing, connectors, collaborative editing and actor-safe undo/redo. This repository includes the Teams Unit 2 application, PostgreSQL migrations through 024, focused tests and a portable Docker installation. Physical iPhone/Brave owner acceptance is still pending; workshop and public self-service work are not included.

## License

Copyright (C) 2026 Guillermo Moreno.

CommonField is licensed under the GNU Affero General Public License, version 3 or (at your option) any later version (`AGPL-3.0-or-later`). See [LICENSE](LICENSE) and [NOTICE](NOTICE). Modified network services must offer their users the corresponding source under section 13. Third-party dependencies and assets retain their own licences and notices, including the Lucide notice in `src/web/lucide-LICENSE.txt`.

## Local installation

Requirements: Git, Docker Engine/Desktop with the **Docker Compose v2** plugin, a POSIX shell, and internet access for the first build. No host Node.js, Python or package manager is required. On Windows use WSL2. Docker daemon access is administrative access; use a trusted host. [Provision the protected operator record](docs/installation.md#protected-operator-record) before starting Compose.

```sh
# Run from a checkout that contains docker/provision-operator.mjs.
docker build --target runtime -t commonfield-local:operator .
# Administrator step. Use a new dedicated directory. For rootless or remapped
# Docker, use the host owner/group that map to container UID/GID 1000:1000.
sudo test ! -e /var/lib/commonfield/bootstrap && \
  sudo install -d -m 0700 -o 1000 -g 1000 /var/lib/commonfield/bootstrap
docker run --rm -it --network none --read-only --cap-drop ALL --user 1000:1000 \
  --mount type=bind,src=/var/lib/commonfield/bootstrap,dst=/operator-target \
  --entrypoint node commonfield-local:operator docker/provision-operator.mjs
export COMMONFIELD_BOOTSTRAP_DIR=/var/lib/commonfield/bootstrap
./setup.sh
docker compose up -d --build --wait
```

Choose your email, display name and password at the prompts. The provisioning command writes the protected record without replacing an existing one. Preserve that directory and existing state on repeat installs. The commands apply to this source checkout, including the protected operator helper. While the publication pull request is open, use its branch rather than the older default-branch source.

Open **http://localhost:8080/bootstrap** privately and enter the **team name**. Bootstrap is transactional and available once per database. Sign in with the operator credentials you provisioned. Use the exact configured origin.

The app listens on loopback only. PostgreSQL and internal SMTP have **no published ports**. The capture inbox at **http://localhost:8025** is also loopback-only. Default `EMAIL_MODE=capture` captures invitations locally; it does **not** email recipients. For real delivery, explicitly enable the [authenticated TLS SMTP override](docs/smtp.md) with private credential files and a verified provider sender. “SMTP accepted” means transport acceptance, never confirmed inbox delivery. No real provider or recipient receipt is claimed by this release.

```sh
docker compose ps
docker compose logs --tail=50 app migrate
docker compose stop                 # retain data
# docker compose down also retains named data volumes
```

For different ports, copy `.env.example` to `.env`, update **both** `APP_PORT` and `PUBLIC_ORIGIN`, then start. Example: `APP_PORT=8081`, `PUBLIC_ORIGIN=http://localhost:8081`. Origin must be exact, with no trailing slash or path.

**Keep `.commonfield/` private and backed up.** Setup generates random database credentials and a stable invitation-encryption key there; rerunning setup validates and preserves existing keys. Never commit or upload this directory. Do not regenerate it against an existing database.

## Server installation

[Server HTTPS setup](docs/installation.md) includes a Caddy override and the required **private first-owner bootstrap before public exposure**. [Operations](docs/operations.md) covers backup/restore, upgrades, keys, limitations and diagnostics. [Testing](docs/testing.md) provides repeatable smoke commands, and the [verification summary](docs/verification.md) records what was actually exercised and what remains unverified.

## Architecture and scope

One non-root combined TypeScript/React backend/frontend service, one PostgreSQL instance, one private Mailpit capture service (default), and optional outbound Nodemailer SMTP delivery. A separate short-lived migration service runs before application startup. Writer authority uses PostgreSQL advisory ownership and generation/nonce fencing; readiness includes live database access and writer ownership. **Run one application replica only.** No proprietary agent framework, external identity registry or paid runtime is required.

Dependencies are pinned in `pnpm-lock.yaml`; the Docker build verifies pnpm 12.18.0 and runs the included tests, TypeScript checks and frontend/backend compilation. Node.js 22.22.0 is used in the image. The implementation remains an early team-board release: shipping this package is not a claim of full product acceptance, production security certification or measured capacity for twenty concurrent users.
