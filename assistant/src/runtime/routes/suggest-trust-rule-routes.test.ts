/**
 * Unit tests for the suggest_trust_rule IPC route handler.
 *
 * Covers:
 * - Happy path: provider returns tool_use block → correct SuggestTrustRuleResponse
 * - No provider: getConfiguredProvider returns null → throws
 * - No tool block: provider returns non-tool response → throws
 * - directoryScopeOptions is optional: passes through correctly when absent
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

// ---------------------------------------------------------------------------
import {
  textRequest,
  useAnthropicRequests,
} from "../../__tests__/helpers/anthropic-requests.js";
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
const serve = useAnthropicRequests("trustRuleSuggestion");
const requests: Array<ReturnType<typeof textRequest.parse>> = [];
const suggestion = {
  type: "tool_use",
  id: "tu_1",
  name: "suggest_trust_rule",
  input: {
    pattern: "rm -rf *",
    risk: "high",
    scope: "/workspace/myproject/*",
    description: "Any recursive removal",
  },
};

// ---------------------------------------------------------------------------
import { BadRequestError } from "./errors.js";
import { ROUTES } from "./suggest-trust-rule-routes.js";

const suggestTrustRuleRoute = ROUTES[0];

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

const baseScopeOptions = [
  { pattern: "rm -rf ./dist", label: "exact match" },
  { pattern: "rm -rf *", label: "any recursive removal" },
  { pattern: "rm **", label: "any rm invocation" },
];

const baseDirectoryScopeOptions = [
  { scope: "/workspace/myproject/dist", label: "exact directory" },
  { scope: "/workspace/myproject/*", label: "project files" },
  { scope: "everywhere", label: "everywhere" },
];

const baseRequest = {
  tool: "bash",
  command: "rm -rf ./dist",
  riskAssessment: {
    risk: "high",
    reasoning: "destructive",
    reasonDescription: "destructive recursive deletion",
  },
  scopeOptions: baseScopeOptions,
  directoryScopeOptions: baseDirectoryScopeOptions,
  currentThreshold: "medium",
  intent: "auto_approve" as const,
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("suggestTrustRuleRoute", () => {
  let missingTool = false;
  beforeEach(() => {
    requests.length = 0;
    missingTool = false;
  });
  function configure() {
    serve(({ body }) => {
      requests.push(textRequest.parse(body));
      return missingTool ? [{ type: "text", text: "No rule" }] : [suggestion];
    });
  }

  test("route operationId is 'suggest_trust_rule'", () => {
    expect(suggestTrustRuleRoute.operationId).toBe("suggest_trust_rule");
  });

  describe("happy path", () => {
    test("returns correct SuggestTrustRuleResponse shape with scopeOptions and directoryScopeOptions passed through", async () => {
      configure();
      const result = await suggestTrustRuleRoute.handler({
        body: baseRequest,
      });

      expect(result).toMatchObject({
        pattern: "rm -rf *",
        risk: "high",
        scope: "/workspace/myproject/*",
        description: "Any recursive removal",
        scopeOptions: baseScopeOptions,
        directoryScopeOptions: baseDirectoryScopeOptions,
      });
    });

    test("passes callSite 'trustRuleSuggestion' and tool_choice to provider", async () => {
      configure();
      await suggestTrustRuleRoute.handler({
        body: baseRequest,
      });

      expect(requests).toHaveLength(1);
      expect(requests[0].tool_choice).toMatchObject({
        type: "tool",
        name: "suggest_trust_rule",
      });
    });
  });

  describe("no provider", () => {
    test("throws when getConfiguredProvider returns null", async () => {
      await expect(
        suggestTrustRuleRoute.handler({
          body: baseRequest,
        }),
      ).rejects.toThrow("No LLM provider configured for trustRuleSuggestion");
    });
  });

  describe("no tool block", () => {
    test("throws when extractToolUse returns undefined", async () => {
      configure();
      missingTool = true;

      await expect(
        suggestTrustRuleRoute.handler({
          body: baseRequest,
        }),
      ).rejects.toThrow("No tool_use block in trust rule suggestion response");
    });
  });

  describe("optional directoryScopeOptions", () => {
    test("passes through correctly when directoryScopeOptions is absent", async () => {
      configure();
      const requestWithoutDirScope = {
        ...baseRequest,
        directoryScopeOptions: undefined,
      };

      const result = await suggestTrustRuleRoute.handler({
        body: requestWithoutDirScope,
      });

      expect(result).toMatchObject({
        pattern: "rm -rf *",
        risk: "high",
        scope: "/workspace/myproject/*",
        description: "Any recursive removal",
        scopeOptions: baseScopeOptions,
      });
      expect(
        z
          .looseObject({ directoryScopeOptions: z.unknown().optional() })
          .parse(result).directoryScopeOptions,
      ).toBeUndefined();
    });
  });

  describe("request body validation", () => {
    test("rejects a body missing required fields with BadRequestError", async () => {
      configure();
      await expect(
        suggestTrustRuleRoute.handler({
          body: { tool: "bash" },
        }),
      ).rejects.toThrow(BadRequestError);
    });

    test("rejects a body with an out-of-enum intent", async () => {
      configure();
      await expect(
        suggestTrustRuleRoute.handler({
          body: {
            ...baseRequest,
            intent: "sideways",
          },
        }),
      ).rejects.toThrow(BadRequestError);
    });

    test("validates before reaching the provider", async () => {
      configure();
      await expect(suggestTrustRuleRoute.handler({ body: {} })).rejects.toThrow(
        BadRequestError,
      );
      expect(requests).toHaveLength(0);
    });
  });
});
