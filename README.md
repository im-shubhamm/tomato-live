# Tomato Live

A PostgreSQL-backed food delivery API. Restaurants mark paid orders READY, workers reserve a nearby rider's slot, and riders have 30 seconds to accept. Customers can watch the delivery over SSE.

**AWS Mumbai** · [Live URL](https://13-126-33-229.sslip.io) · [API docs (/docs)](https://13-126-33-229.sslip.io/docs) · [Readiness](https://13-126-33-229.sslip.io/health/ready)

| Live AWS workload | Delivered | READY to offer p95 | Location ping p95 | Ping to SSE p95 | Errors / 429s / invariant violations |
|---|---:|---:|---:|---:|---:|
| 300 orders over 120 s | 300/300 | 182 ms | 192 ms | 212 ms | 0 / 0 / 0 |
| Burst repeat 1 | 300/300 | 87,466 ms | 1,490 ms | 564 ms | 0 / 0 / 0 |
| Burst repeat 2 | 300/300 | 12,454 ms | 1,126 ms | 2,508 ms | 0 / 0 / 0 |
| Burst repeat 3 | 300/300 | 12,004 ms | 1,140 ms | 1,597 ms | 0 / 0 / 0 |

The paced run used 100 riders and seed 71 on application commit `e645c64`. It delivered 269 orders by the two-minute boundary and all 300 by 140.2 s. Each burst used one customer, one restaurant, 100 riders per fixture, and 200 extra status calls. [Paced run](docs/verification/e645c64-ec2.json) · [Three burst reports](docs/verification/ec2-burst-repeats.json) · [Final-commit verification](https://github.com/im-shubhamm/tomato-live/releases/tag/ec2-final-checks)

- **Double assignment.** A unique assignment per order and one pending offer per order are database constraints. The accept transaction locks the order and rider capacity row, then converts the reserved slot into an occupied slot. Competing accepts cannot claim the same order or exceed the rider’s slot count.
- **Late accept.** The server checks the database clock after acquiring the locks. At or after the 30-second deadline, an unaccepted offer returns HTTP 409. The worker releases the reservation and attempts the next eligible rider.
- **Location scaling.** Each ping upserts one indexed rider position and queues tracking updates in one SQL statement. The worker coalesces updates, PostGIS filters nearby riders, and positions older than 60 seconds become ineligible. The API and dispatcher run in separate containers with separate connection pools.

The public HTTPS endpoint recovered automatically following an in-place EC2 reboot. Both support questions returned HTTP 200 with PLACED and PAYMENT_PENDING when the test provider refused connections (99 and 64 ms), and when it stalled (3.66 and 3.58 s). The API was restored to its normal keyless configuration.

**Verification limits.** Real-provider tool calling and the organizer’s unlock timestamp are unverified. The first historical burst recorded 299 create responses and 299 paid orders for its customer. One fetch failed before a response was recorded. The proxy logged eight canceled tracking streams at teardown. Neither application nor database logs identified the transport cause, and the original client captured no nested error code.

## Local walkthrough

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

Position upserts maintain one row per rider. Idle pings write no event history. Ordered pings require increasing recorded_at and increasing supplied sequence. Server receipt time bounds last_seen_at. At exactly 60 seconds freshness ends. At a five-second cadence, 100 riders generate 20 pings/s and 10,000 generate 2,000 pings/s. The local tests measured the former. See the [observed index plan](docs/spatial-plan.txt). GiST bounds the candidate set before exact distance sorting. Update churn needs autovacuum and index monitoring. Each process has a general pool capped at 12 connections and a separate dispatch pool capped at eight. Each API replica also uses one tracking listener. The EC2 deployment runs HTTP and dispatch in separate containers. A location ping uses one SQL statement to upsert the position and enqueue tracking updates. An offer poll uses one SELECT. Both also participate in a shared rate-counter upsert that groups arrivals over five milliseconds. At higher write rates, evaluate a Redis GEO candidate cache, while retaining deadline, ownership and slot revalidation in PostgreSQL.

Only tracking history expires automatically after 24 hours. Financial events, idempotency, transitions, attempts, capacity audit and assignments persist for reconciliation. Set a business retention policy and archive them before pruning. Daily order volume of 50,000 averages 0.58 creates/s. Peak demand and spatial skew determine operational capacity.

## Verification results

All eight local profiles ran on application commit `e645c64` with two workers. Latencies are p95 in milliseconds. [Local run output](docs/verification/e645c64-local.json)

| Profile | Delivered | Location ping | READY to first offer | READY to accept | Ping to SSE (samples) |
|---|---:|---:|---:|---:|---:|
| fast | 8/8 | 23.8 | 128.4 | 408.1 | 120.0 (24) |
| default | 200/200 | 58.9 | 146.1 | 434.1 | 139.0 (24) |
| eval | 300/300 | 51.3 | 134.9 | 436.2 | 110.0 (24) |
| saturation | 300/300 | 92.4 | 9960.5 | 10125.3 | 212.0 (20) |
| bonuses-eval | 300/300 | 11.3 | 127.5 | 418.7 | 77.0 (24) |
| hotspot-surge | 300/300 | 66.0 | 9765.8 | 9965.3 | 323.0 (24) |
| faults | 8/8 | 15.4 | 135.7 | 30453.0 | 64.0 (22) |
| single-burst | 300/300 | 132.5 | 9352.2 | 9511.7 | 174.0 (16) |

One EC2 SSE connection stayed open for 600.145 seconds with HTTP 200 and 40 heartbeats. On EC2 the public delivery and timeout/reoffer demos reached DELIVERED. Live batching, surge and support rate-limit checks passed (3/3). Forged and stale webhook fixtures each returned HTTP 401. The first additional all-at-once burst stopped after one client fetch error, with 299 orders submitted and no 429s. The repeat in a separate synthetic neighborhood delivered all 300 and processed all 200 extra status calls with zero 429s. [Live check output](docs/verification/e645c64-ec2-checks.json)

The separate lock experiment measured location ping p95 of 5.0 ms with the order locked and 3.0 ms unlocked (40 samples each). The observer saw 0 lock waits in the locked case.

With rate limiting enabled, one restaurant accepted and marked READY all 300 orders from one customer. Its 200 extra READY requests received the expected 409 transition conflicts. All 300 orders were delivered and the run recorded zero HTTP 429 responses. Shared per-minute budgets are 6,000 per actor and contract endpoint, and 20 for support. Enabled evaluator bootstrap and signed payment webhooks bypass the limiter.

Native ARM64 PostGIS passed 18 integration tests and four bonus tests. Deadline, recovery, proxy and mutation checks also passed. Run `scripts/verify-release.sh` to reproduce the suite.

DISPATCH_TIMEOUT_SECONDS defaults to 900. Each READY order stores its deadline. A failed dispatch releases its reservation, records refund review for a paid order and stays visible to operations. For supported pricing shapes, proxy configuration and worker recovery see the [API contract](docs/api.md) and [runbook](docs/operations.md). Both live support questions used deterministic mode. External model access is unverified.

## Render history

The final Render repeat stopped early with response parsing errors. Its latency percentiles cover only the completed samples. [Render repeat output](docs/verification/e645c64-render.json)

The baseline Render evaluation ran on commit `6742360` with one free worker. At the final sample (314.136 seconds), six orders were waiting and 26 were in progress. The harness exited 1 for incomplete delivery. Across 14,976 HTTP responses, API p95 was 3728.5 ms with zero 429s, recorded request failures or observed invariant violations. [Live run output](docs/verification/6742360-live-eval.json)
