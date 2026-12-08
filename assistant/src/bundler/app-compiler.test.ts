/**
 * Tests for POST apps/:id/refresh (apps_refresh) in the shared route table.
 *
 * `mock.module` is process-global in Bun. Stubs delegate to the real
 * implementations unless this file's tests are running.
 */
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import type { CompileResult } from "./app-compiler.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { setDefaultTimeout } from "bun:test";
import { compileApp as compileAppReal } from "./app-compiler.js";
import { ensureCompilerTools } from "./compiler-tools.js";
import {
  ALLOWED_PACKAGES,
  getCacheDir,
  isBareImport,
  packageName,
  resolvePackage,
} from "./package-resolver.js";
import { ensureBun } from "../util/bun-runtime.js";

let mockActive = false;

const realCompiler = { ...(await import("./app-compiler.js")) };
const realNotify = {
  ...(await import("../daemon/app-change-notify.js")),
};
const realPinStore = {
  ...(await import("../apps/app-pin-store.js")),
};

const compileApp = mock(
  async (
    _appDir: Parameters<typeof realCompiler.compileApp>[0],
  ): Promise<CompileResult> => ({
    ok: true,
    errors: [],
    warnings: [],
    durationMs: 11,
  }),
);
const notifyAppSurfacesChanged = mock(
  (..._args: Parameters<typeof realNotify.notifyAppSurfacesChanged>) => {},
);

mock.module("./app-compiler.js", () => ({
  ...realCompiler,
  compileApp: (...args: Parameters<typeof realCompiler.compileApp>) => {
    if (!mockActive) {
      return realCompiler.compileApp(...args);
    }
    return compileApp(...args);
  },
}));

mock.module("../daemon/app-change-notify.js", () => ({
  ...realNotify,
  notifyAppSurfacesChanged: (
    ...args: Parameters<typeof realNotify.notifyAppSurfacesChanged>
  ) => {
    if (!mockActive) {
      return realNotify.notifyAppSurfacesChanged(...args);
    }
    return notifyAppSurfacesChanged(...args);
  },
}));

mock.module("../apps/app-pin-store.js", () => ({
  ...realPinStore,
  listAppPins: () => {
    if (!mockActive) {
      return realPinStore.listAppPins();
    }
    return [];
  },
}));

const { createApp } = await import("../apps/app-store.js");
const { getWorkspacePluginsDir } = await import("../util/layout.js");
const { ROUTES } = await import("../runtime/routes/app-management-routes.js");

function findHandler(operationId: string) {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

const handleRefreshApp = findHandler("apps_refresh");
const handleListApps = findHandler("apps_list");

let workspaceDir: string;
let previousWorkspaceDir: string | undefined;

describe("apps_refresh route", () => {
  beforeEach(() => {
    mockActive = true;
  });
  afterEach(() => {
    mockActive = false;
  });
  beforeEach(() => {
    previousWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
    workspaceDir = join(
      tmpdir(),
      `cadet-apps-refresh-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    process.env.CADET_WORKSPACE_DIR = workspaceDir;
    compileApp.mockClear();
    notifyAppSurfacesChanged.mockClear();
    compileApp.mockResolvedValue({
      ok: true,
      errors: [],
      warnings: [],
      durationMs: 11,
    });
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    if (previousWorkspaceDir === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = previousWorkspaceDir;
    }
  });

  test("is registered on the shared app-management ROUTES table", () => {
    expect(typeof handleRefreshApp).toBe("function");
  });

  test("compiles a workspace app and notifies surfaces", async () => {
    const created = createApp({
      name: "Budget",
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });

    const result = await handleRefreshApp({
      pathParams: { id: created.id },
    });

    expect(compileApp).toHaveBeenCalled();
    expect(notifyAppSurfacesChanged).toHaveBeenCalledWith(created.id, {
      fileChange: true,
    });
    expect(result).toEqual({
      ok: true,
      appId: created.id,
      name: "Budget",
      compiled: true,
      compile_duration_ms: 11,
    });
  });

  test("advances the workspace app list revision when compiled output changes", async () => {
    const created = createApp({
      name: "Budget",
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });
    const builtAt = Math.ceil(created.updatedAt) + 1_000;
    compileApp.mockImplementationOnce(async (appDir) => {
      const distDir = join(appDir, "dist");
      mkdirSync(distDir, { recursive: true });
      utimesSync(distDir, new Date(builtAt), new Date(builtAt));
      return { ok: true, errors: [], warnings: [], durationMs: 11 };
    });

    await handleRefreshApp({ pathParams: { id: created.id } });
    const listed = z
      .looseObject({
        apps: z.array(z.looseObject({ id: z.string(), updatedAt: z.number() })),
      })
      .parse(await handleListApps({}));

    expect(listed.apps.find((app) => app.id === created.id)?.updatedAt).toBe(
      builtAt,
    );
  });

  test("compiles a plugin app in place", async () => {
    const pluginName = `charts-${Math.random().toString(36).slice(2, 8)}`;
    const pluginDir = join(getWorkspacePluginsDir(), pluginName);
    mkdirSync(join(pluginDir, "apps", "viewer"), { recursive: true });
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({ name: pluginName, version: "1.0.0" }),
    );
    writeFileSync(join(pluginDir, "apps", "viewer", "index.html"), "<h1></h1>");
    const pluginAppId = `plugins~${pluginName}~viewer`;

    const result = await handleRefreshApp({
      pathParams: { id: pluginAppId },
    });

    expect(compileApp).toHaveBeenCalledWith(join(pluginDir, "apps", "viewer"));
    expect(notifyAppSurfacesChanged).toHaveBeenCalledWith(pluginAppId, {
      fileChange: true,
    });
    expect(result).toMatchObject({
      ok: true,
      appId: pluginAppId,
      name: "viewer",
      compiled: true,
    });
  });

  test("advances the plugin app list revision when compiled output changes", async () => {
    const pluginName = `charts-${Math.random().toString(36).slice(2, 8)}`;
    const appDir = join(getWorkspacePluginsDir(), pluginName, "apps", "viewer");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(getWorkspacePluginsDir(), pluginName, "package.json"),
      JSON.stringify({ name: pluginName, version: "1.0.0" }),
    );
    const pluginAppId = `plugins~${pluginName}~viewer`;
    const before = z
      .looseObject({
        apps: z.array(z.looseObject({ id: z.string(), updatedAt: z.number() })),
      })
      .parse(await handleListApps({}));
    const previousRevision = before.apps.find(
      (app) => app.id === pluginAppId,
    )?.updatedAt;
    expect(previousRevision).toBeDefined();
    const builtAt = Math.ceil(previousRevision!) + 1_000;
    compileApp.mockImplementationOnce(async (sourceDir) => {
      const distDir = join(sourceDir, "dist");
      mkdirSync(distDir, { recursive: true });
      utimesSync(distDir, new Date(builtAt), new Date(builtAt));
      return { ok: true, errors: [], warnings: [], durationMs: 11 };
    });

    await handleRefreshApp({ pathParams: { id: pluginAppId } });
    const after = z
      .looseObject({
        apps: z.array(z.looseObject({ id: z.string(), updatedAt: z.number() })),
      })
      .parse(await handleListApps({}));

    expect(after.apps.find((app) => app.id === pluginAppId)?.updatedAt).toBe(
      builtAt,
    );
  });

  test("returns compile errors without throwing", async () => {
    const created = createApp({
      name: "Budget",
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });
    compileApp.mockImplementationOnce(async () => ({
      ok: false,
      errors: [{ text: "Could not resolve foo" }],
      warnings: [],
      durationMs: 4,
    }));

    const result = await handleRefreshApp({
      pathParams: { id: created.id },
    });

    expect(result).toMatchObject({
      compiled: false,
      compile_errors: [{ text: "Could not resolve foo" }],
    });
    expect(notifyAppSurfacesChanged).toHaveBeenCalled();
  });

  test("throws not found for an unknown app", async () => {
    await expect(
      handleRefreshApp({ pathParams: { id: "missing" } }),
    ).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

// ---------------------------------------------------------------------------
// Shared temp directory
// ---------------------------------------------------------------------------

let tempDir: string;

// Compiler-tool download (esbuild + preact from npm) can take 10s+ on a cold
// CI cache. Raise the file-level default so beforeAll isn't killed mid-install.
// Each test file runs in its own process, so this doesn't leak.
setDefaultTimeout(30_000);

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "app-compiler-test-"));
  await ensureCompilerTools();
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

/** Scaffold a minimal app directory with src/main.tsx and src/index.html. */
async function scaffold(
  name: string,
  files: Record<string, string>,
): Promise<string> {
  const appDir = join(tempDir, name);
  const srcDir = join(appDir, "src");
  await mkdir(srcDir, { recursive: true });
  for (const [filename, content] of Object.entries(files)) {
    const filePath = join(srcDir, filename);
    await writeFile(filePath, content);
  }
  return appDir;
}

/**
 * Download `pkg` into bun's global module cache via a throwaway install.
 *
 * `resolvePackage` bounds its own install at INSTALL_TIMEOUT_MS (10s), which a
 * cold global cache can exceed for a large package on a slow network. Priming
 * first is unbounded, so the install the test measures resolves from cache and
 * stays well inside that bound.
 */
async function primeBunCache(pkg: string): Promise<void> {
  const primeDir = join(tempDir, `prime-${pkg.replaceAll(/[^a-z0-9]/gi, "-")}`);
  await mkdir(primeDir, { recursive: true });
  await writeFile(
    join(primeDir, "package.json"),
    JSON.stringify({ name: "prime-cache", private: true }),
  );
  const proc = Bun.spawn([await ensureBun(), "install", "--no-save", pkg], {
    cwd: primeDir,
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
}

const MINIMAL_HTML = `<!DOCTYPE html>
<html>
<head><title>Test</title></head>
<body>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("compileApp", () => {
  test("compiles minimal TSX app and produces dist/main.js + dist/index.html", async () => {
    const appDir = await scaffold("basic", {
      "main.tsx": `const App = () => { const el = document.createElement("div"); el.textContent = "hello"; return el; }; App();`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.durationMs).toBeLessThan(5000);

    // dist/main.js should exist and contain bundled code
    const js = await readFile(join(appDir, "dist", "main.js"), "utf-8");
    expect(js.length).toBeGreaterThan(0);

    // dist/index.html should exist and have the script tag injected
    const html = await readFile(join(appDir, "dist", "index.html"), "utf-8");
    expect(html).toContain('src="main.js"');
    expect(html).toContain('type="module"');

    const fingerprint = z
      .looseObject({
        algorithm: z.string(),
        files: z.record(z.string(), z.string()),
      })
      .parse(
        JSON.parse(
          await readFile(
            join(appDir, "dist", ".source-fingerprint.json"),
            "utf-8",
          ),
        ),
      );
    expect(fingerprint.algorithm).toBe("sha256");
    expect(fingerprint.files["src/main.tsx"]).toMatch(/^[0-9a-f]{64}$/);
  });

  test("compiles preact JSX correctly", async () => {
    const appDir = await scaffold("preact-jsx", {
      "main.tsx": `import { render } from "preact";
const App = () => <div>Hello</div>;
render(<App />, document.body);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);

    const js = await readFile(join(appDir, "dist", "main.js"), "utf-8");
    // The output should contain preact's runtime code (bundled)
    expect(js.length).toBeGreaterThan(100);
  });

  test("strips TypeScript types", async () => {
    const appDir = await scaffold("ts-types", {
      "main.tsx": `interface Greeting { name: string; }
const greet = (g: Greeting): string => g.name;
console.log(greet({ name: "world" }));`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(true);

    const js = await readFile(join(appDir, "dist", "main.js"), "utf-8");
    // Interface declarations should be stripped
    expect(js).not.toContain("interface");
    expect(js).toContain("world");
  });

  test("CSS imports produce dist/main.css and inject link tag", async () => {
    const appDir = await scaffold("css-import", {
      "main.tsx": `import "./style.css";
console.log("styled");`,
      "style.css": `body { background: red; }`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(true);

    const css = await readFile(join(appDir, "dist", "main.css"), "utf-8");
    expect(css).toContain("background");

    const html = await readFile(join(appDir, "dist", "index.html"), "utf-8");
    expect(html).toContain('href="main.css"');
    expect(html).toContain("stylesheet");
  });

  test("returns ok: false with diagnostics on syntax error", async () => {
    const appDir = await scaffold("syntax-error", {
      "main.tsx": `const x: number = <<<INVALID>>>;`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toBeTruthy();
  });

  test("dist/index.html has script tag injected", async () => {
    const appDir = await scaffold("script-injection", {
      "main.tsx": `console.log("hi");`,
      "index.html": `<!DOCTYPE html>
<html>
<head><title>Inject Test</title></head>
<body>
<div id="app"></div>
</body>
</html>`,
    });

    const result = await compileAppReal(appDir);
    expect(result.ok).toBe(true);

    const html = await readFile(join(appDir, "dist", "index.html"), "utf-8");
    expect(html).toContain('<script type="module" src="main.js"></script>');
    // Original content should be preserved
    expect(html).toContain('<div id="app"></div>');
  });

  test("does not duplicate script tag if already present", async () => {
    const appDir = await scaffold("no-dup-script", {
      "main.tsx": `console.log("hi");`,
      "index.html": `<!DOCTYPE html>
<html>
<head><title>Test</title></head>
<body>
<script type="module" src="main.js"></script>
</body>
</html>`,
    });

    const result = await compileAppReal(appDir);
    expect(result.ok).toBe(true);

    const html = await readFile(join(appDir, "dist", "index.html"), "utf-8");
    const matches = html.match(/src="main\.js"/g);
    expect(matches).toHaveLength(1);
  });

  test("disallowed package import produces a clear error", async () => {
    const appDir = await scaffold("disallowed-pkg", {
      "main.tsx": `import leftpad from "left-pad";\nconsole.log(leftpad("hi", 5));`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain("left-pad");
  });

  test("allowed package (zod) compiles successfully", async () => {
    const appDir = await scaffold("allowed-pkg-zod", {
      "main.tsx": `import { z } from "zod";\nconst schema = z.string();\nconsole.log(schema.parse("hello"));`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);

    const js = await readFile(join(appDir, "dist", "main.js"), "utf-8");
    expect(js.length).toBeGreaterThan(100);
  }, 30_000);

  test("rejects relative import that escapes app directory", async () => {
    const appDir = await scaffold("escape-relative", {
      "main.tsx": `import data from "../../../../../etc/passwd";\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("rejects absolute path import", async () => {
    const appDir = await scaffold("escape-absolute", {
      "main.tsx": `import data from "/etc/passwd";\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("allows relative imports within app directory", async () => {
    const appDir = await scaffold("local-relative", {
      "main.tsx": `import { helper } from "../utils";\nconsole.log(helper);`,
      "index.html": MINIMAL_HTML,
    });
    // "../utils" from src/main.tsx resolves to appDir/utils.ts, one level
    // above src/ but still inside the app directory.
    await writeFile(join(appDir, "utils.ts"), `export const helper = "ok";\n`);

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  test("rejects hex-escaped import that decodes to path traversal", async () => {
    const appDir = await scaffold("escape-hex", {
      // \x2e = '.', so this decodes to ../../../../etc/passwd
      "main.tsx": `import data from "\\x2e\\x2e/\\x2e\\x2e/\\x2e\\x2e/\\x2e\\x2e/etc/passwd";\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("rejects unicode-escaped import that decodes to path traversal", async () => {
    const appDir = await scaffold("escape-unicode", {
      // \u002e = '.', \u002f = '/'
      "main.tsx": `import data from "\\u002e\\u002e\\u002f\\u002e\\u002e/etc/passwd";\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("rejects import hidden behind block comment", async () => {
    const appDir = await scaffold("escape-block-comment", {
      "main.tsx": `import data from /* bypass */ "../../../../etc/passwd";\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("rejects import hidden behind line comment", async () => {
    const appDir = await scaffold("escape-line-comment", {
      "main.tsx": `import data from // bypass\n"../../../../etc/passwd";\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("rejects dynamic import escaping app directory", async () => {
    const appDir = await scaffold("escape-dynamic", {
      "main.tsx": `const data = await import("../../../../../etc/hosts");\nconsole.log(data);`,
      "index.html": MINIMAL_HTML,
    });

    const result = await compileAppReal(appDir);

    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0].text).toContain(
      "resolves outside the app directory",
    );
  });

  test("allowed package uses shared cache on second build", async () => {
    // First build installs the package
    const appDir1 = await scaffold("cache-test-1", {
      "main.tsx": `import { z } from "zod";\nconsole.log(z.string());`,
      "index.html": MINIMAL_HTML,
    });
    const r1 = await compileAppReal(appDir1);
    expect(r1.ok).toBe(true);

    // The cache dir should now have zod
    const cacheDir = getCacheDir();
    expect(existsSync(join(cacheDir, "node_modules", "zod"))).toBe(true);

    // Second build should reuse the cache (no install needed)
    const appDir2 = await scaffold("cache-test-2", {
      "main.tsx": `import { z } from "zod";\nconst s = z.number();\nconsole.log(s.parse(42));`,
      "index.html": MINIMAL_HTML,
    });
    const r2 = await compileAppReal(appDir2);
    expect(r2.ok).toBe(true);
  }, 30_000);

  test("concurrent callers during an in-flight compile coalesce to at most one follow-up", async () => {
    const appDir = await scaffold("concurrent-dedup", {
      "main.tsx": `console.log("hello");`,
      "index.html": MINIMAL_HTML,
    });

    // Kick off three concurrent compiles. Serialisation guarantees the
    // first runs to completion alone; callers 2 and 3 coalesce into a
    // single follow-up compile that begins after the first settles.
    const [r1, r2, r3] = await Promise.all([
      compileAppReal(appDir),
      compileAppReal(appDir),
      compileAppReal(appDir),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);

    // Callers 2 and 3 share the coalesced follow-up promise.
    expect(r2).toBe(r3);
    // Caller 1 ran a distinct compile from the coalesced follow-up.
    expect(r1).not.toBe(r2);

    // Final dist/ output must be intact regardless of how many compiles
    // ran: main.js non-empty and index.html has the injected script tag.
    const js = await readFile(join(appDir, "dist", "main.js"), "utf-8");
    expect(js.length).toBeGreaterThan(0);
    const html = await readFile(join(appDir, "dist", "index.html"), "utf-8");
    expect(html).toContain('src="main.js"');
  });

  test("source edit during an in-flight compile is picked up by the follow-up", async () => {
    const appDir = await scaffold("mid-build-edit", {
      "main.tsx": `console.log("original");`,
      "index.html": MINIMAL_HTML,
    });

    // Start the first compile but do not await it yet.
    const first = compileAppReal(appDir);

    // Mutate the source while the first compile is still running, then
    // request another compile. The follow-up must read the updated source
    // rather than silently reusing the first compile's (now stale) output.
    await writeFile(join(appDir, "src", "main.tsx"), `console.log("updated");`);
    const second = compileAppReal(appDir);

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1).not.toBe(r2);

    const js = await readFile(join(appDir, "dist", "main.js"), "utf-8");
    expect(js).toContain("updated");
    expect(js).not.toContain("original");
  });
});

// ---------------------------------------------------------------------------
// Package resolver unit tests
// ---------------------------------------------------------------------------

describe("package-resolver", () => {
  test("isBareImport identifies bare specifiers", () => {
    expect(isBareImport("date-fns")).toBe(true);
    expect(isBareImport("zod")).toBe(true);
    expect(isBareImport("@scope/pkg")).toBe(true);
    expect(isBareImport("./local")).toBe(false);
    expect(isBareImport("../parent")).toBe(false);
    expect(isBareImport("/absolute")).toBe(false);
    expect(isBareImport("preact")).toBe(false);
    expect(isBareImport("preact/hooks")).toBe(false);
    expect(isBareImport("react")).toBe(false);
    expect(isBareImport("react-dom")).toBe(false);
  });

  test("packageName extracts top-level name", () => {
    expect(packageName("date-fns")).toBe("date-fns");
    expect(packageName("date-fns/format")).toBe("date-fns");
    expect(packageName("@scope/pkg")).toBe("@scope/pkg");
    expect(packageName("@scope/pkg/sub")).toBe("@scope/pkg");
  });

  test("resolvePackage returns null for disallowed packages", async () => {
    const result = await resolvePackage("left-pad");
    expect(result).toBeNull();
  });

  test("ALLOWED_PACKAGES contains expected entries", () => {
    expect(ALLOWED_PACKAGES).toContain("date-fns");
    expect(ALLOWED_PACKAGES).toContain("chart.js");
    expect(ALLOWED_PACKAGES).toContain("lodash-es");
    expect(ALLOWED_PACKAGES).toContain("zod");
    expect(ALLOWED_PACKAGES).toContain("clsx");
  });

  // `lucide` (the vanilla package) exports icon data arrays, not Preact
  // components, and unpacks to ~29 MB for no benefit. Apps use inline SVG.
  test("ALLOWED_PACKAGES excludes lucide", () => {
    expect(ALLOWED_PACKAGES).not.toContain("lucide");
  });

  // `chart.js` is a large allowlisted package: it must install into the shared
  // cache and resolve so apps importing it can compile.
  test("resolvePackage installs a large allowlisted package", async () => {
    await primeBunCache("chart.js");

    const result = await resolvePackage("chart.js");
    expect(result).not.toBeNull();
    expect(existsSync(join(getCacheDir(), "node_modules", "chart.js"))).toBe(
      true,
    );
  }, 60_000);
});
