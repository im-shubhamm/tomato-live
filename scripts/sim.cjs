const fs = require("node:fs"),
  { performance } = require("node:perf_hooks"),
  { randomUUID } = require("node:crypto"),
  { Pool } = require("pg");
const {
  base,
  actors,
  ping,
  offers,
  accept,
  ready,
  request,
  status,
  sleep,
} = require("./client.cjs");
const profile = process.argv[2] || "default",
  configs = {
    fast: [8, 4, 1],
    default: [200, 100, 60],
    eval: [300, 100, 120],
    saturation: [300, 100, 0],
  };
if (!configs[profile]) throw Error("Use fast, default, eval or saturation");
const [count, nr, seconds] = configs[profile];
const period = process.env.BURST === "true" ? 0 : seconds;
const seed = Number(process.env.SEED || 71);
let state = seed;
const rand = () => (state = (1664525 * state + 1013904223) >>> 0) / 4294967296;
const near = { lat: 12.9716, lng: 77.5946 };
const db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
let stop = false,
  release = profile !== "saturation";
const failures = [],
  ids = [],
  found = new Map(),
  records = [],
  streams = [],
  latencies = [],
  endpoints = {},
  lag = [],
  util = [],
  sse = [],
  violations = [];
let responses429 = 0;
const original = fetch;
global.fetch = async (...args) => {
  const t = performance.now();
  const r = await original(...args);
  if (r.status === 429) responses429++;
  const ms = performance.now() - t;
  latencies.push(ms);
  const endpoint = new URL(String(args[0])).pathname.replace(
    /[0-9a-f]{8}-[0-9a-f-]{27}/gi,
    ":id",
  );
  (endpoints[endpoint] ??= []).push(ms);
  return r;
};
const pct = (values) => {
  const a = values
    .filter((v) => v !== null)
    .map(Number)
    .sort((a, b) => a - b);
  return {
    n: a.length,
    ...Object.fromEntries(
      [50, 95, 99].map((p) => [
        "p" + p,
        a.length
          ? a[Math.min(a.length - 1, Math.ceil((a.length * p) / 100) - 1)]
          : null,
      ]),
    ),
  };
};
const faults = process.env.FAULTS === "true",
  ignored = new Set();
let retries = 0;
const safely = (e) => {
  failures.push(e.message);
  stop = true;
};
const walk = (from, to) => ({
  lat: from.lat + (to.lat - from.lat) * 0.85,
  lng: from.lng + (to.lng - from.lng) * 0.85,
});
async function observe(id, c) {
  const ctrl = new AbortController();
  streams.push(ctrl);
  try {
    const r = await fetch(base + "/api/orders/" + id + "/track", {
      headers: { Authorization: "Bearer " + c.token },
      signal: ctrl.signal,
    });
    let buffer = "";
    for await (const chunk of r.body) {
      buffer += Buffer.from(chunk).toString();
      let n;
      while ((n = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, n);
        buffer = buffer.slice(n + 2);
        if (frame.includes("event: location")) {
          const data = JSON.parse(frame.split("\ndata: ")[1]);
          sse.push(Date.now() - Date.parse(data.latest_location.last_seen_at));
        }
      }
    }
  } catch (e) {
    if (!ctrl.signal.aborted) safely(e);
  }
}
function revision() {
  const r = require("child_process").spawnSync(
    "git",
    ["rev-parse", "--verify", "HEAD"],
    { encoding: "utf8" },
  );
  return r.status === 0 ? r.stdout.trim() : null;
}
async function main() {
  const {
    customers,
    riders,
    restaurants: [k],
  } = await actors(
    nr,
    process.env.SINGLE_CUSTOMER === "true" ? 1 : count,
    near,
    2,
  );
  let extraStatusCalls = 0;
  const start = Date.now();
  async function rider(r, i) {
    let pos = { lat: near.lat + i * 0.000015, lng: near.lng + i * 0.00001 };
    const carrying = [];
    let nextPing = 0;
    while (!stop) {
      if (Date.now() >= nextPing) {
        nextPing = Date.now() + 5000;
        if (
          faults &&
          i === 0 &&
          Date.now() - start > 5000 &&
          Date.now() - start < 68000
        ) {
          await sleep(250);
          continue;
        }
        if (carrying.length) {
          const trip = carrying[0];
          pos = walk(pos, trip.stage === "pickup" ? near : trip.drop);
          await ping(r, pos);
          if (release) {
            if (trip.stage === "pickup") {
              await status(trip, r, "PICKED_UP");
              trip.stage = "drop";
            } else {
              await status(trip, r, "DELIVERED");
              trip.done = true;
              carrying.shift();
            }
          }
        } else await ping(r, pos);
      }
      for (const f of await offers(r)) {
        const trip = found.get(f.order_id);
        if (!trip) continue;
        if (faults && (ignored.has(f.offer_id) || !ignored.size)) {
          ignored.add(f.offer_id);
          continue;
        }
        await accept(r, f);
        if (faults && i % 5 === 0) {
          await accept(r, f);
          retries++;
        }
        trip.stage = "pickup";
        carrying.push(trip);
      }
      await sleep(220 + rand() * 180);
    }
  }
  const loops = riders.map((r, i) => rider(r, i).catch(safely));
  async function metrics() {
    const r = (
      await db.query(
        `SELECT count(*) FILTER(WHERE o.payment_status='PAID')::int AS paid,count(o.ready_at)::int AS ready,count(f.created_at)::int AS offered,count(a.order_id)::int AS accepted,count(*) FILTER(WHERE o.status='DELIVERED')::int AS delivered,count(*) FILTER(WHERE o.status='CANCELLED')::int AS cancelled,count(*) FILTER(WHERE o.status='READY' AND o.dispatch_status IS NULL AND a.order_id IS NULL)::int AS waiting,count(*) FILTER(WHERE a.released_at IS NULL AND a.order_id IS NOT NULL)::int AS in_progress,coalesce(sum(f.expired),0)::int AS timed_out FROM orders o LEFT JOIN assignments a ON a.order_id=o.id LEFT JOIN LATERAL(SELECT min(created_at) AS created_at,count(*) FILTER(WHERE state='EXPIRED') AS expired FROM offers WHERE order_id=o.id)f ON true WHERE o.customer_id=ANY($1)`,
        [customers.map((c) => c.id)],
      )
    ).rows[0];
    return {
      ...r,
      submitted: ids.length,
      failed: failures.length,
      elapsed_s: (Date.now() - start) / 1000,
    };
  }
  const monitor = (async () => {
    while (!stop) {
      const issues = await db.query(
        fs.readFileSync("db/invariants.sql", "utf8"),
      );
      if (issues.rowCount) {
        violations.push(...issues.rows);
        throw Error("invariant violation");
      }
      const m = (
        await db.query(
          "SELECT (SELECT greatest(0,extract(epoch FROM now()-min(run_at))*1000) FROM jobs) AS lag,(SELECT count(*)::int FROM slots WHERE rider_id=ANY($1) AND num_nonnulls(order_id,offer_id)>0) AS held",
          [riders.map((r) => r.id)],
        )
      ).rows[0];
      lag.push(m.lag);
      util.push(m.held);
      await sleep(1000);
    }
  })().catch(safely);
  const boundary = (async () => {
    await sleep(period * 1000);
    return metrics();
  })();
  const tasks = [];
  for (let i = 0; i < count && !stop; i++) {
    const due = start + (i * period * 1000) / count;
    if (due > Date.now()) await sleep(due - Date.now());
    const c = customers[i % customers.length],
      drop = {
        lat: near.lat + 0.001 + rand() * 0.001,
        lng: near.lng + 0.001 + rand() * 0.001,
      };
    tasks.push(
      (async () => {
        const o = await ready(c, k, drop);
        if (process.env.SINGLE_CUSTOMER === "true" && i < 200) {
          const repeated = await request("/api/orders/" + o.id + "/status", k, {
            status: "READY",
          });
          if (
            repeated.http !== 409 ||
            repeated.error?.code !== "INVALID_TRANSITION"
          )
            throw Error("unexpected extra status response " + repeated.http);
          extraStatusCalls++;
        }
        ids.push(o.id);
        const trip = { id: o.id, drop };
        found.set(o.id, trip);
        records.push(trip);
        if (i < Number(process.env.STREAMS || 8)) void observe(o.id, c);
      })().catch(safely),
    );
    if (!period && process.env.SINGLE_CUSTOMER !== "true" && i % 15 === 14)
      await Promise.all(tasks.slice(-15));
  }
  await Promise.all(tasks);
  const at_boundary = await boundary;
  if (!release) {
    const deadline = Date.now() + 40000;
    while (!stop && (await metrics()).accepted < 200 && Date.now() < deadline)
      await sleep(500);
    const sat = await metrics();
    if (sat.accepted !== 200 || sat.waiting !== 100)
      safely(Error("saturation occupancy mismatch"));
    at_boundary.saturation = sat;
    release = true;
  }
  const deadline = Date.now() + 180000;
  while (
    !stop &&
    records.filter((r) => r.done).length < count &&
    Date.now() < deadline
  )
    await sleep(300);
  stop = true;
  await Promise.all(loops);
  await monitor;
  for (const ctrl of streams) ctrl.abort();
  const final = await metrics();
  const timing = (
    await db.query(
      `SELECT extract(epoch FROM min(f.created_at)-o.ready_at)*1000 AS offer,extract(epoch FROM a.assigned_at-o.ready_at)*1000 AS accept FROM orders o LEFT JOIN offers f ON f.order_id=o.id LEFT JOIN assignments a ON a.order_id=o.id WHERE o.id=ANY($1) GROUP BY o.id,a.assigned_at`,
      [ids],
    )
  ).rows;
  // Controlled fixture: every measured rider is in range; all baseline pings remain fresh.
  const capacity = (
    await db.query(
      `WITH changes AS (SELECT id,at,rider_id,slot_no,(occupied OR reserved)::int AS used,lag((occupied OR reserved)::int,1,0) OVER(PARTITION BY rider_id,slot_no ORDER BY id) AS prev FROM capacity_audit WHERE rider_id=ANY($1)), util AS (SELECT at,sum(used-prev) OVER(ORDER BY at,id) AS held FROM changes), periods AS (SELECT at,lead(at) OVER(ORDER BY at) AS until,held FROM util), first_offer AS (SELECT o.id,o.ready_at,min(f.created_at) AS offered FROM orders o JOIN offers f ON f.order_id=o.id WHERE o.id=ANY($2) GROUP BY o.id)
 SELECT greatest(0,extract(epoch FROM offered-ready_at)*1000-coalesce(sum(extract(epoch FROM least(offered,until)-greatest(ready_at,at))*1000) FILTER(WHERE held=$3),0)) AS eligible_ms FROM first_offer LEFT JOIN periods ON at<offered AND until>ready_at GROUP BY first_offer.id,offered,ready_at`,
      [riders.map((r) => r.id), ids, nr * 2],
    )
  ).rows;
  const workers = (
    await db.query(
      "SELECT count(*)::int n FROM heartbeat WHERE at>clock_timestamp()-interval '20 seconds'",
    )
  ).rows[0].n;
  const report = {
    profile,
    seed,
    count,
    riders: nr,
    capacity: 2,
    workers,
    customers: customers.length,
    restaurants: 1,
    extra_restaurant_status_calls: extraStatusCalls,
    http_429_count: responses429,
    rate_limits: process.env.ENABLE_RATE_LIMIT === "true",
    period,
    environment: process.platform + " " + process.arch + " " + process.version,
    commit: revision(),
    at_boundary,
    final,
    drain_s: final.elapsed_s - period,
    completed_per_s: final.delivered / final.elapsed_s,
    api_ms: pct(latencies),
    endpoint_ms: Object.fromEntries(
      Object.entries(endpoints).map(([k, v]) => [k, pct(v)]),
    ),
    estimated_eligible_ready_offer_ms: faults
      ? null
      : pct(capacity.map((x) => x.eligible_ms)),
    ready_offer_ms: pct(timing.map((x) => x.offer)),
    ready_accept_ms: pct(timing.map((x) => x.accept)),
    ping_sse_ms: pct(sse),
    queue_lag_ms: pct(lag),
    peak_held: Math.max(...util),
    retries,
    faults,
    ignored_offers: ignored.size,
    violations,
    failures,
  };
  const output = process.env.RUN_DIR || "docs/runs";
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(
    output +
      "/" +
      (process.env.RUN_NAME || profile) +
      "-" +
      randomUUID().slice(0, 8) +
      ".json",
    JSON.stringify(report, null, 2) + "\n",
  );
  console.log(JSON.stringify(report));
  if (failures.length || violations.length || final.delivered !== count)
    process.exitCode = 1;
}
main()
  .catch((e) => {
    stop = true;
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => db.end());
