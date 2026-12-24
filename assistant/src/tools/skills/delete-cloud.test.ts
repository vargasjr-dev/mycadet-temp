import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import {
  _resetSkillMdMtimeStateForTests,
  maybeRefreshSkillCapabilityMemoriesFromMtime,
} from "../../daemon/skill-memory-refresh.js";
import type { ToolContext } from "../types.js";
import { executeDeleteCloudSkill } from "./delete-cloud.js";

const TEST_DIR = process.env.CADET_WORKSPACE_DIR!;

function makeContext(): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "test-conversation",
    trustClass: "guardian",
  };
}

function createSkill(id: string): void {
  const skillDir = join(TEST_DIR, "skills", id);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    '---\nname: "Test"\ndescription: "Test"\n---\n\nBody.\n',
  );
}

beforeEach(() => {
  mkdirSync(join(TEST_DIR, "skills"), { recursive: true });
  _resetSkillMdMtimeStateForTests();
});

afterEach(() => {
  rmSync(join(TEST_DIR, "skills"), { recursive: true, force: true });
});

describe("delete_cloud_skill tool", () => {
  test("keeps legacy index control as a deprecated no-op schema field", () => {
    const tools = JSON.parse(
      readFileSync(
        join(
          import.meta.dirname,
          "../../config/bundled-skills/skill-management/TOOLS.json",
        ),
        "utf-8",
      ),
    );
    const deleteTool = tools.tools.find(
      (tool: { name: string }) => tool.name === "delete_cloud_skill",
    );

    expect(deleteTool).toBeDefined();
    expect(deleteTool.input_schema.properties.remove_from_index).toEqual({
      type: "boolean",
      description:
        "Deprecated no-op compatibility field. Skill deletion does not edit SKILLS.md.",
    });
  });

  test("deletes existing skill without modifying the legacy index", async () => {
    createSkill("doomed");
    createSkill("survivor");
    const indexPath = join(TEST_DIR, "skills", "SKILLS.md");
    const staleIndex = "- doomed\n- survivor\n";
    writeFileSync(indexPath, staleIndex);

    const result = await executeDeleteCloudSkill(
      {
        skill_id: "doomed",
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.deleted).toBe(true);
    expect(parsed.skill_id).toBe("doomed");
    expect(parsed).not.toHaveProperty("index_updated");

    expect(existsSync(join(TEST_DIR, "skills", "doomed"))).toBe(false);

    expect(existsSync(indexPath)).toBe(true);
    expect(readFileSync(indexPath, "utf-8")).toBe(staleIndex);
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
  });

  test("accepts legacy remove_from_index input without returning index metadata", async () => {
    createSkill("legacy-delete");

    const result = await executeDeleteCloudSkill(
      {
        skill_id: "legacy-delete",
        remove_from_index: true,
      },
      makeContext(),
    );

    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.deleted).toBe(true);
    expect(parsed).not.toHaveProperty("index_updated");
    expect(existsSync(join(TEST_DIR, "skills", "legacy-delete"))).toBe(false);
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(false);
  });

  test("returns error for non-existent skill", async () => {
    const result = await executeDeleteCloudSkill(
      {
        skill_id: "ghost",
      },
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("not found");
    expect(maybeRefreshSkillCapabilityMemoriesFromMtime()).toBe(true);
  });

  test("rejects missing skill_id", async () => {
    const result = await executeDeleteCloudSkill({}, makeContext());
    expect(result.isError).toBe(true);
    expect(result.content).toContain("skill_id is required");
  });

  test("rejects invalid skill_id", async () => {
    const result = await executeDeleteCloudSkill(
      {
        skill_id: "../escape",
      },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("traversal");
  });
});

beforeEach(() => {
  setConfig("skills", { allowBundled: [] });
  setConfig("memory", { v2: { enabled: false }, v3: { live: false } });
  mockHttp().on(/skills/, { skills: [] });
});
