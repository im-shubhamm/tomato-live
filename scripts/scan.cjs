const { execFileSync } = require("node:child_process"),
  fs = require("node:fs");
const forbidden = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,}/,
  /(?:gh[pousr]_|github_pat_|sk-proj-)[A-Za-z0-9_]{20,}/,
  /AKIA[0-9A-Z]{16}/,
];
const secrets = [".env", ".env.compose"]
  .filter((p) => fs.existsSync(p))
  .flatMap((p) =>
    fs
      .readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => /^(JWT_SECRET|WEBHOOK_SECRET|POSTGRES_PASSWORD)=/.test(l))
      .map((l) => l.slice(l.indexOf("=") + 1))
      .filter((v) => v.length > 10),
  );
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const revisions = git("rev-list", "--all").trim().split("\n").filter(Boolean);
const blobs = new Set();
let findings = 0;
for (const rev of [...revisions, "INDEX"]) {
  const rows =
    rev === "INDEX"
      ? git("ls-files", "-s").trim().split("\n")
      : git("ls-tree", "-r", rev).trim().split("\n");
  for (const row of rows) {
    const [meta, path] = row.split("\t");
    if (!path) continue;
    const sha = meta.split(" ")[rev === "INDEX" ? 1 : 2];
    if (blobs.has(sha)) continue;
    blobs.add(sha);
    const data = git("cat-file", "blob", sha);
    if (
      forbidden.some((re) => re.test(data)) ||
      secrets.some((v) => data.includes(v)) ||
      /(^|\/)\.env($|\.(?!example$))/.test(path)
    ) {
      console.error("Review " + path + " at " + rev);
      findings++;
    }
  }
}
console.log(
  JSON.stringify({
    revisions: revisions.length,
    unique_blobs: blobs.size,
    findings,
  }),
);
process.exitCode = findings ? 1 : 0;
