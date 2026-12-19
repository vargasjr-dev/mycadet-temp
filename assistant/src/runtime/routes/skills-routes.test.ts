/**
 * Tests for the `getSkillHistory` route's current-resource boundary.
 *
 * The service layer reads retained git history, which outlives the skill it
 * describes: a deleted skill's commits stay in the workspace repository
 * forever. The route is therefore the only place that can decide whether an id
 * still names something, and it must reach the same answer as the sibling file
 * routes rather than serving history for a resource the rest of the API
 * reports as gone.
 *
 * Both collaborators are mocked, because what is under test is the ordering
 * between them: the existence check has to gate the history read, not run
 * alongside it.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import * as skills from "../../daemon/handlers/skills.js";
import * as history from "../../skills/skill-history.js";
import { ROUTES } from "./skills-routes.js";

const handler = ROUTES.find(
  (r) => r.operationId === "getSkillHistory",
)!.handler;

beforeEach(() => {
  spyOn(skills, "skillExistsLocally").mockReturnValue(true);
  spyOn(history, "getSkillHistory").mockImplementation(async (skillId) => ({
    skillId,
    revisions: [
      { id: "abc1234", changedAt: "", files: ["SKILL.md"], diff: "" },
    ],
    truncatedByCompaction: false,
  }));
});
afterEach(() => mock.restore());

describe("getSkillHistory route", () => {
  test("returns history for a skill that currently exists", async () => {
    const result = z.looseObject({ revisions: z.array(z.unknown()) }).parse(
      await handler({
        pathParams: { id: "release-triage" },
      }),
    );

    expect(result.revisions).toHaveLength(1);
    expect(history.getSkillHistory).toHaveBeenCalledTimes(1);
  });

  test("404s for a deleted skill whose commits are still in the repository", async () => {
    // The skill is gone from the resolver, but git would still answer.
    spyOn(skills, "skillExistsLocally").mockReturnValue(false);

    await expect(
      handler({ pathParams: { id: "release-triage" } }),
    ).rejects.toThrow(/not found/i);
  });

  test("does not read history at all when the skill is gone", async () => {
    spyOn(skills, "skillExistsLocally").mockReturnValue(false);

    await Promise.resolve(
      handler({ pathParams: { id: "release-triage" } }),
    ).catch(() => {});

    // Ordering is the point: a check that ran after the read would still
    // reject, but would have spent the git traversal to do it.
    expect(history.getSkillHistory).not.toHaveBeenCalled();
  });

  test("rejects a malformed id as the caller's error, not a server fault", async () => {
    spyOn(history, "getSkillHistory").mockImplementation(() => {
      throw new Error("Invalid skill id: contains a path separator");
    });

    await expect(handler({ pathParams: { id: "bad" } })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  test("surfaces an unexpected service failure as a server error", async () => {
    spyOn(history, "getSkillHistory").mockImplementation(() => {
      throw new Error("git exploded");
    });

    await expect(handler({ pathParams: { id: "ok" } })).rejects.toMatchObject({
      statusCode: 500,
    });
  });
});
