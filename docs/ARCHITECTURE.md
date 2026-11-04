# NotifyX — System Architecture & Design Specification

| | |
|---|---|
| **Status** | Proposed — awaiting approval |
| **Version** | 2.0 (supersedes `docs/00-architecture.md`) |
| **Scope** | Architecture and design only. No implementation. |
| **Stack** | NestJS · TypeScript · PostgreSQL · Prisma · Redis · BullMQ · Resend · Twilio · FCM · Next.js |

---

## 1. Scope, goals and non-goals

### 1.1 Goals

- One API to send **email, SMS and push**, independent of the provider behind each channel.
- **Event-driven, asynchronous** delivery: acceptance is fast and durable; delivery happens off the request path.
- **Provider-independent** delivery through ports and adapters, with routing and failover.
- **Reliable**: automatic retries with classification, dead-letter queue, replay.
- **Idempotent** at every hop, so at-least-once transport yields effectively-once outcomes.
- **Operable**: full delivery timeline, provider health, queue lag, suppression management.
- **Horizontally scalable** in every stateless component.

### 1.2 Non-goals (v1)

Microservices per channel, Kafka, exactly-once semantics, in-app/chat channels, multi-region active-active, visual template builder.

### 1.3 Service level objectives

| Objective | Target |
|---|---|
| Intake API p99 (accept + persist) | < 150 ms |
| Accepted → first delivery attempt p95 | < 5 s |
| Outbox relay lag p95 | < 2 s |
| Notification loss (accepted but never attempted) | 0 |
| Delivery success (provider-accepted / attempted) | > 99% |
| Duplicate sends per idempotency key | 0 |
| Dashboard query p95 | < 800 ms (reads rollups) |

---

## 2. Architectural principles

### 2.1 Clean architecture — four layers

```
┌──────────────────────────────────────────────────────────────┐
│ Interface (NestJS)                                           │
│  controllers · DTOs · guards · webhook endpoints · CLI       │
├──────────────────────────────────────────────────────────────┤
│ Application (use cases)                                      │
│  AcceptNotification · FanOutNotification · DeliverNotification│
│  HandleProviderWebhook · ReplayDeadLetter · Reconcile        │
├──────────────────────────────────────────────────────────────┤
│ Domain (pure TypeScript, zero framework imports)             │
│  entities · value objects · state machines · policies        │
│  domain events · error taxonomy                              │
├──────────────────────────────────────────────────────────────┤
│ Infrastructure (adapters implementing ports)                 │
│  Prisma repos · BullMQ queues · Resend/Twilio/FCM · Redis    │
│  crypto · OpenTelemetry · clock · id generator               │
└──────────────────────────────────────────────────────────────┘
```

**The dependency rule is absolute:** source code dependencies point inward only.
`Domain` imports nothing. `Application` imports `Domain` and port interfaces. `Infrastructure`
imports `Application` ports and implements them. `Interface` maps transport to use cases.

Consequence: swapping Resend for SES, or BullMQ for SQS, touches only `Infrastructure` and the
composition root — never a use case.

### 2.2 Ports (the seams)

**Inbound ports (use cases)** — `AcceptNotification`, `CancelNotification`, `FanOutNotification`,
`DeliverNotification`, `HandleProviderWebhook`, `ReplayDeadLetter`, `ReconcileDeliveries`.

**Outbound ports (driven)** — split by responsibility (Interface Segregation):

| Port | Responsibility |
|---|---|
| `NotificationRepository`, `DeliveryRepository`, `RecipientRepository`, `TemplateRepository` | persistence |
| `OutboxRepository` | atomic enqueue intent |
| `MessageQueue` | publish job (typed, per queue) |
| `MessageSender` | send one message via one provider |
| `WebhookVerifier` / `WebhookParser` | verify signature, normalize provider payload |
| `HealthProbe` | cheap credential/permission check |
| `ProviderLimits` | declared rate/size limits |
| `TemplateRenderer` | render subject/body for a channel+locale |
| `RateLimiter` | token bucket per provider / tenant |
| `SecretCipher` | encrypt/decrypt provider credentials |
| `Clock`, `IdGenerator`, `Logger`, `Tracer` | deterministic testing seams |

`ProviderPort` is intentionally **not** one fat interface. A provider that cannot receive webhooks
implements `MessageSender` only. A provider with no receipts does not pretend to implement
`WebhookParser`.

### 2.3 SOLID mapping

| Principle | How it appears |
|---|---|
| **S**ingle responsibility | One use case per class; channel workers orchestrate, adapters transport; repositories persist; policies decide |
| **O**pen/closed | New provider = new adapter + registry entry. No `if (provider === 'resend')` anywhere in core |
| **L**iskov | Every adapter honors the same error taxonomy, timeout semantics and idempotency contract; contract tests are shared across adapters |
| **I**nterface segregation | `MessageSender`, `WebhookParser`, `HealthProbe`, `ProviderLimits` are separate ports |
| **D**ependency inversion | Use cases depend on injection tokens (`NOTIFICATION_REPOSITORY`, `PROVIDER_REGISTRY`), never on Prisma or SDK classes |

### 2.4 Dependency injection

- NestJS modules are the **composition root**. `AppModule` (api) and `WorkerModule` bind tokens to
  infrastructure implementations.
- Use cases are plain classes decorated `@Injectable()`, constructed with ports only.
- Domain objects are instantiated directly (no DI) — they have no dependencies.
- Test doubles replace tokens; no mocking frameworks needed inside domain tests.

### 2.5 Module boundary rules

1. A module exposes an application service + its ports; it never exposes its repository.
2. Cross-module reads go through the owning module's application service.
3. Cross-module side effects go through domain events + outbox, not direct calls.
4. `Channel*` modules depend on `RoutingModule` and `MessageSender`; never on `ResendModule`.
5. `Domain` has no NestJS, Prisma, BullMQ or SDK import — enforced by lint boundary rules.

---

## 3. System architecture

### 3.1 Context

```
Tenant backend ──HTTPS──▶ NotifyX API ◀──HTTPS── Next.js dashboard
                              │
        ┌─────────────────────┼─────────────────────┐
   PostgreSQL             Redis + BullMQ       Object storage (opt.)
   source of truth        transport only       assets / exports
                              │
        ┌─────────────────────▼─────────────────────────────┐
        │ Worker fleet                                       │
        │ fanout · email · sms · push · webhook-in · webhook-out │
        └───┬───────────────┬────────────────┬───────────────┘
        Resend           Twilio             FCM
            └──────── provider callbacks ────────┘
                              ▼
                     webhook ingress → delivery state
```

### 3.2 Runtime topology

| Process | Stateless | Scaling | Responsibility |
|---|---|---|---|
| `api` | yes | HPA on RPS/CPU | Auth, validation, idempotency, persistence, queries, admin |
| `worker-fanout` | yes | HPA on queue depth | Audience resolution, policy pipeline, delivery creation |
| `worker-email` | yes | HPA on queue depth | Render, route, send via Resend |
| `worker-sms` | yes | HPA on queue depth | E.164, segments, send via Twilio |
| `worker-push` | yes | HPA on queue depth | Device targeting, send via FCM |
| `worker-webhook` | yes | HPA on queue depth | Verify, normalize, apply provider events |
| `scheduler` | leader-elected | 1 active + standby | Outbox relay, due sweeper, reconciliation |
| `web` | yes | HPA | Dashboard; API-only access |

**Hard rules**

- `api` never calls a provider.
- `worker` never serves tenant HTTP.
- `api` must keep accepting when Redis is unavailable (writes Postgres + outbox only).
- No transaction is held open across a network call.

---

## 4. Module responsibilities

### 4.1 Control plane

| Module | Owns | Responsibilities | Exposes |
|---|---|---|---|
| `TenancyModule` | `tenants` | lifecycle, plan, quotas, feature flags | `TenantService` |
| `AuthModule` | `api_keys`, `users` | API-key auth, dashboard sessions, guards, scopes | guards, `Principal` |
| `RecipientsModule` | `recipients`, `channel_identities`, `push_devices` | identity resolution, dedupe, verification state | `RecipientService` |
| `PreferencesModule` | `preferences`, `consents` | channel/category toggles, quiet hours, consent ledger | `PreferenceService` |
| `SuppressionsModule` | `suppressions` | bounce/complaint/STOP ingestion, manual blocks, expiry | `SuppressionService` |
| `TemplatesModule` | `templates`, `template_versions` | versioning, variable schema, validation, preview, publish | `TemplateService` |
| `ProvidersModule` | `provider_configs`, `provider_routes`, `provider_health` | credentials (encrypted), routing policy, health | `ProviderAdminService` |
| `WebhooksModule` | `webhook_endpoints`, `webhook_deliveries` | tenant endpoints, signing, retries | `TenantWebhookService` |
| `AuditModule` | `audit_logs` | append-only trail of control-plane changes | `AuditService` |

### 4.2 Data plane

| Module | Owns | Responsibilities | Depends on |
|---|---|---|---|
| `NotificationsModule` | `notifications`, `notification_events` | intake, validation, idempotency, cancel, query | repositories, outbox |
| `FanoutModule` | `deliveries` (create) | audience resolution, policy pipeline, chunking, progress | recipients, preferences, suppressions, templates |
| `DeliveriesModule` | `deliveries`, `delivery_attempts` | state machine, attempt recording, resend | repositories |
| `RoutingModule` | — | provider selection, weights, failover, circuit breaker | `ProviderRegistry`, `RateLimiter` |
| `ChannelEmailModule` | — | render, attachments, unsubscribe headers | `RoutingModule`, `TemplateRenderer` |
| `ChannelSmsModule` | — | E.164, segment count, STOP/HELP, country rules | `RoutingModule` |
| `ChannelPushModule` | — | device selection, collapse keys, token pruning | `RoutingModule`, `RecipientService` |
| `WebhookIngressModule` | `delivery_events` | verify, normalize, idempotent ingest, status transition | adapters, `DeliveriesModule` |

### 4.3 Platform

| Module | Responsibility |
|---|---|
| `OutboxModule` | write outbox rows in caller's transaction; relay with `SKIP LOCKED`; lag metrics |
| `QueueModule` | queue registry, typed producers, job options, Bull Board, graceful drain |
| `SchedulerModule` | due sweeper, delayed promotion, stale-delivery reconciliation, digest windows |
| `RateLimitModule` | tenant quotas (sliding window) + provider token buckets |
| `AnalyticsModule` | rollups, success rates, provider stats, dashboard queries |
| `HealthModule` | liveness/readiness, dependency probes |
| `ObservabilityModule` | OTel traces/metrics, structured logs, PII redaction |
| `AdminModule` | DLQ inspect/replay (dry-run), forced resend, suppression tools |

---

## 5. Notification lifecycle

### 5.1 Aggregate states

```
Notification
  accepted ──▶ scheduled ──▶ fanning_out ──▶ completed
       │            │              ├──────▶ partially_failed
       │            │              └──────▶ failed
       └────────────┴──▶ canceled
  (any non-terminal) ──▶ expired
```

```
Delivery
  pending ──▶ queued ──▶ processing ──▶ sent ──▶ delivered
                    ▲         │          ├───▶ bounced
                    │         │          └───▶ complained
                    │         ├──▶ retrying ──┘ (back to queued)
                    │         ├──▶ sent_unknown ──▶ delivered | failed
                    │         └──▶ failed
  pending/queued ──▶ suppressed | canceled | expired
```

### 5.2 Transition table

| From | Trigger | To | Guard | Side effects |
|---|---|---|---|---|
| — | `POST /notifications` | `accepted` | valid payload, idempotency free, quota ok | notification + event + outbox in one tx |
| `accepted` | `scheduled_at` in future | `scheduled` | — | outbox row with `available_at` |
| `accepted` | relay publishes | `fanning_out` | — | fanout job enqueued |
| `scheduled` | sweeper sees due | `fanning_out` | `available_at <= now()` | same |
| `fanning_out` | all deliveries terminal-success | `completed` | counters agree | tenant webhook, rollup |
| `fanning_out` | mixed terminal | `partially_failed` | counters agree | tenant webhook |
| `fanning_out` | all terminal-failed | `failed` | counters agree | tenant webhook |
| `accepted`/`scheduled` | cancel API | `canceled` | no delivery sent | outbox row suppressed |
| any non-terminal | TTL exceeded | `expired` | — | counted, alerted |
| — | fanout creates row | `pending` | policy says send | delivery + outbox in tx |
| `pending` | relay publishes | `queued` | — | channel job, `jobId = deliveryId` |
| `queued` | worker claims | `processing` | status still `queued` | attempt row `started` |
| `processing` | provider accepts | `sent` | — | `provider_message_id`, `sent_at` |
| `processing` | transient error | `retrying` | attempts < max | `next_attempt_at`, backoff + jitter |
| `retrying` | delay elapsed | `queued` | — | re-enqueued with same `jobId` |
| `processing` | permanent error | `failed` | — | error code, DLQ copy |
| `processing` | timeout after bytes sent | `sent_unknown` | — | reconciliation marker |
| `sent` | webhook `delivered` | `delivered` | rank forward | `delivered_at`, rollup |
| `sent` | webhook `bounced`/`complained` | `bounced`/`complained` | always wins | suppression, reputation update |
| `sent_unknown` | webhook arrives | `delivered`/`bounced` | — | clears ambiguity |
| `sent` | receipt deadline passed | `sent` (unconfirmed) | no receipt after N hours | UI marks unconfirmed |

**Rank guard:** statuses carry a rank. A webhook may only move a delivery forward. A late
`bounced` after `delivered` is accepted but flagged — never silently dropped.

**Push caveat:** FCM provides no per-message receipt. `sent` is terminal for push. We do not
invent a `delivered` state for push.

### 5.3 End-to-end sequence

```
Client → API: POST /v1/notifications + Idempotency-Key
  authn → authz → quota → validate → idempotency lookup
  tx: notification(accepted) + notification_event + outbox(notification.accepted)
  ← 202 { id, status: "accepted", traceId }

Relay: SKIP LOCKED claim → publish → mark published
  → notifyx.fanout [jobId = notificationId]

Fanout: resolve audience → policy pipeline → batch insert deliveries + outbox
  → notifyx.delivery.<channel> [jobId = deliveryId]

Channel worker: render → routing → send → record attempt → status

Provider webhook → verify → unique(provider, provider_event_id) upsert
  → monotonic transition → suppression on bounce → tenant webhook → rollup
```

### 5.4 Policy pipeline (per recipient, per channel)

1. Tenant policy (channel enabled, category allowed, quota)
2. Consent (explicit, category-scoped — mandatory for SMS/marketing)
3. Recipient preference (channel + category)
4. Suppression (hard bounce, complaint, STOP, invalid token)
5. Address validity (verified email, E.164 phone, active device)
6. Quiet hours (recipient timezone; defer unless priority `critical`)
7. Frequency cap (Redis counter per recipient/category/window)
8. Provider availability (circuit, quota, routing policy)

Outcome: `send` | `defer(until)` | `suppress(reason)`. Suppressed deliveries are **recorded**, not
silently dropped — they are auditable and countable.

### 5.5 Idempotency layers

| Layer | Mechanism | Prevents |
|---|---|---|
| API | `unique(tenant_id, idempotency_key)` + request hash + stored response | duplicate submissions |
| Relay | outbox row id → `jobId`, `published_at` | duplicate publish |
| Fanout | `unique(notification_id, recipient_id, channel)` + resumable cursor | duplicate deliveries |
| Channel | `jobId = deliveryId` + status guard + attempt guard | duplicate provider calls |
| Provider | `Idempotency-Key` where supported (Resend) | duplicate after ambiguous timeout |
| Webhook | `unique(provider, provider_event_id)` | duplicate events |

---

## 6. Producer–consumer architecture

### 6.1 Topology

```
Producers                                    Queues                          Consumers
─────────────────────────────                ──────────────────────          ─────────────────────
API (via outbox)                        ──▶  notifyx.fanout              ──▶ fanout worker
Fanout (via outbox)                     ──▶  notifyx.fanout.batch        ──▶ fanout worker
Fanout (via outbox)                     ──▶  notifyx.delivery.email      ──▶ email worker
Fanout (via outbox)                     ──▶  notifyx.delivery.sms        ──▶ sms worker
Fanout (via outbox)                     ──▶  notifyx.delivery.push       ──▶ push worker
Webhook ingress (via outbox)            ──▶  notifyx.webhook.outbound    ──▶ webhook outbound
API / scheduler                         ──▶  notifyx.webhook.inbound     ──▶ webhook ingress
Scheduler                               ──▶  notifyx.digest              ──▶ digest worker
Scheduler                               ──▶  notifyx.maintenance         ──▶ maintenance worker
Any worker (terminal failure)           ──▶  notifyx.dlq                  ──▶ admin replay
```

Per-channel queues give independent concurrency, rate limits, retry policy, circuit breakers and
deploy cadence. An email outage cannot consume SMS worker capacity.

### 6.2 Job envelope

| Field | Value |
|---|---|
| `name` | versioned, e.g. `delivery.email.v1` |
| `jobId` | deterministic: `notificationId` or `deliveryId` |
| `data` | IDs only: `tenantId`, `notificationId`/`deliveryId`, `traceId`, `schemaVersion` |
| `opts.attempts` | 5 email · 3 SMS · 4 push |
| `opts.backoff` | exponential + jitter, cap 15 min |
| `opts.removeOnComplete` | keep last N for debugging |
| `opts.removeOnFail` | `false` (DLQ keeps the record) |
| `opts.priority` | derived from notification priority |

**No PII and no rendered body in job data.** Workers re-read state from Postgres. This keeps Redis
small, avoids PII in the queue, and makes replay safe across schema changes.

### 6.3 Consumer contract

Every handler follows the same shape:

1. Validate job schema (`schemaVersion` accepted range).
2. Load aggregate by id; if already terminal → **ack and exit** (idempotent no-op).
3. Check state guard (e.g. delivery must be `queued` or `retrying`).
4. Execute use case (network call outside any DB transaction).
5. Persist outcome + outbox rows in one transaction.
6. Ack.

Rules:

- Never ack before persistence.
- Never hold a DB transaction across a provider call.
- A handler must be safe to run twice — ack can be lost.
- BullMQ lock is extended for long calls; stalled jobs are recovered and retried.
- Graceful shutdown: stop accepting, drain active jobs, close queues.

### 6.4 Retry and classification

| Class | Examples | Action |
|---|---|---|
| `transient` | 5xx, reset, DNS, timeout before send | retry with backoff + jitter |
| `rate_limited` | 429, quota | requeue after window, does not consume an attempt |
| `permanent` | 400/422, suppressed, render error | fail now, no retry |
| `ambiguous` | timeout after bytes sent | `sent_unknown`, reconcile, **no auto-failover** |
| `auth` | 401/403, revoked key | open circuit, alert, no retry storm |

Attempt counters live in Postgres (`delivery_attempts`), not only in BullMQ, so retry state survives
queue loss and is visible in the timeline.

### 6.5 DLQ and replay

- Final failure → `delivery.failed` + error, then copy to `notifyx.dlq` with
  `{ sourceQueue, jobId, attempts, errorClass, failedAt }`.
- Replay re-enqueues to the **original** queue with the same `jobId` and bumped `replayCount`.
- Dry-run mode reports what would be replayed before doing it.
- DLQ is capped; alert on **growth rate**, not size.
- Poison messages are quarantined after N replay failures.

### 6.6 Scheduling

`notifications.scheduled_at` in Postgres is the source of truth. A leader-elected sweeper promotes
due rows into the outbox. BullMQ `delay` is a latency optimization only — Redis loss must never
lose a scheduled send.

### 6.7 Backpressure and fairness

- Autoscale on queue depth and oldest-job age, not CPU alone.
- `Worker.limiter` gives local limits; a Redis token bucket enforces the **global** provider limit.
- Per-tenant concurrency caps prevent a single 1M-recipient blast from starving other tenants.
- Fanout is chunked (500–1000 recipients per batch) with a resumable cursor.
- Queue depth is a buffer: when providers throttle, queues grow by design and drain later.

---

## 7. Data model

### 7.1 ERD

```mermaid
erDiagram
  TENANT ||--o{ USER : has
  TENANT ||--o{ API_KEY : issues
  TENANT ||--o{ RECIPIENT : owns
  TENANT ||--o{ TEMPLATE : owns
  TENANT ||--o{ PROVIDER_CONFIG : configures
  TENANT ||--o{ SUPPRESSION : scopes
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

  OUTBOX }o--|| TENANT : scoped
  AUDIT_LOG }o--|| TENANT : scoped
```

### 7.2 Entities

**Tenancy**

| Entity | Key fields | Constraints |
|---|---|---|
| `tenants` | id, slug, name, status, plan, settings, created_at | `unique(slug)` |
| `users` | id, tenant_id, email, role, password_hash, status | `unique(tenant_id, email)` |
| `api_keys` | id, tenant_id, prefix, key_hash, scopes[], last_used_at, revoked_at | `unique(prefix)` |
| `audit_logs` | id, tenant_id, actor, action, target, diff, created_at | append-only; monthly partition |

**Directory**

| Entity | Key fields | Constraints |
|---|---|---|
| `recipients` | id, tenant_id, external_id, locale, timezone, metadata, status | `unique(tenant_id, external_id)` |
| `channel_identities` | id, tenant_id, recipient_id, channel, address, is_primary, verified_at | `unique(tenant_id, channel, address)` |
| `push_devices` | id, tenant_id, recipient_id, platform, token, device_id, app_version, last_seen_at, invalidated_at | `unique(tenant_id, token)` |
| `preferences` | id, recipient_id, channel, category, enabled, quiet_hours | `unique(recipient_id, channel, category)` |
| `consents` | id, recipient_id, channel, category, granted, source, ip, occurred_at | append-only |
| `suppressions` | id, tenant_id, channel, address, reason, source, expires_at | `unique(tenant_id, channel, address)` |

**Content**

| Entity | Key fields | Constraints |
|---|---|---|
| `templates` | id, tenant_id, key, name, category, status, current_version_id | `unique(tenant_id, key)` |
| `template_versions` | id, template_id, version, channel, locale, subject, body, format, variables_schema, published_at | `unique(template_id, version, channel, locale)` |

**Flow**

| Entity | Key fields | Constraints |
|---|---|---|
| `notifications` | id, tenant_id, idempotency_key, request_hash, event_key, template_key, payload, channels[], priority, scheduled_at, status, recipient_count, fanout_cursor, counts | `unique(tenant_id, idempotency_key)` |
| `notification_events` | id, notification_id, type, actor, metadata, created_at | idx `(notification_id, created_at)` |
| `deliveries` | id, tenant_id, notification_id, recipient_id, channel, channel_identity_id, provider_config_id, status, attempt_count, next_attempt_at, provider_message_id, sent_at, delivered_at, failed_at, error_code, error_detail | **`unique(notification_id, recipient_id, channel)`** |
| `delivery_attempts` | id, delivery_id, attempt_no, provider, request_id, outcome, http_status, error_code, latency_ms, started_at, finished_at | `unique(delivery_id, attempt_no)` |
| `delivery_events` | id, tenant_id, delivery_id, provider, provider_event_id, type, occurred_at, received_at, payload | `unique(provider, provider_event_id)` |

**Providers**

| Entity | Key fields | Constraints |
|---|---|---|
| `provider_configs` | id, tenant_id (null = platform), channel, provider, credentials_enc, region, priority, weight, status, limits | idx `(tenant_id, channel, status)` |
| `provider_routes` | id, tenant_id, channel, strategy, chain | `unique(tenant_id, channel)` |
| `provider_health` | id, provider_config_id, state, failure_count, opened_at, checked_at | `unique(provider_config_id)` |

**Reliability**

| Entity | Key fields | Constraints |
|---|---|---|
| `outbox` | id, tenant_id, aggregate_type, aggregate_id, topic, payload, headers, status, available_at, attempts, locked_by, locked_at, published_at | partial idx `(available_at) WHERE status='pending'` |
| `processed_messages` | id, consumer, message_key, processed_at | `unique(consumer, message_key)` |
| `failed_jobs` | id, queue, job_id, payload, error_class, attempts, replay_count, failed_at | idx `(queue, failed_at)` |
| `webhook_endpoints` | id, tenant_id, url, secret_enc, events[], status | idx `(tenant_id)` |
| `webhook_deliveries` | id, endpoint_id, event_id, status, attempts, response_code, next_attempt_at | idx `(endpoint_id, status)` |

**Analytics**

| Entity | Key fields | Constraints |
|---|---|---|
| `delivery_rollups_daily` | tenant_id, day, channel, provider, status, count | `unique(tenant_id, day, channel, provider, status)` |
| `provider_metrics_hourly` | provider_config_id, hour, sent, failed, p95_latency_ms, error_rate | `unique(provider_config_id, hour)` |

### 7.3 Design rules

- **UUIDv7** primary keys: time-ordered, index-friendly, no sequence hotspot.
- `tenant_id` on every row; composite indexes lead with it.
- Immutable facts (`delivery_events`, `delivery_attempts`, `audit_logs`) are append-only.
- Mutable state only on `notifications` and `deliveries`, guarded by rank.
- JSONB for payloads and provider metadata — never for fields we filter or sort on.
- Credentials envelope-encrypted; PII columns encrypted where regulation requires.
- No `OFFSET` pagination; keyset on `(created_at, id)`.

### 7.4 Hot-path indexes

```
deliveries          (tenant_id, status, created_at)
                    (status, next_attempt_at)          -- reconciler
                    (notification_id)
                    (provider_message_id)
delivery_events     (delivery_id)
outbox              (available_at) WHERE status='pending'
notifications       (tenant_id, created_at DESC)
                    (status, scheduled_at)             -- sweeper
suppressions        (tenant_id, channel, address) UNIQUE
```

### 7.5 Partitioning and retention

| Table | Partition | Hot retention | Archive |
|---|---|---|---|
| `deliveries` | monthly RANGE(created_at) | 90 days | cold storage |
| `delivery_attempts` | monthly | 90 days | — |
| `delivery_events` | monthly | 30 days | — |
| `outbox` | monthly | 7 days after publish | — |
| `audit_logs` | monthly | 1 year | cold storage |
| `delivery_rollups_daily` | none | indefinite | — |

### 7.6 Volume model

1M notifications/day × 1.3 channels ≈ **1.3M deliveries/day ≈ 40M/month**. At ~400 B/row plus
indexes, that is ~25–35 GB/month before compression. Hence monthly partitions, 90-day hot
retention, and rollups for anything older. Dashboards read rollups, never raw `deliveries`.

### 7.7 Prisma specifics

- `prisma migrate` with hand-written SQL for partitions, partial indexes, RLS, `citext`.
- Prisma has no partition/RLS DDL — those live in documented SQL migrations.
- Tenant scoping in a repository layer, with **Postgres RLS as defense in depth**
  (`SET LOCAL app.tenant_id` per transaction).
- Separate connection pools for api and worker; PgBouncer in transaction mode.
- Read replicas serve dashboard and analytics queries only.

---

## 8. Provider adapters

### 8.1 Contract

An adapter is a thin, stateless translator between our domain and one provider API:

| Responsibility | Detail |
|---|---|
| Request mapping | domain message → provider payload (no domain logic) |
| Auth | resolve credentials via `SecretCipher`; never log them |
| Timeout | explicit per-call deadline, always shorter than the job lock |
| Response mapping | provider id, accepted timestamp, raw reference |
| Error mapping | provider error → our taxonomy (`transient`, `rate_limited`, `auth`, `permanent`, `ambiguous`) |
| Webhook verification | signature check on raw body |
| Webhook parsing | provider payload → normalized `DeliveryEvent[]` |
| Health | cheap credential/permission probe |
| Limits | declared rate, payload size, recipient cap |

Adapters contain **no retry, no routing, no persistence, no policy** — those belong to the use case.

### 8.2 Capability matrix

| Capability | Resend (email) | Twilio (SMS) | FCM (push) |
|---|---|---|---|
| Send | yes | yes | yes |
| Idempotency key | yes | no | no |
| Delivery receipts | yes (delivered/bounced/complained) | yes (status callbacks) | **no** |
| Webhook signature | Svix | HMAC-SHA1 | n/a |
| Batch send | limited | no | up to 500/request |
| Payload limit | ~40 MB | 1600 chars (concatenated) | 4 KB |

Consequence: `delivered` is only a valid terminal state for email and SMS. Push stops at `sent`.

### 8.3 Registry and selection

```
ChannelWorker → RoutingService → ProviderRegistry → MessageSender (adapter)
```

- `ProviderRegistry` is populated at the composition root: `channel → [adapter instances]`.
- `RoutingService` reads `provider_routes` for the tenant (falling back to platform defaults).
- Strategies: `priority` (default), `weighted` (canary), `round_robin`, `least_cost`, `region`.
- Selection filters out: circuit-open providers, exhausted quotas, disabled configs, missing
  capabilities (e.g. attachments unsupported).
- Every selection decision is logged with a reason — routing must be debuggable.

### 8.4 Failover rules

| Failure | Failover? | Rationale |
|---|---|---|
| Connection refused / DNS | **yes** | request never left |
| 401/403 auth | yes (after circuit opens) | provider-specific misconfiguration |
| 429 / quota exhausted | yes if alternate has capacity | limit is provider-scoped |
| 5xx before response | yes | safe to retry elsewhere |
| Timeout after bytes sent | **no** → `sent_unknown` | may already be delivered |
| 400 invalid recipient | no | recipient problem, not provider |
| Suppressed | no | policy |
| Render error | no | our bug |

Chain length is capped (default 2 providers). Each failover creates a **new attempt row** with the
new provider — the delivery keeps one identity, the timeline shows every attempt.

### 8.5 Circuit breaker

- Scope: per `provider_config` (+ region).
- State shared via Redis (`provider_health` mirrored to Postgres for dashboards).
- Open after 10 consecutive failures or > 50% error rate over 60 s with ≥ 20 samples.
- Open for 30 s → half-open with a single probe → close on success, reopen on failure.
- Open circuit removes the provider from selection; if all are open, deliveries go to `retrying`
  with a long backoff and an alert fires.

### 8.6 Rate limiting

- Global token bucket per provider account / region / sending number, implemented in Redis (Lua).
- Reserve before the call; refund on pre-send failure.
- Tenant-level sliding window quota at the API edge.
- Local `Worker.limiter` as a cheap first line; the Redis bucket is the authority.

### 8.7 Adding a provider (OCP check)

1. Implement the relevant ports in `packages/providers/<channel>/<name>`.
2. Register it in the provider registry at the composition root.
3. Add a seed/migration row for `provider_configs`.
4. Run the shared adapter contract test suite.

No change to `Domain`, use cases, queues, or channel modules. That is the open/closed test.

---

## 9. Failure scenarios and recovery

| # | Failure | Detection | Recovery | Blast radius |
|---|---|---|---|---|
| 1 | Redis unavailable | readiness probe, publish errors | API keeps accepting (Postgres + outbox); relay resumes; `degraded` status | no async progress, no loss |
| 2 | Redis flush / data loss | job gaps, reconciler | outbox replay; stale `queued` deliveries re-enqueued | delay only |
| 3 | Postgres primary down | health check, connection errors | failover to standby; API returns 503 + `Retry-After` | intake paused |
| 4 | Worker crash mid-job | stalled job, heartbeat | BullMQ redelivery + idempotent handler | single delivery retried |
| 5 | Provider outage | error rate, circuit opens | backoff, failover chain, DLQ | channel degraded |
| 6 | Provider 429 | error class | token bucket, `Retry-After`, requeue without attempt burn | throughput reduced |
| 7 | Ambiguous timeout | no response, bytes sent | `sent_unknown` + webhook reconciliation; no blind failover | possible duplicate, reconciled |
| 8 | Duplicate API call | unique violation | return stored response; payload mismatch → 409 | none |
| 9 | Duplicate webhook | unique violation | ignore duplicate | none |
| 10 | Out-of-order webhooks | rank check | ignore backward transition; flag late bounce | correct final state |
| 11 | Poison message | repeated failure | quarantine after N replays, alert | single job |
| 12 | Fanout amplification | memory/queue depth | chunked batches, keyset pagination, resumable cursor | throughput, not correctness |
| 13 | Retry thundering herd | retry spike | jitter, global limiter, circuit breaker | provider pressure |
| 14 | Redis memory pressure | eviction metrics | `noeviction` policy, retention caps, dedicated queue Redis | prevented |
| 15 | Outbox relay stalled | lag metric | lease expiry, `SKIP LOCKED` takeover, alert at 30 s | delay |
| 16 | Template render failure | error code | validate at publish + intake; permanent failure with clear message | single delivery |
| 17 | Credential expiry / rotation | auth errors, health probe | alert, rotate, circuit prevents storm | channel |
| 18 | DB pool exhaustion | wait time, timeouts | PgBouncer, separate pools, bounded concurrency | both planes |
| 19 | Clock skew / DST | send-time drift | UTC + IANA tz; quiet hours in recipient tz | scheduling accuracy |
| 20 | Bounce/complaint loop | webhook events | suppress on first hard bounce/complaint | reputation protected |
| 21 | SMS opt-out violation | consent check | block send, audit, compliance report | legal exposure prevented |
| 22 | Invalid push token | provider error | prune device, mark invalidated | wasted sends |
| 23 | Tenant flood | quota metrics | per-tenant caps, priority tiers | fairness preserved |
| 24 | PII leakage | log scan, review | IDs-only payloads, redaction, encrypted creds | compliance |
| 25 | Schema change during replay | deserialization error | versioned jobs, accept N-1 | replay safety |
| 26 | Partial batch failure | per-delivery status | aggregates from counters, never batch results | correct counts |
| 27 | DLQ overflow | growth alert | cap, triage runbook, bulk replay with dry-run | ops load |

### 9.1 Recovery drills (run before production)

1. Kill Redis during intake → accepted count must equal attempted count after recovery.
2. Kill a worker mid-provider-call → no duplicate delivered email.
3. Force provider 500s → failover to secondary, timeline shows both attempts.
4. Replay 10k DLQ jobs → no duplicate sends.
5. Fan out 100k recipients → memory stable, queue drains within target.
6. Replay a webhook 100× → one status transition.

---

## 10. Horizontal scaling

### 10.1 Scaling matrix

| Component | Signal | Action |
|---|---|---|
| `api` | RPS, p99, CPU | add replicas (stateless) |
| channel workers | queue depth, oldest-job age | add replicas per queue |
| fanout workers | fanout queue depth | add replicas |
| scheduler | leader lock | 1 active + hot standby |
| Redis | memory, ops/s | cluster + hash tags `{notifyx}` |
| Postgres | connections, IOPS, replica lag | PgBouncer, read replicas, partitioning |

### 10.2 Capacity model

Worker throughput ≈ `concurrency ÷ average provider latency`.

| Queue | Concurrency | Avg latency | Per replica | 10 replicas |
|---|---|---|---|---|
| email | 20 | 300 ms | ~66/s | ~660/s |
| sms | 10 | 250 ms | ~40/s | ~400/s |
| push | 50 | 80 ms | ~625/s | ~6,250/s |

The **provider is the real ceiling**, not the worker. Queues exist to absorb that difference.

### 10.3 Scaling techniques

- **Stateless everywhere** except the leader-elected scheduler; state lives in Postgres/Redis.
- **Queue partitioning by channel** — scale each independently.
- **Fanout sharding** — large audiences split into independent batch jobs keyed by recipient hash.
- **Resumable cursors** — a crashed fanout resumes; it does not restart from zero.
- **Batch writes** — `createMany` in 500–1000 row chunks; no per-row round trips.
- **No hot counter row** — notification progress counters are updated in batches, not per delivery.
- **Redis Cluster** — BullMQ keys hash-tagged per queue to keep a queue in one slot.
- **Connection pooling** — PgBouncer transaction mode; separate pools for api and worker.
- **Read replicas** — dashboard/analytics only; never delivery-critical reads.
- **Partition pruning** — time-bounded queries hit one partition.
- **Backpressure** — queue depth is the buffer; autoscaling reacts to it, not to CPU.

### 10.4 Future: beyond one primary

| Stage | Trigger | Move |
|---|---|---|
| 1 | > 500 deliveries/s | read replicas, PgBouncer tuning |
| 2 | > 5k deliveries/s | partition + archive, dedicated queue Redis |
| 3 | > 20k deliveries/s | tenant-hash sharding (tenant_id prefix routing) |
| 4 | multi-region | regional stacks + global tenant directory, per-region provider keys |

Sharding key is `tenant_id`: it preserves per-tenant ordering, quotas and isolation, and it is
already on every row.

---

## 11. Cross-cutting concerns

### 11.1 Security

- API keys: `nx_live_<prefix>_<secret>`, stored as prefix + Argon2 hash, shown once.
- Provider credentials: envelope-encrypted (KMS/age), never returned by any API.
- Webhook ingress: signature verification on the **raw body** (Svix for Resend, HMAC for Twilio).
- Tenant isolation: application scoping + Postgres RLS.
- PII: never in queue payloads or logs; redaction in the logger.
- Rate limits and quotas at the edge; audit every control-plane mutation.

### 11.2 Observability

- One trace per notification: API → relay → fanout → channel → provider; `trace_id` travels in job
  data and outbox headers.
- Metrics: queue depth, oldest-job age, job p95, outbox lag, DLQ rate, delivery success by
  channel/provider, provider error rate, suppression rate, fanout throughput.
- Logs: structured JSON with `tenant_id`, `notification_id`, `delivery_id`, `trace_id`.
- Alerts: outbox lag > 30 s, DLQ growth, provider error rate > 5%, delivery success drop > 10%,
  queue depth rising for 10 min, circuit open.

### 11.3 Configuration

- Zod-validated env schema at boot; fail fast on missing config.
- Per-environment provider credentials; no secrets in code or images.
- Feature flags per tenant (channel enablement, canary routing).

### 11.4 Testing

| Layer | Tool | Scope |
|---|---|---|
| Unit | Vitest/Jest | state machines, policy pipeline, routing, error mapping |
| Integration | Testcontainers (Postgres + Redis) | repositories, outbox relay, fanout idempotency, retries |
| Contract | MSW/nock | one shared suite run against every adapter |
| E2E | Supertest + real worker | POST → delivery → webhook → final state |
| Load | k6 | intake throughput, 100k fanout, queue drain |
| Chaos | scripted | Redis kill, worker kill, provider 500s, replay storms |

---

## 12. Folder structure

```
notifyx/
├─ apps/
│  ├─ api/                 # NestJS: HTTP ingress + control plane
│  ├─ worker/              # NestJS: consumers (one entrypoint, per-queue processors)
│  ├─ scheduler/           # NestJS: relay, sweeper, reconciler
│  └─ web/                 # Next.js dashboard
├─ packages/
│  ├─ domain/              # entities, VOs, state machines, policies, events
│  ├─ application/         # use cases + ports
│  ├─ infrastructure/      # prisma, bullmq, redis, crypto, telemetry
│  ├─ providers/           # adapters: resend, twilio, fcm + registry + routing
│  ├─ contracts/           # DTOs, job schemas, event schemas, zod
│  ├─ config/              # env schema, tsconfig, eslint boundary rules
│  └─ testing/             # fixtures, fakes, contract suite
├─ infra/                  # docker-compose, k8s/terraform, scripts
└─ docs/                   # architecture, ADRs, runbooks
```

`apps/api/src`

```
main.ts · app.module.ts
common/        decorators · guards · interceptors · filters · pipes · errors
config/
infrastructure/ prisma · redis · queue · outbox · crypto · telemetry
modules/
  tenancy/ auth/ recipients/ preferences/ suppressions/ templates/
  providers/ webhooks/ notifications/ deliveries/ analytics/ admin/ health/ audit/
```

Each module: `<name>.module.ts`, `<name>.controller.ts`, `<name>.service.ts`, `domain/`, `dto/`,
`repositories/`, `__tests__/`.

`apps/worker/src`

```
main.ts · worker.module.ts
runtime/     worker.factory · graceful-shutdown · job-context
processors/  fanout · email · sms · push · webhook-inbound · webhook-outbound · digest · maintenance
```

`packages/providers/src`

```
provider.port.ts · registry.ts
routing/  selection · failover · circuit-breaker
errors/   taxonomy + mapper
email/resend/ · sms/twilio/ · push/fcm/
```

`apps/web`

```
app/(auth)/login
app/(dashboard)/ overview · notifications · templates · recipients · providers · webhooks · ops
components/ · lib/api/ · server actions
```

Dashboard uses the same public REST API with a session token — no direct DB access.

---

## 13. Delivery roadmap

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 0 | Monorepo, compose (pg, redis, mailhog), config, CI, health | `pnpm dev` boots api + worker + deps |
| 1 | Tenancy, API keys, auth guards, audit | isolation tests pass |
| 2 | Recipients, identities, templates + versions | CRUD, render preview, validation |
| 3 | Intake, idempotency, outbox, relay, fanout | exactly one delivery per recipient/channel |
| 4 | Email + Resend + webhooks | accepted → delivered; bounce → suppression |
| 5 | SMS + Twilio + STOP/HELP + consent | compliance tests pass |
| 6 | Push + FCM + token lifecycle | invalid token pruning works |
| 7 | Preferences, quiet hours, caps, routing, failover, breaker | policy matrix + failover drill |
| 8 | Observability, DLQ replay, reconciliation | chaos drills pass, zero loss |
| 9 | Next.js dashboard | full operator workflow without SQL |
| 10 | Partitioning, load test, runbooks, retention | 100k fanout within SLO |

Each phase merges only with unit + integration tests and a runnable e2e slice.

---

## 14. Decisions requiring approval

1. **Deployment shape** — modular monolith (`api` + `worker` + `scheduler`) vs. service per channel. *Recommend monolith.*
2. **Tenancy** — shared schema + RLS vs. schema-per-tenant. *Recommend shared schema.*
3. **API semantics** — async-only (`202` + polling/webhooks) vs. optional sync wait. *Recommend async-only.*
4. **Templates** — DB-managed versioned templates vs. code-only. *Recommend DB-managed.*
5. **Audience** — inline recipient list v1, saved audiences phase 2.
6. **Redis topology** — shared vs. separate queue/cache/limiter instances. *Recommend separate queue Redis by phase 8.*
7. **Push status** — accept `sent` as terminal for FCM vs. receipt pipeline.
8. **Failover chain** — max 2 providers per channel vs. 3. *Recommend 2.*
9. **Receipt deadline** — close `sent` as unconfirmed after 24 h (email) / 72 h (SMS).
10. **Retention** — 90-day hot deliveries, 30-day events, 1-year rollups.

---

*No implementation begins until this document is approved.*
