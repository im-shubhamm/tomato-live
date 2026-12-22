const test = require("node:test"),
  assert = require("node:assert/strict"),
  { randomUUID } = require("node:crypto"),
  { spawn } = require("node:child_process"),
  { once } = require("node:events");
const {
  actors,
  ready,
  ping,
  offers,
  accept,
  waitOffer,
  status,
} = require("../scripts/client.cjs");
const { pool, tx } = require("../dist/core"),
  { processJob } = require("../dist/worker");
test("READY survives no worker; stale fence cannot touch newer job; restart reclaims expired lease", async (t) => {
  assert.equal(process.env.REHEARSAL_MODE, "api");
  const p = { lat: 8, lng: 5 };
  const {
    riders: [r],
    customers: [c],
    restaurants: [k],
  } = await actors(1, 1, p);
  await ping(r, p);
  const o = await ready(c, k);
  assert.deepEqual(await offers(r), []);
  const one = await pool.query("SELECT * FROM jobs WHERE order_id=$1", [o.id]);
  assert.equal(one.rowCount, 1);
  await assert.rejects(
    pool.query("INSERT INTO jobs(order_id) VALUES($1)", [o.id]),
    (e) => e.code === "23505",
  );
  const old = randomUUID(),
    replacement = randomUUID();
  await pool.query(
    "UPDATE jobs SET token=$2,run_at=clock_timestamp()+interval '8 seconds' WHERE order_id=$1",
    [o.id, old],
  );
  await pool.query("UPDATE jobs SET token=$2 WHERE order_id=$1", [
    o.id,
    replacement,
  ]);
  await tx((db) => processJob(db, o.id, old));
  assert.deepEqual(await offers(r), []);
  assert.equal(
    (await pool.query("SELECT token FROM jobs WHERE order_id=$1", [o.id]))
      .rows[0].token,
    replacement,
  );
  const child = spawn(process.execPath, ["dist/main.js", "worker"], {
    stdio: "inherit",
  });
  const exit = once(child, "exit");
  t.after(async () => {
    child.kill("SIGTERM");
    await exit;
    await pool.end();
  });
  const f = await waitOffer(r);
  await accept(r, f);
  await status(o, r, "PICKED_UP");
  await status(o, r, "DELIVERED");
  assert.equal(
    (await pool.query("SELECT * FROM jobs WHERE order_id=$1", [o.id])).rowCount,
    0,
  );
});
