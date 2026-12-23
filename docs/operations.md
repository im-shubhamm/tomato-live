# Deployment and operations

## Environment

| Key | Value or default |
|---|---|
| DATABASE_URL | PostgreSQL DSN for the target, including TLS parameters supplied by the host. |
| SPATIAL_ENGINE | postgis by default. earthdistance is a local PG14 alternative. Engine choice persists in migrations. |
| JWT_SECRET | Independent random secret of at least 32 characters. HS256, issuer tomato and audience tomato-api. |
| WEBHOOK_SECRET | Required. Use the organizer's documented fixture only on the isolated evaluation deployment. |
| ENABLE_EVAL | false by default. Set true only for synthetic evaluator provisioning. |
| PORT | 8080 inside the service, 4318 on the local Compose host. |
| RADIUS_M | 5000 meters. |
| ENABLE_BATCHING, ENABLE_SURGE, ENABLE_RATE_LIMIT | false by default. All three accept literal true. |
| MODEL_API_KEY, MODEL_NAME, MODEL_BASE_URL | Optional OpenAI-compatible tool-calling service. Default model gpt-4o-mini, default base https://api.openai.com/v1. |
| PREP_TARGET_SECONDS, DISPATCH_TARGET_SECONDS, DELIVERY_TARGET_SECONDS | 1200, 120 and 1800 seconds. |
| ADMIN_BOOTSTRAP | Supplied only to a trusted CLI invocation to mint a 24-hour admin token. |
| REHEARSAL_PORT, FRESH_DB | Integration pair starts on 4321 and 4322. Fresh databases require CREATEDB. |
| STREAMS, SEED, BURST, FAULTS, RUN_NAME | Simulator defaults to 8 streams, seed 71, paced submissions, normal operation and profile-named report. |

Use a dedicated migration role that can enable PostGIS and create application objects. Limit the runtime role to application DML, sequence usage and schema access when splitting credentials. Each combined replica uses up to 17 connections. Reserve capacity for migrations, monitoring and recovery.

## Publish and verify

The workspace began empty. Organizer unlock evidence, GitHub destination and a hosting account were not supplied. Before publication obtain the official unlock time, choose the authorized GitHub owner, and run from this clone with a signed-in GitHub CLI. Inspect staged files and history for secrets before pushing. Local secrets are excluded by .gitignore and .dockerignore.

```sh
git status --short
git ls-files
git log --all --stat
gitleaks git . --redact
gh repo create "$GITHUB_OWNER/tomato-live" --public --source=. --remote=origin --push
gh api "repos/$GITHUB_OWNER/tomato-live" --jq '{created_at,visibility,html_url}'
curl -fsS "https://api.github.com/repos/$GITHUB_OWNER/tomato-live" | jq '{created_at,private,html_url}'
```

Compare created_at with the actual unlock evidence. Connect the authorized repository as a Render Blueprint using render.yaml. The evaluation manifest uses a free web service and free PostgreSQL and migrates at startup. The service sleeps after 15 idle minutes and the free database expires after 30 days. Use a Hobby workspace without a payment method or billable overages. Supply its webhook secret via Render, use an independent generated JWT secret, enable evaluator provisioning for the isolated deployment and enable verified flags. Check provider credentials and model availability before claiming real AI support. Render documents the Blueprint connection flow and PostgreSQL extension support. [Blueprint setup](https://render.com/docs/infrastructure-as-code) · [PostgreSQL extensions](https://render.com/docs/postgresql-extensions)

Use the real assigned HTTPS URL for BASE_URL. The following reads WEBHOOK_SECRET from the environment. Set ADMIN_TOKEN for admin verification if desired. Run from outside the service. The demo provisions fresh users and expects an isolated neighborhood with no competing pre-existing riders.

```sh
curl -fsS "$BASE_URL/health/ready"
curl -fsS "$BASE_URL/docs"
curl -fsS "$BASE_URL/openapi.json" | jq '.paths|keys'
SHOW_TIMEOUT=true node scripts/demo.cjs
node scripts/real-model.cjs
```

Proxy response buffering must be disabled for text/event-stream. Configure an idle timeout above the 15-second heartbeat. Smoke-test from a separate network. The local loopback smoke proves container behavior. Public TLS, proxy buffering and external model operation remain open.

## Monitoring, backup and recovery

Admin metrics report heartbeat count, overdue queue lag, stale positions, held slots, hourly offer p95 and repeated job failures. Process-local counters cover active streams, webhook rejects and configured-model fallbacks. Admin zones reports cell pressure, free supply and decision. Cells use 0.01-degree grid squares. Pressure uses recent READY demand divided by at least one free slot, 50% smoothing, and separate hot-entry and exit thresholds of 1.25 and 0.8. Overdue jobs retain age priority with a bounded 400 ms zone boost. No-rider retries shorten in a hot zone. Equal-distance candidates can use occupied or reserved load to break ties.

Rate limits use atomic per-minute PostgreSQL counters shared across replicas. Support allows 20 per actor, other metered contract routes allow 6,000 per actor and endpoint. Enabled evaluator bootstrap and the signed webhook bypass the limiter. Webhook verification, replay protection, provisioning gate and rider ownership checks still apply. Anonymous metered endpoints use Express req.ip. Configure TRUSTED_PROXY_CIDRS with the verified immediate ingress addresses for the target. Only hop zero can be trusted and only the rightmost address appended by that ingress is accepted. Direct peers outside the allowlist cannot influence their bucket with forwarded headers. An empty allowlist uses the socket peer. Confirm the host appends or overwrites the client address in that position before deployment. The Blueprint requests the value at setup. Render describes its forwarding chain in its [ingress documentation](https://render.com/articles/how-render-handles-ddos-attacks).

DISPATCH_TIMEOUT_SECONDS defaults to 900 and supports 1–604800. READY snapshots an absolute database deadline, so changing the setting affects subsequent READY orders. Migration 004 backfills active unassigned orders from ready_at. Missed deadlines are processed after worker recovery. Migration 005 converts legacy DISPATCH_FAILED order and history rows to READY with dispatch_status=FAILED and updates replay events. Admins can cancel the READY order.

Inspect and requeue a repeatedly failing job after correcting its cause. Keep the fence and retry within a single guarded update. Expired leases are recoverable automatically.

```sh
psql "$DATABASE_URL" -c "SELECT order_id,reason,failures,run_at FROM jobs WHERE failures>0 ORDER BY failures DESC"
psql "$DATABASE_URL" -v order_id="$ORDER_ID" <<'SQL'
UPDATE jobs SET run_at=clock_timestamp(),token=NULL WHERE order_id=:'order_id' AND failures>0 AND token IS NULL;
SQL
psql "$DATABASE_URL" -f db/invariants.sql
pg_dump -Fc --no-owner "$DATABASE_URL" -f /private/tmp/tomato-backup.dump
# RESTORE_URL must name an empty recovery database with PostGIS available.
pg_restore --exit-on-error --no-owner -d "$RESTORE_URL" /private/tmp/tomato-backup.dump
psql "$RESTORE_URL" -f db/invariants.sql
```

Each schema migration is versioned and applied under one advisory-locked transaction. Failed migrations roll back. For an incompatible deployed change, stop writers, restore the pre-change backup into a new database, validate counts and invariants, then switch the previous image to the restored DSN. Reconcile writes after the backup before cutover. Test restore on a separate database and store backups in restricted storage. Local Compose stop preserves the named volume.

## Four-minute walkthrough

| Time | Action | Evidence |
|---|---|---|
| 0:00–0:50 | Run the short delivery demo. Show snapshot, assignment, moving ETA and terminal event. | scripts/demo.cjs, docs/docker-smoke.jsonl, src/tracking.ts |
| 0:50–1:40 | Show the two workers in Compose, 50 same-key creates, competing accepts and the capacity audit query. | tests/core.test.cjs, tests/edges.test.cjs, db/invariants.sql |
| 1:40–2:30 | Start SHOW_TIMEOUT=true demo. During the 30-second wait show support classifications, admin delay evidence and worker lease. Show the losing offer and the replacement. | src/support.ts, src/worker.ts, src/riders.ts |
| 2:30–3:20 | Run the bonus test. Show two offers, pickup-before-dropoff stop sequence and two deliveries. | tests/bonus.test.cjs, src/tracking.ts, db/002.sql |
| 3:20–4:00 | Compare 120-second counts with drained counts and the 200-slot saturation ceiling. State the local setup and open external verification. | docs/runs/, README.md |

The local restore rehearsal can be repeated with `scripts/restore-check.sh`. It creates a new recovery database and leaves both source and restored data available for inspection.

## Targeted verification commands

```sh
FRESH_DB=true REHEARSAL_MODE=api node --env-file=.env scripts/rehearse.cjs --test tests/recovery.test.cjs
FRESH_DB=true ENABLE_BATCHING=true node --env-file=.env scripts/rehearse.cjs --test --test-name-pattern='compatible|opposite-side' tests/bonus.test.cjs
FRESH_DB=true ENABLE_SURGE=true node --env-file=.env scripts/rehearse.cjs --test --test-name-pattern='hot zone' tests/bonus.test.cjs
FRESH_DB=true ENABLE_RATE_LIMIT=true node --env-file=.env scripts/rehearse.cjs --test --test-name-pattern='shared limits' tests/bonus.test.cjs
FRESH_DB=true ENABLE_SURGE=true RUN_NAME=hotspot-surge node --env-file=.env scripts/rehearse.cjs scripts/sim.cjs saturation
scripts/postgis-plan.sh
node scripts/scan.cjs
```

The recovery test starts two HTTP replicas with no consumers. It commits READY, verifies the durable pending job, injects a superseded worker token, proves its business transaction has no effect, starts a worker and waits for the lease to expire and the order to deliver. The SQL invariant suite also replays assignment interval boundaries and per-rider slot audit deltas.


## Mumbai EC2 deployment

The public deployment runs Ubuntu on one x86-64 t3.small. Caddy terminates HTTPS, PostgreSQL has no published port, and Express trusts only the proxy address on the ingress network. The API and dispatch worker run as separate processes. The Compose overlay builds PostgreSQL 16 with its packaged PostGIS extension on the host architecture. The native ARM64 build also passed the core and bonus suites locally.

Set PUBLIC_HOST and the existing application variables in a private .env file, then start the stack with `docker compose -f compose.yaml -f compose.host.yaml up -d --build`. Allow public TCP 80 and 443, and restrict SSH to the operator's IP. The current free DNS hostname embeds the VM's public IPv4 address. If the address changes after a stop/start, update PUBLIC_HOST and the published links. Running the instance, EBS and public IPv4 consume eligible AWS credits.
