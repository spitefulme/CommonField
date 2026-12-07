#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# This deliberately refuses the default or any live project.
project=${COMPOSE_PROJECT_NAME:-}
case "$project" in
  miro-mvp-install-qa) ;;
  miro-mvp-install-qa-????????????????)
    case "${project#miro-mvp-install-qa-}" in *[!a-f0-9]*) exit 2 ;; esac ;;
  *) printf '%s\n' 'Refused: use an unused miro-mvp-install-qa project, optionally with a 16-hex run suffix.' >&2; exit 2 ;;
esac
docker compose exec -T app node docker/smoke.mjs
