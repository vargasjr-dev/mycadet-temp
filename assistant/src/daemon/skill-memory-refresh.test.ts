import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { useSuiteEnv } from "../__tests__/helpers/test-env.js";
import { mockHttp } from "../__tests__/requests-mock.js";

const WORKSPACE_DIR = mkdtempSync(join(tmpdir(), "skill-md-mtime-refresh-"));
useSuiteEnv("CADET_WORKSPACE_DIR", WORKSPACE_DIR);

const {
  _resetSkillMdMtimeStateForTests,
  maybeRefreshSkillCapabilityMemoriesFromMtime,
  refreshSkillCapabilityMemories,
  startWorkspaceSkillMdMtimePoll,
  stopWorkspaceSkillMdMtimePoll,
} = await import("./skill-memory-refresh.js");

const SKILLS_DIR = join(WORKSPACE_DIR, "skills");

function writeSkill(id: string): string {
  const dir = join(SKILLS_DIR, id);
  mkdirSync(dir, { recursive: true });
  const skillMd = join(dir, "SKILL.md");
  writeFileSync(skillMd, `---\nname: ${id}\ndescription: ${id}\n---\nbody\n`);
  return skillMd;
}

describe("maybeRefreshSkillCapabilityMemoriesFromMtime", () => {
  beforeEach(() => {
    rmSync(SKILLS_DIR, { recursive: true, force: true });
    mkdirSync(SKILLS_DIR, { recursive: true });
    _resetSkillMdMtimeStateForTests();
  });

  afterEach(() => {
    _resetSkillMdMtimeStateForTests();
  });

  test("first call reseeds, a second call with unchanged SKILL.md does not", () => {
    writeSkill("alpha");
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);

    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
  });

  test("explicit refresh remembers the signature so the next poll is a no-op", () => {
    writeSkill("alpha");
    refreshSkillCapabilityMemories();
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
  });

  test("SKILL.md mtime change reseeds", () => {
    const skillMd = writeSkill("alpha");
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);

    const later = new Date(Date.now() + 5_000);
    utimesSync(skillMd, later, later);
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);
  });

  test("TOOLS.json change without a SKILL.md mtime change does not reseed", () => {
    writeSkill("alpha");
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);

    writeFileSync(
      join(SKILLS_DIR, "alpha", "TOOLS.json"),
      JSON.stringify({ version: 1, tools: [] }),
    );
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
  });

  test("adding or removing a skill directory reseeds", () => {
    writeSkill("alpha");
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);

    writeSkill("bravo");
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);

    rmSync(join(SKILLS_DIR, "bravo"), { recursive: true, force: true });
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);
  });

  test("startWorkspaceSkillMdMtimePoll runs once immediately and is idempotent", () => {
    writeSkill("alpha");
    startWorkspaceSkillMdMtimePoll();
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
    startWorkspaceSkillMdMtimePoll();
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
    stopWorkspaceSkillMdMtimePoll();
  });
});

beforeEach(() => {
  setConfig("skills", { allowBundled: [] });
  setConfig("memory", { v2: { enabled: false }, v3: { live: false } });
  mockHttp().on(/skills/, { skills: [] });
});
