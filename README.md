# Commonfield

Commonfield is a self-hosted whiteboard for teams. Invite people to a board, add sticky notes and text, connect ideas and undo your own edits. **v0.4.0** adds **Your boards**, with previews and the ability for team members to create and rename boards. Creating a board opens it immediately. Team administrators can delete boards and restore them from **Deleted boards** before the restore deadline (30 days by default). See [board lifecycle and account safety](docs/unit4-lifecycle.md) for details.

[Download the latest release](https://github.com/spitefulme/CommonField/releases/latest) · [Installation](docs/installation.md) · [Backup and upgrades](docs/operations.md)

This is a source release for self-hosting. Run one application replica. Keep the board tab open during an interruption: an unsaved draft is not a durable offline copy.

## License

Copyright (C) 2026 Guillermo Moreno.

CommonField is licensed under the GNU Affero General Public License, version 3 or (at your option) any later version (`AGPL-3.0-or-later`). See [LICENSE](LICENSE) and [NOTICE](NOTICE). On a board, open **More → About CommonField** for source and licence links. Modified network services must offer their users the source corresponding to their running version under section 13. For the hosted preview’s Unit 4 build, see [CommonField Unit 4 — Corresponding Source](https://whiteboard.bubblefishux.design/source/unit4-04487da2f636/), which includes the [application source archive](https://whiteboard.bubblefishux.design/source/unit4-04487da2f636/merged-source.tar.gz) and the [HarfBuzz build-source supplement](https://whiteboard.bubblefishux.design/source/unit4-04487da2f636/commonfield-u4-harfbuzz-build-source-v2.tar.gz). Third-party dependencies and assets retain their own licences and notices, including [HarfBuzz and harfbuzzjs](src/web/public/licenses/harfbuzz-notices.txt) and [Lucide](src/web/lucide-LICENSE.txt). The HarfBuzz notice is the aggregate from the verified v2 build-source companion, with trailing whitespace normalized; it includes the retained Unicode and toolchain notices.

## Local installation

Requirements: Git, Docker Engine/Desktop with the **Docker Compose v2** plugin, a POSIX shell, and internet access for the first build. No host Node.js, Python or package manager is required. On Windows use WSL2. Docker daemon access is administrative access; use a trusted host. [Provision the protected operator record](docs/installation.md#protected-operator-record) before starting Compose.

```sh
# Fresh Linux install. Skip the next two lines if you extracted the release ZIP
# and opened a terminal in the extracted folder.
git clone --branch v0.4.0 --depth 1 https://github.com/spitefulme/CommonField.git commonfield
cd commonfield
docker build --target runtime -t commonfield-local:operator .
# Administrator step. Use a new dedicated directory. For rootless or remapped
# Docker, use the host owner/group that map to container UID/GID 1000:1000.
sudo test ! -e /var/lib/commonfield/bootstrap && \
  sudo install -d -m 0700 -o 1000 -g 1000 /var/lib/commonfield/bootstrap
docker run --rm -it --network none --read-only --cap-drop ALL --user 1000:1000 \
  --mount type=bind,src=/var/lib/commonfield/bootstrap,dst=/operator-target \
  --entrypoint node commonfield-local:operator docker/provision-operator.mjs
export COMMONFIELD_BOOTSTRAP_DIR=/var/lib/commonfield/bootstrap
sh ./setup.sh
export COMMONFIELD_IMAGE=commonfield-local:operator
docker compose up -d --no-build --wait
docker compose ps
curl -fsS http://localhost:8080/api/ready
```

Choose your email, display name and password at the prompts. The provisioning command writes the protected record without replacing an existing one. Preserve that directory and existing state on repeat installs. Keep `COMMONFIELD_IMAGE` and `COMMONFIELD_BOOTSTRAP_DIR` set when running Compose in a new shell, or put both values in your private `.env` file. For existing installations, see the [upgrade guidance](docs/installation.md#existing-installs) instead of repeating bootstrap or provisioning.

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
