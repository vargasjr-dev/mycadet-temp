import { beforeAll } from "bun:test";
import { beforeEach, describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import {
  OPENAI_PROJECT_KEY_REDACTION_MARKER,
  SYNTHETIC_OPENAI_PROJECT_KEY,
} from "../__tests__/secret-fixtures.js";
import { createConversation } from "./conversation-crud.js";
import { getDb } from "./db-connection.js";
import { toolInvocations } from "./schema/conversations.js";
import {
  recordToolDenied,
  recordToolError,
  recordToolExecuted,
} from "./tool-audit.js";

useWorkspaceDatabase();
beforeAll(() => {
  createConversation({ id: "conv-audit" });
});
function readRows() {
  return getDb()
    .select()
    .from(toolInvocations)
    .orderBy(sql`rowid`)
    .all();
}

const ATTRIBUTION = {
  callSite: "mainAgent" as const,
  activeProfile: "balanced",
  overrideProfile: null,
  callSiteProfile: null,
  appliedProfile: "balanced",
  profileSource: "active" as const,
  resolvedProvider: "anthropic",
  resolvedModel: "model-a",
  resolvedMixArm: null,
};

describe("tool audit terminals", () => {
  beforeEach(() => {
    getDb().delete(toolInvocations).run();
  });

  test("keeps execution errors separate from permission and plain text previews", () => {
    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: {},
      resultContent: "File missing",
      resultBytes: 12,
      isError: true,
      decision: "allow",
      riskLevel: "low",
      durationMs: 12,
      attribution: null,
    });
    expect(readRows()[0]).toMatchObject({
      result: "File missing",
      decision: "allow",
      isError: true,
    });
  });

  test("records executed rows with truncated output", () => {
    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: { path: "/tmp/a" },
      resultContent: "x".repeat(1200),
      resultBytes: 1200,
      decision: "allow",
      riskLevel: "low",
      durationMs: 12,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].conversationId).toBe("conv-audit");
    expect(records[0].toolName).toBe("file_read");
    expect(records[0].input).toBe(JSON.stringify({ path: "/tmp/a" }));
    expect(records[0].result).toHaveLength(1000);
    expect(records[0].decision).toBe("allow");
    expect(records[0].riskLevel).toBe("low");
    expect(records[0].durationMs).toBe(12);
  });

  test("records denied rows with expected normalized results", () => {
    recordToolDenied({
      conversationId: "conv-audit",
      toolName: "bash",
      input: { command: "rm -rf /tmp" },
      reason: "Blocked by deny rule: rm *",
      riskLevel: "high",
      durationMs: 20,
    });
    recordToolDenied({
      conversationId: "conv-audit",
      toolName: "bash",
      input: { command: "sudo rm -rf /tmp" },
      reason: "Permission denied by user",
      riskLevel: "high",
      durationMs: 22,
    });

    const records = readRows();
    expect(records).toHaveLength(2);
    expect(records[0].result).toBe("denied: Blocked by deny rule: rm *");
    expect(records[0].decision).toBe("denied");
    expect(records[1].result).toBe("denied");
    expect(records[1].decision).toBe("denied");
  });

  test("redacts known-pattern secrets in tool result content before recording", () => {
    // Anthropic key pattern requires 80+ chars after "sk-ant-"
    const anthropicKey =
      "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" +
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "bash",
      input: { command: "echo $ANTHROPIC_API_KEY" },
      resultContent: `key=${anthropicKey}`,
      resultBytes: 100,
      decision: "allow",
      riskLevel: "low",
      durationMs: 5,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].result).not.toContain("sk-ant-api03-");
    expect(records[0].result).toContain("<redacted");
  });

  test("redacts known-pattern secrets in tool inputs across executed/error/denied", () => {
    const input = {
      command: `export OPENAI_API_KEY="${SYNTHETIC_OPENAI_PROJECT_KEY}"`,
    };

    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "bash",
      input,
      resultContent: "ok",
      resultBytes: 2,
      decision: "allow",
      riskLevel: "low",
      durationMs: 5,
      attribution: null,
    });
    recordToolError({
      conversationId: "conv-audit",
      toolName: "bash",
      input,
      errorMessage: "boom",
      isExpected: false,
      riskLevel: "low",
      durationMs: 5,
      attribution: null,
    });
    recordToolDenied({
      conversationId: "conv-audit",
      toolName: "bash",
      input,
      reason: "Permission denied by user",
      riskLevel: "high",
      durationMs: 5,
    });

    const records = readRows();
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record.input).not.toContain(SYNTHETIC_OPENAI_PROJECT_KEY);
      // The stored input must remain parseable JSON: string leaves are
      // redacted before stringification, so the marker lands inside a JSON
      // string value (its quotes escaped) instead of corrupting the
      // serialized form.
      const parsed = z
        .looseObject({ command: z.string() })
        .parse(JSON.parse(z.string().parse(record.input)));
      expect(parsed.command).toContain(OPENAI_PROJECT_KEY_REDACTION_MARKER);
    }
  });

  test("benign inputs round-trip byte-identical (no false-positive mangling)", () => {
    const input = {
      command: "git log --oneline -5 && echo done",
      cwd: "/tmp/project",
      env: { LANG: "en_US.UTF-8" },
    };

    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "bash",
      input,
      resultContent: "ok",
      resultBytes: 2,
      decision: "allow",
      riskLevel: "low",
      durationMs: 2,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].input).toBe(JSON.stringify(input));
  });

  test("redacts sensitive KEYS whose values are not secret-shaped", () => {
    // Field-key redaction: a value under a sensitive key (`password`, `token`,
    // …) must be redacted even when the value itself matches no secret pattern
    // — a pattern scan alone would persist `hunter2` / an opaque token verbatim.
    const input = { username: "alice", password: "hunter2", token: "abc123" };

    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "login",
      input,
      resultContent: "ok",
      resultBytes: 2,
      decision: "allow",
      riskLevel: "low",
      durationMs: 2,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    const stored = z
      .looseObject({
        username: z.string(),
        password: z.string(),
        token: z.string(),
      })
      .parse(JSON.parse(z.string().parse(records[0].input)));
    // Non-sensitive keys pass through; sensitive-key values are redacted.
    expect(stored.username).toBe("alice");
    expect(stored.password).not.toBe("hunter2");
    expect(stored.password).toContain("redacted");
    expect(stored.token).not.toBe("abc123");
    expect(stored.token).toContain("redacted");
  });

  test("does not redact non-secret content like UUIDs or hashes", () => {
    const safeContent =
      "file id: 550e8400-e29b-41d4-a716-446655440000, sha: a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: { path: "/tmp/data" },
      resultContent: safeContent,
      resultBytes: Buffer.byteLength(safeContent),
      decision: "allow",
      riskLevel: "low",
      durationMs: 3,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].result).toBe(safeContent);
  });

  test("records error rows sized from the built error string", () => {
    recordToolError({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: { path: "/tmp/secret" },
      errorMessage: "boom",
      isExpected: false,
      riskLevel: "low",
      durationMs: 9,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].result).toBe("error: boom");
    expect(records[0].decision).toBe("error");
    expect(records[0].argBytes).toBe(
      Buffer.byteLength(JSON.stringify({ path: "/tmp/secret" }), "utf8"),
    );
    expect(records[0].resultBytes).toBe(Buffer.byteLength("error: boom"));
  });

  test("sizes bytes from the full payloads, before truncation and redaction", () => {
    // 1200-char result: the stored result is capped at 1000 but resultBytes
    // reflects the full raw payload the executor measured. "é" is 1 char /
    // 2 utf8 bytes, proving byte (not char) accounting.
    const rawResultBytes = Buffer.byteLength("é".repeat(1200), "utf8");
    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: { path: "/tmp/a" },
      resultContent: "é".repeat(1200),
      resultBytes: rawResultBytes,
      decision: "allow",
      riskLevel: "low",
      durationMs: 12,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].result).toHaveLength(1000);
    expect(records[0].argBytes).toBe(
      Buffer.byteLength(JSON.stringify({ path: "/tmp/a" }), "utf8"),
    );
    expect(records[0].resultBytes).toBe(2400);
  });

  test("reports the caller-supplied raw resultBytes, not the sanitized content size", () => {
    // For sensitive-output tools, the executor passes the RAW result size
    // separately from the placeholder-rewritten content stored for audit.
    const sanitizedContent = "code: CADET_ASSISTANT_INVITE_CODE_AB12CD34";
    const rawSize = 4096;

    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "create_invite",
      input: { count: 1 },
      resultContent: sanitizedContent,
      resultBytes: rawSize,
      decision: "allow",
      riskLevel: "low",
      durationMs: 4,
      attribution: null,
    });

    const records = readRows();
    expect(records).toHaveLength(1);
    expect(records[0].resultBytes).toBe(rawSize);
    expect(records[0].resultBytes).not.toBe(
      Buffer.byteLength(sanitizedContent, "utf8"),
    );
  });

  test("maps attribution onto executed rows and leaves denied rows null", () => {
    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: { path: "/tmp/a" },
      resultContent: "ok",
      resultBytes: 2,
      decision: "allow",
      riskLevel: "low",
      durationMs: 12,
      attribution: ATTRIBUTION,
    });
    recordToolExecuted({
      conversationId: "conv-audit",
      toolName: "file_read",
      input: { path: "/tmp/b" },
      resultContent: "ok",
      resultBytes: 2,
      decision: "allow",
      riskLevel: "low",
      durationMs: 3,
      attribution: null,
    });
    recordToolDenied({
      conversationId: "conv-audit",
      toolName: "bash",
      input: { command: "rm -rf /tmp" },
      reason: "Permission denied by user",
      riskLevel: "high",
      durationMs: 1,
    });

    const records = readRows();
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      provider: "anthropic",
      model: "model-a",
      inferenceProfile: "balanced",
      inferenceProfileSource: "active",
    });
    expect(records[1]).toMatchObject({
      provider: null,
      model: null,
      inferenceProfile: null,
      inferenceProfileSource: null,
    });
    expect(records[2].provider).toBeNull();
    expect(records[2].argBytes).toBeNull();
    expect(records[2].resultBytes).toBeNull();
  });
});
