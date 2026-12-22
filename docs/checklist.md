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
