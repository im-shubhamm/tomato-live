const test = require("node:test"),
  assert = require("node:assert/strict"),
  { Pool } = require("pg");
const { base, actors, offers, request } = require("../scripts/client.cjs");
const db = new Pool({ connectionString: process.env.DATABASE_URL });
test.after(() => db.end());
test("only configured immediate ingress can supply client IP; evaluator and webhook routes skip buckets", async () => {
  assert.equal(process.env.ENABLE_RATE_LIMIT, "true");
  const trusted = process.env.TRUSTED_PROXY_CIDRS === "127.0.0.1/32";
  await fetch(base + "/health/live", {
    headers: { "X-Forwarded-For": "192.0.2.1, 198.51.100.9" },
  });
  const keys = (
    await db.query("SELECT key FROM buckets WHERE key LIKE '%:live'")
  ).rows.map((x) => x.key);
  assert.equal(keys.includes("198.51.100.9:live"), trusted);
  assert.ok(!keys.includes("192.0.2.1:live"));
  if (!trusted) assert.ok(keys.some((k) => k.includes("127.0.0.1")));
  const {
    riders: [r],
  } = await actors(1, 1, { lat: 10, lng: 10 });
  await offers(r);
  assert.equal((await request("/api/payments/webhook", null, {})).http, 401);
  assert.equal(
    (
      await db.query(
        "SELECT * FROM buckets WHERE split_part(reverse(key),':',1)=ANY($1)",
        [
          ["provisionActors", "paymentWebhook", "listOffers"].map((s) =>
            s.split("").reverse().join(""),
          ),
        ],
      )
    ).rowCount,
    0,
  );
});
