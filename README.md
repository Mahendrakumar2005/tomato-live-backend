# Tomato Live

Order dispatch and real-time delivery tracking backend.
Node.js, Express, PostgreSQL, Redis. BullMQ, Socket.IO and the React app arrive in later phases.

## Run locally

You need Node.js 22 or newer and Docker.

```bash
docker compose up -d
cd backend
npm install
cp .env.example .env      # then set JWT_SECRET
npm test                  # wipes and rebuilds the _test database
npm run dev               # http://localhost:4000  (docs at /docs)
```

To create an admin: `ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=a-long-password npm run create-admin`

## Environment variables

See `backend/.env.example`.

## Evaluation actors

With `ENABLE_EVAL_ENDPOINTS=true`:

```bash
curl -X POST http://localhost:4000/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":10,"restaurants":5,"customers":10,"near":{"lat":30.9,"lng":75.8},"rider_capacity":2}'
```

## Feature status

| Requirement | Status |
|---|---|
| M1 Authentication and roles | Done |
| M2 Order state machine, idempotency | Schema only |
| M3 Rider location | Not started |
| M4 Dispatch | Schema constraints only |
| M5 Live tracking | Not started |
| M6 Payment webhook | Not started |
| M7 AI support | Not started |
| Frontend | Not started |
| Deployment | Not started |

## Testing

15 tests pass against real PostgreSQL 16 and Redis 7 (auth, roles, evaluation actors,
health, docs, database safety constraints).

## AI usage log

| Date | Tool | Used for |
|---|---|---|
| 2026-12-24 | Claude | Phase 1: architecture, schema, authentication, evaluation actors, tests |
