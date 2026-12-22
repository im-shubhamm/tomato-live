# Tomato Live

A PostgreSQL-backed food delivery API. Restaurants mark paid orders READY, workers reserve a nearby rider's slot, and riders have 30 seconds to accept. Customers can watch the delivery over SSE.

**Local Compose API** [health](http://127.0.0.1:4318/health/ready) · [interactive API](http://127.0.0.1:4318/docs) · [OpenAPI](docs/openapi.json). Public API and GitHub publication are pending. The local walkthrough creates synthetic actors and delivers an order.

```sh
npm ci
scripts/compose.sh up -d --build
node --env-file=.env.compose scripts/demo.cjs
SHOW_TIMEOUT=true node --env-file=.env.compose scripts/demo.cjs
```

The wrapper generates a private local environment on first use. It enables evaluator provisioning on loopback and keeps the database on a named volume. Use Node 22 or newer for the demo. The container image runs Node 22 as a non-root user.

```mermaid
flowchart LR
  Customers -->|JWT and SSE| API
  Restaurants -->|paid order status| API
  Riders -->|ping and accept| API
  Payments -->|signed raw body| API
  API -->|transactions| PG[(PostgreSQL + PostGIS)]
  Worker -->|claim leases and reserve slots| PG
  PG -->|notify and durable replay| API
  API -->|scoped evidence| Model[Optional model]
```

## Run and verify

With Homebrew PostgreSQL 14 and Node installed, the following uses an isolated Unix-socket cluster. The cluster script creates a private .env on first use. FRESH_DB creates a separate database and preserves it for inspection.

```sh
scripts/local-db.sh
npm ci && npm run lint && npm run build
node --env-file=.env dist/main.js migrate
node --env-file=.env dist/main.js combined
# Other terminal, using different HTTP ports and two separate replicas
FRESH_DB=true node --env-file=.env scripts/rehearse.cjs
FRESH_DB=true node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs fast
FRESH_DB=true node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs default
FRESH_DB=true node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs eval
FRESH_DB=true node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs saturation
FRESH_DB=true FAULTS=true node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs fast
FRESH_DB=true ENABLE_BATCHING=true ENABLE_SURGE=true ENABLE_RATE_LIMIT=true node --env-file=.env scripts/rehearse.cjs --test tests/bonus.test.cjs
FRESH_DB=true ENABLE_BATCHING=true ENABLE_SURGE=true ENABLE_RATE_LIMIT=true RUN_NAME=eval-bonuses node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs eval
```

For the same integration suite in Docker, use the running database. Shell-expanded paths refer to the clone.

```sh
scripts/compose.sh run --rm --no-deps -e FRESH_DB=true -v "$PWD/tests:/app/tests:ro" -v "$PWD/scripts:/app/scripts:ro" --entrypoint node api scripts/rehearse.cjs
scripts/compose.sh exec -T db psql -U tomato -d tomato < db/invariants.sql
```

## Evaluator checklist

| Area | Implementation | Local evidence | External verification |
|---|---|---|---|
| M1 JWT and provisioning | src/core.ts, src/api.ts | 300 customers, own-resource denials, admin operations | Pending |
| M2 orders and idempotency | src/orders.ts | 50 concurrent requests return the original 201 body, cancellation and terminal cleanup | Pending |
| M3 locations | src/riders.ts, db/postgis.sql | Stale/future/out-of-order pings, 10,000 seeded locations and GiST plan | Pending |
| M4 dispatch | src/worker.ts, src/riders.ts | Two-worker contention, 30s expiry, losing/winning accepts, capacities 1 and 2 | Pending |
| M5 tracking | src/tracking.ts | Cross-replica snapshot, location, ETA and terminal stream, replay tests | Public proxy pending |
| M6 payments | src/orders.ts | Raw bytes, timestamps, replay race, amount mismatch, late payment | Pending |
| M7 support | src/support.ts | Deterministic and mocked tool-calling modes, fabricated output, missing tools, outage | Real provider pending |
| G1 simulation | scripts/sim.cjs | 300 over 120s with drain, saturation, raw percentile reports | Pending |
| G2 invariants | db/invariants.sql, tests/ | Slot audit, constraint and lifecycle checks throughout runs | Pending |
| Batching | src/tracking.ts | Two distinct offers and two deliveries, route test | Pending |
| Surge | src/surge.ts | Backlog with zero free slots enters hot state | Pending |
| Rate limiting | src/api.ts | Shared limit across two replicas, actor isolation and recovery | Pending |

[Run reports](docs/runs/) · [checkpoint log](docs/progress.md) · [curl reference](docs/api.md) · [deployment and walkthrough](docs/operations.md)

## State and access

| Operation | Principal and condition |
|---|---|
| Create PLACED / UNPAID | Customer. Idempotency-Key required per customer. |
| Mark PAID | Signed webhook with exact total. |
| PLACED → ACCEPTED → READY | Owning restaurant or admin. Acceptance requires payment. |
| Reserve and assign | Worker creates offer. Only its rider can accept. Status stays READY. |
| READY → PICKED_UP → DELIVERED | Assigned rider. Delivery releases its slot. |
| CANCELLED | Customer from PLACED. Restaurant/admin from PLACED, ACCEPTED or READY. Paid cancellation and late payment set refund_review. |
| Read order | Customer, restaurant, assigned rider or admin. Customer/admin only for SSE and support. |

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: paid
  ACCEPTED --> READY
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  READY --> CANCELLED
```

## Dispatch and failure recovery

```mermaid
sequenceDiagram
  Restaurant->>API: READY
  API->>DB: commit status, history, event, job
  Worker->>DB: claim due jobs with SKIP LOCKED, commit lease
  Worker->>DB: lock order, validate fence, reserve slot and offer
  Rider->>API: explicit accept
  API->>DB: guarded conversion, assignment, event, close job
  DB-->>API: committed notification
  API-->>Customer: assigned event
```

Creation acquires the unique customer/key row before creating the order. Equivalent normalized price aliases hash identically. The first validated response persists. A conflicting hash receives 409. The mock trusts submitted price in minor units. A production catalog should resolve prices from restaurant item IDs.

Business transactions take the order lock first, followed by the job, existing offer, rider capacity lock and slot where applicable. New offers and assignments commit with the slot mutation. The capacity lock is the actor row, separate from the position row. Ping locks active orders by UUID before updating position. The database enforces at most one pending offer and one assignment per order. The fixed slot count limits combined reservations and occupied orders. The queue alone would leave two workers able to race the final assignment.

Worker claims use eight-second leases and a fresh UUID. Processing locks and rechecks the current lease. Each expiry releases a slot in its transaction, with another due job to try the next rider. After exhausting a round, candidates become eligible again. A crashed lease expires using database time. A delayed accept checks clock_timestamp() after waiting on the order, job, offer and capacity locks. An expired hold can persist until the consumer recovers, but its offer immediately disappears from polling. An accepted offer retries successfully without another assignment. Transient deadlocks and serialization failures retry up to three times. Persistent job errors retry at capped backoff.

## Tracking, support and scaling

Per-order event versions increment in the business transaction. A shared LISTEN connection per API replica wakes order subscribers. One-second catch-up polling covers notification loss. Reconnect with Last-Event-ID. History gaps fall back to a snapshot. Stream heartbeats run every 15 seconds. Slow socket writes end the stream so clients can replay. Delivery returns zero ETA and cancellation returns null. Offline riders keep existing deliveries.

ETA uses 1.3 × haversine route distance at 6 m/s, plus 90 seconds per pickup and 35 per delivery up to the customer's stop. Unknown or stale position yields null. These estimates use a fixed city speed. Batching compares pickup-before-dropoff insertions for two orders, including reservations, with an existing-route detour cap of 20% + 200 m. Ordinary slot allocation remains available. Route updates hold the rider lock. The API exposes only the requesting order's derived ETA.

Support tools read a repeatable-read snapshot. The provider sees a normalized question category and minimal order facts. Only the four parameterless server-bound tools can run. The second model response must validate as the expected intent. The server renders every fact, status and ETA. A 3.5s shared deadline caps the two provider calls. Failure or missing keys uses the same evidence in deterministic mode. Read-only admin delay pages contain 50 active orders and shared reason counts. Aggregation currently scans active orders, a bottleneck for a large ops dashboard.

Delay precedence starts with terminal state, payment and offline rider, then preparation beyond the target, waiting dispatch, pickup and transit. A pending offer gives AWAITING_RIDER. An expired attempt gives OFFER_TIMEOUT. The worker's no-candidate observation gives NO_AVAILABLE_RIDER. Other unobserved dispatch causes give UNKNOWN. Target clocks start at the most recent applicable lifecycle update (paid, restaurant accepted, READY, assigned or picked up). These are operating targets.

Position upserts maintain one row per rider. Idle pings write no event history. Ordered pings require increasing recorded_at and increasing supplied sequence. Server receipt time bounds last_seen_at. At exactly 60 seconds freshness ends. At a five-second cadence, 100 riders generate 20 pings/s and 10,000 generate 2,000 pings/s. The local tests measured the former. See the [observed index plan](docs/spatial-plan.txt). GiST bounds the candidate set before exact distance sorting. Update churn needs autovacuum and index monitoring. Pool limit is 16 per process plus one listener per API replica. At higher write rates, evaluate a Redis GEO candidate cache, while retaining deadline, ownership and slot revalidation in PostgreSQL.

Only tracking history expires automatically after 24 hours. Financial events, idempotency, transitions, attempts, capacity audit and assignments persist for reconciliation. Set a business retention policy and archive them before pruning. Daily order volume of 50,000 averages 0.58 creates/s. Peak demand and spatial skew determine operational capacity.

## Measured results

Seed 71, synthetic coordinates near Bengaluru, native PostgreSQL 14, 100 riders and two slots each. Rider movement advances 85% of the remaining distance on each five-second tick. A simulated pickup or delivery can complete on that tick. Rider polling adds 220–400 ms of jitter. The simulator polls all riders independently, so poll requests dominate the API sample. Its service calls use HTTP and SSE. A separate observer reads PostgreSQL for reporting and invariant checks.

| Local run | At submission boundary | After drain | p95 first offer | p95 acceptance | p95 ping to SSE |
|---|---|---|---:|---:|---:|
| Evaluator baseline | 268 delivered, 32 in progress | 300/300, 15.36 s drain | 146 ms | 430 ms | 4 ms, n=24 |
| Evaluator, all bonuses | 267 delivered, 33 in progress | 300/300, 16.00 s drain | 163 ms | 464 ms | 6 ms, n=24 |
| Saturation, releases held | 200 assigned, 100 waiting | 300/300 | 10.19 s including capacity wait | 10.39 s | 137 ms, n=16 |
| Fault injection | 5 accepted at 1.02 s | 8/8, one timeout, one accepted-offer retry | 171 ms | 30.43 s | 51 ms, n=22 |

Every listed run recorded zero invariant violations and zero unexpected API failures. Saturation queueing explains the long offer tail while slots were held. The all-bonus run reported p95 ping request latency of 357 ms while Docker image work also ran on the same machine. Ping-to-SSE measures receipt at the subscriber after recorded ping receipt, using one host clock. It excludes client-side queuing before that receipt. The initial baseline briefly shared its database with a later edge-test run and recorded four heartbeats at finish. The all-bonus run used a fresh database with two workers. These results do not establish a surge speedup. The machine-readable files include sample sizes and the full latency distributions.

The API trusts mock pricing and uses a fixed-speed ETA with bounded smoothing of repeated observations (20% of prior deviation, capped at 30 seconds). The model adapter was exercised against a local mock. A live provider, public deployment, public proxy measurement and repository unlock eligibility require external verification.

The default profile delivered 200/200 in 74.96 seconds. With the same seed and no releases, surge and baseline each reached the 200-slot ceiling. Their p95 READY-to-first-offer times including capacity wait were 9.76 s and 10.19 s. This single pair includes different machine activity. The PostGIS build, readiness, backup restore and local API passed separately. [PostGIS plan](docs/spatial-plan-postgis.txt) · [integration output](docs/postgis-tests.tap) · [bonus output](docs/postgis-bonuses.tap)

The final isolated two-worker baseline delivered 269 orders by 120 seconds and all 300 by 134.96 seconds. P95 first offer was 135 ms, explicit acceptance 450 ms, and ping-to-SSE 22 ms across 24 events. The observer recorded zero invariant violations. [Final baseline](docs/runs/baseline-isolated-0e491319.json)
