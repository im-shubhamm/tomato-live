const { Pool } = require("pg"),
  fs = require("node:fs");
const { geoCondition } = require("../dist/worker");
async function main() {
  const p = new Pool({ connectionString: process.env.DATABASE_URL }),
    c = await p.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      `WITH a AS(INSERT INTO actors(role,lat,lng) SELECT 'rider',12+(i%100)*.02,77+(i/100)*.02 FROM generate_series(1,10000)i RETURNING *) INSERT INTO positions(rider_id,lat,lng,last_seen_at,recorded_at) SELECT id,lat,lng,now(),now() FROM a`,
    );
    await c.query("ANALYZE positions");
    const r = await c.query(
      "EXPLAIN (ANALYZE,BUFFERS) SELECT rider_id FROM positions p WHERE " +
        geoCondition,
      [12.97, 77.59, 5000],
    );
    fs.writeFileSync(
      "docs/spatial-plan" +
        (process.env.SPATIAL_ENGINE === "postgis" ? "-postgis" : "") +
        ".txt",
      r.rows.map((r) => r["QUERY PLAN"]).join("\n") + "\n",
    );
  } finally {
    await c.query("ROLLBACK");
    c.release();
    await p.end();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
