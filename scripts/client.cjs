const { createHmac, randomUUID } = require("node:crypto");
const base =
  process.env.BASE_URL || "http://127.0.0.1:" + (process.env.PORT || 8080);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function request(
  path,
  actor,
  body,
  headers = {},
  method = body === undefined ? "GET" : "POST",
) {
  const raw =
    typeof body === "string"
      ? body
      : body === undefined
        ? undefined
        : JSON.stringify(body);
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(actor ? { Authorization: "Bearer " + actor.token } : {}),
      ...(raw !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: raw,
    signal: AbortSignal.timeout(20000),
  });
  return { http: res.status, ...(await res.json()) };
}
async function ok(...args) {
  const r = await request(...args);
  if (r.http >= 400 || r.error) throw Error(JSON.stringify(r.error));
  return r;
}
function signed(
  order,
  event = randomUUID(),
  stamp = Math.floor(Date.now() / 1000),
) {
  const raw = JSON.stringify({
    id: event,
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.total },
  });
  const mac = createHmac("sha256", process.env.WEBHOOK_SECRET)
    .update(stamp + "." + raw)
    .digest("hex");
  return [
    "/api/payments/webhook",
    null,
    raw,
    { "X-Signature": "t=" + stamp + ",v1=" + mac },
  ];
}
const status = (o, a, s) =>
  ok("/api/orders/" + o.id + "/status", a, { status: s });
const actors = (r, c, near, cap = 2) =>
  ok("/api/eval/actors", null, {
    restaurants: 1,
    riders: r,
    customers: c,
    near,
    rider_capacity: cap,
  });
const ping = (r, p) => ok("/api/riders/" + r.id + "/location", r, p);
const offers = async (r) =>
  (await ok("/api/riders/" + r.id + "/offers", r)).offers;
const accept = (r, f) =>
  ok("/api/riders/" + r.id + "/offers/" + f.offer_id + "/accept", r, {});
async function waitOffer(r) {
  for (let i = 0; i < 160; i++) {
    const f = (await offers(r))[0];
    if (f) return f;
    await sleep(100);
  }
  throw Error("offer wait exceeded");
}
async function ready(c, restaurant, delivery_location) {
  const o = await ok(
    "/api/orders",
    c,
    { restaurant_id: restaurant.id, total: 1299, delivery_location },
    { "Idempotency-Key": randomUUID() },
  );
  await ok(...signed(o));
  await status(o, restaurant, "ACCEPTED");
  await status(o, restaurant, "READY");
  return o;
}
module.exports = {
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
};
