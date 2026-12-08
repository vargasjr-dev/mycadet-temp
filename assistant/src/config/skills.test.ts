import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { APP_ICON_NAMES } from "@mycadet/app-icons";

import { filterSkillsByEnabledPlugins, type SkillSummary } from "./skills.js";

function makeSkill(
  id: string,
  overrides: Partial<SkillSummary> = {},
): SkillSummary {
  return {
    id,
    name: id,
    displayName: id,
    description: `Skill ${id}`,
    directoryPath: `/skills/${id}`,
    skillFilePath: `/skills/${id}/SKILL.md`,
    source: "workspace",
    ...overrides,
  };
}

function makePluginSkill(id: string, pluginId: string): SkillSummary {
  return makeSkill(id, {
    source: "plugin",
    owner: { kind: "plugin", id: pluginId },
  });
}

describe("filterSkillsByEnabledPlugins", () => {
  test("null set is a no-op: returns the same array reference unchanged", () => {
    const skills = [
      makeSkill("bundled-one", { source: "bundled" }),
      makePluginSkill("from-a", "a"),
      makePluginSkill("from-b", "b"),
    ];

    const result = filterSkillsByEnabledPlugins(skills, null);

    expect(result).toBe(skills);
    expect(result.map((s) => s.id)).toEqual([
      "bundled-one",
      "from-a",
      "from-b",
    ]);
  });

  test("drops plugin skills whose owning plugin is outside the set", () => {
    const skills = [
      makeSkill("bundled-one", { source: "bundled" }),
      makePluginSkill("from-a", "a"),
      makePluginSkill("from-b", "b"),
    ];

    const result = filterSkillsByEnabledPlugins(skills, new Set(["a"]));

    expect(result.map((s) => s.id)).toEqual(["bundled-one", "from-a"]);
  });

  test("retains non-plugin skills even when the set is empty", () => {
    const skills = [
      makeSkill("bundled-one", { source: "bundled" }),
      makeSkill("user-one", { source: "workspace" }),
      makeSkill("workspace-one", { source: "workspace" }),
      makePluginSkill("from-a", "a"),
    ];

    const result = filterSkillsByEnabledPlugins(skills, new Set());

    expect(result.map((s) => s.id)).toEqual([
      "bundled-one",
      "user-one",
      "workspace-one",
    ]);
  });

  test("keeps every plugin skill when all owners are in the set", () => {
    const skills = [
      makePluginSkill("from-a", "a"),
      makePluginSkill("from-b", "b"),
    ];

    const result = filterSkillsByEnabledPlugins(skills, new Set(["a", "b"]));

    expect(result.map((s) => s.id)).toEqual(["from-a", "from-b"]);
  });

  test("does not mutate the input array when filtering", () => {
    const skills = [
      makePluginSkill("from-a", "a"),
      makePluginSkill("from-b", "b"),
    ];

    filterSkillsByEnabledPlugins(skills, new Set(["a"]));

    expect(skills.map((s) => s.id)).toEqual(["from-a", "from-b"]);
  });
});

/**
 * The app-builder skill lists the icon names a model may put in
 * `preview.icon`, and `@mycadet/app-icons` is what the executor accepts.
 * The skill is prose, so nothing types it against the package; this pins
 * the two lists to each other.
 */

const SKILL_PATH = join(
  import.meta.dir,
  "./bundled-skills/app-builder/SKILL.md",
);

describe("app-builder skill icon names", () => {
  test("lists exactly the registry's names, in its order", () => {
    const skill = readFileSync(SKILL_PATH, "utf8");
    const line = skill
      .split("\n")
      .find((l) => l.startsWith("**App icon names**"));
    expect(line).toBeDefined();
    const listed = [...line!.matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1]);
    expect(listed).toEqual([...APP_ICON_NAMES]);
  });
});

const skillDir = new URL("./bundled-skills/app-builder/", import.meta.url);

async function readAllSkillMarkdown(): Promise<string> {
  const entries = await readdir(skillDir, { recursive: true });
  const contents = await Promise.all(
    entries
      .filter((name) => name.endsWith(".md"))
      .map((name) => readFile(new URL(name, skillDir), "utf8")),
  );
  return contents.join("\n");
}

describe("app-builder skill instructions", () => {
  test("uses non-CLI UI confirmation for optional profile switch", async () => {
    const skillText = await readFile(new URL("SKILL.md", skillDir), "utf8");
    const preflightStart = skillText.indexOf("### 0. Preflight");
    const preflightEnd = skillText.indexOf("### 1. Gather Requirements");
    const preflight = skillText.slice(preflightStart, preflightEnd);

    expect(preflight).not.toContain("assistant ui confirm --message");
    expect(preflight).toContain("Use the `ui_show` tool");
    expect(preflight).toContain('surface_type: "confirmation"');
    expect(preflight).toContain("await_action: true");
    expect(preflight).toContain(
      "Do not call the shell command `assistant ui confirm`",
    );
  });

  test("does not reference window.cadet.* APIs the sandbox no longer injects", async () => {
    const skillText = await readAllSkillMarkdown();
    // These were provided by the retired Swift macOS runtime; the current
    // web/Electron/Capacitor sandbox never injects them, so the skill must not
    // steer generated apps toward APIs that silently no-op at runtime.
    for (const removedApi of [
      "cadet.widgets",
      "cadet.confirm",
      "cadet.openLink",
      "cadet.theme",
      "cadet-theme-change",
      "cadet.data",
    ]) {
      expect(skillText).not.toContain(removedApi);
    }
  });

  test("documents the window.cadet.* APIs the sandbox actually provides", async () => {
    const skillText = await readAllSkillMarkdown();
    for (const realApi of [
      "window.cadet.sendAction",
      "window.cadet.fetch",
      "window.cadet.route",
      "relay_prompt",
      "set_view",
    ]) {
      expect(skillText).toContain(realApi);
    }
  });
});
