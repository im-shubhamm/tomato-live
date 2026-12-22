const assert = require("node:assert/strict");
const { actors, ok } = require("./client.cjs");
(async () => {
  const {
    customers: [c],
    restaurants: [k],
  } = await actors(0, 1, { lat: 12.97, lng: 77.59 });
  const o = await ok(
    "/api/orders",
    c,
    { restaurant_id: k.id, total: 1299 },
    { "Idempotency-Key": "model-smoke" },
  );
  for (const question of ["Where is my order?", "Why is it late?"]) {
    const r = await ok("/api/support/ask", c, { order_id: o.id, question });
    assert.equal(r.mode, "model_tools");
    console.log(
      JSON.stringify({ mode: r.mode, status: r.status, evidence: r.evidence }),
    );
  }
})().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
