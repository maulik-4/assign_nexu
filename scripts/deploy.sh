#!/usr/bin/env bash
set -euo pipefail

export PATH="/snap/bin:$PATH"

if [ $# -lt 1 ]; then
  echo "Usage: $0 <git-sha>"
  exit 1
fi

GIT_SHA="$1"
APP_DIR="/opt/app"
COMPOSE_FILE="docker-compose.prod.yml"
LOCK_FILE="/var/lock/ticket-deploy.lock"
LAST_GOOD_FILE="${APP_DIR}/.last_good_tag"
CHANGED_SERVICES=()

# Prevent concurrent deploys
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Another deploy is already in progress"
  exit 1
fi

cd "$APP_DIR"

wait_for_healthy() {
  local service="$1"
  local timeout="${2:-90}"
  local elapsed=0

  echo "Waiting for ${service} to become healthy (timeout ${timeout}s)..."
  while [ "$elapsed" -lt "$timeout" ]; do
    local cid status
    cid=$(docker compose -f "$COMPOSE_FILE" ps -q "$service" || true)
    if [ -n "$cid" ]; then
      status=$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo "unknown")
      if [ "$status" = "healthy" ]; then
        echo "${service} is healthy"
        return 0
      fi
    fi
    sleep 3
    elapsed=$((elapsed + 3))
  done

  echo "Timed out waiting for ${service} to become healthy"
  return 1
}

write_env_file() {
  local tag="$1"
  local tmp_env="${APP_DIR}/.env.tmp"

  aws ssm get-parameters-by-path \
    --path "/ticket/prod" \
    --with-decryption \
    --region ap-southeast-2 \
    --query "Parameters[].[Name,Value]" \
    --output text | while IFS=$'\t' read -r name value; do
      key="${name##*/}"
      printf '%s=%s\n' "$key" "$value"
    done > "$tmp_env"

  printf 'IMAGE_TAG=%s\n' "$tag" >> "$tmp_env"
  chmod 600 "$tmp_env"
  mv "$tmp_env" "${APP_DIR}/.env"
}

rollback() {
  local exit_code=$?
  trap - ERR
  echo "Deploy failed (exit ${exit_code}), starting rollback..."

  if [ ! -f "$LAST_GOOD_FILE" ]; then
    echo "No .last_good_tag found (first deploy). Cannot roll back automatically."
    exit 1
  fi

  local last_good
  last_good=$(cat "$LAST_GOOD_FILE")
  if [ -z "$last_good" ]; then
    echo "Empty .last_good_tag. Cannot roll back."
    exit 1
  fi

  echo "Rolling back to ${last_good}..."
  git checkout "$last_good"
  sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=${last_good}/" "${APP_DIR}/.env"

  if [ ${#CHANGED_SERVICES[@]} -gt 0 ]; then
    docker compose -f "$COMPOSE_FILE" up -d --no-deps --force-recreate "${CHANGED_SERVICES[@]}"
    for svc in "${CHANGED_SERVICES[@]}"; do
      wait_for_healthy "$svc" 90 || true
    done
  fi

  echo "Rollback to ${last_good} complete."
  exit 1
}

trap rollback ERR

echo "Fetching and checking out ${GIT_SHA}..."
git fetch --all --prune
git checkout "$GIT_SHA"

echo "Writing .env from AWS SSM Parameter Store..."
write_env_file "$GIT_SHA"
set -a
# shellcheck disable=SC1091
source "${APP_DIR}/.env"
set +a

echo "Logging in to ECR and pulling images..."
aws ecr get-login-password --region ap-southeast-2 | \
  docker login --username AWS --password-stdin "$ECR_REGISTRY"
docker compose -f "$COMPOSE_FILE" pull

echo "Starting db and redis..."
docker compose -f "$COMPOSE_FILE" up -d db redis
wait_for_healthy db 90
wait_for_healthy redis 90

echo "Running migrations and admin seed..."
docker compose -f "$COMPOSE_FILE" run --rm --no-deps api1 node dist/migrate.js
docker compose -f "$COMPOSE_FILE" run --rm --no-deps api1 node dist/seed.js

for svc in api1 api2 worker; do
  echo "Recreating ${svc}..."
  CHANGED_SERVICES+=("$svc")
  docker compose -f "$COMPOSE_FILE" up -d --no-deps --force-recreate "$svc"
  wait_for_healthy "$svc" 90
done

echo "Ensuring nginx is running and reloading config..."
docker compose -f "$COMPOSE_FILE" up -d --no-deps nginx
docker compose -f "$COMPOSE_FILE" exec -T nginx nginx -t
docker compose -f "$COMPOSE_FILE" exec -T nginx nginx -s reload

echo "Verifying HTTPS health through nginx..."
curl -fsSk https://127.0.0.1/health/ready >/dev/null

echo "$GIT_SHA" > "$LAST_GOOD_FILE"
echo "Deploy of ${GIT_SHA} succeeded!"
