import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import {
  deleteConversation,
  removeSubagentConversation,
  setConversation,
  setSubagentConversation,
} from "../daemon/conversation-registry.js";
import { getWorkspacePluginsDir } from "../util/layout.js";
import {
  addAppConversationId,
  createApp,
  getApp,
  getAppDirPath,
  isDirectAppConversation,
  linkAppToConversationLineage,
  listAllApps,
  listAppsByConversation,
  listPluginApps,
  readAppFileBytes,
  resolveAppSource,
} from "./app-store.js";
/**
 * Guard tests for `readAppFileBytes` — the byte-reading helper behind the app
 * asset endpoint (`GET /v1/apps/:appId/asset/:path*`, served to sandboxed apps
 * via `window.cadet.asset`).
 *
 *   - Bytes round-trip intact (the point of the helper: utf-8 decoding would
 *     corrupt binary media).
 *   - Path validation still rejects traversal, absolute paths, and the
 *     protected `records/` directory.
 */

function makeApp(): string {
  return createApp({
    name: "Asset Test",
    schemaJson: "{}",
    htmlDefinition: "<h1>hi</h1>",
  }).id;
}

describe("readAppFileBytes", () => {
  test("reads binary bytes without utf-8 corruption", () => {
    const appId = makeApp();
    // Includes 0xFF/0x80 — bytes that are not valid utf-8 and would be
    // mangled by a text read.
    const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80, 0x7f, 0x42]);
    const abs = join(getAppDirPath(appId), "assets", "clip.bin");
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);

    const read = readAppFileBytes(appId, "assets/clip.bin");
    expect(Buffer.compare(read, bytes)).toBe(0);
  });

  test("rejects traversal, absolute paths, and the records/ directory", () => {
    const appId = makeApp();
    expect(() => readAppFileBytes(appId, "../../etc/passwd")).toThrow();
    expect(() => readAppFileBytes(appId, "/etc/passwd")).toThrow();
    expect(() => readAppFileBytes(appId, "records/secret.json")).toThrow();
  });

  test("throws for a missing file", () => {
    const appId = makeApp();
    expect(() => readAppFileBytes(appId, "assets/nope.png")).toThrow(
      /not found/i,
    );
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const originalWorkspace = process.env.CADET_WORKSPACE_DIR;
let testDataDir: string;

/**
 * The registry stores live `Conversation` instances; lineage resolution only
 * reads `parentConversationId`, so a minimal stand-in is enough.
 */
type RegistryConversation = Parameters<typeof setConversation>[1];

const registeredTopLevel: string[] = [];
const registeredSubagents: [string, RegistryConversation][] = [];

function stubConversation(parentConversationId?: string): RegistryConversation {
  return asConversation({ parentConversationId });
}

/** Register a resident top-level conversation, optionally forked from a parent. */
function registerConversation(id: string, parentId?: string): void {
  setConversation(id, stubConversation(parentId));
  registeredTopLevel.push(id);
}

/** Register a live subagent conversation forked from `parentId`. */
function registerSubagent(id: string, parentId: string): void {
  const conversation = stubConversation(parentId);
  setSubagentConversation(id, conversation);
  registeredSubagents.push([id, conversation]);
}

function clearRegisteredConversations(): void {
  for (const id of registeredTopLevel.splice(0)) {
    deleteConversation(id);
  }
  for (const [id, conversation] of registeredSubagents.splice(0)) {
    removeSubagentConversation(id, conversation);
  }
}

function makeAppParams(name: string) {
  return {
    name,
    schemaJson: "{}",
    htmlDefinition: "<h1>Hello</h1>",
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  testDataDir = mkdtempSync(join(tmpdir(), "cadet-app-store-"));
  process.env.CADET_WORKSPACE_DIR = testDataDir;
});

afterEach(() => {
  clearRegisteredConversations();
  if (originalWorkspace === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = originalWorkspace;
  }
  rmSync(testDataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// addAppConversationId
// ---------------------------------------------------------------------------

describe("addAppConversationId", () => {
  test("appends conversationId and returns true", () => {
    const app = createApp(makeAppParams("Test App"));
    const result = addAppConversationId(app.id, "conv-abc");
    expect(result).toBe(true);

    const loaded = getApp(app.id);
    expect(loaded?.conversationIds).toEqual(["conv-abc"]);
  });

  test("deduplicates — returns false when conversationId already present", () => {
    const app = createApp(makeAppParams("Test App"));
    addAppConversationId(app.id, "conv-abc");
    const result = addAppConversationId(app.id, "conv-abc");
    expect(result).toBe(false);

    const loaded = getApp(app.id);
    expect(loaded?.conversationIds).toEqual(["conv-abc"]);
  });

  test("returns false for non-existent app", () => {
    const result = addAppConversationId("nonexistent-id", "conv-abc");
    expect(result).toBe(false);
  });

  test("does not change updatedAt", () => {
    const app = createApp(makeAppParams("Test App"));
    const originalUpdatedAt = app.updatedAt;

    // Wait a tick so Date.now() would differ if updatedAt were bumped
    const before = Date.now();
    while (Date.now() === before) {
      // busy-wait for at least 1ms
    }

    addAppConversationId(app.id, "conv-abc");

    const loaded = getApp(app.id);
    expect(loaded?.updatedAt).toBe(originalUpdatedAt);
  });

  test("initializes conversationIds from undefined", () => {
    const app = createApp(makeAppParams("Fresh App"));
    // Verify the app has no conversationIds initially
    const initial = getApp(app.id);
    expect(initial?.conversationIds).toBeUndefined();

    addAppConversationId(app.id, "conv-xyz");

    const loaded = getApp(app.id);
    expect(loaded?.conversationIds).toEqual(["conv-xyz"]);
  });

  test("appends multiple distinct conversationIds", () => {
    const app = createApp(makeAppParams("Multi Conv App"));
    addAppConversationId(app.id, "conv-1");
    addAppConversationId(app.id, "conv-2");
    addAppConversationId(app.id, "conv-3");

    const loaded = getApp(app.id);
    expect(loaded?.conversationIds).toEqual(["conv-1", "conv-2", "conv-3"]);
  });
});

// ---------------------------------------------------------------------------
// listAppsByConversation
// ---------------------------------------------------------------------------

describe("listAppsByConversation", () => {
  test("filters apps by conversationId", () => {
    const app1 = createApp(makeAppParams("App One"));
    const app2 = createApp(makeAppParams("App Two"));
    createApp(makeAppParams("App Three"));

    addAppConversationId(app1.id, "conv-shared");
    addAppConversationId(app2.id, "conv-shared");
    addAppConversationId(app1.id, "conv-only-one");

    const shared = listAppsByConversation("conv-shared");
    expect(shared).toHaveLength(2);
    const ids = shared.map((a) => a.id).sort();
    expect(ids).toEqual([app1.id, app2.id].sort());

    const onlyOne = listAppsByConversation("conv-only-one");
    expect(onlyOne).toHaveLength(1);
    expect(onlyOne[0].id).toBe(app1.id);
  });

  test("returns empty array for unknown conversationId", () => {
    createApp(makeAppParams("Some App"));
    const result = listAppsByConversation("conv-nonexistent");
    expect(result).toEqual([]);
  });

  test("returns empty array when no apps exist", () => {
    const result = listAppsByConversation("conv-any");
    expect(result).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// linkAppToConversationLineage
// ---------------------------------------------------------------------------

describe("linkAppToConversationLineage", () => {
  test("an app created in a forked conversation carries the fork and its parent", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Continuation App"));
    linkAppToConversationLineage(app.id, "conv-fork");

    expect(getApp(app.id)?.conversationIds).toEqual([
      "conv-fork",
      "conv-visible",
    ]);
  });

  test("the user-visible ancestor lists an app created by a background subagent", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Continuation App"));
    linkAppToConversationLineage(app.id, "conv-fork");

    const visible = listAppsByConversation("conv-visible");
    expect(visible).toHaveLength(1);
    expect(visible[0].id).toBe(app.id);
  });

  test("walks nested subagents up to the user-visible thread", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-outer", "conv-visible");
    registerSubagent("conv-inner", "conv-outer");

    const app = createApp(makeAppParams("Nested App"));
    linkAppToConversationLineage(app.id, "conv-inner");

    expect(getApp(app.id)?.conversationIds).toEqual([
      "conv-inner",
      "conv-outer",
      "conv-visible",
    ]);
  });

  test("re-linking the same lineage is idempotent", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Repeat App"));
    linkAppToConversationLineage(app.id, "conv-fork");
    linkAppToConversationLineage(app.id, "conv-fork");

    expect(getApp(app.id)?.conversationIds).toEqual([
      "conv-fork",
      "conv-visible",
    ]);
  });

  test("a lineage of one behaves exactly like addAppConversationId", () => {
    registerConversation("conv-plain");

    const linked = createApp(makeAppParams("Linked App"));
    const direct = createApp(makeAppParams("Direct App"));
    linkAppToConversationLineage(linked.id, "conv-plain");
    addAppConversationId(direct.id, "conv-plain");

    expect(getApp(linked.id)?.conversationIds).toEqual(["conv-plain"]);
    expect(getApp(direct.id)?.conversationIds).toEqual(
      getApp(linked.id)?.conversationIds,
    );
    expect(listAppsByConversation("conv-plain")).toHaveLength(2);
  });

  test("an unregistered conversation links only itself", () => {
    const app = createApp(makeAppParams("Orphan App"));
    linkAppToConversationLineage(app.id, "conv-gone");

    expect(getApp(app.id)?.conversationIds).toEqual(["conv-gone"]);
  });

  test("a non-existent app is a no-op", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    expect(() =>
      linkAppToConversationLineage("nonexistent-id", "conv-fork"),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Direct vs inherited associations
// ---------------------------------------------------------------------------

describe("isDirectAppConversation", () => {
  test("the seed conversation is direct and its ancestors are inherited", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Continuation App"));
    linkAppToConversationLineage(app.id, "conv-fork");

    const loaded = getApp(app.id)!;
    expect(loaded.inheritedConversationIds).toEqual(["conv-visible"]);
    expect(isDirectAppConversation(loaded, "conv-fork")).toBe(true);
    expect(isDirectAppConversation(loaded, "conv-visible")).toBe(false);
  });

  test("an inherited association still lists the app in the ancestor thread", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Continuation App"));
    linkAppToConversationLineage(app.id, "conv-fork");

    expect(listAppsByConversation("conv-visible").map((a) => a.id)).toEqual([
      app.id,
    ]);
  });

  test("a record carrying no inherited list treats every association as direct", () => {
    const app = createApp(makeAppParams("Plain App"));
    addAppConversationId(app.id, "conv-plain");

    const loaded = getApp(app.id)!;
    expect(loaded.inheritedConversationIds).toBeUndefined();
    expect(isDirectAppConversation(loaded, "conv-plain")).toBe(true);
  });

  test("a direct association supersedes an earlier inherited one", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Adopted App"));
    linkAppToConversationLineage(app.id, "conv-fork");
    // The user later works on the same app in the thread they can see.
    expect(addAppConversationId(app.id, "conv-visible")).toBe(false);

    const loaded = getApp(app.id)!;
    expect(loaded.conversationIds).toEqual(["conv-fork", "conv-visible"]);
    expect(loaded.inheritedConversationIds).toEqual([]);
    expect(isDirectAppConversation(loaded, "conv-visible")).toBe(true);
  });

  test("an inherited link never demotes an existing direct association", () => {
    registerConversation("conv-visible");
    registerSubagent("conv-fork", "conv-visible");

    const app = createApp(makeAppParams("Foreground App"));
    addAppConversationId(app.id, "conv-visible");
    linkAppToConversationLineage(app.id, "conv-fork");

    const loaded = getApp(app.id)!;
    expect(loaded.conversationIds).toEqual(["conv-visible", "conv-fork"]);
    expect(loaded.inheritedConversationIds).toBeUndefined();
    expect(isDirectAppConversation(loaded, "conv-visible")).toBe(true);
  });
});

/**
 * Materialize an installed plugin under `<workspace>/plugins/<name>/` with a
 * plugin manifest. Returns the plugin directory path.
 */
function installPlugin(
  name: string,
  opts: { disabled?: boolean; standard?: boolean } = {},
): string {
  const pluginDir = join(getWorkspacePluginsDir(), name);
  mkdirSync(pluginDir, { recursive: true });
  if (opts.standard) {
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name,
        version: "1.0.0",
      }),
    );
  } else {
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
  }
  if (opts.disabled) {
    writeFileSync(join(pluginDir, ".disabled"), "");
  }
  return pluginDir;
}

/**
 * Bundle an app inside a plugin as a directory under `<pluginDir>/apps/<app>/`.
 */
function bundleApp(pluginDir: string, app: string): void {
  const appDir = join(pluginDir, "apps", app);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "index.html"), "<h1>Plugin app</h1>");
}

describe("listAllApps", () => {
  test("returns nothing when no apps exist", () => {
    expect(listAllApps()).toEqual([]);
    expect(listPluginApps()).toEqual([]);
  });

  test("tags workspace apps with the workspace origin", () => {
    const created = createApp({
      name: "Budget",
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });

    const all = listAllApps();
    expect(all).toHaveLength(1);
    expect(all[0].origin).toEqual({ kind: "workspace" });
    expect(all[0].id).toBe(created.id);
    expect(all[0].name).toBe("Budget");
    // Workspace source resolves through the dirName-based resolver.
    expect(all[0].sourcePath).toContain(join("data", "apps"));
    expect(all[0].sourcePath).toContain(created.dirName ?? created.id);
  });

  test("discovers plugin apps by directory, tagged plugin:<name>", () => {
    createApp({
      name: "Budget",
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });
    const pluginDir = installPlugin("acme");
    bundleApp(pluginDir, "acme-dashboard");

    const plugin = listPluginApps();
    expect(plugin).toHaveLength(1);
    expect(plugin[0].origin).toEqual({ kind: "plugin", pluginName: "acme" });
    expect(plugin[0].id).toBe("plugins~acme~acme-dashboard");
    expect(plugin[0].name).toBe("acme-dashboard");
    expect(plugin[0].sourcePath).toBe(
      join(pluginDir, "apps", "acme-dashboard"),
    );

    // Workspace apps come first, then plugin apps.
    const all = listAllApps();
    expect(all.map((a) => a.origin.kind)).toEqual(["workspace", "plugin"]);
  });

  test("discovers apps from a standard-only plugin", () => {
    const pluginDir = installPlugin("standard-plugin", { standard: true });
    bundleApp(pluginDir, "dashboard");

    expect(listPluginApps().map((app) => app.id)).toEqual([
      "plugins~standard-plugin~dashboard",
    ]);
  });

  test("ignores directories under plugins/ without a root manifest", () => {
    // A stray directory that is not an installed plugin, even with an apps/ dir.
    const strayDir = join(getWorkspacePluginsDir(), "not-a-plugin");
    mkdirSync(join(strayDir, "apps", "ghost"), { recursive: true });

    expect(listPluginApps()).toEqual([]);
  });

  test("includes apps from a symlinked plugin directory", () => {
    // Real plugin lives outside plugins/; plugins/<name> is a symlink to it.
    const realPluginDir = join(testDataDir, "external-acme");
    mkdirSync(realPluginDir, { recursive: true });
    writeFileSync(
      join(realPluginDir, "package.json"),
      JSON.stringify({ name: "acme", version: "1.0.0" }),
    );
    bundleApp(realPluginDir, "acme-dashboard");

    mkdirSync(getWorkspacePluginsDir(), { recursive: true });
    symlinkSync(realPluginDir, join(getWorkspacePluginsDir(), "acme"));

    const plugin = listPluginApps();
    expect(plugin).toHaveLength(1);
    expect(plugin[0].name).toBe("acme-dashboard");
    expect(plugin[0].origin).toEqual({ kind: "plugin", pluginName: "acme" });
  });

  test("excludes apps from disabled plugins", () => {
    const pluginDir = installPlugin("acme", { disabled: true });
    bundleApp(pluginDir, "acme-dashboard");

    expect(listPluginApps()).toEqual([]);
    expect(listAllApps()).toEqual([]);
  });
});

describe("resolveAppSource", () => {
  test("resolves a workspace app by its UUID", () => {
    const created = createApp({
      name: "Budget",
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });

    const source = resolveAppSource(created.id);
    expect(source).not.toBeNull();
    expect(source!.origin).toEqual({ kind: "workspace" });
    expect(source!.name).toBe("Budget");
    expect(source!.sourceDir).toContain(join("data", "apps"));
  });

  test("resolves a plugin app by its plugins~<name>~<app> id", () => {
    const pluginDir = installPlugin("acme");
    bundleApp(pluginDir, "acme-dashboard");

    const source = resolveAppSource("plugins~acme~acme-dashboard");
    expect(source).not.toBeNull();
    expect(source!.origin).toEqual({ kind: "plugin", pluginName: "acme" });
    expect(source!.name).toBe("acme-dashboard");
    expect(source!.sourceDir).toBe(join(pluginDir, "apps", "acme-dashboard"));
  });

  test("resolves an app from a standard-only plugin", () => {
    const pluginDir = installPlugin("standard-plugin", { standard: true });
    bundleApp(pluginDir, "dashboard");

    const source = resolveAppSource("plugins~standard-plugin~dashboard");
    expect(source?.sourceDir).toBe(join(pluginDir, "apps", "dashboard"));
    expect(source?.origin).toEqual({
      kind: "plugin",
      pluginName: "standard-plugin",
    });
  });

  test("returns null for an unknown workspace id", () => {
    expect(resolveAppSource("11111111-1111-1111-1111-111111111111")).toBeNull();
  });

  test("returns null for a plugin app whose plugin is disabled", () => {
    const pluginDir = installPlugin("acme", { disabled: true });
    bundleApp(pluginDir, "acme-dashboard");

    expect(resolveAppSource("plugins~acme~acme-dashboard")).toBeNull();
  });

  test("returns null for a plugin dir without a root manifest", () => {
    // Stray directory shaped like a plugin app but not an installed plugin.
    const strayApp = join(
      getWorkspacePluginsDir(),
      "not-a-plugin",
      "apps",
      "x",
    );
    mkdirSync(strayApp, { recursive: true });

    expect(resolveAppSource("plugins~not-a-plugin~x")).toBeNull();
  });

  test("returns null for traversal and malformed plugin ids", () => {
    installPlugin("acme");
    expect(resolveAppSource("plugins~..~secrets")).toBeNull(); // traversal name
    expect(resolveAppSource("plugins~acme~..")).toBeNull(); // traversal app
    expect(resolveAppSource("plugins~acme")).toBeNull(); // missing app segment
    expect(resolveAppSource("plugins~acme~sub/dir")).toBeNull(); // slash in app
  });
});
