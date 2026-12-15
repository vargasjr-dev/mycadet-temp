import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  installThresholdReaderMock,
  thresholdReaderMock,
} from "../__tests__/gateway-threshold-reader-mock.js";
import { getConfig } from "../config/loader.js";
import { PermissionPrompter } from "../permissions/prompter.js";
import type { PolicyContext } from "../permissions/types.js";
import type { UsageAttributionSnapshot } from "../usage/attribution.js";
import { createAbortReason } from "../util/abort-reasons.js";
import { ToolError } from "../util/errors.js";
import { computePerToolTimeoutMs, ToolExecutor } from "./executor.js";
import { finalizeTool } from "./tool-defaults.js";
import {
  disposeToolProfiler,
  startToolProfilingRequest,
} from "./tool-profiler.js";
import { AllowlistOption, RiskLevel, ScopeOption } from "./tool-types.js";
import type {
  OwnerInfo,
  OwnerKind,
  Tool,
  ToolContext,
  ToolExecutionResult,
} from "./types.js";

let checkerDecision: "allow" | "prompt" | "deny" = "allow";
let checkerReason = "allowed";
let checkerRisk = "low";
let classifyThrow: Error | null = null;
let promptDecision: "allow" | "deny" = "allow";
let fakeToolResult: ToolExecutionResult = { content: "ok", isError: false };
let toolThrow: Error | null = null;
let grantConsumeOk = false;
let abortDuringCheck: AbortController | null = null;

// ── audit-terminal captures ───────────────────────────────
// The executor and its permission/approval collaborators no longer emit
// lifecycle events through a context callback; they call direct terminal
// functions in `../persistence/tool-audit.js`. Mock those terminals here
// (declared before importing the ToolExecutor so the mock intercepts the
// executor's static import) and capture each call into an array. Every test
// below asserts against these captures instead of an emitted-event stream.

interface ExecutedCapture {
  conversationId: string;
  toolName: string;
  input: Record<string, unknown>;
  resultContent: string;
  resultBytes: number;
  decision: string;
  riskLevel: string;
  matchedTrustRuleId?: string;
  durationMs: number;
  attribution: UsageAttributionSnapshot | null;
}

interface ErrorCapture {
  conversationId: string;
  requestId?: string;
  toolName: string;
  input: Record<string, unknown>;
  errorMessage: string;
  isExpected: boolean;
  errorName?: string;
  errorStack?: string;
  riskLevel: string;
  matchedTrustRuleId?: string;
  durationMs: number;
  attribution: UsageAttributionSnapshot | null;
}

interface DeniedCapture {
  conversationId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason: string;
  riskLevel: string;
  matchedTrustRuleId?: string;
  durationMs: number;
}

const executedCaptures: ExecutedCapture[] = [];
const errorCaptures: ErrorCapture[] = [];
const deniedCaptures: DeniedCapture[] = [];
// The permission-prompt telemetry pair (recordToolPermissionPrompted/Decided)
// died with the telemetry removal; whether a prompt was surfaced is observed
// through the fake prompter instead (see makePrompter below).
const promptCalls: Array<{
  toolName: string;
  riskLevel: string;
  conversationId?: string;
}> = [];

mock.module("../persistence/tool-audit.js", () => ({
  recordToolExecuted: (entry: ExecutedCapture) => {
    executedCaptures.push(entry);
  },
  recordToolError: (entry: ErrorCapture) => {
    errorCaptures.push(entry);
  },
  recordToolDenied: (entry: DeniedCapture) => {
    deniedCaptures.push(entry);
  },
}));

mock.module("../permissions/checker.js", () => ({
  isDynamicSkillLoadInvocation: () => false,
  // Mirrors the real classifier's two failure modes: it throws on an aborted
  // signal before doing anything, and it throws when the gateway is
  // unreachable.
  classifyRisk: async (
    _name: string,
    _input: Record<string, unknown>,
    _workingDir?: string,
    _preParsed?: unknown,
    _manifestOverride?: unknown,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    if (classifyThrow) {
      throw classifyThrow;
    }
    return { level: checkerRisk };
  },
  check: async () => {
    // Lets a test abort the turn after risk classification (which rethrows an
    // aborted signal) but before the prompt is surfaced.
    abortDuringCheck?.abort();
    return { decision: checkerDecision, reason: checkerReason };
  },
  generateScopeOptions: () => [{ label: "/tmp", scope: "/tmp" }],
}));

// The scoped-grant consume the gate performs for a sensitive tool invoked by
// an unknown actor. `mintGrantFromDecision` is stubbed only so the module's
// other importer links; nothing here mints.
mock.module("../approvals/approval-primitive.js", () => ({
  consumeGrantForInvocation: async () =>
    grantConsumeOk
      ? { ok: true, grant: { id: "grant-1" } }
      : { ok: false, reason: "no_match" },
  mintGrantFromDecision: async () => {
    throw new Error("mintGrantFromDecision should not be called");
  },
}));

// Mock every export so downstream test files that dynamically import modules
// with a static `from "../../persistence/tool-usage-store.js"` still see all symbols.
mock.module("../persistence/tool-usage-store.js", () => ({
  recordToolInvocation: () => {},
  getRecentInvocations: () => [],
  rotateToolInvocations: async () => 0,
}));

mock.module("./registry.js", () => {
  const lookup = (name: string) => {
    if (name === "unknown_tool") {
      return undefined;
    }
    // Skill tools carry executionTarget from their manifest. Ownership lives
    // on the registry (mocked below via getToolOwner reading the override's
    // owner field), so it doesn't appear on the Tool object itself.
    if (name === "skill_host_tool") {
      return {
        name,
        description: "skill host tool",
        category: "skill",
        defaultRiskLevel: "low",
        owner: { kind: "skill", id: "test-skill" },
        executionTarget: "host" as const,
        input_schema: {},
        execute: async () => {
          if (toolThrow) {
            throw toolThrow;
          }
          return fakeToolResult;
        },
      };
    }
    if (name === "skill_sandbox_tool") {
      return {
        name,
        description: "skill sandbox tool",
        category: "skill",
        defaultRiskLevel: "low",
        owner: { kind: "skill", id: "test-skill" },
        executionTarget: "sandbox" as const,
        input_schema: {},
        execute: async () => {
          if (toolThrow) {
            throw toolThrow;
          }
          return fakeToolResult;
        },
      };
    }
    // Skill tool whose name starts with host_ but manifest says sandbox —
    // verifies manifest takes priority over prefix heuristics.
    if (name === "host_skill_sandboxed") {
      return {
        name,
        description: "skill tool with host_ prefix but sandbox target",
        category: "skill",
        defaultRiskLevel: "low",
        owner: { kind: "skill", id: "test-skill" },
        executionTarget: "sandbox" as const,
        input_schema: {},
        execute: async () => {
          if (toolThrow) {
            throw toolThrow;
          }
          return fakeToolResult;
        },
      };
    }
    // Mirror what the real loader stamps onto a tool at registration time
    // (every registered Tool has `executionTarget` set). Mirror the
    // prefix heuristic here so the tests that exercise built-in tools
    // (`bash`, `host_bash`, `file_read`) still observe production-shaped
    // executionTarget values.
    const executionTarget =
      name.startsWith("host_") || name.startsWith("computer_use_")
        ? ("host" as const)
        : ("sandbox" as const);
    return {
      name,
      description: "test tool",
      category: "test",
      defaultRiskLevel: "low",
      executionTarget,
      input_schema: {},
      execute: async () => {
        if (toolThrow) {
          throw toolThrow;
        }
        return fakeToolResult;
      },
    };
  };
  return {
    getTool: lookup,
    resolveTool: lookup,
    // Ownership lives on the registry post-refactor. Mirror that by surfacing
    // the optional `owner`-shaped field set inline on the override-produced
    // tool (see the skill_* branches above).
    getToolOwner: (name: string) => {
      if (
        name === "skill_host_tool" ||
        name === "skill_sandbox_tool" ||
        name === "host_skill_sandboxed"
      ) {
        return { kind: "skill" as const, id: "test-skill" };
      }
      return undefined;
    },
  };
});

mock.module("./shared/filesystem/path-policy.js", () => ({
  sandboxPolicy: () => ({ ok: false }),
  sandboxPolicyWithHostFallback: () => ({ ok: false }),
  hostPolicy: () => ({ ok: false }),
}));

function makeContext(extra: Record<string, unknown> = {}) {
  return {
    workingDir: "/tmp/project",
    conversationId: "conversation-1",
    trustClass: "guardian" as const,
    ...extra,
  };
}

function makePrompter(
  promptImpl?: () => Promise<{
    decision: "allow" | "deny";
    decisionContext?: string;
    /** Set by the real prompter when nobody answered within the timeout. */
    wasTimeout?: boolean;
    /** Set when a new user message superseded the outstanding prompt. */
    wasSystemCancel?: boolean;
    /** Set when the turn was cancelled while the prompt was outstanding. */
    wasAbort?: boolean;
  }>,
) {
  const prompter = new PermissionPrompter(() => {});
  prompter.prompt = async (
    toolName: string,
    _input: unknown,
    riskLevel: string,
    _allowlistOptions: unknown,
    _scopeOptions: unknown,
    _previewDiff: unknown,
    conversationId?: string,
  ) => {
    // Record that a prompt was actually surfaced (with the risk and
    // conversation the checker resolved) — the telemetry "prompted" half is
    // gone, so the surfaced-prompt observation lives here now.
    promptCalls.push({ toolName, riskLevel, conversationId });
    return promptImpl ? promptImpl() : { decision: promptDecision };
  };
  prompter.resolveConfirmation = () => {};
  prompter.dispose = () => {};
  return prompter;
}

beforeEach(() => {
  checkerDecision = "allow";
  checkerReason = "allowed";
  checkerRisk = "low";
  classifyThrow = null;
  promptDecision = "allow";
  fakeToolResult = { content: "ok", isError: false };
  toolThrow = null;
  grantConsumeOk = false;
  abortDuringCheck = null;
  executedCaptures.length = 0;
  errorCaptures.length = 0;
  deniedCaptures.length = 0;
  promptCalls.length = 0;
});

describe("ToolExecutor audit terminals", () => {
  test("records executed terminal for allowed execution", async () => {
    const executor = new ToolExecutor(makePrompter());
    // Open a profiling window so the executor's recordToolCompletion terminal
    // (co-located with recordToolExecuted) is exercised, not a silent no-op.
    startToolProfilingRequest("conversation-1");

    const result = await executor.execute(
      "file_read",
      { path: "README.md" },
      makeContext(),
    );

    expect(result).toMatchObject({ content: "ok", isError: false });
    expect(executedCaptures).toHaveLength(1);
    expect(errorCaptures).toHaveLength(0);
    const executed = executedCaptures[0];
    expect(executed.toolName).toBe("file_read");
    expect(executed.decision).toBe("allow");
    expect(executed.riskLevel).toBe("low");
    expect(executed.resultContent).toBe("ok");
    expect(executed.resultBytes).toBe(Buffer.byteLength("ok", "utf8"));
    expect(executed.durationMs).toBeGreaterThanOrEqual(0);

    disposeToolProfiler("conversation-1");
  });

  test("records permission telemetry per-invocation, not from the turn-level flag", async () => {
    // A prior tool this turn was interactively approved (turn-level
    // `approvedViaPrompt` already true), but THIS call is auto-approved, so it
    // surfaces no prompt and lands directly on the executed terminal.
    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "file_read",
      { path: "README.md" },
      makeContext({ approvedViaPrompt: true }),
    );

    expect(result).toMatchObject({ isError: false });
    expect(executedCaptures).toHaveLength(1);
    expect(promptCalls).toHaveLength(0);
  });

  test("records denied terminal when user denies prompt", async () => {
    checkerDecision = "prompt";
    checkerReason = "medium risk: requires approval";
    checkerRisk = "medium";
    promptDecision = "deny";

    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "bash",
      { command: "ls -la" },
      makeContext({ forcePromptSideEffects: true }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Permission denied");

    // A prompt was surfaced, then the user's denial recorded a denied terminal.
    expect(promptCalls.map((c) => c.toolName)).toEqual(["bash"]);
    expect(executedCaptures).toHaveLength(0);
    expect(deniedCaptures).toHaveLength(1);
    const denied = deniedCaptures[0];
    expect(denied.toolName).toBe("bash");
    expect(denied.riskLevel).toBe("medium");
    expect(denied.reason).toBe("Permission denied by user");
  });

  test("runs the tool when the user approves the prompt", async () => {
    checkerDecision = "prompt";
    checkerReason = "medium risk: requires approval";
    checkerRisk = "medium";
    promptDecision = "allow";

    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "bash",
      { command: "ls -la" },
      makeContext({ forcePromptSideEffects: true }),
    );

    expect(promptCalls.map((c) => c.toolName)).toEqual(["bash"]);
    expect(executedCaptures).toHaveLength(1);
    expect(deniedCaptures).toHaveLength(0);
  });

  test("carries risk level and conversation onto the prompt request", async () => {
    checkerDecision = "prompt";
    checkerReason = "high risk: requires approval";
    checkerRisk = "high";
    promptDecision = "deny";

    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "bash",
      { command: "rm -rf /tmp/x" },
      makeContext({ forcePromptSideEffects: true, executionChannel: "slack" }),
    );

    const expected = {
      toolName: "bash",
      riskLevel: "high",
      conversationId: "conversation-1",
    };
    expect(promptCalls[0]).toMatchObject(expected);
    expect(deniedCaptures).toHaveLength(1);
  });

  // ── abandoned prompts ───────────────────────────────
  // Every one of these resolves to a deny for the agent loop, so the only
  // thing separating them from a real user denial is the decision outcome.
  test.each([
    ["timed out", { decision: "deny" as const, wasTimeout: true }],
    [
      "superseded by a new user message",
      { decision: "deny" as const, wasSystemCancel: true },
    ],
    ["cancelled with the turn", { decision: "deny" as const, wasAbort: true }],
  ])(
    "records an abandoned decision when the prompt %s",
    async (_label, response) => {
      checkerDecision = "prompt";
      checkerReason = "medium risk: requires approval";
      checkerRisk = "medium";

      const executor = new ToolExecutor(makePrompter(async () => response));

      const result = await executor.execute(
        "bash",
        { command: "ls -la" },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(true);
      expect(promptCalls.map((c) => c.toolName)).toEqual(["bash"]);
      expect(deniedCaptures).toHaveLength(1);
    },
  );

  test("records nothing when the turn aborts before the prompt is surfaced", async () => {
    checkerDecision = "prompt";
    checkerReason = "medium risk: requires approval";
    checkerRisk = "medium";

    // The real prompter returns immediately on an already-aborted signal
    // without registering or sending a confirmation request, so the user never
    // sees a prompt and neither half of the pair may be recorded.
    const controller = new AbortController();
    abortDuringCheck = controller;
    const executor = new ToolExecutor(
      makePrompter(async () => ({ decision: "deny", wasAbort: true })),
    );

    const result = await executor.execute(
      "bash",
      { command: "ls -la" },
      makeContext({ forcePromptSideEffects: true, signal: controller.signal }),
    );

    expect(result.isError).toBe(true);
    // The invocation did reach the prompt branch and was denied there — the
    // deny is the guard working, not the branch being skipped.
    expect(deniedCaptures).toHaveLength(1);
  });

  test("records an error terminal when the prompter is disposed mid-prompt", async () => {
    checkerDecision = "prompt";
    checkerReason = "medium risk: requires approval";
    checkerRisk = "medium";

    const executor = new ToolExecutor(
      makePrompter(async () => {
        throw new Error("Prompter disposed");
      }),
    );

    const result = await executor.execute(
      "bash",
      { command: "ls -la" },
      makeContext({ forcePromptSideEffects: true }),
    );

    expect(result.isError).toBe(true);
    expect(promptCalls.map((c) => c.toolName)).toEqual(["bash"]);
    // The prompter rejected rather than resolved: the throw rides the
    // executor's generic error path to an unexpected-error terminal, not a
    // denied one.
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].errorMessage).toBe("Prompter disposed");
    expect(errorCaptures[0].isExpected).toBe(false);
  });

  test("uses contextual deny messaging when provided by prompter", async () => {
    checkerDecision = "prompt";
    checkerReason = "guardrail prompt";
    checkerRisk = "high";

    const executor = new ToolExecutor(
      makePrompter(async () => ({
        decision: "deny",
        decisionContext:
          "Permission denied: this action requires guardian setup before retrying. Explain this and provide setup steps.",
      })),
    );

    const result = await executor.execute(
      "bash",
      { command: "echo hi" },
      makeContext({ forcePromptSideEffects: true }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("requires guardian setup");
    expect(result.content).not.toContain("Permission denied by user");

    expect(deniedCaptures).toHaveLength(1);
    expect(deniedCaptures[0].reason).toBe(
      "Permission denied (bash): contextual policy",
    );
  });

  // executionTarget is no longer carried on any audit-terminal payload, so
  // routing can only be observed as "the host tool ran to completion".
  test("records executed terminal for host tools", async () => {
    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "host_file_read",
      { path: "/tmp/file.txt" },
      makeContext(),
    );

    expect(result).toMatchObject({ content: "ok", isError: false });
    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("host_file_read");
  });

  test("records denied terminal when blocked by deny rule", async () => {
    checkerDecision = "deny";
    checkerReason = "Blocked by deny rule: rm *";

    const executor = new ToolExecutor(
      makePrompter(async () => {
        throw new Error("prompter should not be called");
      }),
    );

    const result = await executor.execute(
      "bash",
      { command: "rm -rf /tmp" },
      makeContext({ forcePromptSideEffects: true }),
    );

    expect(result).toMatchObject({
      content: "Blocked by deny rule: rm *",
      isError: true,
    });
    // A deterministic deny rule blocks without prompting.
    expect(promptCalls).toHaveLength(0);
    expect(deniedCaptures).toHaveLength(1);
    expect(deniedCaptures[0].reason).toBe("Blocked by deny rule: rm *");
  });

  test("records error terminal when tool execution throws", async () => {
    toolThrow = new Error("boom");

    const executor = new ToolExecutor(makePrompter());
    startToolProfilingRequest("conversation-1");

    const result = await executor.execute("file_read", {}, makeContext());

    expect(result.content).toContain("boom");
    expect(result.isError).toBe(true);
    expect(executedCaptures).toHaveLength(0);
    expect(errorCaptures).toHaveLength(1);
    const error = errorCaptures[0];
    expect(error.errorMessage).toBe("boom");
    expect(error.isExpected).toBe(false);
    expect(error.errorName).toBe("Error");
    expect(error.errorStack).toContain("Error: boom");

    disposeToolProfiler("conversation-1");
  });

  test("marks ToolError failures as expected", async () => {
    toolThrow = new ToolError("tool failed", "file_read");

    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute("file_read", {}, makeContext());

    expect(result).toEqual({ content: "tool failed", isError: true });
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].isExpected).toBe(true);
    expect(errorCaptures[0].errorName).toBe("ToolError");
  });

  test("records error terminal for unknown tools", async () => {
    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "unknown_tool",
      { test: true },
      makeContext(),
    );

    expect(result).toEqual({
      content: expect.stringContaining("Unknown tool: unknown_tool"),
      isError: true,
    });
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].errorMessage).toContain(
      "Unknown tool: unknown_tool",
    );
    expect(errorCaptures[0].isExpected).toBe(true);
  });

  // The following tests previously verified the resolved `executionTarget` on
  // the emitted lifecycle event. That field is gone from the audit terminals,
  // so they now verify the routed tool still runs to an executed terminal.
  test("bash tool executes to an executed terminal", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute("bash", { command: "echo hello" }, makeContext());

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("bash");
  });

  test("host_bash tool executes to an executed terminal", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "host_bash",
      { command: "echo hello" },
      makeContext(),
    );

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("host_bash");
  });

  test("executes a skill tool whose context.executionTarget is host", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "skill_host_tool",
      { query: "test" },
      makeContext({ executionTarget: "host" }),
    );

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("skill_host_tool");
  });

  test("executes a host_-named tool whose context.executionTarget is sandbox", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "host_skill_sandboxed",
      { query: "test" },
      makeContext({ executionTarget: "sandbox" }),
    );

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("host_skill_sandboxed");
  });

  // ── attribution forwarding tests ──────────────────────────

  // Uses a non-main call site (voice turn) so these tests also prove the
  // executor forwards the snapshot verbatim — non-main turns must not be
  // rewritten to the main agent's attribution.
  const testAttribution: UsageAttributionSnapshot = {
    callSite: "callAgent",
    activeProfile: "balanced",
    overrideProfile: null,
    callSiteProfile: "voice-profile",
    appliedProfile: "voice-profile",
    profileSource: "call_site",
    resolvedProvider: "anthropic",
    resolvedModel: "test-model",
    resolvedMixArm: null,
  };

  test("forwards context.attribution into the executed terminal", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "file_read",
      { path: "README.md" },
      makeContext({ attribution: testAttribution }),
    );

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].attribution).toEqual(testAttribution);
  });

  test("forwards context.attribution into the error terminal", async () => {
    toolThrow = new Error("boom");

    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "file_read",
      {},
      makeContext({ attribution: testAttribution }),
    );

    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].attribution).toEqual(testAttribution);
  });

  test("missing context.attribution yields null on the executed terminal without throwing", async () => {
    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "file_read",
      { path: "README.md" },
      makeContext(),
    );

    expect(result).toMatchObject({ content: "ok", isError: false });
    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].attribution).toBeNull();
  });

  test("missing context.attribution yields null on the error terminal without throwing", async () => {
    toolThrow = new Error("boom");

    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute("file_read", {}, makeContext());

    expect(result.isError).toBe(true);
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].attribution).toBeNull();
  });

  test("stamps attribution on pre-execution gate error terminals (unknown tool)", async () => {
    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "unknown_tool",
      { test: true },
      makeContext({ attribution: testAttribution }),
    );

    expect(result.isError).toBe(true);
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].errorMessage).toContain(
      "Unknown tool: unknown_tool",
    );
    expect(errorCaptures[0].attribution).toEqual(testAttribution);
  });

  test("missing attribution yields null on pre-execution gate error terminals", async () => {
    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "unknown_tool",
      { test: true },
      makeContext(),
    );

    expect(result.isError).toBe(true);
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].attribution).toBeNull();
  });

  test("stamps attribution on the aborted pre-execution gate error terminal", async () => {
    const executor = new ToolExecutor(makePrompter());
    const controller = new AbortController();
    controller.abort();

    const result = await executor.execute(
      "file_read",
      { path: "README.md" },
      makeContext({
        attribution: testAttribution,
        signal: controller.signal,
      }),
    );

    expect(result).toEqual({ content: "Cancelled", isError: true });
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].errorMessage).toBe("Cancelled");
    expect(errorCaptures[0].attribution).toEqual(testAttribution);
  });

  // ── raw payload forwarding tests ──────────────────────────
  // The executor hands the RAW (pre-redaction, pre-sanitization) input and the
  // RAW result byte size to the audit terminal; redaction and arg sizing happen
  // downstream inside tool-audit. These assert the executor does not shrink or
  // pre-redact the payload before the terminal.

  test("forwards the raw input to the executed terminal even when it holds redactable fields", async () => {
    const executor = new ToolExecutor(makePrompter());

    const rawInput = { path: "README.md", token: "t-1" };

    await executor.execute("file_read", rawInput, makeContext());

    expect(executedCaptures).toHaveLength(1);
    // The terminal receives the raw input verbatim; redaction is tool-audit's job.
    expect(executedCaptures[0].input).toEqual(rawInput);
  });

  test("forwards the raw input to the error terminal", async () => {
    toolThrow = new Error("boom");

    const executor = new ToolExecutor(makePrompter());

    const rawInput = { path: "README.md", api_key: "k-1" };

    await executor.execute("file_read", rawInput, makeContext());

    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].input).toEqual(rawInput);
  });

  test("stamps resultBytes from the raw content before sensitive-output sanitization", async () => {
    // Directive stripping + placeholder substitution shrink the content the
    // executed terminal carries; the stamped size must reflect the raw output.
    const rawContent =
      'Your invite: <cadet-sensitive-output kind="invite_code" value="SECRET-CODE-123" /> use SECRET-CODE-123';
    fakeToolResult = { content: rawContent, isError: false };

    const executor = new ToolExecutor(makePrompter());

    await executor.execute("file_read", { path: "a" }, makeContext());

    expect(executedCaptures).toHaveLength(1);
    const executed = executedCaptures[0];
    // The terminal carries the sanitized content...
    expect(executed.resultContent).not.toContain("SECRET-CODE-123");
    // ...but the stamped size is the raw pre-sanitization byte length.
    expect(executed.resultBytes).toBe(Buffer.byteLength(rawContent, "utf8"));
    expect(executed.resultBytes).not.toBe(
      Buffer.byteLength(executed.resultContent, "utf8"),
    );
  });

  test("stamps resultBytes for non-sensitive results too (raw equals emitted content)", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute("file_read", { path: "a" }, makeContext());

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].resultContent).toBe("ok");
    expect(executedCaptures[0].resultBytes).toBe(
      Buffer.byteLength("ok", "utf8"),
    );
  });

  test("executes a skill tool whose manifest declares a sandbox target", async () => {
    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "skill_sandbox_tool",
      { query: "test" },
      makeContext(),
    );

    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("skill_sandbox_tool");
  });

  // The removed lifecycle machinery had an async `onToolLifecycleEvent`
  // callback the executor deliberately did not await; the audit terminals are
  // now synchronous direct calls, so there is no async callback left to block
  // on. The previous "does not block on unresolved lifecycle callbacks" test
  // covered a contract that no longer exists and has been removed.

  // ── forcePromptSideEffects terminal tests ─────────────────

  test("prompts for bash under forcePromptSideEffects (side-effect tool)", async () => {
    checkerDecision = "allow";
    checkerReason = "Matched trust rule";
    checkerRisk = "low";
    promptDecision = "allow";

    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "bash",
      { command: "npm install" },
      makeContext({ forcePromptSideEffects: true }),
    );

    // forcePromptSideEffects promotes the auto-allow to an interactive prompt.
    expect(promptCalls.map((c) => c.toolName)).toEqual(["bash"]);
    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("bash");
  });

  test("no prompt for read-only tool even with forcePromptSideEffects", async () => {
    checkerDecision = "allow";
    checkerReason = "allowed";
    checkerRisk = "low";

    const executor = new ToolExecutor(makePrompter());

    await executor.execute(
      "file_read",
      { path: "/tmp/project/README.md" },
      makeContext({ forcePromptSideEffects: true }),
    );

    // file_read is not a side-effect tool, so no prompt is surfaced.
    expect(promptCalls).toHaveLength(0);
    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("file_read");
  });

  test("file_edit to guardian persona prompts under forcePromptSideEffects", async () => {
    // Security invariant: forced side-effect prompting must prompt even when a
    // trust rule would auto-allow.
    checkerDecision = "allow";
    checkerReason = "Matched trust rule: file_edit:*/users/*.md";
    checkerRisk = "low";
    promptDecision = "allow";

    const executor = new ToolExecutor(makePrompter());

    const result = await executor.execute(
      "file_edit",
      {
        path: "/Users/alice/.cadet/workspace/users/alice.md",
        old_string: "old",
        new_string: "new",
      },
      makeContext({ forcePromptSideEffects: true }),
    );

    expect(result).toMatchObject({ content: "ok", isError: false });
    expect(promptCalls.map((c) => c.toolName)).toEqual(["file_edit"]);
    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].toolName).toBe("file_edit");
  });

  // ── audit riskLevel on rows the permission check never produces ─────────
  // The classifier runs before the pre-execution gates, so a gate denial, a
  // gate error, and a grant-consumed execution all record the call's real
  // risk rather than a placeholder (LUM-3159).

  test("a gate-denied call records the classified risk, not a placeholder", async () => {
    checkerRisk = "high";
    const executor = new ToolExecutor(makePrompter());

    // Verification control-plane paths are guardian-only; an unknown actor is
    // denied by the gate before any permission check.
    const result = await executor.execute(
      "bash",
      { command: "curl http://host/v1/channel-verification-sessions" },
      makeContext({ trustClass: "unknown" }),
    );

    expect(result.isError).toBe(true);
    expect(deniedCaptures).toHaveLength(1);
    expect(deniedCaptures[0].riskLevel).toBe("high");
  });

  test("a gate-errored call records the classified risk", async () => {
    checkerRisk = "medium";
    const executor = new ToolExecutor(makePrompter());

    await executor.execute("unknown_tool", { test: true }, makeContext());

    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].errorMessage).toContain("Unknown tool");
    expect(errorCaptures[0].riskLevel).toBe("medium");
  });

  test("a grant-consumed execution records the classified risk", async () => {
    checkerRisk = "high";
    grantConsumeOk = true;
    const executor = new ToolExecutor(makePrompter());

    // A sensitive tool from an unknown actor routes through the scoped-grant
    // consume; a consumed grant skips the permission check entirely, so this
    // is the one executed row whose risk the permission check never supplies.
    const result = await executor.execute(
      "file_write",
      { path: "/tmp/project/out.txt", content: "x" },
      makeContext({ trustClass: "unknown" }),
    );

    expect(result).toMatchObject({
      isError: false,
      approvalReason: "grant_scoped_consumed",
    });
    expect(executedCaptures).toHaveLength(1);
    expect(executedCaptures[0].decision).toBe("allow");
    expect(executedCaptures[0].riskLevel).toBe("high");
  });

  test("a call whose classification never completes records 'unclassified', not 'low'", async () => {
    classifyThrow = new Error("gateway unreachable");
    const executor = new ToolExecutor(makePrompter());

    // Gate error path: the row says the risk was never assessed.
    await executor.execute("unknown_tool", { test: true }, makeContext());
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].riskLevel).toBe("unclassified");

    // Past the gates, the permission check still requires a classification
    // and fails closed; that error row is likewise honest about the risk.
    errorCaptures.length = 0;
    const result = await executor.execute(
      "file_read",
      { path: "README.md" },
      makeContext(),
    );
    expect(result.isError).toBe(true);
    expect(executedCaptures).toHaveLength(0);
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].errorMessage).toContain("gateway unreachable");
    expect(errorCaptures[0].riskLevel).toBe("unclassified");
  });

  test("a call aborted before it starts records 'unclassified' on its cancelled row", async () => {
    checkerRisk = "high";
    const executor = new ToolExecutor(makePrompter());
    const controller = new AbortController();
    controller.abort();

    const result = await executor.execute(
      "bash",
      { command: "rm -rf /tmp" },
      makeContext({ signal: controller.signal }),
    );

    expect(result).toEqual({ content: "Cancelled", isError: true });
    expect(errorCaptures).toHaveLength(1);
    expect(errorCaptures[0].riskLevel).toBe("unclassified");
  });
});

describe("cloud-hosted bash auto-approval", () => {
  beforeEach(() => {
    checkerRisk = "medium";
  });
  test("bash auto-approved in cloud-hosted mode", async () => {
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    let promptCalled = false;
    const trackingPrompter = makePrompter(async () => {
      promptCalled = true;
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    const result = await executor.execute(
      "bash",
      { command: "echo hello" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "guardian",
      }),
    );

    expect(promptCalled).toBe(false);
    expect(result.isError).toBe(false);
  });

  test("host_bash NOT auto-approved in cloud-hosted mode", async () => {
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    let promptCalled = false;
    const trackingPrompter = makePrompter(async () => {
      promptCalled = true;
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    await executor.execute(
      "host_bash",
      { command: "echo hello" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "guardian",
      }),
    );

    expect(promptCalled).toBe(true);
  });

  test("bash NOT auto-approved when not cloud-hosted", async () => {
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    let promptCalled = false;
    const trackingPrompter = makePrompter(async () => {
      promptCalled = true;
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    await executor.execute(
      "bash",
      { command: "echo hello" },
      makeContext({
        isInteractive: true,
        isCloudHosted: false,
        trustClass: "guardian",
        requireFreshApproval: true,
      }),
    );

    expect(promptCalled).toBe(true);
  });

  test("bash NOT auto-approved for non-guardian actors via cloud path (trusted_contact requires grant)", async () => {
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const trackingPrompter = makePrompter(async () => {
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    const result = await executor.execute(
      "bash",
      { command: "echo hello" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "trusted_contact",
        requireFreshApproval: true,
      }),
    );

    // trusted_contact now requires a guardian-scoped grant for side-effect
    // tools. Without a grant, the pre-execution gate denies the invocation
    // before the permission checker or prompter is reached.
    expect(result.isError).toBe(true);
  });

  test("bash NOT auto-approved when requireFreshApproval is set", async () => {
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    let promptCalled = false;
    const trackingPrompter = makePrompter(async () => {
      promptCalled = true;
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    await executor.execute(
      "bash",
      { command: "echo hello" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "guardian",
        requireFreshApproval: true,
      }),
    );

    expect(promptCalled).toBe(true);
  });

  test("deny rules still respected in cloud-hosted mode", async () => {
    checkerDecision = "deny";
    checkerReason = "Explicitly denied";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "bash",
      { command: "rm -rf /" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "guardian",
        requireFreshApproval: true,
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Explicitly denied");
  });

  test("high-risk bash auto-approved in cloud-hosted mode", async () => {
    checkerRisk = "high";
    checkerDecision = "prompt";
    checkerReason = "High risk command";

    let promptCalled = false;
    const trackingPrompter = makePrompter(async () => {
      promptCalled = true;
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    const result = await executor.execute(
      "bash",
      { command: "rm -rf /tmp/stuff" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "guardian",
      }),
    );

    expect(promptCalled).toBe(false);
    expect(result.isError).toBe(false);
  });

  test("non-bash tools NOT auto-approved in cloud-hosted mode", async () => {
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    let promptCalled = false;
    const trackingPrompter = makePrompter(async () => {
      promptCalled = true;
      return { decision: "allow" };
    });

    const executor = new ToolExecutor(trackingPrompter);
    await executor.execute(
      "file_write",
      { path: "/tmp/test.txt", content: "hello" },
      makeContext({
        isInteractive: true,
        isCloudHosted: true,
        trustClass: "guardian",
        requireFreshApproval: true,
      }),
    );

    expect(promptCalled).toBe(true);
  });
});

/**
 * Sentinel cell query the mocked builder returns. When set, the permission
 * checker must thread it into every gateway threshold read for the
 * invocation — including the non-interactive guardian background read.
 */
let cellQueryOverride: Record<string, unknown> | undefined;

// Falls through to the real builder when no sentinel is set. `mock.module` is
// process-global, so a hard-coded return here would also be the builder other
// test files see — and silently strip the channel coordinates their contexts
// supply, depending on which registration loaded last. The real function is
// captured by value first: `mock.module` swaps the module's exports in place,
// so reading it through the namespace inside the factory would resolve to this
// mock and recurse.
const realCellQueryModule =
  await import("../permissions/channel-permission-query.js");
const realBuildCellQuery = realCellQueryModule.buildChannelPermissionCellQuery;
const realEffectiveCellThreshold =
  realCellQueryModule.effectiveChannelCellThreshold;
mock.module("../permissions/channel-permission-query.js", () => ({
  buildChannelPermissionCellQuery: (
    ...args: Parameters<typeof realBuildCellQuery>
  ) => cellQueryOverride ?? realBuildCellQuery(...args),
  effectiveChannelCellThreshold: realEffectiveCellThreshold,
}));

// The mock defaults leave no cell at any cascade level, so the sensitive-tool
// gate's capability floor stands on its own — these tests are about
// fresh-approval promotion, not the channel matrix. `thresholdReads` records
// every getAutoApproveThreshold call so tests can assert the cell query is
// threaded into each read (including the background auto-approve).
installThresholdReaderMock();

/** Records every getAutoApproveThreshold call. */
const thresholdReadLog = thresholdReaderMock.thresholdReads;

// Stub the workflow run manager so the `manage_workflows` resume gate can read a
// target run's STORED capabilities without a real journal/DB. Tests set
// `fakeWorkflowRun` to control the stored manifest (or null for "not found").
let fakeWorkflowRun: {
  capabilities: unknown;
  conversationId: string | null;
} | null = null;
mock.module("../workflows/run-manager.js", () => ({
  getWorkflowRunManager: () => ({
    status: (_runId: string) => fakeWorkflowRun,
  }),
}));

function makeApprovalContext(overrides?: Partial<ToolContext>): ToolContext {
  return {
    workingDir: "/tmp/project",
    conversationId: "conversation-1",
    trustClass: "guardian",
    isInteractive: true,
    ...overrides,
  };
}

describe("requireFreshApproval: non-interactive guardian denial", () => {
  beforeEach(() => {
    checkerRisk = "high";
    thresholdReaderMock.threshold = "medium";
    cellQueryOverride = undefined;
    thresholdReadLog.length = 0;
  });

  test("regular tools are still auto-approved in non-interactive guardian sessions", async () => {
    // Verify that the auto-approve path still works for normal tools
    // at non-high risk levels
    checkerRisk = RiskLevel.Medium;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "bash",
      { command: "echo hello" },
      makeApprovalContext({ isInteractive: false, trustClass: "guardian" }),
    );

    // Regular tools should be auto-approved
    expect(result.isError).toBe(false);
  });

  test("the non-interactive guardian background read consults the channel cell", async () => {
    // Regression: the background auto-approve re-read must carry the same
    // channel-permission cell query as check(). Without it, a Slack guardian
    // turn whose channel cell is Strict would be auto-approved off the looser
    // background global — silently bypassing the cell.
    checkerRisk = RiskLevel.Medium;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";
    cellQueryOverride = {
      adapter: "slack",
      channelType: "dm",
      channelExternalId: "C123",
      contactType: "guardian",
    };

    const executor = new ToolExecutor(makePrompter());
    await executor.execute(
      "bash",
      { command: "echo hello" },
      makeApprovalContext({ isInteractive: false, trustClass: "guardian" }),
    );

    // Both threshold reads happen on this path — the provenance snapshot and
    // the background auto-approve — and BOTH classify as "background" for a
    // non-interactive guardian turn, so a find()-style assertion on the first
    // matching entry can be satisfied by the provenance read alone. Assert
    // the invariant directly instead: every threshold read for the
    // invocation carries the cell query. One cell-less read is a bypass.
    expect(thresholdReadLog.length).toBeGreaterThanOrEqual(2);
    for (const read of thresholdReadLog) {
      expect(read.cellQuery).toEqual(cellQueryOverride);
    }
  });

  test("high-risk tools are denied in non-interactive guardian sessions", async () => {
    checkerRisk = RiskLevel.High;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "bash",
      { command: "echo hello" },
      makeApprovalContext({
        isInteractive: false,
        trustClass: "guardian",
        requireFreshApproval: true,
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("requires user approval");
  });

  test("medium-risk tools are still auto-approved in non-interactive guardian sessions", async () => {
    checkerRisk = RiskLevel.Medium;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "bash",
      { command: "echo hello" },
      makeApprovalContext({ isInteractive: false, trustClass: "guardian" }),
    );

    expect(result.isError).toBe(false);
  });

  test("medium-risk gmail archive is auto-approved in non-interactive guardian sessions", async () => {
    checkerRisk = RiskLevel.Medium;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "gmail_archive",
      { query: "in:inbox", confidence: 0.92 },
      makeApprovalContext({ isInteractive: false, trustClass: "guardian" }),
    );

    expect(result.isError).toBe(false);
  });

  test("high-risk gmail send_draft is denied in non-interactive guardian sessions", async () => {
    checkerRisk = RiskLevel.High;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "gmail_send_draft",
      { draft_id: "draft-123", confidence: 0.99 },
      makeApprovalContext({
        isInteractive: false,
        trustClass: "guardian",
        requireFreshApproval: true,
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("requires user approval");
  });

  test("low-risk tools are still auto-approved in non-interactive guardian sessions", async () => {
    checkerRisk = RiskLevel.Low;
    checkerDecision = "prompt";
    checkerReason = "Needs approval";

    const executor = new ToolExecutor(makePrompter());
    const result = await executor.execute(
      "bash",
      { command: "echo hello" },
      makeApprovalContext({ isInteractive: false, trustClass: "guardian" }),
    );

    expect(result.isError).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Context flag propagation
// ---------------------------------------------------------------------------

describe("requireFreshApproval: context flag propagation", () => {
  beforeEach(() => {
    checkerRisk = "high";
    thresholdReaderMock.threshold = "medium";
  });

  test("regular tools do not set requireFreshApproval", async () => {
    checkerDecision = "allow";
    checkerReason = "Matched trust rule";

    const executor = new ToolExecutor(makePrompter());
    const ctx = makeApprovalContext();
    await executor.execute("bash", { command: "echo hello" }, ctx);

    expect(ctx.requireFreshApproval).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Workflow launch consent: a run_workflow whose capability manifest grants
// side-effecting tools/host functions must prompt at LAUNCH (the manifest is
// model-declared and leaves execute granted tools directly, with no per-call
// check). A read-only run launches silently.
// ---------------------------------------------------------------------------

describe("requireFreshApproval: workflow capability grants", () => {
  beforeEach(() => {
    checkerRisk = "low";
    thresholdReaderMock.threshold = "medium";
    fakeWorkflowRun = null;
  });

  function trackingPrompter(state: { prompted: boolean }): PermissionPrompter {
    const prompter = new PermissionPrompter(() => {});
    prompter.prompt = async () => {
      state.prompted = true;
      return { decision: "allow" };
    };
    prompter.resolveConfirmation = () => {};
    prompter.dispose = () => {};
    return prompter;
  }

  test("run_workflow granting side-effecting tools prompts at launch", async () => {
    // A grant of `bash` would normally auto-allow (mocked check() returns
    // allow); requireFreshApproval promotes it to an interactive prompt.
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "run_workflow",
      { script: "export const meta={};", capabilities: { tools: ["bash"] } },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(true);
    expect(result.isError).toBe(false);
  });

  test.each(["none", "low", "medium"] as const)(
    "run_workflow side-effecting launch prompts at the %s threshold (non-full-access posture)",
    async (threshold) => {
      thresholdReaderMock.threshold = threshold;
      const state = { prompted: false };
      const executor = new ToolExecutor(trackingPrompter(state));
      const ctx = makeApprovalContext();

      const result = await executor.execute(
        "run_workflow",
        { script: "export const meta={};", capabilities: { tools: ["bash"] } },
        ctx,
      );

      expect(ctx.requireFreshApproval).toBe(true);
      expect(state.prompted).toBe(true);
      expect(result.isError).toBe(false);
    },
  );

  test("run_workflow side-effecting launch does NOT prompt at full access (high)", async () => {
    // Full-access posture auto-approves even high-risk tools, so the
    // requireFreshApproval promotion is skipped — the grant auto-allows.
    thresholdReaderMock.threshold = "high";
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "run_workflow",
      { script: "export const meta={};", capabilities: { tools: ["bash"] } },
      ctx,
    );

    // requireFreshApproval is still SET on the context (launch is
    // side-effecting); only the allow → prompt promotion is suppressed.
    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(false);
    expect(result.isError).toBe(false);
  });

  test("a deny rule still blocks a side-effecting launch at full access (high)", async () => {
    // Full access skips the fresh-approval promotion but never overrides an
    // explicit deny — deny rules win regardless of posture.
    checkerDecision = "deny";
    checkerReason = "blocked by rule";
    thresholdReaderMock.threshold = "high";
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "run_workflow",
      { script: "export const meta={};", capabilities: { tools: ["bash"] } },
      ctx,
    );

    expect(state.prompted).toBe(false);
    expect(result.isError).toBe(true);
  });

  test("a deny rule still blocks a side-effecting launch at a normal threshold", async () => {
    checkerDecision = "deny";
    checkerReason = "blocked by rule";
    thresholdReaderMock.threshold = "medium";
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "run_workflow",
      { script: "export const meta={};", capabilities: { tools: ["bash"] } },
      ctx,
    );

    expect(state.prompted).toBe(false);
    expect(result.isError).toBe(true);
  });

  test("a read-only launch (no requireFreshApproval) is unaffected by a normal threshold", async () => {
    // No requireFreshApproval means the allow stands untouched at any posture.
    thresholdReaderMock.threshold = "medium";
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "run_workflow",
      { script: "export const meta={};", capabilities: {} },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
    expect(result.isError).toBe(false);
  });

  test("run_workflow granting host functions prompts at launch", async () => {
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "run_workflow",
      {
        script: "export const meta={};",
        capabilities: { hostFunctions: ["notify"] },
      },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(true);
  });

  test("read-only run_workflow launches silently (no fresh approval, no prompt)", async () => {
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "run_workflow",
      { script: "export const meta={};", capabilities: {} },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
    expect(result.isError).toBe(false);
  });

  test("workflow-mode schedule_create granting side-effecting tools prompts at creation", async () => {
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "schedule_create",
      {
        name: "Nightly writeback",
        mode: "workflow",
        workflow_name: "nightly-report",
        capabilities: { tools: ["bash"] },
      },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(true);
    expect(result.isError).toBe(false);
  });

  test("workflow-mode schedule_create granting host functions prompts at creation", async () => {
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "schedule_create",
      {
        name: "Nightly notify",
        mode: "workflow",
        workflow_name: "nightly-report",
        capabilities: { hostFunctions: ["notify"] },
      },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(true);
  });

  test("workflow-mode schedule_create with a read-only manifest stays silent", async () => {
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    const result = await executor.execute(
      "schedule_create",
      {
        name: "Read-only schedule",
        mode: "workflow",
        workflow_name: "nightly-report",
        capabilities: {},
      },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
    expect(result.isError).toBe(false);
  });

  test("non-workflow schedule_create never gates even with a side-effecting capabilities blob", async () => {
    // The capabilities field is workflow-mode only; an execute-mode schedule
    // must not be promoted to a fresh approval by a stray capabilities object.
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "schedule_create",
      {
        name: "Execute schedule",
        mode: "execute",
        message: "do the thing",
        capabilities: { tools: ["bash"] },
      },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
  });

  test("manage_workflows resume of a side-effecting run requires fresh approval", async () => {
    // The target run's STORED manifest granted tools, so resuming it (which
    // restarts unfinished side-effecting leaves) must re-prompt.
    fakeWorkflowRun = {
      capabilities: { tools: ["bash"] },
      conversationId: "conversation-1",
    };
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "manage_workflows",
      { action: "resume", run_id: "wf-run-1" },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(true);
  });

  test("manage_workflows resume of a read-only run stays silent", async () => {
    fakeWorkflowRun = { capabilities: {}, conversationId: "conversation-1" };
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "manage_workflows",
      { action: "resume", run_id: "wf-run-1" },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
  });

  test("manage_workflows non-resume actions never gate (status of a side-effecting run)", async () => {
    // Even though the run granted tools, status/abort/list_runs are pure
    // control/reads and must stay low-risk and silent.
    fakeWorkflowRun = {
      capabilities: { tools: ["bash"] },
      conversationId: "conversation-1",
    };
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "manage_workflows",
      { action: "status", run_id: "wf-run-1" },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
  });

  test("manage_workflows resume of an unknown run does not gate (run not found)", async () => {
    fakeWorkflowRun = null;
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext();

    await executor.execute(
      "manage_workflows",
      { action: "resume", run_id: "missing" },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
  });

  test("a non-owner resuming another conversation's side-effecting run does NOT gate (no prompt, no existence leak)", async () => {
    // The run is side-effecting but belongs to a different conversation. The
    // tool will hide it as not-found, so the gate must not prompt — otherwise it
    // leaks that the run exists and nags the guardian for a no-op resume.
    fakeWorkflowRun = {
      capabilities: { tools: ["bash"] },
      conversationId: "other-conversation",
    };
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext({
      trustClass: "trusted_contact",
      conversationId: "conversation-1",
    });

    await executor.execute(
      "manage_workflows",
      { action: "resume", run_id: "wf-run-1" },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBeUndefined();
    expect(state.prompted).toBe(false);
  });

  test("a non-owner resuming its OWN side-effecting run still gates", async () => {
    fakeWorkflowRun = {
      capabilities: { tools: ["bash"] },
      conversationId: "conversation-1",
    };
    const state = { prompted: false };
    const executor = new ToolExecutor(trackingPrompter(state));
    const ctx = makeApprovalContext({
      trustClass: "trusted_contact",
      conversationId: "conversation-1",
    });

    await executor.execute(
      "manage_workflows",
      { action: "resume", run_id: "wf-run-1" },
      ctx,
    );

    expect(ctx.requireFreshApproval).toBe(true);
    expect(state.prompted).toBe(true);
  });
});

describe("Tool policy and execution gates", () => {
  beforeAll(() => {
    mock.module("../permissions/checker.js", () => ({
      isDynamicSkillLoadInvocation: () => false,
      classifyRisk: async () => ({
        level: classificationOverride?.riskLevel ?? "low",
        reason: classificationOverride?.reason,
        scopeOptions: classificationOverride?.scopeOptions ?? [],
        allowlistOptions: classificationOverride?.allowlistOptions,
        directoryScopeOptions: classificationOverride?.directoryScopeOptions,
        matchType: classificationOverride?.matchType ?? "unknown",
      }),
      check: async (
        toolName: string,
        input: Record<string, unknown>,
        workingDir: string,
        policyContext?: PolicyContext,
      ) => {
        lastCheckArgs = { toolName, input, workingDir, policyContext };
        if (checkFnOverride) {
          return checkFnOverride(toolName, input, workingDir, policyContext);
        }
        if (checkResultOverride) {
          return checkResultOverride;
        }
        return { decision: "allow", reason: "allowed" };
      },
      generateScopeOptions: () =>
        scopeOptionsOverride ?? [{ label: "/tmp", scope: "/tmp" }],
    }));
    mock.module("../telemetry/tool-usage-store.js", () => ({
      recordToolInvocation: () => {},
      getRecentInvocations: () => [],
      rotateToolInvocations: async () => 0,
    }));
    mock.module("./registry.js", () => ({
      getTool: mockToolLookup,
      resolveTool: mockToolLookup,
      getAllTools: () => (getAllToolsOverride ? getAllToolsOverride() : []),
      // Ownership lives on the registry post-refactor; production reads it via
      // getToolOwner(name) rather than a field on the Tool object. Mirror that by
      // surfacing the optional `owner`-shaped field from the override-produced
      // tool so existing tests can encode owner inline.
      getToolOwner: (name: string) => {
        const t = getToolOverride?.(name);
        return t?.owner;
      },
    }));
  });

  let fakeToolResult: ToolExecutionResult = { content: "ok", isError: false };

  /** Captured arguments from the last check() call, for assertion in tests. */
  let lastCheckArgs:
    | {
        toolName: string;
        input: Record<string, unknown>;
        workingDir: string;
        policyContext?: PolicyContext;
      }
    | undefined;

  /** Optional override for getTool — lets tests supply skill-origin tools. */
  let getToolOverride:
    | ((name: string) =>
        | (Tool & {
            owner?: OwnerInfo;
          })
        | undefined)
    | undefined;

  /** Optional override for getAllTools — lets tests supply a registry snapshot. */
  let getAllToolsOverride: (() => Tool[]) | undefined;

  /** Override the check() result for tests that need to trigger prompting. */
  let checkResultOverride: { decision: string; reason: string } | undefined;

  /** Function override for check() — when set, takes precedence over the static override. */
  let checkFnOverride:
    | ((
        toolName: string,
        input: Record<string, unknown>,
        workingDir: string,
        policyContext?: PolicyContext,
      ) => Promise<{ decision: string; reason: string }>)
    | undefined;

  /** Override for generateScopeOptions — when set, returns this value instead of the default. */
  let scopeOptionsOverride: ScopeOption[] | undefined;

  /**
   * Override for the classification `classifyRisk` returns; when unset the
   * classifier answers low with no reason and no options.
   */
  let classificationOverride:
    | {
        riskLevel: string;
        reason: string;
        scopeOptions: Array<{ pattern: string; label: string }>;
        allowlistOptions?: Array<{
          label: string;
          description: string;
          pattern: string;
        }>;
        directoryScopeOptions?: Array<{ scope: string; label: string }>;
        matchType: string;
      }
    | undefined;

  const mockToolLookup = (name: string) => {
    if (getToolOverride) {
      return getToolOverride(name);
    }
    if (name === "unknown_tool") {
      return undefined;
    }
    return {
      name,
      description: "test tool",
      category: "test",
      defaultRiskLevel: "low",
      input_schema: {},
      execute: async () => fakeToolResult,
    };
  };

  function makeContext(overrides?: Partial<ToolContext>): ToolContext {
    return {
      workingDir: "/tmp/project",
      conversationId: "conversation-1",
      trustClass: "guardian",
      ...overrides,
    };
  }

  function makePrompter(
    prompt: PermissionPrompter["prompt"] = async () => ({ decision: "allow" }),
  ): PermissionPrompter {
    const prompter = new PermissionPrompter(() => {});
    prompter.prompt = prompt;
    return prompter;
  }

  describe("ToolExecutor allowedToolNames gating", () => {
    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      lastCheckArgs = undefined;
      getToolOverride = undefined;
      getAllToolsOverride = undefined;
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      classificationOverride = undefined;
    });

    test("executes normally when allowedToolNames is not set", async () => {
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext(),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("ok");
    });

    test("executes normally when tool is in the allowed set", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["file_read", "file_write", "bash"]);
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(false);
      expect(result.content).toBe("ok");
    });

    test("canonicalizes app-builder create_app alias before active-tool gating", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["app_create"]);
      const result = await executor.execute(
        "create_app",
        { name: "Calculator" },
        makeContext({ allowedToolNames: allowed }),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toBe("ok");
    });

    test("canonicalizes legacy computer_use_press_key alias before active-tool gating", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["computer_use_key"]);
      const result = await executor.execute(
        "computer_use_press_key",
        {
          key: "Space",
          modifiers: ["Command"],
          reasoning: "Open Spotlight",
        },
        makeContext({ allowedToolNames: allowed }),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toBe("ok");
      expect(lastCheckArgs?.toolName).toBe("computer_use_key");
      expect(lastCheckArgs?.input).toEqual({
        key: "cmd+space",
        reasoning: "Open Spotlight",
      });
    });

    test("lowercases legacy computer_use_press_key key-only input", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["computer_use_key"]);
      const result = await executor.execute(
        "computer_use_press_key",
        {
          key: "Space",
          reasoning: "Pause media",
        },
        makeContext({ allowedToolNames: allowed }),
      );

      expect(result.isError).toBe(false);
      expect(lastCheckArgs?.toolName).toBe("computer_use_key");
      expect(lastCheckArgs?.input).toEqual({
        key: "space",
        reasoning: "Pause media",
      });
    });

    test("preserves exact active create_app tool before applying compatibility aliases", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["create_app", "app_create"]);
      const result = await executor.execute(
        "create_app",
        { name: "Custom App" },
        makeContext({ allowedToolNames: allowed }),
      );

      expect(result.isError).toBe(false);
      expect(lastCheckArgs?.toolName).toBe("create_app");
    });

    test("blocks execution when tool is NOT in the allowed set", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["file_read", "bash"]);
      const result = await executor.execute(
        "file_write",
        { path: "test.txt", content: "hello" },
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("not available in this context");
    });

    test("error message includes the blocked tool name and the active set", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["bash"]);
      const result = await executor.execute(
        "file_edit",
        { path: "x" },
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toBe(
        'Tool "file_edit" is not available in this context. Available tools: bash',
      );
    });

    test("empty allowed set blocks all tools", async () => {
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set<string>();
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("file_read");
      expect(result.content).toContain("No tools are active this turn");
    });

    test("unknown tool suggestion list is scoped to allowedToolNames", async () => {
      // Surfacing every globally registered tool would leak tools active in
      // other sessions and misdirect the model to tools it cannot invoke.
      const makeTool = (name: string): Tool =>
        finalizeTool({
          name,
          description: "test tool",
          category: "test",
          defaultRiskLevel: RiskLevel.Low,
          input_schema: { type: "object" as const, properties: {} },
          execute: async () => fakeToolResult,
        });
      getAllToolsOverride = () => [
        makeTool("file_read"),
        makeTool("file_write"),
        makeTool("secret_skill_tool"),
      ];
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["file_read", "file_write"]);
      const result = await executor.execute(
        "unknown_tool",
        { foo: "bar" },
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toBe(
        "Unknown tool: unknown_tool. Available tools: file_read, file_write",
      );
      expect(result.content).not.toContain("secret_skill_tool");
    });

    test("unknown tool name reports 'Unknown tool' even when allowedToolNames is set", async () => {
      // Regression: a hallucinated tool name with allowedToolNames set used to
      // hit the "not currently active. Load the skill that provides this tool
      // first." gate, which sent the model chasing a nonexistent skill. The
      // registry-lookup gate runs first now so the model sees the real list.
      const executor = new ToolExecutor(makePrompter());
      const allowed = new Set(["file_read"]);
      const result = await executor.execute(
        "unknown_tool",
        { foo: "bar" },
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Unknown tool: unknown_tool");
      expect(result.content).not.toContain("not currently active");
    });

    test("inactive skill tool names the owning skill in the load hint", async () => {
      const executor = new ToolExecutor(makePrompter());
      getToolOverride = (name: string) => {
        if (name !== "skill_tool_x") {
          return undefined;
        }
        return {
          name,
          description: "tool from a skill",
          category: "skill",
          defaultRiskLevel: RiskLevel.Low,
          executionTarget: "sandbox" as const,
          owner: { kind: "skill", id: "my-skill" },
          input_schema: { type: "object" as const, properties: {} },
          execute: async () => fakeToolResult,
        };
      };
      const allowed = new Set(["file_read"]);
      const result = await executor.execute(
        "skill_tool_x",
        {},
        makeContext({ allowedToolNames: allowed }),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toBe(
        'Tool "skill_tool_x" is not currently active. Load the "my-skill" skill that provides this tool first.',
      );
    });
  });

  describe("ToolExecutor policy context plumbing", () => {
    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      lastCheckArgs = undefined;
      getToolOverride = undefined;
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      classificationOverride = undefined;
    });

    test("passes PolicyContext with executionTarget for skill-origin tools", async () => {
      getToolOverride = (name: string) => {
        if (name === "unknown_tool") {
          return undefined;
        }
        return {
          name,
          description: "skill tool",
          category: "skill",
          defaultRiskLevel: RiskLevel.Low,
          owner: { kind: "skill", id: "my-skill-123" },
          executionTarget: "sandbox" as const,
          input_schema: { type: "object" as const, properties: {} },
          execute: async () => fakeToolResult,
        };
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "skill_tool",
        { action: "run" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(lastCheckArgs).toBeDefined();
      expect(lastCheckArgs!.policyContext).toEqual({
        conversationId: "conversation-1",
        executionContext: "conversation",
        executionTarget: "sandbox",
        // Origin-scoping signal: buildPolicyContext now copies the turn's trust
        // class onto the PolicyContext so the checker can scope narrow
        // non-interactive auto-grants. requestOrigin/sourceChannel are unset for
        // this interactive turn (omitted — toEqual ignores undefined-valued keys).
        trustClass: "guardian",
        // buildPolicyContext also precomputes the proc-to-skills gate (flag on AND
        // v3 live) so the leaf permission checker can read it without touching
        // config. This test does not mock memory-v3-gate.js, so the real gate runs
        // against the default config and resolves inactive → false.
        procToSkillsActive: false,
      });
    });

    test("passes undefined policyContext for core tools (no origin)", async () => {
      // Default getTool returns core tools with no origin field
      getToolOverride = undefined;

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "test.txt" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(lastCheckArgs).toBeDefined();
      expect(lastCheckArgs!.policyContext).toEqual({
        conversationId: "conversation-1",
        executionContext: "conversation",
        // Trust class is now threaded onto the PolicyContext (see above).
        trustClass: "guardian",
        // Real (unmocked) proc-to-skills gate resolves inactive (see above).
        procToSkillsActive: false,
      });
    });

    test('passes undefined policyContext for tools with origin "core"', async () => {
      getToolOverride = (name: string) => {
        if (name === "unknown_tool") {
          return undefined;
        }
        return {
          name,
          description: "core tool",
          category: "core",
          defaultRiskLevel: RiskLevel.Low,
          executionTarget: "sandbox" as const,
          input_schema: { type: "object" as const, properties: {} },
          execute: async () => fakeToolResult,
        };
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "test.txt" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(lastCheckArgs).toBeDefined();
      expect(lastCheckArgs!.policyContext).toEqual({
        conversationId: "conversation-1",
        executionContext: "conversation",
        // Trust class is now threaded onto the PolicyContext (see above).
        trustClass: "guardian",
        // Real (unmocked) proc-to-skills gate resolves inactive (see above).
        procToSkillsActive: false,
      });
    });

    test('includes executionTarget "host" from skill tool metadata', async () => {
      getToolOverride = (name: string) => {
        if (name === "unknown_tool") {
          return undefined;
        }
        return {
          name,
          description: "host skill tool",
          category: "skill",
          defaultRiskLevel: RiskLevel.Low,
          owner: { kind: "skill", id: "host-skill" },
          executionTarget: "host" as const,
          input_schema: { type: "object" as const, properties: {} },
          execute: async () => fakeToolResult,
        };
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "host_skill_tool",
        { action: "run" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(lastCheckArgs).toBeDefined();
      expect(lastCheckArgs!.policyContext).toEqual({
        conversationId: "conversation-1",
        executionContext: "conversation",
        executionTarget: "host",
        // Trust class is now threaded onto the PolicyContext (see above).
        trustClass: "guardian",
        // Real (unmocked) proc-to-skills gate resolves inactive (see above).
        procToSkillsActive: false,
      });
    });
  });

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // forcePromptSideEffects enforcement (PR 30)
  // ---------------------------------------------------------------------------

  describe("ToolExecutor forcePromptSideEffects enforcement", () => {
    let promptCalled: boolean;

    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      lastCheckArgs = undefined;
      getToolOverride = undefined;
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      classificationOverride = undefined;
      promptCalled = false;
    });

    /**
     * Prompter that tracks whether it was called and always allows.
     */
    function makeTrackingPrompter(): PermissionPrompter {
      return makePrompter(async () => {
        promptCalled = true;
        return { decision: "allow" };
      });
    }

    test("side-effect tool with allow rule is forced to prompt when forcePromptSideEffects is true", async () => {
      // check() returns allow (simulating a matched trust rule)
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "bash",
        { command: "echo hello" },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      // The prompter must have been called despite the allow rule
      expect(promptCalled).toBe(true);
    });

    test("deny decision is preserved (not converted to prompt) even with forcePromptSideEffects", async () => {
      checkResultOverride = {
        decision: "deny",
        reason: "Policy denies this tool",
      };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "bash",
        { command: "rm -rf /" },
        makeContext({ forcePromptSideEffects: true }),
      );

      // Should be denied, not prompted
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Policy denies this tool");
      expect(promptCalled).toBe(false);
    });

    test("non-side-effect tool is unchanged even with forcePromptSideEffects", async () => {
      // check() returns allow for a read-only tool
      checkResultOverride = { decision: "allow", reason: "Allowed by default" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      // Prompter should NOT be called — file_read is not a side-effect tool
      expect(promptCalled).toBe(false);
    });

    test("side-effect tool is auto-allowed when forcePromptSideEffects is false", async () => {
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "file_write",
        { path: "test.txt", content: "data" },
        makeContext({ forcePromptSideEffects: false }),
      );

      expect(result.isError).toBe(false);
      // No prompt — standard behavior when forcePromptSideEffects is off
      expect(promptCalled).toBe(false);
    });

    test("side-effect tool is auto-allowed when forcePromptSideEffects is undefined", async () => {
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "file_edit",
        { path: "test.txt", old_string: "a", new_string: "b" },
        makeContext(), // forcePromptSideEffects not set
      );

      expect(result.isError).toBe(false);
      expect(promptCalled).toBe(false);
    });

    test("all side-effect tool types are forced to prompt", async () => {
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const sideEffectTools = [
        { name: "file_write", input: { path: "x", content: "y" } },
        {
          name: "file_edit",
          input: { path: "x", old_string: "a", new_string: "b" },
        },
        { name: "host_file_write", input: { path: "x", content: "y" } },
        {
          name: "host_file_edit",
          input: { path: "x", old_string: "a", new_string: "b" },
        },
        { name: "bash", input: { command: "echo hi" } },
        { name: "host_bash", input: { command: "echo hi" } },
        { name: "web_fetch", input: { url: "https://example.com" } },
      ];

      for (const { name, input } of sideEffectTools) {
        promptCalled = false;
        const executor = new ToolExecutor(makeTrackingPrompter());
        const result = await executor.execute(
          name,
          input,
          makeContext({ forcePromptSideEffects: true }),
        );
        expect(result.isError).toBe(false);
        expect(promptCalled).toBe(true);
      }
    });

    test("tool that is already prompted is not double-prompted", async () => {
      // check() returns prompt (tool already needs prompting)
      checkResultOverride = {
        decision: "prompt",
        reason: "Medium risk: requires approval",
      };

      let promptCount = 0;
      const countingPrompter = makePrompter(async () => {
        promptCount++;
        return { decision: "allow" };
      });

      const executor = new ToolExecutor(countingPrompter);
      const result = await executor.execute(
        "bash",
        { command: "ls" },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      // Should only prompt once — forcePromptSideEffects doesn't add a second prompt
      // when check() already returned 'prompt'
      expect(promptCount).toBe(1);
    });

    // ── Always-mutating schedule tools ──────────

    test("schedule_delete forces prompt under forcePromptSideEffects", async () => {
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "schedule_delete",
        { id: "sched-1" },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      expect(promptCalled).toBe(true);
    });

    // ── Workspace mode + forcePromptSideEffects interaction ──────────

    test("workspace mode allow → prompt promotion still works for side-effect tools under forcePromptSideEffects", async () => {
      // Simulate workspace mode returning 'allow' for a workspace-scoped file_write
      checkResultOverride = {
        decision: "allow",
        reason: "Workspace-scoped low-risk operation auto-allowed",
      };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "file_write",
        { path: "/tmp/project/test.txt", content: "data" },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      // file_write is a side-effect tool, so forcePromptSideEffects must promote
      // the workspace mode allow → prompt, requiring explicit user approval
      expect(promptCalled).toBe(true);
    });

    test("schedule_create forces prompt under forcePromptSideEffects", async () => {
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "schedule_create",
        {
          name: "test schedule",
          expression: "0 9 * * *",
          message: "test",
        },
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      expect(promptCalled).toBe(true);
    });

    test("schedule_list does NOT force prompt under forcePromptSideEffects", async () => {
      checkResultOverride = { decision: "allow", reason: "Matched trust rule" };

      const executor = new ToolExecutor(makeTrackingPrompter());
      const result = await executor.execute(
        "schedule_list",
        {},
        makeContext({ forcePromptSideEffects: true }),
      );

      expect(result.isError).toBe(false);
      // list is read-only — must NOT trigger forced prompting
      expect(promptCalled).toBe(false);
    });
  });

  describe("integration regressions — prompt payload (PR 11)", () => {
    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      getToolOverride = undefined;
    });

    test("shell command prompt payload carries the classifier's ladder and the scope options", async () => {
      checkResultOverride = {
        decision: "prompt",
        reason: "Medium risk: requires approval",
      };
      // The ladder is the gateway's; the daemon passes it through untouched.
      classificationOverride = {
        riskLevel: "medium",
        reason: "npm install",
        scopeOptions: [],
        allowlistOptions: [
          {
            label: "npm install",
            description: "Exact command",
            pattern: "npm install",
          },
          {
            label: "action:npm",
            description: "Any npm command",
            pattern: "action:npm",
          },
        ],
        matchType: "registry",
      };

      let capturedAllowlist: AllowlistOption[] | undefined;
      let capturedScopes: ScopeOption[] | undefined;
      const prompter = makePrompter(
        async (
          _toolName: string,
          _input: Record<string, unknown>,
          _riskLevel: string,
          allowlistOptions: AllowlistOption[],
          scopeOptions: ScopeOption[],
        ) => {
          capturedAllowlist = allowlistOptions;
          capturedScopes = scopeOptions;
          return { decision: "allow" };
        },
      );

      const executor = new ToolExecutor(prompter);
      await executor.execute(
        "bash",
        { command: "npm install" },
        makeContext({ forcePromptSideEffects: true }),
      );

      // The prompt offers exactly what the classifier produced, in order.
      expect(capturedAllowlist?.map((o) => o.pattern)).toEqual([
        "npm install",
        "action:npm",
      ]);

      // Verify scope options are also passed
      expect(capturedScopes).toBeDefined();
      expect(capturedScopes!.length).toBeGreaterThan(0);
      expect(capturedScopes![0]).toHaveProperty("scope");
    });
  });

  // ---------------------------------------------------------------------------
  // Risk metadata on ToolExecutionResult (PR 5 — scope-ladder-v1)
  // ---------------------------------------------------------------------------

  describe("ToolExecutionResult includes risk metadata from classifier assessment", () => {
    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      lastCheckArgs = undefined;
      getToolOverride = undefined;
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      classificationOverride = undefined;
    });

    test("auto-approved tool result includes risk metadata when classifier assessment exists", async () => {
      classificationOverride = {
        riskLevel: "medium",
        reason: "Writes to a file outside the workspace",
        scopeOptions: [
          { pattern: "file_write:/tmp/test.txt", label: "This file only" },
          { pattern: "file_write:/tmp/**", label: "Anything in tmp/" },
        ],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(result.riskLevel).toBe("medium");
      expect(result.riskReason).toBe("Writes to a file outside the workspace");
      expect(result.riskScopeOptions).toEqual([
        { pattern: "file_write:/tmp/test.txt", label: "This file only" },
        { pattern: "file_write:/tmp/**", label: "Anything in tmp/" },
      ]);
    });

    test("tool result carries the classification's risk metadata even when the classifier produced no options", async () => {
      // classificationOverride is unset: the classifier answered low with no
      // reason and no options, which is what a tool with no dedicated classifier
      // (registry default risk) looks like.
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.riskLevel).toBe("low");
      expect(result.riskScopeOptions).toEqual([]);
      expect(result.riskAllowlistOptions).toBeUndefined();
    });

    test("denied tool result includes risk metadata", async () => {
      checkResultOverride = {
        decision: "deny",
        reason: "Blocked by deny rule",
      };
      classificationOverride = {
        riskLevel: "high",
        reason: "Recursive force delete",
        scopeOptions: [{ pattern: "bash:rm -rf*", label: "rm -rf commands" }],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "bash",
        { command: "rm -rf /" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(true);
      expect(result.riskLevel).toBe("high");
      expect(result.riskReason).toBe("Recursive force delete");
      expect(result.riskScopeOptions).toEqual([
        { pattern: "bash:rm -rf*", label: "rm -rf commands" },
      ]);
    });

    test("prompted-then-approved tool result includes risk metadata", async () => {
      checkResultOverride = {
        decision: "prompt",
        reason: "Medium risk: requires approval",
      };
      classificationOverride = {
        riskLevel: "medium",
        reason: "Package manager installation",
        scopeOptions: [
          { pattern: "bash:npm install*", label: "npm install commands" },
          { pattern: "bash:npm*", label: "All npm commands" },
        ],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "bash",
        { command: "npm install lodash" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toBe("ok");
      expect(result.riskLevel).toBe("medium");
      expect(result.riskReason).toBe("Package manager installation");
      expect(result.riskScopeOptions).toHaveLength(2);
    });

    test("tool result includes riskDirectoryScopeOptions when classifier emits directoryScopeOptions", async () => {
      classificationOverride = {
        riskLevel: "medium",
        reason: "Writes to file in workspace",
        scopeOptions: [
          {
            pattern: "file_write:/workspace/scratch/out.txt",
            label: "This file only",
          },
        ],
        directoryScopeOptions: [
          { scope: "/workspace/scratch", label: "In scratch/" },
          { scope: "/workspace", label: "Anywhere in workspace/" },
          { scope: "everywhere", label: "Everywhere" },
        ],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "/workspace/scratch/out.txt" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      expect(result.riskDirectoryScopeOptions).toEqual([
        { scope: "/workspace/scratch", label: "In scratch/" },
        { scope: "/workspace", label: "Anywhere in workspace/" },
        { scope: "everywhere", label: "Everywhere" },
      ]);
    });

    test("tool result omits riskDirectoryScopeOptions when classifier does not emit directoryScopeOptions", async () => {
      classificationOverride = {
        riskLevel: "low",
        reason: "Read-only operation",
        scopeOptions: [],
        // directoryScopeOptions intentionally omitted
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.riskDirectoryScopeOptions).toBeUndefined();
    });

    test("riskScopeOptions and riskDirectoryScopeOptions are independent — one does not clobber the other", async () => {
      classificationOverride = {
        riskLevel: "medium",
        reason: "Filesystem write",
        scopeOptions: [
          { pattern: "file_write:/tmp/foo.txt", label: "This file" },
        ],
        directoryScopeOptions: [{ scope: "/tmp", label: "Anywhere in tmp/" }],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "/tmp/foo.txt" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.riskScopeOptions).toEqual([
        { pattern: "file_write:/tmp/foo.txt", label: "This file" },
      ]);
      expect(result.riskDirectoryScopeOptions).toEqual([
        { scope: "/tmp", label: "Anywhere in tmp/" },
      ]);
    });

    test("auto-approved tool result includes riskAllowlistOptions when classifier emits them (Minimatch-glob shape for save path)", async () => {
      classificationOverride = {
        riskLevel: "medium",
        reason: "Reads workspace files",
        // Display ladder (regex shape — not for save).
        scopeOptions: [
          { pattern: "^echo\\b.*hello$", label: "echo hello" },
          { pattern: "^echo\\b", label: "echo *" },
        ],
        // Save ladder (Minimatch-glob shape — what gateway matches against).
        allowlistOptions: [
          {
            label: "echo hello",
            description: "This exact command",
            pattern: "echo hello",
          },
          {
            label: "echo *",
            description: "Any echo command",
            pattern: "action:echo",
          },
        ],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      // Both shapes flow through independently — same labels, different patterns.
      expect(result.riskScopeOptions).toEqual([
        { pattern: "^echo\\b.*hello$", label: "echo hello" },
        { pattern: "^echo\\b", label: "echo *" },
      ]);
      expect(result.riskAllowlistOptions).toEqual([
        {
          label: "echo hello",
          description: "This exact command",
          pattern: "echo hello",
        },
        {
          label: "echo *",
          description: "Any echo command",
          pattern: "action:echo",
        },
      ]);
    });

    test("riskAllowlistOptions is undefined when classifier did not produce allowlist (e.g. web-risk classifier)", async () => {
      classificationOverride = {
        riskLevel: "low",
        reason: "GET request to public URL",
        scopeOptions: [
          { pattern: "https://example.com/.*", label: "example.com" },
        ],
        // allowlistOptions intentionally omitted — some classifiers don't emit them.
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(false);
      // Display ladder still flows; save ladder is absent so the client must
      // fall back to a synthesized option (or omit save).
      expect(result.riskScopeOptions).toEqual([
        { pattern: "https://example.com/.*", label: "example.com" },
      ]);
      expect(result.riskAllowlistOptions).toBeUndefined();
    });

    test("riskAllowlistOptions is undefined when the classifier produced none", async () => {
      // classificationOverride is unset: no allowlist options on the answer.
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "README.md" },
        makeContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.riskScopeOptions).toEqual([]);
      expect(result.riskAllowlistOptions).toBeUndefined();
    });

    test("denied tool result still carries riskAllowlistOptions for the rule editor save path", async () => {
      checkResultOverride = {
        decision: "deny",
        reason: "Blocked by deny rule",
      };
      classificationOverride = {
        riskLevel: "high",
        reason: "Recursive force delete",
        scopeOptions: [{ pattern: "^rm\\s+-rf", label: "rm -rf *" }],
        allowlistOptions: [
          {
            label: "rm -rf *",
            description: "Any rm -rf command",
            pattern: "action:rm",
          },
        ],
        matchType: "registry",
      };

      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        { path: "anything" },
        makeContext({ requireFreshApproval: true }),
      );

      expect(result.isError).toBe(true);
      expect(result.riskAllowlistOptions).toEqual([
        {
          label: "rm -rf *",
          description: "Any rm -rf command",
          pattern: "action:rm",
        },
      ]);
    });
  });

  describe("computePerToolTimeoutMs ask_question budget", () => {
    // Regression guard: ask_question blocks on user input inside execute() via
    // QuestionPrompter, which waits up to questionResponseTimeoutSec. The
    // executor's generic toolExecutionTimeoutSec wrapper must give ask_question a
    // budget strictly larger than that prompt timeout — otherwise the wrapper
    // fires first and orphans the still-pending prompt behind the confusing "may
    // still be running in the background" error. These assertions fail if the
    // special case is removed and ask_question falls back to the generic budget,
    // or if the executor budget and the prompter timeout drift onto different
    // config knobs.
    test("execution-timeout budget exceeds the prompt's own questionResponseTimeoutSec", () => {
      const { questionResponseTimeoutSec } = getConfig().timeouts;
      const askQuestionBudgetMs = computePerToolTimeoutMs("ask_question", {});

      expect(askQuestionBudgetMs).toBeGreaterThan(
        questionResponseTimeoutSec * 1000,
      );
      expect(askQuestionBudgetMs).toBe((questionResponseTimeoutSec + 5) * 1000);
    });

    test("the generic budget that would otherwise apply is shorter than the prompt timeout", () => {
      const { questionResponseTimeoutSec } = getConfig().timeouts;
      const genericBudgetMs = computePerToolTimeoutMs("some_other_tool", {});

      // This is the collision the ask_question special case fixes: the generic
      // execution-timeout budget is shorter than the prompter's own wait, so
      // without the special case the wrapper trips first.
      expect(genericBudgetMs).toBeLessThan(questionResponseTimeoutSec * 1000);
    });
  });

  describe("ToolExecutor thrown-value rendering", () => {
    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      getToolOverride = undefined;
      getAllToolsOverride = undefined;
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      classificationOverride = undefined;
    });

    function throwingTool(name: string, thrown: unknown): void {
      getToolOverride = (n: string) =>
        n === name
          ? {
              name,
              description: "throwing tool",
              category: "test",
              defaultRiskLevel: RiskLevel.Low,
              executionTarget: "sandbox" as const,
              input_schema: { type: "object" as const, properties: {} },
              execute: async () => {
                throw thrown;
              },
            }
          : undefined;
    }

    test("a tagged AbortReason renders as a cancellation, not [object Object]", async () => {
      throwingTool("web_search", createAbortReason("user_cancel", "test"));
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute("web_search", {}, makeContext());

      expect(result.isError).toBe(true);
      expect(result.content).toBe(
        "Tool execution was cancelled (user_cancel).",
      );
      expect(result.content).not.toContain("[object Object]");
    });

    test("an AbortError carrying a tagged reason names the cancellation kind", async () => {
      const err = Object.assign(new Error("The operation was aborted"), {
        name: "AbortError",
        reason: createAbortReason("preempted_by_new_message", "test"),
      });
      throwingTool("web_search", err);
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute("web_search", {}, makeContext());

      expect(result.isError).toBe(true);
      expect(result.content).toBe(
        "Tool execution was cancelled (preempted_by_new_message).",
      );
    });

    test("a thrown plain object renders as JSON, not [object Object]", async () => {
      throwingTool("web_search", { status: 429, error: "rate_limited" });
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute("web_search", {}, makeContext());

      expect(result.isError).toBe(true);
      expect(result.content).toContain('{"status":429,"error":"rate_limited"}');
      expect(result.content).not.toContain("[object Object]");
    });

    test("a thrown string passes through unchanged", async () => {
      throwingTool("web_search", "boom");
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute("web_search", {}, makeContext());

      expect(result.isError).toBe(true);
      expect(result.content).toContain("unexpected error: boom");
    });
  });

  describe("ToolExecutor input-schema validation gate", () => {
    beforeEach(() => {
      fakeToolResult = { content: "ok", isError: false };
      getToolOverride = undefined;
      getAllToolsOverride = undefined;
      checkResultOverride = undefined;
      checkFnOverride = undefined;
      classificationOverride = undefined;
    });

    /**
     * Registry-shaped tool with an explicit owner and an execute that records
     * the input it actually received (undefined until the tool runs).
     */
    function ownedTool(
      name: string,
      ownerKind: OwnerKind,
    ): { seenInput: () => Record<string, unknown> | undefined } {
      let seen: Record<string, unknown> | undefined;
      getToolOverride = (n: string) =>
        n === name
          ? {
              ...finalizeTool({
                name,
                description: "owned tool",
                category: "test",
                defaultRiskLevel: RiskLevel.Low,
                executionTarget: "sandbox" as const,
                input_schema: { type: "object" as const, properties: {} },
                execute: async (input: Record<string, unknown>) => {
                  seen = input;
                  return fakeToolResult;
                },
              }),
              owner: { kind: ownerKind, id: ownerKind },
            }
          : undefined;
      return { seenInput: () => seen };
    }

    test("malformed input for a built-in tool returns a clean error without executing", async () => {
      const probe = ownedTool("file_write", "default");
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_write",
        { path: 42, content: "hello" },
        makeContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Invalid input for tool "file_write"');
      expect(result.content).toContain("path:");
      expect(probe.seenInput()).toBeUndefined();
    });

    test("valid input executes with catch-recovered data, unknown keys intact", async () => {
      const probe = ownedTool("file_read", "default");
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_read",
        {
          path: "a.txt",
          start_index: "not-a-number",
          activity: "Reading a file",
        },
        makeContext(),
      );

      expect(result.isError).toBe(false);
      expect(probe.seenInput()).toEqual({
        path: "a.txt",
        activity: "Reading a file",
      });
    });

    test("a non-default owner shadowing a registered name skips registry validation", async () => {
      const probe = ownedTool("file_write", "workspace");
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_write",
        { path: 42 },
        makeContext(),
      );

      expect(result.isError).toBe(false);
      expect(probe.seenInput()).toEqual({ path: 42 });
    });

    test("a built-in tool with no registered schema executes unchanged", async () => {
      const probe = ownedTool("web_search", "default");
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "web_search",
        { query: 42 },
        makeContext(),
      );

      expect(result.isError).toBe(false);
      expect(probe.seenInput()).toEqual({ query: 42 });
    });

    test("malformed input for a sensitive tool fails validation before any grant flow", async () => {
      // An unknown actor invoking a sensitive built-in normally routes into the
      // scoped-grant machinery inside checkPreExecutionGates. Malformed input
      // must short-circuit BEFORE that point — the validation error proves the
      // call never reached grant consumption or guardian escalation.
      const probe = ownedTool("file_write", "default");
      const executor = new ToolExecutor(makePrompter());
      const result = await executor.execute(
        "file_write",
        { path: 42 },
        makeContext({ trustClass: "unknown" }),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Invalid input for tool "file_write"');
      expect(result.content).not.toContain("guardian");
      expect(probe.seenInput()).toBeUndefined();
    });
  });
});
