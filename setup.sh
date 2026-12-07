#!/bin/sh
set -eu
cd "$(dirname "$0")"
command -v docker >/dev/null || { printf '%s\n' 'Docker is required.' >&2; exit 1; }
docker compose version >/dev/null
umask 077
# Let Compose resolve shell and .env precedence; never source/eval .env.
# Capture privately and stop on config failure before touching directories.
compose_environment=$(docker compose config --environment)
state_dir=$(printf '%s\n' "$compose_environment" | while IFS= read -r entry; do
  case "$entry" in
    COMMONFIELD_STATE_DIR=*) printf '%s\n' "${entry#*=}" ;;
  esac
done)
unset compose_environment
state_dir=${state_dir:-.commonfield}
mkdir -p "$state_dir"
chmod 700 "$state_dir"
docker compose --profile tools run --rm --no-deps --user "$(id -u):$(id -g)" setup
printf '%s\n' 'Setup complete. Start with: docker compose up -d --build --wait'
