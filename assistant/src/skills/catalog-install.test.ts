/**
 * Regression tests for catalog entry normalization in catalog-install.ts.
 *
 * The cloud `/v1/skills/` API flattens skill metadata into top-level
 * fields (`category`, `display_name`, `icon`) rather than the nested
 * `metadata.cadet.*` shape used by the local `catalog.json`. Both
 * `fetchCatalog` (remote) and `readLocalCatalog` (local file) must produce a
 * canonical `CatalogSkill` whose `metadata.cadet.category` is populated, so
 * downstream category assignment doesn't fall back to "system" for every skill.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

process.env.CADET_CLOUD_URL = "https://platform.example.com";

import { copyFileSync, mkdirSync } from "node:fs";
import { beforeEach, mock } from "bun:test";

import { fetchCatalog, readLocalCatalog } from "./catalog-install.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/**
 * Build a `fetch` stub that responds with `payload` serialized as JSON.
 *
 * `Object.assign` attaches the `preconnect` static that Bun's `fetch` type
 * requires, so the stub satisfies `typeof fetch` without an `as unknown` cast.
 */
function stubFetchJson(payload: unknown): typeof fetch {
  const respond = async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  return Object.assign(respond, { preconnect: () => {} });
}

describe("fetchCatalog normalization", () => {
  test("re-nests the cloud's flattened category under metadata.cadet", async () => {
    globalThis.fetch = stubFetchJson({
      skills: [
        {
          id: "amazon",
          name: "amazon",
          display_name: "Amazon",
          description: "Shop on Amazon",
          icon: "🛒",
          category: "commerce",
          platforms: ["windows"],
          updated_at: "2026-04-19T19:26:17Z",
        },
      ],
    });

    const catalog = await fetchCatalog();

    expect(catalog).toHaveLength(1);
    const [skill] = catalog;
    expect(skill.id).toBe("amazon");
    expect(skill.metadata?.cadet?.category).toBe("commerce");
    expect(skill.metadata?.cadet?.["display-name"]).toBe("Amazon");
    expect(skill.icon).toBe("🛒");
    expect(skill.metadata?.icon).toBe("🛒");
    expect(skill.updatedAt).toBe("2026-04-19T19:26:17Z");
    expect(skill.platforms).toEqual(["windows"]);
    expect(skill.metadata?.cadet?.platforms).toEqual(["windows"]);
  });

  test("leaves category undefined when the API omits it", async () => {
    globalThis.fetch = stubFetchJson({
      skills: [{ id: "no-cat", name: "no-cat", description: "d" }],
    });

    const catalog = await fetchCatalog();

    expect(catalog).toHaveLength(1);
    expect(catalog[0].metadata?.cadet?.category).toBeUndefined();
  });

  test("drops malformed entries without throwing", async () => {
    globalThis.fetch = stubFetchJson({
      skills: [
        null,
        undefined,
        "not-an-object",
        { name: "missing-id", description: "d" },
        { id: 42 },
        { id: "valid", name: "valid", description: "d", category: "email" },
      ],
    });

    const catalog = await fetchCatalog();

    expect(catalog).toHaveLength(1);
    expect(catalog[0].id).toBe("valid");
    expect(catalog[0].metadata?.cadet?.category).toBe("email");
  });
});

describe("readLocalCatalog normalization", () => {
  test("reads the nested metadata.cadet.category from catalog.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "cadet-catalog-"));
    try {
      writeFileSync(
        join(dir, "catalog.json"),
        JSON.stringify({
          version: 1,
          skills: [
            {
              id: "tasks",
              name: "tasks",
              description: "Task management",
              metadata: {
                icon: "✅",
                cadet: {
                  "display-name": "Tasks",
                  category: "productivity",
                  platforms: ["macos", "linux"],
                },
              },
            },
          ],
        }),
      );

      const catalog = readLocalCatalog(dir);

      expect(catalog).toHaveLength(1);
      expect(catalog[0].metadata?.cadet?.category).toBe("productivity");
      expect(catalog[0].metadata?.cadet?.["display-name"]).toBe("Tasks");
      expect(catalog[0].platforms).toEqual(["macos", "linux"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});



/**
 * Tests that cadet-self-knowledge loads correctly and contains the expected
 * routing structure — pointers to sources of truth (CLI, docs, source code)
 * rather than static content.
 */


// ── Paths ──────────────────────────────────────────────────────────────────

const TEST_DIR = process.env.CADET_WORKSPACE_DIR!;

/** Resolve the real skill directory so we can copy SKILL.md into the test. */
const SKILL_SRC_DIR = join(
  import.meta.dirname ?? __dirname,
  "..",
  "..",
  "..",
  "skills",
  "cadet-self-knowledge",
);

// ── Mocks (must be declared before any imports from the project) ──────────

// Mock autoInstallFromCatalog — partial: spread the real module so sibling
// test files in the same process still see the real exports (getRepoSkillsDir
// etc.) no matter which file loads first.
const actualCatalogInstall = await import("./catalog-install.js");
const mockAutoInstall = mock((_skillId: string) => Promise.resolve(false));

// ── Imports (after mocks) ────────────────────────────────────────────────

const { skillLoadTool } = await import("../tools/skills/load.js");

// ── Helpers ──────────────────────────────────────────────────────────────

/** Copy the real cadet-self-knowledge SKILL.md into the test skills dir. */
function installSelfKnowledgeSkill(): void {
  const destDir = join(TEST_DIR, "skills", "cadet-self-knowledge");
  mkdirSync(destDir, { recursive: true });
  copyFileSync(join(SKILL_SRC_DIR, "SKILL.md"), join(destDir, "SKILL.md"));
}

async function executeSkillLoad(
  input: Record<string, unknown>,
  workingDir = "/tmp",
): Promise<{ content: string; isError: boolean }> {
  const tool = skillLoadTool;

  const result = await tool.execute(input, {
    workingDir,
    conversationId: "conversation-1",
    trustClass: "guardian",
  });
  return { content: result.content, isError: result.isError };
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("cadet-self-knowledge skill", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
    mockAutoInstall.mockReset();
    mockAutoInstall.mockImplementation(() => Promise.resolve(false));
    installSelfKnowledgeSkill();
  });

  afterEach(() => {});

  // ── Loads successfully ───────────────────────────────────────────────

  test("loads without error", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.isError).toBe(false);
  });

  // ── Contains no static content ───────────────────────────────────────

  test("does not contain hard-coded model names or provider catalogs", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    // Old skill had a model catalog table with specific model IDs
    expect(result.content).not.toContain("claude-sonnet-4-6");
    expect(result.content).not.toContain("claude-opus-4-6");
    expect(result.content).not.toContain("gpt-4o");
    expect(result.content).not.toContain("gemini-2.5");
  });

  test("does not contain inline command tokens", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.content).not.toContain("!`bun run");
    expect(result.content).not.toContain("self-info.ts");
  });

  // ── Routes to CLI ────────────────────────────────────────────────────

  test("references the assistant CLI for runtime state", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.content).toContain("assistant config get llm");
    expect(result.content).toContain("assistant --version");
    expect(result.content).toContain("assistant skills list");
    expect(result.content).toContain("assistant cloud status");
  });

  // ── Routes to docs site ──────────────────────────────────────────────

  test("references the docs site for conceptual questions", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.content).toContain("https://mycadet.ai/docs");
    expect(result.content).toContain("/getting-started/what-is-cadet");
    expect(result.content).toContain("/developer-guide/architecture");
    expect(result.content).toContain("/trust-security/the-permissions-model");
  });

  // ── Routes to source code ────────────────────────────────────────────

  test("references the GitHub repo for deep implementation questions", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.content).toContain("github.com/vargasjr-dev/mycadet");
    expect(result.content).toContain("ARCHITECTURE.md");
  });

  // ── Critical rule ────────────────────────────────────────────────────

  test("contains the critical rule about not answering from memory", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.content).toContain("## Critical Rule");
    expect(result.content).toContain("Never answer from memory");
    expect(result.content).toContain("distinct, legacy Cadet product");
    expect(result.content).toContain(
      "Never use it to answer questions about this Cadet assistant",
    );
  });

  // ── Resolution order ─────────────────────────────────────────────────

  test("specifies resolution order (CLI → docs → source)", async () => {
    const result = await executeSkillLoad({ skill: "cadet-self-knowledge" });
    expect(result.content).toContain("### Resolution Order");
    expect(result.content).toContain("CLI first");
    expect(result.content).toContain("Docs second");
    expect(result.content).toContain("Source code last");
  });
});

mock.module("./catalog-install.js", () => ({
  ...actualCatalogInstall,
  autoInstallFromCatalog: mockAutoInstall,
  resolveCatalog: (_skillId?: string) => Promise.resolve([]),
}));