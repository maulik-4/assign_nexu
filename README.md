# Ticket Booking REST API

A simple, production-ready Ticket Booking REST API built with Node 24 LTS, TypeScript, Express, PostgreSQL (`pg`, plain SQL), BullMQ on Redis, AWS S3, Docker, Nginx, and GitHub Actions.

## Architecture

```mermaid
flowchart LR
    Client["Client (HTTPS)"] --> Nginx["Nginx 1.28 (TLS + rate limit)"]
    Nginx --> API1["api1 (Express)"]
    Nginx --> API2["api2 (Express)"]
    API1 --> DB[("PostgreSQL 16")]
    API2 --> DB
    API1 --> Redis[("Redis 7 (AOF)")]
    API2 --> Redis
    API1 --> S3["Private S3 (banners/)"]
    API2 --> S3
    Redis --> Worker["BullMQ Worker"]
    Worker --> DB
```

### Concurrency & Double-Booking Prevention
1. **Atomic seat claim**: `POST /events/:id/bookings` runs inside a transaction (`withTransaction`) and executes:
   `UPDATE seats SET status = 'booked' WHERE event_id = $1 AND seat_number = $2 AND status = 'available' RETURNING id`.
   PostgreSQL's row lock guarantees only one concurrent request receives a row; all others get `0` rows and return `409 Conflict`.
2. **Partial unique index**: `bookings(seat_id) WHERE status <> 'cancelled'` prevents a second active booking for the same seat at the schema level.
3. **Outbox-style recovery**: If BullMQ enqueueing fails after commit, the worker sweeps `pending` bookings older than 1 minute and re-queues them using `jobId = booking.id`.

## Local Development

1. Copy `.env.example` to `.env` and fill in values.
2. Start the local stack:
   ```bash
   docker compose up --build
   ```
3. Run migrations and admin seed:
   ```bash
   docker compose exec api1 node dist/migrate.js
   docker compose exec api1 node dist/seed.js
   ```
4. Run tests:
   ```bash
   npm test
   ```

## Deploy

Production deployments run automatically on push to `main` via `.github/workflows/deploy.yml` (using AWS OIDC, ECR, Trivy scan, and AWS SSM `send-command`):
1. Store runtime secrets under `/ticket/prod/*` in AWS SSM Parameter Store (`POSTGRES_PASSWORD`, `JWT_SECRET`, `S3_BUCKET`, `AWS_REGION`, `ECR_REGISTRY`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`).
2. Ensure `/opt/app` on the EC2 instance has the repository cloned and `/etc/letsencrypt/live/app/` provisioned.
3. `scripts/deploy.sh <git-sha>` takes a file lock, fetches `.env` (`chmod 600`) from SSM, pulls the ECR image, runs backward-compatible migrations + admin seed, recreates `api1`, `api2`, and `worker` one by one (`--no-deps`), reloads Nginx, and verifies `https://127.0.0.1/health/ready`.
4. Before enabling `.github/workflows/deploy.yml`, replace the `REPLACE_WITH_*_SHA` placeholders with the full commit SHAs from each GitHub Action's release page.

## Rollback

- **Automatic**: On any error during `scripts/deploy.sh`, the `ERR` trap checks out `.last_good_tag`, restores `IMAGE_TAG` in `.env`, recreates the modified services, and exits `1`. (If it is the very first deploy with no `.last_good_tag`, it exits `1` without rolling back.)
- **Manual**: Run `/opt/app/scripts/deploy.sh <previous-good-sha>` as `root`.

## Backup & Restore

- **Backup**:
  ```bash
  sudo /opt/app/scripts/backup.sh
  ```
  Streams `pg_dump -Fc` to `s3://$S3_BUCKET/backups/ticket_booking_<timestamp>.dump`.
- **Restore**:
  ```bash
  sudo /opt/app/scripts/restore.sh backups/ticket_booking_20270101T000000Z.dump ticket_booking_staging
  ```
  To overwrite the live `ticket_booking` database, pass `--force` explicitly.

## Known Limitations

- **Single-host deployment**: `docker-compose.prod.yml` runs all containers (including PostgreSQL and Redis) on one EC2 host, which is a single point of failure without managed RDS/ElastiCache.
- **No pagination**: `GET /events` and `GET /bookings` return all matching rows; add `LIMIT`/`OFFSET` or cursor pagination if data grows large.
- **Fake confirmation**: The BullMQ worker logs a confirmation message instead of integrating with an external email provider (SES/SendGrid).
- **Backward-compatible migrations only**: Rolling back application code assumes database migrations are additive and backward-compatible.
