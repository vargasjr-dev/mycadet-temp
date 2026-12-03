/**
 * check-npm-runtime.ts: packaging smoke test for the dev npm publish family.
 *
 * Why: the published @mycadet/* packages bundle their workspace siblings
 * (bundledDependencies) and rewrite those deps to `file:` specifiers in the
 * packed tarball. bun silently DROPS `file:` deps it cannot resolve, so a
 * missing bundledDependencies entry never fails the pack — it fails at RUNTIME
 * when the installed package can't resolve an internal import. First seen in
 * the 0.14.0-dev.202612010604.889fe93 release: the gateway imported
 * `@mycadet/shared/test-path-guard` but did not bundle `@mycadet/shared`, so
 * every desktop-app local hatch crashed at boot with
 * "Cannot find module '@mycadet/shared/test-path-guard'".
 *
 * This guard installs a packed tarball the way a consumer would and asserts
 * every `@mycadet/*` import in the shipped runtime sources actually resolves
 * in the installed tree. Run it BEFORE `npm publish`:
 *
 *   bun scripts/check-npm-runtime.ts /tmp/npm-dist/package.tgz
 *
 * Exit 0 = every internal import resolves; exit 1 = list of missing modules.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const tarball = resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
  console.error("usage: bun scripts/check-npm-runtime.ts <packed.tgz>");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "npm-runtime-check-"));
const fail = (message: string): never => {
  console.error(`::error::${message}`);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
};

// 1. Read the tarball's manifest for the package name (and version sanity).
let manifest: { name?: string; version?: string };
try {
  const out = execFileSync("tar", ["-xzf", tarball, "-O", "package/package.json"], { encoding: "utf8" });
  manifest = JSON.parse(out);
} catch (error) {
  fail(`cannot read package/package.json from ${basename(tarball)}: ${error}`);
}
const packageName = manifest.name ?? fail("tarball manifest has no name");
const packageVersion = manifest.version ?? "";

// 2. Install it the way a consumer would.
const installDir = join(work, "install");
mkdirSync(installDir, { recursive: true });
writeFileSync(
  join(installDir, "package.json"),
  JSON.stringify({ private: true, dependencies: { [packageName]: `file:${tarball}` } }, null, 2),
);
writeFileSync(join(installDir, "bunfig.toml"), "");
const install = Bun.spawnSync(["bun", "install", "--ignore-scripts"], { cwd: installDir, stdout: "pipe", stderr: "pipe" });
if (install.exitCode !== 0) {
  fail(`bun install of ${packageName}@${packageVersion} failed:\n${install.stderr.toString().slice(0, 2000)}`);
}

const installedDir = join(installDir, "node_modules", packageName);
if (!readdirSyncSafe(installedDir)) {
  fail(`${packageName} did not land in the install tree — the tarball's dependency specifiers are unresolvable`);
}

// 3. Collect every @mycadet/* import in the shipped RUNTIME sources and
// resolve each from the installed package's own directory. Dev tooling
// (scripts/, test files, type declarations) is skipped: those legitimately
// import dev-only modules that never ship to the runtime.
const shippedSources = walkTs(installedDir);
const specifiers = new Set<string>();
for (const file of shippedSources) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(/(?:from\s+|import\(\s*|require\(\s*)["'](@mycadet\/[a-z0-9-]+(?:\/[a-z0-9-._]+)?)[ "']?/g)) {
    specifiers.add(match[1]);
  }
}

const unresolved: Array<{ spec: string; where: string }> = [];
for (const spec of specifiers) {
  const probe = Bun.spawnSync(["bun", "-e", "const [spec, from] = process.argv.slice(1); try { Bun.resolveSync(spec, from); } catch { process.exit(1); }", spec, installedDir]);
  if (probe.exitCode !== 0) unresolved.push({ spec, where: packageName });
}

if (unresolved.length > 0) {
  const listed = unresolved.map((u) => `  - ${u.spec}`).join("\n");
  fail(
    `${packageName}@${packageVersion}: ${unresolved.length} internal import(s) do not resolve in the installed tree — ` +
      `add the missing package(s) to bundledDependencies (and bundle their transitive workspace deps):\n${listed}`,
  );
}

console.log(`check-npm-runtime: ${packageName}@${packageVersion} ok — ${specifiers.size} internal import(s) resolve (${shippedSources.length} shipped source files)`);

function readdirSyncSafe(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

function walkTs(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (/(^|\/)(scripts|__tests__|node_modules|dist\/test)($|\/)/.test(dir.slice(root.length))) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === "scripts") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".test.ts")) out.push(full);
    }
  }
  return out;
}
