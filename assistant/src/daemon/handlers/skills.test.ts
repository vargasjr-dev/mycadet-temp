import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import * as states from "../../config/skill-state.js";
import type { SkillSummary } from "../../config/skills.js";
import * as skills from "../../config/skills.js";
import {
  getCatalog,
  invalidateCatalogCache,
} from "../../skills/catalog-cache.js";
import * as catalogCache from "../../skills/catalog-cache.js";
import type { CatalogSkill } from "../../skills/catalog-install.js";
import * as clawhub from "../../skills/clawhub.js";
import * as cloud from "../../skills/cloud-store.js";
import type { SkillInstallMeta } from "../../skills/install-meta.js";
import * as registry from "../../skills/skillssh-registry.js";
import {
  getWorkspacePluginsDir,
  getWorkspaceSkillsDir,
} from "../../util/layout.js";
import * as refresh from "../skill-memory-refresh.js";
import * as shared from "./shared.js";
import {
  _resetFileProvidersForTest,
  getSkill,
  getSkillFileContent,
  getSkillFiles,
  installSkill,
  listSkills,
  searchSkills,
  uninstallSkill,
  updateSkill,
} from "./skills.js";

describe("searchSkills (unified)", () => {
  const mockCatalogSkills = spyOn(skills, "loadSkillCatalog");
  const mockClawhubSearch = spyOn(clawhub, "clawhubSearch");
  const mockSkillsshSearch = spyOn(registry, "searchSkillsRegistry");
  const mockFetchSkillAudits = spyOn(registry, "fetchSkillAudits");
  // Keep these fixtures on the catalog fallback path.
  const resolved = spyOn(states, "resolveSkillStates").mockReturnValue([]);
  afterAll(() => {
    mockCatalogSkills.mockRestore();
    mockClawhubSearch.mockRestore();
    mockSkillsshSearch.mockRestore();
    mockFetchSkillAudits.mockRestore();
    resolved.mockRestore();
  });
  beforeEach(() => {
    mockCatalogSkills.mockReset();
    mockClawhubSearch.mockReset();
    mockSkillsshSearch.mockReset();
    mockFetchSkillAudits.mockReset();

    // Defaults: empty results
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockResolvedValue({ skills: [] });
    mockSkillsshSearch.mockResolvedValue([]);
    mockFetchSkillAudits.mockResolvedValue({});
  });

  test("returns results from all three registries", async () => {
    mockCatalogSkills.mockReturnValue([
      {
        name: "weather",
        directoryPath: "/skills/weather",
        skillFilePath: "/skills/weather/SKILL.md",
        id: "weather",
        displayName: "Weather",
        description: "Weather lookup",
        source: "bundled",
      },
    ]);
    mockClawhubSearch.mockResolvedValue({
      skills: [
        {
          name: "Deploy",
          slug: "deploy",
          description: "Deploy helper",
          author: "alice",
          stars: 10,
          installs: 100,
          version: "1.0.0",
          createdAt: 1000,
          source: "clawhub",
        },
      ],
    });
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "vercel-labs/skills/react-best",
        skillId: "react-best",
        name: "React Best Practices",
        installs: 500,
        source: "vercel-labs/skills",
      },
    ]);

    const result = await searchSkills("e");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(3);

    // Verify ordering: catalog first, then clawhub, then skills.sh
    expect(result.skills[0]!.id).toBe("weather");
    expect(result.skills[0]!.origin).toBe("cadet");
    expect(result.skills[0]!.kind).toBe("catalog");
    expect(result.skills[0]!.status).toBe("available");
    expect(result.skills[1]!.id).toBe("deploy");
    expect(result.skills[1]!.origin).toBe("clawhub");
    expect(result.skills[1]!.kind).toBe("catalog");
    // Verify version is mapped through from clawhub search results
    const clawhubSkill = result.skills[1]!;
    if (clawhubSkill.origin === "clawhub") {
      expect(clawhubSkill.version).toBe("1.0.0");
    }
    expect(result.skills[2]!.id).toBe("vercel-labs/skills/react-best");
    expect(result.skills[2]!.origin).toBe("skillssh");
    expect(result.skills[2]!.kind).toBe("catalog");
  });

  test("deduplicates: catalog takes precedence over clawhub and skills.sh", async () => {
    mockCatalogSkills.mockReturnValue([
      {
        name: "shared-skill",
        directoryPath: "/skills/shared-skill",
        skillFilePath: "/skills/shared-skill/SKILL.md",
        id: "shared-skill",
        displayName: "Shared Skill",
        description: "From catalog",
        source: "bundled",
      },
    ]);
    mockClawhubSearch.mockResolvedValue({
      skills: [
        {
          name: "Shared Skill",
          slug: "shared-skill",
          description: "From clawhub",
          author: "",
          stars: 5,
          installs: 50,
          version: "2.0.0",
          createdAt: 2000,
          source: "clawhub",
        },
      ],
    });
    // skills.sh uses full id as slug, so it won't collide with catalog/clawhub
    // short slugs. Dedup only removes the clawhub duplicate here.
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "org/repo/shared-skill",
        skillId: "shared-skill",
        name: "Shared Skill",
        installs: 300,
        source: "org/repo",
      },
    ]);

    const result = await searchSkills("shared");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    // Catalog deduplicates clawhub (same slug "shared-skill"), but skills.sh
    // now uses the full id "org/repo/shared-skill" so it's a distinct entry.
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]!.id).toBe("shared-skill");
    expect(result.skills[0]!.origin).toBe("cadet");
    expect(result.skills[1]!.id).toBe("org/repo/shared-skill");
    expect(result.skills[1]!.origin).toBe("skillssh");
  });

  test("deduplicates: clawhub takes precedence over skills.sh with same slug", async () => {
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockResolvedValue({
      skills: [
        {
          name: "Overlap",
          slug: "overlap-skill",
          description: "From clawhub",
          author: "bob",
          stars: 20,
          installs: 200,
          version: "1.0.0",
          createdAt: 3000,
          source: "clawhub",
        },
      ],
    });
    // skills.sh now uses full id as slug, so it won't collide with clawhub
    // short slugs — both entries survive dedup.
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "org/repo/overlap-skill",
        skillId: "overlap-skill",
        name: "Overlap",
        installs: 100,
        source: "org/repo",
      },
    ]);

    const result = await searchSkills("overlap");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    // Full id slug means no collision — both entries survive
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0]!.id).toBe("overlap-skill");
    expect(result.skills[0]!.origin).toBe("clawhub");
    expect(result.skills[1]!.id).toBe("org/repo/overlap-skill");
    expect(result.skills[1]!.origin).toBe("skillssh");
  });

  test("returns clawhub results when skills.sh fails", async () => {
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockResolvedValue({
      skills: [
        {
          name: "ClawhubSkill",
          slug: "clawhub-only",
          description: "",
          author: "",
          stars: 0,
          installs: 0,
          version: "",
          createdAt: 0,
          source: "clawhub",
        },
      ],
    });
    mockSkillsshSearch.mockRejectedValue(new Error("skills.sh is down"));

    const result = await searchSkills("clawhub");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]!.id).toBe("clawhub-only");
    expect(result.skills[0]!.origin).toBe("clawhub");
  });

  test("returns skills.sh results when clawhub fails", async () => {
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockRejectedValue(new Error("clawhub is down"));
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "org/repo/skillssh-only",
        skillId: "skillssh-only",
        name: "SkillsShOnly",
        installs: 42,
        source: "org/repo",
      },
    ]);

    const result = await searchSkills("skillssh");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]!.id).toBe("org/repo/skillssh-only");
    expect(result.skills[0]!.origin).toBe("skillssh");
  });

  test("returns catalog-only results when both community registries fail", async () => {
    mockCatalogSkills.mockReturnValue([
      {
        name: "my-skill",
        directoryPath: "/skills/my-skill",
        skillFilePath: "/skills/my-skill/SKILL.md",
        id: "my-skill",
        displayName: "My Skill",
        description: "A bundled skill",
        source: "bundled",
      },
    ]);
    mockClawhubSearch.mockRejectedValue(new Error("clawhub down"));
    mockSkillsshSearch.mockRejectedValue(new Error("skillssh down"));

    const result = await searchSkills("my");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]!.id).toBe("my-skill");
    expect(result.skills[0]!.origin).toBe("cadet");
  });

  test("skills.sh results have correct normalized fields", async () => {
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockResolvedValue({ skills: [] });
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "org/repo/test-skill",
        skillId: "test-skill",
        name: "Test Skill",
        installs: 99,
        source: "org/repo",
      },
    ]);

    const result = await searchSkills("test");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(1);

    const skill = result.skills[0]!;
    expect(skill.id).toBe("org/repo/test-skill");
    expect(skill.name).toBe("Test Skill");
    expect(skill.description).toBe("");
    expect(skill.kind).toBe("catalog");
    expect(skill.origin).toBe("skillssh");
    expect(skill.status).toBe("available");
    if (skill.origin === "skillssh") {
      expect(skill.slug).toBe("org/repo/test-skill");
      expect(skill.sourceRepo).toBe("org/repo");
      expect(skill.installs).toBe(99);
    }
  });

  test("attaches audit data to skills.sh results on success", async () => {
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockResolvedValue({ skills: [] });
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "acme/tools/lint",
        skillId: "lint",
        name: "Lint",
        installs: 10,
        source: "acme/tools",
      },
      {
        id: "acme/tools/format",
        skillId: "format",
        name: "Format",
        installs: 20,
        source: "acme/tools",
      },
    ]);
    mockFetchSkillAudits.mockResolvedValue({
      lint: {
        ath: { risk: "safe", score: 100, analyzedAt: "2025-01-01T00:00:00Z" },
      },
      format: {
        socket: {
          risk: "low",
          alerts: 2,
          analyzedAt: "2025-01-02T00:00:00Z",
        },
      },
    });

    const result = await searchSkills("lint");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(2);

    const lintSkill = result.skills.find((s) => s.id === "acme/tools/lint")!;
    expect(lintSkill.origin).toBe("skillssh");
    if (lintSkill.origin === "skillssh") {
      expect(lintSkill.audit).toBeDefined();
      expect(lintSkill.audit!.ath).toEqual({
        risk: "safe",
        score: 100,
        analyzedAt: "2025-01-01T00:00:00Z",
      });
    }

    const formatSkill = result.skills.find(
      (s) => s.id === "acme/tools/format",
    )!;
    expect(formatSkill.origin).toBe("skillssh");
    if (formatSkill.origin === "skillssh") {
      expect(formatSkill.audit).toBeDefined();
      expect(formatSkill.audit!.socket).toEqual({
        risk: "low",
        alerts: 2,
        analyzedAt: "2025-01-02T00:00:00Z",
      });
    }

    // Verify fetchSkillAudits was called with grouped source/slugs
    expect(mockFetchSkillAudits).toHaveBeenCalledTimes(1);
    expect(mockFetchSkillAudits).toHaveBeenCalledWith("acme/tools", [
      "lint",
      "format",
    ]);
  });

  test("search succeeds when fetchSkillAudits throws", async () => {
    mockCatalogSkills.mockReturnValue([]);
    mockClawhubSearch.mockResolvedValue({ skills: [] });
    mockSkillsshSearch.mockResolvedValue([
      {
        id: "org/repo/my-skill",
        skillId: "my-skill",
        name: "My Skill",
        installs: 5,
        source: "org/repo",
      },
    ]);
    mockFetchSkillAudits.mockRejectedValue(new Error("audit service down"));

    const result = await searchSkills("my-skill");
    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected success");
    }

    expect(result.skills).toHaveLength(1);
    const skill = result.skills[0]!;
    expect(skill.origin).toBe("skillssh");
    if (skill.origin === "skillssh") {
      expect(skill.audit).toBeUndefined();
    }
  });
});

// Real env: the real resolveCloudBaseUrl() reads config.cloud.baseUrl — point it
// at a host mockHttp matches by path substring.

// ---------------------------------------------------------------------------
// Workspace seeding — the real loader resolves these
// ---------------------------------------------------------------------------

const seededDirs: string[] = [];

/** Seed a managed skill (workspace skills dir entry) with an install-meta.json. */
function seedManagedSkill(
  id: string,
  installMeta: Record<string, unknown> | null,
): string {
  const dir = join(getWorkspaceSkillsDir(), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${id}\ndescription: seeded test skill\n---\n# ${id}\n`,
  );
  if (installMeta !== null) {
    writeFileSync(
      join(dir, "install-meta.json"),
      JSON.stringify(installMeta, null, 2),
    );
  }
  seededDirs.push(dir);
  return dir;
}

/** Seed a real plugin directory (package.json manifest + one resident skill). */
function seedPluginWithSkill(pluginId: string, skillId: string): string {
  const pluginDir = join(getWorkspacePluginsDir(), pluginId);
  const skillDir = join(pluginDir, "skills", skillId);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify({ name: pluginId, version: "1.0.0" }),
  );
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: ${skillId}\ndescription: seeded plugin skill\n---\n# ${skillId}\n`,
  );
  seededDirs.push(pluginDir);
  return pluginDir;
}

describe("Skill detail", () => {
  beforeEach(() => {
    setConfig("cloud", { baseUrl: "https://test-cloud.mycadet.ai" });
    catalogCache.invalidateCatalogCache();
  });

  afterEach(() => {
    for (const dir of seededDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    seededDirs.length = 0;
  });

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("getSkill — skillssh audit enrichment", () => {
    test("enriches skillssh skill detail with audit data on success", async () => {
      const http = mockHttp();
      seedManagedSkill("lint-skill", {
        origin: "skillssh",
        slug: "acme/tools/lint",
        sourceRepo: "acme/tools",
      });
      // The real fetchSkillAudits runs its HTTP fetch; the audit service
      // response is keyed by skill slug.
      http.on("GET", "add-skill.vercel.sh/audit", {
        status: 200,
        body: {
          lint: {
            ath: {
              risk: "safe",
              score: 100,
              analyzedAt: "2025-06-01T00:00:00Z",
            },
            socket: {
              risk: "low",
              alerts: 1,
              analyzedAt: "2025-06-01T00:00:00Z",
            },
          },
        },
      });

      const result = await getSkill("lint-skill");

      // Should succeed
      expect("skill" in result).toBe(true);
      if (!("skill" in result)) {
        throw new Error("Expected skill response");
      }

      const detail = result.skill;
      expect(detail.origin).toBe("skillssh");
      expect(detail.id).toBe("lint-skill");

      // Verify audit data is attached
      if (detail.origin === "skillssh") {
        expect(detail.audit).toBeDefined();
        expect(detail.audit!.ath).toEqual({
          risk: "safe",
          score: 100,
          analyzedAt: "2025-06-01T00:00:00Z",
        });
        expect(detail.audit!.socket).toEqual({
          risk: "low",
          alerts: 1,
          analyzedAt: "2025-06-01T00:00:00Z",
        });
      }

      // Verify the real audit fetch targeted the install-meta source repo and
      // the registry slug's last segment.
      const auditCall = http.lastCall("GET");
      expect(auditCall).toBeDefined();
      expect(auditCall!.url).toContain("add-skill.vercel.sh/audit");
      expect(auditCall!.url).toContain("source=acme%2Ftools");
      expect(auditCall!.url).toContain("skills=lint");
    });

    test("returns detail without audit data when the audit fetch fails", async () => {
      const http = mockHttp();
      seedManagedSkill("my-tool", {
        origin: "skillssh",
        slug: "org/repo/my-tool",
        sourceRepo: "org/repo",
      });
      // The real fetchSkillAudits throws on a non-2xx; the handler treats
      // audit failure as non-fatal.
      http.on("GET", "add-skill.vercel.sh/audit", {
        status: 500,
      });

      const result = await getSkill("my-tool");

      // Should still succeed — audit failure is non-fatal
      expect("skill" in result).toBe(true);
      if (!("skill" in result)) {
        throw new Error("Expected skill response");
      }

      const detail = result.skill;
      expect(detail.origin).toBe("skillssh");
      expect(detail.id).toBe("my-tool");

      // Audit data should not be present
      if (detail.origin === "skillssh") {
        expect(detail.audit).toBeUndefined();
      }

      // The audit fetch was still attempted (and failed)
      expect(http.callCount("GET")).toBe(1);
    });

    test("attributes a plugin-resident skill to its owning plugin on the detail response", async () => {
      // GIVEN a skill shipped inside a real plugin directory (package.json
      // manifest + skills/<id>/SKILL.md), discovered by the real loader
      seedPluginWithSkill("caveman", "caveman");

      // WHEN we fetch its detail
      const result = await getSkill("caveman");

      // THEN it resolves to the cadet origin (plugin skills are mapped to
      // bundled/cadet for older clients) while preserving plugin attribution
      // on the owner descriptor the real loader attached
      expect("skill" in result).toBe(true);
      if (!("skill" in result)) {
        throw new Error("Expected skill response");
      }

      const detail = result.skill;
      expect(detail.origin).toBe("cadet");
      expect(detail.id).toBe("caveman");
      // AND the owner identifies the plugin so detail consumers can attribute it
      if (detail.origin === "cadet") {
        expect(detail.owner).toEqual({ kind: "plugin", id: "caveman" });
      }
    });
  });

  describe("getSkill — assistant-memory conversation lineage", () => {
    test("includes sourceConversationId when install-meta records it", async () => {
      // GIVEN a retrospective-authored skill whose real install-meta.json
      // carries lineage
      seedManagedSkill("triage-inbox", {
        origin: "custom",
        author: "assistant",
        sourceConversationId: "conv-123",
        installedAt: "2026-01-01T00:00:00Z",
      });

      const result = await getSkill("triage-inbox");

      expect("skill" in result).toBe(true);
      if (!("skill" in result)) {
        throw new Error("Expected skill response");
      }

      const detail = result.skill;
      expect(detail.origin).toBe("assistant-memory");
      if (detail.origin === "assistant-memory") {
        expect(detail.sourceConversationId).toBe("conv-123");
      }
    });

    test("omits sourceConversationId when install-meta has none", async () => {
      // GIVEN a retrospective-authored skill without recorded lineage
      seedManagedSkill("triage-inbox", {
        origin: "custom",
        author: "assistant",
        installedAt: "2026-01-01T00:00:00Z",
      });

      const result = await getSkill("triage-inbox");

      expect("skill" in result).toBe(true);
      if (!("skill" in result)) {
        throw new Error("Expected skill response");
      }

      const detail = result.skill;
      expect(detail.origin).toBe("assistant-memory");
      expect("sourceConversationId" in detail).toBe(false);
    });

    test("never exposes lineage on non-assistant-memory origins", async () => {
      // GIVEN a user-installed custom skill that (unexpectedly) carries a
      // sourceConversationId in install-meta
      seedManagedSkill("triage-inbox", {
        origin: "custom",
        sourceConversationId: "conv-123",
        installedAt: "2026-01-01T00:00:00Z",
      });

      const result = await getSkill("triage-inbox");

      expect("skill" in result).toBe(true);
      if (!("skill" in result)) {
        throw new Error("Expected skill response");
      }

      const detail = result.skill;
      expect(detail.origin).toBe("custom");
      expect("sourceConversationId" in detail).toBe(false);
    });
  });
});

describe("v2 skill refresh delegation in skill handlers", () => {
  const mockRefreshSkillCapabilityMemories = spyOn(
    refresh,
    "refreshSkillCapabilityMemories",
  ).mockImplementation(() => {});
  const mockClawhubUpdate = spyOn(clawhub, "clawhubUpdate");
  const remove = spyOn(cloud, "deleteCloudSkill").mockReturnValue({
    deleted: true,
  });
  function stubBundledCatalog() {
    return spyOn(skills, "loadSkillCatalog").mockReturnValue([
      {
        id: "bundled-skill",
        name: "bundled-skill",
        displayName: "Bundled Skill",
        description: "A bundled skill",
        directoryPath: "/tmp/test-bundled/bundled-skill",
        skillFilePath: "/tmp/test-bundled/bundled-skill/SKILL.md",
        source: "bundled" as const,
      },
    ]);
  }
  let catalog: ReturnType<typeof stubBundledCatalog>;
  beforeAll(() => {
    catalog = stubBundledCatalog();
  });
  afterAll(() => {
    mockRefreshSkillCapabilityMemories.mockRestore();
    mockClawhubUpdate.mockRestore();
    remove.mockRestore();
    catalog.mockRestore();
  });
  /** Seed `memory.v2.enabled` into the workspace config for real. */
  function seedMemoryV2(enabled: boolean): void {
    setConfig("memory", { v2: { enabled } });
  }

  /** The `memory.v2.enabled` value from the config a handler passed along. */
  function refreshCallV2Enabled(callIndex: number): boolean | undefined {
    return mockRefreshSkillCapabilityMemories.mock.calls[callIndex]?.[0]?.memory
      ?.v2?.enabled;
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  beforeEach(() => {
    seedMemoryV2(true);
    mockRefreshSkillCapabilityMemories.mockClear();
    mockClawhubUpdate.mockReset();
    mockClawhubUpdate.mockImplementation(async () => ({ success: true }));
  });

  test("enabled config → refresh helper invoked with live config", async () => {
    const result = await installSkill({ slug: "bundled-skill" });

    expect(result.success).toBe(true);
    expect(mockRefreshSkillCapabilityMemories).toHaveBeenCalledTimes(1);
    expect(refreshCallV2Enabled(0)).toBe(true);
  });

  test("config.memory.v2.enabled off → helper receives disabled config", async () => {
    seedMemoryV2(false);

    const result = await installSkill({ slug: "bundled-skill" });

    expect(result.success).toBe(true);
    expect(mockRefreshSkillCapabilityMemories).toHaveBeenCalledTimes(1);
    expect(refreshCallV2Enabled(0)).toBe(false);
  });

  test("uninstall delegates to refresh helper", async () => {
    const result = await uninstallSkill("cloud-skill");

    expect(result.success).toBe(true);
    expect(mockRefreshSkillCapabilityMemories).toHaveBeenCalledTimes(1);
    expect(refreshCallV2Enabled(0)).toBe(true);
  });

  test("successful update delegates to refresh helper with live config", async () => {
    const result = await updateSkill("some-skill");

    expect(result.success).toBe(true);
    expect(mockRefreshSkillCapabilityMemories).toHaveBeenCalledTimes(1);
    expect(refreshCallV2Enabled(0)).toBe(true);
  });

  test("failed update returns the error and does not refresh", async () => {
    mockClawhubUpdate.mockImplementation(async () => ({
      success: false,
      error: "update failed",
    }));

    const result = await updateSkill("some-skill");

    expect(result).toEqual({ success: false, error: "update failed" });
    expect(mockRefreshSkillCapabilityMemories).not.toHaveBeenCalled();
  });
});

describe("installSkill routing", () => {
  const originalWorkspace = process.env.CADET_WORKSPACE_DIR;
  let workspace: string;
  function stubInstallServices() {
    return {
      catalog: spyOn(skills, "loadSkillCatalog"),
      claw: spyOn(clawhub, "clawhubInstall"),
      external: spyOn(registry, "installExternalSkill"),
      cache: spyOn(catalogCache, "getCatalog").mockResolvedValue([]),
      refresh: spyOn(
        refresh,
        "refreshSkillCapabilityMemories",
      ).mockImplementation(() => {}),
      entry: spyOn(shared, "ensureSkillEntry"),
    };
  }
  let services: ReturnType<typeof stubInstallServices>;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "skill-routing-"));
    process.env.CADET_WORKSPACE_DIR = workspace;
    setConfig("memory", { v2: { enabled: false } });
    services = stubInstallServices();
    services.external.mockResolvedValue(undefined);
    services.claw.mockImplementation(async (slug, opts) => {
      const skillId = slug.split("/").pop()!;
      if (!opts?.projectRoot) {
        throw new Error("Expected a staging directory");
      }
      const skillDir = writeInstalledSkill(
        skillId,
        join(opts.projectRoot, "skills"),
      );
      return { success: true as const, skillId, skillDir };
    });
  });
  afterEach(() => {
    for (const stub of Object.values(services)) {
      stub.mockRestore();
    }
    if (originalWorkspace === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = originalWorkspace;
    }
    rmSync(workspace, { recursive: true, force: true });
  });
  function writeInstalledSkill(
    skillId: string,
    root = getWorkspaceSkillsDir(),
  ) {
    const skillDir = join(root, skillId);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: "${skillId}"\ndescription: "Installed test skill."\n---\n\nBody.\n`,
    );
    return skillDir;
  }
  test("install with origin: 'skillssh' and multi-segment slug routes to installExternalSkill", async () => {
    services.external.mockImplementation(async () => {
      writeInstalledSkill("react-best-practices");
    });

    const result = await installSkill({
      slug: "vercel-labs/agent-skills/react-best-practices",
      origin: "skillssh",
    });

    expect(result.success).toBe(true);
    expect(services.external).toHaveBeenCalledTimes(1);
    expect(services.external).toHaveBeenCalledWith(
      "vercel-labs",
      "agent-skills",
      "react-best-practices",
      true, // overwrite — handler default is true for HTTP API back-compat; CLI passes explicit false
      undefined, // ref
      undefined, // contactId
    );
    // Should not have called clawhub
    expect(services.claw).not.toHaveBeenCalled();
  });

  test("install without origin falls through to clawhub for simple slugs", async () => {
    const result = await installSkill({ slug: "some-clawhub-skill" });

    expect(result.success).toBe(true);
    expect(services.claw).toHaveBeenCalledTimes(1);
    expect(services.claw).toHaveBeenCalledWith("some-clawhub-skill", {
      contactId: undefined,
      projectRoot: expect.stringContaining(".install-staging"),
      version: undefined,
    });
    // Should not have called installExternalSkill
    expect(services.external).not.toHaveBeenCalled();
  });

  test("install with origin: 'clawhub' routes directly to clawhub without trying skills.sh", async () => {
    const result = await installSkill({ slug: "my-skill", origin: "clawhub" });

    expect(result.success).toBe(true);
    expect(services.claw).toHaveBeenCalledTimes(1);
    expect(services.external).not.toHaveBeenCalled();
  });

  test("clawhub install fails when the installed skill root is not discoverable", async () => {
    services.claw.mockResolvedValue({
      success: true,
      skillId: "missing-root-skill",
      skillDir: join(
        getWorkspaceSkillsDir(),
        ".install-staging",
        "project-0",
        "skills",
        "missing-root-skill",
      ),
    });

    const result = await installSkill({
      slug: "missing-root-skill",
      origin: "clawhub",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("missing SKILL.md");
    }
  });

  test("multi-segment slug without explicit origin auto-routes to skills.sh", async () => {
    services.external.mockImplementation(async () => {
      writeInstalledSkill("my-skill");
    });

    const result = await installSkill({ slug: "owner/repo/my-skill" });

    expect(result.success).toBe(true);
    expect(services.external).toHaveBeenCalledTimes(1);
    expect(services.external).toHaveBeenCalledWith(
      "owner",
      "repo",
      "my-skill",
      true, // overwrite — handler default is true for HTTP API back-compat; CLI passes explicit false
      undefined, // ref
      undefined, // contactId
    );
    expect(services.claw).not.toHaveBeenCalled();
  });

  test("multi-segment slug with origin: 'clawhub' skips skills.sh and routes to clawhub", async () => {
    // Even though the slug looks like skills.sh format, explicit origin: "clawhub"
    // should override the auto-detection and go to clawhub
    const result = await installSkill({
      slug: "owner/repo/my-skill",
      origin: "clawhub",
    });

    expect(result.success).toBe(true);
    expect(services.claw).toHaveBeenCalledTimes(1);
    expect(services.external).not.toHaveBeenCalled();
  });

  test("bundled skills are auto-enabled regardless of origin", async () => {
    services.catalog.mockReturnValue([
      {
        id: "bundled-skill",
        name: "bundled-skill",
        skillFilePath: "/tmp/test-bundled-skills/bundled-skill/SKILL.md",
        displayName: "Bundled Skill",
        description: "A bundled skill",
        source: "bundled",
        directoryPath: "/tmp/test-bundled-skills/bundled-skill",
      },
    ]);

    const result = await installSkill({
      slug: "bundled-skill",
      origin: "skillssh",
    });

    expect(result.success).toBe(true);
    // Should have auto-enabled via ensureSkillEntry, not called external install
    expect(services.external).not.toHaveBeenCalled();
    expect(services.claw).not.toHaveBeenCalled();
  });

  test("rejects bundled skills that do not support the host platform", async () => {
    const incompatiblePlatform =
      process.platform === "darwin" ? "windows" : "macos";
    services.catalog.mockReturnValue([
      {
        id: "platform-skill",
        name: "platform-skill",
        skillFilePath: "/tmp/test-bundled-skills/platform-skill/SKILL.md",
        displayName: "Cloud Skill",
        description: "A platform-specific skill",
        source: "bundled",
        directoryPath: "/tmp/test-bundled-skills/platform-skill",
        platforms: [incompatiblePlatform],
      },
    ]);

    const result = await installSkill({ slug: "platform-skill" });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("unavailable on this operating system");
    }
    expect(services.entry).not.toHaveBeenCalled();
  });

  test("skills.sh install failure propagates error", async () => {
    services.external.mockRejectedValue(new Error("Skill not found in repo"));

    const result = await installSkill({
      slug: "owner/repo/nonexistent-skill",
      origin: "skillssh",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("Skill not found in repo");
    }
  });
});

describe("skill file endpoints", () => {
  /**
   * Tests for `getSkillFiles` provider chain fallback — zero-leak.
   *
   * When a skill id isn't resolvable via `findSkillById` (i.e. not installed
   * locally, not bundled, not a cloud skill), `getSkillFiles` falls back to
   * the provider chain (cadet catalog → skills.sh → clawhub). Each provider
   * is tried in order until one returns data. When a skill IS resolved by
   * `findSkillById` but its on-disk directory is missing, `getSkillFiles`
   * returns a 404 without falling through to the provider chain so the
   * listing and detail responses agree on `isInstalled`.
   *
   * Coverage:
   *   - Uninstalled catalog skill: returns `{ skill: catalog/cadet/available, files }` with `content: null` for every entry.
   *   - Neither installed nor claimed by any provider: returns 404.
   *   - Installed skill: preserves the disk-read behavior with inline `content`.
   *   - `catalogSkillToSlim` mapping: `metadata.cadet["display-name"]` wins over `cs.name`.
   *   - skills.sh-shaped ID not in cadet catalog returns files from skills.sh provider.
   *   - clawhub-shaped ID not in cadet catalog returns files from clawhub provider.
   *   - ID that no provider canHandle returns 404.
   *   - Provider priority: cadet provider is tried before skills.sh/clawhub.
   *
   * Zero-leak: the REAL catalog loader resolves skills seeded into the
   * workspace skills dir, the REAL provider chain runs (cadet catalog +
   * GitHub-API choreography over the requests-mock transport; the clawhub CLI
   * subprocess spawned for real against a PATH-shimmed `npx` that records its
   * argv), and the REAL `catalogSkillToSlim` mapping is asserted instead of a
   * mock's echo. The former ghost-install test (resolver lists a skill whose
   * directory is missing) is gone: through the real loader a resolved
   * skill's directory always exists at resolution time — the handler's
   * `existsSync` branch is defense-in-depth for mid-request unmount races
   * that a deterministic test cannot reach.
   */

  // Real env: the real resolveCloudBaseUrl() reads config.cloud.baseUrl — point it
  // at a host mockHttp matches by path substring, so the cloud-facing
  // provider fetches flow through the real env → URL → fetch chain.
  setConfig("cloud", { baseUrl: "https://test-cloud.mycadet.ai" });

  // ---------------------------------------------------------------------------
  // clawhub CLI subprocess shim — real spawn, canned stdout
  // ---------------------------------------------------------------------------

  // clawhub-files drives the real `clawhub` CLI through `npx`. The shim is a
  // real executable earlier on PATH that records its argv and emits canned
  // JSON, so the spawn → stdout-parse contract runs for real.
  const shimDir = join(tmpdir(), "skill-files-npx-shim");
  const shimRecord = join(shimDir, "calls.log");
  const shimScript = [
    "#!/bin/sh",
    'if [ -n "${FAKE_NPX_RECORD:-}" ]; then',
    '  printf \'%s\\n\' "$*" >> "$FAKE_NPX_RECORD"',
    "fi",
    "printf '%s' \"${FAKE_NPX_RESPONSE:-}\"",
    "exit 0",
  ].join("\n");

  let originalPath: string | undefined;

  const clawhubCalls = (): string[] => {
    if (!existsSync(shimRecord)) {
      return [];
    }
    return readFileSync(shimRecord, "utf-8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
  };

  function installNpxShim(inspectResponse: unknown): void {
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(join(shimDir, "npx"), shimScript, { mode: 0o755 });
    process.env.FAKE_NPX_RESPONSE = JSON.stringify(inspectResponse ?? {});
    process.env.FAKE_NPX_RECORD = shimRecord;
    originalPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${process.env.PATH ?? ""}`;
  }

  // ---------------------------------------------------------------------------
  // Workspace skill seeding — the real loader resolves these
  // ---------------------------------------------------------------------------

  const seededSkillDirs: string[] = [];

  function seedWorkspaceSkill(
    id: string,
    files: Record<string, string | Buffer> = {},
  ): string {
    const dir = join(getWorkspaceSkillsDir(), id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${id}\ndescription: seeded test skill\n---\n# ${id}\n`,
    );
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(dir, relPath);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, content);
    }
    seededSkillDirs.push(dir);
    return dir;
  }

  // A catalog listing the given skills — served for the cloud catalog fetch
  // that warms the real cache (`getCatalog()` mirrors the list path running
  // first, exactly how production warms it before a fallback read).
  function catalogBody(entries: unknown[]): { skills: unknown[] } {
    return { skills: entries };
  }

  function catalogEntry(id: string, metadata?: unknown): unknown {
    return {
      id,
      name: id,
      description: `${id} catalog skill`,
      ...(metadata !== undefined ? { metadata } : {}),
    };
  }

  beforeEach(() => {
    invalidateCatalogCache();
    _resetFileProvidersForTest();
    installNpxShim({});
  });

  afterEach(() => {
    if (originalPath !== undefined) {
      process.env.PATH = originalPath;
      originalPath = undefined;
    }
    delete process.env.FAKE_NPX_RESPONSE;
    delete process.env.FAKE_NPX_RECORD;
    rmSync(shimDir, { recursive: true, force: true });
    for (const dir of seededSkillDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    seededSkillDirs.length = 0;
  });

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("getSkillFiles — provider chain fallback", () => {
    test("returns catalog skill with files (content: null) when skill is uninstalled but present in cadet catalog", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([
          catalogEntry("acme-seo", {
            cadet: { "display-name": "Acme SEO", category: "knowledge" },
          }),
        ]),
      });
      http.on("GET", "/v1/skills/acme-seo/files/", {
        status: 200,
        body: {
          files: [
            { path: "SKILL.md", name: "SKILL.md", size: 42 },
            { path: "assets/logo.png", name: "logo.png", size: 1024 },
          ],
        },
      });
      // Warm the real catalog cache the same way production does: the list
      // path runs before the fallback read.
      await getCatalog();

      const result = await getSkillFiles("acme-seo");

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }

      // The REAL catalogSkillToSlim mapping produced the slim response.
      expect(result.skill.id).toBe("acme-seo");
      expect(result.skill.name).toBe("Acme SEO");
      expect(result.skill.kind).toBe("catalog");
      expect(result.skill.origin).toBe("cadet");
      expect(result.skill.status).toBe("available");
      expect(result.skill.category).toBe("knowledge");
      expect(result.files).toHaveLength(2);
      for (const entry of result.files) {
        expect(entry.content).toBeNull();
      }
      // Files should be sorted by path via localeCompare
      expect(result.files.map((f) => f.path)).toEqual(
        [...result.files.map((f) => f.path)].sort((a, b) => a.localeCompare(b)),
      );
      expect(new Set(result.files.map((f) => f.path))).toEqual(
        new Set(["SKILL.md", "assets/logo.png"]),
      );
    });

    test("returns 404 when skill is neither installed nor claimed by any provider", async () => {
      // An invalid clawhub slug with fewer than three segments is claimable by
      // no provider: cadet needs the catalog cache, skills.sh needs ≥3 slash
      // segments, clawhub needs a valid slug.
      const result = await getSkillFiles("no such skill");

      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
    });

    test("returns 404 with 'files unavailable' when cadet provider claims the skill but listFiles returns null", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([catalogEntry("broken-skill")]),
      });
      http.on("GET", "/v1/skills/broken-skill/files/", {
        status: 404,
      });
      await getCatalog();

      const result = await getSkillFiles("broken-skill");

      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
      expect(result.error).toContain("broken-skill");
      expect(result.error).toContain("unavailable");
    });

    test("installed skill returns inline disk content (no provider fallback)", async () => {
      seedWorkspaceSkill("installed-skill", {
        "notes.txt": "Some notes about the skill.",
      });

      const result = await getSkillFiles("installed-skill");

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }

      expect(result.files).toHaveLength(2);
      const skillMd = result.files.find((f) => f.path === "SKILL.md");
      const notes = result.files.find((f) => f.path === "notes.txt");
      expect(skillMd).toBeDefined();
      expect(notes).toBeDefined();
      expect(skillMd!.content).toContain("# installed-skill");
      expect(notes!.content).toBe("Some notes about the skill.");

      // Sort-by-path behavior (localeCompare order) is preserved.
      expect(result.files.map((f) => f.path)).toEqual(
        [...result.files.map((f) => f.path)].sort((a, b) => a.localeCompare(b)),
      );
    });

    test("catalogSkillToSlim falls back to cs.name when metadata.cadet.display-name is absent", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([catalogEntry("plain-skill")]),
      });
      http.on("GET", "/v1/skills/plain-skill/files/", {
        status: 200,
        body: { files: [] },
      });
      await getCatalog();

      const result = await getSkillFiles("plain-skill");

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      // Real mapping: no display-name metadata → the raw catalog name wins,
      // and category falls back to "system".
      expect(result.skill.name).toBe("plain-skill");
      expect(result.skill.category).toBe("system");
      expect(result.skill.kind).toBe("catalog");
      expect(result.skill.origin).toBe("cadet");
      expect(result.skill.status).toBe("available");
    });

    test("catalogSkillToSlim prefers metadata.cadet.display-name over cs.name", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([
          catalogEntry("fancy-skill", {
            cadet: { "display-name": "Pretty Fancy Name" },
          }),
        ]),
      });
      http.on("GET", "/v1/skills/fancy-skill/files/", {
        status: 200,
        body: { files: [] },
      });
      await getCatalog();

      const result = await getSkillFiles("fancy-skill");

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.skill.name).toBe("Pretty Fancy Name");
    });

    test("skills.sh-shaped ID not in cadet catalog returns files from skills.sh provider", async () => {
      const http = mockHttp();
      // The real skills.sh chain: dir probe, then the recursive Contents API
      // listing of that directory (same URL — one registration serves both).
      http.on(
        "GET",
        "/repos/skillssh-owner/skillssh-repo/contents/skills/my-skill",
        {
          status: 200,
          body: [
            {
              name: "SKILL.md",
              path: "skills/my-skill/SKILL.md",
              type: "file",
            },
          ],
        },
      );

      const result = await getSkillFiles(
        "skillssh-owner/skillssh-repo/my-skill",
      );

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.skill.origin).toBe("skillssh");
      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe("SKILL.md");
      expect(result.files[0].content).toBeNull();
    });

    test("clawhub-shaped ID not in cadet catalog returns files from clawhub provider", async () => {
      // Re-install the shim with a canned inspect payload including a files list.
      installNpxShim({
        skill: {
          slug: "cool-tool",
          displayName: "Cool Tool",
          summary: "A clawhub skill",
        },
        owner: { handle: "someone" },
        stats: { stars: 5, installs: 10 },
        files: [
          { path: "SKILL.md", size: 200 },
          { path: "lib/utils.js", size: 500, contentType: "text/javascript" },
        ],
      });

      const result = await getSkillFiles("cool-tool");

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      // The REAL provider mapped the CLI's inspect output.
      expect(result.skill.origin).toBe("clawhub");
      expect(result.skill.name).toBe("Cool Tool");
      expect(result.files).toHaveLength(2);
      expect(result.files[0].content).toBeNull();
    });

    test("ID that no provider canHandle returns 404", async () => {
      const result = await getSkillFiles("no such skill anywhere");

      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
    });

    test("provider priority — cadet provider is tried before skills.sh and clawhub", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([
          catalogEntry("contested-skill", {
            cadet: { "display-name": "Cadet Contested" },
          }),
        ]),
      });
      http.on("GET", "/v1/skills/contested-skill/files/", {
        status: 200,
        body: {
          files: [{ path: "SKILL.md", name: "SKILL.md", size: 10 }],
        },
      });
      await getCatalog();

      const result = await getSkillFiles("contested-skill");

      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      // Cadet provider should have been used
      expect(result.skill.origin).toBe("cadet");
      expect(result.skill.name).toBe("Cadet Contested");
      // The chain stops on the first match: the clawhub CLI never spawned even
      // though its canHandle claims every valid slug.
      expect(clawhubCalls()).toEqual([]);
    });
  });

  describe("getSkillFileContent — installed skill", () => {
    test("returns text file content for a valid path", async () => {
      seedWorkspaceSkill("my-skill");

      const result = await getSkillFileContent("my-skill", "SKILL.md");
      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.path).toBe("SKILL.md");
      expect(result.name).toBe("SKILL.md");
      expect(result.isBinary).toBe(false);
      expect(result.content).toContain("# my-skill");
    });

    test("returns content=null for binary files", async () => {
      seedWorkspaceSkill("my-skill", {
        "img.png": Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ]),
      });

      const result = await getSkillFileContent("my-skill", "img.png");
      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.isBinary).toBe(true);
      expect(result.content).toBeNull();
      expect(result.name).toBe("img.png");
    });

    test("rejects traversal paths with 400 Invalid path", async () => {
      seedWorkspaceSkill("my-skill");

      for (const bad of ["../secrets", "..", "/etc/passwd", "./../escape"]) {
        const result = await getSkillFileContent("my-skill", bad);
        expect("error" in result).toBe(true);
        if (!("error" in result)) {
          continue;
        }
        expect(result.status).toBe(400);
        expect(result.error).toBe("Invalid path");
      }
    });

    test("rejects paths containing null bytes with 400", async () => {
      seedWorkspaceSkill("my-skill");

      const result = await getSkillFileContent("my-skill", "SKILL.md\0.png");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(400);
    });

    test("returns 404 for a missing file inside an installed skill", async () => {
      seedWorkspaceSkill("my-skill");

      const result = await getSkillFileContent("my-skill", "ghost.txt");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
      expect(result.error).toBe("File not found");
    });
  });

  // ---------------------------------------------------------------------------
  // Provider chain fallback — uninstalled skill content (real providers over
  // the mocked HTTP transport)
  // ---------------------------------------------------------------------------

  describe("getSkillFileContent — uninstalled skill (provider chain)", () => {
    test("cadet provider returns the cloud content payload", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([catalogEntry("remote-skill")]),
      });
      http.on("GET", "/v1/skills/remote-skill/files/content/", {
        status: 200,
        body: {
          path: "SKILL.md",
          name: "SKILL.md",
          size: 14,
          mime_type: "text/markdown",
          is_binary: false,
          content: "# hello world\n",
        },
      });
      // Warm the real catalog cache the same way production does: the list
      // path runs before the content read.
      await getCatalog();

      const result = await getSkillFileContent("remote-skill", "SKILL.md");
      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.path).toBe("SKILL.md");
      expect(result.name).toBe("SKILL.md");
      expect(result.mimeType).toBe("text/markdown");
      expect(result.isBinary).toBe(false);
      expect(result.content).toBe("# hello world\n");
      // The content fetch carried the sanitized path as its query.
      expect(http.lastCall("GET")?.url).toContain(
        "/v1/skills/remote-skill/files/content/?path=SKILL.md",
      );
    });

    test("returns 404 when the clawhub CLI yields no content for a claimed slug", async () => {
      // The real clawhub canHandle claims every valid slug; with an empty
      // inspect payload the claimed read yields "File not found" (claimed but
      // file absent), not "Skill not found".
      const result = await getSkillFileContent("ghost-skill", "SKILL.md");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
      expect(result.error).toBe("File not found");
    });

    test("skills.sh content fallback walks the GitHub API chain", async () => {
      const http = mockHttp();
      // 1. Dir probe (registered first — the entry URL contains this path).
      http.on(
        "GET",
        "/repos/skillssh-owner/skillssh-repo/contents/skills/my-skill",
        {
          status: 200,
          body: [],
        },
      );
      // 2. Contents entry for the requested file (registered second — newest
      //    match wins, and this URL embeds the probe path).
      http.on(
        "GET",
        "/repos/skillssh-owner/skillssh-repo/contents/skills/my-skill/SKILL.md",
        {
          status: 200,
          body: {
            name: "SKILL.md",
            type: "file",
            size: 20,
            download_url:
              "https://raw.githubusercontent.test/skillssh-owner/skillssh-repo/HEAD/skills/my-skill/SKILL.md",
          },
        },
      );
      // 3. Raw content fetch (string body passes through verbatim).
      http.on("GET", "raw.githubusercontent.test", {
        status: 200,
        body: "# skillssh content\n",
      });

      const result = await getSkillFileContent(
        "skillssh-owner/skillssh-repo/my-skill",
        "SKILL.md",
      );
      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.content).toBe("# skillssh content\n");
      expect(result.path).toBe("SKILL.md");
      expect(result.isBinary).toBe(false);
    });

    test("clawhub content fallback parses the CLI subprocess output", async () => {
      // Re-install the shim with a canned inspect payload: the real
      // clawhub-files code spawns it, parses stdout, and returns the content.
      installNpxShim({ skillMdContent: "# clawhub content yo\n" });

      const result = await getSkillFileContent("cool-tool", "SKILL.md");
      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.content).toBe("# clawhub content yo\n");
      expect(result.path).toBe("SKILL.md");
      // The real CLI argv reached the shim.
      expect(clawhubCalls().some((argv) => argv.includes("inspect"))).toBe(
        true,
      );
    });

    test("returns 'File not found' when the cadet provider claims the skill but the file is missing", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([catalogEntry("known-skill")]),
      });
      http.on("GET", "/v1/skills/known-skill/files/content/", {
        status: 404,
      });
      await getCatalog();

      const result = await getSkillFileContent(
        "known-skill",
        "nonexistent.txt",
      );
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
      expect(result.error).toBe("File not found");
    });

    test("stop-on-first-match: clawhub is not consulted when cadet claims the skill", async () => {
      const http = mockHttp();
      http.on("GET", "/v1/skills/", {
        status: 200,
        body: catalogBody([catalogEntry("simple-slug")]),
      });
      http.on("GET", "/v1/skills/simple-slug/files/content/", {
        status: 404,
      });
      await getCatalog();

      const result = await getSkillFileContent("simple-slug", "SKILL.md");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.error).toBe("File not found");
      // The clawhub CLI never spawned — the cadet claim short-circuits the chain.
      expect(clawhubCalls()).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // Skill not found anywhere
  // ---------------------------------------------------------------------------

  describe("getSkillFileContent — skill not found", () => {
    test("returns 404 when no provider canHandle the id", async () => {
      // The real canHandle gates: cadet needs the id in the catalog cache,
      // skills.sh needs ≥3 slash segments, clawhub needs a valid slug. An id
      // failing all three (space → invalid slug) is claimed by nothing.
      const result = await getSkillFileContent("no such skill", "SKILL.md");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(404);
      expect(result.error).toBe("Skill not found");
    });
  });

  // ---------------------------------------------------------------------------
  // Hidden / SKIP_DIRS path rejection (real sanitizer, no inline copy)
  // ---------------------------------------------------------------------------

  describe("getSkillFileContent — hidden / SKIP_DIRS rejection", () => {
    test("rejects dotfile reads from an installed skill with 400 Invalid path", async () => {
      seedWorkspaceSkill("leaky-skill", { ".env": "SECRET=abc\n" });

      const result = await getSkillFileContent("leaky-skill", ".env");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(400);
      expect(result.error).toBe("Invalid path");
    });

    test("rejects dotfile reads for an uninstalled skill before any provider read", async () => {
      const result = await getSkillFileContent("catalog-leaky", ".env");
      expect("error" in result).toBe(true);
      if (!("error" in result)) {
        return;
      }
      expect(result.status).toBe(400);
      expect(result.error).toBe("Invalid path");
      // The hidden-segment check must run before the provider chain — the
      // clawhub CLI (the only provider whose canHandle accepts this id) never
      // spawned.
      expect(clawhubCalls()).toEqual([]);
    });

    test("rejects paths whose parent directory is a dotfile segment", async () => {
      seedWorkspaceSkill("my-skill");

      for (const bad of [".git/config", "docs/.hidden/file.md"]) {
        const result = await getSkillFileContent("my-skill", bad);
        expect("error" in result).toBe(true);
        if (!("error" in result)) {
          continue;
        }
        expect(result.status).toBe(400);
        expect(result.error).toBe("Invalid path");
      }
    });

    test("rejects paths inside SKIP_DIRS segments with 400 Invalid path", async () => {
      seedWorkspaceSkill("my-skill");

      for (const bad of [
        "node_modules/foo/index.js",
        "__pycache__/cached.pyc",
        "nested/node_modules/mod/index.js",
      ]) {
        const result = await getSkillFileContent("my-skill", bad);
        expect("error" in result).toBe(true);
        if (!("error" in result)) {
          continue;
        }
        expect(result.status).toBe(400);
        expect(result.error).toBe("Invalid path");
      }
    });

    test("regular SKILL.md still reads successfully (sanity)", async () => {
      seedWorkspaceSkill("healthy-skill");

      const result = await getSkillFileContent("healthy-skill", "SKILL.md");
      expect("error" in result).toBe(false);
      if ("error" in result) {
        return;
      }
      expect(result.content).toContain("# healthy-skill");
      expect(result.name).toBe("SKILL.md");
    });
  });
});

describe("listSkills metadata", () => {
  let dir: string;
  let restoreCatalog: () => void;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "skill-meta-"));
    mockInstallMeta = null;
    const summaries = spyOn(skills, "loadSkillCatalog").mockImplementation(
      () => mockSummaries,
    );
    const catalog = spyOn(
      catalogCache,
      "getCachedCatalogSync",
    ).mockImplementation(() => mockCachedCatalog);
    restoreCatalog = () => {
      summaries.mockRestore();
      catalog.mockRestore();
    };
  });
  afterEach(() => {
    restoreCatalog();
    rmSync(dir, { recursive: true, force: true });
  });
  function listWithMeta() {
    if (mockInstallMeta) {
      writeFileSync(
        join(dir, "install-meta.json"),
        JSON.stringify(mockInstallMeta),
      );
    }
    return listSkills();
  }

  let mockSummaries: SkillSummary[] = [];
  let mockCachedCatalog: CatalogSkill[] = [];
  let mockInstallMeta:
    | (Omit<SkillInstallMeta, "origin"> & { origin: string })
    | null = null;

  function makeSummary(overrides: Partial<SkillSummary>): SkillSummary {
    const directoryPath = overrides.directoryPath ?? dir;
    return {
      id: overrides.id ?? "summary-id",
      name: overrides.id ?? "summary-id",
      displayName: overrides.displayName ?? "Summary",
      description: "",
      directoryPath,
      skillFilePath: join(directoryPath, "SKILL.md"),
      source: overrides.source ?? "bundled",
      bundled: overrides.source === "bundled",
      category: overrides.category,
    };
  }

  function makeCatalogSkill(id: string, category: string): CatalogSkill {
    return {
      id,
      name: id,
      description: "",
      metadata: { cadet: { category } },
    };
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("listSkills — category precedence", () => {
    test("catalog category wins over frontmatter category", () => {
      mockSummaries = [makeSummary({ id: "gmail", category: "messaging" })];
      mockCachedCatalog = [makeCatalogSkill("gmail", "email")];

      const [skill] = listWithMeta();
      expect(skill.category).toBe("email");
    });

    test("frontmatter category used when skill is not in the catalog", () => {
      mockSummaries = [
        makeSummary({ id: "schedule", category: "productivity" }),
      ];
      mockCachedCatalog = [];

      const [skill] = listWithMeta();
      expect(skill.category).toBe("productivity");
    });

    test("falls back to system when neither catalog nor frontmatter declare a category", () => {
      mockSummaries = [makeSummary({ id: "mystery" })];
      mockCachedCatalog = [];

      const [skill] = listWithMeta();
      expect(skill.category).toBe("system");
    });
  });

  describe("listSkills — origin derivation", () => {
    test("catalog-installed skill authored by the assistant reports the assistant-memory origin", () => {
      mockSummaries = [makeSummary({ id: "retro-note", source: "workspace" })];
      mockCachedCatalog = [];
      mockInstallMeta = {
        origin: "custom",
        installedAt: "2026-01-01T00:00:00.000Z",
        author: "assistant",
      };

      const [skill] = listWithMeta();
      expect(skill.origin).toBe("assistant-memory");
      // Stays an installed skill so it remains deletable.
      expect(skill.kind).toBe("installed");
    });

    test("workspace skill without an assistant author keeps its custom origin", () => {
      mockSummaries = [makeSummary({ id: "hand-rolled", source: "workspace" })];
      mockCachedCatalog = [];
      mockInstallMeta = {
        origin: "custom",
        installedAt: "2026-01-01T00:00:00.000Z",
      };

      const [skill] = listWithMeta();
      expect(skill.origin).toBe("custom");
      expect(skill.kind).toBe("installed");
    });

    // An install-meta.json origin outside the known set degrades to "custom", and
    // every listSkills() entry is a defined response.
    test("workspace skill with an unknown origin degrades to custom, never undefined", () => {
      mockSummaries = [
        makeSummary({ id: "weird-origin", source: "workspace" }),
      ];
      mockCachedCatalog = [];
      mockInstallMeta = {
        origin: "some-unhandled-origin",
        installedAt: "2026-01-01T00:00:00.000Z",
      };

      const skills = listWithMeta();
      expect(skills.every((s) => s !== undefined)).toBe(true);
      expect(skills[0].origin).toBe("custom");
    });
  });
});
