const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { sleep } = require("./client.cjs");
async function run() {
  const children = [];
  const launch = (mode, port) => {
    const c = spawn(process.execPath, ["dist/main.js", mode], {
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "inherit", "inherit"],
    });
    children.push(c);
    return c;
  };
  if (process.env.FRESH_DB === "true") {
    const { Pool } = require("pg");
    const url = new URL(process.env.DATABASE_URL);
    const name =
      "tomato_run_" + require("node:crypto").randomBytes(5).toString("hex");
    const admin = new Pool({ connectionString: url.toString() });
    try {
      await admin.query("CREATE DATABASE " + name);
    } finally {
      await admin.end();
    }
    url.pathname = "/" + name;
    process.env.DATABASE_URL = url.toString();
    console.log("Isolated database " + name);
  }
  const port = Number(process.env.REHEARSAL_PORT || 4321);
  process.env.BASE_URL = "http://127.0.0.1:" + port;
  process.env.SECOND_BASE_URL = "http://127.0.0.1:" + (port + 1);
  try {
    const m = launch("migrate", port);
    if ((await once(m, "exit"))[0]) throw Error("migration failed");
    const mode = process.env.REHEARSAL_MODE || "combined";
    const health = mode === "api" ? "/health/live" : "/health/ready";
    launch(mode, port);
    const second = launch(mode, port + 1);
    if (process.env.FAULTS === "true") {
      const timer = setTimeout(() => {
        second.kill("SIGKILL");
        launch("combined", port + 1);
      }, 4500);
      timer.unref();
    }
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        ready =
          (await fetch(process.env.BASE_URL + health)).ok &&
          (await fetch(process.env.SECOND_BASE_URL + health)).ok;
      } catch {}
      if (ready) break;
      await sleep(100);
    }
    if (!ready) throw Error("startup failed");
    const args = process.argv.slice(2);
    const c = spawn(
      process.execPath,
      args.length
        ? args
        : [
            "--test",
            "tests/core.test.cjs",
            "tests/edges.test.cjs",
            "tests/provider.test.cjs",
            "tests/stream.test.cjs",
            "tests/delays.test.cjs",
            "tests/release.test.cjs",
            "tests/compat.test.cjs",
          ],
      { env: process.env, stdio: "inherit" },
    );
    process.exitCode = (await once(c, "exit"))[0] ?? 1;
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  }
}
run().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
