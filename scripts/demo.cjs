const {
  base,
  actors,
  request,
  ok,
  ping,
  offers,
  accept,
  status,
  sleep,
  signed,
} = require("./client.cjs");
const assert = require("node:assert/strict"),
  { randomUUID, randomInt } = require("node:crypto");
async function run() {
  const p = {
    lat: 12.9716 + randomInt(-40, 41) * 0.12,
    lng: 77.5946 + randomInt(-40, 41) * 0.12,
  };
  const docs = await fetch(base + "/docs");
  assert.equal(docs.status, 200);
  assert.match(await docs.text(), /SwaggerUIBundle/);
  const {
    riders: [r, s],
    customers: [c, x],
    restaurants: [k],
  } = await actors(2, 2, p);
  const b = {
      restaurant_id: k.id,
      total: 1299,
      delivery_location: { lat: p.lat + 0.01, lng: p.lng },
    },
    h = { "Idempotency-Key": randomUUID() };
  const o = await ok("/api/orders", c, b, h);
  assert.equal((await ok("/api/orders", c, b, h)).id, o.id);
  assert.equal((await request("/api/orders/" + o.id, x)).http, 404);
  assert.equal(
    (
      await request("/api/orders/" + o.id + "/status", k, {
        status: "ACCEPTED",
      })
    ).http,
    409,
  );
  const ctrl = new AbortController(),
    f = await fetch(base + "/api/orders/" + o.id + "/track", {
      headers: { Authorization: "Bearer " + c.token },
      signal: ctrl.signal,
    });
  const events = [];
  const read = (async () => {
    let buf = "";
    for await (const chunk of f.body) {
      buf += Buffer.from(chunk).toString();
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (line) {
          const body = JSON.parse(line.slice(6));
          events.push({
            event: frame.split("\n")[1],
            status: body.status,
            eta_seconds: body.eta_seconds,
            version: body.version,
          });
        }
      }
    }
  })();
  try {
    await ping(r, p);
    await ping(s, { ...p, lat: p.lat + 0.002 });
    const pay = signed(o);
    await ok(...pay);
    assert.equal((await request(...pay)).http, 409);
    await status(o, k, "ACCEPTED");
    await status(o, k, "READY");
    async function wait(rider, seconds) {
      for (let i = 0; i < seconds * 5; i++) {
        const f = (await offers(rider)).find((f) => f.order_id === o.id);
        if (f) return f;
        await sleep(200);
      }
      throw Error("No offer for this order. Use an isolated deployment.");
    }
    const first = await wait(r, 10);
    let rider = r,
      off = first;
    if (process.env.SHOW_TIMEOUT === "true") {
      const support = await ok("/api/support/ask", c, {
        order_id: o.id,
        question: "Why is it late?",
      });
      assert.equal(support.delay_reason, "AWAITING_RIDER");
      console.log(
        JSON.stringify({
          stage: "first_offer_pending",
          delay_reason: support.delay_reason,
          evidence: support.evidence,
        }),
      );
      rider = s;
      off = await wait(s, 38);
      assert.equal(
        (
          await request(
            "/api/riders/" + r.id + "/offers/" + first.offer_id + "/accept",
            r,
            {},
          )
        ).http,
        409,
      );
    }
    await accept(rider, off);
    for (const question of ["Where is my order?", "Why is it late?"]) {
      const reply = await ok("/api/support/ask", c, {
        order_id: o.id,
        question,
      });
      console.log(
        JSON.stringify({
          mode: reply.mode,
          answer: reply.answer,
          evidence: reply.evidence,
        }),
      );
    }
    if (process.env.ADMIN_TOKEN) {
      const ops = await ok("/api/admin/delays", {
        token: process.env.ADMIN_TOKEN,
      });
      console.log(JSON.stringify({ counts: ops.counts }));
    }
    await status(o, rider, "PICKED_UP");
    await ping(rider, { ...p, lat: p.lat + 0.008 });
    await status(o, rider, "DELIVERED");
    await read;
    assert.ok(events.some((e) => e.event === "event: location"));
    assert.equal(events.at(-1).eta_seconds, 0);
    console.log(JSON.stringify({ order_id: o.id, events }));
  } finally {
    ctrl.abort();
    await read.catch(() => {});
  }
}
run().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
