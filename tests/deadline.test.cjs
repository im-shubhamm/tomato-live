const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  actors,
  ready,
  ping,
  waitOffer,
  offers,
  ok,
  sleep,
} = require("../scripts/client.cjs");
test("2-second configured dispatch deadline preempts the normal 30-second offer", async () => {
  assert.equal(process.env.DISPATCH_TIMEOUT_SECONDS, "2");
  const p = { lat: 34, lng: -9 };
  const {
    riders: [r],
    restaurants: [k],
    customers: [c],
  } = await actors(1, 1, p);
  await ping(r, p);
  const o = await ready(c, k);
  await waitOffer(r);
  await sleep(2200);
  assert.deepEqual(await offers(r), []);
  let s;
  for (let i = 0; i < 30; i++) {
    s = await ok("/api/orders/" + o.id, c);
    if (s.dispatch_status === "FAILED") break;
    await sleep(100);
  }
  assert.equal(s.status, "READY");
  assert.equal(s.dispatch_status, "FAILED");
  assert.equal(s.rider_id, null);
});
