# NotifyX

[![CI](https://github.com/bhushansheety24-collab/notification-system/actions/workflows/ci.yml/badge.svg)](https://github.com/bhushansheety24-collab/notification-system/actions/workflows/ci.yml)

NotifyX is a multi-channel notification platform for Email, SMS, and Push delivery. It separates HTTP intake from asynchronous delivery, stores notification state in PostgreSQL, uses Redis/BullMQ as disposable transport, and tracks per-channel delivery attempts, retries, dead letters, and provider failover.

Status: implemented and tested locally. Render deployment configuration is prepared, but the application has not been deployed or verified in this repository state.

## Architecture

```mermaid
flowchart LR
    Client[Client / Dashboard] --> API[NestJS API]
    API --> Postgres[(PostgreSQL)]
    API --> Redis[(Redis / BullMQ)]
    Redis --> Worker[NestJS Worker]
    Worker --> Postgres
    Worker --> Email[Email Provider]
    Worker --> SMS[SMS Provider]
    Worker --> Push[Push Provider]
    Worker --> DLQ[(Dead Letter Queue)]
```

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as PostgreSQL
    participant Q as Redis/BullMQ
    participant W as Worker
    participant R as Provider

    C->>A: POST /notifications
    A->>P: Persist notification + deliveries
    A->>Q: Enqueue one job per channel
    A-->>C: 202 Accepted
    Q->>W: Deliver channel job
    W->>P: Mark delivery PROCESSING
    W->>R: Send message
    R-->>W: Accepted / failed
    W->>P: Record attempt and delivery status
    W->>P: Refresh notification roll-up status
```

## Repository structure

```text
notifyx/
├── backend/                 NestJS API and worker
├── frontend/                Next.js admin dashboard
├── docs/                    Architecture notes
├── render.yaml              Render Blueprint
└── README.md                This file
```

## Backend

The backend is a NestJS application with two runtime entrypoints:

- `src/main.ts`: HTTP API
- `src/worker.ts`: BullMQ worker

Key modules:

- `notifications`: intake, idempotency, lifecycle, reads, retry, attempts
- `queue`: BullMQ producer, worker, job contract, channel delivery port
- `providers`: Resend, Twilio, Firebase, routing, failover wrappers
- `dead-letter`: dead-letter persistence, inspection, replay
- `health`: liveness and readiness checks

## Frontend

The frontend is a Next.js dashboard with pages for overview, notification history, dead letters, provider monitoring, and analytics. It calls backend APIs through a server-side proxy at `/api/backend/[...path]` so API tokens are not exposed to the browser.

## Notification lifecycle

1. A client submits `POST /api/v1/notifications`.
2. The API validates input and enforces idempotency.
3. PostgreSQL stores one notification and one delivery row per channel.
4. The API enqueues one BullMQ job per channel using a stable job ID: `{notificationId}_{channel}`.
5. The worker claims a delivery, marks it `PROCESSING`, and calls the channel handler.
6. The handler routes to Email, SMS, or Push.
7. The worker records an attempt with provider, status, error, and provider message ID.
8. The worker updates delivery status to `SENT`, `DELIVERED`, `FAILED`, or `QUEUED`.
9. PostgreSQL remains the source of truth; Redis is disposable transport.

Status semantics:

- `SENT`: provider accepted the message.
- `DELIVERED`: provider response already reports delivery.
- `FAILED`: final failed attempt.
- Notification status is a roll-up of independent channel delivery states.

## Provider integrations

- Email: `ResendEmailProvider` uses the official Resend SDK.
- SMS: `TwilioSmsProvider` uses the official Twilio SDK and prefers `TWILIO_PHONE_NUMBER`, falling back to `TWILIO_FROM_NUMBER`.
- Push: `FirebasePushProvider` uses Firebase Admin SDK, initializes lazily, reads a service-account file or environment fallback, and removes invalid device tokens.
- Routing is handled by `ChannelDeliveryRouter`.
- Provider acceptance is not treated as final delivery.

## Reliability features

### Retry and backoff

- Configurable attempts: `NOTIFICATION_JOB_ATTEMPTS`
- Base delay: `NOTIFICATION_JOB_BACKOFF_MS`
- Jitter: `NOTIFICATION_JOB_BACKOFF_JITTER`
- BullMQ exponential backoff with jitter
- Stable job IDs prevent duplicate jobs for the same notification/channel
- Failed jobs are retained in BullMQ (`removeOnFail: false`)

### Error classification

- Transient errors retry: network, timeout, rate limit, 5xx
- Permanent errors do not retry: invalid recipient, invalid device token, invalid request
- Provider adapters expose `retryable`
- `UnrecoverableError` marks a job as permanently failed

### Dead letter queue

- Exhausted or permanent failures create a `dead_letter_jobs` row.
- A best-effort copy is also placed in the Redis queue `notifications-dlq`.
- Records preserve notification ID, delivery ID, channel, job ID, attempt count, error details, and timestamps.
- Endpoints:
  - `GET /api/v1/dead-letters`
  - `GET /api/v1/dead-letters/:id`
  - `POST /api/v1/dead-letters/:id/replay`
- Replay reuses the stable BullMQ job ID and only re-queues deliveries still in `FAILED`.

### Idempotency

- Client-provided `Idempotency-Key` header is supported.
- Keys are scoped per user and stored in PostgreSQL.
- Request payload hashes are stored and compared.
- Duplicate requests with the same key and payload return the original notification.
- Reusing a key with a different payload returns `409 IDEMPOTENCY_KEY_MISMATCH`.
- Concurrent requests are protected by the database unique constraint on `(userId, idempotencyKey)`.

### Rate limiting

- Distributed Redis fixed-window rate limiter.
- Per-user and per-channel counters.
- Configurable through environment variables.
- Returns HTTP 429 with `X-RateLimit-*` and `Retry-After` headers.
- Fails open if Redis is unavailable.

### Provider failover and circuit breaker

- Email, SMS, and Push providers are wrapped in failover providers.
- Circuit breakers open after repeated retryable provider failures.
- Failover occurs only for retryable HTTP failures with a status code.
- Permanent errors and network timeouts without a response do not trigger failover to a backup.
- Circuit breaker state is currently in-memory per process.

## API endpoints

Base URL: `/api/v1`

### Health

```http
GET /health
GET /health/ready
```

### Notifications

```http
POST /notifications
GET /notifications
GET /notifications/:id
GET /notifications/:id/attempts
POST /notifications/:id/retry
```

Create notification request:

```json
{
  "userId": "11111111-1111-4111-8111-111111111111",
  "eventType": "ORDER_CONFIRMED",
  "channels": ["EMAIL", "SMS"],
  "priority": "HIGH",
  "idempotencyKey": "order-123",
  "payload": { "orderId": "123" }
}
```

Headers:

```http
Idempotency-Key: order-123
```

Create response:

```json
{
  "data": {
    "id": "notification-id",
    "userId": "11111111-1111-4111-8111-111111111111",
    "eventType": "ORDER_CONFIRMED",
    "priority": "HIGH",
    "status": "QUEUED",
    "idempotencyKey": "order-123",
    "payload": { "orderId": "123" },
    "createdAt": "2026-01-01T00:00:00.000Z",
    "updatedAt": "2026-01-01T00:00:00.000Z",
    "deliveries": [
      { "id": "delivery-id", "channel": "EMAIL", "status": "QUEUED", "createdAt": "...", "updatedAt": "..." }
    ]
  },
  "meta": { "duplicate": false }
}
```

List response:

```json
{
  "data": [],
  "meta": { "limit": 20, "hasMore": false, "nextCursor": null }
}
```

Retry request:

```json
{ "channels": ["EMAIL"] }
```

### Dead letters

```http
GET /dead-letters
GET /dead-letters/:id
POST /dead-letters/:id/replay
```

Replay requires `x-dlq-replay-token` when `DEAD_LETTER_REPLAY_TOKEN` is configured.

## Environment variables

Backend:

```text
NODE_ENV
PORT
API_PREFIX
APP_NAME
APP_VERSION
LOG_LEVEL
CORS_ORIGINS

DATABASE_URL
DATABASE_POOL_MAX
DATABASE_CONNECTION_TIMEOUT_MS
DATABASE_IDLE_TIMEOUT_MS

REDIS_URL
REDIS_KEY_PREFIX
REDIS_CONNECT_TIMEOUT_MS
NOTIFICATION_QUEUE_NAME
NOTIFICATION_WORKER_CONCURRENCY
NOTIFICATION_JOB_ATTEMPTS
NOTIFICATION_JOB_BACKOFF_MS
NOTIFICATION_JOB_BACKOFF_JITTER
DEAD_LETTER_QUEUE_NAME
DEAD_LETTER_REPLAY_TOKEN
ADMIN_API_TOKEN

RATE_LIMIT_WINDOW_SECONDS
RATE_LIMIT_USER_MAX_REQUESTS
RATE_LIMIT_CHANNEL_MAX_REQUESTS
RATE_LIMIT_ENABLED

PROVIDER_CIRCUIT_FAILURE_THRESHOLD
PROVIDER_CIRCUIT_OPEN_MS

RESEND_API_KEY
EMAIL_FROM
RESEND_FROM_EMAIL
RESEND_API_URL

TWILIO_ACCOUNT_SID
TWILIO_AUTH_TOKEN
TWILIO_FROM_NUMBER
TWILIO_PHONE_NUMBER

FIREBASE_SERVICE_ACCOUNT_PATH
FIREBASE_PROJECT_ID
FIREBASE_CLIENT_EMAIL
FIREBASE_PRIVATE_KEY
```

Frontend:

```text
BACKEND_API_URL
BACKEND_SERVICE_URL
NOTIFYX_ADMIN_API_TOKEN
DLQ_REPLAY_TOKEN
```

No secrets are committed. `.env` is git-ignored. Use `.env.example` as the template.

## Local setup

Backend:

```bash
cd backend
npm install
cp .env.example .env
# Edit .env with real local values
npm run prisma:generate
npm run prisma:migrate
npm run start:dev
```

Worker:

```bash
cd backend
npm run start:worker:dev
```

Frontend:

```bash
cd frontend
npm install
npm run dev
```

Redis:

```bash
docker run --name notifyx-redis -p 6379:6379 -d redis:7-alpine
```

PostgreSQL and Redis must be running before API, worker, and queue tests.

## Database and migrations

- Prisma schema: `backend/prisma/schema.prisma`
- Migrations: `backend/prisma/migrations`
- Development: `npm run prisma:migrate`
- Production: `npx prisma migrate deploy`
- Never run `prisma migrate reset` in production.

## Testing

Backend:

```bash
cd backend
npm run typecheck
npm run lint
npm run build
npm test            # Jest unit tests
npm run test:cov    # unit tests + coverage report (backend/coverage/)
npm run test:e2e
RUN_REDIS_TESTS=1 npm run test:queue
RUN_INFRA_TESTS=1 npm run test:infra
```

Frontend:

```bash
cd frontend
npx tsc --noEmit
npm run lint
npm run build
```

Test categories:

- Unit tests (Jest + ts-jest): retry handling, dead-letter queue, job replay, rate limiting, circuit breaker, provider failover, providers and services. PostgreSQL, Redis/BullMQ and the email/SMS/push providers are mocked, so they need no running services.
- E2E tests: API routing and validation
- Queue tests: Redis-backed BullMQ behavior
- Infrastructure tests: real PostgreSQL, Redis, and BullMQ

GitHub Actions (`.github/workflows/ci.yml`) installs dependencies, type-checks, and runs the Jest unit tests with coverage on every push and pull request. Coverage floors for the core delivery modules are set in `backend/jest.config.mjs`.

The infrastructure test requires a reachable Neon/PostgreSQL database. If it is unavailable, the suite is skipped or fails at connection time.

## Deployment

Render configuration is in `render.yaml`.

- API and worker are separate services.
- API runs migrations during build.
- Worker does not expose HTTP.
- Frontend proxies backend calls through `/api/backend`.
- Secrets are configured in Render, not committed.

Manual deployment steps are documented in `backend/README.md`.

## Limitations

- Authentication uses a shared admin token, not a full user identity system.
- Provider circuit-breaker state is in-memory per process.
- No dedicated backend analytics endpoints exist; dashboard analytics are computed from recent notifications.
- Notification history search and channel filtering are partly client-side because the backend does not expose those filters.
- Provider monitoring does not expose circuit-breaker state or provider error metrics.
- The real-infrastructure test suite depends on external Neon PostgreSQL availability.
- The application has not been deployed or verified on Render in this repository state.

## Troubleshooting

- `PostgreSQL is not reachable`: verify `DATABASE_URL`, network access, and migrations.
- `Redis is not reachable`: verify `REDIS_URL` and Redis availability.
- `401` from admin endpoints: set matching `ADMIN_API_TOKEN` and frontend `NOTIFYX_ADMIN_API_TOKEN`.
- DLQ replay `403`: set matching `DEAD_LETTER_REPLAY_TOKEN` and frontend `DLQ_REPLAY_TOKEN`.
- Firebase errors: use environment-variable fallback instead of committing `firebase/service-account.json`.
- Rate limit `429`: adjust `RATE_LIMIT_*` settings or inspect Redis counters.

## Architecture decisions and trade-offs

- PostgreSQL is the source of truth; Redis is disposable transport.
- Jobs carry identifiers only; workers read payloads from PostgreSQL.
- One delivery row and one BullMQ job exist per channel.
- Provider acceptance is not treated as final delivery.
- Dead letters are persisted in PostgreSQL before the best-effort Redis copy.
- Idempotency is enforced at the database level.
- Failover avoids backup calls when acceptance is uncertain.
- The dashboard uses a server-side proxy to avoid exposing secrets.

## GitHub project description

NotifyX is a production-style multi-channel notification platform built with NestJS, Prisma, PostgreSQL, Redis, BullMQ, Next.js, and provider adapters for Email, SMS, and Push. It supports idempotent intake, per-channel delivery tracking, retries, dead-letter replay, rate limiting, provider failover, and an operations dashboard.

## Resume bullet points for an SDE-1 backend role

- Built a multi-channel notification service with NestJS, PostgreSQL, Redis, and BullMQ, supporting independent Email, SMS, and Push delivery lifecycles.
- Implemented idempotent notification intake with PostgreSQL-backed request hashing and concurrent-request protection.
- Designed retry, exponential backoff, jitter, dead-letter queue, and replay workflows for failed deliveries.
- Integrated Resend, Twilio, and Firebase providers behind provider-independent interfaces with failover and circuit breaker behavior.
- Added distributed Redis rate limiting, admin authentication, health checks, and production deployment configuration.
- Developed a Next.js operations dashboard for notification history, dead letters, analytics, and provider monitoring.
- Wrote unit, E2E, Redis-backed queue, and real-infrastructure tests; validated typecheck, lint, and production builds.