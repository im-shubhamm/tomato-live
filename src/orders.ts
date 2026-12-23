import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  Actor,
  DB,
  dispatchSeconds,
  access,
  fail,
  order,
  point,
  role,
  secret,
  tx,
  uuid,
} from "./core";
import { requestFields } from "./request-body";
import { event, refreshRoute, flushLocation } from "./tracking";
const money = z.number().int().positive().max(2147483647);
const item = z.strictObject({
  name: z.string().trim().min(1).max(120),
  quantity: z.number().int().min(1).max(10000),
  price: money.optional(),
  unit_price: money.optional(),
});
export const createSchema = z.strictObject({
  restaurant_id: uuid,
  items: z.array(item).min(1).max(100).optional(),
  total: money.optional(),
  delivery_location: point.optional(),
});
const digest = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
export async function create(
  a: Actor,
  key: string | undefined,
  input: unknown,
) {
  role(a, "customer");
  if (!key || key.length > 200) fail(400, "INVALID_IDEMPOTENCY_KEY");
  const b = createSchema.parse(input);
  const items = (b.items || []).map((i) => {
    if (i.price && i.unit_price && i.price !== i.unit_price)
      fail(422, "PRICE_MISMATCH");
    return {
      name: i.name,
      quantity: i.quantity,
      price: i.price ?? i.unit_price ?? 100,
    };
  });
  const total = money.parse(
    items.length
      ? items.reduce((n, i) => n + i.quantity * i.price, 0)
      : b.total,
  );
  if (b.total && b.total !== total) fail(422, "TOTAL_MISMATCH");
  const hash = digest(
    JSON.stringify([
      b.restaurant_id,
      items,
      total,
      b.delivery_location || null,
    ]),
  );
  return tx(async (db) => {
    const ins = await db.query(
      "INSERT INTO idempotency(customer_id,key,digest) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [a.sub, key, hash],
    );
    if (!ins.rowCount) {
      const r = (
        await db.query(
          "SELECT * FROM idempotency WHERE customer_id=$1 AND key=$2",
          [a.sub, key],
        )
      ).rows[0];
      if (r.digest !== hash) fail(409, "IDEMPOTENCY_CONFLICT");
      return r.response;
    }
    const loc = async (id: string, role: string) =>
      (
        await db.query("SELECT lat,lng FROM actors WHERE id=$1 AND role=$2", [
          id,
          role,
        ])
      ).rows[0] || fail(404, "ACTOR_NOT_FOUND");
    const pickup = await loc(b.restaurant_id, "restaurant"),
      drop = b.delivery_location || (await loc(a.sub, "customer"));
    const id = (
      await db.query(
        "INSERT INTO orders(customer_id,restaurant_id,total,pickup,dropoff) VALUES($1,$2,$3,$4,$5) RETURNING id",
        [a.sub, b.restaurant_id, total, pickup, drop],
      )
    ).rows[0].id;
    for (const [n, i] of items.entries())
      await db.query("INSERT INTO order_items VALUES($1,$2,$3,$4,$5)", [
        id,
        n,
        i.name,
        i.quantity,
        i.price,
      ]);
    await db.query(
      "INSERT INTO history(order_id,actor_id,status) VALUES($1,$2,'PLACED')",
      [id, a.sub],
    );
    const s = await event(db, id, "status");
    await db.query(
      "UPDATE idempotency SET response=$3 WHERE customer_id=$1 AND key=$2",
      [a.sub, key, s],
    );
    return s;
  });
}
const edges: Record<string, Record<string, string[]>> = {
  PLACED: {
    ACCEPTED: ["restaurant", "admin"],
    CANCELLED: ["customer", "restaurant", "admin"],
  },
  ACCEPTED: {
    READY: ["restaurant", "admin"],
    CANCELLED: ["restaurant", "admin"],
  },
  READY: { PICKED_UP: ["rider"], CANCELLED: ["restaurant", "admin"] },
  PICKED_UP: { DELIVERED: ["rider"] },
};
export const statusSchema = z.strictObject({
  status: z.enum([
    "PLACED",
    "ACCEPTED",
    "READY",
    "PICKED_UP",
    "DELIVERED",
    "CANCELLED",
  ]),
});
export async function capacityLock(db: DB, id: string) {
  await db.query("SELECT id FROM actors WHERE id=$1 FOR NO KEY UPDATE", [id]);
}
export async function transition(a: Actor, id: string, input: unknown) {
  const { status } = statusSchema.parse(input);
  return tx(async (db) => {
    const o = await order(db, id, true);
    access(a, o);
    const roles = edges[o.status]?.[status];
    if (!roles) fail(409, "INVALID_TRANSITION");
    role(a, ...roles);
    if (status === "ACCEPTED" && o.payment_status !== "PAID")
      fail(409, "PAYMENT_REQUIRED");
    if (o.rider_id) await flushLocation(db, o.id);
    await db.query(
      "UPDATE orders SET status=$2,updated_at=clock_timestamp(),ready_at=CASE WHEN $2='READY' THEN statement_timestamp() ELSE ready_at END,dispatch_deadline=CASE WHEN $2='READY' THEN statement_timestamp()+$3*interval '1 second' ELSE dispatch_deadline END,refund_review=refund_review OR ($2='CANCELLED' AND payment_status='PAID') WHERE id=$1",
      [id, status, dispatchSeconds],
    );
    await db.query(
      "INSERT INTO history(order_id,actor_id,previous,status) VALUES($1,$2,$3,$4)",
      [id, a.sub, o.status, status],
    );
    if (status === "READY")
      await db.query("INSERT INTO jobs(order_id) VALUES($1)", [id]);
    const terminal = ["CANCELLED", "DELIVERED"].includes(status);
    if (terminal) {
      await db.query("DELETE FROM jobs WHERE order_id=$1", [id]);
      const off = (
        await db.query(
          "UPDATE offers SET state='CANCELLED' WHERE order_id=$1 AND state='PENDING' RETURNING id,rider_id",
          [id],
        )
      ).rows[0];
      const rider = o.rider_id || off?.rider_id;
      if (rider) {
        await capacityLock(db, rider);
        await db.query(
          "UPDATE slots SET order_id=NULL,offer_id=NULL WHERE order_id=$1 OR offer_id=$2",
          [id, off?.id || null],
        );
        await db.query(
          "UPDATE assignments SET released_at=clock_timestamp() WHERE order_id=$1 AND released_at IS NULL",
          [id],
        );
        if (!o.rider_id) await refreshRoute(db, rider);
      }
    }
    if (o.rider_id && !terminal) await capacityLock(db, o.rider_id);
    if (o.rider_id) await refreshRoute(db, o.rider_id);
    return event(db, id, terminal ? "terminal" : "status");
  });
}
export const paySchema = z.strictObject({
  id: z.string().min(1).max(200),
  type: z.literal("payment.succeeded"),
  data: z.strictObject({ order_id: uuid, amount: money }),
});
export async function payment(raw: Buffer, header?: string) {
  const match = /^t=(\d{1,12}),v1=([0-9a-fA-F]{64})$/.exec(header || "");
  if (
    !match ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(match[1])) > 300
  )
    fail(401, "INVALID_SIGNATURE");
  const expected = createHmac("sha256", secret)
    .update(match[1] + ".")
    .update(raw)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(match[2], "hex")))
    fail(401, "INVALID_SIGNATURE");
  let body;
  try {
    body = JSON.parse(raw.toString());
  } catch {
    fail(400, "INVALID_JSON");
  }
  const b = paySchema.parse(
    requestFields(
      body,
      z.toJSONSchema(paySchema) as Parameters<typeof requestFields>[1],
    ),
  );
  return tx(async (db) => {
    const o = await order(db, b.data.order_id, true);
    if (b.data.amount !== o.total) fail(409, "AMOUNT_MISMATCH");
    const r = await db.query(
      "INSERT INTO payments(id,order_id,digest,amount) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [b.id, o.id, digest(raw), b.data.amount],
    );
    if (!r.rowCount) fail(409, "PAYMENT_CONFLICT");
    await db.query(
      "UPDATE orders SET payment_status='PAID',refund_review=(status='CANCELLED'),updated_at=clock_timestamp() WHERE id=$1",
      [o.id],
    );
    return event(db, o.id, "payment");
  });
}
