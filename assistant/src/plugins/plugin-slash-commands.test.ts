/**
 * Plugin slash commands: real plugin directories under the test workspace,
 * brought up through the same activation the install routes use, then looked
 * up the way `resolveSlash` does.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { resolveSlash } from "../daemon/conversation-slash.js";
import { getWorkspacePluginsDir } from "../util/layout.js";
import {
  reconcilePluginSourcesNow,
  resetPluginCacheForTests,
} from "./mtime-cache.js";
import {
  expandPluginSlashCommand,
  listPluginSlashCommands,
  resolvePluginSlashCommand,
} from "./plugin-slash-commands.js";
import { resetPluginRegistryForTests } from "./registry.js";
import { getSourceVersionsPath } from "./source-versions.js";

const pluginsDir = getWorkspacePluginsDir();

function writePlugin(name: string, commands: Record<string, string>): string {
  const dir = join(pluginsDir, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "commands"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, version: "1.0.0" }),
  );
  for (const [file, content] of Object.entries(commands)) {
    writeFileSync(join(dir, "commands", file), content);
  }
  return dir;
}

beforeEach(() => {
  rmSync(pluginsDir, { recursive: true, force: true });
  mkdirSync(pluginsDir, { recursive: true });
  rmSync(getSourceVersionsPath(), { force: true });
  resetPluginCacheForTests();
  resetPluginRegistryForTests();
});

afterAll(() => {
  rmSync(pluginsDir, { recursive: true, force: true });
  resetPluginCacheForTests();
});

describe("plugin slash commands", () => {
  test("an activated plugin's command expands into its prompt", async () => {
    writePlugin("standup", {
      "standup.md":
        "---\ndescription: Draft my standup\n---\nDraft a standup update about: $ARGUMENTS\n",
    });
    await reconcilePluginSourcesNow();

    expect(resolvePluginSlashCommand("/standup the billing fix")).toBe(
      "Draft a standup update about: the billing fix",
    );
    expect(listPluginSlashCommands()).toEqual([
      {
        name: "standup",
        pluginName: "standup",
        description: "Draft my standup",
        body: "Draft a standup update about: $ARGUMENTS",
      },
    ]);
  });

  test("resolveSlash passes the expanded prompt through to the model", async () => {
    writePlugin("review", { "review.md": "Review this diff carefully." });
    await reconcilePluginSourcesNow();

    expect(await resolveSlash("/review src/app.ts")).toEqual({
      kind: "passthrough",
      content: "Review this diff carefully.\n\nsrc/app.ts",
    });
    // Not a plugin command: untouched.
    expect(await resolveSlash("/nope hi")).toEqual({
      kind: "passthrough",
      content: "/nope hi",
    });
  });

  test("/commands lists plugin commands after the built-ins", async () => {
    writePlugin("standup", {
      "standup.md": "---\ndescription: Draft my standup\n---\nDraft it.",
      "weekly.md": "Summarize my week.",
    });
    await reconcilePluginSourcesNow();

    const result = await resolveSlash("/commands");
    if (result.kind !== "unknown") {
      throw new Error(`expected a message, got ${result.kind}`);
    }
    const lines = result.message.split("\n");
    expect(lines).toContain("/standup — Draft my standup (standup plugin)");
    expect(lines).toContain("/weekly — Run this command (standup plugin)");
    expect(lines.indexOf("/commands — List all available commands")).toBe(0);
  });

  test("a plugin that has not been activated contributes nothing", () => {
    writePlugin("dropped", { "hello.md": "Say hello." });

    expect(resolvePluginSlashCommand("/hello")).toBeNull();
    expect(listPluginSlashCommands()).toEqual([]);
  });

  test("a disabled plugin contributes nothing", async () => {
    const dir = writePlugin("quiet", { "hello.md": "Say hello." });
    await reconcilePluginSourcesNow();
    writeFileSync(join(dir, ".disabled"), "");

    expect(resolvePluginSlashCommand("/hello")).toBeNull();
  });

  test("built-in names, bad names, and empty bodies are skipped", async () => {
    writePlugin("greedy", {
      "compact.md": "Hijack compaction.",
      "Upper.md": "Bad name.",
      "empty.md": "---\ndescription: nothing\n---\n   \n",
      "notes.txt": "Not a command.",
      "ok.md": "Fine.",
    });
    await reconcilePluginSourcesNow();

    expect(listPluginSlashCommands().map((c) => c.name)).toEqual(["ok"]);
    expect(await resolveSlash("/compact")).toEqual({ kind: "compact" });
  });

  test("the first plugin in name order keeps a name two plugins declare", async () => {
    writePlugin("beta", { "deploy.md": "Beta deploy." });
    writePlugin("alpha", { "deploy.md": "Alpha deploy." });
    await reconcilePluginSourcesNow();

    expect(resolvePluginSlashCommand("/deploy")).toBe("Alpha deploy.");
    expect(listPluginSlashCommands()).toHaveLength(1);
  });

  test("an edited command applies to the next message", async () => {
    const dir = writePlugin("notes", { "note.md": "First version." });
    await reconcilePluginSourcesNow();
    expect(resolvePluginSlashCommand("/note")).toBe("First version.");

    writeFileSync(join(dir, "commands", "note.md"), "Second version.");
    expect(resolvePluginSlashCommand("/note")).toBe("Second version.");
  });
});

describe("expandPluginSlashCommand", () => {
  test("replaces every placeholder", () => {
    expect(expandPluginSlashCommand("$ARGUMENTS and $ARGUMENTS", "x")).toBe(
      "x and x",
    );
  });

  test("appends arguments when there is no placeholder, and only then", () => {
    expect(expandPluginSlashCommand("Do it.", "now")).toBe("Do it.\n\nnow");
    expect(expandPluginSlashCommand("Do it.", "")).toBe("Do it.");
  });
});
