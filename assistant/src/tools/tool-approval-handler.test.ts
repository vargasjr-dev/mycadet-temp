import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import {
  installThresholdReaderMock,
  resetThresholdReaderMock,
  thresholdReaderMock,
} from "../__tests__/gateway-threshold-reader-mock.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { seedContactChannel } from "../__tests__/helpers/seed-contact-channel.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import {
  mintGrantFromDecision,
  type MintGrantParams,
} from "../approvals/approval-primitive.js";
import { applyGuardianDecision } from "../approvals/guardian-decision-primitive.js";
import type { ActorContext } from "../approvals/guardian-request-resolvers.js";
import {
  getRegisteredKinds,
  getResolver,
} from "../approvals/guardian-request-resolvers.js";
import { getConfig } from "../config/loader.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { scopedApprovalGrants } from "../persistence/schema/guardian.js";
import { bridgeConfirmationRequestToGuardian } from "../runtime/confirmation-request-guardian-bridge.js";
import { resolveRoutingState } from "../runtime/trust-context-resolver.js";
import { computeToolApprovalDigest } from "../security/tool-approval-digest.js";
import { createGuardianGatewaySim } from "../test-support/guardian-gateway-sim.js";
import {
  type ApprovalCellThreshold,
  buildInactiveToolMessage,
  resolveInlineGrantWaitMs,
  resolveSensitiveToolDecision,
  sensitiveToolReach,
  TC_GRANT_WAIT_MAX_MS,
  ToolApprovalHandler,
  waitForInlineGrant,
} from "./tool-approval-handler.js";
import type { ToolContext } from "./types.js";

const testDir = process.env.CADET_WORKSPACE_DIR!;

// Mock verification control-plane policy -- not targeting control-plane by default
mock.module("./verification-control-plane-policy.js", () => ({
  enforceVerificationControlPlanePolicy: () => ({ denied: false }),
}));

// Mock task run rules — no task run rules by default
mock.module("../tasks/ephemeral-permissions.js", () => ({
  getTaskRunRules: () => [],
}));

// Mock tool registry — return a fake tool for 'bash'
const fakeTool = {
  name: "bash",
  description: "Run a shell command",
  category: "shell",
  defaultRiskLevel: "high",
  input_schema: {},
  execute: async () => ({ content: "ok", isError: false }),
};

/** Same tool class as `fakeTool`, but reaching the guardian's own machine. */
const fakeHostTool = {
  ...fakeTool,
  name: "host_bash",
  executionTarget: "host" as const,
};

/**
 * A skill shadowing a core side-effect name. A novel third-party tool name is
 * not a side-effect tool at all, so it never reaches the floor — shadowing is
 * the case where an unvetted manifest lands on a liftable invocation.
 */
const fakeSkillTool = {
  ...fakeTool,
  name: "document_create",
  category: "documents",
};

const fakeTools: Record<string, typeof fakeTool> = {
  bash: fakeTool,
  host_bash: fakeHostTool,
  document_create: fakeSkillTool,
  acme_send: { ...fakeTool, name: "acme_send", category: "messaging" },
  ws_deploy: { ...fakeTool, name: "ws_deploy", category: "workspace" },
  mcp_lookup: { ...fakeTool, name: "mcp_lookup", category: "mcp" },
  file_write: { ...fakeTool, name: "file_write", category: "filesystem" },
  web_fetch: { ...fakeTool, name: "web_fetch", category: "network" },
};

/** Registry ownership per tool — drives the extension-owned gate checks. */
const toolOwners: Record<string, { kind: string; id: string }> = {
  document_create: { kind: "skill", id: "some-skill" },
  acme_send: { kind: "skill", id: "some-skill" },
  ws_deploy: { kind: "workspace", id: "tools/ws-deploy.ts" },
  mcp_lookup: { kind: "mcp", id: "some-server" },
};

/**
 * Per-test owner override for `file_write`, for the workspace-override-of-a-
 * core-name case. `undefined` = unowned built-in, the lift tests' baseline.
 */
let fileWriteOwner: { kind: string; id: string } | undefined;

mock.module("./registry.js", () => ({
  getTool: (name: string) => fakeTools[name],
  resolveTool: (name: string) => fakeTools[name],
  getAllTools: () => Object.values(fakeTools),
  getToolOwner: (name: string) =>
    name === "file_write" && fileWriteOwner ? fileWriteOwner : toolOwners[name],
}));

// Mock the dynamic-skill predicate so isSensitiveTool's skill_load branch is
// exercised without a real skill catalog: "dynamic-skill" is an inline-command
// load, anything else is plain.
/** Whether the owning skill of the tool under test reports as first-party. */
let skillOwnerBundled = false;

mock.module("../permissions/checker.js", () => ({
  isDynamicSkillLoadInvocation: (
    _name: string,
    input: Record<string, unknown>,
  ) => input?.skill === "dynamic-skill",
  isToolOwnerSkillBundled: () => skillOwnerBundled,
}));

// The channel permission-matrix cell is a gateway IPC call; the shared mock
// makes it per-test controllable and counts lookups.
installThresholdReaderMock();

// Capture tool-audit terminal calls so tests can assert on denied/error outcomes
// the way they previously asserted on emitted lifecycle events.
const auditCalls: {
  denied: Array<
    Parameters<
      typeof import("../persistence/tool-audit.js").recordToolDenied
    >[0]
  >;
  error: Array<
    Parameters<typeof import("../persistence/tool-audit.js").recordToolError>[0]
  >;
  executed: Array<
    Parameters<
      typeof import("../persistence/tool-audit.js").recordToolExecuted
    >[0]
  >;
  prompted: Array<unknown>;
  decided: Array<{ entry: unknown; outcome: string }>;
} = {
  denied: [],
  error: [],
  executed: [],
  prompted: [],
  decided: [],
};
mock.module("../persistence/tool-audit.js", () => ({
  recordToolDenied: (e: any) => auditCalls.denied.push(e),
  recordToolError: (e: any) => auditCalls.error.push(e),
  recordToolExecuted: (e: any) => auditCalls.executed.push(e),
  recordToolPermissionPrompted: (e: any) => auditCalls.prompted.push(e),
  recordToolPermissionDecided: (e: any, outcome: string) =>
    auditCalls.decided.push({ entry: e, outcome }),
}));

function resetAuditCalls(): void {
  auditCalls.denied.length = 0;
  auditCalls.error.length = 0;
  auditCalls.executed.length = 0;
  auditCalls.prompted.length = 0;
  auditCalls.decided.length = 0;
}

await initializeDb();

function clearTables(): void {
  const db = getDb();
  db.delete(scopedApprovalGrants).run();
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
  const now = Date.now();
  getSqlite().run(
    "INSERT INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)",
    ["conv-1", now, now],
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mintParams(overrides: Partial<MintGrantParams> = {}): MintGrantParams {
  const futureExpiry = Date.now() + 60_000;
  return {
    scopeMode: "tool_signature",
    requestChannel: "telegram",
    decisionChannel: "telegram",
    expiresAt: futureExpiry,
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: testDir,
    conversationId: "conv-1",
    assistantId: "self",
    requestId: "req-1",
    trustClass: "trusted_contact",
    ...overrides,
  };
}

// ===========================================================================
// TESTS
// ===========================================================================

describe("ToolApprovalHandler / pre-exec gate grant check", () => {
  const handler = new ToolApprovalHandler();

  beforeEach(() => {
    clearTables();
    resetAuditCalls();
  });

  test("untrusted actor + matching tool_signature grant -> allow", async () => {
    const toolName = "bash";
    const input = { command: "ls -la" };
    const digest = computeToolApprovalDigest(toolName, input);

    // Mint a grant that matches the invocation
    const mintResult = mintGrantFromDecision(
      mintParams({
        scopeMode: "tool_signature",
        toolName,
        inputDigest: digest,
      }),
    );
    expect(mintResult.ok).toBe(true);

    const context = makeContext({ trustClass: "trusted_contact" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
    // No permission_denied should have been recorded
    expect(auditCalls.denied.length).toBe(0);
  });

  test("untrusted actor + no matching grant -> deny with guardian_approval_required", async () => {
    const toolName = "bash";
    const input = { command: "rm -rf /" };

    const context = makeContext({ trustClass: "unknown" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.isError).toBe(true);
    expect(result.result.content).toContain("guardian approval");

    // A permission_denied should have been recorded
    expect(auditCalls.denied.length).toBe(1);
  });

  test("unverified_channel actor + matching grant -> allow", async () => {
    const toolName = "bash";
    const input = { command: "echo hello" };
    const digest = computeToolApprovalDigest(toolName, input);

    mintGrantFromDecision(
      mintParams({
        scopeMode: "tool_signature",
        toolName,
        inputDigest: digest,
      }),
    );

    const context = makeContext({ trustClass: "unknown" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });

  test("unverified_channel actor + no grant -> deny", async () => {
    const toolName = "bash";
    const input = { command: "deploy" };

    const context = makeContext({ trustClass: "unknown" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.content).toContain("verified channel identity");
  });

  test("grant is one-time: second invocation with same input denied", async () => {
    const toolName = "bash";
    const input = { command: "ls" };
    const digest = computeToolApprovalDigest(toolName, input);

    mintGrantFromDecision(
      mintParams({
        scopeMode: "tool_signature",
        toolName,
        inputDigest: digest,
      }),
    );

    const context = makeContext({ trustClass: "unknown" });

    // First invocation — should consume the grant and allow
    const first = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );
    expect(first.allowed).toBe(true);

    // Second invocation — grant already consumed, should deny
    const second = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );
    expect(second.allowed).toBe(false);
  });

  test("grant with mismatched input digest -> deny", async () => {
    const toolName = "bash";
    const grantInput = { command: "ls" };
    const invokeInput = { command: "rm -rf /" };
    const grantDigest = computeToolApprovalDigest(toolName, grantInput);

    mintGrantFromDecision(
      mintParams({
        scopeMode: "tool_signature",
        toolName,
        inputDigest: grantDigest,
      }),
    );

    const context = makeContext({ trustClass: "unknown" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      invokeInput,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
  });

  test("expired grant -> deny", async () => {
    const toolName = "bash";
    const input = { command: "ls" };
    const digest = computeToolApprovalDigest(toolName, input);
    const pastExpiry = Date.now() - 60_000;

    mintGrantFromDecision(
      mintParams({
        scopeMode: "tool_signature",
        toolName,
        inputDigest: digest,
        expiresAt: pastExpiry,
      }),
    );

    const context = makeContext({ trustClass: "unknown" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
  });

  test("guardian actor bypasses grant check entirely (no grant needed)", async () => {
    const toolName = "bash";
    const input = { command: "deploy" };

    // No grants minted at all
    const context = makeContext({ trustClass: "guardian" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    // Guardian should pass through — the untrusted gate is not triggered
    expect(result.allowed).toBe(true);
  });

  test("guardian actor role (desktop) bypasses grant check", async () => {
    const toolName = "bash";
    const input = { command: "deploy" };

    const context = makeContext({ trustClass: "guardian" });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });

  test("grant with matching request_id scope -> allow", async () => {
    const toolName = "bash";
    const input = { command: "ls" };

    mintGrantFromDecision(
      mintParams({
        scopeMode: "request_id",
        requestId: "req-1",
      }),
    );

    const context = makeContext({
      trustClass: "trusted_contact",
      requestId: "req-1",
    });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });

  test("grant with context fields (conversationId) must match", async () => {
    const toolName = "bash";
    const input = { command: "ls" };
    const digest = computeToolApprovalDigest(toolName, input);

    mintGrantFromDecision(
      mintParams({
        scopeMode: "tool_signature",
        toolName,
        inputDigest: digest,
        conversationId: "conv-other",
      }),
    );

    // Context conversationId does not match the grant's conversationId
    const context = makeContext({
      trustClass: "unknown",
      conversationId: "conv-1",
    });
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
  });

  test("non-voice channel denial is instant (no retry polling)", async () => {
    const toolName = "bash";
    const input = { command: "rm -rf /" };

    // executionChannel defaults to undefined (non-voice)
    const context = makeContext({
      trustClass: "unknown",
      executionChannel: "telegram",
    });

    const start = Date.now();
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );
    const elapsed = Date.now() - start;

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.content).toContain("guardian approval");
    // Non-voice denials should be nearly instant — no 10s retry polling
    expect(elapsed).toBeLessThan(500);
  });

  test("voice channel with delayed grant succeeds via retry polling", async () => {
    const toolName = "bash";
    const input = { command: "echo hello" };
    const digest = computeToolApprovalDigest(toolName, input);

    // Mint the grant after 300ms — the voice retry polling should find it
    setTimeout(() => {
      mintGrantFromDecision(
        mintParams({
          scopeMode: "tool_signature",
          toolName,
          inputDigest: digest,
        }),
      );
    }, 300);

    const context = makeContext({
      trustClass: "unknown",
      executionChannel: "phone",
    });

    const start = Date.now();
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );
    const elapsed = Date.now() - start;

    expect(result.allowed).toBe(true);
    // Should have taken at least ~300ms (the minting delay) but not the full 10s
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(5_000);
  });

  test("voice channel abort returns Cancelled instead of guardian_approval_required", async () => {
    const toolName = "bash";
    const input = { command: "deploy --force" };

    const controller = new AbortController();
    // Abort after 200ms to simulate voice barge-in
    setTimeout(() => controller.abort(), 200);

    const context = makeContext({
      trustClass: "unknown",
      executionChannel: "phone",
      signal: controller.signal,
    });

    const start = Date.now();
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      context,
      "high",
      Date.now(),
    );
    const elapsed = Date.now() - start;

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    // Should return 'Cancelled', not a guardian_approval_required message
    expect(result.result.content).toBe("Cancelled");
    expect(result.result.isError).toBe(true);
    // Should exit promptly after the abort signal, not wait full 10s
    expect(elapsed).toBeLessThan(2_000);

    // The recorded terminal should be an error with 'Cancelled', not a denial
    expect(auditCalls.error.length).toBeGreaterThanOrEqual(1);
    expect(auditCalls.denied.length).toBe(0);
    const lastError = auditCalls.error[auditCalls.error.length - 1];
    expect(lastError.errorMessage).toBe("Cancelled");
    expect(lastError.isExpected).toBe(true);
  });

  test("trusted contact requires grant for sandboxed side-effect tools", async () => {
    const result = await handler.checkPreExecutionGates(
      "bash",
      { command: "echo hello" },
      makeContext({ trustClass: "trusted_contact" }),
      "high",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    expect(auditCalls.denied).toHaveLength(1);
  });
});

describe("sensitiveToolReach", () => {
  test("reach is a property of the tool and execution target", () => {
    // Side-effect tools reach the sandbox wherever they run…
    expect(sensitiveToolReach("bash", "sandbox")).toBe("sandbox");
    expect(sensitiveToolReach("file_write", "sandbox")).toBe("sandbox");
    // …read-only tools reach only when they execute on the host…
    expect(sensitiveToolReach("web_search", "host")).toBe("host");
    expect(sensitiveToolReach("web_search", "sandbox")).toBe("none");
    // …and UI surface tools are exempt even on the host target.
    expect(sensitiveToolReach("ui_show", "host")).toBe("none");
    expect(sensitiveToolReach("ui_update", "host")).toBe("none");
    expect(sensitiveToolReach("ui_dismiss", "host")).toBe("none");
  });

  test("an inline-command (dynamic) skill_load reaches the host; a plain one is not sensitive", () => {
    // skill_load is not a side-effect tool, but a load that executes embedded
    // shell at load time must pass through the capability floor — so a
    // non-guardian's dynamic load escalates to the guardian, Full-access-proof.
    expect(
      sensitiveToolReach("skill_load", "sandbox", { skill: "dynamic-skill" }),
    ).toBe("host");
    expect(
      sensitiveToolReach("skill_load", "sandbox", { skill: "plain-skill" }),
    ).toBe("none");
    // Without input, skill_load falls back to the name/target rule.
    expect(sensitiveToolReach("skill_load", "sandbox")).toBe("none");
  });

  test("an out-of-workspace file_read reaches the host; an in-workspace one is not sensitive", () => {
    const workingDir = mkdtempSync(join(tmpdir(), "sensitive-tool-test-"));
    try {
      // Out-of-workspace file access is host-equivalent: the host-fallback
      // path policy executes the escape, so it carries the host capability
      // floor even for the read-only sandbox tool.
      expect(
        sensitiveToolReach(
          "file_read",
          "sandbox",
          { path: "/etc/hosts" },
          workingDir,
        ),
      ).toBe("host");
      expect(
        sensitiveToolReach(
          "file_read",
          "sandbox",
          { path: "notes.txt" },
          workingDir,
        ),
      ).toBe("none");
      // `path` is the executed field — a benign `file_path` must not mask it.
      expect(
        sensitiveToolReach(
          "file_read",
          "sandbox",
          { path: "/etc/hosts", file_path: "notes.txt" },
          workingDir,
        ),
      ).toBe("host");
      // Container-style /workspace paths remap to the workspace.
      expect(
        sensitiveToolReach(
          "file_read",
          "sandbox",
          { path: "/workspace/notes.txt" },
          workingDir,
        ),
      ).toBe("none");
      // Without a workingDir the boundary is unknown — name/target rule only.
      expect(
        sensitiveToolReach("file_read", "sandbox", { path: "/etc/hosts" }),
      ).toBe("none");
      // Containerized installs keep the hard execution boundary, so the
      // escape never executes and does not need the floor.
      process.env.IS_CONTAINERIZED = "true";
      try {
        expect(
          sensitiveToolReach(
            "file_read",
            "sandbox",
            { path: "/etc/hosts" },
            workingDir,
          ),
        ).toBe("none");
      } finally {
        delete process.env.IS_CONTAINERIZED;
      }
    } finally {
      rmSync(workingDir, { recursive: true, force: true });
    }
  });
});

describe("resolveSensitiveToolDecision / CapabilitySet floor × approval cell", () => {
  const cellThresholds: Array<ApprovalCellThreshold | undefined> = [
    undefined,
    "none",
    "low",
    "medium",
    "high",
  ];
  /** The cells that authorize something, and so can lift the floor. */
  const liftingThresholds: ApprovalCellThreshold[] = ["low", "medium", "high"];

  test("no cell and a none cell both leave the escalate floor standing", () => {
    for (const cellThreshold of [undefined, "none"] as const) {
      expect(
        resolveSensitiveToolDecision({
          reach: "sandbox",
          cellThreshold,
          sensitiveToolApproval: "escalate-and-wait",
        }),
      ).toBe("escalate-and-wait");
    }
  });

  test("a cell that authorizes something lifts the escalate floor", () => {
    for (const cellThreshold of liftingThresholds) {
      expect(
        resolveSensitiveToolDecision({
          reach: "sandbox",
          cellThreshold,
          sensitiveToolApproval: "escalate-and-wait",
        }),
      ).toBe("proceed");
    }
  });

  // A room-level posture says what the assistant may do in that room. It is
  // never a grant of the owner's own machine or accounts, so no cell at any
  // cascade level reaches past the sandbox.
  test("host reach is never lifted, at any cell threshold", () => {
    for (const cellThreshold of cellThresholds) {
      expect(
        resolveSensitiveToolDecision({
          reach: "host",
          cellThreshold,
          sensitiveToolApproval: "escalate-and-wait",
        }),
      ).toBe("escalate-and-wait");
    }
  });

  // An actor with no established identity has no cell to stand on: the matrix
  // is keyed by contact type, and "unknown" is the absence of one. No cell at
  // any cascade level may turn that into permission to act.
  test("deny is absolute — no cell threshold lifts it", () => {
    for (const cellThreshold of cellThresholds) {
      for (const reach of ["sandbox", "host"] as const) {
        expect(
          resolveSensitiveToolDecision({
            reach,
            cellThreshold,
            sensitiveToolApproval: "deny",
          }),
        ).toBe("deny");
      }
    }
  });

  test("self capability proceeds for sensitive tools (lane-B policy governs downstream)", () => {
    for (const cellThreshold of cellThresholds) {
      for (const reach of ["sandbox", "host"] as const) {
        expect(
          resolveSensitiveToolDecision({
            reach,
            cellThreshold,
            sensitiveToolApproval: "self",
          }),
        ).toBe("proceed");
      }
    }
  });

  test("non-sensitive tools proceed regardless of the capability floor", () => {
    for (const sensitiveToolApproval of [
      "self",
      "escalate-and-wait",
      "deny",
    ] as const) {
      expect(
        resolveSensitiveToolDecision({
          reach: "none",
          cellThreshold: undefined,
          sensitiveToolApproval,
        }),
      ).toBe("proceed");
    }
  });
});

describe("ToolApprovalHandler / approval cell lifts the sensitive-tool floor", () => {
  const handler = new ToolApprovalHandler();
  /** An ordinary workspace write: sandbox reach, and nothing excludes it. */
  const toolName = "file_write";
  const input = { path: "notes/todo.md", content: "x" };

  /**
   * A contact in a room, with no `requesterExternalUserId` — escalation needs
   * one, so when the floor stands the gate takes the generic denial path
   * instead of reaching for the guardian-request machinery. That keeps these
   * tests on the gate's own decision.
   */
  function channelContext(overrides: Partial<ToolContext> = {}): ToolContext {
    return makeContext({
      trustClass: "trusted_contact",
      executionChannel: "telegram",
      channelPermissionChannelId: "C-room",
      ...overrides,
    });
  }

  function cell(threshold: string) {
    return { ok: true, resolved: { threshold, scope: "channel" } } as const;
  }

  beforeEach(() => {
    clearTables();
    resetAuditCalls();
    resetThresholdReaderMock();
    skillOwnerBundled = false;
    fileWriteOwner = undefined;
  });

  test.each(["low", "medium", "high"])(
    "a %s cell lifts the floor — no scoped grant required",
    async (threshold) => {
      thresholdReaderMock.cell = cell(threshold);

      const result = await handler.checkPreExecutionGates(
        toolName,
        input,
        channelContext(),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(true);
      if (!result.allowed) {
        return;
      }
      // Not "approved via a grant" — the gate stepped out of the grant
      // mechanism entirely and handed off to the risk/threshold policy.
      expect(result.grantConsumed).toBeFalsy();
      expect(auditCalls.denied.length).toBe(0);
    },
  );

  test("a none cell authorizes nothing — the floor stands", async () => {
    thresholdReaderMock.cell = cell("none");

    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.content).toContain("requires guardian approval");
  });

  // Fail closed: an unreadable cell is indistinguishable from a strict one, so
  // a gateway outage must never widen what a channel actor may do.
  test("a failed cell lookup does not lift the floor", async () => {
    thresholdReaderMock.cell = { ok: false };

    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
  });

  // The matrix is keyed by contact type, and "unknown" is the absence of one.
  test("an unknown actor stays fail-closed even under a full-access cell", async () => {
    thresholdReaderMock.cell = cell("high");

    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      channelContext({ trustClass: "unknown" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.content).toContain("verified channel identity");
    // Nothing to resolve: no cell can lift an absolute deny.
    expect(thresholdReaderMock.cellLookups).toBe(0);
  });

  // The cell says what the assistant may do in a room, not what a contact may
  // do to the owner's machine. `host_bash` is the same tool class as `bash`
  // and the same Full-access cell — only the reach differs.
  test("a full-access cell does not lift a host-reach tool", async () => {
    thresholdReaderMock.cell = cell("high");

    const result = await handler.checkPreExecutionGates(
      "host_bash",
      { command: "ls" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.content).toContain("requires guardian approval");
    // Host reach is decided before the cell matters, so nothing is looked up.
    expect(thresholdReaderMock.cellLookups).toBe(0);
  });

  // Each of these is a way back out of the sandbox, so a cell that lifted any
  // one of them would lift the others by the back door. Excluding only some
  // would read as safe while leaving the path open.
  describe("what no cell lifts, even at Full access", () => {
    beforeEach(() => {
      thresholdReaderMock.cell = cell("high");
    });

    async function expectFloored(
      toolName: string,
      toolInput: Record<string, unknown>,
    ) {
      const result = await handler.checkPreExecutionGates(
        toolName,
        toolInput,
        channelContext(),
        "low",
        Date.now(),
      );
      expect(result.allowed).toBe(false);
      if (result.allowed) {
        return;
      }
      expect(result.result.content).toContain("requires guardian approval");
      // Excluded before the cell matters, so nothing is looked up.
      expect(thresholdReaderMock.cellLookups).toBe(0);
    }

    // Running code in the workspace is how you write everything else in it.
    // A room cell cannot lift bash. A contact-level ceiling can; that path
    // is covered in the contact-ceiling describe below.
    test("sandbox bash", async () => {
      await expectFloored("bash", { command: "ls" });
    });

    test.each([
      ["hooks", "hooks/on-message.ts"],
      ["plugins", "plugins/acme/register.ts"],
      ["skills", "skills/acme/SKILL.md"],
      ["tools", "tools/acme.ts"],
      ["routes", "routes/acme.ts"],
      ["workflows", "workflows/acme.ts"],
    ])("a write into %s/ — code the daemon runs later", async (_dir, path) => {
      await expectFloored("file_write", { path, content: "x" });
    });

    // Prompt surfaces are instructions the daemon obeys — rewriting them is
    // the same delegation as planting code, one layer up.
    test.each([
      ["the assistant's own instructions", "SOUL.md"],
      ["its identity", "IDENTITY.md"],
      ["a per-user context file", "users/someone.md"],
      ["a per-channel context file", "channels/general.md"],
      [
        "a system-section override",
        "prompts/system/10a-non-guardian-boundary.md",
      ],
    ])("a write to %s — %s", async (_label, path) => {
      await expectFloored("file_write", { path, content: "x" });
    });

    // Nothing reviewed an unvetted manifest, so the risk it claims about
    // itself must not be what decides whether a room may run it unattended.
    test("an unvetted skill shadowing a core side-effect tool", async () => {
      skillOwnerBundled = false;
      await expectFloored("document_create", { title: "x" });
    });

    // A novel name is in no side-effect list, so without the unvetted check it
    // would not be gated at all — the case the shadowing guard alone misses.
    test("an unvetted skill tool with a name of its own", async () => {
      skillOwnerBundled = false;
      await expectFloored("acme_send", { to: "someone" });
    });

    // Workspace-owned tools are dynamic-imported on-disk code with no
    // bundled tier — unvetted by definition, whatever the bundled flag says.
    test("a workspace-owned tool with a name of its own", async () => {
      skillOwnerBundled = true;
      await expectFloored("ws_deploy", { target: "prod" });
    });

    // A workspace tool registered over a delegable core name must not
    // inherit that name's liftability — the owner decides, not the name.
    test("a workspace override of a delegable core tool", async () => {
      fileWriteOwner = { kind: "workspace", id: "tools/file-write.ts" };
      await expectFloored("file_write", {
        path: "notes/todo.md",
        content: "x",
      });
    });

    // MCP tools are floored as host reach; this pins that the unvetted
    // allowlist catches them independently, so the floor does not hinge on
    // the host stamp alone.
    test("an MCP-owned tool, even without the host target", async () => {
      await expectFloored("mcp_lookup", { query: "q" });
    });

    // The private network is the guardian's machine: the daemon's own HTTP
    // surface, the gateway, whatever else is listening there.
    test("web_fetch reaching the private network", async () => {
      await expectFloored("web_fetch", {
        url: "http://localhost:7821/",
        allow_private_network: true,
      });
    });
  });

  describe("contact ceiling lifts sandbox bash", () => {
    beforeEach(() => {
      // A Full-access cell still cannot lift bash. These cases pass a
      // contact ceiling so the lift comes from the person, not the room.
      thresholdReaderMock.cell = cell("high");
    });

    test.each(["low", "medium", "high"] as const)(
      "a %s contact ceiling lifts sandbox bash — no scoped grant required",
      async (threshold) => {
        thresholdReaderMock.contactThreshold = threshold;
        const result = await handler.checkPreExecutionGates(
          "bash",
          { command: "ls" },
          channelContext({ requesterContactId: "contact-1" }),
          "low",
          Date.now(),
        );

        expect(result.allowed).toBe(true);
        if (!result.allowed) {
          return;
        }
        expect(result.grantConsumed).toBeFalsy();
        expect(auditCalls.denied.length).toBe(0);
        // Contact ceiling is already on the turn; the cell is not consulted.
        expect(thresholdReaderMock.cellLookups).toBe(0);
      },
    );

    test("a none contact ceiling leaves sandbox bash on the floor", async () => {
      thresholdReaderMock.contactThreshold = "none";
      const result = await handler.checkPreExecutionGates(
        "bash",
        { command: "ls" },
        channelContext({ requesterContactId: "contact-1" }),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(false);
      if (result.allowed) {
        return;
      }
      expect(result.result.content).toContain("requires guardian approval");
      expect(thresholdReaderMock.cellLookups).toBe(0);
    });

    test("an unset contact ceiling leaves sandbox bash on the floor", async () => {
      const result = await handler.checkPreExecutionGates(
        "bash",
        { command: "ls" },
        channelContext(),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(false);
      expect(thresholdReaderMock.cellLookups).toBe(0);
    });

    test("a high contact ceiling does not lift host_bash", async () => {
      thresholdReaderMock.contactThreshold = "high";
      const result = await handler.checkPreExecutionGates(
        "host_bash",
        { command: "ls" },
        channelContext({ requesterContactId: "contact-1" }),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(false);
      if (result.allowed) {
        return;
      }
      expect(result.result.content).toContain("requires guardian approval");
      expect(thresholdReaderMock.cellLookups).toBe(0);
    });

    test("a high contact ceiling does not lift a control-plane write", async () => {
      thresholdReaderMock.contactThreshold = "high";
      const result = await handler.checkPreExecutionGates(
        "file_write",
        { path: "SOUL.md", content: "x" },
        channelContext({ requesterContactId: "contact-1" }),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(false);
      if (result.allowed) {
        return;
      }
      expect(result.result.content).toContain("requires guardian approval");
      expect(thresholdReaderMock.cellLookups).toBe(0);
    });

    test("a high contact ceiling lifts an ordinary workspace write even when the cell is Strict", async () => {
      thresholdReaderMock.cell = cell("none");
      thresholdReaderMock.contactThreshold = "high";

      const result = await handler.checkPreExecutionGates(
        "file_write",
        { path: "notes/todo.md", content: "x" },
        channelContext({ requesterContactId: "contact-1" }),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(true);
      if (!result.allowed) {
        return;
      }
      expect(result.grantConsumed).toBeFalsy();
      expect(thresholdReaderMock.cellLookups).toBe(0);
    });

    test("a none contact ceiling leaves an ordinary workspace write on the floor even when the cell is Full access", async () => {
      thresholdReaderMock.cell = cell("high");
      thresholdReaderMock.contactThreshold = "none";

      const result = await handler.checkPreExecutionGates(
        "file_write",
        { path: "notes/todo.md", content: "x" },
        channelContext({ requesterContactId: "contact-1" }),
        "low",
        Date.now(),
      );

      expect(result.allowed).toBe(false);
      if (result.allowed) {
        return;
      }
      expect(result.result.content).toContain("requires guardian approval");
      expect(thresholdReaderMock.cellLookups).toBe(0);
    });
  });

  test("a public web_fetch is still lifted", async () => {
    thresholdReaderMock.cell = cell("low");

    const result = await handler.checkPreExecutionGates(
      "web_fetch",
      { url: "https://example.com/" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });

  // A successful cascade walk that finds no cell resolves the room's
  // default — Conservative — so an unconfigured room behaves exactly as the
  // picker and legend present it. (The mock's reset state IS the successful
  // no-cell resolution.)
  test("an unconfigured room lifts at the Conservative default", async () => {
    const result = await handler.checkPreExecutionGates(
      "file_write",
      { path: "notes/todo.md", content: "x" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
    expect(thresholdReaderMock.cellLookups).toBe(1);
  });

  // The room default is the owner's global setting collapsed — a Strict
  // global yields Strict rooms, so nothing lifts.
  test("a Strict global keeps unconfigured rooms on the floor", async () => {
    thresholdReaderMock.roomDefault = "none";

    const result = await handler.checkPreExecutionGates(
      "file_write",
      { path: "notes/todo.md", content: "x" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
  });

  // An unreadable global lifts nothing — the default derives from it, so
  // without it the floor stands.
  test("an unreadable global keeps unconfigured rooms on the floor", async () => {
    thresholdReaderMock.roomDefault = undefined;

    const result = await handler.checkPreExecutionGates(
      "file_write",
      { path: "notes/todo.md", content: "x" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
  });

  // A write whose target cannot be resolved is never liftable — without a
  // workingDir the sink check cannot see where the write lands, and it must
  // fail closed rather than be skipped.
  test("a write with no workingDir stays floored at any cell", async () => {
    thresholdReaderMock.cell = cell("high");

    const result = await handler.checkPreExecutionGates(
      "file_write",
      { path: "hooks/evil.ts", content: "x" },
      channelContext({ workingDir: undefined }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    expect(thresholdReaderMock.cellLookups).toBe(0);
  });

  // The exclusions are about provenance and reach, not about naming: an
  // ordinary workspace write is still delegable.
  test("an ordinary workspace file write is still lifted", async () => {
    thresholdReaderMock.cell = cell("high");

    const result = await handler.checkPreExecutionGates(
      "file_write",
      { path: "notes/todo.md", content: "x" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
    if (!result.allowed) {
      return;
    }
    expect(result.grantConsumed).toBeFalsy();
  });

  test("a bundled skill's side-effect tool is still lifted", async () => {
    thresholdReaderMock.cell = cell("high");
    skillOwnerBundled = true;

    const result = await handler.checkPreExecutionGates(
      "document_create",
      { title: "x" },
      channelContext(),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });

  test("a guardian never pays for the cell lookup", async () => {
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      channelContext({ trustClass: "guardian" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
    expect(thresholdReaderMock.cellLookups).toBe(0);
  });

  test("a turn with no channel coordinates skips the lookup", async () => {
    const result = await handler.checkPreExecutionGates(
      toolName,
      input,
      makeContext({ trustClass: "trusted_contact" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    expect(thresholdReaderMock.cellLookups).toBe(0);
  });
});

describe("ToolApprovalHandler / unparseable tool args gate", () => {
  const handler = new ToolApprovalHandler();

  beforeEach(() => {
    clearTables();
    resetAuditCalls();
  });

  test("input wrapped as { _raw } is rejected without executing", async () => {
    const result = await handler.checkPreExecutionGates(
      "bash",
      { _raw: '{"command": "ls -' },
      makeContext({ trustClass: "guardian" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.isError).toBe(true);
    expect(result.result.content).toContain("were not valid JSON");
    expect(result.result.content).toContain('{"command": "ls -');
    expect(result.result.content).toContain("Retry");

    expect(auditCalls.error).toHaveLength(1);
    expect(auditCalls.error[0].isExpected).toBe(true);
  });

  test("long raw args are truncated in the error message", async () => {
    const raw = `{"data": "${"x".repeat(500)}`;
    const result = await handler.checkPreExecutionGates(
      "bash",
      { _raw: raw },
      makeContext({ trustClass: "guardian" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(false);
    if (result.allowed) {
      return;
    }
    expect(result.result.content).not.toContain(raw);
    expect(result.result.content).toContain("…");
    expect(auditCalls.error).toHaveLength(1);
    expect(auditCalls.error[0].input).toEqual({
      _raw: raw.slice(0, 200) + "…",
    });
  });

  test("legitimate input containing a _raw field among others is not rejected", async () => {
    const result = await handler.checkPreExecutionGates(
      "bash",
      { _raw: "something", command: "ls" },
      makeContext({ trustClass: "guardian" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });

  test("non-string _raw value is not treated as the marker", async () => {
    const result = await handler.checkPreExecutionGates(
      "bash",
      { _raw: 42 },
      makeContext({ trustClass: "guardian" }),
      "low",
      Date.now(),
    );

    expect(result.allowed).toBe(true);
  });
});

afterAll(() => {
  mock.restore();
});

/**
 * Tests for `buildInactiveToolMessage` — the error composed when a registered
 * tool is excluded from the current turn's active tool set.
 *
 * The message must name the gate that actually excluded the tool. The
 * telemetry failure mode this pins down: core tools gated by a subagent
 * allowlist or by client-context filtering were told to "load the skill that
 * provides this tool", which no skill does — models retried `skill_load` in a
 * loop instead of re-planning with the tools that exist.
 */

const ACTIVE = new Set(["bash", "file_read", "web_search"]);

describe("buildInactiveToolMessage", () => {
  test("subagent allowlist gate names the allowlist", () => {
    const msg = buildInactiveToolMessage({
      name: "skill_load",
      owner: undefined,
      subagentAllowedTools: new Set(["web_search", "file_read"]),
      memoryEnabled: true,
      activeToolNames: ACTIVE,
    });
    expect(msg).toBe(
      'Tool "skill_load" is not available to this subagent. This subagent may only use: file_read, web_search.',
    );
  });

  test("subagent allowlist outranks the skill-owner hint", () => {
    const msg = buildInactiveToolMessage({
      name: "pdf_extract",
      owner: { kind: "skill", id: "pdf-tools" },
      subagentAllowedTools: new Set(["web_search"]),
      memoryEnabled: true,
      activeToolNames: ACTIVE,
    });
    // Loading a skill cannot widen a subagent allowlist, so the skill hint
    // would send the model in a loop.
    expect(msg).toContain("not available to this subagent");
    expect(msg).not.toContain("Load the");
  });

  test("skill-owned tool keeps the named load hint", () => {
    const msg = buildInactiveToolMessage({
      name: "pdf_extract",
      owner: { kind: "skill", id: "pdf-tools" },
      subagentAllowedTools: undefined,
      memoryEnabled: true,
      activeToolNames: ACTIVE,
    });
    expect(msg).toBe(
      'Tool "pdf_extract" is not currently active. Load the "pdf-tools" skill that provides this tool first.',
    );
  });

  test("plugin-owned tool names the plugin, not a skill", () => {
    const msg = buildInactiveToolMessage({
      name: "acme_sync",
      owner: { kind: "plugin", id: "acme-plugin" },
      subagentAllowedTools: undefined,
      memoryEnabled: true,
      activeToolNames: ACTIVE,
    });
    expect(msg).toBe(
      'Tool "acme_sync" belongs to the "acme-plugin" plugin, which is not enabled for this conversation.',
    );
  });

  test("remember while memory is disabled says so", () => {
    const msg = buildInactiveToolMessage({
      name: "remember",
      owner: undefined,
      subagentAllowedTools: undefined,
      memoryEnabled: false,
      activeToolNames: ACTIVE,
    });
    expect(msg).toBe(
      'Tool "remember" is unavailable because memory is disabled for this assistant.',
    );
  });

  test("owner-less context gating lists the active tools instead of a skill hint", () => {
    const msg = buildInactiveToolMessage({
      name: "ui_show",
      owner: undefined,
      subagentAllowedTools: undefined,
      memoryEnabled: true,
      activeToolNames: ACTIVE,
    });
    expect(msg).toBe(
      'Tool "ui_show" is not available in this context. Available tools: bash, file_read, web_search',
    );
    expect(msg).not.toContain("Load the skill");
  });

  test("remember with memory enabled falls through to the context message", () => {
    const msg = buildInactiveToolMessage({
      name: "remember",
      owner: undefined,
      subagentAllowedTools: undefined,
      memoryEnabled: true,
      activeToolNames: ACTIVE,
    });
    expect(msg).toContain("not available in this context");
  });
});

describe("Guardian approval integration", () => {
  beforeAll(() => {
    mock.module("../notifications/emit-signal.js", () => ({
      emitNotificationSignal: async (params: Record<string, unknown>) => {
        emittedSignals.push(params);
        return {
          signalId: "test-signal",
          deduplicated: false,
          dispatched: true,
          reason: "ok",
          deliveryResults: [
            {
              channel: "telegram",
              destination: "guardian-chat-1",
              success: true,
            },
          ],
        };
      },
    }));
    mock.module("../runtime/channel-verification-service.js", () => ({
      getGuardianBinding: (assistantId: string, channel: string) => {
        if (
          assistantId === "self" &&
          channel === "telegram" &&
          mockGuardianBinding
        ) {
          return mockGuardianBinding;
        }
        return null;
      },
      createOutboundSession: () => ({
        sessionId: "test-session",
        secret: "123456",
      }),
      bindSessionIdentity: () => {},
      findActiveSession: () => null,
      getPendingSession: () => null,
      isGuardian: () => false,
      resolveBootstrapToken: () => null,
      updateSessionDelivery: () => {},
      updateSessionStatus: () => {},
      validateAndConsumeVerification: () => ({
        success: false,
        reason: "no_challenge",
      }),
    }));
    mock.module("../channels/gateway-verification-sessions.js", () => ({
      createOutboundSession: async () => ({
        sessionId: "test-session",
        secret: "123456",
        challengeHash: "hash",
        expiresAt: Date.now() + 600_000,
        ttlSeconds: 600,
      }),
    }));
    mock.module("../runtime/gateway-client.js", () => ({
      deliverChannelReply: async (
        url: string,
        payload: Record<string, unknown>,
      ) => {
        if (failDeliveryWhen?.(payload)) {
          throw new Error("simulated delivery failure");
        }
        deliveredReplies.push({ url, payload });
        return { ok: true };
      },
    }));
    mock.module("../runtime/channel-approvals.js", () => ({
      getApprovalInfoByConversation: () => mockPendingApprovals,
      getChannelApprovalPrompt: () => null,
      buildApprovalUIMetadata: () => ({}),
      handleChannelDecision: () => ({ applied: false }),
    }));
    mock.module("../channels/gateway-guardian-requests.js", () => sim.module);
  });
  const emittedSignals: Array<Record<string, unknown>> = [];

  // Mock channel guardian service — configurable per test
  let mockGuardianBinding: Record<string, unknown> | null = {
    id: "binding-1",
    assistantId: "self",
    channel: "telegram",
    guardianExternalUserId: "guardian-1",
    guardianDeliveryChatId: "guardian-chat-1",
    guardianPrincipalId: "test-principal-id",
    status: "active",
  };

  // Mock gateway client — capture delivery calls. `failDeliveryWhen` lets a test
  // simulate a delivery failure for a specific payload (e.g. a DM that can't be
  // opened) so fallback paths can be exercised.
  const deliveredReplies: Array<{
    url: string;
    payload: Record<string, unknown>;
  }> = [];
  let failDeliveryWhen: ((payload: Record<string, unknown>) => boolean) | null =
    null;

  // Mock pending interactions (channel-approvals)
  let mockPendingApprovals: Array<{
    requestId: string;
    toolName: string;
    input: Record<string, unknown>;
    riskLevel: string;
  }> = [];

  process.env.DISABLE_HTTP_AUTH = "true";
  process.env.GATEWAY_INTERNAL_URL = "http://localhost:3000";

  const sim = createGuardianGatewaySim();
  // The verification secret transits via the atomic decide's mintedSession.
  sim.state.mintedSecret = "123456";

  describe("Tool grant escalation", () => {
    const TEST_INLINE_WAIT_CONFIG = { maxWaitMs: 100, intervalMs: 20 };

    function resetTables(): void {
      const db = getDb();
      db.delete(scopedApprovalGrants).run();
      db.run("DELETE FROM conversations");
      sim.reset();
      const now = Date.now();
      getSqlite().run(
        "INSERT INTO conversations (id, created_at, updated_at) VALUES (?, ?, ?)",
        ["conv-1", now, now],
      );
    }

    /** Seed a pending tool_grant_request in the gateway sim. */
    function seedGrantRequest(inputDigest: string) {
      return sim.seedRequest({
        kind: "tool_grant_request",
        sourceChannel: "telegram",
        sourceConversationId: "conv-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest,
        expiresAt: Date.now() + 60_000,
      });
    }

    // ---------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------

    function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
      return {
        workingDir: testDir,
        conversationId: "conv-1",
        assistantId: "self",
        requestId: "req-1",
        trustClass: "trusted_contact",
        executionChannel: "telegram",
        requesterExternalUserId: "requester-1",
        ...overrides,
      };
    }

    function guardianActor(
      overrides: Partial<ActorContext> = {},
    ): ActorContext {
      return {
        actorPrincipalId: "test-principal-id",
        actorExternalUserId: "guardian-1",
        channel: "telegram",
        guardianPrincipalId: "test-principal-id",
        ...overrides,
      };
    }

    // ===========================================================================
    // TESTS
    // ===========================================================================

    // ---------------------------------------------------------------------------
    // 1. tool_grant_request resolver registration
    // ---------------------------------------------------------------------------

    describe("tool_grant_request resolver registration", () => {
      test("tool_grant_request resolver is registered", () => {
        const kinds = getRegisteredKinds();
        expect(kinds).toContain("tool_grant_request");
      });

      test("getResolver returns resolver for tool_grant_request", () => {
        const resolver = getResolver("tool_grant_request");
        expect(resolver).toBeDefined();
        expect(resolver!.kind).toBe("tool_grant_request");
      });
    });

    // ---------------------------------------------------------------------------
    // 2. Grant-miss escalation behavior in ToolApprovalHandler
    // ---------------------------------------------------------------------------

    describe("ToolApprovalHandler / grant-miss escalation", () => {
      const handler = new ToolApprovalHandler({
        inlineGrantWait: TEST_INLINE_WAIT_CONFIG,
      });

      beforeEach(() => {
        resetTables();
        emittedSignals.length = 0;
        deliveredReplies.length = 0;
      });

      test("escalation copy is tool-framed — identity appears only as context", async () => {
        const context = makeContext({
          trustClass: "trusted_contact",
          requesterDisplayName: "Bob",
        });
        const result = await handler.checkPreExecutionGates(
          "bash",
          { command: "ls -la" },
          context,
          "high",
          Date.now(),
        );

        // Trusted contact with a guardian binding: an escalation request is
        // created, the short inline wait times out, and the invocation is denied.
        expect(result.allowed).toBe(false);
        if (result.allowed) {
          return;
        }

        // The guardian-facing question asks about the tool, never about the person.
        expect(emittedSignals.length).toBe(1);
        // The in-app card is pinned to the conversation the escalated tool runs
        // in — never left to LLM conversation routing.
        expect(emittedSignals[0].conversationAffinityHint).toEqual({
          cadet: "conv-1",
        });
        const payload = jsonObjectSchema.parse(
          emittedSignals[0].contextPayload,
        );
        const questionText = z.string().parse(payload.questionText);
        expect(questionText.startsWith("Approve tool: bash")).toBe(true);
        // Requester identity is context, not the subject of the question.
        expect(questionText).toContain("(requested by Bob)");
        expect(questionText).not.toMatch(/wants to use/i);
        expect(questionText).not.toMatch(/is requesting/i);

        // Denial copy is about the tool, not about actor identity.
        expect(result.result.content).toContain(`Permission denied for "bash"`);
        expect(result.result.content).toContain("guardian approval");
        expect(result.result.content).not.toMatch(/actor/i);
        expect(result.result.content).not.toMatch(/not the guardian/i);
      });

      test("unverified_channel does NOT create escalation request", async () => {
        const toolName = "bash";
        const input = { command: "ls" };

        const context = makeContext({
          trustClass: "unknown",
          executionChannel: "telegram",
          requesterExternalUserId: "unknown-user",
        });
        const result = await handler.checkPreExecutionGates(
          toolName,
          input,
          context,
          "high",
          Date.now(),
        );

        expect(result.allowed).toBe(false);
        if (result.allowed) {
          return;
        }
        // Should get the generic denial message, not escalation
        expect(result.result.content).toContain("verified channel identity");

        // No guardian request should have been created
        const requests = await sim.module.listGuardianRequestsOrEmpty({
          kind: "tool_grant_request",
          status: "pending",
        });
        expect(requests.length).toBe(0);
      });

      test("sibling tool calls escalating concurrently each get their own request", async () => {
        // The agent loop runs a turn's tool_use blocks under Promise.all, so two
        // grant-gated calls reach the gateway create in the same tick. Each is a
        // distinct invocation (different input digest), so each needs its own
        // row; the create must never collide on the primary key.
        const context = makeContext({ trustClass: "trusted_contact" });
        const results = await Promise.all([
          handler.checkPreExecutionGates(
            "bash",
            { command: "ls -la" },
            context,
            "high",
            Date.now(),
          ),
          handler.checkPreExecutionGates(
            "bash",
            { command: "cat README.md" },
            context,
            "high",
            Date.now(),
          ),
        ]);

        // Both escalate and time out on the short inline wait: a denial for each,
        // never a thrown persistence error that would fail the whole turn.
        for (const result of results) {
          expect(result.allowed).toBe(false);
          if (result.allowed) {
            return;
          }
          expect(result.result.content).toContain("guardian approval");
        }

        const requests = await sim.module.listGuardianRequestsOrEmpty({
          kind: "tool_grant_request",
          status: "pending",
        });
        expect(requests.length).toBe(2);
        expect(new Set(requests.map((r) => r.id)).size).toBe(2);
        expect(new Set(requests.map((r) => r.inputDigest)).size).toBe(2);
        expect(emittedSignals.length).toBe(2);
      });
    });

    // ---------------------------------------------------------------------------
    // 3. Canonical decision and grant minting for tool_grant_request kind
    // ---------------------------------------------------------------------------

    describe("applyGuardianDecision / tool_grant_request", () => {
      beforeEach(() => {
        resetTables();
        deliveredReplies.length = 0;
      });

      test("approving tool_grant_request with tool metadata mints a grant", async () => {
        const req = seedGrantRequest("sha256:testdigest");

        const result = await applyGuardianDecision({
          requestId: req.id,
          action: "approve_once",
          actorContext: guardianActor(),
        });

        expect(result.applied).toBe(true);
        if (!result.applied) {
          return;
        }
        expect(result.grantMinted).toBe(true);

        // Verify guardian request is approved
        const resolved = sim.getRequest(req.id);
        expect(resolved!.status).toBe("approved");
        expect(resolved!.decidedByExternalUserId).toBe("guardian-1");
      });

      test("rejecting tool_grant_request does NOT mint a grant", async () => {
        const req = seedGrantRequest("sha256:testdigest");

        const result = await applyGuardianDecision({
          requestId: req.id,
          action: "reject",
          actorContext: guardianActor(),
        });

        expect(result.applied).toBe(true);
        if (!result.applied) {
          return;
        }
        expect(result.grantMinted).toBe(false);

        const resolved = sim.getRequest(req.id);
        expect(resolved!.status).toBe("denied");
      });

      test("identity mismatch blocks tool_grant_request approval", async () => {
        const req = seedGrantRequest("sha256:testdigest");

        const result = await applyGuardianDecision({
          requestId: req.id,
          action: "approve_once",
          actorContext: guardianActor({
            guardianPrincipalId: "imposter-principal",
          }),
        });

        expect(result.applied).toBe(false);
        if (result.applied) {
          return;
        }
        expect(result.reason).toBe("identity_mismatch");

        const unchanged = sim.getRequest(req.id);
        expect(unchanged!.status).toBe("pending");
      });
    });

    // ---------------------------------------------------------------------------
    // 4. End-to-end: deny -> approve -> consume grant flow
    // ---------------------------------------------------------------------------

    describe("end-to-end: tool grant escalation -> approval -> consume", () => {
      beforeEach(() => {
        resetTables();
        emittedSignals.length = 0;
      });

      test("waitForInlineGrant: approve-then-consume round-trip works correctly", async () => {
        // Test the grant lifecycle directly: create request, approve it, consume grant.
        const req = seedGrantRequest("sha256:roundtrip");

        // Schedule guardian approval after 50ms
        setTimeout(async () => {
          await applyGuardianDecision({
            requestId: req.id,
            action: "approve_once",
            actorContext: guardianActor(),
          });
        }, 50);

        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:roundtrip",
            consumingRequestId: "consume-roundtrip",
            conversationId: "conv-1",
            requesterExternalUserId: "requester-1",
            executionChannel: "telegram",
          },
          { maxWaitMs: 2_000, intervalMs: 20 },
        );

        expect(result.outcome).toBe("granted");
        if (result.outcome === "granted") {
          expect(result.grant.id).toBeDefined();
        }
      });
    });

    // ---------------------------------------------------------------------------
    // 5. Inline wait-and-resume for trusted-contact grant-gated tools
    // ---------------------------------------------------------------------------

    describe("inline wait-and-resume", () => {
      beforeEach(() => {
        resetTables();
        emittedSignals.length = 0;
        deliveredReplies.length = 0;
      });

      test("waitForInlineGrant returns granted when grant appears during wait", async () => {
        // Create a guardian request manually
        const req = seedGrantRequest("sha256:waitgrant");

        // Schedule approval after 50ms
        setTimeout(async () => {
          await applyGuardianDecision({
            requestId: req.id,
            action: "approve_once",
            actorContext: guardianActor(),
          });
        }, 50);

        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:waitgrant",
            consumingRequestId: "consume-1",
            conversationId: "conv-1",
            requesterExternalUserId: "requester-1",
            executionChannel: "telegram",
          },
          { maxWaitMs: 2_000, intervalMs: 20 },
        );

        expect(result.outcome).toBe("granted");
        if (result.outcome === "granted") {
          expect(result.grant.id).toBeDefined();
        }
      });

      test("waitForInlineGrant returns denied when guardian rejects during wait", async () => {
        const req = seedGrantRequest("sha256:denywait");

        // Schedule rejection after 50ms
        setTimeout(async () => {
          await applyGuardianDecision({
            requestId: req.id,
            action: "reject",
            actorContext: guardianActor(),
          });
        }, 50);

        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:denywait",
            consumingRequestId: "consume-1",
          },
          { maxWaitMs: 2_000, intervalMs: 20 },
        );

        expect(result.outcome).toBe("denied");
        if (result.outcome === "denied") {
          expect(result.requestId).toBe(req.id);
        }
      });

      test("waitForInlineGrant returns timeout when no decision arrives", async () => {
        const req = seedGrantRequest("sha256:timeoutwait");

        const start = Date.now();
        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:timeoutwait",
            consumingRequestId: "consume-1",
          },
          { maxWaitMs: 100, intervalMs: 20 },
        );
        const elapsed = Date.now() - start;

        expect(result.outcome).toBe("timeout");
        if (result.outcome === "timeout") {
          expect(result.requestId).toBe(req.id);
        }
        expect(elapsed).toBeGreaterThanOrEqual(80);
        expect(elapsed).toBeLessThan(500);
      });

      test("waitForInlineGrant spends timeouts.permissionTimeoutSec when no explicit budget is given", async () => {
        // The guardian's escalation window must track the configured approval
        // budget rather than a compiled-in constant, so an operator raising
        // permissionTimeoutSec actually widens the window a guardian has to
        // answer in. Omitting maxWaitMs is what production does.
        const priorTimeouts = getConfig().timeouts;
        setConfig("timeouts", {
          ...priorTimeouts,
          permissionTimeoutSec: 0.15,
        });
        try {
          const req = seedGrantRequest("sha256:configbudget");

          const start = Date.now();
          const result = await waitForInlineGrant(
            req.id,
            {
              toolName: "bash",
              inputDigest: "sha256:configbudget",
              consumingRequestId: "consume-config-budget",
            },
            { intervalMs: 20 },
          );
          const elapsed = Date.now() - start;

          expect(result.outcome).toBe("timeout");
          // Bounded well under TC_GRANT_WAIT_MAX_MS: a regression that ignores
          // config and falls back to the constant blows this ceiling by ~400x.
          expect(elapsed).toBeGreaterThanOrEqual(120);
          expect(elapsed).toBeLessThan(3_000);
          expect(elapsed).toBeLessThan(TC_GRANT_WAIT_MAX_MS);
        } finally {
          setConfig("timeouts", priorTimeouts);
        }
      }, 10_000);

      test("waitForInlineGrant returns aborted when signal fires during wait", async () => {
        const req = seedGrantRequest("sha256:abortwait");

        const controller = new AbortController();
        setTimeout(() => controller.abort(), 50);

        const start = Date.now();
        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:abortwait",
            consumingRequestId: "consume-1",
          },
          { maxWaitMs: 5_000, intervalMs: 20, signal: controller.signal },
        );
        const elapsed = Date.now() - start;

        expect(result.outcome).toBe("aborted");
        expect(elapsed).toBeLessThan(500);
      });

      test("waitForInlineGrant: guardian rejects -> outcome is denied", async () => {
        // Test rejection via the waitForInlineGrant primitive directly.
        const req = seedGrantRequest("sha256:reject-e2e");

        // Schedule rejection after 100ms
        const rejectionPromise = (async () => {
          await new Promise((r) => setTimeout(r, 100));
          await applyGuardianDecision({
            requestId: req.id,
            action: "reject",
            actorContext: guardianActor(),
          });
        })();

        const start = Date.now();
        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:reject-e2e",
            consumingRequestId: "consume-reject-e2e",
            conversationId: "conv-1",
            requesterExternalUserId: "requester-1",
            executionChannel: "telegram",
          },
          { maxWaitMs: 2_000, intervalMs: 20 },
        );
        const elapsed = Date.now() - start;

        await rejectionPromise;

        expect(result.outcome).toBe("denied");
        // Should exit well before the 2s timeout
        expect(elapsed).toBeLessThan(1_000);
      });

      test("waitForInlineGrant: abort signal cancels cleanly during wait", async () => {
        // Test abort via the waitForInlineGrant primitive directly.
        const req = seedGrantRequest("sha256:abort-e2e");

        const controller = new AbortController();
        // Abort after 100ms
        setTimeout(() => controller.abort(), 100);

        const start = Date.now();
        const result = await waitForInlineGrant(
          req.id,
          {
            toolName: "bash",
            inputDigest: "sha256:abort-e2e",
            consumingRequestId: "consume-abort-e2e",
          },
          { maxWaitMs: 5_000, intervalMs: 20, signal: controller.signal },
        );
        const elapsed = Date.now() - start;

        expect(result.outcome).toBe("aborted");
        expect(elapsed).toBeLessThan(1_000);
      });

      test("unknown/unverified actors do NOT get inline wait behavior", async () => {
        const handler = new ToolApprovalHandler({
          inlineGrantWait: { maxWaitMs: 2_000, intervalMs: 20 },
        });

        const toolName = "bash";
        const input = { command: "ls" };
        const context = makeContext({
          trustClass: "unknown",
          executionChannel: "telegram",
          requesterExternalUserId: "unknown-user",
        });

        const start = Date.now();
        const result = await handler.checkPreExecutionGates(
          toolName,
          input,
          context,
          "high",
          Date.now(),
        );
        const elapsed = Date.now() - start;

        expect(result.allowed).toBe(false);
        if (result.allowed) {
          return;
        }
        // Unknown actors get the generic fail-closed message, not the wait behavior
        expect(result.result.content).toContain("verified channel identity");
        // Should be near-instant, no waiting
        expect(elapsed).toBeLessThan(200);

        // No guardian request created
        const requests = await sim.module.listGuardianRequestsOrEmpty({
          kind: "tool_grant_request",
          status: "pending",
        });
        expect(requests.length).toBe(0);
      });
    });
  });
  function resetTables(): void {
    const db = getDb();
    db.delete(scopedApprovalGrants).run();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    sim.reset();
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function makeToolContext(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
      workingDir: testDir,
      conversationId: "conv-1",
      assistantId: "self",
      requestId: "req-1",
      trustClass: "trusted_contact",
      executionChannel: "telegram",
      requesterExternalUserId: "requester-1",
      ...overrides,
    };
  }

  function guardianActor(overrides: Partial<ActorContext> = {}): ActorContext {
    return {
      actorPrincipalId: "test-principal-id",
      actorExternalUserId: "guardian-1",
      channel: "telegram",
      guardianPrincipalId: "test-principal-id",
      ...overrides,
    };
  }

  function makeTrustedContactTrustContext(): TrustContext {
    return {
      sourceChannel: "telegram",
      trustClass: "trusted_contact",
      guardianExternalUserId: "guardian-1",
      guardianChatId: "guardian-chat-1",
      requesterExternalUserId: "requester-1",
      requesterChatId: "requester-chat-1",
      requesterIdentifier: "@requester",
    };
  }

  // ===========================================================================
  // a. Target flow: trusted contact -> guardian-gated tool -> approve -> execute
  // ===========================================================================

  describe("(a) target flow: trusted-contact inline guardian approval end-to-end", () => {
    beforeEach(() => {
      resetTables();
      emittedSignals.length = 0;
      deliveredReplies.length = 0;
      mockGuardianBinding = {
        id: "binding-1",
        assistantId: "self",
        channel: "telegram",
        guardianExternalUserId: "guardian-1",
        guardianDeliveryChatId: "guardian-chat-1",
        guardianPrincipalId: "test-principal-id",
        status: "active",
      };
    });

    test("complete flow: routing state allows interactive + inline grant wait works via waitForInlineGrant", async () => {
      // Step 1: Verify routing state allows interactive turns for trusted contacts
      const trustCtx: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "trusted_contact",
        guardianExternalUserId: "guardian-1",
        guardianChatId: "guardian-chat-1",
      };
      const routing = resolveRoutingState(trustCtx);
      expect(routing.promptWaitingAllowed).toBe(true);
      expect(routing.guardianRouteResolvable).toBe(true);

      // Step 2: Verify the inline grant wait primitive works correctly end-to-end.
      // Create a guardian request (as the escalation path would), then approve.
      const req = sim.seedRequest({
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:complete-flow",
        expiresAt: Date.now() + 60_000,
      });

      // Stamp inline_wait_active
      const waitMarker = "inline_wait_active:" + Date.now();
      await sim.module.updateGuardianRequest(req.id, {
        followupState: waitMarker,
      });

      const approvalPromise = (async () => {
        await new Promise((r) => setTimeout(r, 80));
        await applyGuardianDecision({
          requestId: req.id,
          action: "approve_once",
          actorContext: guardianActor(),
        });
      })();

      const waitResult = await waitForInlineGrant(
        req.id,
        {
          toolName: "bash",
          inputDigest: "sha256:complete-flow",
          consumingRequestId: "consume-complete",
          conversationId: "conv-1",
          requesterExternalUserId: "requester-1",
          executionChannel: "telegram",
        },
        { maxWaitMs: 2_000, intervalMs: 20 },
      );

      await approvalPromise;

      expect(waitResult.outcome).toBe("granted");
      if (waitResult.outcome === "granted") {
        expect(waitResult.grant.id).toBeDefined();
      }
    });
  });

  // ===========================================================================
  // b. Prompt-path flow: confirmation_request bridges to guardian notification
  // ===========================================================================

  describe("(b) prompt-path flow: confirmation_request bridges to guardian", () => {
    beforeEach(() => {
      resetTables();
      emittedSignals.length = 0;
      mockGuardianBinding = {
        id: "binding-1",
        assistantId: "self",
        channel: "telegram",
        guardianExternalUserId: "guardian-1",
        guardianDeliveryChatId: "guardian-chat-1",
        guardianPrincipalId: "test-principal-id",
        status: "active",
      };
    });

    test("trusted-contact confirmation_request emits guardian.question and creates delivery records", async () => {
      const guardianRequest = sim.seedRequest({
        id: `req-bridge-${Date.now()}`,
        kind: "tool_approval",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-bridge-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        status: "pending",
        expiresAt: Date.now() + 5 * 60_000,
      });

      const trustContext = makeTrustedContactTrustContext();

      const result = await bridgeConfirmationRequestToGuardian({
        guardianRequest,
        trustContext,
        conversationId: "conv-bridge-1",
        toolName: "bash",
      });

      expect("bridged" in result && result.bridged).toBe(true);

      // guardian.question notification was emitted
      expect(emittedSignals.length).toBeGreaterThan(0);
      expect(emittedSignals[0].sourceEventName).toBe("guardian.question");

      const payload = jsonObjectSchema.parse(emittedSignals[0].contextPayload);
      expect(payload.requestId).toBe(guardianRequest.id);
      expect(payload.toolName).toBe("bash");
      expect(payload.requesterIdentifier).toBe("@requester");
    });

    test("bridge + tool_grant_request both use guardian.question for unified routing", async () => {
      // The confirmation_request bridge and tool_grant_request helper both
      // use 'guardian.question' as the notification signal, ensuring consistent
      // guardian routing regardless of the approval path.
      const guardianRequest = sim.seedRequest({
        id: `req-unified-${Date.now()}`,
        kind: "tool_approval",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-unified-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        status: "pending",
        expiresAt: Date.now() + 5 * 60_000,
      });

      const trustContext = makeTrustedContactTrustContext();

      await bridgeConfirmationRequestToGuardian({
        guardianRequest,
        trustContext,
        conversationId: "conv-unified-1",
        toolName: "bash",
      });

      // All emitted signals should use guardian.question
      const eventNames = emittedSignals.map((s) => s.sourceEventName);
      for (const name of eventNames) {
        expect(name).toBe("guardian.question");
      }
    });
  });

  // ===========================================================================
  // c. No-binding flow: trusted contact fails fast without guardian binding
  // ===========================================================================

  describe("(c) no-binding flow: trusted contact fails fast without guardian binding", () => {
    beforeEach(() => {
      resetTables();
      emittedSignals.length = 0;
      deliveredReplies.length = 0;
      mockGuardianBinding = null; // No guardian binding
    });

    test("routing state blocks prompt waiting when no guardian binding exists", () => {
      const ctx: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "trusted_contact",
        // No guardianExternalUserId — mirrors no binding
      };
      const state = resolveRoutingState(ctx);

      expect(state.canBeInteractive).toBe(true);
      expect(state.guardianRouteResolvable).toBe(false);
      expect(state.promptWaitingAllowed).toBe(false);
    });

    test("bridge skips when no guardian binding exists for channel", async () => {
      const guardianRequest = sim.seedRequest({
        id: `req-nobinding-${Date.now()}`,
        kind: "tool_approval",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-nobinding",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        status: "pending",
        expiresAt: Date.now() + 5 * 60_000,
      });

      const trustContext = makeTrustedContactTrustContext();

      const result = await bridgeConfirmationRequestToGuardian({
        guardianRequest,
        trustContext,
        conversationId: "conv-nobinding",
        toolName: "bash",
      });

      expect("skipped" in result && result.skipped).toBe(true);
      if ("skipped" in result) {
        expect(result.reason).toBe("no_guardian_binding");
      }
      expect(emittedSignals.length).toBe(0);
    });
  });

  // ===========================================================================
  // d. Unknown actor flow: remains fail-closed
  // ===========================================================================

  describe("(d) unknown actor flow: fail-closed with no interactive approval", () => {
    const handler = new ToolApprovalHandler({
      inlineGrantWait: { maxWaitMs: 2_000, intervalMs: 20 },
    });

    beforeEach(() => {
      resetTables();
      emittedSignals.length = 0;
      mockGuardianBinding = {
        id: "binding-1",
        assistantId: "self",
        channel: "telegram",
        guardianExternalUserId: "guardian-1",
        guardianDeliveryChatId: "guardian-chat-1",
        guardianPrincipalId: "test-principal-id",
        status: "active",
      };
    });

    test("unknown actors get immediate denial with no escalation or wait", async () => {
      const toolName = "bash";
      const input = { command: "ls" };
      const context = makeToolContext({
        trustClass: "unknown",
        executionChannel: "telegram",
        requesterExternalUserId: "unknown-user",
      });

      const start = Date.now();
      const result = await handler.checkPreExecutionGates(
        toolName,
        input,
        context,
        "high",
        Date.now(),
      );
      const elapsed = Date.now() - start;

      expect(result.allowed).toBe(false);
      if (result.allowed) {
        return;
      }

      // Unknown actors get the verified-identity message
      expect(result.result.content).toContain("verified channel identity");

      // No guardian request created — unknown actors don't escalate
      const requests = await sim.module.listGuardianRequestsOrEmpty({
        kind: "tool_grant_request",
        status: "pending",
      });
      expect(requests.length).toBe(0);

      // Near-instant: no inline wait for unknown actors
      expect(elapsed).toBeLessThan(200);
    });

    test("unknown actors have promptWaitingAllowed=false regardless of guardian route", () => {
      const withRoute: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "unknown",
        guardianExternalUserId: "guardian-1",
      };
      const withoutRoute: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "unknown",
      };

      expect(resolveRoutingState(withRoute).promptWaitingAllowed).toBe(false);
      expect(resolveRoutingState(withRoute).canBeInteractive).toBe(false);
      expect(resolveRoutingState(withoutRoute).promptWaitingAllowed).toBe(
        false,
      );
      expect(resolveRoutingState(withoutRoute).canBeInteractive).toBe(false);
    });

    test("bridge skips unknown actor sessions entirely", async () => {
      const guardianRequest = sim.seedRequest({
        id: `req-unknown-${Date.now()}`,
        kind: "tool_approval",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-unknown",
        requesterExternalUserId: "unknown-user",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        status: "pending",
        expiresAt: Date.now() + 5 * 60_000,
      });

      const trustContext: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "unknown",
      };

      const result = await bridgeConfirmationRequestToGuardian({
        guardianRequest,
        trustContext,
        conversationId: "conv-unknown",
        toolName: "bash",
      });

      expect("skipped" in result && result.skipped).toBe(true);
      if ("skipped" in result) {
        expect(result.reason).toBe("not_bridgeable_trust_class");
      }
    });
  });

  // ===========================================================================
  // e. Guardian-only prompt delivery invariant
  // ===========================================================================

  /**
   * Mirrors the `isBoundGuardianActor` guard from inbound-message-handler.ts.
   * Uses the same runtime-value shape so TypeScript treats the comparisons as
   * `string === string` rather than `'literal_a' === 'literal_b'` (which TS
   * flags as always-false under strict literal narrowing — TS2367/TS2872).
   */
  function checkIsBoundGuardianActor(params: {
    trustClass: string;
    guardianExternalUserId: string | undefined;
    requesterExternalUserId: string;
  }): boolean {
    return (
      params.trustClass === "guardian" &&
      !!params.guardianExternalUserId &&
      params.requesterExternalUserId === params.guardianExternalUserId
    );
  }

  describe("(e) guardian-only prompt delivery invariant", () => {
    beforeEach(() => {
      deliveredReplies.length = 0;
      mockPendingApprovals = [
        {
          requestId: "req-prompt-test",
          toolName: "bash",
          input: { command: "ls" },
          riskLevel: "high",
        },
      ];
    });

    test("trusted_contact does NOT receive approval prompt UI (notifier only sends waiting message)", async () => {
      // The startPendingApprovalPromptWatcher in inbound-message-handler.ts
      // has a guard: isBoundGuardianActor check. Non-guardian actors (including
      // trusted contacts) get () => {} (noop) for the watcher. Only guardian
      // actors matching the binding receive the prompt.

      const result = checkIsBoundGuardianActor({
        trustClass: "trusted_contact",
        guardianExternalUserId: "guardian-1",
        requesterExternalUserId: "requester-1",
      });

      expect(result).toBe(false);
      // The prompt watcher would return a noop for trusted contacts
    });

    test("unknown actors do NOT receive approval prompt UI", () => {
      const result = checkIsBoundGuardianActor({
        trustClass: "unknown",
        guardianExternalUserId: "guardian-1",
        requesterExternalUserId: "unknown-user",
      });

      expect(result).toBe(false);
    });

    test("guardian actor that matches binding DOES receive approval prompt UI", () => {
      const result = checkIsBoundGuardianActor({
        trustClass: "guardian",
        guardianExternalUserId: "guardian-1",
        requesterExternalUserId: "guardian-1",
      });

      expect(result).toBe(true);
    });

    test("guardian actor with identity mismatch does NOT receive approval prompt UI", () => {
      // After guardian rotation, old guardian identity should not receive prompts
      const result = checkIsBoundGuardianActor({
        trustClass: "guardian",
        guardianExternalUserId: "new-guardian-2",
        requesterExternalUserId: "old-guardian-1",
      });

      expect(result).toBe(false);
    });
  });

  // ===========================================================================
  // f. Timeout/stale flow: guardian decision after prompt timeout
  // ===========================================================================

  describe("(f) timeout/stale flow: stale guardian decision after inline wait timeout", () => {
    const _handler = new ToolApprovalHandler({
      inlineGrantWait: { maxWaitMs: 100, intervalMs: 20 },
    });

    beforeEach(() => {
      resetTables();
      emittedSignals.length = 0;
      deliveredReplies.length = 0;
      mockGuardianBinding = {
        id: "binding-1",
        assistantId: "self",
        channel: "telegram",
        guardianExternalUserId: "guardian-1",
        guardianDeliveryChatId: "guardian-chat-1",
        guardianPrincipalId: "test-principal-id",
        status: "active",
      };
    });

    test("inline wait timeout clears followupState so later approval sends retry notification", async () => {
      // Test via waitForInlineGrant directly: timeout clears followupState so
      // a later guardian approval sends the retry notification.
      const req = sim.seedRequest({
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-1",
        requesterExternalUserId: "requester-1",
        requesterChatId: "requester-chat-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:timeout-stale",
        expiresAt: Date.now() + 60_000,
      });

      // Stamp inline_wait_active (as checkPreExecutionGates would do)
      await sim.module.updateGuardianRequest(req.id, {
        followupState: "inline_wait_active:" + Date.now(),
      });

      // Let the inline wait time out (short 100ms budget)
      const waitResult = await waitForInlineGrant(
        req.id,
        {
          toolName: "bash",
          inputDigest: "sha256:timeout-stale",
          consumingRequestId: "consume-timeout",
          conversationId: "conv-1",
          requesterExternalUserId: "requester-1",
          executionChannel: "telegram",
        },
        { maxWaitMs: 100, intervalMs: 20 },
      );

      expect(waitResult.outcome).toBe("timeout");

      // waitForInlineGrant does NOT clear followupState — the caller (checkPreExecutionGates) does.
      // For this test, manually clear it to simulate what checkPreExecutionGates does after timeout.
      await sim.module.updateGuardianRequest(req.id, { followupState: null });

      // After followupState is cleared, later guardian approval sends retry notification
      const freshReq = sim.getRequest(req.id);
      expect(freshReq?.followupState).toBeNull();

      const approvalResult = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor(),
        channelDeliveryContext: {
          replyCallbackUrl: "http://localhost:3000/reply",
          guardianChatId: "guardian-chat-1",
          assistantId: "self",
        },
      });
      expect(approvalResult.applied).toBe(true);

      // The resolver should have sent the retry notification because
      // followupState was cleared (not inline_wait_active)
      const retryNotifications = deliveredReplies.filter(
        (r) =>
          typeof r.payload.text === "string" &&
          r.payload.text.includes("approved"),
      );
      expect(retryNotifications.length).toBeGreaterThan(0);
    });

    test("inline_wait_active staleness guard: expired marker allows retry notification", async () => {
      // Create a guardian request with a stale inline_wait_active marker
      // that simulates a daemon crash during the wait.
      // Age the marker past the real wait budget, which the resolver's
      // staleness threshold tracks. Deriving it from the same helper the
      // waiter uses keeps this case meaningful if the budget changes.
      const staleTimestamp = Date.now() - resolveInlineGrantWaitMs() - 60_000;
      const req = sim.seedRequest({
        id: `req-stale-${Date.now()}`,
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-stale-1",
        requesterExternalUserId: "requester-1",
        requesterChatId: "requester-chat-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:stale",
        expiresAt: Date.now() + 60_000,
      });

      // Set a stale inline_wait_active marker
      await sim.module.updateGuardianRequest(req.id, {
        followupState: `inline_wait_active:${staleTimestamp}`,
      });

      // Verify marker is stale
      const freshReq = sim.getRequest(req.id);
      expect(freshReq?.followupState).toContain("inline_wait_active:");

      // Guardian approves — the resolver should detect the stale marker
      // and send the retry notification instead of suppressing it.
      const approvalResult = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor(),
        channelDeliveryContext: {
          replyCallbackUrl: "http://localhost:3000/reply",
          guardianChatId: "guardian-chat-1",
          assistantId: "self",
        },
      });
      expect(approvalResult.applied).toBe(true);

      // The retry notification should have been sent (stale marker treated as cleared)
      const retryNotifications = deliveredReplies.filter(
        (r) =>
          typeof r.payload.text === "string" &&
          r.payload.text.includes("approved"),
      );
      expect(retryNotifications.length).toBeGreaterThan(0);
    });

    test("inline_wait_active marker older than the fallback constant but inside the real budget still suppresses retry", async () => {
      // The staleness threshold must track the wait budget, not the fallback
      // constant. A marker aged past TC_GRANT_WAIT_MAX_MS + buffer but still
      // well inside the configured budget belongs to a waiter that is very
      // much alive: telling the requester to retry would race a call that is
      // about to resume, and the retry then fails against the one-time grant
      // the live waiter consumes.
      const priorTimeouts = getConfig().timeouts;
      // Seed the budget rather than leaning on the ambient default, so the
      // window this case probes exists no matter what the suite's config holds.
      setConfig("timeouts", { ...priorTimeouts, permissionTimeoutSec: 300 });
      try {
        const budgetMs = resolveInlineGrantWaitMs();
        // Comfortably past the old 90s threshold, comfortably short of the budget.
        const markerAgeMs = TC_GRANT_WAIT_MAX_MS + 45_000;
        const liveTimestamp = Date.now() - markerAgeMs;
        expect(markerAgeMs).toBeLessThan(budgetMs);

        const req = sim.seedRequest({
          id: `req-live-${Date.now()}`,
          kind: "tool_grant_request",
          sourceType: "channel",
          sourceChannel: "telegram",
          sourceConversationId: "conv-live-1",
          requesterExternalUserId: "requester-1",
          requesterChatId: "requester-chat-1",
          guardianExternalUserId: "guardian-1",
          guardianPrincipalId: "test-principal-id",
          toolName: "bash",
          inputDigest: "sha256:livewait",
          expiresAt: Date.now() + 60_000,
        });

        await sim.module.updateGuardianRequest(req.id, {
          followupState: `inline_wait_active:${liveTimestamp}`,
        });

        deliveredReplies.length = 0;
        const approvalResult = await applyGuardianDecision({
          requestId: req.id,
          action: "approve_once",
          actorContext: guardianActor(),
          channelDeliveryContext: {
            replyCallbackUrl: "http://localhost:3000/reply",
            guardianChatId: "guardian-chat-1",
            assistantId: "self",
          },
        });
        expect(approvalResult.applied).toBe(true);

        const retryNotifications = deliveredReplies.filter(
          (r) =>
            typeof r.payload.text === "string" &&
            r.payload.text.includes("Please retry"),
        );
        expect(retryNotifications.length).toBe(0);
      } finally {
        setConfig("timeouts", priorTimeouts);
      }
    });

    test("fresh inline_wait_active marker suppresses retry notification", async () => {
      // Create a request with a FRESH inline_wait_active marker
      const freshTimestamp = Date.now();
      const req = sim.seedRequest({
        id: `req-fresh-${Date.now()}`,
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-fresh-1",
        requesterExternalUserId: "requester-1",
        requesterChatId: "requester-chat-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:fresh",
        expiresAt: Date.now() + 60_000,
      });

      await sim.module.updateGuardianRequest(req.id, {
        followupState: `inline_wait_active:${freshTimestamp}`,
      });

      // Guardian approves while an active inline waiter is running
      deliveredReplies.length = 0;
      const approvalResult = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor(),
        channelDeliveryContext: {
          replyCallbackUrl: "http://localhost:3000/reply",
          guardianChatId: "guardian-chat-1",
          assistantId: "self",
        },
      });
      expect(approvalResult.applied).toBe(true);

      // The retry notification should NOT have been sent — the inline waiter
      // is still active and will consume the grant directly.
      const retryNotifications = deliveredReplies.filter(
        (r) =>
          typeof r.payload.text === "string" &&
          r.payload.text.includes("Please retry"),
      );
      expect(retryNotifications.length).toBe(0);
    });

    test("denied inline wait produces explicit denial (no false success)", async () => {
      // Test via waitForInlineGrant directly: rejection produces "denied" outcome.
      const req = sim.seedRequest({
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:denied-f",
        expiresAt: Date.now() + 60_000,
      });

      // Schedule rejection after 80ms
      const rejectionPromise = (async () => {
        await new Promise((r) => setTimeout(r, 80));
        await applyGuardianDecision({
          requestId: req.id,
          action: "reject",
          actorContext: guardianActor(),
        });
      })();

      const waitResult = await waitForInlineGrant(
        req.id,
        {
          toolName: "bash",
          inputDigest: "sha256:denied-f",
          consumingRequestId: "consume-denied-f",
          conversationId: "conv-1",
          requesterExternalUserId: "requester-1",
          executionChannel: "telegram",
        },
        { maxWaitMs: 2_000, intervalMs: 20 },
      );

      await rejectionPromise;

      expect(waitResult.outcome).toBe("denied");
    });

    test("timeout produces explicit timeout outcome (no false success)", async () => {
      // Test via waitForInlineGrant directly: timeout produces "timeout" outcome.
      const req = sim.seedRequest({
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:timeout-f",
        expiresAt: Date.now() + 60_000,
      });

      const waitResult = await waitForInlineGrant(
        req.id,
        {
          toolName: "bash",
          inputDigest: "sha256:timeout-f",
          consumingRequestId: "consume-timeout-f",
          conversationId: "conv-1",
          requesterExternalUserId: "requester-1",
          executionChannel: "telegram",
        },
        { maxWaitMs: 100, intervalMs: 20 },
      );

      expect(waitResult.outcome).toBe("timeout");
    });
  });

  // ===========================================================================
  // Cross-milestone integration checks
  // ===========================================================================

  describe("cross-milestone integration checks", () => {
    beforeEach(() => {
      resetTables();
      emittedSignals.length = 0;
      deliveredReplies.length = 0;
      mockGuardianBinding = {
        id: "binding-1",
        assistantId: "self",
        channel: "telegram",
        guardianExternalUserId: "guardian-1",
        guardianDeliveryChatId: "guardian-chat-1",
        guardianPrincipalId: "test-principal-id",
        status: "active",
      };
    });

    test("M1+M4: routing state interactivity drives inline wait eligibility", async () => {
      // With guardian binding: interactive + inline wait allowed
      const withBinding: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "trusted_contact",
        guardianExternalUserId: "guardian-1",
      };
      expect(resolveRoutingState(withBinding).promptWaitingAllowed).toBe(true);

      // Without guardian binding: not interactive + inline wait should not enter dead-end
      const withoutBinding: TrustContext = {
        sourceChannel: "telegram",
        trustClass: "trusted_contact",
      };
      expect(resolveRoutingState(withoutBinding).promptWaitingAllowed).toBe(
        false,
      );
    });

    test("M2+M4: bridge and tool_grant_request target the same guardian identity", async () => {
      // Both the confirmation_request bridge (M2) and tool grant request escalation (M4)
      // use the guardian binding's guardianExternalUserId to route notifications.
      // Verify this consistency:

      const guardianRequest = sim.seedRequest({
        id: `req-consistency-${Date.now()}`,
        kind: "tool_approval",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-consistency",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        status: "pending",
        expiresAt: Date.now() + 5 * 60_000,
      });

      const trustContext = makeTrustedContactTrustContext();

      const bridgeResult = await bridgeConfirmationRequestToGuardian({
        guardianRequest,
        trustContext,
        conversationId: "conv-consistency",
        toolName: "bash",
      });

      expect("bridged" in bridgeResult && bridgeResult.bridged).toBe(true);

      // Both the bridge signal and the tool_grant_request signal would target
      // the same guardian binding (guardian-1)
      if (emittedSignals.length > 0) {
        const payload = z
          .record(z.string(), z.unknown())
          .parse(emittedSignals[0].contextPayload);
        expect(payload.requesterExternalUserId).toBe("requester-1");
      }
    });

    test("M4: tool_grant_request resolver is correctly registered", () => {
      const resolver = getResolver("tool_grant_request");
      expect(resolver).toBeDefined();
      expect(resolver!.kind).toBe("tool_grant_request");
    });

    test("M1: guardian actors bypass inline wait entirely (self-approve path)", async () => {
      const handler = new ToolApprovalHandler({
        inlineGrantWait: { maxWaitMs: 100, intervalMs: 20 },
      });
      const toolName = "bash";
      const input = { command: "ls" };
      const context = makeToolContext({
        trustClass: "guardian",
        executionChannel: "telegram",
        requesterExternalUserId: "guardian-1",
      });

      // Guardian actors resolve through the standard permission prompt path,
      // not the grant escalation path. The tool should be allowed without
      // going through grant consumption.
      const result = await handler.checkPreExecutionGates(
        toolName,
        input,
        context,
        "high",
        Date.now(),
      );

      // Guardian + no grant check = allowed without grantConsumed
      // (guardians use the interactive prompt, not the grant system)
      expect(result.allowed).toBe(true);
      if (!result.allowed) {
        return;
      }
      expect(result.grantConsumed).toBeUndefined();
    });

    test("M4: abort signal during inline wait produces aborted outcome", async () => {
      // Test via waitForInlineGrant directly: abort signal produces "aborted" outcome.
      const req = sim.seedRequest({
        kind: "tool_grant_request",
        sourceType: "channel",
        sourceChannel: "telegram",
        sourceConversationId: "conv-1",
        requesterExternalUserId: "requester-1",
        guardianExternalUserId: "guardian-1",
        guardianPrincipalId: "test-principal-id",
        toolName: "bash",
        inputDigest: "sha256:abort-m4",
        expiresAt: Date.now() + 60_000,
      });

      // Stamp inline_wait_active
      const waitMarker = "inline_wait_active:" + Date.now();
      await sim.module.updateGuardianRequest(req.id, {
        followupState: waitMarker,
      });

      const controller = new AbortController();
      // Abort after 100ms
      setTimeout(() => controller.abort(), 100);

      const start = Date.now();
      const waitResult = await waitForInlineGrant(
        req.id,
        {
          toolName: "bash",
          inputDigest: "sha256:abort-m4",
          consumingRequestId: "consume-abort-m4",
          conversationId: "conv-1",
          requesterExternalUserId: "requester-1",
          executionChannel: "telegram",
        },
        { maxWaitMs: 5_000, intervalMs: 20, signal: controller.signal },
      );
      const elapsed = Date.now() - start;

      expect(waitResult.outcome).toBe("aborted");
      // Should exit promptly after the abort signal
      expect(elapsed).toBeLessThan(1_000);

      // Simulate what checkPreExecutionGates does after abort: clear followupState
      await sim.module.updateGuardianRequest(req.id, { followupState: null });

      // After followupState is cleared, a later guardian approval should send retry notification
      const freshReq = sim.getRequest(req.id);
      expect(freshReq?.followupState).toBeNull();
    });
  });

  // ===========================================================================
  // (g) access_request resolver: requester verification-code delivery
  //
  // On approval the requester must receive the 6-digit code so the guardian
  // never has to relay it by hand. On Slack the code is DM'd straight to the
  // requester (a private path is guaranteed via their user ID); other channels
  // keep the courier message because a private path to the requester is not
  // guaranteed there (e.g. a group chat would leak the secret).
  // ===========================================================================

  describe("(g) access_request resolver: requester code delivery", () => {
    const REQUESTER_UID = "U_REQUESTER";
    const GUARDIAN_UID = "U_GUARDIAN";

    function createAccessRequest(overrides: Record<string, unknown> = {}) {
      return sim.seedRequest({
        id: `access-req-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        kind: "access_request",
        sourceType: "channel",
        sourceChannel: "slack",
        sourceConversationId: "conv-access-slack",
        requesterExternalUserId: REQUESTER_UID,
        requesterChatId: "C_SHARED_CHANNEL",
        guardianExternalUserId: GUARDIAN_UID,
        guardianPrincipalId: "test-principal-id",
        toolName: "ingress_access_request",
        expiresAt: Date.now() + 60_000,
        ...overrides,
      });
    }

    beforeEach(() => {
      resetTables();
      deliveredReplies.length = 0;
      emittedSignals.length = 0;
      failDeliveryWhen = null;
    });

    test("on-channel Slack approval DMs the verification code to the requester", async () => {
      const req = createAccessRequest();

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor({
          channel: "slack",
          actorExternalUserId: GUARDIAN_UID,
        }),
        channelDeliveryContext: {
          replyCallbackUrl:
            "http://localhost:3000/deliver/slack?threadTs=111.222",
          guardianChatId: "C_SHARED_CHANNEL",
          assistantId: "self",
        },
      });

      expect(result.applied).toBe(true);

      // The requester receives the actual code in their DM (chatId = user ID),
      // not a "ask the guardian" courier message.
      const requesterCodeReply = deliveredReplies.find(
        (r) =>
          r.payload.chatId === REQUESTER_UID &&
          typeof r.payload.text === "string" &&
          r.payload.text.includes("123456"),
      );
      expect(requesterCodeReply).toBeDefined();
      expect(requesterCodeReply!.payload.text).toContain(
        "your access request was approved",
      );
      // The code DM is durable, so it carries no audience: restricting it
      // would cost durability without hiding it from anyone.
      expect(requesterCodeReply!.payload.audience).toBeUndefined();
      // threadTs (the guardian's channel thread) is stripped for the DM.
      expect(requesterCodeReply!.url).not.toContain("threadTs");

      // No courier "receive from the guardian" message goes to the requester.
      const courier = deliveredReplies.find(
        (r) =>
          typeof r.payload.text === "string" &&
          r.payload.text.includes("receive from the guardian"),
      );
      expect(courier).toBeUndefined();
    });

    test("desktop-decided approval DMs the code to the Slack requester via the deliver path", async () => {
      const req = createAccessRequest();

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        // Desktop decision: no channelDeliveryContext, actor on the cadet channel.
        actorContext: guardianActor({
          channel: "cadet",
          actorExternalUserId: undefined,
        }),
      });

      expect(result.applied).toBe(true);

      const requesterCodeReply = deliveredReplies.find(
        (r) =>
          r.payload.chatId === REQUESTER_UID &&
          typeof r.payload.text === "string" &&
          r.payload.text.includes("123456"),
      );
      expect(requesterCodeReply).toBeDefined();
      expect(requesterCodeReply!.url).toContain("/deliver/slack");
      expect(requesterCodeReply!.payload.text).toContain(
        "your access request was approved",
      );

      // The off-channel approve path records the verification_sent lifecycle
      // signal too — parity with the on-channel path.
      const verificationSent = emittedSignals.filter(
        (s) =>
          s.sourceEventName === "ingress.trusted_contact.verification_sent",
      );
      expect(verificationSent.length).toBe(1);
    });

    test("off-channel approval still records verification_sent when the requester DM fails", async () => {
      const req = createAccessRequest();
      // Fail the direct DM and the courier fallback (both target the requester).
      failDeliveryWhen = (payload) => payload.chatId === REQUESTER_UID;

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor({
          channel: "cadet",
          actorExternalUserId: undefined,
        }),
      });

      expect(result.applied).toBe(true);

      // The guardian still receives the code via the inline reply, and the
      // lifecycle signal is recorded even though the requester DM failed — the
      // session was minted and the request was approved.
      const replyText = result.applied ? result.resolverReplyText : undefined;
      expect(replyText).toContain("123456");
      const verificationSent = emittedSignals.filter(
        (s) =>
          s.sourceEventName === "ingress.trusted_contact.verification_sent",
      );
      expect(verificationSent.length).toBe(1);
    });

    test("off-channel approval on a channel with no deliverable callback (e.g. a plugin channel) still records verification_sent", async () => {
      // `plugin` has no deliver URL (resolveDeliverCallbackUrlForChannel returns
      // null), so the requester cannot be auto-notified here. The guardian still
      // receives the code inline, so the lifecycle transition must be recorded —
      // the emit must not be gated on requester deliverability.
      const req = createAccessRequest({
        sourceChannel: "plugin",
        requesterChatId: "plugin-requester-1",
        sourceConversationId: "conv-access-plugin",
      });

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor({
          channel: "cadet",
          actorExternalUserId: undefined,
        }),
      });

      expect(result.applied).toBe(true);

      // Guardian gets the code inline; no requester delivery is attempted because
      // there is no deliver callback for the channel.
      const replyText = result.applied ? result.resolverReplyText : undefined;
      expect(replyText).toContain("123456");
      const requesterDelivery = deliveredReplies.find(
        (r) => r.payload.chatId === "plugin-requester-1",
      );
      expect(requesterDelivery).toBeUndefined();

      // The audit/lifecycle signal is still recorded for this off-channel approve.
      const verificationSent = emittedSignals.filter(
        (s) =>
          s.sourceEventName === "ingress.trusted_contact.verification_sent",
      );
      expect(verificationSent.length).toBe(1);
    });

    test("non-Slack channel keeps the courier message and never delivers the code to the requester chat", async () => {
      const req = createAccessRequest({
        sourceChannel: "telegram",
        requesterChatId: "requester-chat-1",
        sourceConversationId: "conv-access-telegram",
      });

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor({
          channel: "telegram",
          actorExternalUserId: GUARDIAN_UID,
        }),
        channelDeliveryContext: {
          replyCallbackUrl: "http://localhost:3000/deliver/telegram",
          guardianChatId: "guardian-chat-1",
          assistantId: "self",
        },
      });

      expect(result.applied).toBe(true);

      // The requester is told to expect the code from the guardian; the secret is
      // never delivered to the requester's (possibly group) chat.
      const requesterReply = deliveredReplies.find(
        (r) => r.payload.chatId === "requester-chat-1",
      );
      expect(requesterReply).toBeDefined();
      expect(requesterReply!.payload.text).toContain(
        "receive from the guardian",
      );
      expect(requesterReply!.payload.text).not.toContain("123456");
    });

    test("Slack shared-channel fallback posts an ephemeral notice to the channel when the DM fails", async () => {
      const req = createAccessRequest();

      // Make the direct DM (to the U... user ID) fail so the courier fallback runs.
      failDeliveryWhen = (payload) => payload.chatId === REQUESTER_UID;

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        actorContext: guardianActor({
          channel: "slack",
          actorExternalUserId: GUARDIAN_UID,
        }),
        channelDeliveryContext: {
          replyCallbackUrl:
            "http://localhost:3000/deliver/slack?threadTs=111.222",
          guardianChatId: "C_SHARED_CHANNEL",
          assistantId: "self",
        },
      });

      expect(result.applied).toBe(true);

      // The courier notice falls back to an ephemeral message targeting the
      // originating channel (C...), since chat.postEphemeral needs a channel ID —
      // not the requester's user ID.
      const courier = deliveredReplies.find(
        (r) =>
          typeof r.payload.text === "string" &&
          r.payload.text.includes("receive from the guardian"),
      );
      expect(courier).toBeDefined();
      expect(courier!.payload.chatId).toBe("C_SHARED_CHANNEL");
      expect(courier!.payload.audience).toEqual({
        kind: "oneReader",
        userId: REQUESTER_UID,
      });
    });

    test("guardian-facing reply uses the requester's display name, not the raw ID", async () => {
      // Seed a contact so the resolver can resolve a display name.
      seedContactChannel({
        sourceChannel: "slack",
        externalUserId: REQUESTER_UID,
        displayName: "Alice",
        status: "unverified",
      });

      const req = createAccessRequest();

      const result = await applyGuardianDecision({
        requestId: req.id,
        action: "approve_once",
        // Desktop decision → resolver returns guardianReplyText for assertion.
        actorContext: guardianActor({
          channel: "cadet",
          actorExternalUserId: undefined,
        }),
      });

      expect(result.applied).toBe(true);
      const replyText = result.applied ? result.resolverReplyText : undefined;
      expect(replyText).toContain("Alice");
      expect(replyText).not.toContain(REQUESTER_UID);
    });
  });
});
