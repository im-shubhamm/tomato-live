const test = require("node:test"),
  assert = require("node:assert/strict"),
  http = require("node:http"),
  { once } = require("node:events");
const { actors, ok, request, base } = require("../scripts/client.cjs");
test("harmless extras are stripped and protected extras are rejected at any depth", async () => {
  const {
    customers: [c],
    restaurants: [k],
  } = await actors(0, 1, { lat: 4, lng: 5 });
  const input = {
    restaurant_id: k.id,
    items: [{ name: "Rice", quantity: 1, packaging: "paper" }],
    client_trace: "test",
  };
  const created = await ok("/api/orders", c, input, {
    "Idempotency-Key": "compat",
  });
  assert.equal(created.total, 100);
  assert.equal(created.client_trace, undefined);
  const retry = await ok(
    "/api/orders",
    c,
    { ...input, client_trace: "changed" },
    { "Idempotency-Key": "compat" },
  );
  assert.equal(retry.id, created.id);
  for (const extra of [
    { rider_id: k.id },
    { metadata: { is_admin: true } },
    { items: [{ name: "Rice", quantity: 1, payment_status: "PAID" }] },
  ]) {
    const r = await request(
      "/api/orders",
      c,
      { ...input, ...extra },
      { "Idempotency-Key": "forbidden" },
    );
    assert.equal(r.http, 422);
    assert.equal(r.error.code, "PROTECTED_FIELD");
  }
});
test("SSE query token authenticates only tracking, enforces ownership and is stripped from both URL fields", async () => {
  const { app } = require("../dist/api");
  const { pool } = require("../dist/core");
  const {
    customers: [c, x],
    restaurants: [k],
  } = await actors(0, 2, { lat: 4, lng: 5 });
  const o = await ok(
    "/api/orders",
    c,
    { restaurant_id: k.id, total: 1 },
    { "Idempotency-Key": "stream" },
  );
  const seen = [];
  const server = http.createServer((req, res) => {
    res.on("close", () => seen.push([req.url, req.originalUrl]));
    app(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const path =
    "http://127.0.0.1:" + server.address().port + "/api/orders/" + o.id;
  try {
    const ctrl = new AbortController();
    const s = await fetch(path + "/track?access_token=" + c.token, {
      signal: ctrl.signal,
    });
    assert.equal(s.status, 200);
    assert.match(
      Buffer.from((await s.body.getReader().read()).value).toString(),
      /event: snapshot/,
    );
    ctrl.abort();
    assert.equal(
      (await fetch(path + "/track?access_token=" + x.token)).status,
      404,
    );
    assert.equal((await fetch(path + "?access_token=" + c.token)).status, 401);
    assert.equal(
      (
        await fetch(path + "/track?access_token=" + c.token, {
          headers: { Authorization: "Bearer invalid" },
        })
      ).status,
      401,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await pool.end();
  }
  assert.equal(seen.length, 4);
  assert.ok(
    seen
      .flat()
      .every(
        (value) =>
          typeof value === "string" &&
          !value.includes("access_token") &&
          !value.includes(c.token) &&
          !value.includes(x.token),
      ),
  );
});
