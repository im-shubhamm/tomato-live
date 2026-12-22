const test = require("node:test"),
  assert = require("node:assert/strict"),
  { randomUUID } = require("node:crypto"),
  { Pool } = require("pg");
const {
  actors,
  ok,
  request,
  ready,
  ping,
  offers,
  accept,
  waitOffer,
  status,
  sleep,
} = require("../scripts/client.cjs");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
test("minimal body uses seeded dropoff and explicit total or computed item prices", async () => {
  const p = { lat: 33, lng: 22 };
  const {
    restaurants: [k],
    customers: [c],
  } = await actors(0, 1, p);
  const post = (b) =>
    request(
      "/api/orders",
      c,
      { restaurant_id: k.id, ...b },
      { "Idempotency-Key": randomUUID() },
    );
  const a = await post({ total: 37 });
  assert.equal(a.http, 201);
  assert.deepEqual(a.dropoff, p);
  for (const name of ["price", "unit_price"]) {
    const o = await post({
      items: [{ name: "Rice", quantity: 2, [name]: 12 }],
    });
    assert.equal(o.http, 201);
    assert.equal(o.total, 24);
    assert.deepEqual(o.dropoff, p);
  }
  const mixed = await post({
    items: [
      { name: "Rice", quantity: 2 },
      { name: "Sauce", quantity: 3, unit_price: 7 },
    ],
  });
  assert.equal(mixed.http, 201);
  assert.equal(mixed.total, 221);
  for (const b of [
    {},
    ...[0, -1, null, 1.5, 2147483648].map((price) => ({
      items: [{ name: "Rice", quantity: 1, price }],
    })),
    { items: [{ name: "Rice", quantity: 1, price: 7, unit_price: 9 }] },
    { total: 37, items: [{ name: "Rice", quantity: 1 }] },
  ])
    assert.equal((await post(b)).http, 422);
});
test("assignment storage rejects a second rider for the same order", async () => {
  const p = { lat: 38, lng: 77 };
  const {
    riders: [r, s],
    restaurants: [k],
    customers: [c],
  } = await actors(2, 1, p);
  await ping(r, p);
  const o = await ready(c, k);
  await accept(r, await waitOffer(r));
  const conn = await db.connect();
  try {
    await conn.query("BEGIN");
    const f = await conn.query(
      "INSERT INTO offers(order_id,rider_id,round,distance_m,state,created_at,expires_at,accepted_at) VALUES($1,$2,1,0,'ACCEPTED',now(),now()+interval '30 seconds',now()) RETURNING id",
      [o.id, s.id],
    );
    await assert.rejects(
      conn.query(
        "INSERT INTO assignments(order_id,rider_id,offer_id,assigned_at) VALUES($1,$2,$3,now())",
        [o.id, s.id, f.rows[0].id],
      ),
      (e) => e.code === "23505" && e.constraint === "assignments_pkey",
      "second rider must be rejected by the unique order assignment",
    );
  } finally {
    await conn.query("ROLLBACK");
    conn.release();
    await status(o, k, "CANCELLED");
  }
});
test("unassigned READY deadline withdraws offer, releases slot and keeps the READY order available for admin cancellation", async () => {
  const p = { lat: 40, lng: 55 };
  const {
    riders: [r],
    restaurants: [k],
    customers: [c],
  } = await actors(1, 1, p);
  await ping(r, p);
  const o = await ready(c, k);
  const f = await waitOffer(r);
  const times = await db.query(
    "SELECT extract(epoch FROM dispatch_deadline-ready_at)::int AS timeout FROM orders WHERE id=$1",
    [o.id],
  );
  assert.equal(
    times.rows[0].timeout,
    Number(process.env.DISPATCH_TIMEOUT_SECONDS || 900),
  );
  // Pause consumer via lease. Deadline is enforced on reads and accepts first.
  await db.query(
    "UPDATE jobs SET run_at=now()+interval '8 seconds',token=gen_random_uuid() WHERE order_id=$1",
    [o.id],
  );
  await db.query("UPDATE orders SET dispatch_deadline=now() WHERE id=$1", [
    o.id,
  ]);
  assert.deepEqual(await offers(r), []);
  assert.equal(
    (
      await request(
        "/api/riders/" + r.id + "/offers/" + f.offer_id + "/accept",
        r,
        {},
      )
    ).http,
    409,
  );
  await db.query("UPDATE jobs SET run_at=now() WHERE order_id=$1", [o.id]);
  let s;
  for (let i = 0; i < 50; i++) {
    s = await ok("/api/orders/" + o.id, c);
    if (s.dispatch_status === "FAILED") break;
    await sleep(100);
  }
  assert.equal(s.status, "READY");
  assert.equal(s.dispatch_status, "FAILED");
  assert.equal(s.refund_review, true);
  assert.equal(
    (await db.query("SELECT 1 FROM slots WHERE offer_id=$1", [f.offer_id]))
      .rowCount,
    0,
  );
  const { token } = require("../dist/core");
  const adminId = (
    await db.query(
      "INSERT INTO actors(role,lat,lng) VALUES('admin',0,0) RETURNING id",
    )
  ).rows[0].id;
  const admin = { token: token(adminId, "admin") };
  const adminResult = await ok("/api/admin/delays", admin);
  assert.ok(adminResult.counts.DISPATCH_FAILED >= 1);
  assert.equal(
    (await db.query("SELECT 1 FROM jobs WHERE order_id=$1", [o.id])).rowCount,
    0,
  );
  await ping(r, p);
  assert.deepEqual(await offers(r), []);
  assert.equal(
    (await request("/api/orders/" + o.id + "/status", k, { status: "READY" }))
      .http,
    409,
  );
  const cancelled = await status(o, admin, "CANCELLED");
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.dispatch_status, "FAILED");
});
test("position commits during an exclusive order lock and its location event catches up", async () => {
  const p = { lat: 48, lng: 28 };
  const {
    riders: [r],
    restaurants: [k],
    customers: [c],
  } = await actors(1, 1, p);
  await ping(r, p);
  const o = await ready(c, k);
  await accept(r, await waitOffer(r));
  const lock = await db.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [o.id]);
    const updated = { ...p, lng: p.lng + 0.001 };
    const response = await ping(r, updated);
    assert.equal(response.applied, true);
    assert.equal(
      (await db.query("SELECT lng FROM positions WHERE rider_id=$1", [r.id]))
        .rows[0].lng,
      updated.lng,
    );
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  await status(o, r, "PICKED_UP");
  await status(o, r, "DELIVERED");
  const rows = await db.query(
    "SELECT body FROM events WHERE order_id=$1 AND kind='location'",
    [o.id],
  );
  assert.ok(
    rows.rows.some((row) => row.body.latest_location.lng === p.lng + 0.001),
  );
});
test("migration converts legacy dispatch failures and replay events without changing event versions", async () => {
  const fs = require("node:fs"),
    c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query(`CREATE TEMP TABLE orders(status text CONSTRAINT orders_status_check CHECK(status IN ('READY','DISPATCH_FAILED')),rider_id uuid);
 CREATE TEMP TABLE history(status text);CREATE TEMP TABLE events(kind text,body jsonb);
 INSERT INTO orders VALUES('DISPATCH_FAILED',null),('READY',null);
 INSERT INTO history VALUES('DISPATCH_FAILED');INSERT INTO events VALUES('terminal','{"version":4,"status":"DISPATCH_FAILED"}');`);
    await c.query(fs.readFileSync("db/005.sql", "utf8"));
    assert.deepEqual(
      (
        await c.query(
          "SELECT status,dispatch_status FROM orders ORDER BY dispatch_status NULLS LAST",
        )
      ).rows,
      [
        { status: "READY", dispatch_status: "FAILED" },
        { status: "READY", dispatch_status: null },
      ],
    );
    assert.deepEqual((await c.query("SELECT * FROM history")).rows[0], {
      status: "READY",
      dispatch_status: "FAILED",
    });
    assert.deepEqual((await c.query("SELECT * FROM events")).rows[0], {
      kind: "dispatch_failed",
      body: { version: 4, status: "READY", dispatch_status: "FAILED" },
    });
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
});
