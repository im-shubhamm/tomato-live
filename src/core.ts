import { Pool, PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { createSecretKey, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";
export type DB = PoolClient;
function required(name: string, min = 1) {
  const v = process.env[name];
  if (!v || v.length < min) throw Error("Missing or short " + name);
  return v;
}
export const secret = required("WEBHOOK_SECRET"),
  jwtKey = createSecretKey(Buffer.from(required("JWT_SECRET", 32)));
export const spatial = z
  .enum(["postgis", "earthdistance"])
  .parse(process.env.SPATIAL_ENGINE || "postgis");
export const radius = z.coerce
  .number()
  .positive()
  .max(100000)
  .parse(process.env.RADIUS_M || 5000);
export const dispatchSeconds = z.coerce
  .number()
  .int()
  .min(1)
  .max(604800)
  .parse(process.env.DISPATCH_TIMEOUT_SECONDS || 900);
export const database = required("DATABASE_URL");
const connectionOptions = {
  connectionString: database,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
  idle_in_transaction_session_timeout: 15000,
};
export const pool = new Pool({ ...connectionOptions, max: 12 });
export const dispatchPool = new Pool({ ...connectionOptions, max: 8 });
dispatchPool.on("error", () =>
  console.error("dispatch database connection lost"),
);
pool.on("error", () => console.error("database connection lost"));
export async function tx<T>(
  f: (db: DB) => Promise<T>,
  connections = pool,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const db = await connections.connect();
    try {
      await db.query("BEGIN");
      const result = await f(db);
      await db.query("COMMIT");
      return result;
    } catch (e) {
      await db.query("ROLLBACK");
      if (
        attempt >= 3 ||
        !["40001", "40P01"].includes((e as { code: string }).code)
      )
        throw e;
    } finally {
      db.release();
    }
  }
}
export async function migrate() {
  await tx(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(712301)");
    await db.query(
      "CREATE TABLE IF NOT EXISTS migrations(version int PRIMARY KEY,engine text NOT NULL)",
    );
    const row = (
      await db.query("SELECT engine FROM migrations WHERE version=1")
    ).rows[0];
    if (row) {
      if (row.engine !== spatial) throw Error("Spatial engine mismatch");
    } else {
      for (const file of ["001", spatial])
        await db.query(readFileSync("db/" + file + ".sql", "utf8"));
      await db.query("INSERT INTO migrations VALUES(1,$1)", [spatial]);
    }
    if (
      !(await db.query("SELECT 1 FROM migrations WHERE version=2")).rowCount
    ) {
      await db.query(readFileSync("db/002.sql", "utf8"));
      await db.query("INSERT INTO migrations VALUES(2,$1)", [spatial]);
    }
    if (
      !(await db.query("SELECT 1 FROM migrations WHERE version=3")).rowCount
    ) {
      await db.query(readFileSync("db/003.sql", "utf8"));
      await db.query("INSERT INTO migrations VALUES(3,$1)", [spatial]);
    }
    if (
      !(await db.query("SELECT 1 FROM migrations WHERE version=4")).rowCount
    ) {
      await db.query("SELECT set_config('tomato.dispatch_seconds',$1,true)", [
        String(dispatchSeconds),
      ]);
      await db.query(readFileSync("db/004.sql", "utf8"));
      await db.query("INSERT INTO migrations VALUES(4,$1)", [spatial]);
    }
    if (
      !(await db.query("SELECT 1 FROM migrations WHERE version=5")).rowCount
    ) {
      await db.query(readFileSync("db/005.sql", "utf8"));
      await db.query("INSERT INTO migrations VALUES(5,$1)", [spatial]);
    }
  });
}
export class Fault extends Error {
  constructor(
    public http: number,
    public code: string,
    message: string = code,
  ) {
    super(message);
  }
}
export function fail(http: number, code: string, msg?: string): never {
  throw new Fault(http, code, msg);
}
export const uuid = z.uuid(),
  point = z.strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  });
export type Point = z.infer<typeof point>;
const identities = z.object({
  sub: uuid,
  role: z.enum(["admin", "rider", "restaurant", "customer"]),
  exp: z.number(),
});
export type Actor = z.infer<typeof identities>;
export function token(id: string, role: string) {
  return jwt.sign({ role }, jwtKey, {
    algorithm: "HS256",
    issuer: "tomato",
    audience: "tomato-api",
    subject: id,
    expiresIn: "24h",
  });
}
export function identify(header?: string): Actor {
  try {
    if (!header?.startsWith("Bearer ")) throw Error();
    return identities.parse(
      jwt.verify(header.slice(7), jwtKey, {
        algorithms: ["HS256"],
        issuer: "tomato",
        audience: "tomato-api",
      }),
    );
  } catch {
    return fail(401, "INVALID_TOKEN");
  }
}
export function role(a: Actor, ...allow: string[]) {
  if (!allow.includes(a.role)) fail(403, "FORBIDDEN");
}
export function own(a: Actor, id: string) {
  role(a, "rider");
  if (a.sub !== uuid.parse(id)) fail(403, "FORBIDDEN");
}
export async function order(db: DB, id: string, lock = false) {
  const r = (
    await db.query(
      "SELECT * FROM orders WHERE id=$1" + (lock ? " FOR UPDATE" : ""),
      [uuid.parse(id)],
    )
  ).rows[0];
  return r || fail(404, "ORDER_NOT_FOUND");
}
export function access(
  a: Actor,
  o: Record<string, unknown>,
  customerOnly = false,
) {
  if (
    a.role === "admin" ||
    a.sub === o.customer_id ||
    (!customerOnly && (a.sub === o.restaurant_id || a.sub === o.rider_id))
  )
    return;
  fail(404, "ORDER_NOT_FOUND");
}
export function distance(a: Point, b: Point) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((a.lng - b.lng) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}
export const uid = randomUUID;
