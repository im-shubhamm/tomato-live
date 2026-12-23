import express, { Request, Response } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  Actor,
  Fault,
  access,
  fail,
  identify,
  point,
  pool,
  role,
  token,
  tx,
  uuid,
} from "./core";
import {
  create,
  createSchema,
  paySchema,
  payment,
  statusSchema,
  transition,
} from "./orders";
import { accept, offers, ping, pingSchema } from "./riders";
import { snapshot, stream } from "./tracking";
import { ask, askSchema, delays } from "./support";
import { requests, examples, errors } from "./contract";
import { counters } from "./metrics";
import { requestFields } from "./request-body";
export const app = express();
app.disable("x-powered-by");
const proxies = (process.env.TRUSTED_PROXY_CIDRS || "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);
if (proxies.some((v) => v.endsWith("/0") || v === "true"))
  throw Error("Supply only the host ingress addresses");
app.set("trust proxy", proxies);
const trustedIngress = app.get("trust proxy fn");
app.set(
  "trust proxy",
  (address: string, hop: number) => hop === 0 && trustedIngress(address, hop),
);
app.use((req, res, next) => {
  // No request logger precedes this middleware. Remove credentials from both
  // Express URL fields before routing, including rejected and non-stream URLs.
  const split = req.url.indexOf("?");
  if (split >= 0) {
    const path = req.url.slice(0, split),
      query = new URLSearchParams(req.url.slice(split + 1));
    const values = query.getAll("access_token");
    if (values.length) {
      query.delete("access_token");
      const rest = query.toString();
      req.url = req.originalUrl = path + (rest ? "?" + rest : "");
      if (
        req.method === "GET" &&
        /^\/api\/orders\/[^/]+\/track\/?$/.test(path) &&
        !req.headers.authorization &&
        values.length === 1
      )
        req.headers.authorization = "Bearer " + values[0];
    }
  }
  res.set("Referrer-Policy", "no-referrer");
  res.locals.id = randomUUID();
  res.set("X-Request-ID", res.locals.id);
  next();
});
const count = z.number().int().min(0).max(1000);
const actorSchema = z.strictObject({
  riders: count,
  restaurants: count,
  customers: count,
  near: point,
  rider_capacity: z.number().int().min(1).max(20).default(2),
});
async function provision(input: unknown) {
  const b = actorSchema.parse(input);
  return tx(async (db) => {
    const result: Record<string, unknown[]> = {};
    for (const [plural, kind] of [
      ["riders", "rider"],
      ["restaurants", "restaurant"],
      ["customers", "customer"],
    ] as const) {
      const cap = kind === "rider" ? b.rider_capacity : 0;
      const rows = (
        await db.query(
          `INSERT INTO actors(role,lat,lng,capacity) SELECT $1,least(90,greatest(-90,$2::float8+(i%17)*0.00003)),least(180,greatest(-180,$3::float8+(i%23)*0.00003)),$4 FROM generate_series(0,$5::int-1)i RETURNING id`,
          [kind, b.near.lat, b.near.lng, cap, b[plural]],
        )
      ).rows;
      if (cap && rows.length)
        await db.query(
          "INSERT INTO slots(rider_id,slot_no) SELECT id,n FROM unnest($1::uuid[]) id CROSS JOIN generate_series(1,$2) n",
          [rows.map((r) => r.id), cap],
        );
      result[plural] = rows.map((r) => ({
        id: r.id,
        token: token(r.id, kind),
        ...(cap ? { capacity: cap } : {}),
      }));
    }
    return result;
  });
}
export const spec = {
  openapi: "3.1.0",
  info: {
    title: "Tomato Live",
    version: "1.0.0",
    description:
      'Amounts use integer minor units. Riders become available on their first ping. Sign webhook raw bytes using hex HMAC-SHA256(secret, timestamp + "." + bytes). Accept timestamps within 300s. Replay returns 409. Stream with curl -N and the Authorization header.',
  },
  components: {
    securitySchemes: {
      streamToken: { type: "apiKey", in: "query", name: "access_token" },
      bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    },
  },
  paths: {} as Record<string, Record<string, unknown>>,
};
const limits = process.env.ENABLE_RATE_LIMIT === "true";
type LimitWaiter = {
  resolve: (n: number) => void;
  reject: (e: unknown) => void;
};
let pendingLimits = new Map<string, LimitWaiter[]>();
let flushTimer: NodeJS.Timeout | undefined;

async function flushLimits() {
  const batch = pendingLimits;
  pendingLimits = new Map();
  flushTimer = undefined;
  try {
    const keys = [...batch.keys()].sort();
    const counts = keys.map((key) => batch.get(key)!.length);
    const result = await pool.query(
      `INSERT INTO buckets(key,period,n)
       SELECT key,floor(extract(epoch FROM statement_timestamp())/60),n
       FROM unnest($1::text[],$2::int[]) AS requests(key,n) ORDER BY key
       ON CONFLICT(key) DO UPDATE SET period=excluded.period,
         n=CASE WHEN buckets.period=excluded.period THEN buckets.n+excluded.n ELSE excluded.n END
       RETURNING key,n`,
      [keys, counts],
    );
    for (const row of result.rows) {
      const waiters = batch.get(row.key)!;
      waiters.forEach((w, i) => w.resolve(row.n - waiters.length + i + 1));
    }
  } catch (error) {
    for (const waiters of batch.values())
      for (const w of waiters) w.reject(error);
  }
}

async function limit(key: string, max: number) {
  if (!limits) return;
  const count = await new Promise<number>((resolve, reject) => {
    const waiter = { resolve, reject };
    const waiters = pendingLimits.get(key);
    if (waiters) waiters.push(waiter);
    else pendingLimits.set(key, [waiter]);
    flushTimer ??= setTimeout(() => void flushLimits(), 5);
  });
  if (count > max) fail(429, "RATE_LIMITED");
}
type Handler = (r: Request, a: Actor, res: Response) => Promise<unknown>;
function path(
  method: "get" | "post",
  url: string,
  name: string,
  handler: Handler,
  opts: {
    schema?: z.ZodType;
    anonymous?: boolean;
    status?: number;
    raw?: boolean;
    sse?: boolean;
  } = {},
) {
  const inputShape = opts.schema ? z.toJSONSchema(opts.schema) : {};
  const id = url.replace(/:(\w+)/g, "{$1}");
  const parameters: unknown[] = Array.from(url.matchAll(/:(\w+)/g), (m) => ({
    name: m[1],
    in: "path",
    required: true,
    schema: { type: "string", format: "uuid" },
  }));
  for (const [test, h] of [
    [name === "createOrder", "Idempotency-Key"],
    [opts.raw, "X-Signature"],
    [opts.sse, "Last-Event-ID"],
  ] as const)
    if (test)
      parameters.push({
        name: h,
        in: "header",
        required: !opts.sse,
        schema: { type: "string" },
      });
  spec.paths[id] ??= {};
  spec.paths[id][method] = {
    operationId: name,
    parameters,
    security: opts.anonymous
      ? []
      : opts.sse
        ? [{ bearer: [] }, { streamToken: [] }]
        : [{ bearer: [] }],
    ...(opts.schema
      ? {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: z.toJSONSchema(opts.schema),
                example: requests[name],
              },
            },
          },
        }
      : {}),
    responses: {
      [opts.status || 200]: {
        description: "Success",
        content: {
          [opts.sse ? "text/event-stream" : "application/json"]: {
            schema: { type: opts.sse ? "string" : "object" },
            example: examples[name],
          },
        },
      },
      ...Object.fromEntries(
        [400, 401, 403, 404, 409, 413, 415, 422, 429, 500, 503].map((code) => [
          code,
          {
            description: errors[code],
            content: {
              "application/json": {
                example: {
                  error: {
                    code: errors[code],
                    message: errors[code],
                    request_id: "example-request",
                    details: [],
                  },
                },
              },
            },
          },
        ]),
      ),
    },
  };
  app[method](url, async (req, res) => {
    if (name === "provisionActors" && process.env.ENABLE_EVAL !== "true")
      fail(404, "NOT_FOUND");
    const a = opts.anonymous ? undefined : identify(req.get("Authorization"));
    if (name !== "paymentWebhook" && name !== "provisionActors")
      await limit(
        (a?.sub || req.ip) + ":" + name,
        name === "askSupport" ? 20 : 6000,
      );
    if (method === "post") {
      const hasBody =
        Number(req.get("Content-Length") || 0) > 0 ||
        !!req.get("Transfer-Encoding");
      if (hasBody && !req.is("application/json"))
        fail(415, "UNSUPPORTED_MEDIA");
      await new Promise<void>((ok, bad) =>
        (opts.raw
          ? express.raw({
              type: "application/json",
              limit: "64kb",
              inflate: false,
            })
          : express.json({ limit: "64kb", strict: true }))(req, res, (e) =>
          e ? bad(e) : ok(),
        ),
      );
    }
    if (method === "post" && !opts.raw)
      req.body = requestFields(
        req.body,
        inputShape as Parameters<typeof requestFields>[1],
      );
    const data = await handler(req, a as Actor, res);
    if (!opts.sse) res.status(opts.status || 200).json(data);
  });
}
const param = (r: Request, k: string) => uuid.parse(r.params[k]);
path("get", "/health/live", "live", async () => ({ live: true }), {
  anonymous: true,
});
path(
  "get",
  "/health/ready",
  "ready",
  async () => {
    const h = (
      await pool.query(
        "SELECT max(at) AS worker_at,coalesce(max(at)>clock_timestamp()-interval '20 seconds',false) AS ready FROM heartbeat",
      )
    ).rows[0];
    if (!h.ready) fail(503, "WORKER_UNAVAILABLE");
    return h;
  },
  { anonymous: true },
);
path(
  "post",
  "/api/eval/actors",
  "provisionActors",
  async (r) => provision(r.body),
  { anonymous: true, schema: actorSchema },
);
path(
  "post",
  "/api/orders",
  "createOrder",
  (r, a) => create(a, r.get("Idempotency-Key"), r.body),
  { schema: createSchema, status: 201 },
);
path(
  "post",
  "/api/orders/:id/status",
  "changeStatus",
  (r, a) => transition(a, param(r, "id"), r.body),
  { schema: statusSchema },
);
path(
  "post",
  "/api/payments/webhook",
  "paymentWebhook",
  (r) => payment(r.body || Buffer.alloc(0), r.get("X-Signature")),
  { raw: true, anonymous: true, schema: paySchema },
);
path(
  "post",
  "/api/riders/:id/location",
  "pingRider",
  (r, a) => ping(a, param(r, "id"), r.body),
  { schema: pingSchema },
);
path("get", "/api/riders/:id/offers", "listOffers", (r, a) =>
  offers(a, param(r, "id")),
);
path(
  "post",
  "/api/riders/:id/offers/:offerId/accept",
  "acceptOffer",
  (r, a) => {
    z.strictObject({}).parse(r.body ?? {});
    return accept(a, param(r, "id"), param(r, "offerId"));
  },
);
path("get", "/api/orders/:id", "getOrder", (r, a) =>
  tx(async (db) => {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const s = await snapshot(db, param(r, "id"));
    access(a, s);
    return s;
  }),
);
path(
  "get",
  "/api/orders/:id/track",
  "trackOrder",
  (r, a, res) => stream(r, res, a, param(r, "id")),
  { sse: true },
);
path("post", "/api/support/ask", "askSupport", (r, a) => ask(a, r.body), {
  schema: askSchema,
});
path("get", "/api/admin/delays", "adminDelays", (r, a) =>
  delays(
    a,
    z.coerce
      .number()
      .int()
      .nonnegative()
      .parse(r.query.page || 0),
  ),
);
path("get", "/api/admin/zones", "zonePressure", async (_r, a) => {
  role(a, "admin");
  return {
    zones: (
      await pool.query(
        "SELECT *,CASE WHEN hot THEN 'accelerate_due_jobs' ELSE 'normal_poll' END AS decision FROM zone_pressure ORDER BY ratio DESC",
      )
    ).rows,
  };
});
path("get", "/api/admin/metrics", "metrics", async (_r, a) => {
  role(a, "admin");
  return {
    ...counters,
    ...(
      await pool.query(
        "SELECT (SELECT count(*) FROM heartbeat WHERE at>now()-interval '20 seconds') AS workers,(SELECT greatest(0,extract(epoch FROM now()-min(run_at))) FROM jobs) AS queue_lag_seconds,(SELECT count(*) FROM positions WHERE last_seen_at<=now()-interval '60 seconds') AS stale_positions,(SELECT count(*) FROM slots WHERE num_nonnulls(order_id,offer_id)>0) AS held_slots,(SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM first_offer-ready_at)) FROM (SELECT o.ready_at,min(f.created_at) AS first_offer FROM orders o JOIN offers f ON f.order_id=o.id WHERE o.ready_at>now()-interval '1 hour' GROUP BY o.id) x) AS offer_p95_seconds,(SELECT count(*) FROM jobs WHERE failures>=3) AS repeatedly_failed_jobs",
      )
    ).rows[0],
  };
});
app.get("/openapi.json", (_r, res) => res.json(spec));
app.get("/docs", (_r, res) =>
  res
    .type("html")
    .send(
      '<!doctype html><title>Tomato Live API</title><link rel="stylesheet" href="/docs-assets/swagger-ui.css"><div id="swagger-ui"></div><script src="/docs-assets/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger-ui"})</script>',
    ),
);
app.use(
  "/docs-assets",
  express.static(resolve("node_modules/swagger-ui-dist")),
);
app.use(() => fail(404, "NOT_FOUND"));
app.use(
  (
    err: Error & { status?: number; code?: string },
    _req: Request,
    res: Response,
    _next: express.NextFunction,
  ) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status =
      err instanceof Fault
        ? err.http
        : err instanceof z.ZodError
          ? 422
          : err.status || 500;
    const code =
      err instanceof Fault
        ? err.code
        : (
            {
              400: "INVALID_JSON",
              413: "BODY_TOO_LARGE",
              415: "UNSUPPORTED_MEDIA",
              422: "VALIDATION_FAILED",
            } as Record<number, string>
          )[status] || "INTERNAL_ERROR";
    if (_req.path === "/api/payments/webhook") counters.webhook_rejects++;
    if (status >= 500)
      console.error(
        JSON.stringify({
          request_id: res.locals.id,
          event: "request_error",
          code: err.code || code,
        }),
      );
    if (status === 429)
      res.set("Retry-After", String(60 - (Math.floor(Date.now() / 1000) % 60)));
    res.status(status).json({
      error: {
        code,
        message: err instanceof Fault ? err.message : code,
        request_id: res.locals.id,
        details:
          err instanceof z.ZodError
            ? err.issues.map((i) => ({ path: i.path, message: i.message }))
            : [],
      },
    });
  },
);
