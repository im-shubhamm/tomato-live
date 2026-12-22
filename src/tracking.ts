import { Actor, DB, Point, access, distance, order, pool, tx } from "./core";
import { Request, Response } from "express";
import { Client } from "pg";
import { database } from "./core";
import { EventEmitter } from "node:events";
import { counters } from "./metrics";
export const batching = process.env.ENABLE_BATCHING === "true";
type Stop = { id: string; point: Point; kind: "pickup" | "dropoff" };
type Trip = { id: string; pickup: Point; dropoff: Point; status: string };
function stops(t: Trip): Stop[] {
  const drop: Stop = { id: t.id, kind: "dropoff", point: t.dropoff };
  return t.status === "PICKED_UP"
    ? [drop]
    : [{ id: t.id, kind: "pickup", point: t.pickup }, drop];
}
function length(p: Point, path: Stop[]) {
  let total = 0;
  for (const s of path) {
    total += distance(p, s.point);
    p = s.point;
  }
  return total;
}
export function route(start: Point, trips: Trip[]) {
  const first = trips[0] ? stops(trips[0]) : [];
  if (trips.length < 2) return first;
  const next = stops(trips[1]);
  let best = [...first, ...next],
    cost = length(start, best);
  for (let i = 0; i <= first.length; i++) {
    for (let j = i + 1; j <= first.length + 1; j++) {
      const path = first.slice();
      path.splice(i, 0, next[0]);
      if (next[1]) path.splice(j, 0, next[1]);
      const n = length(start, path);
      const end = path.findIndex(
        (s) => s.id === trips[0].id && s.kind === "dropoff",
      );
      if (
        n < cost &&
        length(start, path.slice(0, end + 1)) <=
          1.2 * length(start, first) + 200
      ) {
        best = path;
        cost = n;
      }
    }
  }
  return best;
}
export async function snapshot(db: DB, id: string) {
  const o = await order(db, id);
  const terminal = ["DELIVERED", "CANCELLED", "DISPATCH_FAILED"].includes(
    o.status,
  );
  const p =
    o.rider_id && !terminal
      ? (
          await db.query(
            "SELECT lat,lng,last_seen_at,last_seen_at>clock_timestamp()-interval '60 seconds' AS fresh FROM positions WHERE rider_id=$1",
            [o.rider_id],
          )
        ).rows[0]
      : null;
  const at = (await db.query("SELECT clock_timestamp() AS at")).rows[0]
    .at as Date;
  let eta: number | null = o.status === "DELIVERED" ? 0 : null;
  let routeEstimate = eta;
  if (p?.fresh) {
    let path = stops(o as Trip);
    if (batching) {
      const r = (
        await db.query("SELECT stops FROM rider_routes WHERE rider_id=$1", [
          o.rider_id,
        ])
      ).rows[0];
      if (r?.stops.some((s: Stop) => s.id === id)) path = r.stops;
    }
    const end = path.findIndex((s) => s.id === id && s.kind === "dropoff");
    const remaining = path.slice(0, end + 1);
    eta = Math.ceil(
      (length(p as Point, remaining) * 1.3) / 6 +
        remaining.reduce((n, s) => n + (s.kind === "pickup" ? 90 : 35), 0),
    );
    routeEstimate = eta;
    const prior = (
      await db.query(
        "SELECT body FROM events WHERE order_id=$1 ORDER BY version DESC LIMIT 1",
        [id],
      )
    ).rows[0]?.body;
    if (
      prior?.status === o.status &&
      prior.rider_id === o.rider_id &&
      typeof prior.eta_seconds === "number"
    ) {
      if (
        prior.latest_location?.last_seen_at === p.last_seen_at.toISOString() &&
        prior.route_estimate_seconds === eta
      )
        eta = prior.eta_seconds;
      else
        eta += Math.round(
          Math.max(-30, Math.min(30, (prior.eta_seconds - eta) * 0.2)),
        );
    }
  }
  return {
    ...o,
    order_id: id,
    timestamp: at,
    latest_location: p || null,
    eta_seconds: eta,
    route_estimate_seconds: routeEstimate,
    estimated_delivery_at:
      eta === null ? null : new Date(at.getTime() + eta * 1000),
    eta_basis: "distance_1.3x_at_6mps_plus_service",
  };
}
export async function event(db: DB, id: string, kind: string) {
  await db.query("UPDATE orders SET version=version+1 WHERE id=$1", [id]);
  const s = await snapshot(db, id);
  await db.query(
    "INSERT INTO events(order_id,version,kind,body) VALUES($1,$2,$3,$4)",
    [id, s.version, kind, s],
  );
  await db.query("SELECT pg_notify('tomato_tracking',$1)", [id]);
  return s;
}
const bus = new EventEmitter();
bus.setMaxListeners(0);
let listener: Client | undefined,
  stopped = false;
export async function listen() {
  if (stopped) return;
  const c = new Client({ connectionString: database });
  listener = c;
  c.on("error", () => {});
  c.on("end", () => {
    if (!stopped) setTimeout(() => void listen(), 1000).unref();
  });
  c.on("notification", (n) => {
    if (n.payload) bus.emit(n.payload);
  });
  try {
    await c.connect();
    await c.query("LISTEN tomato_tracking");
  } catch {
    await c.end().catch(() => {});
  }
}
export async function stopListen() {
  stopped = true;
  bus.emit("shutdown");
  await listener?.end().catch(() => {});
}
export async function stream(
  req: Request,
  res: Response,
  a: Actor,
  id: string,
) {
  const initial = await tx(async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const o = await snapshot(db, id);
    access(a, o, true);
    return o;
  });
  const last = req.get("Last-Event-ID");
  let cursor = Number(last || 0),
    closed = false,
    busy = false,
    dirty = false;
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  counters.active_streams++;
  function send(kind: string, s: Record<string, unknown>) {
    if (closed) return;
    cursor = Number(s.version);
    if (
      !res.write(
        "id: " +
          cursor +
          "\nevent: " +
          kind +
          "\ndata: " +
          JSON.stringify(s) +
          "\n\n",
      )
    )
      res.end();
    if (
      s.status === "DELIVERED" ||
      s.status === "CANCELLED" ||
      s.status === "DISPATCH_FAILED"
    )
      res.end();
  }
  let fresh = initial.latest_location?.fresh,
    eta = initial.eta_seconds;
  async function catchUp() {
    if (busy) {
      dirty = true;
      return;
    }
    busy = true;
    try {
      do {
        dirty = false;
        if (closed || res.writableEnded) return;
        if (a.exp * 1000 <= Date.now()) {
          res.end();
          return;
        }
        const rows = (
          await pool.query(
            "SELECT version,kind,body FROM events WHERE order_id=$1 AND version>$2 ORDER BY version LIMIT 64",
            [id, cursor],
          )
        ).rows;
        if (rows.length && rows[0].version !== cursor + 1) {
          send("snapshot", await tx((db) => snapshot(db, id)));
          return;
        }
        for (const r of rows) {
          fresh = r.body.latest_location?.fresh;
          eta = r.body.eta_seconds;
          send(r.kind, r.body);
          if (res.writableEnded) return;
        }
        if (rows.length === 64) dirty = true;
        if (!rows.length && cursor < initial.version) {
          send("snapshot", await tx((db) => snapshot(db, id)));
          return;
        }
        if (!rows.length && fresh) {
          const s = await tx((db) => snapshot(db, id));
          if (
            s.version === cursor &&
            (!s.latest_location?.fresh || eta !== s.eta_seconds)
          ) {
            fresh = s.latest_location?.fresh;
            eta = s.eta_seconds;
            send("eta", s);
          }
        }
      } while (dirty);
    } catch {
      res.end();
    } finally {
      busy = false;
    }
  }
  const wake = () => void catchUp(),
    end = () => res.end();
  bus.on(id, wake);
  bus.on("shutdown", end);
  const timer = setInterval(wake, 1000),
    beat = setInterval(() => {
      if (!res.write(": heartbeat\n\n")) res.end();
    }, 15000);
  res.on("close", () => {
    closed = true;
    counters.active_streams--;
    clearInterval(timer);
    clearInterval(beat);
    bus.off(id, wake);
    bus.off("shutdown", end);
  });
  if (
    !last ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    cursor >= initial.version
  )
    send("snapshot", initial);
  wake();
}
// Called under the capacity lock. Include pending commitments for route planning.
export async function refreshRoute(db: DB, rider: string) {
  if (!batching) return;
  const trips = (
    await db.query(
      `SELECT o.id,o.pickup,o.dropoff,o.status FROM slots s LEFT JOIN offers f ON f.id=s.offer_id JOIN orders o ON o.id=coalesce(s.order_id,f.order_id) WHERE s.rider_id=$1 ORDER BY o.ready_at,o.id`,
      [rider],
    )
  ).rows as Trip[];
  const p = (
    await db.query("SELECT lat,lng FROM positions WHERE rider_id=$1", [rider])
  ).rows[0];
  if (!p) return;
  const path =
    trips.length === 2 ? route(p as Point, trips) : trips.flatMap(stops);
  const ordinary = trips.flatMap(stops);
  await db.query(
    "INSERT INTO rider_routes(rider_id,stops,batched) VALUES($1,$2,$3) ON CONFLICT(rider_id) DO UPDATE SET stops=excluded.stops,batched=excluded.batched,updated_at=clock_timestamp()",
    [
      rider,
      JSON.stringify(path),
      trips.length === 2 &&
        length(p as Point, path) < length(p as Point, ordinary),
    ],
  );
}

// Caller owns the order lock. Coalesce queued pings to its latest committed position.
export async function flushLocation(db: DB, id: string) {
  const removed = await db.query(
    "DELETE FROM location_updates WHERE order_id=$1",
    [id],
  );
  if (
    removed.rowCount &&
    (
      await db.query(
        "SELECT 1 FROM orders WHERE id=$1 AND status IN ('READY','PICKED_UP') AND rider_id IS NOT NULL",
        [id],
      )
    ).rowCount
  )
    await event(db, id, "location");
}
export async function drainLocations() {
  await tx(async (db) => {
    const batch = await db.query(
      "SELECT o.id FROM orders o JOIN (SELECT DISTINCT order_id FROM (SELECT order_id FROM location_updates ORDER BY id LIMIT 128) q) d ON o.id=d.order_id ORDER BY o.id LIMIT 16 FOR UPDATE OF o SKIP LOCKED",
    );
    for (const row of batch.rows) await flushLocation(db, row.id);
  });
}
