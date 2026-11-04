# NotifyX — System Architecture

**Status:** Proposed — awaiting approval
**Version:** 1.0 (design only, no implementation)
**Stack:** NestJS · TypeScript · PostgreSQL · Prisma · Redis · BullMQ · Resend · Twilio · FCM · Next.js

---

## 1. Executive summary

NotifyX is a **multi-tenant, event-driven notification delivery platform**. A tenant submits one
notification request; NotifyX resolves the audience, applies consent/preference/suppression rules,
fans the request out into per-recipient-per-channel **deliveries**, and hands each delivery to an
independent channel worker that talks to an external provider through a **provider adapter port**.

Three ideas drive the whole design:

1. **PostgreSQL is the source of truth. Redis is disposable.**
   Redis/BullMQ is a transport, not storage. Every accepted notification, delivery, attempt and
   scheduled send exists in Postgres first. If Redis is wiped, nothing is lost — the outbox replays it.

2. **No dual writes. Ever.**
   Any state change that must produce a queue message is written together with an **outbox row** in
   the same Postgres transaction. A relay publishes outbox rows to BullMQ. This removes the classic
   "DB committed but job lost" / "job queued but transaction rolled back" failure modes.

3. **At-least-once delivery + idempotency = effectively-once.**
   Exactly-once is not achievable across HTTP providers. Instead every hop is idempotent:
   API idempotency keys, deterministic job IDs, unique delivery keys, provider-side dedupe where it
   exists, and monotonic delivery status transitions.

**Shape:** a modular monolith with two runtime processes from one codebase —
`api` (HTTP ingress + control plane) and `worker` (queue consumers + delivery plane) — plus a
`scheduler` role (leader-elected) and a Next.js dashboard. Modules have hard boundaries so any
module can be extracted into a service later without a rewrite.

**Explicit non-goals for v1:** microservices per channel, Kafka, exactly-once semantics,
in-app/chat channels, multi-region active-active.

---

## 2. Architecture

### 2.1 Context

```
                 ┌──────────────────────┐        ┌──────────────────────┐
   Tenant app ───▶│  NotifyX REST API    │◀──────▶│  Next.js Dashboard   │
   (server)      │  (NestJS, stateless) │        │  (tenant operators)  │
                 └──────────┬───────────┘        └──────────────────────┘
                            │
        ┌───────────────────┼────────────────────┐
        │                   │                    │
   ┌────▼─────┐      ┌──────▼──────┐      ┌──────▼──────┐
   │ Postgres │      │    Redis    │      │  Object     │
   │ (truth)  │      │  (BullMQ)   │      │  storage*   │
   └────┬─────┘      └──────┬──────┘      └─────────────┘
        │                   │
   ┌────▼───────────────────▼────────────────────────────┐
   │              Worker fleet (NestJS)                  │
   │  fanout · email · sms · push · webhooks · digest    │
   └────┬───────────────┬────────────────┬───────────────┘
        │               │                │
   ┌────▼────┐     ┌────▼────┐      ┌────▼────┐
   │ Resend  │     │ Twilio  │      │   FCM   │
   └────┬────┘     └────┬────┘      └────┬────┘
        │               │                │
        └───────────────┴────────────────┘
                        │
              provider webhooks / receipts
                        ▼
                webhook ingress ──▶ delivery status updates
```

\* Object storage is optional in v1 (template assets, large payload archives, exports).

### 2.2 Planes

| Plane | Responsibility | Processes |
|---|---|---|
| **Control plane** | Tenants, API keys, recipients, templates, provider config, preferences, suppressions, webhooks config | `api`, `web` |
| **Data plane (ingress)** | Accept notification, validate, idempotency, persist, schedule | `api` |
| **Data plane (delivery)** | Fanout, routing, provider calls, retries, status | `worker` |
| **Feedback plane** | Provider webhooks, normalization, suppression updates, analytics rollups | `worker` |
| **Ops plane** | DLQ replay, resend, reconciliation, audit | `api` (admin), `worker` |

### 2.3 Runtime topology

| Process | Scaling | Notes |
|---|---|---|
| `api` | Horizontal, stateless | Holds no job state. Must stay available when Redis is down (writes go to Postgres only). |
| `worker` | Horizontal per channel | Separate deployment/replica set per channel queue so an email outage cannot starve SMS. |
| `scheduler` | 1 active (leader lock) | Outbox relay + due-notification sweeper + reconciliation. Can co-run in `api` for dev. |
| `web` | Horizontal | Next.js; talks only to the REST API, never to Postgres directly. |

**Key rule:** `api` never calls a provider. `worker` never serves tenant HTTP. This keeps latency
budgets, scaling and blast radius separated.

---

## 3. Communication flow

### 3.1 Happy path — single notification, multiple channels

```
Client                API                 Postgres            Relay            Fanout W.        Channel W.       Provider
  │                    │                     │                  │                 │                │               │
  │ POST /v1/notifications (Idempotency-Key)
  ├───────────────────▶│                     │                  │                 │                │               │
  │                    │ authn/authz + validate + quota          │                 │                │               │
  │                    │ BEGIN ─────────────▶│                  │                 │                │               │
  │                    │ insert notification, event, outbox      │                 │                │               │
  │                    │ COMMIT ────────────▶│                  │                 │                │               │
  │◀── 202 {id, status:"accepted"} ──────────┤                  │                 │                │               │
  │                    │                     │                  │                 │                │               │
  │                    │                     │  poll outbox     │                 │                │               │
  │                    │                     │◀─────────────────┤                 │                │               │
  │                    │                     │  mark published  │                 │                │               │
  │                    │                     │─────────────────▶│  add job        │                │               │
  │                    │                     │                  ├────────────────▶│                │               │
  │                    │                     │                  │                 │ resolve audience│               │
  │                    │                     │                  │                 │ filter prefs   │               │
  │                    │                     │                  │                 │ create deliveries + outbox     │
  │                    │                     │◀─────────────────┼─────────────────┤                │               │
  │                    │                     │                  │  add bulk jobs  │                │               │
  │                    │                     │                  ├─────────────────┼───────────────▶│               │
  │                    │                     │                  │                 │                │ render+routing│
  │                    │                     │                  │                 │                ├──────────────▶│
  │                    │                     │                  │                 │                │◀── 200 + id ──┤
  │                    │                     │◀─────────────────┼─────────────────┼────────────────┤ sent          │
  │                    │                     │                  │                 │                │               │
  │                    │                     │◀────── provider webhook (delivered/bounced) ───────┼───────────────┤
  │                    │                     │  normalize + idempotent upsert + status transition   │               │
```

### 3.2 Stages and ownership

| # | Stage | Owner | Transaction boundary |
|---|---|---|---|
| 1 | Authenticate, authorize, rate-limit, validate, idempotency check | `api` | read-only |
| 2 | Persist `notification` + `notification_event` + `outbox(notification.accepted)` | `api` | **one tx** |
| 3 | Relay outbox → `notifyx.fanout` | `scheduler` | claim rows with `SKIP LOCKED`, publish, mark |
| 4 | Resolve audience, evaluate policy pipeline, create `deliveries` + outbox rows | `worker/fanout` | batched tx |
| 5 | Relay → `notifyx.delivery.<channel>` | `scheduler` | same relay |
| 6 | Render, select provider, call adapter, record attempt | `worker/channel` | DB writes outside network call |
| 7 | Provider callback → `delivery_events` → status transition | `worker/webhook` | idempotent upsert |
| 8 | Rollups, tenant webhooks, notifications to tenant | `worker` | async |

### 3.3 Policy pipeline (evaluated in order, per recipient per channel)

1. **Tenant policy** — channel enabled? category allowed? plan quota remaining?
2. **Consent** — explicit opt-in for the category (regulatory requirement for SMS/marketing).
3. **Recipient preference** — channel + category toggle.
4. **Suppression** — hard bounce, complaint, SMS STOP, manual block, invalid push token.
5. **Address validity** — verified email, E.164 phone, active device token.
6. **Quiet hours** — recipient timezone window; defer (non-critical) or bypass (critical).
7. **Frequency cap** — per recipient + category + rolling window (Redis counter).
8. **Provider availability** — circuit state, quota, routing policy.

Outcome per recipient/channel: `send`, `defer(until)`, or `suppress(reason)`.
Suppressed deliveries are still recorded (status `suppressed`) — they are auditable and countable.

### 3.4 Event catalog (internal domain events)

| Topic | Producer | Consumer |
|---|---|---|
| `notification.accepted` | api | fanout |
| `notification.fanout.batch` | fanout | fanout |
| `delivery.created` | fanout | channel workers |
| `delivery.attempt.started` / `.finished` | channel worker | analytics |
| `delivery.sent` / `.delivered` / `.bounced` / `.failed` / `.suppressed` | channel worker, webhook ingress | analytics, tenant webhooks |
| `suppression.added` | webhook ingress, admin | preferences, analytics |
| `recipient.updated` | api | cache invalidation |
| `tenant.webhook.deliver` | any | webhook outbound worker |

Events are **facts in the past tense**, immutable, versioned (`v1`), and carry
`event_id`, `occurred_at`, `tenant_id`, `trace_id`, `schema_version`.

---

## 4. Backend modules

### Control plane

| Module | Responsibility | Key boundaries |
|---|---|---|
| `AuthModule` | API-key auth (hashed keys), dashboard sessions, guards, tenant context, scopes | Knows nothing about notifications |
| `TenantsModule` | Tenant lifecycle, plan, quotas, settings, feature flags | Owns `tenant` |
| `ApiKeysModule` | Issue/rotate/revoke, prefix + hash storage, last-used tracking | Never stores plaintext |
| `RecipientsModule` | Recipients, channel identities (email/phone), push devices, external IDs | Owns identity resolution |
| `PreferencesModule` | Per-channel/category preferences, quiet hours, consent records | Reads suppression state |
| `SuppressionsModule` | Suppression list, reasons, expiry, bulk import | Fed by webhooks + admin |
| `TemplatesModule` | Templates, versions, channel/locale variants, variable schema, preview, publish | Versioned, immutable published versions |
| `ProvidersModule` | Provider configs, encrypted credentials, health, routing policy, fallback chains | Only module that knows provider names |
| `WebhooksModule` | Tenant outbound endpoints, signing secrets, delivery attempts | Separate from provider inbound |
| `AuditModule` | Append-only audit trail of control-plane changes | Read-only API |

### Data plane

| Module | Responsibility | Key boundaries |
|---|---|---|
| `NotificationsModule` | Intake API, validation, idempotency, persistence, cancel, query | Does not render or send |
| `FanoutModule` | Audience resolution, policy pipeline, delivery creation, chunking, progress | Idempotent per `(notification, recipient, channel)` |
| `DeliveriesModule` | Delivery state machine, attempt history, queries, resend | Single owner of delivery status |
| `RoutingModule` | Provider selection, weighted/priority routing, failover, circuit breaker | Depends on `ProviderPort` only |
| `OutboxModule` | Transactional outbox writer + relay + lag metrics | Generic, not notification-specific |
| `SchedulerModule` | Due-notification sweeper, delayed fanout, reconciliation, digest windows | Leader-elected |
| `WebhookIngressModule` | Provider callbacks: signature verification, normalization, idempotent ingest | Raw-body aware |
| `ChannelEmailModule` | Email-specific rules: render, attachments, unsubscribe headers, segment limits | Uses `ProviderPort` |
| `ChannelSmsModule` | E.164 normalization, segment counting, STOP/HELP, country rules | Uses `ProviderPort` |
| `ChannelPushModule` | Device targeting, token pruning, collapse keys, silent vs visible | Uses `ProviderPort` |
| `DigestModule` (phase 2) | Batch multiple notifications into one send per window | Optional |

### Platform

| Module | Responsibility |
|---|---|
| `QueueModule` | Queue registry, typed producers, job options, Bull Board, graceful shutdown |
| `RateLimitModule` | Tenant quotas (Redis sliding window) + provider token buckets |
| `AnalyticsModule` | Delivery rollups, success rates, per-provider stats, dashboard queries |
| `HealthModule` | Liveness/readiness, dependency probes (Postgres, Redis, providers) |
| `ObservabilityModule` | OpenTelemetry traces/metrics, structured logs, correlation IDs |
| `AdminModule` | DLQ inspect/replay, forced resend, suppression management, ops actions |

**Dependency rule:** `Channel*Module` → `RoutingModule` → `ProviderPort` (interface).
No channel module imports a concrete provider SDK. Only `packages/providers` does.

---

## 5. Message queues

### 5.1 Topology

| Queue | Producer | Consumer | Concurrency | Purpose |
|---|---|---|---|---|
| `notifyx.fanout` | relay | fanout worker | 10 | One job per notification |
| `notifyx.fanout.batch` | fanout worker | fanout worker | 5 | Chunked audience slices (large sends) |
| `notifyx.delivery.email` | relay | email worker | 20 | One job per delivery |
| `notifyx.delivery.sms` | relay | sms worker | 10 | Isolated from email |
| `notifyx.delivery.push` | relay | push worker | 50 | High volume, cheap calls |
| `notifyx.webhook.inbound` | relay (from API) | webhook ingress | 20 | Provider callbacks |
| `notifyx.webhook.outbound` | relay | webhook outbound | 10 | Tenant callbacks |
| `notifyx.digest` | relay | digest worker | 2 | Deferred/batched sends |
| `notifyx.maintenance` | scheduler | ops worker | 1 | Reconciliation, cleanup, prune |
| `notifyx.dlq` | any worker | admin replay | 0 | Terminal failures |

Separate queues per channel is deliberate: independent **concurrency, rate limits, retry policy,
circuit breakers and deployment cadence**. An email provider outage must not consume SMS worker slots.

### 5.2 Job contract (every job)

- `jobId` — deterministic (`notificationId` for fanout, `deliveryId` for channel jobs) → BullMQ dedupe
- `name` — `delivery.email.v1`
- `data` — minimal: IDs + `tenantId` + `traceId` + `schemaVersion`. **No PII, no rendered body.**
- `opts` — `attempts`, `backoff`, `removeOnComplete`, `removeOnFail: false`, `priority`, `delay`
- Workers re-read state from Postgres; the queue carries **references, not truth**.

Payloads are references by design: it keeps Redis small, avoids PII in Redis, and makes replay safe
after a schema change.

### 5.3 Retry policy

| Failure class | Examples | Action |
|---|---|---|
| Transient | 5xx, connection reset, DNS, timeout, 429 | Retry with exponential backoff + jitter; honor `Retry-After` |
| Rate limited | 429, provider quota | Retry after limiter window; do not count as provider failure |
| Permanent | 400 invalid address, 422, suppressed, template render error | No retry → `failed` |
| Ambiguous | Timeout after request bytes sent | `sent_unknown`; reconcile via provider webhook; **do not auto-failover** |
| Auth/config | 401/403, revoked key | Circuit open + alert; no retry storm |

Defaults: email 5 attempts (1s → 2s → 4s → 8s → 16s, ±20% jitter, cap 15 min);
SMS 3 attempts; push 4 attempts. Attempt counters are persisted per provider, not just in BullMQ.

### 5.4 Scheduling

- `scheduled_at` lives in Postgres. A `scheduler` sweeper promotes due notifications into the outbox
  (`available_at <= now()`), leader-elected via a Postgres advisory lock.
- BullMQ `delay` is used only as a **latency optimization**, never as the sole record of a scheduled send.
- Repeating jobs: reconciliation every 1 min, suppression cleanup hourly, rollups every 5 min,
  token pruning daily.

### 5.5 Backpressure and fairness

- Queue depth, oldest-job age and worker saturation are first-class metrics; workers autoscale on them.
- `Worker.limiter` per channel gives local rate limiting; a Redis token bucket gives the **global**
  provider rate (per account, per number, per region).
- Per-tenant fairness: priority tiers + tenant-level concurrency caps in Redis, so one tenant's
  1M-recipient blast cannot starve others.
- Fanout is chunked (500–1000 recipients per batch job) with a resumable cursor on the notification.

### 5.6 Dead letters and replay

- On final attempt failure the worker writes `delivery.status = failed`, `last_error`, then enqueues a
  copy to `notifyx.dlq` with `{ sourceQueue, jobId, attempts, error, failedAt }`.
- Admin replay re-enqueues to the **original** queue with the same `jobId` and a bumped `replayCount`.
- DLQ is capped and alerting fires on growth rate, not just size.

### 5.7 Semantics we guarantee

| Property | Guarantee |
|---|---|
| Delivery | At-least-once |
| Duplicate suppression | Per `(notification, recipient, channel)` and per `jobId` |
| Ordering | **Not guaranteed** across deliveries. Per-recipient ordering only via partitioned queues (phase 3) |
| Durability | Postgres-backed; Redis loss causes delay, not data loss |
| Progress | Notification status derived from delivery counters, not from queue state |

---

## 6. Provider abstraction

```
ChannelWorker ──▶ RoutingService ──▶ ProviderPort (interface)
                                        ├── ResendEmailAdapter
                                        ├── SesEmailAdapter (future)
                                        ├── TwilioSmsAdapter
                                        └── FcmPushAdapter
```

`ProviderPort` (conceptual contract):

- `capabilities()` — channels, features (attachments, scheduling, idempotency, receipts)
- `send(request)` → `{ providerMessageId, acceptedAt, raw }`
- `parseWebhook(raw, headers)` → normalized `DeliveryEvent[]`
- `classifyError(error)` → `transient | permanent | rate_limited | auth | ambiguous`
- `health()` — cheap credential/permission probe
- `limits()` — rate limits, max recipients, payload size

Routing policy (per tenant, per channel, ordered):

1. `priority` chain with `weight` for canary splits (e.g. 95% Resend / 5% SES)
2. skip providers whose circuit is open or whose quota is exhausted
3. failover **only** on pre-send failures; never after an ambiguous timeout
4. record every attempt with provider + outcome (failover is visible in the timeline)

Provider reality notes (important for status semantics):

| Channel | Idempotency | Delivery receipts | Notes |
|---|---|---|---|
| Email (Resend) | `Idempotency-Key` supported | Yes (delivered/bounced/complained/opened) | Svix-signed webhooks |
| SMS (Twilio) | No native key | Yes (status callbacks) | Segment counting, STOP/HELP compliance, per-country rules |
| Push (FCM) | No key | **No per-message receipt** | `sent` is terminal-ish; prune tokens on `UNREGISTERED` |

Therefore `delivered` is only a valid terminal state for email and SMS. Push stops at `sent`
(or `failed` on a synchronous error) — do not pretend otherwise in the UI.

---

## 7. Failure scenarios

| # | Scenario | Impact | Mitigation |
|---|---|---|---|
| 1 | Redis unavailable | No async progress | API keeps accepting (Postgres + outbox only) and returns `202`; readiness reports `degraded`; relay resumes automatically; alert on outbox lag |
| 2 | Redis data loss / flush | In-flight jobs lost | Postgres is truth; relay re-publishes unprocessed outbox; deliveries in `queued` past SLA are re-enqueued by reconciler |
| 3 | Postgres unavailable | Cannot accept | `503` with `Retry-After`; circuit-break API; no partial acceptance |
| 4 | Worker crash mid-job | Job retried | BullMQ stalled-job recovery → at-least-once → idempotency guard on attempt + delivery state |
| 5 | Provider 5xx / outage | Delivery delay | Backoff + jitter, circuit breaker, failover chain, DLQ after exhaustion |
| 6 | Provider 429 | Throttling | Global token bucket, `Retry-After` honored, requeue without burning attempts |
| 7 | Provider timeout after send | Possible duplicate | `sent_unknown` + webhook reconciliation; no blind failover; provider idempotency key where supported |
| 8 | Duplicate API request | Double send | `Idempotency-Key` + unique `(tenant_id, idempotency_key)`; replay returns original response; payload hash mismatch → `409` |
| 9 | Duplicate webhook delivery | Double status update | Unique `(provider, provider_event_id)`; upsert; status monotonicity |
| 10 | Out-of-order webhooks | Status regression | Ranked transitions (`sent < delivered`), ignore lower rank; late `bounced` after `delivered` allowed and flagged |
| 11 | Poison message | Worker loop | Schema validation at worker, bounded attempts, DLQ, alert |
| 12 | Fanout amplification (1M recipients) | Memory/DB spike | Chunked batches, keyset pagination, `createMany` batches, resumable cursor, backpressure via queue depth |
| 13 | Thundering herd on retry | Provider hammered | Jitter, per-provider limiter, circuit breaker |
| 14 | Redis memory pressure | Eviction breaks BullMQ | `maxmemory-policy noeviction`, retention caps, separate Redis for cache vs queues |
| 15 | Outbox relay stuck | Silent stall | Lag metric + alert, lease expiry, `SKIP LOCKED` so another relay takes over |
| 16 | Template render failure | Failed deliveries | Validate variables at publish + at intake; render at worker with typed variable schema; permanent failure with clear error code |
| 17 | Bad/expired credentials | Total channel outage | `health()` probe, alert on auth errors, key rotation runbook, no retry storm |
| 18 | DB connection exhaustion | API/worker stalls | PgBouncer, separate pools for api/worker, bounded worker concurrency, statement timeouts |
| 19 | Clock skew / DST | Wrong send time | Store UTC + IANA timezone; quiet hours computed in recipient tz; sweeper is idempotent |
| 20 | Hard bounce / complaint loop | Reputation damage | Suppression on first hard bounce/complaint; never retry suppressed; per-tenant reputation dashboard |
| 21 | SMS opt-out non-compliance | Legal exposure | STOP/HELP handling, consent ledger, country rule table, block sends without consent |
| 22 | Invalid push token | Wasted sends | Prune on `UNREGISTERED`/`INVALID_ARGUMENT`; `last_seen_at` staleness check |
| 23 | One tenant floods the system | Starvation | Per-tenant quotas, priority tiers, fairness caps |
| 24 | PII leakage | Compliance breach | IDs-only job payloads, PII redaction in logs, encrypted credentials, short retention |
| 25 | Schema change during replay | Old jobs fail | Versioned job names + `schemaVersion`; workers accept N-1 |
| 26 | Partial batch failure | Inconsistent counts | Per-delivery status; notification aggregates from counters, never from a batch result |

---

## 8. Database design

### 8.1 Principles

- **Multi-tenant by `tenant_id` on every row**, composite indexes leading with `tenant_id`.
- **UUIDv7** primary keys (time-ordered, index-friendly, no sequence hotspot).
- **Immutable facts** (`delivery_events`, `delivery_attempts`, `audit_logs`) — append only.
- **Mutable state machines** only on `notifications` and `deliveries`, guarded by rank checks.
- **Partition-ready** from day one: all high-volume tables keyed on `created_at`.
- **JSONB for flexible payloads**, but never for fields we filter/sort on.
- **Envelope encryption** for provider credentials; PII columns encrypted at rest where required.

### 8.2 Core ERD

```mermaid
erDiagram
  TENANT ||--o{ API_KEY : owns
  TENANT ||--o{ RECIPIENT : owns
  TENANT ||--o{ TEMPLATE : owns
  TENANT ||--o{ PROVIDER_CONFIG : configures
  TENANT ||--o{ WEBHOOK_ENDPOINT : registers

  RECIPIENT ||--o{ CHANNEL_IDENTITY : has
  RECIPIENT ||--o{ PUSH_DEVICE : registers
  RECIPIENT ||--o{ PREFERENCE : sets
  RECIPIENT ||--o{ CONSENT : grants

  TEMPLATE ||--o{ TEMPLATE_VERSION : versions

  NOTIFICATION ||--o{ DELIVERY : fans_out
  NOTIFICATION ||--o{ NOTIFICATION_EVENT : logs
  DELIVERY ||--o{ DELIVERY_ATTEMPT : retries
  DELIVERY ||--o{ DELIVERY_EVENT : receives
  DELIVERY }o--|| CHANNEL_IDENTITY : targets
  DELIVERY }o--|| PROVIDER_CONFIG : routed_to

  SUPPRESSION }o--|| TENANT : scoped
  OUTBOX }o--|| TENANT : scoped
  AUDIT_LOG }o--|| TENANT : scoped
```

### 8.3 Tables

**Tenancy & access**

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `tenants` | `id`, `slug`, `name`, `status`, `plan`, `settings jsonb` | `unique(slug)` |
| `api_keys` | `id`, `tenant_id`, `prefix`, `key_hash`, `scopes[]`, `last_used_at`, `revoked_at` | `unique(prefix)`, idx `(tenant_id)` |
| `users` | `id`, `tenant_id`, `email`, `role`, `password_hash`/`sso_subject` | `unique(tenant_id, email)` |
| `audit_logs` | `id`, `tenant_id`, `actor`, `action`, `target`, `diff jsonb`, `created_at` | idx `(tenant_id, created_at desc)`; partition monthly |

**Recipients & identity**

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `recipients` | `id`, `tenant_id`, `external_id`, `locale`, `timezone`, `metadata jsonb`, `status` | `unique(tenant_id, external_id)` |
| `channel_identities` | `id`, `tenant_id`, `recipient_id`, `channel`, `address`, `is_primary`, `verified_at` | `unique(tenant_id, channel, address)`; idx `(recipient_id)` |
| `push_devices` | `id`, `tenant_id`, `recipient_id`, `platform`, `token`, `device_id`, `app_version`, `last_seen_at`, `invalidated_at` | `unique(tenant_id, token)`; idx `(recipient_id)` |
| `preferences` | `id`, `recipient_id`, `channel`, `category`, `enabled`, `quiet_hours jsonb` | `unique(recipient_id, channel, category)` |
| `consents` | `id`, `recipient_id`, `channel`, `category`, `granted`, `source`, `ip`, `occurred_at` | idx `(recipient_id, channel)`; append-only |
| `suppressions` | `id`, `tenant_id`, `channel`, `address`, `reason`, `source`, `expires_at` | `unique(tenant_id, channel, address)`; idx `(tenant_id, reason)` |

**Templates**

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `templates` | `id`, `tenant_id`, `key`, `name`, `category`, `status`, `current_version_id` | `unique(tenant_id, key)` |
| `template_versions` | `id`, `template_id`, `version`, `channel`, `locale`, `subject`, `body`, `format`, `variables_schema jsonb`, `published_at` | `unique(template_id, version, channel, locale)` |

**Notifications & delivery**

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `notifications` | `id`, `tenant_id`, `idempotency_key`, `request_hash`, `event_key`, `template_key`, `payload jsonb`, `channels[]`, `priority`, `scheduled_at`, `status`, `recipient_count`, `fanout_cursor`, `counts jsonb` | `unique(tenant_id, idempotency_key)`; idx `(tenant_id, created_at desc)`, `(status, scheduled_at)` |
| `deliveries` | `id`, `tenant_id`, `notification_id`, `recipient_id`, `channel`, `channel_identity_id`, `provider_config_id`, `status`, `attempt_count`, `next_attempt_at`, `provider_message_id`, `sent_at`, `delivered_at`, `failed_at`, `error_code`, `error_detail` | `unique(notification_id, recipient_id, channel)`; idx `(tenant_id, status, created_at)`, `(status, next_attempt_at)`, `(provider_message_id)` |
| `delivery_attempts` | `id`, `delivery_id`, `attempt_no`, `provider`, `request_id`, `outcome`, `http_status`, `error_code`, `latency_ms`, `started_at`, `finished_at` | `unique(delivery_id, attempt_no)`; partition monthly |
| `delivery_events` | `id`, `tenant_id`, `delivery_id`, `provider`, `provider_event_id`, `type`, `occurred_at`, `received_at`, `payload jsonb` | `unique(provider, provider_event_id)`; idx `(delivery_id)`; partition monthly |
| `notification_events` | `id`, `notification_id`, `type`, `actor`, `metadata jsonb`, `created_at` | idx `(notification_id, created_at)` |

**Providers & routing**

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `provider_configs` | `id`, `tenant_id` (nullable = platform), `channel`, `provider`, `credentials_enc`, `region`, `priority`, `weight`, `status`, `limits jsonb` | idx `(tenant_id, channel, status)` |
| `provider_routes` | `id`, `tenant_id`, `channel`, `strategy`, `chain jsonb` | `unique(tenant_id, channel)` |
| `provider_health` | `id`, `provider_config_id`, `state`, `opened_at`, `failure_count`, `checked_at` | `unique(provider_config_id)` |

**Reliability**

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `outbox` | `id`, `tenant_id`, `aggregate_type`, `aggregate_id`, `topic`, `payload jsonb`, `headers jsonb`, `status`, `available_at`, `attempts`, `locked_by`, `locked_at`, `published_at` | partial idx `(available_at) WHERE status='pending'`; idx `(aggregate_id)` |
| `processed_messages` | `id`, `consumer`, `message_key`, `processed_at` | `unique(consumer, message_key)` — consumer-side dedupe |
| `failed_jobs` | `id`, `queue`, `job_id`, `payload jsonb`, `error`, `attempts`, `replay_count`, `failed_at` | idx `(queue, failed_at)` |
| `webhook_endpoints` | `id`, `tenant_id`, `url`, `secret_enc`, `events[]`, `status` | idx `(tenant_id)` |
| `webhook_deliveries` | `id`, `endpoint_id`, `event_id`, `status`, `attempts`, `response_code`, `next_attempt_at` | idx `(endpoint_id, status)` |

**Analytics**

| Table | Key columns | Notes |
|---|---|---|
| `delivery_rollups_daily` | `tenant_id`, `day`, `channel`, `provider`, `status`, `count` | `unique(tenant_id, day, channel, provider, status)`; incremental upsert |
| `provider_metrics_hourly` | `provider_config_id`, `hour`, `sent`, `failed`, `p95_latency_ms`, `error_rate` | drives circuit breaker dashboards |

### 8.4 Status state machines

```
Notification:
accepted → scheduled → fanning_out → completed
                                   ├→ partially_failed
                                   └→ failed
accepted/scheduled → canceled

Delivery:
pending → queued → processing → sent → delivered
                              ├→ bounced | complained
                              └→ failed
pending/queued → suppressed | canceled | expired
processing → sent_unknown → (reconciled by webhook)
```

Transitions are rank-guarded: a webhook may only move a delivery **forward**, except an explicit
`bounced`/`complained` which always wins and is flagged.

### 8.5 Indexing and partitioning plan

- `deliveries`: partition by `RANGE (created_at)` monthly once volume exceeds ~10M rows.
- `delivery_events`, `delivery_attempts`, `audit_logs`, `outbox`: same monthly partitioning.
- Hot-path indexes only; every index justified by a query. No index on `payload`.
- Use `INCLUDE` columns for the delivery polling index to enable index-only scans.
- Keyset pagination everywhere (`(created_at, id)`), never `OFFSET` on large tables.

### 8.6 Volume model (sanity check)

Assume 1M notifications/day, avg 1.3 channels → **1.3M deliveries/day**, ~40M/month.
At ~400 bytes/delivery row + indexes, that is roughly 25–35 GB/month before compression.
Hence: 90-day hot retention, monthly partitions, rollups for anything older, archive partitions
to cold storage. Analytics dashboards read rollups, never raw `deliveries`.

### 8.7 Prisma specifics

- `prisma migrate` with **hand-written SQL** for partitions, partial indexes, RLS, and `citext`.
- Prisma has no native RLS/partition DDL — those live in SQL migrations, documented.
- Tenant scoping enforced in a repository layer / Prisma client extension, with **Postgres RLS as
  defense in depth** (`SET LOCAL app.tenant_id` per transaction).
- Long transactions are forbidden around network calls; `$transaction` is used only for
  outbox + state writes.
- Read replicas for dashboard/analytics reads; writes and delivery-critical reads go to primary.

---

## 9. Folder structure

### 9.1 Monorepo

```
notifyx/
├─ apps/
│  ├─ api/                      # NestJS — HTTP ingress + control plane
│  ├─ worker/                   # NestJS — queue consumers + delivery plane
│  ├─ scheduler/                # NestJS — outbox relay, sweeper, reconciler
│  └─ web/                      # Next.js — tenant dashboard
├─ packages/
│  ├─ contracts/                # DTOs, event schemas, job schemas, zod validators
│  ├─ database/                 # prisma schema, migrations, generated client
│  ├─ core/                     # pure domain logic (state machines, policy pipeline)
│  ├─ providers/                # ProviderPort + Resend/Twilio/FCM adapters
│  ├─ queue/                    # queue names, job types, typed producers
│  ├─ observability/            # otel setup, logger, redaction
│  └─ config/                   # env schema, eslint, tsconfig, constants
├─ infra/
│  ├─ docker/                   # docker-compose: postgres, redis, mailhog
│  ├─ k8s/ (or terraform/)      # deployment manifests
│  └─ scripts/                  # backup, restore, seed, load-test
├─ docs/                        # architecture, ADRs, runbooks
└─ turbo.json / pnpm-workspace.yaml
```

### 9.2 `apps/api/src`

```
src/
├─ main.ts
├─ app.module.ts
├─ common/
│  ├─ decorators/               # @Tenant(), @Scopes(), @Idempotent()
│  ├─ guards/                   # api-key, jwt, scopes
│  ├─ interceptors/             # tracing, logging, response mapping
│  ├─ filters/                  # problem+json error filter
│  ├─ pipes/                    # validation
│  └─ errors/                   # typed domain errors + codes
├─ config/                      # env schema, config namespaces
├─ infrastructure/
│  ├─ prisma/                   # PrismaService, repositories, tx helper
│  ├─ redis/                    # clients (cache, queue, limiter)
│  ├─ queue/                    # producers, bull board
│  ├─ outbox/                   # OutboxWriter
│  ├─ crypto/                   # envelope encryption, hashing
│  └─ telemetry/                # otel, trace context
└─ modules/
   ├─ auth/
   ├─ tenants/
   ├─ api-keys/
   ├─ recipients/
   ├─ preferences/
   ├─ suppressions/
   ├─ templates/
   ├─ providers/
   ├─ webhooks/
   ├─ notifications/
   ├─ deliveries/
   ├─ analytics/
   ├─ admin/
   ├─ health/
   └─ audit/
```

Each module follows the same internal shape:

```
<module>/
├─ <module>.module.ts
├─ <module>.controller.ts       # HTTP only (if exposed)
├─ <module>.service.ts          # orchestration
├─ domain/                      # entities, policies, state machines
├─ dto/                         # request/response contracts
├─ repositories/                # persistence
└─ __tests__/                   # unit + integration
```

### 9.3 `apps/worker/src`

```
src/
├─ main.ts
├─ worker.module.ts
├─ runtime/
│  ├─ worker.factory.ts         # typed BullMQ worker creation
│  ├─ graceful-shutdown.ts      # close queues, drain active jobs
│  └─ job-context.ts            # trace id, tenant context, logger
└─ processors/
   ├─ fanout/
   ├─ email/
   ├─ sms/
   ├─ push/
   ├─ webhook-inbound/
   ├─ webhook-outbound/
   ├─ digest/
   └─ maintenance/
```

### 9.4 `packages/providers/src`

```
src/
├─ provider.port.ts             # the only interface channels depend on
├─ provider.registry.ts
├─ routing/                     # selection, failover, circuit breaker
├─ errors/                      # normalized provider error taxonomy
├─ email/resend/
├─ sms/twilio/
└─ push/fcm/
```

### 9.5 `apps/web` (Next.js)

```
app/
├─ (auth)/login
├─ (dashboard)/
│  ├─ overview/                 # volume, success rate, queue health
│  ├─ notifications/            # list + detail with delivery timeline
│  ├─ templates/                # editor, versions, preview, publish
│  ├─ recipients/               # search, preferences, suppressions
│  ├─ providers/                # config, health, routing policy
│  ├─ webhooks/                 # endpoints, attempts, replay
│  └─ ops/                      # DLQ, reconciliation, audit
components/ · lib/api/ (generated client) · server actions for mutations
```

The dashboard uses the **same public REST API** with a session token. No direct database access,
no privileged back door.

---

## 10. Cross-cutting concerns

### 10.1 Security

- API keys: `nx_live_<prefix>_<secret>`; store `prefix` + Argon2 hash; show once.
- Provider credentials: envelope-encrypted (KMS/age key), never returned by the API.
- Webhook ingress: verify signatures (Svix for Resend, HMAC-SHA1 for Twilio), raw body preserved.
- Tenant isolation: app-level scoping + RLS; cross-tenant reads are impossible by construction.
- PII: not in queue payloads, not in logs; log redaction in the logger, not at call sites.
- Rate limits and quotas at the edge; per-tenant and per-IP.
- Audit every control-plane mutation.

### 10.2 Observability

- **Traces:** one trace per notification; spans for API → relay → fanout → channel → provider.
  `trace_id` travels in job data and outbox headers.
- **Metrics:** queue depth, oldest job age, job p95, delivery success by channel/provider,
  provider error rate, outbox lag, DLQ rate, fanout throughput, suppression rate.
- **Logs:** structured JSON, `tenant_id` + `notification_id` + `delivery_id` + `trace_id`.
- **Alerts:** outbox lag > 30s, DLQ growth, provider error rate > 5%, delivery success drop > 10%,
  queue depth growth over 10 min.

### 10.3 Testing strategy (per module, as requested)

| Layer | Tool | Scope |
|---|---|---|
| Unit | Vitest/Jest | state machines, policy pipeline, routing, error classification |
| Integration | Testcontainers (Postgres + Redis) | repositories, outbox relay, fanout idempotency, worker retries |
| Contract | MSW / nock | provider adapters against recorded Resend/Twilio/FCM payloads |
| E2E | Supertest + real worker | POST → delivery → webhook → final status |
| Load | k6 | intake throughput, fanout 100k recipients, queue drain |

Every module is merged only with unit + integration coverage and a runnable e2e slice.

---

## 11. Delivery plan (incremental, testable)

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 0 | Monorepo skeleton, docker-compose, env config, CI, health | `pnpm dev` boots api + worker + pg + redis |
| 1 | Tenants, API keys, auth guards, audit | Tenant can authenticate; isolation tests pass |
| 2 | Recipients, channel identities, templates + versions | CRUD + render preview + validation tests |
| 3 | Notifications intake, idempotency, outbox, relay, fanout | 202 + delivery rows created exactly once; outbox lag metric |
| 4 | Email channel + Resend adapter + inbound webhooks | Email e2e: accepted → delivered; bounce → suppression |
| 5 | SMS channel + Twilio + STOP/HELP + consent | SMS e2e + compliance tests |
| 6 | Push channel + FCM + token lifecycle | Push e2e + invalid token pruning |
| 7 | Preferences, quiet hours, frequency caps, routing/failover, circuit breaker | Policy matrix tests; failover drill |
| 8 | Observability, DLQ replay, reconciliation, admin endpoints | Chaos drill: kill Redis/worker/provider, no data loss |
| 9 | Next.js dashboard | Full operator workflow without SQL |
| 10 | Hardening: partitioning, load test, runbooks, retention | 100k-recipient fanout within SLO |

---

## 12. Decisions requiring approval

1. **Deployment shape** — modular monolith (`api` + `worker` + `scheduler` from one repo) vs. separate services per channel. Recommendation: monolith.
2. **Tenancy model** — shared schema with `tenant_id` + RLS (recommended) vs. schema-per-tenant.
3. **API semantics** — async-only (`202` + polling/webhooks) vs. optional synchronous wait with timeout. Recommendation: async-only in v1.
4. **Templates** — DB-managed versioned templates (recommended) vs. code-only templates.
5. **Audience model** — inline recipient list for v1, saved audiences/lists in phase 2.
6. **Redis topology** — one Redis with logical separation vs. separate instances for queue/cache/limiter. Recommendation: separate queue Redis by phase 8.
7. **Status truth for push** — accept `sent` as terminal for FCM (recommended) vs. building a receipt pipeline.
8. **Retention** — 90-day hot deliveries, 30-day events, 1-year rollups (recommended).

---

*No implementation begins until this document is approved.*
