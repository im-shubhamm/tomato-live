const { performance } = require("node:perf_hooks");
const { Pool } = require("pg");
const {
  actors,
  ready,
  ping,
  waitOffer,
  accept,
  status,
  sleep,
} = require("./client.cjs");
async function main() {
  const db = new Pool({ connectionString: process.env.DATABASE_URL }),
    lock = await db.connect();
  const p = { lat: 27.23, lng: 45.1 };
  const {
    customers: [c],
    restaurants: [k],
    riders: [r],
  } = await actors(1, 1, p);
  await ping(r, p);
  const order = await ready(c, k);
  await accept(r, await waitOffer(r));
  try {
    for (const blocked of [false, true]) {
      const values = [];
      let waits = 0;
      for (let i = 0; i < 40; i++) {
        await lock.query("BEGIN");
        if (blocked)
          await lock.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [
            order.id,
          ]);
        const start = performance.now();
        const pending = ping(r, p).then(() => performance.now() - start);
        if (blocked) {
          await sleep(20);
          const row = await db.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%orders%' AND pid<>pg_backend_pid()",
          );
          if (row.rows[0].n) waits++;
          await sleep(60);
        }
        await lock.query("COMMIT");
        values.push(await pending);
        await sleep(5);
      }
      values.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          order_lock_held: blocked,
          samples: values.length,
          observed_lock_waits: waits,
          p50_ms: values[19],
          p95_ms: values[37],
          p99_ms: values[39],
        }),
      );
    }
    await status(order, r, "PICKED_UP");
    await status(order, r, "DELIVERED");
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
    await db.end();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
