#!/usr/bin/env bash
set -euo pipefail

export PATH="/snap/bin:$PATH"

if [ $# -lt 2 ]; then
  echo "Usage: $0 <s3-key> <target-db> [--force]"
  exit 1
fi

S3_KEY="$1"
TARGET_DB="$2"
FORCE="${3:-}"
APP_DIR="/opt/app"
COMPOSE_FILE="docker-compose.prod.yml"

if [ "$TARGET_DB" = "ticket_booking" ] && [ "$FORCE" != "--force" ]; then
  echo "Refusing to overwrite live database 'ticket_booking' without --force"
  exit 1
fi

cd "$APP_DIR"
set -a
# shellcheck disable=SC1091
source "${APP_DIR}/.env"
set +a

echo "Ensuring target database '${TARGET_DB}' exists..."
docker compose -f "$COMPOSE_FILE" exec -T db \
  psql -U postgres -tc "SELECT 1 FROM pg_database WHERE datname = '${TARGET_DB}'" | \
  grep -q 1 || \
  docker compose -f "$COMPOSE_FILE" exec -T db \
    psql -U postgres -c "CREATE DATABASE \"${TARGET_DB}\";"

echo "Streaming s3://${S3_BUCKET}/${S3_KEY} into pg_restore..."
aws s3 cp "s3://${S3_BUCKET}/${S3_KEY}" - --region "${AWS_REGION:-ap-southeast-2}" | \
  docker compose -f "$COMPOSE_FILE" exec -T db \
    pg_restore -U postgres -d "$TARGET_DB" --clean --if-exists --no-owner

echo "Row counts in ${TARGET_DB}:"
docker compose -f "$COMPOSE_FILE" exec -T db \
  psql -U postgres -d "$TARGET_DB" -c "
    SELECT 'users' AS table_name, COUNT(*) FROM users
    UNION ALL
    SELECT 'events', COUNT(*) FROM events
    UNION ALL
    SELECT 'seats', COUNT(*) FROM seats
    UNION ALL
    SELECT 'bookings', COUNT(*) FROM bookings;
  "
