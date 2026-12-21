#!/usr/bin/env bash
# Deploys the commit checked out in this folder to the pm2 process on this server (GitHub issue #116).
# Run on the EC2 server from the backend folder; GitHub Actions (.github/workflows/deploy.yml) does
# this automatically on every push to main, once its Build job passes:
#   bash scripts/deploy.sh
# Steps: build → migrate → pm2 reload → wait for /health/ready → roll back on failure.
# Rollback = check out the previous live commit, rebuild and reload (the database stays migrated,
# so every migration must also work with the previous version).
set -Eeuo pipefail

# Everything runs inside main(), which bash reads whole before running it: a rollback checks out
# another commit, which can rewrite this very file while it runs.
main() {
  cd "$(dirname "$0")/.."

  local APP=${PM2_APP:-chess-api} # the existing pm2 process (kept, never replaced)
  local PORT=${PORT:-3000}
  local LOCK=/tmp/quickchess-deploy.lock

  # A non-interactive SSH session may not load nvm; find node and pm2 if they come from it.
  if ! command -v node >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$HOME/.nvm/nvm.sh"
  fi
  for tool in node npm pm2 git curl flock; do
    command -v "$tool" >/dev/null 2>&1 || fail "'$tool' not found on PATH"
  done

  # One deploy at a time (a manual one and an automatic one must not overlap).
  exec 9>"$LOCK"
  flock -n 9 || fail "another deploy is running; aborting"

  [ -f .env ] || fail ".env not found in $(pwd)"
  pm2 describe "$APP" >/dev/null 2>&1 || fail "pm2 process '$APP' not found (set PM2_APP)"

  local TAG PREV
  TAG=$(git rev-parse --short HEAD)
  PREV=$(cat .deployed-commit 2>/dev/null || true) # the last commit that went live
  log "deploying $TAG ($(git log -1 --format=%s)); running now: ${PREV:-unknown}"

  log "building (the running version keeps serving)"
  if ! build; then
    log "build failed"
    restore "$PREV" "$TAG"
    exit 1
  fi

  log "applying database migrations"
  if ! npm run db:migrate; then
    log "migrations failed"
    restore "$PREV" "$TAG"
    exit 1
  fi

  log "reloading $APP"
  reload "$TAG"
  if ready "$PORT"; then
    echo "$TAG" >.deployed-commit
    log "healthy: $(curl -fsS "http://127.0.0.1:$PORT/health/ready")"
    log "done: $TAG is live"
    exit 0
  fi

  log "new version did not become ready; last logs:"
  pm2 logs "$APP" --lines 80 --nostream || true
  if [ -n "$PREV" ] && [ "$PREV" != "$TAG" ]; then
    log "rolling back to $PREV (checkout + rebuild)"
    git checkout -q --detach "$PREV"
    if build && reload "$PREV" && ready "$PORT"; then
      log "rollback to $PREV is serving"
    else
      log "ROLLBACK ALSO FAILED: check the server"
    fi
  else
    log "no previous commit recorded to roll back to: check the server"
  fi
  exit 1
}

log() { echo "[deploy $(date '+%H:%M:%S')] $*"; }
fail() {
  log "$*"
  exit 1
}

# npm ci also installs the dev tools: TypeScript for the build, drizzle-kit for db:migrate.
build() { npm ci --no-audit --no-fund && npm run build; }

# GIT_COMMIT is shown on the Insights page; --update-env passes it to the restarted process.
reload() { GIT_COMMIT="$1" pm2 reload "$APP" --update-env && pm2 save >/dev/null; }

ready() {
  local _
  for _ in $(seq 1 30); do
    curl -fsS --max-time 3 "http://127.0.0.1:$1/health/ready" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

# The build or migration failed before the reload: the old process still runs, but the folder
# now holds the new code. Put the files back to the live commit so a later restart runs it.
restore() {
  local prev=$1 tag=$2
  if [ -n "$prev" ] && [ "$prev" != "$tag" ]; then
    log "restoring the files of $prev (the running version was not touched)"
    git checkout -q --detach "$prev" && build || log "RESTORE FAILED: check the server before any restart"
  fi
}

main "$@"
exit
