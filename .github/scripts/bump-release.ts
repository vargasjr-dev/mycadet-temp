// Keep the bump reproducible without running package scripts or resolving dependencies.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid version");

const members = [
  "assistant", "cli", "credential-executor", "gateway", "evals", "qa",
  "clients/windows", "clients/macos", "clients/linux", "clients/web",
  "clients/app", "clients/ios", "clients/android", "clients/chrome-extension",
];

function bump(path: string) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.version = version;
  if (path === "meta/package.json") {
    for (const name of ["assistant", "cli", "credential-executor", "gateway", "app", "web"]) {
      manifest.dependencies["@mycadet/" + name] = version;
    }
  }
  writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
}

for (const member of members) bump(member + "/package.json");
bump("meta/package.json");
bump("clients/chrome-extension/manifest.json");

// bun.lock is JSONC. Preserve all resolution data and fail on format drift.
// Historical hotfix bases may predate the shared workspace.
if (process.argv[3] === "--hotfix" && !existsSync("bun.lock")) process.exit(0);
let lock = readFileSync("bun.lock", "utf8");
for (const member of members) {
  const pattern = new RegExp(
    `(^    "${member}": \\{\\n      "name": "[^"]+",\\n      "version": ")\\d+\\.\\d+\\.\\d+"`,
    "gm",
  );
  if (lock.match(pattern)?.length !== 1) throw new Error("Unexpected lock entry for " + member);
  lock = lock.replace(pattern, (_, prefix: string) => prefix + version + '"');
}
writeFileSync("bun.lock", lock);
