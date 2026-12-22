// Exercise the real assertions against broken copies. Source and running services stay isolated.
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path"),
  { spawnSync } = require("node:child_process");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-mutations-"));
for (const dir of ["dist", "db", "tests", "scripts"])
  fs.cpSync(dir, path.join(cwd, dir), { recursive: true });
fs.symlinkSync(
  path.resolve("node_modules"),
  path.join(cwd, "node_modules"),
  "dir",
);
for (const [label, file, from, to, test, pattern, expected] of [
  [
    "double assignment",
    "db/001.sql",
    "CREATE TABLE assignments(order_id uuid PRIMARY KEY",
    "CREATE TABLE assignments(order_id uuid",
    "release",
    "assignment storage",
    "second rider must be rejected",
  ],
  [
    "capacity",
    "dist/api.js",
    "generate_series(1,$2) n",
    "generate_series(1,$2::int+1) n",
    "edges",
    "capacity 1",
    "2 !== 1",
  ],
]) {
  const f = path.join(cwd, file),
    original = fs.readFileSync(f, "utf8");
  if (!original.includes(from))
    throw Error("Mutation target missing: " + label);
  for (const broken of [true, false]) {
    fs.writeFileSync(f, broken ? original.replace(from, to) : original);
    const r = spawnSync(
      process.execPath,
      [
        "scripts/rehearse.cjs",
        "--test",
        "--test-name-pattern=" + pattern,
        "tests/" + test + ".test.cjs",
      ],
      { cwd, env: { ...process.env, FRESH_DB: "true" }, encoding: "utf8" },
    );
    console.log(
      label,
      broken ? "disabled" : "restored",
      "exit",
      r.status,
      "\n" + r.stdout + r.stderr,
    );
    if (
      broken
        ? r.status !== 1 || !(r.stdout + r.stderr).includes(expected)
        : r.status !== 0
    )
      throw Error("Unexpected mutation result: " + label);
  }
}
