#!/bin/bash
# Bring a stack up with the right compose pair. `docker compose` (v2), not the
# v1 `docker-compose` binary this used to call — v1 happened to exist on one
# machine, which is the only reason it ever worked.
set -euo pipefail

ENV=${1:-development}
cd "$(dirname "$0")/.."

case $ENV in
  development) FILES=() ;;
  staging)     FILES=(-f docker-compose.yml -f docker-compose.staging.yml) ;;
  production)  FILES=(-f docker-compose.yml -f docker-compose.production.yml) ;;
  *)
    echo "Usage: $0 {development|staging|production}" >&2
    exit 1
    ;;
esac

SOURCE=".env.$ENV"
if [ ! -f "$SOURCE" ]; then
  echo "$SOURCE does not exist — copy .env.example to it first." >&2
  exit 1
fi

# `cp .env.production .env` used to run unconditionally, so a hand-edited
# root .env was overwritten without a word. Keep a copy and say so.
if [ -f .env ] && ! cmp -s .env "$SOURCE"; then
  BACKUP=".env.bak.$(date +%Y%m%d%H%M%S)"
  cp .env "$BACKUP"
  echo "Existing .env differs from $SOURCE — kept a copy at $BACKUP"
fi
cp "$SOURCE" .env

# `${FILES[@]+…}`: bash 3.2 (macOS) calls an empty array unbound.
DC=(docker compose ${FILES[@]+"${FILES[@]}"})
# The container of a service that is running now, or nothing.
running() { "${DC[@]}" ps -q --status running "$1" 2>/dev/null | head -n 1; }

if [ "$ENV" = production ]; then
  scripts/check-deploy-env.sh .env
fi

echo "Building ($ENV)..."
# What is running now, kept as <image>:prev for a rollback (docs/DEPLOYMENT.md「部署回滚」). Taken from the container, not
# from the image's tag: after a deploy that failed the tag is already the new build.
for service in backend frontend; do
  container=$(running "$service")
  if [ -n "$container" ]; then
    docker tag "$(docker inspect --format '{{.Image}}' "$container")" \
      "$(docker inspect --format '{{.Config.Image}}' "$container" | sed 's/:[^:/]*$//'):prev"
  fi
done
"${DC[@]}" build

# A migration has no automatic way back: no upgrade without a backup of this moment. First deploy: nothing to save.
if [ "$ENV" = production ] && [ -n "$(running db)" ]; then
  if [ -z "$(running backup)" ]; then
    echo "The db is running but the backup service is not: start it (or take a backup by hand) first." >&2
    exit 1
  fi
  echo "Backing up..."
  rc=0
  "${DC[@]}" exec -T backup /scripts/backup-db.sh /backups || rc=$?
  # 3: written, but there is no alert webhook or off-site copy (scripts/backup-db.sh).
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 3 ]; then
    echo "The backup failed (exit $rc). Nothing was deployed." >&2
    exit 1
  fi
fi

# <container id>...: all of them pass the health check within 3 minutes.
healthy() {
  local id ok
  for _ in $(seq 90); do
    ok=1
    for id in "$@"; do
      [ "$(docker inspect --format '{{.State.Health.Status}}' "$id" 2>/dev/null)" = healthy ] || ok=0
    done
    [ "$ok" = 1 ] && return 0
    sleep 2
  done
  return 1
}

# By itself and first, while the old version goes on answering. A plain `up -d` runs it too (compose `depends_on`), but
# stops the old backends before it: 21 s of 502, and for good when a migration fails (measured 2027-01-02).
echo "Migrating..."
if ! "${DC[@]}" run --rm -T migrate; then
  echo "Not deployed: the migrate step failed (above). What was running still runs. Fix it and run this again." >&2
  exit 1
fi

# The new backends start beside the old ones, which leave once the new ones answer. nginx finds them by name.
OLD=$("${DC[@]}" ps -q --status running backend)
if [ "$ENV" = production ] && [ -n "$OLD" ]; then
  echo "Replacing the backend..."
  "${DC[@]}" up -d --no-deps --no-recreate --scale "backend=$(($(echo "$OLD" | wc -l) * 2))" backend
  NEW=$("${DC[@]}" ps -aq backend | grep -vxF "$OLD")
  # shellcheck disable=SC2086 # one id a line
  if ! healthy $NEW; then
    docker logs --tail 40 "$(echo "$NEW" | head -n 1)" >&2
    docker rm -f $NEW >/dev/null
    echo "Not deployed: the new backend does not pass its health check (above). The old one still runs, on the" >&2
    echo "migrated database. Fix it and run this again, or roll back: docs/DEPLOYMENT.md「部署回滚」." >&2
    exit 1
  fi
  sleep 12 # nginx leaves a backend that refused it, as a starting one does, alone for 10 s
  # shellcheck disable=SC2086
  docker stop $OLD >/dev/null && docker rm $OLD >/dev/null
fi

echo "Starting the rest ($ENV)..."
# shellcheck disable=SC2046
"${DC[@]}" up -d --no-deps $("${DC[@]}" config --services | grep -vx migrate)

# nginx reads its configuration at start, and a file that git replaced is not the one the container has mounted.
if [ "$ENV" = production ] && ! "${DC[@]}" exec -T nginx cat /etc/nginx/nginx.conf | cmp -s - nginx.conf; then
  "${DC[@]}" restart nginx
fi

# shellcheck disable=SC2046
if ! healthy $("${DC[@]}" ps -q backend); then
  "${DC[@]}" logs --tail 40 backend >&2
  echo "The backend does not pass its health check (above)." >&2
  exit 1
fi

"${DC[@]}" exec -T backend python manage.py post_deploy
echo "Deployment complete ($ENV)"
