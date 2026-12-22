import { z } from "zod";
import { Actor, fail, order, own, point, pool, tx, uuid } from "./core";
import { event, refreshRoute } from "./tracking";
import { capacityLock } from "./orders";
export const pingSchema = point.extend({
  recorded_at: z.iso.datetime({ offset: true }).optional(),
  sequence: z.number().int().nonnegative().safe().optional(),
});
export async function ping(a: Actor, id: string, input: unknown) {
  own(a, id);
  const b = pingSchema.parse(input);
  const result = await pool.query(
    `
    WITH receipt AS MATERIALIZED (
      SELECT statement_timestamp() AS now,coalesce($4::timestamptz,statement_timestamp()) AS recorded
    ), applied AS (
      INSERT INTO positions(rider_id,lat,lng,last_seen_at,recorded_at,sequence)
      SELECT $1,$2,$3,least(now,recorded),recorded,$5 FROM receipt
      WHERE recorded<=now+interval '5 seconds'
      ON CONFLICT(rider_id) DO UPDATE SET lat=excluded.lat,lng=excluded.lng,
        last_seen_at=excluded.last_seen_at,recorded_at=excluded.recorded_at,
        sequence=coalesce(excluded.sequence,positions.sequence)
      WHERE excluded.recorded_at>positions.recorded_at AND
        (excluded.sequence IS NULL OR positions.sequence IS NULL OR excluded.sequence>positions.sequence)
      RETURNING rider_id
    ), queued AS (
      INSERT INTO location_updates(order_id)
      SELECT o.id FROM orders o JOIN applied a ON a.rider_id=o.rider_id
      WHERE o.status IN ('READY','PICKED_UP')
    )
    SELECT now AS server_timestamp,recorded>now+interval '5 seconds' AS future,
      EXISTS(SELECT FROM applied) AS applied FROM receipt
  `,
    [id, b.lat, b.lng, b.recorded_at ?? null, b.sequence ?? null],
  );
  const { future, ...ack } = result.rows[0];
  if (future) fail(422, "FUTURE_POSITION");
  return ack;
}
export async function offers(a: Actor, id: string) {
  own(a, id);
  return {
    offers: (
      await pool.query(
        "SELECT f.id AS offer_id,order_id FROM offers f JOIN orders o ON o.id=f.order_id WHERE o.dispatch_status IS NULL AND o.dispatch_deadline>clock_timestamp() AND f.rider_id=$1 AND state='PENDING' AND expires_at>clock_timestamp() ORDER BY f.created_at",
        [id],
      )
    ).rows,
  };
}
export async function accept(a: Actor, id: string, offerId: string) {
  own(a, id);
  uuid.parse(offerId);
  return tx(async (db) => {
    const lookup =
      (
        await db.query(
          "SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2",
          [offerId, id],
        )
      ).rows[0] || fail(404, "OFFER_NOT_FOUND");
    const o = await order(db, lookup.order_id, true);
    await db.query("SELECT order_id FROM jobs WHERE order_id=$1 FOR UPDATE", [
      o.id,
    ]);
    const off = (
      await db.query("SELECT * FROM offers WHERE id=$1 FOR UPDATE", [offerId])
    ).rows[0];
    const result = {
      order_id: o.id,
      rider_id: id,
      offer_id: offerId,
      status: o.status,
    };
    if (off.state === "ACCEPTED") return result;
    if (o.dispatch_status === "FAILED") fail(409, "DISPATCH_FAILED");
    if (off.state === "EXPIRED") fail(409, "OFFER_EXPIRED");
    if (off.state !== "PENDING" || o.status !== "READY" || o.rider_id)
      fail(409, "OFFER_CLOSED");
    await capacityLock(db, id);
    const slot = await db.query(
      "SELECT slot_no FROM slots WHERE rider_id=$1 AND offer_id=$2 FOR UPDATE",
      [id, offerId],
    );
    if (!slot.rowCount) fail(409, "RESERVATION_LOST");
    const changed = await db.query(
      `WITH t AS MATERIALIZED (SELECT clock_timestamp() AS at)
 UPDATE offers SET state='ACCEPTED',accepted_at=t.at FROM t WHERE id=$1 AND expires_at>t.at AND (SELECT dispatch_deadline FROM orders WHERE id=offers.order_id)>t.at AND EXISTS (SELECT 1 FROM positions WHERE rider_id=$2 AND last_seen_at>t.at-interval '60 seconds') RETURNING accepted_at`,
      [offerId, id],
    );
    if (!changed.rowCount) {
      const expired = (
        await db.query(
          "SELECT expires_at<=clock_timestamp() AS expired FROM offers WHERE id=$1",
          [offerId],
        )
      ).rows[0].expired;
      if (
        await db
          .query(
            "SELECT 1 FROM orders WHERE id=$1 AND dispatch_deadline<=clock_timestamp()",
            [o.id],
          )
          .then((r) => r.rowCount)
      )
        fail(409, "DISPATCH_FAILED");
      fail(409, expired ? "OFFER_EXPIRED" : "RIDER_OFFLINE");
    }
    await db.query(
      "UPDATE slots SET offer_id=NULL,order_id=$2 WHERE offer_id=$1",
      [offerId, o.id],
    );
    await db.query(
      "INSERT INTO assignments(order_id,rider_id,offer_id,assigned_at) VALUES($1,$2,$3,$4)",
      [o.id, id, offerId, changed.rows[0].accepted_at],
    );
    await db.query(
      "UPDATE orders SET rider_id=$2,updated_at=clock_timestamp() WHERE id=$1",
      [o.id, id],
    );
    await db.query("DELETE FROM jobs WHERE order_id=$1", [o.id]);
    await refreshRoute(db, id);
    await event(db, o.id, "assigned");
    return result;
  });
}
