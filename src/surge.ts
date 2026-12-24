import { DB } from "./core";
export const surge = process.env.ENABLE_SURGE === "true";
export async function pressure(db: DB) {
  if (!surge) return;
  const lock = (
    await db.query("SELECT pg_try_advisory_xact_lock(734821) AS ok")
  ).rows[0];
  if (!lock.ok) return;
  await db.query(`WITH demand AS (
 SELECT dispatch_zone((pickup->>'lat')::float8,(pickup->>'lng')::float8) AS zone,count(*)::int AS n
 FROM orders WHERE status='READY' AND dispatch_status IS NULL AND rider_id IS NULL AND ready_at>now()-interval '15 minutes' GROUP BY 1
 ), supply AS (
 SELECT dispatch_zone(p.lat,p.lng) AS zone,count(*)::int AS n FROM positions p JOIN slots s USING(rider_id)
 WHERE last_seen_at>now()-interval '60 seconds' AND num_nonnulls(s.offer_id,s.order_id)=0 GROUP BY 1
 ), zones AS (SELECT zone FROM demand UNION SELECT zone FROM supply UNION SELECT zone FROM zone_pressure),
 observed AS (SELECT z.zone,coalesce(d.n,0) AS backlog,coalesce(s.n,0) AS free_slots,coalesce(d.n,0)::float8/greatest(1,coalesce(s.n,0)) AS raw FROM zones z LEFT JOIN demand d USING(zone) LEFT JOIN supply s USING(zone)),
 smoothed AS (SELECT o.*,CASE WHEN p.ratio IS NULL THEN raw WHEN p.ratio < 1e-12 THEN 0.5*raw ELSE 0.5*p.ratio+0.5*raw END AS ratio,coalesce(p.hot,false) AS prior FROM observed o LEFT JOIN zone_pressure p USING(zone))
 INSERT INTO zone_pressure SELECT zone,backlog,free_slots,ratio,CASE WHEN prior THEN ratio>0.8 ELSE ratio>=1.25 END,clock_timestamp() FROM smoothed
 ON CONFLICT(zone) DO UPDATE SET backlog=excluded.backlog,free_slots=excluded.free_slots,ratio=excluded.ratio,hot=excluded.hot,at=excluded.at`);
}
