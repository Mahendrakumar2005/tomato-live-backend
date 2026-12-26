# Tomato Live Architecture

## System Overview

Tomato Live is a modular Express 5 backend backed by PostgreSQL (17 locally, 18 on Render; source of truth and concurrency locks) and Redis (Memurai locally, Valkey on Render) (low-latency GEO indexing and rider presence metadata).

```text
Client / Evaluator / Webhook Provider
  |
  v
Express 5 (Helmet, CORS, Pino HTTP with header redaction)
  |-- /api/payments/webhook   (express.raw -> HMAC-SHA256 verification)
  |-- express.json (100kb)
  |-- /health                 (PG + Redis readiness probe)
  |-- /docs                   (Swagger UI / OpenAPI 3.0.3)
  |-- /api/auth               (JWT HS256 + bcryptjs)
  |-- /api/restaurants        (menu management)
  |-- /api/orders             (state machine, idempotency, SSE live tracking)
  |-- /api/riders             (Redis GEO location + dispatch offers)
  |-- /api/support            (AI tool calling + deterministic fallback)
  '-- /api/eval               (optional evaluation actor generator)
```

## Authentication & Authorization (M1)

- Passwords are hashed with `bcryptjs` (cost 12). Unknown-email logins compare against a dummy hash to reduce timing differences.
- Public registration allows `customer`, `restaurant`, and `rider` only; `admin` registration is blocked and created only via CLI (`npm run create-admin`).
- Tokens are HS256 JWTs signed with `JWT_SECRET` (minimum 32 characters). Verification pins `algorithms: ['HS256']` to prevent algorithm-substitution attacks.
- Protected endpoints enforce both authentication (`401`) and role/resource ownership (`403`).

## Order Lifecycle & Idempotency (M2)

- Order creation requires an `Idempotency-Key` header. Request bodies are SHA-256 hashed and stored in `idempotency_keys (user_id, key)`.
  - Matching key + matching hash replays the existing order (`200`).
  - Matching key + different hash returns `409 IDEMPOTENCY_KEY_REUSED`.
- Order totals are calculated server-side from `menu_items`, snapshotted into `order_items`, and logged in `order_events` inside one PostgreSQL transaction.
- State machine:
  `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` (plus role-scoped `CANCELLED`).
- Payment gating is enforced both in `orders.service.js` (`409 PAYMENT_REQUIRED`) and at the database layer via constraint `paid_before_acceptance`.
- Completing (`DELIVERED`) or cancelling (`CANCELLED`) an assigned order decrements `riders.active_count` atomically and cancels pending offers.

## Rider GPS Tracking (M3)

- `POST /api/riders/:id/location` authorizes only the rider matching `:id`, validates finite coordinates (`lat` in `[-90, 90]`, `lng` in `[-180, 180]`), and writes:
  - Redis GEO set `riders:locations` (`GEOADD` longitude-first; coordinates beyond Web Mercator ±85.05112878° are safely excluded from GEO index without failing).
  - Redis hash `riders:location:<riderId>` with exact `lat`, `lng`, `updated_at`, and `updated_at_ms`.
  - Redis sorted set `riders:last_seen`.
  - PostgreSQL `riders.is_online = true` and `riders.last_ping_at = now()`.
- Redis failures on writes return `503 SERVICE_UNAVAILABLE` with sanitized error bodies (no stack traces or credentials leaked).
- Riders without updates for `RIDER_OFFLINE_SECONDS` (default 60s) are detected offline lazily on reads and proactively during dispatch sweeps, updating PostgreSQL and pruning `riders:locations`.
- Location updates for riders assigned to active (`READY`/`PICKED_UP`) orders emit `rider_location` events on the tracking bus.

## Automatic Rider Dispatch (M4)

- When an unassigned order transitions to `READY`, `dispatchOrder(orderId)` runs immediately after commit.
- Nearby riders are queried via Redis `GEOSEARCH ... FROMLONLAT ... BYRADIUS <km> km ASC WITHDIST`.
- PostgreSQL filters eligible riders:
  - `is_online = true` and `last_ping_at >= now() - RIDER_OFFLINE_SECONDS`
  - `active_count < capacity`
  - Not already offered the same order (`NOT EXISTS` in `offers`)
- Candidates are sorted by ascending Redis GEO distance and the nearest rider receives a `PENDING` offer with a 30-second expiry (`DISPATCH_OFFER_TIMEOUT_SECONDS`) and recorded `distance_m`.
- Database constraints (`offers_one_pending_per_order`, `offers_one_accepted_per_order`, `rider_within_capacity`) back up application logic.
- Offer acceptance (`POST /api/riders/:id/offers/:offerId/accept`) runs in a transaction with deterministic row lock ordering (`orders -> riders -> offers` `FOR UPDATE`), preventing deadlocks, double acceptance, duplicate assignments, and capacity overflows.
- The same sweeper retries `READY` orders that have no rider and no pending offer (oldest first, in batches of 50), without logging an event when nothing changes.
- Rejecting an offer (`POST /api/riders/:id/offers/:offerId/reject`) or expiring overdue offers (both lazily on access and via `startDispatchSweeper()` in `server.js`) records dispatch history in `order_events` and triggers fallback dispatch to the next nearest eligible rider.

## Live Order Tracking (M5)

- `GET /api/orders/:id/track` uses **Server-Sent Events (SSE)** over standard HTTP/Express 5.
- Authentication and ownership checks execute **before** streaming headers are written, preventing cross-customer data leakage and preserving standard JSON error responses.
- On connect, the stream sends an initial `snapshot` event (order status, payment status, assigned rider ID, latest rider location if available).
- Subsequent live events (`order_status`, `payment_status`, `rider_assigned`, sanitized `dispatch_offer`, `rider_location`) are pushed via `src/lib/events.js`.
- Periodic `: heartbeat <iso>` comments keep proxies/connections alive (`SSE_HEARTBEAT_MS`, default 15s).
- On client disconnect (`req.on('close')` / `res.on('close')`), listeners and heartbeat intervals are cleaned up deterministically.
- **Horizontal scaling note:** In a multi-instance deployment, `TrackingBus` can be bridged across instances with a dedicated Redis Pub/Sub subscriber adapter (`order:<id>` channels).

## Payment Webhook Security (M6)

- `/api/payments` is mounted **above** `express.json()` using `express.raw({ type: ['application/json', 'application/*+json'], limit: '100kb' })` so HMAC verification runs against the exact raw bytes received.
- Secret is loaded exclusively from `PAYMENT_WEBHOOK_SECRET` (never hardcoded). If missing, the endpoint fails closed with `503 WEBHOOK_NOT_CONFIGURED`.
- Verification supports `crypto.timingSafeEqual` for:
  - `X-Webhook-Signature: t=<unix>,v1=<hex>` (signed payload `<t>.<rawBody>`, replay window enforced against `PAYMENT_WEBHOOK_TOLERANCE_SECONDS`, default 300s).
  - `X-Webhook-Signature: sha256=<hex>` (raw body HMAC, optionally paired with `X-Webhook-Timestamp` for replay-window enforcement).
- Idempotency & replay defense: `event_id` is inserted into `payment_events` (PK) with `ON CONFLICT DO NOTHING`. Duplicate deliveries return `200 { received: true, duplicate: true }` with zero double-mutation.
- State safety inside a row-locked transaction:
  - Amount mismatches (when `amount` is supplied) are rejected (`400 AMOUNT_MISMATCH`).
  - Stale `FAILED` events never downgrade `PAID` or `REFUND_PENDING` orders.
  - `PAID` events arriving on already `CANCELLED` orders safely transition to `REFUND_PENDING`.
  - Successful `PAID` updates integrate seamlessly with M2's acceptance gating and broadcast `payment_status` to live SSE streams.

## AI Support Assistant (M7)

- `POST /api/support/ask` authenticates the caller and validates order ownership upfront before querying any AI provider.
- Five structured backend tools execute strictly against real PostgreSQL and Redis data (`src/modules/support/support.tools.js`):
  1. `get_order_status`
  2. `get_delivery_info`
  3. `get_rider_info`
  4. `get_payment_status`
  5. `explain_order_status`
- `explain_order_status` classifies the current delay reason from stored order, offer and rider data.
- A provider reply without a successful tool lookup is discarded in favour of the deterministic fallback. A grounded reply is still model-written text.
- Tool outputs strip sensitive data (`password_hash`, emails, tokens, raw webhook payloads). Nonexistent orders return explicit not-found results so responses never fabricate data.
- Supports configurable tool-calling loops for **OpenAI** (`AI_PROVIDER=openai`) and **Gemini** (`AI_PROVIDER=gemini`) using Node 22 built-in `fetch` with abort timeouts.
- When AI credentials are absent (`AI_PROVIDER=none` or missing `AI_API_KEY`) or an upstream provider call fails, the assistant degrades gracefully to a deterministic tool-calling fallback (`mode: 'fallback'`).

## Database Schema & Migrations

- `001_initial.sql`: core enums, `users`, `restaurants`, `riders`, `menu_items`, `orders`, `order_items`, `order_events`, `idempotency_keys`, `offers`, `payment_events`, constraints, and indexes.
- `002_dispatch_and_payments.sql`: additive columns `offers.distance_m`, `payment_events.event_type`, and `payment_events.status`.
- `003_dispatch_pending_index.sql`: partial index `offers_rider_pending_idx` on `offers (rider_id, expires_at) WHERE status = 'PENDING'` for fast pending-capacity checks under high concurrency.
- Migrations run inside a transaction protected by PostgreSQL advisory lock `727274`.

## Error Handling

All JSON errors follow one consistent structure:

```json
{ "error": { "code": "CODE", "message": "Human readable message", "details": [] } }
```

Malformed JSON (`INVALID_JSON`), oversized payloads (`PAYLOAD_TOO_LARGE`), invalid PostgreSQL identifiers (`22P02 -> VALIDATION_ERROR`), `AppError` instances, and unexpected server errors are handled centrally without exposing stack traces.

## Test Database Safety Boundary

- `tests/env.js` restricts `TEST_DATABASE_URL` to `postgres://` on `localhost`/`127.0.0.1`, port `5433`, database `tomato_live_test`.
- `tests/database-safety.js` verifies `SELECT current_database()` immediately before any schema reset and aborts otherwise.
- Production/development database `tomato_live` is never targeted by automated tests.
