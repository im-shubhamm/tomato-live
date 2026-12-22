const test = require("node:test"),
  assert = require("node:assert/strict"),
  { randomUUID } = require("node:crypto");
const {
  base,
  request,
  ok,
  signed,
  status,
  actors,
  ping,
  offers,
  accept,
  waitOffer,
  ready,
  sleep,
} = require("../scripts/client.cjs");
const { Pool } = require("pg");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
const here = () => ({
  lat: -55 + Math.random() * 100,
  lng: -120 + Math.random() * 230,
});
test("order contract, 50 concurrent creates, payment replay, auth, tracking and terminal release", async (t) => {
  const near = here(),
    {
      customers: [c, other],
      restaurants: [k],
      riders: [r],
    } = await actors(1, 2, near, 1);
  assert.equal((await offers(r)).length, 0);
  const body = {
      restaurant_id: k.id,
      items: [{ name: "pizza", unit_price: 1299, quantity: 1 }],
    },
    h = { "Idempotency-Key": randomUUID() };
  const responses = await Promise.all(
    Array.from({ length: 50 }, () => ok("/api/orders", c, body, h)),
  );
  const o = responses[0];
  for (const result of responses) assert.deepEqual(result, o);
  assert.equal(o.http, 201);
  assert.equal(
    (await request("/api/orders", c, { restaurant_id: k.id, total: 1 }, h))
      .http,
    409,
  );
  const path = "/api/orders/" + o.id;
  assert.equal((await request(path, other)).http, 404);
  assert.equal((await request(path, null)).http, 401);
  assert.equal((await request(path + "/track", other)).http, 404);
  assert.equal(
    (await request(path + "/status", k, { status: "ACCEPTED" })).http,
    409,
  );
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const s = await fetch(
    (process.env.SECOND_BASE_URL || base) + path + "/track",
    { headers: { Authorization: "Bearer " + c.token }, signal: ctrl.signal },
  );
  const reader = s.body.getReader();
  assert.match(
    new TextDecoder().decode((await reader.read()).value),
    /event: snapshot/,
  );
  const sig = signed(o);
  for (const offset of [-400, 400])
    assert.equal(
      (
        await request(
          ...signed(o, randomUUID(), Math.floor(Date.now() / 1000) + offset),
        )
      ).http,
      401,
    );
  assert.equal((await request(sig[0], null, sig[2] + " ", sig[3])).http, 401);
  assert.equal((await request(...signed({ ...o, total: 1 }))).http, 409);
  const paid = await Promise.all([request(...sig), request(...sig)]);
  assert.deepEqual(paid.map((p) => p.http).sort(), [200, 409]);
  await status(o, k, "ACCEPTED");
  await status(o, k, "READY");
  await ping(r, near);
  const f = await waitOffer(r);
  const win = await Promise.all([accept(r, f), accept(r, f)]);
  assert.equal(win[0].order_id, win[1].order_id);
  for (const question of ["Where is my order?", "Why is it late?"]) {
    const reply = await ok("/api/support/ask", c, { order_id: o.id, question });
    assert.equal(reply.status, "READY");
    assert.ok(reply.evidence.length);
  }
  await status(o, r, "PICKED_UP");
  await ping(r, near);
  await status(o, r, "DELIVERED");
  let stream = "";
  for (;;) {
    const data = await reader.read();
    if (data.done) break;
    stream += new TextDecoder().decode(data.value);
  }
  assert.match(stream, /event: assigned/);
  assert.match(stream, /event: location/);
  assert.match(stream, /event: terminal/);
  ctrl.abort();
  assert.equal((await ok(path, c)).eta_seconds, 0);
  assert.equal(
    (
      await db.query("SELECT count(*)::int n FROM slots WHERE order_id=$1", [
        o.id,
      ])
    ).rows[0].n,
    0,
  );
});
test("database clock after lock wait, real timeout and next nearest rider", async () => {
  const near = here(),
    {
      customers: [c],
      restaurants: [k],
      riders: [r, s],
    } = await actors(2, 1, near);
  await ping(r, near);
  await ping(s, { ...near, lat: near.lat + 0.001 });
  const o = await ready(c, k);
  const f = await waitOffer(r);
  assert.equal(
    (
      await request(
        "/api/riders/" + s.id + "/offers/" + f.offer_id + "/accept",
        s,
        {},
      )
    ).http,
    404,
  );
  const blocker = await db.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [o.id]);
    const deadline = (
      await blocker.query("SELECT expires_at FROM offers WHERE id=$1", [
        f.offer_id,
      ])
    ).rows[0].expires_at;
    await sleep(Math.max(0, +deadline - Date.now() - 800));
    const attempt = request(
      "/api/riders/" + r.id + "/offers/" + f.offer_id + "/accept",
      r,
      {},
    );
    await sleep(1000);
    assert.equal((await offers(r)).length, 0);
    await blocker.query("COMMIT");
    assert.equal((await attempt).error.code, "OFFER_EXPIRED");
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  const second = await waitOffer(s);
  await accept(s, second);
  await status(o, k, "CANCELLED");
  assert.equal((await ok("/api/orders/" + o.id, c)).refund_review, true);
});
test("late payment, terminal guard, malformed JSON, disabled privileged fields, admin access", async () => {
  const {
    customers: [c],
    restaurants: [k],
  } = await actors(0, 1, here());
  const o = await ok(
    "/api/orders",
    c,
    { restaurant_id: k.id, total: 1 },
    { "Idempotency-Key": randomUUID() },
  );
  await status(o, c, "CANCELLED");
  assert.equal((await ok(...signed(o))).refund_review, true);
  assert.equal(
    (
      await request("/api/orders/" + o.id + "/status", k, {
        status: "ACCEPTED",
      })
    ).http,
    409,
  );
  assert.equal((await request("/api/admin/delays", c)).http, 403);
  assert.equal((await request("/api/orders", c, "{")).http, 400);
  assert.equal(
    (
      await request(
        "/api/orders",
        c,
        { role: "admin" },
        { "Idempotency-Key": "x" },
      )
    ).http,
    422,
  );
  const { token } = require("../dist/core.js");
  const admin = (
    await db.query(
      "INSERT INTO actors(role,lat,lng) VALUES('admin',0,0) RETURNING id",
    )
  ).rows[0];
  assert.equal(
    (await ok("/api/admin/delays", { token: token(admin.id, "admin") })).http,
    200,
  );
});
