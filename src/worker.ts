import {
  DB,
  dispatchPool,
  order,
  pool,
  radius,
  spatial,
  tx,
  uid,
} from "./core";
import { pressure, surge } from "./surge";
import { refreshRoute, event, drainLocations } from "./tracking";
import { capacityLock } from "./orders";
export const geoCondition =
  spatial === "postgis"
    ? "ST_DWithin(p.point,ST_SetSRID(ST_MakePoint($2,$1),4326)::geography,$3)"
    : "ll_to_earth(p.lat,p.lng) <@ earth_box(ll_to_earth($1,$2),$3) AND earth_distance(ll_to_earth(p.lat,p.lng),ll_to_earth($1,$2))<=$3";
const dist =
  spatial === "postgis"
    ? "ST_Distance(p.point,ST_SetSRID(ST_MakePoint($2,$1),4326)::geography)"
    : "earth_distance(ll_to_earth(p.lat,p.lng),ll_to_earth($1,$2))";
export async function processJob(db: DB, id: string, token: string) {
  const o = await order(db, id, true);
  const job = (
    await db.query(
      "SELECT * FROM jobs WHERE order_id=$1 AND token=$2 AND run_at>clock_timestamp() FOR UPDATE",
      [id, token],
    )
  ).rows[0];
  if (!job) return;
  const schedule = async (reason: string, delay: number, nextRound = false) =>
    db.query(
      "UPDATE jobs SET token=NULL,reason=$2,run_at=least((SELECT dispatch_deadline FROM orders WHERE id=$1),clock_timestamp()+$3*interval '1 millisecond'),round=round+$4,failures=0 WHERE order_id=$1",
      [id, reason, delay, nextRound ? 1 : 0],
    );
  if (o.status !== "READY" || o.rider_id || o.dispatch_status === "FAILED") {
    await db.query("DELETE FROM jobs WHERE order_id=$1", [id]);
    return;
  }
  const pending = (
    await db.query(
      "SELECT *,expires_at<=clock_timestamp() AS due FROM offers WHERE order_id=$1 AND state='PENDING' FOR UPDATE",
      [id],
    )
  ).rows[0];
  if (
    (
      await db.query(
        "SELECT 1 FROM orders WHERE id=$1 AND dispatch_deadline<=clock_timestamp()",
        [id],
      )
    ).rowCount
  ) {
    if (pending) {
      await db.query("UPDATE offers SET state='EXPIRED' WHERE id=$1", [
        pending.id,
      ]);
      await capacityLock(db, pending.rider_id);
      await db.query("UPDATE slots SET offer_id=NULL WHERE offer_id=$1", [
        pending.id,
      ]);
      await refreshRoute(db, pending.rider_id);
    }
    await db.query(
      "UPDATE orders SET dispatch_status='FAILED',updated_at=clock_timestamp(),refund_review=(payment_status='PAID') WHERE id=$1",
      [id],
    );
    await db.query(
      "INSERT INTO history(order_id,previous,status,dispatch_status) VALUES($1,'READY','READY','FAILED')",
      [id],
    );
    await db.query("DELETE FROM jobs WHERE order_id=$1", [id]);
    await event(db, id, "dispatch_failed");
    return;
  }
  if (pending) {
    if (pending.due) {
      await db.query("UPDATE offers SET state='EXPIRED' WHERE id=$1", [
        pending.id,
      ]);
      await capacityLock(db, pending.rider_id);
      await db.query("UPDATE slots SET offer_id=NULL WHERE offer_id=$1", [
        pending.id,
      ]);
      await refreshRoute(db, pending.rider_id);
      await schedule("OFFER_TIMEOUT", 0);
      return;
    }
    await db.query(
      "UPDATE jobs SET token=NULL,run_at=least($2,(SELECT dispatch_deadline FROM orders WHERE id=$1)) WHERE order_id=$1",
      [id, pending.expires_at],
    );
    return;
  }
  const candidates = (
    await db.query(
      `WITH supply AS MATERIALIZED (
       SELECT rider_id,count(*) FILTER (WHERE order_id IS NOT NULL OR offer_id IS NOT NULL) AS held
       FROM slots GROUP BY rider_id HAVING bool_or(order_id IS NULL AND offer_id IS NULL)
       ) SELECT p.rider_id,${dist} AS distance FROM positions p JOIN supply USING (rider_id) WHERE ${geoCondition} AND last_seen_at>clock_timestamp()-interval '60 seconds' AND NOT EXISTS(SELECT 1 FROM offers f WHERE f.order_id=$4 AND f.round=$5 AND f.rider_id=p.rider_id) ORDER BY distance,${surge ? "supply.held," : ""}p.rider_id LIMIT 16`,
      [o.pickup.lat, o.pickup.lng, radius, id, job.round],
    )
  ).rows;
  for (const c of candidates) {
    const actor = await db.query(
      "SELECT id FROM actors WHERE id=$1 FOR NO KEY UPDATE SKIP LOCKED",
      [c.rider_id],
    );
    if (!actor.rowCount) continue;
    const eligible = (
      await db.query(
        `SELECT ${dist} AS distance FROM positions p WHERE ${geoCondition} AND rider_id=$4 AND last_seen_at>clock_timestamp()-interval '60 seconds' FOR SHARE`,
        [o.pickup.lat, o.pickup.lng, radius, c.rider_id],
      )
    ).rows[0];
    if (!eligible) continue;
    const slot = (
      await db.query(
        "SELECT slot_no FROM slots WHERE rider_id=$1 AND order_id IS NULL AND offer_id IS NULL ORDER BY slot_no LIMIT 1 FOR UPDATE",
        [c.rider_id],
      )
    ).rows[0];
    if (!slot) continue;
    const offer = (
      await db.query(
        `WITH t AS MATERIALIZED(SELECT clock_timestamp() AS at) INSERT INTO offers(order_id,rider_id,round,distance_m,state,created_at,expires_at) SELECT $1,$2,$3,$4,'PENDING',at,at+interval '30 seconds' FROM t WHERE at<(SELECT dispatch_deadline FROM orders WHERE id=$1) RETURNING id,expires_at`,
        [id, c.rider_id, job.round, eligible.distance],
      )
    ).rows[0];
    if (!offer) {
      await schedule("DEADLINE", 0);
      return;
    }
    await db.query(
      "UPDATE slots SET offer_id=$3 WHERE rider_id=$1 AND slot_no=$2",
      [c.rider_id, slot.slot_no, offer.id],
    );
    await refreshRoute(db, c.rider_id);
    await db.query(
      "UPDATE jobs SET token=NULL,reason='AWAITING_RIDER',run_at=least($2,(SELECT dispatch_deadline FROM orders WHERE id=$1)),failures=0 WHERE order_id=$1",
      [id, offer.expires_at],
    );
    return;
  }
  const hot =
    surge &&
    (
      await db.query(
        "SELECT hot FROM zone_pressure WHERE zone=dispatch_zone($1,$2)",
        [o.pickup.lat, o.pickup.lng],
      )
    ).rows[0]?.hot;
  await schedule(
    candidates.length ? "CONTENTION" : "NO_AVAILABLE_RIDER",
    candidates.length ? 100 : hot ? 250 : 500 + Math.random() * 700,
    !candidates.length,
  );
}
let stopping = false;
export function stopWorker() {
  stopping = true;
}
async function locationWorker() {
  while (!stopping) {
    try {
      await drainLocations();
    } catch {
      console.error("location worker database unavailable");
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}
export async function worker() {
  await Promise.all([dispatchWorker(), locationWorker()]);
}
async function dispatchWorker() {
  const id = uid();
  let maintenance = 0;
  let loopMs = 0;
  while (!stopping) {
    const started = performance.now();
    try {
      if (Date.now() > maintenance) {
        // Sample checkout latency without holding either resource during the other probe.
        for (const [name, connections] of [
          ["api", pool],
          ["dispatch", dispatchPool],
        ] as const) {
          const waiting = connections.waitingCount;
          const probeStart = performance.now();
          void connections
            .connect()
            .then((db) => {
              db.release();
              console.log(
                JSON.stringify({
                  event: "pool_sample",
                  name,
                  waiting,
                  checkout_ms: +(performance.now() - probeStart).toFixed(2),
                }),
              );
            })
            .catch(() => console.error("pool probe timed out"));
        }
        console.log(
          JSON.stringify({
            event: "dispatch_loop_sample",
            peak_work_ms: loopMs,
          }),
        );
        loopMs = 0;
        await tx(pressure, dispatchPool);
        await dispatchPool.query(
          "INSERT INTO heartbeat VALUES($1,clock_timestamp()) ON CONFLICT(id) DO UPDATE SET at=excluded.at",
          [id],
        );
        await dispatchPool.query(
          "DELETE FROM events WHERE at<clock_timestamp()-interval '24 hours'",
        );
        await dispatchPool.query(
          "DELETE FROM heartbeat WHERE at<clock_timestamp()-interval '1 day'",
        );
        maintenance = Date.now() + 5000;
      }
      const claim =
        await dispatchPool.query(`WITH due AS (SELECT j.order_id FROM jobs j ${surge ? "JOIN orders o ON o.id=j.order_id LEFT JOIN zone_pressure z ON z.zone=dispatch_zone((o.pickup->>'lat')::float8,(o.pickup->>'lng')::float8)" : ""} WHERE run_at<=clock_timestamp() ORDER BY run_at ${surge ? "- CASE WHEN z.hot THEN interval '400 milliseconds' ELSE interval '0 seconds' END" : ""} LIMIT 8 FOR UPDATE OF j SKIP LOCKED)
 UPDATE jobs j SET token=gen_random_uuid(),run_at=clock_timestamp()+interval '8 seconds' FROM due WHERE j.order_id=due.order_id RETURNING j.order_id,j.token`);
      await Promise.all(
        claim.rows.map(async (j) => {
          try {
            await tx((db) => processJob(db, j.order_id, j.token), dispatchPool);
          } catch (e) {
            console.error(
              JSON.stringify({
                event: "job_retry",
                order: j.order_id,
                code: (e as { code?: string }).code,
              }),
            );
            await dispatchPool.query(
              "UPDATE jobs SET token=NULL,reason='ERROR',failures=failures+1,run_at=clock_timestamp()+least(30,1+failures)*interval '1 second' WHERE order_id=$1 AND token=$2",
              [j.order_id, j.token],
            );
          }
        }),
      );
      if (claim.rowCount === 8) continue;
    } catch {
      console.error("worker database unavailable");
    } finally {
      loopMs = Math.max(loopMs, Math.round(performance.now() - started));
    }
    await new Promise((r) => setTimeout(r, 100 + Math.random() * 100));
  }
}
