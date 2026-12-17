import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { fetchMock } from "../__tests__/helpers/fetch-mock.js";
import { makeTar } from "../__tests__/helpers/tar-fixtures.js";
import { getDefaultPluginSkillRoots } from "../plugins/defaults/main.js";
import { getWorkspacePluginsDir } from "../util/layout.js";
import type { SkillSummary } from "./skills.js";

const TEST_DIR = process.env.CADET_WORKSPACE_DIR!;

const noopLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const realLogger = require("../util/logger.js");
mock.module("../util/logger.js", () => ({
  ...realLogger,
  getLogger: () => noopLogger,
  getCliLogger: () => noopLogger,
  truncateForLog: (v: string) => v,
  initLogger: () => {},
  pruneOldLogFiles: () => 0,
}));

const {
  discoverDefaultPluginResidentSkills,
  discoverPluginResidentSkills,
  mergePluginResidentSkills,
  filterSkillsByEnabledPlugins,
  loadSkillCatalog,
  loadSkillBySelector,
  resolveSkillSelector,
} = await import("./skills.js");

const { SKILL_DEPENDENCY_INSTALL_ARGS, installSkillLocally } =
  await import("../skills/catalog-install.js");
const { installExternalSkill } = await import("../skills/skillssh-registry.js");

/** Return only user-installed skills — the workspace source. Bundled skills and
 * plugin-resident skills (e.g. the documents plugin's document-editor) ship with
 * the product and are excluded. */
function loadUserSkillCatalog() {
  return loadSkillCatalog().filter((s) => s.source === "workspace");
}

function writeSkill(
  skillId: string,
  name: string,
  description: string,
  body: string = "Skill body",
): void {
  const skillDir = join(TEST_DIR, "skills", skillId);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: "${name}"\ndescription: "${description}"\n---\n\n${body}\n`,
  );
}

describe("skills catalog loading", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  });

  afterEach(() => {
    const skillsDir = join(TEST_DIR, "skills");
    if (existsSync(skillsDir)) {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  test("discovers valid skill directories alphabetically", () => {
    writeSkill("zeta", "Zeta Skill", "Zeta");
    writeSkill("alpha", "Alpha Skill", "Alpha");

    const catalog = loadUserSkillCatalog();
    expect(catalog.map((skill) => skill.id)).toEqual(["alpha", "zeta"]);
  });

  test("parses supported host platforms from Cadet metadata", () => {
    const skillDir = join(TEST_DIR, "skills", "platform-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---
name: platform-skill
description: Platform-specific skill
metadata:
  cadet:
    platforms:
      - macos
      - linux
---

Skill body
`,
    );

    const skill = loadUserSkillCatalog().find(
      (entry) => entry.id === "platform-skill",
    );
    expect(skill?.platforms).toEqual(["macos", "linux"]);
  });

  test("ignores stale SKILLS.md while discovering valid skill directories", () => {
    writeSkill("first", "First Skill", "First");
    writeSkill("second", "Second Skill", "Second");
    writeFileSync(
      join(TEST_DIR, "skills", "SKILLS.md"),
      "- second\n- missing\n",
    );

    const catalog = loadUserSkillCatalog();
    expect(catalog.map((skill) => skill.id)).toEqual(["first", "second"]);
  });

  test("workspace skill overrides bundled skill with the same id", () => {
    writeSkill(
      "skill-management",
      "Custom Skill Management",
      "Workspace override",
    );

    const skill = loadSkillCatalog().find((s) => s.id === "skill-management");
    expect(skill).toBeDefined();
    expect(skill!.source).toBe("workspace");
    expect(skill!.name).toBe("Custom Skill Management");
    expect(skill!.bundled).toBeUndefined();
  });

  test("discovers symlinked skill directories that point inside $CADET_WORKSPACE_DIR/skills", () => {
    const internalSkillDir = join(
      TEST_DIR,
      "skills",
      ".linked-targets",
      "internal-skill",
    );
    mkdirSync(internalSkillDir, { recursive: true });
    writeFileSync(
      join(internalSkillDir, "SKILL.md"),
      '---\nname: "Internal Linked Skill"\ndescription: "Inside skills root."\n---\n\nLoad me.\n',
    );

    symlinkSync(internalSkillDir, join(TEST_DIR, "skills", "linked-skill"));

    const catalog = loadUserSkillCatalog();
    expect(catalog).toHaveLength(1);
    expect(catalog[0].id).toBe("linked-skill");
    expect(catalog[0].name).toBe("Internal Linked Skill");
  });

  test("does not discover symlinked skill directories that point outside $CADET_WORKSPACE_DIR/skills", () => {
    const externalSkillDir = join(TEST_DIR, "outside", "external-skill");
    mkdirSync(externalSkillDir, { recursive: true });
    writeFileSync(
      join(externalSkillDir, "SKILL.md"),
      '---\nname: "External Skill"\ndescription: "Outside skills root."\n---\n\nDo not load.\n',
    );

    symlinkSync(externalSkillDir, join(TEST_DIR, "skills", "linked-skill"));

    const catalog = loadUserSkillCatalog();
    expect(catalog).toHaveLength(0);
  });

  test("rejects symlinked SKILL.md files that point outside $CADET_WORKSPACE_DIR/skills", () => {
    const linkedSkillDir = join(TEST_DIR, "skills", "linked-file-skill");
    mkdirSync(linkedSkillDir, { recursive: true });

    const outsideDir = join(TEST_DIR, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const externalSkillFile = join(outsideDir, "external-skill.md");
    writeFileSync(
      externalSkillFile,
      '---\nname: "External File Skill"\ndescription: "Outside skills root."\n---\n\nDo not load.\n',
    );

    symlinkSync(externalSkillFile, join(linkedSkillDir, "SKILL.md"));

    const catalog = loadUserSkillCatalog();
    expect(catalog).toHaveLength(0);
  });
});

describe("workspace skills", () => {
  function writeWorkspaceSkill(
    skillId: string,
    name: string,
    description: string,
    body: string = "Workspace skill body",
  ): void {
    const skillDir = join(TEST_DIR, "skills", skillId);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: "${name}"\ndescription: "${description}"\n---\n\n${body}\n`,
    );
  }

  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  });

  afterEach(() => {
    const skillsDir = join(TEST_DIR, "skills");
    if (existsSync(skillsDir)) {
      rmSync(skillsDir, { recursive: true, force: true });
    }
    const outsideDir = join(TEST_DIR, "outside");
    if (existsSync(outsideDir)) {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("resolveSkillSelector finds workspace skills", () => {
    writeWorkspaceSkill(
      "ws-resolve",
      "Workspace Resolve",
      "Resolvable workspace skill",
    );

    const result = resolveSkillSelector("ws-resolve");
    expect(result.skill).toBeDefined();
    expect(result.skill!.id).toBe("ws-resolve");
    expect(result.skill!.source).toBe("workspace");
  });

  test("loadSkillBySelector loads workspace skill body without isOutsideSkillsRoot rejection", () => {
    writeWorkspaceSkill(
      "ws-load",
      "Loadable Workspace",
      "Can be loaded",
      "Full workspace body here",
    );

    const result = loadSkillBySelector("ws-load");
    expect(result.error).toBeUndefined();
    expect(result.skill).toBeDefined();
    expect(result.skill!.id).toBe("ws-load");
    expect(result.skill!.body).toBe("Full workspace body here");
    expect(result.skill!.source).toBe("workspace");
  });
});

describe("plugin-resident skills", () => {
  const pluginsDir = join(TEST_DIR, "plugins");

  /**
   * Materialize a skill on disk inside an installed plugin directory:
   * `plugins/<plugin>/skills/<skillId>/SKILL.md`. A `package.json` is written
   * for the plugin by default since that is the install gate the discovery
   * scan keys on; pass `withPackageJson: false` to simulate a stray directory.
   */
  function writePluginSkill(
    pluginName: string,
    skillId: string,
    name: string,
    description: string,
    body: string = "Plugin skill body",
    {
      withPackageJson = true,
      packageName,
    }: { withPackageJson?: boolean; packageName?: string } = {},
  ): void {
    const pluginDir = join(pluginsDir, pluginName);
    mkdirSync(pluginDir, { recursive: true });
    if (withPackageJson) {
      writeFileSync(
        join(pluginDir, "package.json"),
        JSON.stringify({ name: packageName ?? pluginName, version: "1.0.0" }),
      );
    }
    const skillDir = join(pluginDir, "skills", skillId);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: "${name}"\ndescription: "${description}"\n---\n\n${body}\n`,
    );
  }

  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  });

  afterEach(() => {
    for (const dir of [join(TEST_DIR, "skills"), pluginsDir]) {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("discovers skills shipped inside an installed plugin, attributed to it", () => {
    writePluginSkill("demo", "demo", "Demo", "Demo mode");

    const skill = loadSkillCatalog().find((s) => s.id === "demo");
    expect(skill).toBeDefined();
    expect(skill!.source).toBe("plugin");
    expect(skill!.owner).toEqual({ kind: "plugin", id: "demo" });
  });

  test("loadSkillBySelector loads a plugin-resident skill body", () => {
    writePluginSkill(
      "demo",
      "demo",
      "Demo",
      "Terse mode",
      "Full plugin skill body",
    );

    const result = loadSkillBySelector("demo");
    expect(result.error).toBeUndefined();
    expect(result.skill).toBeDefined();
    expect(result.skill!.source).toBe("plugin");
    expect(result.skill!.body).toBe("Full plugin skill body");
    expect(result.skill!.owner).toEqual({ kind: "plugin", id: "demo" });
  });

  test("ignores plugin directories without a package.json (staging/stray dirs)", () => {
    writePluginSkill(
      "half-installed",
      "ghost",
      "Ghost",
      "Should be skipped",
      "body",
      { withPackageJson: false },
    );

    const skill = loadSkillCatalog().find((s) => s.id === "ghost");
    expect(skill).toBeUndefined();
  });

  test("surfaces plugin skills when package.json name differs from the directory", () => {
    // A plugin is installed under its slug (marketplace name or GitHub path
    // leaf), which routinely differs from its authored `package.json` name —
    // e.g. cognee installs to `cognee`/`mycadet` while its package is
    // named `cognee-memory`. The skill must still surface, attributed to the
    // install directory (the identity every other surface uses).
    writePluginSkill("demo", "demo", "Demo", "Demo mode", "body", {
      packageName: "demo-installer",
    });

    const skill = loadSkillCatalog().find((s) => s.id === "demo");
    expect(skill).toBeDefined();
    expect(skill!.source).toBe("plugin");
    expect(skill!.owner).toEqual({ kind: "plugin", id: "demo" });
  });

  test("warns when a plugin directory is missing package.json", () => {
    const warnings: unknown[][] = [];
    const originalWarn = noopLogger.warn;
    noopLogger.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      writePluginSkill(
        "the-force",
        "software-engineering",
        "Software Engineering",
        "Engineering workflow",
        "body",
        { withPackageJson: false },
      );

      const skill = loadSkillCatalog().find(
        (s) => s.id === "software-engineering",
      );
      expect(skill).toBeUndefined();

      const warnedForDir = warnings.some(
        (args) =>
          typeof args[0] === "object" &&
          args[0] !== null &&
          "pluginDir" in args[0] &&
          z
            .looseObject({ pluginDir: z.string() })
            .parse(args[0])
            .pluginDir.endsWith("the-force") &&
          typeof args[1] === "string" &&
          args[1].includes("missing package.json"),
      );
      expect(warnedForDir).toBe(true);
    } finally {
      noopLogger.warn = originalWarn;
    }
  });

  test("does not load resident skills from a plugin disabled via .disabled", () => {
    writePluginSkill("demo", "demo", "Demo", "Demo mode");
    writeFileSync(join(pluginsDir, "demo", ".disabled"), "");

    const skill = loadSkillCatalog().find((s) => s.id === "demo");
    expect(skill).toBeUndefined();
  });

  test("workspace skill overrides a plugin-resident skill with the same id", () => {
    const wsSkillDir = join(TEST_DIR, "skills", "shared-id");
    mkdirSync(wsSkillDir, { recursive: true });
    writeFileSync(
      join(wsSkillDir, "SKILL.md"),
      `---\nname: "Workspace Wins"\ndescription: "Workspace version"\n---\n\nbody\n`,
    );
    writePluginSkill("demo", "shared-id", "Plugin Loses", "Plugin version");

    const skill = loadSkillCatalog().find((s) => s.id === "shared-id");
    expect(skill).toBeDefined();
    expect(skill!.source).toBe("workspace");
    expect(skill!.name).toBe("Workspace Wins");
  });
});

describe("tool manifest detection", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  });

  afterEach(() => {
    const skillsDir = join(TEST_DIR, "skills");
    if (existsSync(skillsDir)) {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  test("attaches toolManifest metadata when valid TOOLS.json is present", () => {
    writeSkill("with-tools", "Tool Skill", "Skill with tools");
    const toolsJson = {
      version: 1,
      tools: [
        {
          name: "run-lint",
          description: "Runs linting",
          category: "quality",
          risk: "low",
          input_schema: { type: "object", properties: {} },
          executor: "lint.sh",
          execution_target: "host",
        },
        {
          name: "run-test",
          description: "Runs tests",
          category: "quality",
          risk: "medium",
          input_schema: { type: "object", properties: {} },
          executor: "test.sh",
          execution_target: "sandbox",
        },
      ],
    };
    writeFileSync(
      join(TEST_DIR, "skills", "with-tools", "TOOLS.json"),
      JSON.stringify(toolsJson),
    );

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "with-tools");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toEqual({
      present: true,
      valid: true,
      toolCount: 2,
      toolNames: ["run-lint", "run-test"],
      versionHash: expect.stringMatching(/^v1:[0-9a-f]{64}$/),
    });
  });

  test("marks toolManifest as invalid when TOOLS.json fails to parse", () => {
    writeSkill("bad-tools", "Bad Tool Skill", "Skill with invalid tools");
    writeFileSync(
      join(TEST_DIR, "skills", "bad-tools", "TOOLS.json"),
      "{ not valid json !!!",
    );

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "bad-tools");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toEqual({
      present: true,
      valid: false,
      toolCount: 0,
      toolNames: [],
      versionHash: expect.stringMatching(/^v1:[0-9a-f]{64}$/),
    });
  });

  test("marks toolManifest as invalid when TOOLS.json has schema errors", () => {
    writeSkill(
      "schema-error",
      "Schema Error Skill",
      "Skill with schema errors",
    );
    // Valid JSON but missing required fields
    writeFileSync(
      join(TEST_DIR, "skills", "schema-error", "TOOLS.json"),
      JSON.stringify({ version: 1, tools: [{ name: "incomplete" }] }),
    );

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "schema-error");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toEqual({
      present: true,
      valid: false,
      toolCount: 0,
      toolNames: [],
      versionHash: expect.stringMatching(/^v1:[0-9a-f]{64}$/),
    });
  });

  test("does not set toolManifest when TOOLS.json is absent", () => {
    writeSkill("no-tools", "No Tool Skill", "Skill without tools");

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "no-tools");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toBeUndefined();
  });

  test("versionHash is a v1: prefixed string when TOOLS.json is valid", () => {
    writeSkill(
      "hash-valid",
      "Hash Valid Skill",
      "Skill with valid tools for hash check",
    );
    const toolsJson = {
      version: 1,
      tools: [
        {
          name: "hash-tool",
          description: "A tool for hash testing",
          category: "test",
          risk: "low",
          input_schema: { type: "object", properties: {} },
          executor: "run.sh",
          execution_target: "host",
        },
      ],
    };
    writeFileSync(
      join(TEST_DIR, "skills", "hash-valid", "TOOLS.json"),
      JSON.stringify(toolsJson),
    );

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "hash-valid");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toBeDefined();
    expect(typeof skill!.toolManifest!.versionHash).toBe("string");
    expect(skill!.toolManifest!.versionHash).toMatch(/^v1:[0-9a-f]{64}$/);
  });

  test("versionHash is computed even when TOOLS.json is invalid", () => {
    writeSkill(
      "hash-invalid",
      "Hash Invalid Skill",
      "Skill with invalid tools for hash check",
    );
    writeFileSync(
      join(TEST_DIR, "skills", "hash-invalid", "TOOLS.json"),
      "{ broken json",
    );

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "hash-invalid");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toBeDefined();
    expect(skill!.toolManifest!.valid).toBe(false);
    // Hash is based on the directory content, not manifest validity
    expect(typeof skill!.toolManifest!.versionHash).toBe("string");
    expect(skill!.toolManifest!.versionHash).toMatch(/^v1:[0-9a-f]{64}$/);
  });

  test("toolManifest is undefined when TOOLS.json is absent (no hash computed)", () => {
    writeSkill(
      "hash-absent",
      "Hash Absent Skill",
      "Skill without tools for hash check",
    );

    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "hash-absent");
    expect(skill).toBeDefined();
    expect(skill!.toolManifest).toBeUndefined();
  });
});

describe("includes frontmatter parsing", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  });

  afterEach(() => {
    const skillsDir = join(TEST_DIR, "skills");
    if (existsSync(skillsDir)) {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  function writeSkillWithIncludes(skillId: string, includes: string): void {
    const skillDir = join(TEST_DIR, "skills", skillId);
    mkdirSync(skillDir, { recursive: true });
    // includes lives inside metadata.cadet, matching buildSkillMarkdown output.
    // The raw includes string is interpolated directly so tests can pass both
    // valid and intentionally malformed values.
    const metadata = `{"cadet":{"includes":${includes}}}`;
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: "${skillId}"\ndescription: "test"\nmetadata: ${metadata}\n---\n\nBody.\n`,
    );
  }

  test("parses valid includes array", () => {
    writeSkillWithIncludes("parent", '["child-a", "child-b"]');
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill).toBeDefined();
    expect(skill!.includes).toEqual(["child-a", "child-b"]);
  });

  test("trims whitespace in includes entries", () => {
    writeSkillWithIncludes("parent", '["  child-a  ", " child-b "]');
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toEqual(["child-a", "child-b"]);
  });

  test("removes empty strings from includes", () => {
    writeSkillWithIncludes("parent", '["child-a", "", "  ", "child-b"]');
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toEqual(["child-a", "child-b"]);
  });

  test("deduplicates includes preserving first-seen order", () => {
    writeSkillWithIncludes("parent", '["child-a", "child-b", "child-a"]');
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toEqual(["child-a", "child-b"]);
  });

  test("returns undefined for invalid JSON", () => {
    writeSkillWithIncludes("parent", "not-json");
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toBeUndefined();
  });

  test("returns undefined for non-array JSON", () => {
    writeSkillWithIncludes("parent", '"just-a-string"');
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toBeUndefined();
  });

  test("returns undefined for array with non-string elements", () => {
    writeSkillWithIncludes("parent", "[123, true]");
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toBeUndefined();
  });

  test("returns undefined for empty array", () => {
    writeSkillWithIncludes("parent", "[]");
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "parent");
    expect(skill!.includes).toBeUndefined();
  });

  test("skill without includes has undefined includes", () => {
    writeSkill("no-includes", "No Includes", "Test");
    const catalog = loadUserSkillCatalog();
    const skill = catalog.find((s) => s.id === "no-includes");
    expect(skill!.includes).toBeUndefined();
  });
});

describe("category frontmatter parsing", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  });

  afterEach(() => {
    const skillsDir = join(TEST_DIR, "skills");
    if (existsSync(skillsDir)) {
      rmSync(skillsDir, { recursive: true, force: true });
    }
  });

  function writeSkillWithCategory(skillId: string, category: string): void {
    const skillDir = join(TEST_DIR, "skills", skillId);
    mkdirSync(skillDir, { recursive: true });
    const metadata = `{"cadet":{"category":${category}}}`;
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: "${skillId}"\ndescription: "test"\nmetadata: ${metadata}\n---\n\nBody.\n`,
    );
  }

  test("parses category from metadata.cadet", () => {
    writeSkillWithCategory("categorized", '"productivity"');
    const skill = loadUserSkillCatalog().find((s) => s.id === "categorized");
    expect(skill!.category).toBe("productivity");
  });

  test("trims whitespace in category", () => {
    writeSkillWithCategory("padded", '"  email  "');
    const skill = loadUserSkillCatalog().find((s) => s.id === "padded");
    expect(skill!.category).toBe("email");
  });

  test("returns undefined for empty category", () => {
    writeSkillWithCategory("empty", '"  "');
    const skill = loadUserSkillCatalog().find((s) => s.id === "empty");
    expect(skill!.category).toBeUndefined();
  });

  test("returns undefined for non-string category", () => {
    writeSkillWithCategory("numeric", "42");
    const skill = loadUserSkillCatalog().find((s) => s.id === "numeric");
    expect(skill!.category).toBeUndefined();
  });

  test("skill without category has undefined category", () => {
    writeSkill("no-category", "No Category", "Test");
    const skill = loadUserSkillCatalog().find((s) => s.id === "no-category");
    expect(skill!.category).toBeUndefined();
  });
});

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

// Emits `error` on the returned child so the dependency install's spawn
// promise rejects with the injected failure.
const spawnArgv: string[][] = [];
const mockSpawn = mock((_cmd: string, args: string[] = []) => {
  spawnArgv.push(args);
  const child = {
    on(event: string, cb: (arg: unknown) => void) {
      if (event === "error") {
        queueMicrotask(() => cb(new Error("dependency install failed")));
      }
      return child;
    },
  };
  return child;
});

const originalWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
const originalFetch = globalThis.fetch;

let workspaceDir: string;

function skillMarkdown(name: string, body: string): string {
  return `---
name: "${name}"
description: "A test skill."
---

${body}
`;
}

function writeInstalledSkill(skillId: string, name: string): void {
  const skillDir = join(workspaceDir, "skills", skillId);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), skillMarkdown(name, "Old body."));
  writeFileSync(join(skillDir, "old.txt"), "keep me\n");
}

describe("staged skill installs", () => {
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "skills-install-staging-"));
    process.env.CADET_WORKSPACE_DIR = workspaceDir;
    mkdirSync(join(workspaceDir, "skills"), { recursive: true });
    mockSpawn.mockClear();
    spawnArgv.length = 0;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalWorkspaceDir === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = originalWorkspaceDir;
    }
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  test("catalog dependency failure does not leave a discoverable fresh install", async () => {
    const archive = gzipSync(
      makeTar([
        {
          name: "SKILL.md",
          content: skillMarkdown("Demo Skill", "New body."),
        },
        {
          name: "package.json",
          content: JSON.stringify({ dependencies: { example: "1.0.0" } }),
        },
      ]),
    );
    globalThis.fetch = fetchMock(mock(async () => new Response(archive)));

    await expect(
      installSkillLocally(
        "demo-skill",
        {
          id: "demo-skill",
          name: "Demo Skill",
          description: "A test skill.",
        },
        false,
      ),
    ).rejects.toThrow("dependency install failed");

    expect(mockSpawn).toHaveBeenCalled();
    expect(spawnArgv[0]).toEqual([...SKILL_DEPENDENCY_INSTALL_ARGS]);

    expect(
      existsSync(join(workspaceDir, "skills", "demo-skill", "SKILL.md")),
    ).toBe(false);
    expect(loadSkillCatalog().some((skill) => skill.id === "demo-skill")).toBe(
      false,
    );
  });

  test("skills.sh overwrite dependency failure preserves the previous skill", async () => {
    writeInstalledSkill("demo-skill", "Old Demo Skill");

    globalThis.fetch = fetchMock(
      mock(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/contents/skills/demo-skill")) {
          return new Response(
            JSON.stringify([
              {
                name: "SKILL.md",
                type: "file",
                download_url: "https://example.com/SKILL.md",
              },
              {
                name: "package.json",
                type: "file",
                download_url: "https://example.com/package.json",
              },
              {
                name: "new.txt",
                type: "file",
                download_url: "https://example.com/new.txt",
              },
            ]),
          );
        }
        if (url.endsWith("/SKILL.md")) {
          return new Response(skillMarkdown("New Demo Skill", "New body."));
        }
        if (url.endsWith("/package.json")) {
          return new Response(
            JSON.stringify({ dependencies: { example: "1.0.0" } }),
          );
        }
        if (url.endsWith("/new.txt")) {
          return new Response("new file\n");
        }
        return new Response("not found", { status: 404 });
      }),
    );

    await expect(
      installExternalSkill("owner", "repo", "demo-skill", true),
    ).rejects.toThrow("dependency install failed");

    const skillDir = join(workspaceDir, "skills", "demo-skill");
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf-8")).toContain(
      "Old Demo Skill",
    );
    expect(readFileSync(join(skillDir, "old.txt"), "utf-8")).toBe("keep me\n");
    expect(existsSync(join(skillDir, "new.txt"))).toBe(false);
    expect(
      loadSkillCatalog().find((skill) => skill.id === "demo-skill")?.name,
    ).toBe("Old Demo Skill");
  });
});

mock.module("node:child_process", () => ({
  spawn: mockSpawn,
}));

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const SKILL_PATH = resolve(REPO_ROOT, "skills", "slack-app-setup", "SKILL.md");

const skillContent = readFileSync(SKILL_PATH, "utf-8");

describe("slack-app-setup skill regression", () => {
  test("uses the channel_setup wizard surface for token entry", () => {
    expect(skillContent).toContain('surface_type: "channel_setup"');
    expect(skillContent).toContain("ui_show");
  });

  test("forbids plaintext token collection in chat", () => {
    expect(skillContent).toContain("Do NOT collect tokens in chat");
    expect(skillContent).toContain(
      "Do NOT ask the user to paste tokens into the conversation",
    );
  });

  test("does not instruct the agent to reveal or manually store credentials", () => {
    expect(skillContent).not.toContain(
      "assistant credentials reveal --service slack_channel",
    );
    expect(skillContent).not.toContain("assistant config set slack.teamId");
    expect(skillContent).not.toContain("assistant config set slack.teamName");
    expect(skillContent).not.toContain("assistant config set slack.botUserId");
    expect(skillContent).not.toContain(
      "assistant config set slack.botUsername",
    );
  });

  test("verifies on the wizard-closed auto-notify instead of manual confirmation", () => {
    // Step 2 must promise the auto-notify rather than asking the user to
    // report back...
    expect(skillContent).toContain(
      "The wizard will auto-notify me when you close it",
    );
    expect(skillContent).not.toContain("let me know when you're done");
    // ...and Step 3 must trigger on the notification, keyed to the exact
    // marker the web client sends on drawer close (see
    // `clients/web/src/domains/chat/channel-setup-close-notify.ts`).
    expect(skillContent).toContain("wizard-closed notification");
    expect(skillContent).toContain(
      "[User action on channel_setup surface: closed the slack setup wizard]",
    );
    // Phone-sized clients open the setup on the Contacts page, which cannot
    // auto-notify on completion — the client signals the relocation with a
    // hand-off marker and the skill must react by asking the user to report
    // back instead of waiting for a wizard-closed notification.
    expect(skillContent).toContain(
      "[User action on channel_setup surface: moved the slack setup to the Contacts page]",
    );
    expect(skillContent).toContain("Hand-off notification");
  });

  test("retains the Settings clearing path", () => {
    expect(skillContent).toContain(
      "same Slack settings handler used by Settings",
    );
  });
});

const REPO_SKILLS_DIR = join(REPO_ROOT, "skills");

describe("slack skill has no TOOLS.json (uses Web API via CLI)", () => {
  const toolsPath = join(REPO_SKILLS_DIR, "slack", "TOOLS.json");

  test("TOOLS.json does not exist", () => {
    expect(() => readFileSync(toolsPath)).toThrow();
  });
});

describe("slack skill SKILL.md", () => {
  const skillMd = readFileSync(
    join(REPO_SKILLS_DIR, "slack", "SKILL.md"),
    "utf-8",
  );

  test("has correct frontmatter name", () => {
    expect(skillMd).toContain("name: slack");
  });

  test("mentions privacy rules", () => {
    expect(skillMd).toContain("is_private");
    expect(skillMd).toContain("must NEVER be shared");
  });
});

/**
 * Tests for default-plugin resident skill discovery.
 *
 * A default plugin ships inside the assistant's own source tree
 * (`plugins/defaults/<dir>/`) rather than under `<workspaceDir>/plugins/`, so
 * its `skills/` directory is enumerated from the compiled-in tree. The walk
 * takes its roots as an argument so these tests can drive it against a temp
 * tree instead of adding fixture plugins to `src/`.
 */

let tempRoot: string;

/**
 * Create `<tempRoot>/<dirName>/skills/<id>/SKILL.md` for each skill and return
 * the root descriptor the discovery walk consumes.
 */
function defaultPluginRoot(
  dirName: string,
  skills: Array<{ id: string; skillMd?: string }>,
): { pluginName: string; skillsDir: string } {
  const skillsDir = join(tempRoot, dirName, "skills");
  for (const skill of skills) {
    const skillDir = join(skillsDir, skill.id);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      skill.skillMd ??
        `---\nname: ${skill.id}\ndescription: Description for ${skill.id}.\n---\n\nBody for ${skill.id}.\n`,
    );
  }
  return { pluginName: `default-${dirName}`, skillsDir };
}

/** Install a workspace plugin shipping the given skills. */
function writeWorkspacePlugin(dirName: string, skillIds: string[]): void {
  const pluginDir = join(getWorkspacePluginsDir(), dirName);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify({ name: dirName, version: "1.0.0" }),
  );
  for (const id of skillIds) {
    const skillDir = join(pluginDir, "skills", id);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: ${id}\ndescription: Workspace plugin copy of ${id}.\n---\n\nBody.\n`,
    );
  }
}

/** Write the `.disabled` sentinel the CLI writes for `pluginName`. */
function disablePlugin(pluginName: string): void {
  const dir = join(getWorkspacePluginsDir(), pluginName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".disabled"), "");
}

describe("default plugin resident skills", () => {
  beforeEach(() => {
    const pluginsDir = getWorkspacePluginsDir();
    if (existsSync(pluginsDir)) {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
    tempRoot = mkdtempSync(join(tmpdir(), "default-plugin-skills-"));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("surfaces a default plugin's resident skill, owned by its default- name", () => {
    const root = defaultPluginRoot("fixture", [{ id: "qa-fixture-skill" }]);

    const skills = discoverDefaultPluginResidentSkills([root]);

    expect(skills).toHaveLength(1);
    expect(skills[0]!.id).toBe("qa-fixture-skill");
    expect(skills[0]!.source).toBe("plugin");
    expect(skills[0]!.owner).toEqual({
      kind: "plugin",
      id: "default-fixture",
    });
    expect(skills[0]!.description).toBe("Description for qa-fixture-skill.");
  });

  test("hides a default plugin's skills when the plugin is disabled", () => {
    const root = defaultPluginRoot("fixture", [{ id: "qa-fixture-skill" }]);
    disablePlugin("default-fixture");

    expect(discoverDefaultPluginResidentSkills([root])).toEqual([]);
  });

  test("an installed plugin's skill of the same id overrides the default one", () => {
    const root = defaultPluginRoot("fixture", [
      { id: "qa-shared-skill" },
      { id: "qa-default-only" },
    ]);
    writeWorkspacePlugin("installed-fixture", ["qa-shared-skill"]);

    // The installed side comes from the real zero-arg discovery (the shipped
    // defaults tree contributes nothing), the default side from the fixture.
    const skills = mergePluginResidentSkills(
      discoverDefaultPluginResidentSkills([root]),
      discoverPluginResidentSkills(),
    );
    const shared = skills.filter((skill) => skill.id === "qa-shared-skill");

    expect(shared).toHaveLength(1);
    expect(shared[0]!.owner).toEqual({
      kind: "plugin",
      id: "installed-fixture",
    });
    // The default plugin's other skills are unaffected by the override.
    expect(
      skills.find((skill) => skill.id === "qa-default-only")?.owner,
    ).toEqual({ kind: "plugin", id: "default-fixture" });
  });

  test("skips a malformed SKILL.md and still surfaces its valid siblings", () => {
    const root = defaultPluginRoot("fixture", [
      { id: "qa-malformed-skill", skillMd: "No frontmatter here.\n" },
      { id: "qa-missing-description", skillMd: "---\nname: x\n---\n\nBody.\n" },
      { id: "qa-valid-skill" },
    ]);

    const skills = discoverDefaultPluginResidentSkills([root]);

    expect(skills.map((skill) => skill.id)).toEqual(["qa-valid-skill"]);
  });

  test("getDefaultPluginSkillRoots reports the plugins that ship skills", () => {
    // Every root it reports must be a `default-`-prefixed plugin name. The
    // documents plugin ships the document-editor skill, so the set is no
    // longer empty.
    const roots = getDefaultPluginSkillRoots();
    for (const root of roots) {
      expect(root.pluginName).toMatch(/^default-[a-z0-9-]+$/);
    }
    expect(roots).toEqual([
      {
        pluginName: "default-documents",
        skillsDir: expect.stringMatching(/defaults\/documents\/skills$/),
      },
    ]);
  });
});

function writePlugin(
  dirName: string,
  packageName: string,
  skills: Array<{ id: string; description: string }>,
  opts: { disabled?: boolean; packageJson?: string | null } = {},
): void {
  const pluginDir = join(getWorkspacePluginsDir(), dirName);
  mkdirSync(pluginDir, { recursive: true });

  if (opts.packageJson === null) {
    // Intentionally omit package.json.
  } else {
    writeFileSync(
      join(pluginDir, "package.json"),
      opts.packageJson ??
        JSON.stringify({
          name: packageName,
          version: "1.0.0",
          peerDependencies: { "@mycadet/plugin-api": "*" },
        }),
    );
  }

  if (opts.disabled) {
    writeFileSync(join(pluginDir, ".disabled"), "");
  }

  for (const skill of skills) {
    const skillDir = join(pluginDir, "skills", skill.id);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: ${skill.id}\ndescription: ${skill.description}\n---\n\nBody for ${skill.id}.\n`,
    );
  }
}

function skillById(id: string) {
  return loadSkillCatalog().find((s) => s.id === id);
}

describe("discoverPluginResidentSkills (via loadSkillCatalog)", () => {
  beforeEach(() => {
    const pluginsDir = getWorkspacePluginsDir();
    if (existsSync(pluginsDir)) {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("surfaces a plugin skill when the install dir name differs from package.json name", () => {
    // dir `mycadet` (GitHub path leaf) vs package `cognee-memory`:
    // the exact cognee shape that was silently dropped before.
    writePlugin("mycadet", "cognee-memory", [
      {
        id: "qa-cognee-sync",
        description: "Sync session memory into the graph.",
      },
    ]);

    const skill = skillById("qa-cognee-sync");
    expect(skill).toBeDefined();
    expect(skill!.source).toBe("plugin");
    // Attribution is the install slug (directory name), which is the identity
    // used by `plugins list` and per-conversation plugin scoping.
    expect(skill!.owner).toEqual({ kind: "plugin", id: "mycadet" });
  });

  test("surfaces a plugin skill when dir name equals package.json name", () => {
    writePlugin("demo-matched", "demo-matched", [
      { id: "qa-matched-skill", description: "A matched-name plugin skill." },
    ]);

    const skill = skillById("qa-matched-skill");
    expect(skill).toBeDefined();
    expect(skill!.owner).toEqual({ kind: "plugin", id: "demo-matched" });
  });

  test("surfaces a skill from a standard-only plugin", () => {
    const pluginDir = join(getWorkspacePluginsDir(), "standard-plugin");
    const skillDir = join(pluginDir, "skills", "qa-standard-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "standard-plugin",
      }),
    );
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: qa-standard-skill\ndescription: Standard skill.\n---\n\nBody.\n",
    );

    const skill = skillById("qa-standard-skill");

    expect(skill?.owner).toEqual({ kind: "plugin", id: "standard-plugin" });
  });

  test("skips a plugin directory that has no package.json", () => {
    writePlugin(
      "no-manifest",
      "unused",
      [{ id: "qa-no-manifest-skill", description: "Should not surface." }],
      { packageJson: null },
    );

    expect(skillById("qa-no-manifest-skill")).toBeUndefined();
  });

  test("skips a plugin directory whose package.json is unparseable", () => {
    writePlugin(
      "bad-manifest",
      "unused",
      [{ id: "qa-bad-manifest-skill", description: "Should not surface." }],
      { packageJson: "{ not valid json" },
    );

    expect(skillById("qa-bad-manifest-skill")).toBeUndefined();
  });

  test("skips a plugin directory whose package.json has no name", () => {
    writePlugin(
      "nameless",
      "unused",
      [{ id: "qa-nameless-skill", description: "Should not surface." }],
      { packageJson: JSON.stringify({ version: "1.0.0" }) },
    );

    expect(skillById("qa-nameless-skill")).toBeUndefined();
  });

  test("hides resident skills of a disabled plugin", () => {
    writePlugin(
      "disabled-plugin",
      "disabled-pkg",
      [{ id: "qa-disabled-skill", description: "Hidden while disabled." }],
      { disabled: true },
    );

    expect(skillById("qa-disabled-skill")).toBeUndefined();
  });
});
