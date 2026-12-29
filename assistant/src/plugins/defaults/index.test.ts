import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { Glob } from "bun";

import { getAllDefaultPlugins } from "./index.js";

const PLUGIN_DIR = join(import.meta.dir, "task-progress");

function walkFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") {
        continue;
      }
      files.push(...walkFiles(full));
      continue;
    }
    if (entry.endsWith(".ts") || entry.endsWith(".json")) {
      files.push(full);
    }
  }
  return files;
}

describe("task-progress registration", () => {
  test("default-plugin registration includes both hooks after empty-response", () => {
    const plugins = getAllDefaultPlugins();
    const names = plugins.map((plugin) => plugin.manifest.name);
    const emptyIndex = names.indexOf("default-empty-response");
    const contextIndex = names.indexOf("default-task-progress");
    expect(contextIndex).toBeGreaterThan(-1);
    expect(contextIndex).toBe(emptyIndex + 1);

    const plugin = plugins[contextIndex]!;
    expect(Object.keys(plugin.hooks ?? {}).sort()).toEqual([
      "post-compact",
      "user-prompt-submit",
    ]);
    expect(plugin.hooks?.["user-prompt-submit"]).toBeTypeOf("function");
    expect(plugin.hooks?.["post-compact"]).toBeTypeOf("function");
    expect(plugin.hooks?.["post-tool-use"]).toBeUndefined();
    expect(plugin.injectors).toBeUndefined();
  });

  test("owns no database, migration, lifecycle hook, or state store", () => {
    const productionFiles = walkFiles(PLUGIN_DIR);
    const forbidden =
      /sqlite|migration|pluginStorageDir|conversation-deleted|conversations-cleared|nudge-state-store|state-store|CREATE TABLE|bun:sqlite/i;
    for (const file of productionFiles) {
      const rel = file.slice(PLUGIN_DIR.length + 1);
      if (rel === "package.json" || rel.endsWith(".test.ts")) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      expect(source, rel).not.toMatch(forbidden);
      expect(source, rel).not.toContain("hooks/init");
      expect(source, rel).not.toContain("hooks/shutdown");
    }

    const plugin = getAllDefaultPlugins().find(
      (entry) => entry.manifest.name === "default-task-progress",
    );
    expect(plugin?.hooks?.init).toBeUndefined();
    expect(plugin?.hooks?.shutdown).toBeUndefined();
    expect(plugin?.hooks?.["conversation-deleted"]).toBeUndefined();
  });
});

/**
 * Guard tests for plugin state self-containment.
 *
 * Plugins own their state: durable data lives in the plugin's storage dir,
 * schema is applied by the plugin's `init` hook, and cleanup happens in
 * `shutdown` / `conversation-deleted`. Plugins therefore must not reach
 * into the assistant's global persistence layer to own state:
 *
 * - `persistence/migrations/` and `persistence/steps` (the global
 *   migration chain), `persistence/schema` (main-DB tables),
 *   `persistence/db-connection` (the raw DB handle), and
 *   `persistence/raw-query` (raw SQL against the main DB) are frozen to
 *   the grandfathered `memory` plugin, whose main-DB tables predate the
 *   rule. New plugins keep their state in plugin-owned storage.
 *
 * Service-API imports (e.g. `persistence/conversation-crud`) are allowed —
 * the boundary is about owning state, not reading through APIs.
 */

const DEFAULTS_DIR = import.meta.dir;

/** Plugins allowed to import main-DB state modules. Frozen — do not add. */
const MAIN_DB_GRANDFATHERED_PLUGINS = new Set(["memory"]);

/** Import specifiers that mean a plugin is owning main-DB state. */
const MAIN_DB_STATE_PATTERN =
  /\b(?:from\s*|import\s*\(\s*)["'][^"']*persistence\/(?:schema(?:\/[^"']*)?|db-connection|raw-query|migrations\/[^"']*|steps)(?:\.js)?["']/;

function scanDefaultPlugins(
  pattern: RegExp,
): Array<{ plugin: string; file: string }> {
  const hits: Array<{ plugin: string; file: string }> = [];
  for (const relPath of new Glob("**/*.ts").scanSync({ cwd: DEFAULTS_DIR })) {
    if (
      relPath.endsWith(".test.ts") ||
      relPath.split("/").includes("__tests__")
    ) {
      continue;
    }
    const content = readFileSync(join(DEFAULTS_DIR, relPath), "utf-8");
    if (pattern.test(content)) {
      hits.push({ plugin: relPath.split("/")[0]!, file: relPath });
    }
  }
  return hits.sort((a, b) => a.file.localeCompare(b.file));
}

describe("plugin state boundary guard", () => {
  test("main-DB state imports are frozen to grandfathered plugins", () => {
    const violations = scanDefaultPlugins(MAIN_DB_STATE_PATTERN).filter(
      ({ plugin }) => !MAIN_DB_GRANDFATHERED_PLUGINS.has(plugin),
    );
    expect(violations).toEqual([]);
  });

  test("the grandfathered set still needs its exemption", () => {
    const importers = new Set(
      scanDefaultPlugins(MAIN_DB_STATE_PATTERN).map(({ plugin }) => plugin),
    );
    for (const plugin of MAIN_DB_GRANDFATHERED_PLUGINS) {
      expect(importers.has(plugin)).toBe(true);
    }
  });
});
