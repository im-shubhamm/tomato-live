const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  actors,
  ping,
  ready,
  waitOffer,
  accept,
  status,
  request,
  sleep,
  ok,
} = require("../scripts/client.cjs");
const { Pool } = require("pg");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
test("compatible second pickup, independent offers and both deliveries", async () => {
  const p = { lat: 37.23, lng: 71.98 },
    drop = { lat: 37.239, lng: 71.98 };
  const {
    riders: [r],
    customers: [a, b],
    restaurants: [k],
  } = await actors(1, 2, p);
  await ping(r, p);
  const x = await ready(a, k, drop);
  const first = await waitOffer(r);
  await accept(r, first);
  const y = await ready(b, k, { ...drop, lat: drop.lat + 0.0001 });
  const second = await waitOffer(r);
  assert.notEqual(first.offer_id, second.offer_id);
  const route = (
    await db.query("SELECT * FROM rider_routes WHERE rider_id=$1", [r.id])
  ).rows[0];
  assert.equal(route.batched, true);
  await accept(r, second);
  for (const o of [x, y]) await status(o, r, "PICKED_UP");
  await ping(r, drop);
  const own = await ok("/api/orders/" + x.id, a);
  assert.ok(own.eta_seconds > 0);
  assert.ok(!JSON.stringify(own).includes(y.id));
  for (const o of [x, y]) await status(o, r, "DELIVERED");
});
test("shared limits, isolation and recovery", async () => {
  const {
    customers: [a, b],
    restaurants: [k],
  } = await actors(0, 2, { lat: 0, lng: 0 });
  const o = await ok(
    "/api/orders",
    a,
    { restaurant_id: k.id, total: 2 },
    { "Idempotency-Key": "limit" },
  );
  const payload = { order_id: o.id, question: "Where is my order?" };
  for (let i = 0; i < 20; i++) {
    const u =
      (i % 2 ? process.env.SECOND_BASE_URL : process.env.BASE_URL) +
      "/api/support/ask";
    const res = await fetch(u, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + a.token,
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
  }
  const limited = await request("/api/support/ask", a, payload);
  assert.equal(limited.http, 429);
  assert.equal((await request("/api/support/ask", b, payload)).http, 404);
  await db.query("UPDATE buckets SET period=period-1 WHERE key=$1", [
    a.id + ":askSupport",
  ]);
  assert.equal((await request("/api/support/ask", a, payload)).http, 200);
});
test("hot zone pressure and retry", async () => {
  const p = { lat: 46.3, lng: 26.3 },
    {
      customers: [c],
      restaurants: [k],
    } = await actors(0, 1, p);
  const orders = await Promise.all([ready(c, k), ready(c, k), ready(c, k)]);
  let row;
  for (let i = 0; i < 80; i++) {
    row = (
      await db.query(
        "SELECT * FROM zone_pressure WHERE zone=dispatch_zone($1,$2)",
        [p.lat, p.lng],
      )
    ).rows[0];
    if (row?.hot) break;
    await sleep(100);
  }
  assert.equal(row.hot, true);
  assert.equal(row.free_slots, 0);
  for (const o of orders) await status(o, k, "CANCELLED");
});
test("opposite-side pickup cannot displace the existing dropoff", () => {
  const { route } = require("../dist/tracking");
  const p = { lat: 0, lng: 0 };
  const trips = [
    { id: "a", pickup: p, dropoff: { lat: 0, lng: 0.02 }, status: "PICKED_UP" },
    {
      id: "b",
      pickup: { lat: 0, lng: -0.02 },
      dropoff: { lat: 0, lng: -0.03 },
      status: "READY",
    },
  ];
  assert.deepEqual(
    route(p, trips).map((s) => s.id + ":" + s.kind),
    ["a:dropoff", "b:pickup", "b:dropoff"],
  );
});

test("idle surge pressure decays to zero without blocking worker maintenance", async () => {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(734821)");
    await client.query(
      "INSERT INTO zone_pressure(zone,backlog,free_slots,ratio,hot,at) VALUES ('idle-test',0,0,'5e-324'::float8,true,now())",
    );
    await require("../dist/surge").pressure(client);
    const { rows } = await client.query(
      "SELECT ratio,hot FROM zone_pressure WHERE zone='idle-test'",
    );
    assert.deepEqual(rows, [{ ratio: 0, hot: false }]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
