/**
 * Generates the web's API clients — the one script `openapi-ts` runs.
 *
 * Pipeline:
 *   1. Ensure the source specs are current: each generator's `--check` mode
 *      byte-compares against the spec on disk, so a rerun only writes when
 *      the route tables actually changed.
 *   2. Transform the specs for web consumption (proxied paths, assistant_id).
 *   3. Run hey-api's codegen — skipped entirely when a content hash of the
 *      three specs + the transform/config inputs matches the last run's
 *      stamp, so repeated installs don't re-churn `src/generated`.
 *
 * Inputs are hashed, not mtime-dated: the transforms rewrite their outputs
 * on every run, so wall-clock freshness is meaningless here.
 */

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

// The generated builders interpolate path params verbatim: a missing or
// empty id interpolates `/v1/assistants/{assistant_id}/config` down to
// `/v1/assistants/config` (PLURAL) — a different route that 404s far from
// the bug's source. hey-api's template skips such params, so the generation
// pipeline rewrites the skip into the singular resolution: strip the
// placeholder and singularize the collection segment, landing on the
// unscoped "current assistant" dial (`/v1/assistant/config`, SINGULAR) —
// the shape every server already speaks for the assistantless call. The
// singularization is hyperspecific to the `assistants` collection — the
// only noun in either spec whose singular spelling is a real route shape —
// and every other parameterized collection keeps its name. The
// original pattern doubles as the canary: if a hey-api upgrade changes the
// template, generation fails loudly here rather than silently regressing
// to the collapsing builders.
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
        `[generate-clients] ${client}: hey-api's defaultPathSerializer template drifted — re-anchor the path-param guard patch`,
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

// 1. Source specs — regenerate only when stale (missing or content-drifted).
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

// 2. Web-facing transforms — top-level scripts, executed in-process in
// sequence (literal dynamic imports keep knip's dependency graph honest).
await import("./transform-daemon-spec.ts");
await import("./transform-gateway-spec.ts");

// 3. hey-api codegen — skip when the inputs match the last generation.
const hash = hashInputs();
if (outputsExist() && existsSync(STAMP_PATH)) {
  try {
    if (JSON.parse(readFileSync(STAMP_PATH, "utf-8")).hash === hash) {
      console.log(
        "[generate-clients] specs unchanged since last codegen — skipping",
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
