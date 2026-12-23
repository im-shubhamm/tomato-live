import { app, spec } from "./api";
import { dispatchPool, migrate, pool, token } from "./core";
import { listen, stopListen } from "./tracking";
import { worker, stopWorker } from "./worker";
async function main() {
  const mode = process.argv[2] || "combined";
  if (mode === "spec") {
    console.log(JSON.stringify(spec, null, 2));
    return;
  }
  if (mode === "migrate") {
    await migrate();
    await pool.end();
    return;
  }
  if (mode === "admin") {
    if (!process.env.ADMIN_BOOTSTRAP)
      throw Error("Set ADMIN_BOOTSTRAP locally");
    const r = await pool.query(
      "INSERT INTO actors(role,lat,lng) VALUES('admin',0,0) RETURNING id",
    );
    console.log(token(r.rows[0].id, "admin"));
    await pool.end();
    return;
  }
  if (!["worker", "api", "combined"].includes(mode))
    throw Error("Unknown mode");
  if (process.env.MIGRATE_ON_START === "true") await migrate();
  const server =
    mode === "worker"
      ? undefined
      : app.listen(Number(process.env.PORT || 8080), "0.0.0.0");
  if (server) void listen();
  const job = mode === "api" ? Promise.resolve() : worker();
  async function close() {
    stopWorker();
    await stopListen();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await job;
    await dispatchPool.end();
    await pool.end();
  }
  process.once("SIGTERM", () => void close());
  process.once("SIGINT", () => void close());
}
main().catch((e) => {
  console.error(
    "Startup failed",
    e.code || e.name,
    e.message?.startsWith("Missing") ? e.message : "",
  );
  process.exitCode = 1;
  void pool.end();
});
