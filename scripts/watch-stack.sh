#!/bin/bash
# Every 2 minutes from the host's cron (docs/DEPLOYMENT.md「出了问题会怎样」): what is down, and restart what hangs.
#
#   */2 * * * * /srv/soulledger/scripts/watch-stack.sh >> /var/log/soulledger-watch.log 2>&1
#
# Docker restarts a process that EXITS. One that hangs is only marked `unhealthy`: compose does nothing and tells
# nobody, and the in-app alarms are sent by the very worker that may be the one hanging. Hence a script outside all of
# them. On the host, not in a container: that one would need the Docker socket, which is root on this machine.
#
# * unhealthy application container: restarted, one per service and run, at most every 30 minutes, and only while the
#   database and Redis are healthy (without them everything is unhealthy and a restart helps nothing);
# * database, Redis, backup, certificate and whatever is not running: reported, never restarted from here;
# * disk 90 % full: reported.
# One alert per problem a day through OPS_ALERT_WEBHOOK_URL, one line when it is over. Silent when all is well.
set -uo pipefail
cd "$(dirname "$0")/.."
. scripts/ops-alert.sh

STATE=${WATCH_STATE_DIR:-/var/tmp/soulledger-watch}
RESTARTABLE=" backend frontend nginx celery celery-batch celery-outbound celery-beat "
mkdir -p "$STATE" || exit 1
pgrep -f "scripts/deploy.sh" >/dev/null && exit 0 # it stops containers on purpose, and reports by itself
# Read, not sourced: nothing in .env is executed.
OPS_ALERT_WEBHOOK_URL=${OPS_ALERT_WEBHOOK_URL:-$(sed -n 's/^OPS_ALERT_WEBHOOK_URL=//p' .env 2>/dev/null | tail -n 1 | tr -d "\"'")}
DC=(docker compose -f docker-compose.yml -f docker-compose.production.yml)

# <file> <minutes>: it was touched within that time.
recent() { [ -n "$(find "$STATE/$1" -mmin "-$2" 2>/dev/null)" ]; }
# <key> <text>: once a day. The mark is kept when nobody could be told, too: the log has it.
problem() {
  NOW_BAD="$NOW_BAD $1 "
  echo "$(date '+%F %T') $1: $2"
  recent "$1.bad" 1440 || { ops_alert "$1: $2" || true; touch "$STATE/$1.bad"; }
}

NOW_BAD=""
if ! ROWS=$("${DC[@]}" ps -a --format '{{.Service}} {{.State}} {{.Health}} {{.ID}}') ||
   ! SERVICES=$("${DC[@]}" config --services); then
  problem docker "docker compose does not answer"
  exit 1
fi

health_of() { echo "$ROWS" | awk -v s="$1" '$1 == s { print $3; exit }'; }
STORES_OK=0
[ "$(health_of db)" = healthy ] && [ "$(health_of redis)" = healthy ] && STORES_OK=1

for service in $SERVICES; do
  # `migrate`: exited is its normal state. WATCH_IGNORE="synapse" until the chat has been set up.
  [[ " migrate ${WATCH_IGNORE:-} " == *" $service "* ]] && continue
  rows=$(echo "$ROWS" | awk -v s="$service" '$1 == s')
  if ! echo "$rows" | awk '$2 == "running" { found = 1 } END { exit !found }'; then
    problem "$service" "not running ($(echo "$rows" | awk 'NR == 1 { print $2 }' | grep . || echo "no container"))"
    continue
  fi
  sick=$(echo "$rows" | awk '$2 == "running" && $3 == "unhealthy" { print $4; exit }')
  [ -z "$sick" ] && continue
  if [[ "$RESTARTABLE" != *" $service "* ]]; then
    problem "$service" "unhealthy"
  elif [ "$STORES_OK" = 0 ]; then
    problem "$service" "unhealthy; not restarted while the database or Redis is down"
  elif recent "$service.restarted" 30; then
    NOW_BAD="$NOW_BAD $service "
    recent "$service.restarted" 5 || problem "$service-stuck" "still unhealthy after a restart: docker compose logs $service"
  else
    touch "$STATE/$service.restarted"
    docker restart "$sick" >/dev/null && outcome="restarted" || outcome="the restart FAILED"
    problem "$service" "hung (unhealthy); $outcome"
  fi
done

full=$(df -P . | awk 'NR == 2 { sub("%", "", $5); print $5 }')
[ "${full:-0}" -ge "${WATCH_DISK_PERCENT:-90}" ] && problem disk "$full % full"

for mark in "$STATE"/*.bad; do
  [ -e "$mark" ] || continue
  key=$(basename "$mark" .bad)
  # A restarted one is `starting` for a while: over only when a run finds nothing wrong 5 minutes later.
  if [[ "$NOW_BAD" != *" $key "* ]] && ! recent "$key.restarted" 5; then
    rm -f "$mark"
    echo "$(date '+%F %T') $key: recovered"
    ops_alert "$key: recovered" || true
  fi
done
exit 0
