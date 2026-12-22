const test = require("node:test"),
  assert = require("node:assert/strict"),
  { Pool } = require("pg"),
  jwt = require("jsonwebtoken");
const {
  base,
  actors,
  ping,
  ready,
  waitOffer,
  accept,
  status,
  ok,
  sleep,
} = require("../scripts/client.cjs");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
test("resume after assignment, stale ETA during silence, token expiry and retained-history reset", async (t) => {
  const p = { lat: -49.25, lng: 61.33 };
  const {
    riders: [r],
    customers: [c],
    restaurants: [k],
  } = await actors(1, 1, p);
  await ping(r, p);
  const o = await ready(c, k);
  const old = await ok("/api/orders/" + o.id, c);
  await accept(r, await waitOffer(r));
  await status(o, r, "PICKED_UP");
  const url =
    (process.env.SECOND_BASE_URL || base) + "/api/orders/" + o.id + "/track";
  const ctrl = new AbortController();
  t.after(() => ctrl.abort());
  const r1 = await fetch(url, {
    headers: {
      Authorization: "Bearer " + c.token,
      "Last-Event-ID": String(old.version),
    },
    signal: ctrl.signal,
  });
  const rd = r1.body.getReader();
  let text = "";
  const until = async (pattern) => {
    while (!pattern.test(text)) {
      const v = await rd.read();
      assert.equal(v.done, false);
      text += Buffer.from(v.value).toString();
    }
  };
  await until(/PICKED_UP/);
  assert.match(text, /event: assigned/);
  await db.query(
    "UPDATE positions SET last_seen_at=now()-interval '60 seconds' WHERE rider_id=$1",
    [r.id],
  );
  await until(/event: eta/);
  assert.match(text, /"fresh":false/);
  ctrl.abort();
  const short = jwt.sign({ role: "customer" }, process.env.JWT_SECRET, {
    subject: c.id,
    algorithm: "HS256",
    issuer: "tomato",
    audience: "tomato-api",
    expiresIn: 3,
  });
  await db.query("DELETE FROM events WHERE order_id=$1 AND version<4", [o.id]);
  const fresh = await fetch(url, {
    headers: { Authorization: "Bearer " + short, "Last-Event-ID": "1" },
    signal: AbortSignal.timeout(6500),
  });
  const output = await fresh.text();
  assert.match(output, /event: snapshot/);
  await ping(r, p);
  await status(o, r, "DELIVERED");
});
