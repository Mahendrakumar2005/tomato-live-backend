# Tomato Live

Tomato Live is an Express 5 backend for the AI Open Round 2 challenge implementing authentication, order lifecycle management, Redis GEO rider GPS tracking, automatic rider dispatch with expiry fallback, live SSE order tracking, HMAC-SHA256 payment webhook security, and tool-calling AI customer support.

## Repository & Deployment

- **GitHub:** `https://github.com/Mahendrakumar2005/tomato-live-backend`
- **Branch:** `main`
- **Production URL:** `https://tomato-live-backend-alw3.onrender.com`
- **Health Check:** `https://tomato-live-backend-alw3.onrender.com/health` (returns `{"status":"ok","postgres":"up","redis":"up"}`)
- **Swagger / OpenAPI:** `https://tomato-live-backend-alw3.onrender.com/docs/`

> Note: `render.yaml` currently sets `ENABLE_EVAL_ENDPOINTS="true"` for challenge evaluation (`POST /api/eval/actors`). Switch it back to `"false"` after evaluation completes.

## Milestone Status

| Requirement | Local automated tests | Production verification |
|---|---|---|
| M1 Authentication and RBAC | Passing | Registration/login, missing/invalid tokens, role restrictions and ownership checks passed |
| M2 Order state machine and idempotency | Passing | Two orders completed; duplicate idempotency key, changed-body conflict and invalid transitions checked |
| M3 Rider GPS tracking and offline detection | Passing | GPS update, online status and 65-second offline detection passed |
| M4 Dispatch, 30s offer expiry, fallback and retry | Passing | Nearest-rider selection, capacity limit, rejection fallback, 30-second expiry and expired-offer rejection passed |
| M5 Live order tracking (SSE) | Passing | SSE snapshot, ordered status events, rider location and ETA passed; location hidden after delivery |
| M6 Signed payment webhooks | Passing | Valid timestamped HMAC, forged/missing/expired signature rejection and replay protection passed |
| M7 AI support with tools and delay reasons | Passing (provider-mocked tests) | Production support endpoint returned database-backed order status and pre-delivery rider location in deterministic fallback mode; live external LLM provider was not verified |

**Production E2E run:** 2026-12-26, run ID `093a04ff`. All **68 checks** reported by the script passed against the deployed Render API. The run created two test orders and disposable test accounts. This verifies the scenarios exercised by the script, not every possible edge case.

## Technology Stack

- **Runtime:** Node.js v22+
- **Framework:** Express 5
- **Database:** PostgreSQL 17 locally, PostgreSQL 18 on Render (`pg` connection pool + transactional migrations)
- **Cache / GEO:** Memurai locally, Redis-compatible Valkey on Render (`ioredis`, Redis `GEOADD` / `GEOSEARCH`)
- **Validation:** Zod v4
- **Auth:** JWT (`HS256`) + bcryptjs password hashing
- **Logging / Security:** Pino, Pino HTTP (header redaction), Helmet, CORS
- **API Docs:** Swagger UI (`/docs/`) with OpenAPI 3.0.3
- **Testing:** Jest + Supertest

## Windows Local Setup

### Prerequisites

- Node.js 22 or newer (verified on v22.20.0, npm 10.9.3)
- PostgreSQL 17 listening on `127.0.0.1:5433`
- Memurai (Redis-compatible service) listening on `127.0.0.1:6379`

Docker is optional and not required on Windows.

### 1. PostgreSQL Setup

Create two databases on port `5433` using `psql` or pgAdmin:

- `tomato_live` (development runtime database)
- `tomato_live_test` (dedicated destructive automated test database)

### 2. Memurai / Redis Setup

Install and start the Memurai service on Windows so it accepts connections at `redis://127.0.0.1:6379`. You can verify it with:

```powershell
memurai-cli ping
```

Expected response: `PONG`.

### 3. Environment Configuration

```powershell
cd C:\path\to\tomato-live-backend\backend
Copy-Item .env.example .env
```

Edit `backend/.env` manually with your local PostgreSQL credentials, a strong `JWT_SECRET` (at least 32 characters), and your `PAYMENT_WEBHOOK_SECRET`. Never commit `.env` or copy real credentials into `.env.example`.

Generate a strong JWT secret with:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

### Environment Variables

See `backend/.env.example` for placeholders:

| Variable | Description | Default |
|---|---|---|
| `NODE_ENV` | `development`, `test`, or `production` | `development` |
| `PORT` | HTTP listen port | `4000` |
| `DATABASE_URL` | Runtime PostgreSQL connection URL | Required |
| `TEST_DATABASE_URL` | Dedicated test PostgreSQL URL (must be `tomato_live_test` on port `5433`) | Test only |
| `REDIS_URL` | Redis/Memurai connection URL | Required |
| `JWT_SECRET` | HS256 signing secret (min 32 chars) | Required |
| `JWT_EXPIRES_IN` | JWT expiration window | `7d` |
| `CORS_ORIGINS` | Comma-separated allowed CORS origins | `http://localhost:5173` |
| `ENABLE_EVAL_ENDPOINTS` | Enable `POST /api/eval/actors` | `false` |
| `RIDER_OFFLINE_SECONDS` | Mark riders offline after N seconds without GPS updates | `60` |
| `DISPATCH_RADIUS_KM` | Maximum dispatch search radius in kilometers | `10` |
| `DISPATCH_OFFER_TIMEOUT_SECONDS` | Offer expiration window in seconds | `30` |
| `DISPATCH_SWEEP_INTERVAL_MS` | Background offer expiry sweep interval | `5000` |
| `SSE_HEARTBEAT_MS` | Live tracking SSE heartbeat interval | `15000` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook signing secret (fails closed if unset) | Optional |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Timestamped webhook replay tolerance window | `300` |
| `AI_PROVIDER` | `none`, `openai`, or `gemini` | `none` |
| `AI_API_KEY` | API key for configured AI provider | Optional |
| `AI_MODEL` | Override default AI model name | Provider default |
| `AI_BASE_URL` | Optional OpenAI-compatible base URL | Provider default |
| `AI_TIMEOUT_MS` | AI request timeout in milliseconds | `10000` |

### 4. Install Dependencies & Run Migrations

```powershell
npm install
npm run migrate
```

Migrations are applied inside a PostgreSQL advisory-locked transaction and recorded in `schema_migrations`. `npm start` also runs pending migrations before listening.

### 5. Start the Backend

Development (watch mode):

```powershell
npm run dev
```

Production:

```powershell
npm start
```

Health check:

```text
GET http://localhost:4000/health
```

Interactive Swagger / OpenAPI documentation:

```text
http://localhost:4000/docs/
```

## Running Tests Safely

Tests **reset the `public` schema** on `TEST_DATABASE_URL` before running each suite. Safety guards in `tests/env.js` and `tests/database-safety.js`:

- Require `TEST_DATABASE_URL` to use `postgres://`, host `localhost`/`127.0.0.1`, port `5433`, and database `tomato_live_test`.
- Query `SELECT current_database()` immediately before any destructive SQL and abort if the connected database is not `tomato_live_test`.

Run the complete test suite:

```powershell
cd backend
npm test
```

## API Summary

| Method & Path | Auth / Role | Description |
|---|---|---|
| `GET /health` | Public | API, PostgreSQL, and Redis health |
| `GET /docs/` | Public | Swagger UI OpenAPI documentation |
| `POST /api/auth/register` | Public | Register `customer`, `restaurant`, or `rider` |
| `POST /api/auth/login` | Public | Authenticate and receive HS256 JWT |
| `GET /api/auth/me` | Bearer (any role) | Current authenticated user |
| `POST /api/eval/actors` | Public when flag enabled | Generate evaluation actors |
| `POST /api/restaurants/:id/menu` | Bearer (self `restaurant`) | Add a menu item (`name`, `price`) |
| `GET /api/restaurants/:id/menu` | Bearer (any role) | List available menu items and their IDs |
| `POST /api/orders` | Bearer (`customer`) | Idempotent order creation (`Idempotency-Key` required) |
| `GET /api/orders/:id` | Bearer (owner/assigned/admin) | Retrieve order, items, and event history |
| `POST /api/orders/:id/status` | Bearer (role/state enforced) | Transition order status; `READY` triggers auto-dispatch |
| `GET /api/orders/:id/track` | Bearer (owner/assigned/admin) | Live SSE stream (`snapshot`, status, payment, location, heartbeat) |
| `POST /api/riders/:id/location` | Bearer (self `rider`) | Store live GPS coordinates in Redis GEO + DB |
| `GET /api/riders/:id/location` | Bearer (self `rider` or `admin`) | Fetch latest location and online/offline status |
| `GET /api/riders/:id/offers` | Bearer (self `rider` or `admin`) | List dispatch offers (lazily expires overdue offers) |
| `POST /api/riders/:id/offers/:offerId/accept` | Bearer (self `rider`) | Atomically accept offer with row-level locking |
| `POST /api/riders/:id/offers/:offerId/reject` | Bearer (self `rider`) | Reject offer and immediately trigger fallback dispatch |
| `POST /api/payments/webhook` | `X-Signature: t=<unix>,v1=<hmac>` | Idempotent, replay-protected payment webhook |
| `POST /api/support/ask` | Bearer (any role, scoped tools) | AI customer support with real DB tools & fallback |

To place an order: the restaurant adds a menu item, the customer reads the menu, then sends `POST /api/orders` with that `menu_item_id`.

Orders that are `READY` with no rider are retried by the background sweeper, so a rider who comes online later still receives an offer.

## AI Provider Configuration

Set `AI_PROVIDER=openai` (or `AI_PROVIDER=gemini`) and provide `AI_API_KEY` in `backend/.env`:

- **OpenAI:** defaults to `gpt-4o-mini` at `https://api.openai.com/v1` (customizable via `AI_MODEL` and `AI_BASE_URL`).
- **Gemini:** defaults to `gemini-2.0-flash` using the Generative Language REST API.
- **Fallback mode:** when `AI_PROVIDER=none`, `AI_API_KEY` is missing, or the provider returns an error/timeout, `POST /api/support/ask` automatically uses a safe deterministic tool-calling engine backed by PostgreSQL and Redis. An AI reply that is not backed by a successful tool lookup is also replaced by the fallback. `explain_order_status` returns a `delay_reason` code (for example `AWAITING_PAYMENT`, `FOOD_PREPARING`, `NO_RIDER_AVAILABLE` or `RIDER_SIGNAL_LOST`).

## Production Deployment

### Option A: Render Blueprint (recommended)

1. Push the repository to GitHub (`main`).
2. In Render, choose **New -> Blueprint** and select `Mahendrakumar2005/tomato-live-backend`.
3. Render reads [render.yaml](render.yaml) and provisions:
   - `tomato-live-db` (managed PostgreSQL)
   - `tomato-live-redis` (managed Redis)
   - `tomato-live-backend` (Node.js web service, health check `/health`, auto-generated `JWT_SECRET`, migrations executed on startup)
4. Set the prompted secret/config values in Render's dashboard:
   - `CORS_ORIGINS` (your frontend origin, comma-separated if multiple)
   - `PAYMENT_WEBHOOK_SECRET` (your signing secret)
   - Optional: `AI_PROVIDER` (`openai` or `gemini`), `AI_API_KEY`, and `AI_MODEL`
5. Verify the deployed service via `GET https://<your-app>/health` (`200`) and `GET https://<your-app>/docs/` (`200`).

### Option B: Docker / Any Container Host (Railway, Fly.io, AWS)

1. Build from `backend/` using [backend/Dockerfile](backend/Dockerfile):
   ```powershell
   docker build -t tomato-live-backend ./backend
   ```
2. Provision managed PostgreSQL 17 or newer and Redis 7+ (or Valkey).
3. Run the container with `NODE_ENV=production`, `ENABLE_EVAL_ENDPOINTS=false`, `DATABASE_URL`, `REDIS_URL`, strong `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, and exact `CORS_ORIGINS`.
4. Migrations run automatically on startup via `npm start`, or manually via `npm run migrate`.
5. Configure the platform health check to `GET /health` (returns `200` when both PostgreSQL and Redis are healthy, `503` otherwise).
6. Graceful shutdown handles `SIGTERM`/`SIGINT`, clears the dispatch expiry sweeper, drains HTTP connections, and closes PostgreSQL and Redis pools cleanly.

### Notes on Payment Webhook Secret

For local/challenge testing, configure `PAYMENT_WEBHOOK_SECRET` in `backend/.env` or your test runner environment (e.g. `whsec_ai_open_r2_test`, the published challenge test value). Never hardcode secrets in application source code or commit them to Git.

## Verification & Submission Notes

### Automated and production test evidence

- Local automated suite: **10 suites, 54 tests passed** (reported from the final local run).
- Production smoke/E2E script: **all 68 reported checks passed**, run ID `093a04ff`, completed 2026-12-26.
- Production checks covered health and API documentation, authentication/RBAC, menu access, idempotent order creation, signed payment webhooks, rider dispatch and fallback, offer expiry, GPS/offline detection, SSE tracking/ETA, support fallback, delivery, and post-delivery location privacy.
- The production script used the deployed Render API and created disposable test accounts plus two test orders. It did not constitute exhaustive load, resilience, or every-edge-case testing.

### AI usage log

AI coding assistants were used as development aids for implementation suggestions, debugging, test planning, documentation review, and interpreting test output. The resulting code and behavior were checked through the project's automated tests and the production E2E script. The developer remains responsible for understanding and explaining the implementation and design decisions.

The production support test passed in deterministic fallback mode, which uses backend data/tools. A live external OpenAI or Gemini provider response was **not** part of the reported production verification.

### Evaluator setup and test accounts

No shared production usernames, passwords, JWTs, API keys, or other credentials are published in this repository. Evaluators can create disposable customer, restaurant, and rider accounts through `POST /api/auth/register` and authenticate through `POST /api/auth/login`. For bulk challenge actors, use `POST /api/eval/actors` only while the challenge evaluation flag is enabled, with the request schema shown in the live OpenAPI documentation. Use newly generated credentials and do not reuse personal or production credentials.

### Final submission checklist

- [x] M1–M7 implementation and the tested scenarios documented above.
- [x] Test database safety guards target only the dedicated local `tomato_live_test` database on port `5433`.
- [x] Swagger / OpenAPI documentation available at `/docs/`.
- [x] `README.md`, `ARCHITECTURE.md`, and `backend/.env.example` are present in the repository.
- [x] Render deployment is live; `/health` reports PostgreSQL and Redis up.
- [x] Production E2E script completed with all reported checks passing.
- [ ] Before submission, independently review the complete Git history and repository settings for accidentally committed secrets; this README does not claim a separate historical secret scan.
- [ ] Keep `ENABLE_EVAL_ENDPOINTS=true` during the challenge evaluation window if the evaluator requires `POST /api/eval/actors`; disable it only after evaluation is complete.
- [ ] Keep the Render service and its required database/cache services available through the competition's required hosting period.
