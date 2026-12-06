#!/usr/bin/env bun
/**
 * Builds the publishable `@mycadet/plugin-api` npm package: a types-first
 * package whose public `index.d.ts` is a single self-contained rollup of the
 * plugin authoring surface (`src/plugin-api/index.ts`), with the workspace
 * `@mycadet/*` contract types inlined and `zod` as the only external dep.
 *
 * Why a rollup: the authoring surface re-exports types from internal workspace
 * packages that ship `.ts` source (not published to npm), so a naive emit
 * leaves dangling `@mycadet/*` imports that no external consumer can resolve.
 * Microsoft API Extractor inlines exactly the reachable declarations into one
 * file, so a standalone plugin repo type-checks against the real contract
 * without vendoring a hand-maintained shim.
 *
 * The npm package supplies types for authoring outside the assistant. Its
 * runtime entry keeps the named exports available to tooling as placeholders.
 * The assistant installs a separate workspace shim that re-exports the live
 * implementation (see `ensure-plugin-api-shim.ts`).
 *
 * Usage:
 *   cd assistant && bun run scripts/build-plugin-api.ts --version 1.2.3
 *
 * Output: a ready-to-pack package directory (default
 * `.plugin-api-build/package`) containing `package.json`, `index.d.ts`, and
 * `index.js`. The release workflow runs `npm pack` / `npm publish` against it.
 */

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { z } from "zod";

import ts from "typescript";

const ASSISTANT_DIR = resolve(import.meta.dir, "..");
const NODE_MODULES = join(ASSISTANT_DIR, "node_modules");
const TSC = join(NODE_MODULES, ".bin", "tsc");
const API_EXTRACTOR = join(NODE_MODULES, ".bin", "api-extractor");

/** The published types reference `z.*`, so the package declares the same `zod`
 * version the assistant resolved — read from the installed package so it can
 * never drift from the contract the rollup was generated against. */
const { version: ZOD_VERSION } = z
  .object({ version: z.string() })
  .parse(
    JSON.parse(readFileSync(join(NODE_MODULES, "zod", "package.json"), "utf8")),
  );

interface Args {
  version: string;
  buildDir: string;
}

function parseArgs(argv: string[]): Args {
  let version = "";
  let buildDir = join(ASSISTANT_DIR, ".plugin-api-build");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") {
      version = argv[++i] ?? "";
    } else if (arg === "--out") {
      buildDir = resolve(argv[++i] ?? "");
    }
  }
  if (!version) {
    throw new Error(
      "Missing required --version <semver> (the release version to stamp).",
    );
  }
  return { version, buildDir };
}

function run(bin: string, args: string[], cwd: string): void {
  execFileSync(bin, args, { cwd, stdio: "inherit" });
}

/** Emit `.d.ts` for one workspace contract package into `dest`, resolving its
 * dependencies through `assistant/node_modules` (the layout CI produces after
 * `bun install`). Returns true if a usable `index.d.ts` was produced. */
function emitContract(pkgDir: string, dest: string): boolean {
  try {
    execFileSync(
      TSC,
      [
        "--emitDeclarationOnly",
        "--declaration",
        "--declarationMap",
        "false",
        "--sourceMap",
        "false",
        "--rootDir",
        "src",
        "--outDir",
        dest,
      ],
      { cwd: pkgDir, stdio: "pipe" },
    );
  } catch {
    // Best-effort: a package that fails to emit standalone is only a problem
    // if the public surface actually reaches it, in which case API Extractor
    // fails loudly below with the offending unresolved import.
  }
  return existsSync(join(dest, "index.d.ts"));
}

const contractPackageSchema = z.object({
  name: z.string(),
  version: z.string().optional(),
  type: z.string().optional(),
  exports: z.record(z.string(), z.unknown()).optional(),
});

/** Emit `.d.ts` for a ROOT-SOURCE contract — a package that ships `.ts`
 * entries at the package root with no `src/` tree and no `tsconfig.json`
 * (`@mycadet/shared`: `./index.ts`, `./providers/llm-catalog.ts`, …). The
 * exports map is the entry list; tsc emits each entry as a same-shaped
 * sibling `.d.ts` under `dest` (subpaths keep their directory layout), and
 * `writeContractManifest` points the overlay's `exports` at them. Entries
 * whose target is not `.ts` (e.g. shared's `./eslint/*` `.mjs` shims) are
 * skipped — they carry no types for API Extractor to inline. Returns true
 * when `index.d.ts` was produced. */
function emitRootSourceContract(pkgDir: string, dest: string): boolean {
  let entries: string[];
  try {
    const manifest = contractPackageSchema.parse(
      JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")),
    );
    entries = Object.entries(manifest.exports ?? {})
      .filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[1].endsWith(".ts"),
      )
      .map(([, target]) => join(pkgDir, target));
  } catch {
    return false;
  }
  if (entries.length === 0) {
    return false;
  }
  let tscError: unknown;
  try {
    execFileSync(
      TSC,
      [
        "--emitDeclarationOnly",
        "--declaration",
        "--declarationMap",
        "false",
        "--sourceMap",
        "false",
        "--skipLibCheck",
        // The sources are plain bun/node TS; pin the module settings instead
        // of inheriting tsc's commonjs defaults, which reject `import.meta`.
        "--module",
        "esnext",
        "--moduleResolution",
        "bundler",
        "--target",
        "ES2022",
        "--rootDir",
        pkgDir,
        "--outDir",
        dest,
        ...entries,
      ],
      { cwd: pkgDir, stdio: "pipe" },
    );
  } catch (error) {
    // tsc exits nonzero on type errors but still emits (no noEmitOnError
    // here) — e.g. shared's dev-utility entries reference the `Bun` global,
    // which needs @types/bun resolution this bare invocation doesn't get.
    // The overlay only needs declarations on disk for the subpaths the
    // public surface actually imports, so judge success by output, not exit
    // code — but surface the compiler output so real breakage is visible.
    tscError = error;
  }
  if (existsSync(join(dest, "index.d.ts"))) {
    if (tscError) {
      const stderr =
        tscError instanceof Error && "stderr" in tscError
          ? String(tscError.stderr)
          : "";
      console.warn(
        `[plugin-api] root-source contract emit for ${pkgDir} exited nonzero (declarations written):\n${stderr.slice(-1500)}`,
      );
    }
    return true;
  }
  // Nothing emitted at all — resurfaces downstream as API Extractor
  // ae-wrong-input-file-type on the package's source `.ts`, so surface the
  // compiler output at the source.
  const stderr =
    tscError instanceof Error && "stderr" in tscError
      ? String(tscError.stderr)
      : "";
  console.warn(
    `[plugin-api] root-source contract emit failed for ${pkgDir}\n${stderr.slice(0, 2000)}`,
  );
  return false;
}

/** Write a `package.json` for an emitted contract whose `types`/`exports`
 * resolve to the `.d.ts` files (not the unpublished `src/*.ts`). API
 * Extractor resolves a `bundledPackage`'s entry through its real
 * `package.json`, so without this it would follow `exports` back to source
 * and reject the `.ts`. Subpath keys map to same-named `.d.ts` siblings. */
function writeContractManifest(srcManifestPath: string, destDir: string): void {
  const orig = contractPackageSchema.parse(
    JSON.parse(readFileSync(srcManifestPath, "utf8")),
  );
  const origExports = orig.exports ?? { ".": "./src/index.ts" };
  const exports: Record<string, string> = {};
  for (const key of Object.keys(origExports)) {
    exports[key] = key === "." ? "./index.d.ts" : `${key}.d.ts`;
  }
  writeFileSync(
    join(destDir, "package.json"),
    `${JSON.stringify(
      {
        name: orig.name,
        version: orig.version ?? "0.0.0",
        type: orig.type ?? "module",
        // npm's auto-provenance validates this against the publishing
        // repo — without it the publish is rejected with E422.
        repository: {
          type: "git",
          url: "git+https://github.com/vargasjr-dev/mycadet-temp.git",
        },
        types: "./index.d.ts",
        exports,
      },
      null,
      2,
    )}\n`,
  );
}

function buildRuntimeStub(declarationPath: string): string {
  const program = ts.createProgram([declarationPath], {
    target: ts.ScriptTarget.ESNext,
    skipLibCheck: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(declarationPath);
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) {
    throw new Error(
      `Could not read plugin API exports from ${declarationPath}`,
    );
  }

  const exports = checker
    .getExportsOfModule(moduleSymbol)
    .filter((symbol) => {
      const target =
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol;
      return Boolean(target.flags & ts.SymbolFlags.Value);
    })
    .map((symbol) => symbol.getName())
    .sort();
  if (exports.length === 0) {
    throw new Error("Plugin API declarations contain no runtime exports");
  }

  return [
    "// Generated by scripts/build-plugin-api.ts — do not edit by hand.",
    ...exports.map((name) => `export const ${name} = undefined;`),
    "",
  ].join("\n");
}

function main(): void {
  const { version, buildDir } = parseArgs(Bun.argv.slice(2));

  const outDir = join(buildDir, "out");
  const pkgDir = join(buildDir, "package");
  const nodeModulesDir = join(buildDir, "node_modules");
  const cadetOverlay = join(nodeModulesDir, "@mycadet");

  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(cadetOverlay, { recursive: true });

  // 1. Emit declarations for the authoring surface and everything it reaches.
  console.log("[plugin-api] emitting authoring-surface declarations…");
  run(TSC, ["-p", "tsconfig.plugin-api.json"], ASSISTANT_DIR);

  // 2. Emit each `@mycadet/*` contract the surface reaches into an overlay
  //    `node_modules`, each with a `package.json` pointing at its `.d.ts`, so
  //    API Extractor inlines them (as `bundledPackages`) instead of leaving
  //    dangling `@mycadet/*` imports an external consumer can't resolve.
  console.log("[plugin-api] emitting workspace contract declarations…");
  const cadetDir = join(NODE_MODULES, "@mycadet");
  const bundled: string[] = [];
  for (const name of readdirSync(cadetDir)) {
    const dir = join(cadetDir, name);
    const dest = join(cadetOverlay, name);
    if (!existsSync(join(dir, "src"))) {
      // Root-source contract (no src/ tree): emit from the exports map.
      if (emitRootSourceContract(dir, dest)) {
        writeContractManifest(join(dir, "package.json"), dest);
        bundled.push(`@mycadet/${name}`);
      }
      continue;
    }
    if (!existsSync(join(dir, "tsconfig.json"))) {
      continue;
    }
    if (emitContract(dir, dest)) {
      writeContractManifest(join(dir, "package.json"), dest);
      bundled.push(`@mycadet/${name}`);
    }
  }
  bundled.sort();

  // `zod` is the sole external dependency of the rolled-up surface; symlink it
  // so the compiler resolves it while API Extractor leaves it as an import.
  symlinkSync(join(NODE_MODULES, "zod"), join(nodeModulesDir, "zod"), "dir");

  // 3. Generate the API Extractor compiler tsconfig + config.
  writeFileSync(
    join(buildDir, "tsconfig.dts.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          types: [],
        },
        include: ["dts/**/*.d.ts"],
      },
      null,
      2,
    )}\n`,
  );

  writeFileSync(
    join(buildDir, "api-extractor.json"),
    `${JSON.stringify(
      {
        $schema:
          "https://developer.microsoft.com/json-schemas/api-extractor/v7/api-extractor.schema.json",
        projectFolder: ".",
        mainEntryPointFilePath: "<projectFolder>/dts/plugin-api/index.d.ts",
        bundledPackages: bundled,
        compiler: { tsconfigFilePath: "<projectFolder>/tsconfig.dts.json" },
        dtsRollup: {
          enabled: true,
          untrimmedFilePath: "<projectFolder>/out/index.d.ts",
        },
        apiReport: { enabled: false },
        docModel: { enabled: false },
        tsdocMetadata: { enabled: false },
        messages: {
          compilerMessageReporting: { default: { logLevel: "none" } },
          extractorMessageReporting: { default: { logLevel: "none" } },
        },
      },
      null,
      2,
    )}\n`,
  );

  // 4. Roll up the reachable declarations into a single self-contained file.
  console.log("[plugin-api] rolling up declarations with API Extractor…");
  run(API_EXTRACTOR, ["run", "--local", "-c", "api-extractor.json"], buildDir);

  const rollup = join(outDir, "index.d.ts");
  if (!existsSync(rollup)) {
    throw new Error(`API Extractor did not produce ${rollup}`);
  }

  // 5. Assemble the publishable package directory.
  mkdirSync(pkgDir, { recursive: true });

  // Ship the app-side ambient global (`window.cadet`) as `app.d.ts`, exposed
  // via the `@mycadet/plugin-api/app` subpath. Plugin *apps* reference it
  // (`/// <reference types="@mycadet/plugin-api/app" />` or a tsconfig
  // `types` entry) instead of hand-declaring `window.cadet`. The main rollup
  // triple-slash-references it too, so importing anything from the package
  // also pulls the global in.
  cpSync(
    join(ASSISTANT_DIR, "src", "plugin-api", "app-globals.d.ts"),
    join(pkgDir, "app.d.ts"),
  );
  writeFileSync(
    join(pkgDir, "index.d.ts"),
    `/// <reference path="./app.d.ts" />\n${readFileSync(rollup, "utf8")}`,
  );
  writeFileSync(join(pkgDir, "index.js"), buildRuntimeStub(rollup));
  writeFileSync(
    join(pkgDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@mycadet/plugin-api",
        version,
        description:
          "Public TypeScript authoring contract for Cadet assistant plugins.",
        license: "MIT",
        type: "module",
        main: "./index.js",
        types: "./index.d.ts",
        exports: {
          ".": {
            types: "./index.d.ts",
            import: "./index.js",
            default: "./index.js",
          },
          // App-side ambient globals (`window.cadet`). Types-only — the
          // runtime is injected by the host into the app's sandboxed iframe,
          // so there is nothing to import at runtime.
          "./app": {
            types: "./app.d.ts",
          },
        },
        files: ["index.js", "index.d.ts", "app.d.ts"],
        dependencies: { zod: ZOD_VERSION },
        publishConfig: { access: "public" },
        repository: {
          type: "git",
          url: "git+https://github.com/vargasjr-dev/mycadet-temp.git",
          directory: "assistant/src/plugin-api",
        },
      },
      null,
      2,
    )}\n`,
  );

  console.log(
    `[plugin-api] built @mycadet/plugin-api@${version} → ${pkgDir}\n` +
      `[plugin-api] inlined contracts: ${bundled.join(", ")}`,
  );
}

main();
