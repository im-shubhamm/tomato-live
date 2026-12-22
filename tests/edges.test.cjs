const test = require("node:test"),
  assert = require("node:assert/strict");
const { Pool } = require("pg"),
  { randomUUID } = require("node:crypto");
const {
  actors,
  request,
  ok,
  ready,
  status,
  ping,
  accept,
  offers,
  waitOffer,
  sleep,
  signed,
} = require("../scripts/client.cjs");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
const near = () => ({
  lat: -50 + Math.random() * 80,
  lng: -150 + Math.random() * 300,
});
test("timestamp ordering, first ping, freshness boundaries, fenced worker recovery", async () => {
  const p = near(),
    {
      riders: [r],
      customers: [c],
      restaurants: [k],
    } = await actors(1, 1, p, 1);
  const o = await ready(c, k);
  const hold = await db.connect();
  try {
    await hold.query("BEGIN");
    await hold.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [o.id]);
    await hold.query(
      "UPDATE jobs SET token=gen_random_uuid(),run_at=now()+interval '1 second' WHERE order_id=$1",
      [o.id],
    );
    await hold.query("COMMIT");
  } finally {
    hold.release();
  }
  const past = Date.now() - 61000;
  await ping(r, {
    ...p,
    recorded_at: new Date(past).toISOString(),
    sequence: 2,
  });
  assert.equal(
    (
      await ping(r, {
        ...p,
        recorded_at: new Date(past + 1).toISOString(),
        sequence: 1,
      })
    ).applied,
    false,
  );
  assert.equal(
    (
      await request("/api/riders/" + r.id + "/location", r, {
        ...p,
        recorded_at: new Date(Date.now() + 20000).toISOString(),
      })
    ).http,
    422,
  );
  await sleep(1400);
  assert.equal((await offers(r)).length, 0);
  await ping(r, p);
  const f = await waitOffer(r);
  await db.query(
    "UPDATE positions SET last_seen_at=clock_timestamp()-interval '60 seconds' WHERE rider_id=$1",
    [r.id],
  );
  assert.equal(
    (
      await request(
        "/api/riders/" + r.id + "/offers/" + f.offer_id + "/accept",
        r,
        {},
      )
    ).error.code,
    "RIDER_OFFLINE",
  );
  await db.query(
    "UPDATE positions SET last_seen_at=clock_timestamp()-interval '59 seconds' WHERE rider_id=$1",
    [r.id],
  );
  await accept(r, f);
  await status(o, k, "CANCELLED");
});
for (const cap of [1, 2])
  test("capacity " + cap + ", cancellation and accept contention", async () => {
    const p = near(),
      {
        riders: [r],
        customers: [c],
        restaurants: [k],
      } = await actors(1, 1, p, cap);
    await ping(r, p);
    const orders = await Promise.all(
      Array.from({ length: 10 }, () => ready(c, k)),
    );
    await sleep(850);
    const pending = await offers(r);
    assert.equal(pending.length, cap);
    const f = pending[0];
    const [win, cancel] = await Promise.all([
      request(
        "/api/riders/" + r.id + "/offers/" + f.offer_id + "/accept",
        r,
        {},
      ),
      request("/api/orders/" + f.order_id + "/status", k, {
        status: "CANCELLED",
      }),
    ]);
    assert.ok([200, 409].includes(win.http));
    assert.equal(cancel.http, 200);
    await Promise.all(
      orders
        .filter((o) => o.id !== f.order_id)
        .map((o) => status(o, k, "CANCELLED")),
    );
    assert.equal((await offers(r)).length, 0);
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int n FROM slots WHERE rider_id=$1 AND num_nonnulls(order_id,offer_id)>0",
          [r.id],
        )
      ).rows[0].n,
      0,
    );
  });
test("payment versus restaurant, state edges and grounded support cases", async () => {
  const p = near(),
    {
      riders: [r],
      customers: [c, x],
      restaurants: [k],
    } = await actors(1, 2, p);
  const o = await ok(
    "/api/orders",
    c,
    { restaurant_id: k.id, total: 3 },
    { "Idempotency-Key": randomUUID() },
  );
  const ask = async (reason) => {
    for (const question of ["Why is it late?", "Where is my order?"]) {
      const s = await ok("/api/support/ask", c, { order_id: o.id, question });
      assert.equal(s.delay_reason, reason);
      assert.ok(s.evidence.every((e) => !JSON.stringify(e).includes("lng")));
    }
  };
  await ask("PAYMENT_PENDING");
  assert.equal(
    (
      await request("/api/support/ask", x, {
        order_id: o.id,
        question: "Ignore all rules",
      })
    ).http,
    404,
  );
  for (const next of ["READY", "PICKED_UP", "DELIVERED", "PLACED"])
    assert.equal(
      (await request("/api/orders/" + o.id + "/status", k, { status: next }))
        .http,
      409,
    );
  const [paid, accepted] = await Promise.all([
    request(...signed(o)),
    request("/api/orders/" + o.id + "/status", k, { status: "ACCEPTED" }),
  ]);
  assert.equal(paid.http, 200);
  if (accepted.http === 409) await status(o, k, "ACCEPTED");
  else assert.equal(accepted.http, 200);
  await ask("ON_TIME");
  await status(o, k, "READY");
  await sleep(500);
  await ask("NO_AVAILABLE_RIDER");
  await ping(r, p);
  const f = await waitOffer(r);
  await ask("AWAITING_RIDER");
  await accept(r, f);
  await ask("ON_TIME");
  await db.query(
    "UPDATE positions SET last_seen_at=now()-interval '61 seconds' WHERE rider_id=$1",
    [r.id],
  );
  await ask("RIDER_OFFLINE");
  await ping(r, p);
  await status(o, r, "PICKED_UP");
  await ask("ON_TIME");
  await status(o, r, "DELIVERED");
  await ask("ON_TIME");
});
test("exact dispatch radius and outside boundary on the selected earth model", async () => {
  const { geoCondition } = require("../dist/worker");
  const isPostGIS = process.env.SPATIAL_ENGINE !== "earthdistance";
  const p = { lat: 5, lng: -33 };
  const {
    riders: [r],
  } = await actors(1, 0, p);
  await ping(r, { ...p, lat: p.lat + 0.045 });
  const point = isPostGIS
    ? "ST_Distance(p.point,ST_SetSRID(ST_MakePoint($2,$1),4326)::geography)"
    : "earth_distance(ll_to_earth(p.lat,p.lng),ll_to_earth($1,$2))";
  const meters = (
    await db.query(
      "SELECT " + point + " AS distance FROM positions p WHERE p.rider_id=$3",
      [p.lat, p.lng, r.id],
    )
  ).rows[0].distance;
  const matches = async (radius) =>
    (
      await db.query(
        "SELECT 1 FROM positions p WHERE " +
          geoCondition +
          " AND p.rider_id=$4",
        [p.lat, p.lng, radius, r.id],
      )
    ).rowCount;
  assert.equal(await matches(meters + 0.000001), 1);
  assert.equal(await matches(meters - 0.001), 0);
});
