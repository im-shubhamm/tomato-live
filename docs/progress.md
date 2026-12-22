# Verification log

| Phase | Files | Actual check and outcome | Open verification |
|---|---|---|---|
| 0 | package-lock.json, tsconfig.json, db/ | Empty workspace, no organizer harness. Strict build and lint passed. Homebrew PostgreSQL 14 provided GiST via earthdistance. | Official unlock time and public host unknown. |
| 1 | core.ts, api.ts, orders.ts, tests/core.test.cjs | Repaired reserved SQL identifier and raw JSON media-type capture. Two-replica retest passed 50 concurrent creates, payment replay, denial, late payment and terminal behavior. | Independent public smoke. |
| 2 | riders.ts, worker.ts, db/invariants.sql | Corrected location timestamp parameter cast. Real 30-second lock-wait expiry and reoffer passed. Freshness, simulated abandoned lease, capacity 1/2 and cancellation races passed. 10k-row rollback-only EXPLAIN used position_geo. | Public persistent DB. |
| 3 | tracking.ts, core.test.cjs | Stream on replica two observed writes to replica one through terminal delivery. Simulator recorded ping-to-stream times. | Proxy buffering and internet latency. |
| 4 | support.ts, edges.test.cjs, provider.test.cjs | Both questions exercised across lifecycle. Mock tool-call success, invented output, missing tools and provider outage passed. | Real provider credentials. |
| 5 | scripts/sim.cjs, docs/runs/ | First evaluator run delivered 300/300. Saturation held 200 with 100 waiting and drained all 300. Both recorded zero SQL violations. | First reports predate initial commit. Their HEAD field is unresolved. First evaluator run briefly overlapped the extra edge-test replicas. |
| 6 | surge.ts, tracking.ts, api.ts, bonus.test.cjs | All three bonus flags on. Shared rate recovery, paired delivery and pressure hysteresis entry passed. | Check full evaluator report. |
| 7 | Dockerfile, compose.yaml, render.yaml, .github/workflows/check.yml | Local repository initialized. See README for rehearsal commands and current verification. | Public repository, HTTPS, GitHub Actions run, external provider. |
