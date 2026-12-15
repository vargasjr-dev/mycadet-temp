import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { z } from "zod";

import { seedApp } from "../../__tests__/helpers/seed-app.js";
import {
  getAppDirPath,
  UNSUPPORTED_LEGACY_APP_HTML,
} from "../../apps/app-store.js";
import { getWorkspacePluginsDir } from "../../util/layout.js";
import {
  appImportBundleResponseSchema,
  appOpenResponseSchema,
  ROUTES as APP_MGMT_ROUTES,
} from "./app-management-routes.js";
import { ROUTES } from "./app-routes.js";
import { BadRequestError, NotFoundError } from "./errors.js";
import type { ResponseHeaderArgs, RouteDefinition } from "./types.js";

beforeAll(() => {
  // Real store rows written in the on-disk format. The compiled app carries
  // a dist/index.html; the legacy app has only a root index.html and no src/.
  seedApp({ id: "app-1", name: "Compiled App", schemaJson: "{}" });
  const appDir = getAppDirPath("app-1");
  mkdirSync(join(appDir, "dist"), { recursive: true });
  writeFileSync(
    join(appDir, "dist", "index.html"),
    '<!DOCTYPE html><html><head></head><body><script src="main.js"></script></body></html>',
  );
  seedApp({
    id: "legacy-1",
    name: "Legacy App",
    htmlDefinition: "<div>Hello</div>",
    schemaJson: "{}",
  });
});

/** Find a route by operationId. */
function getRoute(operationId: string): RouteDefinition {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route not found: ${operationId}`);
  }
  return route;
}

/** Resolve responseHeaders from a route definition for the given args. */
function getResponseHeaders(
  operationId: string,
  args: ResponseHeaderArgs,
): Record<string, string> {
  const route = getRoute(operationId);
  if (!route.responseHeaders) {
    return {};
  }
  if (typeof route.responseHeaders === "function") {
    return route.responseHeaders(args);
  }
  return route.responseHeaders;
}

/** Parse CSP header into a directive map. */
function parseCsp(header: string): Record<string, string> {
  const directives: Record<string, string> = {};
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx === -1) {
      continue;
    }
    directives[trimmed.slice(0, spaceIdx)] = trimmed.slice(spaceIdx + 1);
  }
  return directives;
}

describe("app-routes CSP headers", () => {
  test("does NOT include 'unsafe-inline' in script-src", () => {
    const headers = getResponseHeaders("pages_serve", {
      pathParams: { appId: "app-1" },
    });
    const directives = parseCsp(headers["Content-Security-Policy"]);
    expect(directives["script-src"]).not.toContain("'unsafe-inline'");
  });

  test("includes 'self' in script-src for external main.js", () => {
    const headers = getResponseHeaders("pages_serve", {
      pathParams: { appId: "app-1" },
    });
    const directives = parseCsp(headers["Content-Security-Policy"]);
    expect(directives["script-src"]).toContain("'self'");
  });

  test("includes 'unsafe-inline' in style-src", () => {
    const headers = getResponseHeaders("pages_serve", {
      pathParams: { appId: "app-1" },
    });
    const directives = parseCsp(headers["Content-Security-Policy"]);
    expect(directives["style-src"]).toContain("'unsafe-inline'");
  });

  test("has img-src with self, data, and https", () => {
    const headers = getResponseHeaders("pages_serve", {
      pathParams: { appId: "app-1" },
    });
    const directives = parseCsp(headers["Content-Security-Policy"]);
    expect(directives["img-src"]).toContain("'self'");
    expect(directives["img-src"]).toContain("data:");
    expect(directives["img-src"]).toContain("https:");
  });
});

describe("handleServePage", () => {
  const pageHandler = getRoute("pages_serve").handler;

  test("serves compiled dist/index.html for compiled apps", () => {
    const html = z
      .string()
      .parse(pageHandler({ pathParams: { appId: "app-1" } }));
    expect(html).toContain("/v1/apps/app-1/dist/main.js");
  });

  test("serves the unsupported-format message for legacy single-file apps", () => {
    const html = z
      .string()
      .parse(pageHandler({ pathParams: { appId: "legacy-1" } }));
    expect(html).toContain(UNSUPPORTED_LEGACY_APP_HTML);
    expect(html).not.toContain("<div>Hello</div>");
  });

  test("throws NotFoundError for unknown apps", () => {
    expect(() => pageHandler({ pathParams: { appId: "nope" } })).toThrow(
      NotFoundError,
    );
  });
});

describe("handleServeDistFile appId validation", () => {
  const distHandler = getRoute("apps_dist_file").handler;

  test("rejects appId with encoded path traversal (..)", () => {
    expect(() =>
      distHandler({ pathParams: { appId: "..", filename: "main.js" } }),
    ).toThrow(BadRequestError);
  });

  test("rejects appId with forward slash", () => {
    expect(() =>
      distHandler({
        pathParams: { appId: "../../etc", filename: "main.js" },
      }),
    ).toThrow(BadRequestError);
  });

  test("rejects appId with backslash", () => {
    expect(() =>
      distHandler({
        pathParams: { appId: "foo\\bar", filename: "main.js" },
      }),
    ).toThrow(BadRequestError);
  });

  test("rejects empty appId", () => {
    expect(() =>
      distHandler({ pathParams: { appId: "", filename: "main.js" } }),
    ).toThrow(BadRequestError);
  });

  test("rejects appId with leading whitespace", () => {
    expect(() =>
      distHandler({
        pathParams: { appId: " app-1", filename: "main.js" },
      }),
    ).toThrow(BadRequestError);
  });

  test("rejects appId with trailing whitespace", () => {
    expect(() =>
      distHandler({
        pathParams: { appId: "app-1 ", filename: "main.js" },
      }),
    ).toThrow(BadRequestError);
  });

  test("rejects appId containing .. in the middle", () => {
    expect(() =>
      distHandler({
        pathParams: { appId: "foo..bar", filename: "main.js" },
      }),
    ).toThrow(BadRequestError);
  });

  test("allows valid appId and filename (file not found throws NotFoundError)", () => {
    expect(() =>
      distHandler({
        pathParams: { appId: "app-1", filename: "main.js" },
      }),
    ).toThrow(NotFoundError);
  });
});

import assert from "node:assert/strict";

describe("plugin app routes", () => {
  const originalWorkspace = process.env.CADET_WORKSPACE_DIR;

  let workspaceDir: string;

  const assetResponseSchema = z.instanceof(Uint8Array);

  function findRoute(routes: RouteDefinition[], operationId: string) {
    const route = routes.find(
      (candidate) => candidate.operationId === operationId,
    );
    if (!route) {
      throw new Error(`Route not found: ${operationId}`);
    }
    return route;
  }

  /** Install a plugin with a package.json and one bundled app directory. */
  function installPluginApp(
    plugin: string,
    app: string,
    files: Record<string, string>,
  ): void {
    const appDir = join(getWorkspacePluginsDir(), plugin, "apps", app);
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(getWorkspacePluginsDir(), plugin, "package.json"),
      JSON.stringify({ name: plugin, version: "1.0.0" }),
    );
    for (const [rel, content] of Object.entries(files)) {
      const full = join(appDir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
  }

  beforeEach(() => {
    workspaceDir = join(
      tmpdir(),
      `cadet-plugin-serve-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    process.env.CADET_WORKSPACE_DIR = workspaceDir;
  });

  afterEach(() => {
    if (originalWorkspace === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = originalWorkspace;
    }
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  describe("plugin app serve routes", () => {
    test("pages_serve renders a plugin app's compiled dist/index.html", () => {
      installPluginApp("acme", "dash", {
        "dist/index.html":
          "<!DOCTYPE html><html><body><div id='root'>Plugin Home</div></body></html>",
      });
      const handler = findRoute(ROUTES, "pages_serve").handler;
      const html = z.string().parse(
        handler({
          pathParams: { appId: "plugins~acme~dash" },
        }),
      );

      expect(html).toContain("Plugin Home");
      expect(html).toContain("<!DOCTYPE html>");
    });

    test("pages_serve serves the unsupported-format message for a legacy single-file plugin app", () => {
      installPluginApp("acme", "old", {
        "index.html": "<div id='root'>Old App</div>",
      });
      const handler = findRoute(ROUTES, "pages_serve").handler;
      const html = z.string().parse(
        handler({
          pathParams: { appId: "plugins~acme~old" },
        }),
      );

      expect(html).toContain(UNSUPPORTED_LEGACY_APP_HTML);
      expect(html).not.toContain("Old App");
    });

    test("pages_serve 404s for an unknown / non-plugin id", () => {
      const handler = findRoute(ROUTES, "pages_serve").handler;
      expect(() =>
        handler({
          pathParams: { appId: "plugins~acme~missing" },
        }),
      ).toThrow(NotFoundError);
    });

    test("servePageHeaders CSP never allows inline scripts", () => {
      installPluginApp("acme", "multi", {
        "dist/index.html": "<script src='main.js'></script>",
      });
      const route = findRoute(ROUTES, "pages_serve");
      assert(typeof route.responseHeaders === "function");
      const headers = route.responseHeaders({
        pathParams: { appId: "plugins~acme~multi" },
      });

      expect(headers["Content-Security-Policy"]).toContain(
        "script-src 'self';",
      );
      expect(headers["Content-Security-Policy"]).not.toContain(
        "script-src 'self' 'unsafe-inline'",
      );
    });

    test("apps_asset serves a bundled asset from a plugin app dir", () => {
      installPluginApp("acme", "dash", {
        "index.html": "<div>x</div>",
        "logo.svg": "<svg>logo</svg>",
      });
      const handler = findRoute(ROUTES, "apps_asset").handler;
      const bytes = assetResponseSchema.parse(
        handler({
          pathParams: { appId: "plugins~acme~dash", path: "logo.svg" },
        }),
      );

      expect(Buffer.from(bytes).toString("utf-8")).toBe("<svg>logo</svg>");
    });

    test("apps_asset rejects traversal out of a plugin app dir", () => {
      installPluginApp("acme", "dash", { "index.html": "<div>x</div>" });
      const handler = findRoute(ROUTES, "apps_asset").handler;
      expect(() =>
        handler({
          pathParams: {
            appId: "plugins~acme~dash",
            path: "../../package.json",
          },
        }),
      ).toThrow(BadRequestError);
    });

    test("apps_dist_file serves a compiled asset from a plugin app dist/", () => {
      installPluginApp("acme", "multi", {
        "dist/index.html": "<html></html>",
        "dist/main.js": "console.log(1)",
      });
      const handler = findRoute(ROUTES, "apps_dist_file").handler;
      const bytes = assetResponseSchema.parse(
        handler({
          pathParams: { appId: "plugins~acme~multi", filename: "main.js" },
        }),
      );

      expect(Buffer.from(bytes).toString("utf-8")).toBe("console.log(1)");
    });
  });

  describe("apps_open reports app origin", () => {
    test("plugin app opens with a plugin:<name> origin", async () => {
      installPluginApp("acme", "dash", {
        "dist/index.html": "<div id='root'>Plugin Home</div>",
      });
      const handler = findRoute(APP_MGMT_ROUTES, "apps_open").handler;
      const result = appOpenResponseSchema.parse(
        await handler({
          pathParams: { id: "plugins~acme~dash" },
        }),
      );

      expect(result.origin).toBe("plugin:acme");
      expect(result.html).toContain("Plugin Home");
    });

    test("legacy single-file plugin app opens with the unsupported-format message", async () => {
      installPluginApp("acme", "old", {
        "index.html": "<div id='root'>Old App</div>",
      });
      const handler = findRoute(APP_MGMT_ROUTES, "apps_open").handler;
      const result = appOpenResponseSchema.parse(
        await handler({
          pathParams: { id: "plugins~acme~old" },
        }),
      );

      expect(result.origin).toBe("plugin:acme");
      expect(result.html).toContain(UNSUPPORTED_LEGACY_APP_HTML);
      expect(result.html).not.toContain("Old App");
    });

    test("workspace app opens with a workspace origin", async () => {
      // Import lazily so the workspace-dir override from beforeEach is in effect.
      const { createApp, getAppDirPath } =
        await import("../../apps/app-store.js");
      const app = createApp({
        name: "My App",
        schemaJson: "{}",
        htmlDefinition: "",
      });
      const distDir = join(getAppDirPath(app.id), "dist");
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        join(distDir, "index.html"),
        "<div id='root'>Workspace Home</div>",
      );
      const handler = findRoute(APP_MGMT_ROUTES, "apps_open").handler;
      const result = appOpenResponseSchema.parse(
        await handler({
          pathParams: { id: app.id },
        }),
      );

      expect(result.origin).toBe("workspace");
      expect(result.html).toContain("Workspace Home");
    });
  });

  describe("bundle import format gate", () => {
    async function buildBundle(formatVersion: number): Promise<Uint8Array> {
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      zip.file(
        "manifest.json",
        JSON.stringify({
          format_version: formatVersion,
          name: "Bundled App",
          created_at: "2025-01-01T00:00:00Z",
          created_by: "test",
          entry: "index.html",
          capabilities: [],
        }),
      );
      zip.file("index.html", "<div id='root'>Bundled</div>");
      zip.file("main.js", "console.log('bundled');");
      return zip.generateAsync({ type: "uint8array" });
    }

    test("apps_import_bundle rejects legacy format_version 1 bundles", async () => {
      const rawBody = await buildBundle(1);
      const handler = findRoute(APP_MGMT_ROUTES, "apps_import_bundle").handler;

      await expect(
        handler({
          rawBody,
          headers: { "content-type": "application/octet-stream" },
        }),
      ).rejects.toThrow(/format_version 1 is not supported/);
    });

    test("apps_import_bundle imports format_version 2 bundles", async () => {
      const rawBody = await buildBundle(2);
      const handler = findRoute(APP_MGMT_ROUTES, "apps_import_bundle").handler;

      const result = appImportBundleResponseSchema.parse(
        await handler({
          rawBody,
          headers: { "content-type": "application/octet-stream" },
        }),
      );

      expect(result.success).toBe(true);
      const { getAppDirPath } = await import("../../apps/app-store.js");
      expect(
        existsSync(join(getAppDirPath(result.appId), "dist", "index.html")),
      ).toBe(true);
    });
  });

  describe("multi-file plugin apps compile on open", () => {
    test("apps_open renders a plugin app with no dist without writing into the plugin tree", async () => {
      installPluginApp("acme", "board", {
        "src/index.html":
          `<!DOCTYPE html><html><head></head><body>` +
          `<div id="root"></div>` +
          `<script type="module" src="/src/main.tsx"></script></body></html>`,
        "src/main.tsx":
          `import { render } from "preact";\n` +
          `render(<div>Compiled Board</div>, document.getElementById("root")!);\n`,
      });
      const appDir = join(getWorkspacePluginsDir(), "acme", "apps", "board");
      // Precondition: a multi-file app (src/, no root index.html) with no dist yet.
      expect(existsSync(join(appDir, "dist"))).toBe(false);

      const handler = findRoute(APP_MGMT_ROUTES, "apps_open").handler;
      const result = appOpenResponseSchema.parse(
        await handler({
          pathParams: { id: "plugins~acme~board" },
        }),
      );

      // Rendered the compiled output, not the "not compiled yet" fallback.
      expect(result.html).toContain("Compiled Board");
      expect(result.html).not.toContain("not been compiled");
      expect(result.origin).toBe("plugin:acme");
      // The daemon must not write dist/ into the read-only plugin tree. That is
      // the monitor's job. The on-open build happened in a throwaway temp dir.
      expect(existsSync(join(appDir, "dist"))).toBe(false);
    }, 15_000);

    test("apps_open on a malformed plugin app (no src/, no dist/) serves the fallback, not a 500", async () => {
      // An app dir with neither a root index.html nor src/ nor dist/ is
      // classified as multi-file; the on-open compile must not throw.
      installPluginApp("acme", "broken", {});
      const handler = findRoute(APP_MGMT_ROUTES, "apps_open").handler;
      const result = appOpenResponseSchema.parse(
        await handler({
          pathParams: { id: "plugins~acme~broken" },
        }),
      );

      expect(result.origin).toBe("plugin:acme");
      expect(result.html).toContain("App compilation failed");
    });
  });

  describe("plugin apps are read-only over the management surface", () => {
    test("apps_delete rejects a plugin app id", () => {
      installPluginApp("acme", "dash", { "index.html": "<div>x</div>" });
      const handler = findRoute(APP_MGMT_ROUTES, "apps_delete").handler;
      expect(() =>
        handler({
          pathParams: { id: "plugins~acme~dash" },
          headers: {},
        }),
      ).toThrow(BadRequestError);
    });

    test("apps_data_mutate rejects a plugin app id", () => {
      installPluginApp("acme", "dash", { "index.html": "<div>x</div>" });
      const handler = findRoute(APP_MGMT_ROUTES, "apps_data_mutate").handler;
      expect(() =>
        handler({
          pathParams: { id: "plugins~acme~dash" },
          body: { method: "create", data: {} },
        }),
      ).toThrow(BadRequestError);
    });
  });
});
