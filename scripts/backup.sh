#!/usr/bin/env bash
set -euo pipefail

export PATH="/snap/bin:$PATH"

APP_DIR="/opt/app"
COMPOSE_FILE="docker-compose.prod.yml"

cd "$APP_DIR"
set -a
# shellcheck disable=SC1091
source "${APP_DIR}/.env"
set +a

TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
S3_KEY="backups/ticket_booking_${TIMESTAMP}.dump"

echo "Backing up ticket_booking to s3://${S3_BUCKET}/${S3_KEY}..."
docker compose -f "$COMPOSE_FILE" exec -T db \
  pg_dump -U postgres -Fc ticket_booking | \
  aws s3 cp - "s3://${S3_BUCKET}/${S3_KEY}" --region "${AWS_REGION:-ap-southeast-2}"

echo "Backup complete: ${S3_KEY}"
