import { beforeAll, describe, expect, test } from "bun:test";

import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import { getApp, listApps, readAppFileBytes } from "../../apps/app-store.js";
import { ensureCompilerTools } from "../../bundler/compiler-tools.js";
import { executeAppCreate, executeAppUpdate } from "./executors.js";
useWorkspaceDatabase();
beforeAll(async () => {
  await ensureCompilerTools();
}, 60000);
function created(result: { resolvedAppId?: string }) {
  if (!result.resolvedAppId) {
    throw new Error("App creation returned no id");
  }
  const app = getApp(result.resolvedAppId);
  if (!app) {
    throw new Error("App was not persisted");
  }
  return app;
}
function source(id: string, path: string) {
  return readAppFileBytes(id, path).toString("utf8");
}
describe("executeAppCreate", () => {
  test("falls back to the preview title when the name is omitted or blank", async () => {
    const result = await executeAppCreate({
      name: "   ",
      preview: { title: "Coffee Tracker" },
    });

    expect(result.isError).toBe(false);
    expect(created(result).name).toBe("Coffee Tracker");
  });

  test("defaults the name to 'New App' when neither name nor preview title is given", async () => {
    const result = await executeAppCreate({});

    expect(result.isError).toBe(false);
    expect(created(result).name).toBe("New App");
  });

  test("creates multifile app with src/ scaffold", async () => {
    const result = await executeAppCreate({
      name: "New App",
    });

    expect(result.isError).toBe(false);
    // htmlDefinition should be empty — the real source lives under src/
    expect(created(result).formatVersion).toBe(2);
    // Scaffold files should be written
    expect(source(created(result).id, "src/index.html")).toBeDefined();
    expect(source(created(result).id, "src/index.html")).toContain(
      "<title>New App</title>",
    );
    expect(source(created(result).id, "src/index.html")).toContain(
      '<div id="app"></div>',
    );
    expect(source(created(result).id, "src/main.tsx")).toBeDefined();
    expect(source(created(result).id, "src/main.tsx")).toContain(
      "import { render } from 'preact'",
    );
    expect(source(created(result).id, "src/main.tsx")).toContain(
      '{"Hello, New App!"}',
    );
    // next_steps directive must be present so the model keeps writing
    // real source files instead of treating the scaffold as done.
    const parsed = JSON.parse(result.content);
    expect(parsed.next_steps).toContain("placeholder src/main.tsx");
    expect(parsed.next_steps).toContain("app_refresh");
  });

  test("associates the new app with its conversation when a conversationId is given", async () => {
    const result = await executeAppCreate(
      { name: "Assoc App" },
      undefined,
      "conv-assoc-1",
    );

    expect(result.isError).toBe(false);
    expect(created(result).conversationIds).toContain("conv-assoc-1");
  });

  test("skips auto_open on scaffold even when proxy resolver is available", async () => {
    let proxyCalled = false;
    const proxyResolver = async () => {
      proxyCalled = true;
      return { content: JSON.stringify({ opened: true }), isError: false };
    };

    const result = await executeAppCreate({ name: "New App" }, proxyResolver);

    expect(result.isError).toBe(false);
    expect(proxyCalled).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.auto_opened).toBeUndefined();
    expect(parsed.next_steps).toContain("placeholder src/main.tsx");
    expect(parsed.next_steps).toContain("app_refresh");
  });

  test("reports a compile failure without suggesting replacement of supplied code", async () => {
    const result = await executeAppCreate({
      name: "Broken",
      source_files: { "src/main.tsx": "const broken = ;" },
    });
    expect(result.isError).toBe(false);
    expect(source(created(result).id, "src/main.tsx")).toBe("const broken = ;");
    const parsed = JSON.parse(result.content);
    expect(parsed.compile_errors.length).toBeGreaterThan(0);
    expect(parsed.next_steps).toBeUndefined();
  });
  test("suppresses auto_open when only scaffold exists", async () => {
    let proxyCalledWith: Record<string, unknown> | undefined;
    const proxyResolver = async (
      toolName: string,
      input: Record<string, unknown>,
    ) => {
      proxyCalledWith = { toolName, input };
      return { content: JSON.stringify({ opened: true }), isError: false };
    };

    const result = await executeAppCreate({ name: "New App" }, proxyResolver);

    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(proxyCalledWith).toBeUndefined();
    expect(parsed.auto_opened).toBeUndefined();
    expect(parsed.next_steps).toContain("placeholder src/main.tsx");
  });

  test("fires auto_open when source_files includes main.tsx", async () => {
    let proxyCalledWith: Record<string, unknown> | undefined;
    const proxyResolver = async (
      toolName: string,
      input: Record<string, unknown>,
    ) => {
      proxyCalledWith = { toolName, input };
      return { content: JSON.stringify({ opened: true }), isError: false };
    };

    const result = await executeAppCreate(
      {
        name: "Real App",
        source_files: {
          "src/main.tsx":
            "import { render } from 'preact';\nrender(<div>Real</div>, document.getElementById('app')!);",
          "src/styles.css": "body { margin: 0; }",
        },
      },
      proxyResolver,
    );

    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(proxyCalledWith).toBeDefined();
    expect(parsed.auto_opened).toBe(true);
    expect(parsed.next_steps).toBeUndefined();
    expect(source(created(result).id, "src/main.tsx")).toContain("Real");
    expect(source(created(result).id, "src/styles.css")).toContain("margin");
  });

  test("source_files are written and prevent scaffold", async () => {
    const result = await executeAppCreate({
      name: "Inline App",
      source_files: {
        "src/main.tsx": "// custom app code",
        "src/components/App.tsx": "// App component",
      },
    });

    expect(result.isError).toBe(false);
    expect(source(created(result).id, "src/main.tsx")).toBe(
      "// custom app code",
    );
    expect(source(created(result).id, "src/components/App.tsx")).toBe(
      "// App component",
    );
    expect(source(created(result).id, "src/index.html")).toBeDefined();
    const parsed = JSON.parse(result.content);
    expect(parsed.next_steps).toBeUndefined();
  });

  test("rejects retired html shortcut", async () => {
    const before = listApps();
    const result = await executeAppCreate({
      name: "Custom App",
      html: "<!DOCTYPE html><html><body></body></html>",
    });

    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content);
    expect(parsed.error).toContain("app_create no longer accepts html");
    expect(listApps()).toEqual(before);
  });

  test("rejects retired pages shortcut", async () => {
    const before = listApps();
    const result = await executeAppCreate({
      name: "Custom App",
      pages: {
        "settings.html": "<!DOCTYPE html><html><body></body></html>",
      },
    });

    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content);
    expect(parsed.error).toContain("app_create no longer accepts pages");
    expect(listApps()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// executeAppUpdate
// ---------------------------------------------------------------------------

describe("executeAppUpdate", () => {
  test("updates metadata and recompiles a multifile app", async () => {
    const app = created(
      await executeAppCreate({ name: "Old", description: "old desc" }),
    );

    const result = await executeAppUpdate({
      app_id: app.id,
      name: "New Name",
      description: "new desc",
    });

    expect(result.isError).toBe(false);
    expect(getApp(app.id)).toMatchObject({
      name: "New Name",
      description: "new desc",
    });
    const parsed = JSON.parse(result.content);
    expect(parsed.updated).toBe(true);
    expect(parsed.name).toBe("New Name");
    expect(parsed.description).toBe("new desc");
    expect(parsed.compiled).toBe(true);
  });

  test("writes source_files before recompiling", async () => {
    const app = created(
      await executeAppCreate({ name: "Old", description: "old desc" }),
    );

    const result = await executeAppUpdate({
      app_id: app.id,
      source_files: { "src/App.tsx": "// new code" },
    });

    expect(result.isError).toBe(false);
    expect(source(app.id, "src/App.tsx")).toBe("// new code");
    expect(JSON.parse(result.content).compiled).toBe(true);
  });

  test("returns error for unknown app", async () => {
    const result = await executeAppUpdate({ app_id: "nope" });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toContain("not found");
  });

  test("rejects invalid source_files", async () => {
    const app = created(
      await executeAppCreate({ name: "Old", description: "old desc" }),
    );

    const result = await executeAppUpdate({
      app_id: app.id,
      source_files: { "src/App.tsx": 123 },
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content).error).toContain("must be a string");
  });
});
