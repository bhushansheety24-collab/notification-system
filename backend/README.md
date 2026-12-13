# NotifyX Backend

Multi-channel notification infrastructure — email, SMS and push — built as an
event-driven, provider-independent NestJS service.

> **Status:** Phase 3 — notification intake, PostgreSQL persistence, BullMQ
> asynchronous processing and per-channel delivery state. Provider adapters
> (Resend, Twilio, FCM) are still behind the `ChannelDeliveryHandler` port; the
> current binding is a stub. See the
> [architecture specification](../docs/ARCHITECTURE.md) for the full design.

---

## Overview

The backend is the HTTP entry point of NotifyX. It is deliberately split from
the delivery plane:

| Process | Responsibility |
|---|---|
| **API** (`src/main.ts`) | validation, idempotent intake, PostgreSQL persistence, queue production, queries |
| **Worker** (`src/worker.ts`) | BullMQ consumption, per-channel state machine, attempt history, retries |
| **Scheduler** (future) | transactional outbox relay, due-notification sweeper |

The API persists the notification and returns without waiting for delivery. The
worker is a separate process, so API and delivery capacity scale independently.
PostgreSQL remains the source of truth; Redis/BullMQ is disposable transport.

### Stack

- Node.js 22+ / TypeScript 6 (ESM)
- NestJS 12
- `class-validator` + `class-transformer`
- PostgreSQL 16+ with Prisma ORM 7 (`prisma-client` generator + `@prisma/adapter-pg`)
- Redis 7 + BullMQ 6 (`ioredis`) for asynchronous channel delivery
- Resend, Twilio, FCM — provider adapters in later phases

---

## Project structure

```
backend/
├─ src/
│  ├─ common/
│  │  ├─ decorators/      # @RequestId()
│  │  ├─ errors/          # error codes + API error contract
│  │  ├─ filters/         # global exception filter
│  │  ├─ guards/          # reserved for auth/tenant guards
│  │  ├─ interceptors/    # request context + access logging
│  │  ├─ logger/          # structured JSON logger
│  │  ├─ middleware/      # request-id middleware
│  │  └─ types/           # shared request types
│  ├─ config/             # env schema, typed config, global config module
│  ├─ infrastructure/
│  │  └─ prisma/          # PrismaService + global PrismaModule
│  ├─ generated/
│  │  └─ prisma/          # generated Prisma Client (git-ignored)
│  ├─ modules/
│  │  ├─ health/          # GET /api/v1/health
│  │  ├─ notifications/   # intake, idempotency, lifecycle, read APIs
│  │  ├─ users/           # tenant operators (phase 1)
│  │  ├─ templates/       # versioned templates (phase 2)
│  │  ├─ providers/       # provider config + routing (phase 4-6)
│  │  └─ queue/           # BullMQ producer, worker, job contract, delivery port
│  ├─ app.module.ts       # API application module
│  ├─ app.setup.ts        # shared HTTP pipeline (used by main + e2e)
│  ├─ main.ts             # API entrypoint
│  └─ worker.ts           # worker entrypoint (no HTTP listener)
├─ prisma/
│  └─ schema.prisma       # data model (source of truth)
├─ test/                  # e2e tests
├─ prisma.config.ts       # Prisma CLI config + connection URL
├─ .env.example
└─ tsconfig.json
```

### Retry, dead letter and replay (Step 10)

- BullMQ retries are exponential with configurable attempts and delay. Jitter is
  applied as a percentage of the calculated delay
  (`NOTIFICATION_JOB_BACKOFF_JITTER`, default `0.2`).
- Transient failures (network, timeout, rate limit, 5xx) are retried. Permanent
  failures (invalid recipient, invalid/expired device token, invalid request)
  are marked `FAILED` immediately and are not retried.
- Each channel has an independent delivery row and BullMQ job. One channel can
  succeed while another fails.
- Exhausted or permanent failures create a `dead_letter_jobs` row and a
  best-effort copy in the `notifications-dlq` queue. The record preserves the
  notification id, delivery id, channel, job id, attempt count, error details
  and timestamps.
- Inspect with `GET /api/v1/dead-letters` and `GET /api/v1/dead-letters/:id`.
- Replay an authorised failure with
  `POST /api/v1/dead-letters/:id/replay`. When `DEAD_LETTER_REPLAY_TOKEN` is
  set, send it as `x-dlq-replay-token`. Replay reuses the stable job id and
  only re-queues deliveries that are still `FAILED`.
- Provider acceptance is recorded as `SENT`; `DELIVERED` is used only when the
  provider response already reports delivery. Provider acceptance is never
  confused with delivery.
- Resend requests use an idempotency key derived from notification, channel and
  attempt number to avoid duplicate sends after a database write failure.

### Production deployment (Render)

1. Create a Render Blueprint from `render.yaml` at the repository root.
2. Provision Neon PostgreSQL and managed Redis, then set:
   - `DATABASE_URL`
   - `REDIS_URL`
3. Set secrets in Render (never commit them):
   - `ADMIN_API_TOKEN`
   - `DEAD_LETTER_REPLAY_TOKEN`
   - `RESEND_API_KEY`
   - `EMAIL_FROM`
   - `TWILIO_ACCOUNT_SID`
   - `TWILIO_AUTH_TOKEN`
   - `TWILIO_FROM_NUMBER`
   - `TWILIO_PHONE_NUMBER`
   - `FIREBASE_PROJECT_ID`
   - `FIREBASE_CLIENT_EMAIL`
   - `FIREBASE_PRIVATE_KEY`
   - `NOTIFYX_ADMIN_API_TOKEN` on the frontend
   - `DLQ_REPLAY_TOKEN` on the frontend
4. Set `CORS_ORIGINS` to the deployed frontend origin.
5. The API build runs `npm ci && npm run build && npx prisma migrate deploy`.
6. The worker build runs `npm ci && npm run build` and starts with `node dist/worker`.
7. The frontend build runs `npm ci && npm run build` and starts with `npm run start`.

Migrations are applied with `prisma migrate deploy`, which is non-destructive. Roll back by
redeploying the previous image/commit and restoring the database from a backup if a
migration must be reversed. Do not use `prisma migrate reset` in production.

Troubleshooting:
- `PostgreSQL is not reachable`: verify `DATABASE_URL`, Neon IP/network access, and that migrations completed.
- `Redis is not reachable`: verify `REDIS_URL` and Render Redis availability.
- `401` from admin endpoints: set matching `ADMIN_API_TOKEN` and `NOTIFYX_ADMIN_API_TOKEN`.
- DLQ replay `403`: set matching `DEAD_LETTER_REPLAY_TOKEN` and `DLQ_REPLAY_TOKEN`.
- Firebase boot errors: use the environment-variable fallback instead of committing `firebase/service-account.json`.

### Module rules

- Every feature module owns its controllers, services and repositories.
- Modules never import another module's repository.
- Cross-module side effects go through the queue or an outbox; modules never
  reach into another module's repository.
- The queue layer depends on `ChannelDeliveryHandler`, not on Resend/Twilio/FCM
  directly, so provider adapters can be added without changing queue code.
- `app.setup.ts` is the single place that configures the HTTP pipeline, so
  tests and production behave identically.

---

## Prerequisites

- Node.js **22 or newer**
- npm **10 or newer**
- PostgreSQL **16 or newer** (local instance, container or managed service)
- Redis **7 or newer** (local instance, container or managed service)

## Getting started

```bash
cd backend
npm install               # also runs `prisma generate`
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
# edit DATABASE_URL and REDIS_URL in .env
npm run prisma:migrate -- --name init    # creates the schema in your database
npm run start:dev                        # API process
npm run start:worker:dev                 # separate worker process
```

The API starts on `http://localhost:3000` with the global prefix `/api/v1`.
The worker starts without an HTTP listener and consumes the configured queue.

```bash
curl http://localhost:3000/api/v1/health
```

A quick local PostgreSQL, if you do not have one:

```bash
docker run --name notifyx-postgres \
  -e POSTGRES_USER=notifyx \
  -e POSTGRES_PASSWORD=notifyx \
  -e POSTGRES_DB=notifyx \
  -p 5432:5432 -d postgres:16
```

A quick local Redis:

```bash
docker run --name notifyx-redis -p 6379:6379 -d redis:7-alpine
```

The API only opens a Redis connection when it first enqueues. The worker opens
its connection at boot and fails fast if Redis is unreachable.

---

## Environment variables

All variables are validated at boot. Invalid values fail fast with a readable
error instead of surfacing later at request time.

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `test` \| `production` |
| `PORT` | `3000` | HTTP port (1–65535) |
| `API_PREFIX` | `api/v1` | Global route prefix |
| `CORS_ORIGINS` | _(empty)_ | Comma-separated origins; `*` allows any |
| `APP_NAME` | `notifyx-api` | Service name used in logs and health |
| `APP_VERSION` | `0.0.0` | Reported by the health endpoint |
| `LOG_LEVEL` | `info` | `error` \| `warn` \| `info` \| `debug` \| `verbose` |
| `DATABASE_URL` | _(required)_ | PostgreSQL connection string |
| `DATABASE_POOL_MAX` | `10` | Max connections per process (1–100) |
| `DATABASE_CONNECTION_TIMEOUT_MS` | `5000` | Time to wait for a connection |
| `DATABASE_IDLE_TIMEOUT_MS` | `30000` | Close idle connections after this long |
| `REDIS_URL` | _(required)_ | `redis://` or `rediss://` connection string |
| `REDIS_KEY_PREFIX` | `notifyx` | BullMQ key prefix; use one per environment |
| `REDIS_CONNECT_TIMEOUT_MS` | `5000` | Worker boot timeout when Redis is unreachable |
| `NOTIFICATION_QUEUE_NAME` | `notifications` | Queue consumed by the worker |
| `NOTIFICATION_WORKER_CONCURRENCY` | `5` | Active jobs per worker process (1–100) |
| `NOTIFICATION_JOB_ATTEMPTS` | `5` | Total attempts per channel job (1–20) |
| `NOTIFICATION_JOB_BACKOFF_MS` | `1000` | Base delay for exponential backoff |
| `RESEND_API_KEY` | _(optional)_ | Resend API key; required only for EMAIL delivery |
| `EMAIL_FROM` | _(required)_ | Verified sender, e.g. `NotifyX <notifications@example.com>` |
| `RESEND_FROM_EMAIL` | _(optional)_ | Legacy fallback for `EMAIL_FROM` |
| `RESEND_API_URL` | `https://api.resend.com/emails` | Resend API endpoint |
| `TWILIO_ACCOUNT_SID` | _(required for SMS)_ | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | _(required for SMS)_ | Twilio auth token |
| `TWILIO_FROM_NUMBER` | _(required for SMS)_ | E.164 Twilio sender number |
| `FIREBASE_PROJECT_ID` | _(required for push)_ | Firebase project ID |
| `FIREBASE_CLIENT_EMAIL` | _(required for push)_ | Firebase service account client email |
| `FIREBASE_PRIVATE_KEY` | _(required for push)_ | Firebase service account private key |
| `FIREBASE_SERVICE_ACCOUNT_PATH` | `firebase/service-account.json` | Path to Firebase service account JSON |

Secrets (database URL, Redis URL, provider keys) are read from the environment
and never committed. `.env` is git-ignored; `.env.example` is the template.

The pool size is **per process**. With `api` + `worker` + `scheduler` each
running one instance, `3 × DATABASE_POOL_MAX` must stay below PostgreSQL's
`max_connections` (or put PgBouncer in front).

---

## Scripts

| Command | Purpose |
|---|---|
| `npm run start:dev` | API in watch mode with hot reload |
| `npm run start` | Start the API once |
| `npm run start:worker` | Start the worker once (`--entryFile worker`) |
| `npm run start:worker:dev` | Worker in watch mode |
| `npm run build` | Compile both API and worker to `dist/` |
| `npm run start:prod` | Run the compiled API |
| `npm run start:worker:prod` | Run the compiled worker (`dist/worker`) |
| `npm run typecheck` | Type-check source and tests without emitting |
| `npm run lint` | Oxlint (type-aware) |
| `npm run format` | Prettier |
| `npm test` | Unit tests (Jest + ts-jest) |
| `npm run test:e2e` | HTTP end-to-end tests, Vitest (Redis-backed suite skipped by default) |
| `npm run test:queue` | Redis-backed queue integration suite (`RUN_REDIS_TESTS=1`) |
| `npm run test:cov` | Unit tests with coverage (`coverage/`) |
| `npm run prisma:validate` | Validate `schema.prisma` |
| `npm run prisma:generate` | Regenerate the Prisma Client |
| `npm run prisma:format` | Format the schema |
| `npm run prisma:migrate` | Create/apply a development migration |
| `npm run prisma:studio` | Open Prisma Studio |

---

## Database

PostgreSQL is the source of truth. Prisma 7 uses the `prisma-client` generator
and a driver adapter (`@prisma/adapter-pg`), so the client is plain TypeScript
generated into `src/generated/prisma` (git-ignored, recreated by
`prisma generate`).

`PrismaService` is a single shared client exposed by the global `PrismaModule`:

- pool size and timeouts come from validated environment variables;
- `onModuleInit` connects and runs `SELECT 1`, so a bad database fails the boot;
- `onModuleDestroy` drains the pool on `SIGINT`/`SIGTERM` (Nest shutdown hooks).

### Models

| Model | Purpose |
|---|---|
| `User` | notification recipient / account |
| `UserPreference` | per-channel opt-in flags (1:1 with `User`) |
| `DeviceToken` | push token per device (N:1 with `User`) |
| `Notification` | one logical request; may target several channels |
| `NotificationDelivery` | per-channel delivery state (N:1 with `Notification`) |
| `NotificationAttempt` | immutable provider attempt (N:1 with `NotificationDelivery`) |
| `NotificationTemplate` | content per event type + channel |

### Relationships

```
User 1 ─── 0..1 UserPreference          (Cascade)
User 1 ─── *    DeviceToken             (Cascade)
User 1 ─── *    Notification            (Restrict)
Notification 1 ─── * NotificationDelivery (Cascade)
NotificationDelivery 1 ─── * NotificationAttempt (Cascade)
NotificationTemplate — standalone (no FK)
```

- **User → UserPreference** is one-to-one (`user_id` is unique): a user has at
  most one preference row.
- **User → DeviceToken** is one-to-many: a user can register several devices.
  `token` is globally unique, so a device cannot be attached to two users.
- **User → Notification** is one-to-many and uses `Restrict`: delivery history
  is audit data, so a user with notifications cannot be hard-deleted by
  accident. User-owned configuration rows cascade instead.
- **Notification → NotificationDelivery** is one-to-many and cascades. A
  request with `["EMAIL", "SMS"]` creates two delivery rows, so each channel
  can be retried, tracked and delivered independently.
- **NotificationDelivery → NotificationAttempt** is one-to-many and cascades:
  an attempt belongs to exactly one channel delivery.
- **NotificationTemplate** is intentionally independent: templates are looked up
  by `(event_type, channel)` and are not owned by a user or a notification.

### Constraints

- `users.email` — unique (normalize to lowercase in the service layer).
- `device_tokens.token` — unique.
- `notifications (user_id, idempotency_key)` — unique: a retry from the same
  user cannot create a second notification. Scoping by user (not globally)
  lets different callers reuse the same key.
- `notification_deliveries (notification_id, channel)` — unique: a notification
  cannot have two delivery rows for the same channel.
- `notification_attempts (delivery_id, attempt_number)` — unique: retries
  cannot duplicate or overwrite an attempt for a channel.
- Indexes: `notifications (user_id, created_at)`, `notifications (status,
  created_at)`, `notification_deliveries (status, created_at)`,
  `notification_templates (event_type, channel)`, `device_tokens (user_id)`.

### Migrations

```bash
npm run prisma:migrate -- --name init   # development
npx prisma migrate deploy               # production / CI
```

> **Multi-channel migration.** The previous schema stored a single
> `notifications.channel` and pointed attempts at the notification. The current
> schema replaces that with `notification_deliveries` and moves
> `notification_attempts.delivery_id` to the delivery. This repository has no
> committed migration yet, so the first `prisma migrate` creates the new tables
> from empty. If an existing database already has the old columns, create a
> backfill migration first: insert one delivery per notification/channel, set
> each attempt's `delivery_id`, then drop `notifications.channel` and
> `notification_attempts.notification_id`. Review that SQL before applying it.

Prisma does not model partitioning, RLS or partial indexes. Those will be added
as reviewed, hand-written SQL migrations when the multi-tenant and retention
work lands.

---

## API

### `GET /api/v1/health`

```json
{
  "status": "ok",
  "service": "notifyx-api",
  "version": "0.1.0",
  "environment": "development",
  "uptimeSeconds": 4.718,
  "timestamp": "2026-11-03T05:44:44.626Z",
  "requestId": "51166de9-69cb-4b1e-a117-68d14e4ccf15",
  "checks": { "process": "up" }
}
```

`checks` is the extension point for database, Redis and provider probes in
later phases.

### Correlation IDs

Every response carries `x-request-id`. A well-formed inbound `x-request-id` is
reused; otherwise one is generated. The id appears in access logs, error
bodies and queue job metadata (never in the persisted notification payload).

### Notifications

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/v1/notifications` | Accept a notification for one or more channels |
| `GET` | `/api/v1/notifications` | List notifications (`limit`, `cursor`, `status`, `userId`) |
| `GET` | `/api/v1/notifications/:id` | Get one notification with its channel deliveries |
| `GET` | `/api/v1/notifications/:id/attempts` | List provider attempts (`limit`, `cursor`) |
| `POST` | `/api/v1/notifications/:id/retry` | Re-queue failed deliveries |

`POST /api/v1/notifications` returns **202** for a newly accepted request. A
replay with the same `(userId, idempotencyKey)` returns **200** with the
original notification and `meta.duplicate: true`.

```http
POST /api/v1/notifications
Content-Type: application/json
```

```json
{
  "userId": "11111111-1111-4111-8111-111111111111",
  "eventType": "ORDER_CONFIRMED",
  "channels": ["EMAIL", "SMS"],
  "priority": "HIGH",
  "idempotencyKey": "order-123-confirmation",
  "payload": {
    "orderId": "123",
    "customerName": "Test User"
  }
}
```

```json
{
  "data": {
    "id": "44444444-4444-4444-8444-444444444444",
    "userId": "11111111-1111-4111-8111-111111111111",
    "eventType": "ORDER_CONFIRMED",
    "priority": "HIGH",
    "status": "QUEUED",
    "idempotencyKey": "order-123-confirmation",
    "payload": { "orderId": "123", "customerName": "Test User" },
    "createdAt": "2026-11-03T12:00:00.000Z",
    "updatedAt": "2026-11-03T12:00:00.000Z",
    "deliveries": [
      {
        "id": "55555555-5555-4555-8555-555555555555",
        "channel": "EMAIL",
        "status": "QUEUED",
        "createdAt": "2026-11-03T12:00:00.000Z",
        "updatedAt": "2026-11-03T12:00:00.000Z"
      },
      {
        "id": "66666666-6666-4666-8666-666666666666",
        "channel": "SMS",
        "status": "QUEUED",
        "createdAt": "2026-11-03T12:00:00.000Z",
        "updatedAt": "2026-11-03T12:00:00.000Z"
      }
    ]
  },
  "meta": { "duplicate": false }
}
```

List responses use cursor pagination:

```json
{
  "data": [],
  "meta": { "limit": 20, "hasMore": false, "nextCursor": null }
}
```

When `channels` is omitted, every delivery is targeted and the request is
rejected unless all of them are `FAILED`. Specify `channels` to retry only the
failed channels while another channel is still in flight:

```http
POST /api/v1/notifications/:id/retry
Content-Type: application/json

{ "channels": ["EMAIL"] }
```

It returns **202** with `meta.retriedChannels` after re-activating the existing
BullMQ job and moving those deliveries back to `QUEUED`. A retry request for a
non-failed delivery returns **409** (`NO_RETRYABLE_DELIVERIES` or
`DELIVERY_NOT_RETRYABLE`); an unknown channel returns **404**
(`DELIVERY_NOT_FOUND`). If the job is already active, the request returns
**409** (`DELIVERY_RETRY_IN_PROGRESS`) and leaves the delivery `FAILED`; the
in-flight job will publish its own final state. If Redis is unavailable the
request returns **503** (`QUEUE_UNAVAILABLE`) and the deliveries stay `FAILED`,
so the retry can be safely repeated.

The API never calls a provider. It only persists state and hands work to Redis.

### Queue and worker

```text
POST /notifications
  -> NotificationsService
  -> PostgreSQL: Notification + one NotificationDelivery per channel (PENDING)
  -> NotificationQueueProducer
  -> Redis / BullMQ: one job per channel (stable job id)
  -> 202 QUEUED

Worker (separate process)
  -> BullMQ Worker
  -> NotificationJobProcessor
  -> load notification payload from PostgreSQL
  -> ChannelDeliveryHandler (stub in this phase)
  -> PostgreSQL: PROCESSING -> SENT, or FAILED after the final attempt
```

- **One job per channel.** A request for `["EMAIL", "SMS"]` creates two jobs.
- **Stable job id:** `<notificationId>_<channel>`. BullMQ deduplicates on
  `jobId`, so an idempotent replay cannot create a second job for the same
  notification/channel pair. (`:` is not allowed in BullMQ custom job ids.)
- **No payload in Redis.** Job data contains identifiers and routing metadata
  only. The worker re-reads the rendered payload from PostgreSQL, so Redis does
  not become a second source of truth for PII.
- **Accurate states.** A queued job does not mean delivered. Delivery state
  moves `PENDING -> QUEUED -> PROCESSING -> SENT`, or `FAILED` after the final
  attempt. The notification status is a roll-up of its deliveries.
- **Retries.** Jobs use configurable attempts with exponential backoff
  (`NOTIFICATION_JOB_ATTEMPTS`, `NOTIFICATION_JOB_BACKOFF_MS`). Failed jobs are
  retained (`removeOnFail: false`) for inspection and manual retry.
- **Manual retry** reuses the existing job via `job.retry()` instead of creating
  a duplicate. The database update is conditional on the delivery still being
  `FAILED`, so a worker that wins the race is not overwritten.
- **Graceful shutdown.** `SIGINT`/`SIGTERM` stops the worker from fetching new
  jobs, waits for active jobs to finish, then closes the Redis connection.
- **Queue unavailable.** The notification is already persisted when enqueueing
  fails; the API returns 503 and a replay of the same idempotency key queues the
  still-`PENDING` deliveries.

Start the worker alongside the API:

```bash
npm run start:worker:dev    # development
npm run start:worker:prod   # compiled build
```

### Email delivery (Resend)

EMAIL jobs use the provider-independent `ChannelDeliveryHandler` port. The worker
routes EMAIL to `EmailChannelDeliveryHandler`, which calls the `EmailProvider`
interface. `ResendEmailAdapter` is the only Resend-aware code.

```text
EMAIL job
  -> worker loads notification + user from PostgreSQL
  -> EmailChannelDeliveryHandler
  -> EmailProvider.send()
  -> Resend POST /emails
  -> provider message id stored in notification_attempts
  -> delivery SENT (provider accepted)
```

`SENT` means Resend accepted the request and returned a message id. It does not
mean the recipient's mailbox received it; actual delivery is confirmed later by
provider webhooks. Rate limits and 5xx responses are retryable; authentication
and validation errors are terminal.

Example request:

```http
POST /api/v1/notifications
Content-Type: application/json

{
  "userId": "11111111-1111-4111-8111-111111111111",
  "eventType": "ORDER_CONFIRMED",
  "channels": ["EMAIL"],
  "priority": "HIGH",
  "idempotencyKey": "order-123-confirmation",
  "payload": {
    "subject": "Your order is confirmed",
    "html": "<p>Thank you for your order.</p>",
    "text": "Thank you for your order."
  }
}
```

The recipient address comes from the user record in PostgreSQL. `payload.to`
can override it for testing or transactional routing.

### SMS delivery (Twilio)

SMS jobs use the same `ChannelDeliveryHandler` port. The worker routes `SMS` to
`SmsChannelDeliveryHandler`, which calls the `SmsProvider` interface.
`TwilioSmsProvider` is the only Twilio-aware code.

```text
SMS job
  -> worker loads notification + user from PostgreSQL
  -> SmsChannelDeliveryHandler validates the E.164 recipient
  -> SmsProvider.send()
  -> Twilio messages.create()
  -> Twilio message SID stored in notification_attempts
  -> delivery marked SENT or DELIVERED according to Twilio's initial status
```

`SENT` means Twilio accepted/queued the message. `DELIVERED` is only used when
Twilio's creation response already reports delivery. Failed or undelivered
provider statuses are not treated as successful.

Example request:

```http
POST /api/v1/notifications
Content-Type: application/json

{
  "userId": "11111111-1111-4111-8111-111111111111",
  "eventType": "ORDER_CONFIRMED",
  "channels": ["SMS"],
  "priority": "HIGH",
  "idempotencyKey": "order-123-confirmation",
  "payload": {
    "body": "Your order is confirmed."
  }
}
```

The recipient phone number comes from the user record in PostgreSQL.
`payload.to` can override it and must be E.164, for example `+15551234567`.

### Push delivery (Firebase Cloud Messaging)

PUSH jobs use the same `ChannelDeliveryHandler` port. The worker routes `PUSH` to
`PushChannelDeliveryHandler`, which calls the `PushProvider` interface.
`FirebasePushProvider` is the only Firebase-aware code.

```text
PUSH job
  -> worker loads notification + user device tokens from PostgreSQL
  -> PushChannelDeliveryHandler
  -> PushProvider.send()
  -> Firebase sendEachForMulticast()
  -> provider message IDs stored in notification_attempts
  -> delivery marked SENT/accepted
```

`SENT` means Firebase accepted the messages. It does not mean the device
received them. Invalid or expired device tokens are removed from PostgreSQL.
Final delivery status requires FCM delivery receipts.

Example request:

```http
POST /api/v1/notifications
Content-Type: application/json

{
  "userId": "11111111-1111-4111-8111-111111111111",
  "eventType": "ORDER_CONFIRMED",
  "channels": ["PUSH"],
  "priority": "HIGH",
  "idempotencyKey": "order-123-confirmation",
  "payload": {
    "title": "Order confirmed",
    "body": "Your order is ready.",
    "data": {
      "orderId": "123"
    }
  }
}
```

Device tokens are associated with users in PostgreSQL. `payload.tokens` can
override them for testing or transactional routing.

### Error contract

Every failure — validation, 404, unexpected crash — uses one envelope:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "Request validation failed",
    "details": ["email must be an email"],
    "requestId": "51166de9-69cb-4b1e-a117-68d14e4ccf15",
    "timestamp": "2026-11-03T05:44:44.626Z",
    "path": "/api/v1/notifications"
  }
}
```

- `code` is stable and machine-readable — clients branch on it.
- `details` carries validation messages or contextual data (for example, the
  deliveries that blocked a retry).
- 5xx responses never leak internal messages or stack traces.

---

## Logging

One JSON object per line on stdout:

```json
{"event":"http.request.completed","requestId":"...","method":"GET","path":"/api/v1/health","statusCode":200,"durationMs":2.04,"timestamp":"...","level":"log","service":"notifyx-api"}
```

- 4xx are logged at `warn` without stack traces.
- 5xx are logged at `error` with the stack (server-side only).
- `LOG_LEVEL` filters output at the source.
- The logger implements Nest's `LoggerService`, so framework logs share the
  same envelope.

---

## Validation

A global `ValidationPipe` is configured with:

- `whitelist: true` — unknown properties are stripped
- `forbidNonWhitelisted: true` — unknown properties are rejected
- `transform: true` — payloads become typed DTO instances

Notification DTOs validate UUIDs, the channel/priority/status enums, idempotency
key length, payload shape and pagination bounds before a request reaches the
service.

---

## Testing

```bash
npm test          # unit
npm run test:e2e  # HTTP e2e; Redis-backed queue suite is skipped
RUN_REDIS_TESTS=1 npm run test:queue   # Redis-backed queue integration (FakePrisma)
RUN_INFRA_TESTS=1 npm run test:infra   # Real PostgreSQL + Redis + BullMQ integration
```

The HTTP e2e suite covers health, request-id propagation, the error envelope and
the notification endpoints. It boots the real `AppModule` but replaces
`PrismaService` with an in-memory fake and the producer with a recording fake,
so the HTTP tests do not require PostgreSQL or Redis.

The queue integration suite requires a running Redis. It boots the real API and
worker modules, uses the in-memory Prisma fake, and asserts: one stable job per
channel, worker consumption, `SENT` transitions, idempotent replay without
duplicate jobs, automatic retry with backoff and attempt history, and manual
retry of a failed job without creating a duplicate. On PowerShell:

```powershell
$env:RUN_REDIS_TESTS = '1'
npm run test:queue
```

Unit tests cover the producer (job options, stable ids, retry reuse), the worker
processor (success, retryable failure, final failure, manual-retry numbering,
invalid payloads) and notification service state transitions. Database
integration tests (Testcontainers) arrive with the first repositories.

---

## Roadmap

| Phase | Scope |
|---|---|
| **0** | Foundation: config, logging, validation, errors, health, PostgreSQL schema ✅ |
| 1 | Tenancy, API keys, users, audit |
| 2 | Recipients, channel identities, templates |
| 3 | Notification intake, idempotency, multi-channel deliveries, BullMQ producer/worker, retries ✅ · outbox next |
| 4 | Email channel + Resend + webhooks |
| 5 | SMS channel + Twilio + consent |
| 6 | Push channel + FCM |
| 7 | Preferences, routing, failover, circuit breaker |
| 8 | Observability, DLQ replay, reconciliation |
| 9 | Next.js dashboard |

---

## Conventions

- TypeScript `strict`; no `any` in domain code.
- Dependencies point inward: controllers → services → ports.
- One module, one responsibility; no cross-module repository access.
- No PII in logs or queue payloads.
- Every state-changing endpoint will be idempotent by contract.
