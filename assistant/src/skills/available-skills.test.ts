/**
 * Tests for `skills/available-skills.ts` — the plugin-facing skill read API.
 * Covers the host-side composition: catalog load + install-state resolution
 * (real `resolveSkillStates`) + install-meta folding,
 * and the remote-catalog projection.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import * as skills from "../config/skills.js";
import { listCatalogSkills, listInstalledSkills } from "./available-skills.js";
import { invalidateCatalogCache } from "./catalog-cache.js";
import { getRepoSkillsDir, readLocalCatalog } from "./catalog-install.js";
import {
  SKILL_PLATFORM_VALUES,
  skillPlatformForNodePlatform,
} from "./cloud-compatibility.js";
import { getCloudSkillDir } from "./cloud-store.js";
import { type SkillInstallMeta, writeInstallMeta } from "./install-meta.js";

const dirs: string[] = [];
function install(id: string, platform?: string) {
  const dir = getCloudSkillDir(id);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  writeFileSync(
    join(dir, "SKILL.md"),
    [
      "---",
      "name: " + id,
      "description: Example skill",
      "metadata:",
      "  cadet:",
      "    display-name: Example Skill",
      "    activation-hints: [hint-a]",
      "    avoid-when: [avoid-a]",
      ...(platform ? ["    platforms: [" + platform + "]"] : []),
      "---",
      "Example",
    ].join(String.fromCharCode(10)),
  );
}
let remoteFixture: unknown[] = [];
let offline = false;
beforeEach(() => {
  invalidateCatalogCache();
  setConfig("skills", { entries: {}, allowBundled: null });
  offline = false;
  remoteFixture = [];
  mockHttp().on("/v1/skills/", () =>
    offline ? new Response(null, { status: 503 }) : { skills: remoteFixture },
  );
});
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  invalidateCatalogCache();
});
describe("listInstalledSkills", () => {
  test("reads metadata from workspace files and resolves enablement", async () => {
    install("workspace-on");
    install("workspace-off");
    setConfig("skills", {
      entries: { "workspace-off": { enabled: false } },
      allowBundled: null,
    });
    const entries = await listInstalledSkills();
    expect(entries.find((e) => e.id === "workspace-on")).toMatchObject({
      displayName: "Example Skill",
      description: "Example skill",
      activationHints: ["hint-a"],
      avoidWhen: ["avoid-a"],
      installed: true,
      source: "workspace",
      state: "enabled",
    });
    expect(entries.find((e) => e.id === "workspace-off")?.state).toBe(
      "disabled",
    );
  });
  test("reports host-incompatible skills as unavailable", async () => {
    const platform = skillPlatformForNodePlatform(process.platform)!;
    install("compatible", platform);
    install("incompatible", SKILL_PLATFORM_VALUES.find((p) => p !== platform)!);
    const entries = await listInstalledSkills();
    expect(entries.find((e) => e.id === "compatible")?.state).toBe("enabled");
    expect(entries.find((e) => e.id === "incompatible")?.state).toBe(
      "unavailable",
    );
  });
  let fixture: ReturnType<typeof withBundledFixtures> | undefined;
  afterEach(() => {
    fixture?.mockRestore();
    fixture = undefined;
  });
  function withBundledFixtures() {
    const catalog = skills.loadSkillCatalog();
    return spyOn(skills, "loadSkillCatalog").mockReturnValue([
      ...catalog,
      ...["fixture-on", "fixture-off"].map((id) => ({
        id,
        name: id,
        displayName: id,
        description: "Test bundled skill",
        directoryPath: "/fixtures/" + id,
        skillFilePath: "/fixtures/" + id + "/SKILL.md",
        source: "bundled" as const,
        bundled: true,
      })),
    ]);
  }
  test("reports excluded bundled skills as unavailable", async () => {
    fixture = withBundledFixtures();
    setConfig("skills", { entries: {}, allowBundled: ["fixture-on"] });
    const entries = await listInstalledSkills();
    expect(entries.find((e) => e.id === "fixture-on")?.state).toBe("enabled");
    expect(entries.find((e) => e.id === "fixture-off")?.state).toBe(
      "unavailable",
    );
  });
  test("folds install-meta for user-installed sources only", async () => {
    const meta: SkillInstallMeta = {
      origin: "cadet",
      installedAt: "2026-01-01T00:00:00Z",
      author: "assistant",
      lastUsedAt: "2026-02-01",
    };
    install("workspace-skill");
    install("untagged-workspace-skill");
    const dir = getCloudSkillDir("workspace-skill");
    mkdirSync(dir, { recursive: true });
    writeInstallMeta(dir, meta);
    fixture = withBundledFixtures();

    const entries = await listInstalledSkills();
    const byId = new Map(entries.map((e) => [e.id, e]));

    expect(byId.get("workspace-skill")!.installMeta).toEqual(meta);
    // Read but absent on disk → null.
    expect(byId.get("untagged-workspace-skill")!.installMeta).toBeNull();
    // Never read for sources that don't carry install-meta.
    expect(byId.get("fixture-on")!.installMeta).toBeUndefined();
  });
});

describe("listCatalogSkills", () => {
  test("projects cadet metadata with name fallback", async () => {
    remoteFixture = [
      {
        id: "rich-skill",
        name: "rich-skill",
        description: "Remote skill with metadata",
        metadata: {
          cadet: {
            "display-name": "Rich Skill",
            "activation-hints": ["when remote"],
            "avoid-when": ["when local"],
          },
        },
      },
      {
        id: "bare-skill",
        name: "bare-skill",
        description: "Remote skill without metadata",
      },
      {
        id: "gated-skill",
        name: "gated-skill",
        description: "Remote skill behind a disabled flag",
        metadata: { cadet: { "feature-flag": "off-flag" } },
      },
    ];

    const entries = await listCatalogSkills();

    expect(
      entries.filter((e) =>
        ["rich-skill", "bare-skill", "gated-skill"].includes(e.id),
      ),
    ).toEqual([
      {
        id: "rich-skill",
        displayName: "Rich Skill",
        description: "Remote skill with metadata",
        activationHints: ["when remote"],
        avoidWhen: ["when local"],
        installed: false,
        source: "workspace",
        state: "available",
      },
      {
        id: "bare-skill",
        displayName: "bare-skill",
        description: "Remote skill without metadata",
        activationHints: undefined,
        avoidWhen: undefined,
        installed: false,
        source: "workspace",
        state: "available",
      },
      {
        id: "gated-skill",
        displayName: "gated-skill",
        description: "Remote skill behind a disabled flag",
        activationHints: undefined,
        avoidWhen: undefined,
        installed: false,
        source: "workspace",
        state: "available",
      },
    ]);
  });

  test("reports host-incompatible catalog skills as unavailable", async () => {
    const currentPlatform = skillPlatformForNodePlatform(process.platform)!;
    const incompatiblePlatform = SKILL_PLATFORM_VALUES.find(
      (platform) => platform !== currentPlatform,
    )!;
    remoteFixture = [
      {
        id: "incompatible",
        name: "incompatible",
        description: "Only works elsewhere",
        platforms: [incompatiblePlatform],
        metadata: { cadet: { platforms: [incompatiblePlatform] } },
      },
    ];

    expect(
      (await listCatalogSkills()).filter((e) => e.id === "incompatible"),
    ).toEqual([
      {
        id: "incompatible",
        displayName: "incompatible",
        description: "Only works elsewhere",
        activationHints: undefined,
        avoidWhen: undefined,
        platforms: [incompatiblePlatform],
        installed: false,
        source: "workspace",
        state: "unavailable",
      },
    ]);
  });

  for (const failure of [true, false]) {
    test(
      "preserves the local catalog on " +
        (failure ? "network failure" : "empty response"),
      async () => {
        offline = failure;
        const root = getRepoSkillsDir();
        expect((await listCatalogSkills()).map((e) => e.id)).toEqual(
          root ? readLocalCatalog(root).map((e) => e.id) : [],
        );
      },
    );
  }
});
