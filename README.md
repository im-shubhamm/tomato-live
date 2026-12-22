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

[Evaluator checklist](docs/checklist.md) · [Run reports](docs/runs/) · [checkpoint log](docs/progress.md) · [curl reference](docs/api.md) · [deployment and walkthrough](docs/operations.md)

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
  READY --> READY: dispatch_status becomes FAILED on expiry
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

Business transactions take the order lock first, followed by the job, existing offer, rider capacity lock and slot where applicable. New offers and assignments commit with the slot mutation. The capacity lock is the actor row, separate from the position row. Ping upserts the position and queues active-order tracking in one SQL statement. The worker takes order locks with SKIP LOCKED and coalesces pings into the latest location. A status transition flushes queued location updates under its existing order lock. The database enforces at most one pending offer and one assignment per order. The fixed slot count limits combined reservations and occupied orders. The queue alone would leave two workers able to race the final assignment.

Worker claims use eight-second leases and a fresh UUID. Processing locks and rechecks the current lease. Each expiry releases a slot in its transaction, with another due job to try the next rider. After exhausting a round, candidates become eligible again. A crashed lease expires using database time. A delayed accept checks clock_timestamp() after waiting on the order, job, offer and capacity locks. An expired hold can persist until the consumer recovers, but its offer immediately disappears from polling. An accepted offer retries successfully without another assignment. Transient deadlocks and serialization failures retry up to three times. Persistent job errors retry at capped backoff.

## Tracking, support and scaling

Per-order event versions increment in the business transaction. A shared LISTEN connection per API replica wakes order subscribers. One-second catch-up polling covers notification loss. Reconnect with Last-Event-ID. History gaps fall back to a snapshot. Stream heartbeats run every 15 seconds. Slow socket writes end the stream so clients can replay. Delivery returns zero ETA and cancellation returns null. Offline riders keep existing deliveries.

ETA uses 1.3 × haversine route distance at 6 m/s, plus 90 seconds per pickup and 35 per delivery up to the customer's stop. Unknown or stale position yields null. These estimates use a fixed city speed. Batching compares pickup-before-dropoff insertions for two orders, including reservations, with an existing-route detour cap of 20% + 200 m. Ordinary slot allocation remains available. Route updates hold the rider lock. The API exposes only the requesting order's derived ETA.

Support tools read a repeatable-read snapshot. The provider sees a normalized question category and minimal order facts. Only the four parameterless server-bound tools can run. The second model response must validate as the expected intent. The server renders every fact, status and ETA. A 3.5s shared deadline caps the two provider calls. Failure or missing keys uses the same evidence in deterministic mode. Read-only admin delay pages contain 50 active orders and shared reason counts. Aggregation currently scans active orders, a bottleneck for a large ops dashboard.

Delay precedence starts with terminal state, payment and offline rider, then preparation beyond the target, waiting dispatch, pickup and transit. A pending offer gives AWAITING_RIDER. An expired attempt gives OFFER_TIMEOUT. The worker's no-candidate observation gives NO_AVAILABLE_RIDER. Other unobserved dispatch causes give UNKNOWN. Target clocks start at the most recent applicable lifecycle update (paid, restaurant accepted, READY, assigned or picked up). These are operating targets.

Position upserts maintain one row per rider. Idle pings write no event history. Ordered pings require increasing recorded_at and increasing supplied sequence. Server receipt time bounds last_seen_at. At exactly 60 seconds freshness ends. At a five-second cadence, 100 riders generate 20 pings/s and 10,000 generate 2,000 pings/s. The local tests measured the former. See the [observed index plan](docs/spatial-plan.txt). GiST bounds the candidate set before exact distance sorting. Update churn needs autovacuum and index monitoring. Pool limit is 16 per process plus one listener per API replica. At higher write rates, evaluate a Redis GEO candidate cache, while retaining deadline, ownership and slot revalidation in PostgreSQL.

Only tracking history expires automatically after 24 hours. Financial events, idempotency, transitions, attempts, capacity audit and assignments persist for reconciliation. Set a business retention policy and archive them before pruning. Daily order volume of 50,000 averages 0.58 creates/s. Peak demand and spatial skew determine operational capacity.

## Verification results

| Check | Local result |
|---|---|
| Dispatch cutoff | READY with dispatch_status=FAILED, no offers or held slot, admin cancellation. Default 15 minutes. |
| Minimal order | Restaurant ID and total accepted with seeded dropoff. Unpriced items default to 100 minor units each; the response includes the computed total. |
| One-customer burst | 300 concurrent creates, one restaurant, 300 deliveries plus 200 repeated status calls with shared limits enabled. |
| Controlled ping p95, order locked | 97.1 ms before, 5.3 ms after. Sampled lock waits fell from 40/40 to 0/40. |
| Controlled ping p95, unlocked | 5.6 ms before, 5.0 ms after, 40 samples per run. |
| Double assignment mutation | Removing the unique order assignment allowed the second rider and failed the assertion. Restoring it passed. |
| Capacity mutation | Provisioning an extra slot produced two offers for capacity one and failed the assertion. Restoring it passed. |
| Evaluator and saturation | 300 orders per run. The saturation assertion requires exactly 200 assignments with 100 waiting before releases resume. |

The controlled ping experiment deliberately held the order row for about 80 ms. It establishes a lock dependency under contention. The historical evaluator ping p95 of 189 ms also included connection queuing and other requests. Use each revision's evaluator report to compare end-to-end latencies under load. [Before](docs/verification/ping-before.txt) · [After](docs/verification/ping-final.txt) · [Mutation output](docs/verification/mutations.txt)

Run `scripts/verify-release.sh` on a clean HEAD for tests and all eight load scenarios. It writes logs and JSON metrics to `docs/verification/final/<commit>/`, outside the tracked source tree. The Git note attached to the tested commit contains the final output. Retrieve it with `git notes --ref=verification show HEAD`. Fresh databases preserve earlier runs. The simulator uses public HTTP and SSE, five-second rider movement ticks and an independent SQL invariant observer. The burst profile submits all 300 creates concurrently. The normal evaluator spaces 300 submissions over 120 seconds, then measures its drain.

DISPATCH_TIMEOUT_SECONDS defaults to 900. Each READY order stores its deadline. A failed dispatch releases its reservation, records refund review for a paid order and stays visible to operations. For supported pricing shapes, proxy configuration and worker recovery see the [API contract](docs/api.md) and [runbook](docs/operations.md). Public link and external model verification require a deployed service and credentials.
