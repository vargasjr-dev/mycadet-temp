import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SCRIPT_DIR, "..");

const GENERATORS: Array<[string, string]> = [
  ["../../assistant", "generate:openapi"], // → assistant/openapi.yaml
  ["../../gateway", "generate:openapi"], // → gateway/openapi.json
];

const PATH_PARAM_SKIP = `      if (value === undefined || value === null) {
        continue;
      }`;
const PATH_PARAM_SINGULAR = `      if (value === undefined || value === null || value === "") {
        const start = url.indexOf(match);
        const before = url.slice(0, start);
        const collectionStart = before.lastIndexOf("/") + 1;
        const collection = before.slice(collectionStart);
        const singular =
          collection === "assistants" ? "assistant" : collection;
        url =
          before.slice(0, collectionStart) +
          singular +
          url.slice(start + match.length);
        continue;
      }`;

function patchPathSerializerGuards(): void {
  for (const client of ["daemon", "gateway"]) {
    const file = resolve(WEB_ROOT, `src/generated/${client}/core/utils.gen.ts`);
    if (!existsSync(file)) {
      continue;
    }
    const raw = readFileSync(file, "utf-8");
    if (raw.includes(PATH_PARAM_SINGULAR)) {
      continue;
    }
    if (!raw.includes(PATH_PARAM_SKIP)) {
      throw new Error(
        `[generate-clients] ${client}: hey-api's defaultPathSerializer template drifted. Re-anchor the path-param guard patch`,
      );
    }
    writeFileSync(file, raw.replace(PATH_PARAM_SKIP, PATH_PARAM_SINGULAR));
  }
}

const SPEC_INPUTS = [
  "openapi-schemas/daemon.json",
  "openapi-schemas/gateway.json",
];
const STAMP_PATH = resolve(WEB_ROOT, "openapi-schemas/.codegen-stamp.json");

function run(cmd: string[], opts: { cwd?: string } = {}): number {
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd: opts.cwd ?? WEB_ROOT,
    stdio: "inherit",
  });
  return res.status ?? 1;
}

function hashInputs(): string {
  const hash = createHash("sha256");
  for (const rel of [
    ...SPEC_INPUTS,
    // The generator script itself is an input: its post-codegen patch shapes
    // the outputs, so a script change must bust the codegen stamp.
    "scripts/generate-clients.ts",
    "scripts/transform-daemon-spec.ts",
    "scripts/transform-gateway-spec.ts",
    "openapi-ts.config.ts",
  ]) {
    hash.update(rel);
    hash.update(readFileSync(resolve(WEB_ROOT, rel)));
  }
  return hash.digest("hex");
}

function outputsExist(): boolean {
  return ["daemon", "gateway"].every((client) =>
    existsSync(resolve(WEB_ROOT, `src/generated/${client}/sdk.gen.ts`)),
  );
}

for (const [pkgDir, script] of GENERATORS) {
  const cwd = resolve(WEB_ROOT, pkgDir);
  const check = spawnSync("bun", ["run", script, "--", "--check"], {
    cwd,
    stdio: "pipe",
  });
  if (check.status !== 0) {
    if (run(["bun", "run", script], { cwd }) !== 0) {
      console.error(`[generate-clients] ${pkgDir} ${script} failed`);
      process.exit(1);
    }
  }
}

await import("./transform-daemon-spec.ts");
await import("./transform-gateway-spec.ts");

const hash = hashInputs();
if (outputsExist() && existsSync(STAMP_PATH)) {
  try {
    if (JSON.parse(readFileSync(STAMP_PATH, "utf-8")).hash === hash) {
      console.log(
        "[generate-clients] specs unchanged since last codegen (skipping)",
      );
      process.exit(0);
    }
  } catch {
    // unreadable stamp → regenerate
  }
}

if (run(["bunx", "openapi-ts"]) !== 0) {
  console.error("[generate-clients] openapi-ts failed");
  process.exit(1);
}
patchPathSerializerGuards();
writeFileSync(STAMP_PATH, `${JSON.stringify({ hash }, null, 2)}\n`);
console.log("[generate-clients] clients regenerated");
