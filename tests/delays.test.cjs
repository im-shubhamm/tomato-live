const test = require("node:test"),
  assert = require("node:assert/strict"),
  { Pool } = require("pg");
const {
  actors,
  ping,
  ready,
  accept,
  waitOffer,
  status,
  ok,
  signed,
} = require("../scripts/client.cjs");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
test("delay classification records baseline, deadline and terminal refund review", async () => {
  const p = { lat: -43.884, lng: -99.511 },
    {
      customers: [c],
      restaurants: [k],
      riders: [r],
    } = await actors(1, 1, p);
  const o = await ok(
    "/api/orders",
    c,
    { restaurant_id: k.id, total: 2 },
    { "Idempotency-Key": "delay" },
  );
  const age = () =>
    db.query(
      "UPDATE orders SET updated_at=clock_timestamp()-interval '2 hours' WHERE id=$1",
      [o.id],
    );
  async function check(expected, exceeded) {
    for (const question of ["Where is my order?", "Why is it late?"]) {
      const s = await ok("/api/support/ask", c, { order_id: o.id, question });
      assert.equal(s.delay_reason, expected);
      const reason = s.evidence.find((e) => e.tool === "classify_delay");
      assert.equal(reason.target_exceeded, exceeded);
      if (exceeded) {
        assert.ok(reason.target_seconds > 0);
        assert.ok(reason.elapsed_seconds > reason.target_seconds);
        assert.ok(reason.baseline_at);
      }
    }
  }
  await ok(...signed(o));
  await status(o, k, "ACCEPTED");
  await age();
  await check("RESTAURANT_PREP_DELAY", true);
  await ping(r, p);
  await status(o, k, "READY");
  await accept(r, await waitOffer(r));
  await age();
  await check("PICKUP_DELAY", true);
  await status(o, r, "PICKED_UP");
  await age();
  await check("IN_TRANSIT_DELAY", true);
  await status(o, r, "DELIVERED");
  await check("ON_TIME", false);
  const other = await ready(c, k);
  await status(other, k, "CANCELLED");
  const s = await ok("/api/support/ask", c, {
    order_id: other.id,
    question: "Why is it late?",
  });
  assert.equal(s.delay_reason, "UNKNOWN");
  assert.match(s.answer, /refund review/);
});
