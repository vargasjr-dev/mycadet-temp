/**
 * Tests for `assistant apps inspect` and `assistant apps refresh`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useCliRequests } from "../../__tests__/requests-mock.js";
import { createApp, getAppDirPath } from "../../apps/app-store.js";
import { writeAppSourceFingerprint } from "../../apps/source-fingerprint.js";
import { getWorkspacePluginsDir } from "../../util/layout.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";

const { registerAppsCommand } = await import("./apps.js");

let workspaceDir: string;
let previousWorkspaceDir: string | undefined;

function freshWorkspace(): string {
  return join(
    tmpdir(),
    `cadet-apps-cli-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
}

function uniqueAppName(prefix: string): string {
  return `${prefix} ${Math.random().toString(36).slice(2, 8)}`;
}

beforeEach(() => {
  previousWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
  workspaceDir = freshWorkspace();
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
});

const ipc = useCliRequests();

beforeEach(() => {
  ipc.on("apps_refresh", {
    ok: true,
    appId: "app-1",
    name: "Budget",
    compiled: true,
    compile_duration_ms: 12,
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

function parseJson(stdout: string): Record<string, unknown> {
  return jsonObjectSchema.parse(JSON.parse(stdout.trim()));
}

describe("assistant apps inspect", () => {
  test("reports never_compiled for a new workspace app", async () => {
    const name = uniqueAppName("Inspect Fresh");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "inspect",
      created.id,
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const body = parseJson(result.stdout);
    expect(body.ok).toBe(true);
    const compile = z.looseObject({ status: z.string() }).parse(body.compile);
    expect(compile.status).toBe("never_compiled");
  });

  test("reports stale after source changes since the last fingerprint", async () => {
    const name = uniqueAppName("Inspect Stale");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });
    const appDir = getAppDirPath(created.id);
    expect(appDir.length).toBeGreaterThan(0);
    mkdirSync(join(appDir, "src"), { recursive: true });
    writeFileSync(join(appDir, "src", "main.tsx"), "export const n = 1;\n");
    mkdirSync(join(appDir, "dist"), { recursive: true });
    writeFileSync(join(appDir, "dist", "index.html"), "<html></html>");
    writeAppSourceFingerprint(appDir, join(appDir, "dist"));
    writeFileSync(join(appDir, "src", "main.tsx"), "export const n = 2;\n");

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "inspect",
      created.id,
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const body = parseJson(result.stdout);
    const app = z
      .looseObject({ id: z.string(), source: z.string() })
      .parse(body.app);
    expect(app.id).toBe(created.id);
    expect(app.source).toBe(appDir);
    const compile = z
      .looseObject({ status: z.string(), modified: z.array(z.string()) })
      .parse(body.compile);
    expect(compile.status).toBe("stale");
    expect(compile.modified).toEqual(["src/main.tsx"]);
  });

  test("exits 1 for an unknown app", async () => {
    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "inspect",
      "missing",
      "--json",
    ]);
    expect(result.exitCode).toBe(1);
    const body = parseJson(result.stdout);
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("assistant apps list");
  });
});

describe("assistant apps refresh", () => {
  test("sends apps_refresh IPC for a workspace app", async () => {
    const name = uniqueAppName("Refresh");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "refresh",
      created.id,
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_refresh")).toEqual({
      method: "apps_refresh",
      params: { pathParams: { id: created.id } },
    });
    const body = parseJson(result.stdout);
    expect(body.compiled).toBe(true);
  });

  test("sends apps_refresh IPC for a plugin app", async () => {
    const pluginName = `charts-${Math.random().toString(36).slice(2, 8)}`;
    const pluginDir = join(getWorkspacePluginsDir(), pluginName);
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({ name: pluginName, version: "1.0.0" }),
    );
    mkdirSync(join(pluginDir, "apps", "viewer"), { recursive: true });
    writeFileSync(join(pluginDir, "apps", "viewer", "index.html"), "<h1></h1>");

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "refresh",
      "viewer",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_refresh")).toEqual({
      method: "apps_refresh",
      params: { pathParams: { id: `plugins~${pluginName}~viewer` } },
    });
  });

  test("exits 1 when compile fails", async () => {
    const name = uniqueAppName("Refresh Fail");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Budget</h1>",
    });
    ipc.on("apps_refresh", {
      ok: true,
      appId: created.id,
      name,
      compiled: false,
      compile_duration_ms: 8,
      compile_errors: [{ text: "Could not resolve foo" }],
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "refresh",
      created.id,
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    const body = parseJson(result.stdout);
    expect(body.compiled).toBe(false);
  });
});

describe("assistant apps create", () => {
  test("sends apps_create IPC with the given fields", async () => {
    ipc.on("apps_create", {
      ok: true,
      app_id: "app-new",
      payload: { app: { name: "Notes" }, compiled: true },
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "create",
      "Notes",
      "--description",
      "Scratch notes",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_create")).toEqual({
      method: "apps_create",
      params: {
        body: {
          name: "Notes",
          description: "Scratch notes",
        },
      },
    });
    const body = parseJson(result.stdout);
    expect(body.app).toEqual({ name: "Notes" });
  });

  test("surfaces the daemon's error and exits 1", async () => {
    ipc.on("apps_create", { ok: false, error: "source_files invalid" });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "create",
      "Broken",
      "--json",
    ]);

    expect(result.exitCode).toBe(10);
    const body = parseJson(result.stdout);
    expect(body.ok).toBe(false);
    expect(String(body.error)).toContain("source_files invalid");
  });
});

describe("assistant apps update", () => {
  test("sends apps_update IPC resolved by name", async () => {
    const name = uniqueAppName("Update");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Update</h1>",
    });
    ipc.on("apps_update", {
      ok: true,
      app_id: created.id,
      payload: { updated: true },
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "update",
      name,
      "--name",
      "Renamed",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_update")).toEqual({
      method: "apps_update",
      params: {
        pathParams: { id: created.id },
        body: { name: "Renamed" },
      },
    });
  });
});

describe("assistant apps icon", () => {
  test("sends apps_generate_icon IPC", async () => {
    const name = uniqueAppName("Icon");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Icon</h1>",
    });
    ipc.on("apps_generate_icon", { ok: true });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "icon",
      name,
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_generate_icon")).toEqual({
      method: "apps_generate_icon",
      params: {
        pathParams: { id: created.id },
        body: {},
      },
    });
  });
});

describe("assistant apps open", () => {
  test("sends apps_open IPC", async () => {
    const name = uniqueAppName("Open");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Open</h1>",
    });
    ipc.on("apps_open", {
      appId: created.id,
      dirName: created.id,
      name,
      html: "<html></html>",
      origin: "workspace",
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "open",
      name,
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_open")).toEqual({
      method: "apps_open",
      params: { pathParams: { id: created.id } },
    });
    const body = parseJson(result.stdout);
    expect(body.appId).toBe(created.id);
  });
});

describe("assistant apps delete", () => {
  test("sends apps_delete IPC with --force", async () => {
    const name = uniqueAppName("Delete");
    const created = createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Delete</h1>",
    });
    ipc.on("apps_delete", { success: true });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "delete",
      name,
      "--force",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(ipc.lastCall("apps_delete")).toEqual({
      method: "apps_delete",
      params: { pathParams: { id: created.id } },
    });
    const body = parseJson(result.stdout);
    expect(body.success).toBe(true);
  });

  test("refuses to delete non-interactively without --force", async () => {
    const name = uniqueAppName("Delete Guard");
    createApp({
      name,
      schemaJson: "{}",
      htmlDefinition: "<h1>Delete Guard</h1>",
    });

    const result = await runCliCommand(registerAppsCommand, [
      "apps",
      "delete",
      name,
      "--json",
    ]);

    expect(result.exitCode).toBe(1);
    expect(ipc.lastCall("apps_delete")).toBeUndefined();
  });
});
