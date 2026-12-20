/**
 * Tests for the `assistant conversations import` CLI command.
 *
 * Validates:
 *   - Valid input → cliIpcCall("conversations_import", { conversations: [...] })
 *   - Empty conversations array → cliIpcCall NOT called, human output
 *   - Invalid JSON → cliIpcCall NOT called, process.exitCode = 1
 *   - Missing required fields → cliIpcCall NOT called, process.exitCode = 1
 *   - IPC failure reports the error and exits with code 10
 *   - Success + --json → JSON output
 *   - Success without --json → human readable output with skipped/errors
 *   - --file <path> → reads from file
 *   - Missing file → error and process.exitCode = 1
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { requireObjectRecord } from "../../__tests__/helpers/require-object-record.js";
import { useCliRequests } from "../../__tests__/requests-mock.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";

const ipc = useCliRequests();

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

/** The result that cliIpcCall will return. */
let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
  statusCode?: number;
} = {
  ok: true,
  result: {
    ok: true,
    imported: 1,
    skipped: 0,
    messages: 2,
    errors: [],
  },
};

const { registerConversationsImportCommand } =
  await import("./conversations-import.js");
const { applyCommandHelp } = await import("../lib/cli-command-help.js");
const { conversationsHelp } = await import("./conversations.help.js");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Temp directory used for file-based tests. */
let tmpDir: string;

function makeTmpFile(content: string, filename = "import.json"): string {
  const filePath = join(tmpDir, filename);
  writeFileSync(filePath, content, "utf-8");
  return filePath;
}

function runCommand(args: string[]) {
  return runCliCommand((program) => {
    const conversations = program.command("conversations");
    applyCommandHelp(conversations, conversationsHelp);
    registerConversationsImportCommand(conversations);
  }, args);
}

// ---------------------------------------------------------------------------
// Reset between tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  ipc.on("conversations_import", () => mockIpcResult);
  tmpDir = mkdtempSync(join(tmpdir(), "conv-import-test-"));
  mockIpcResult = {
    ok: true,
    result: {
      ok: true,
      imported: 1,
      skipped: 0,
      messages: 2,
      errors: [],
    },
  };
  process.exitCode = 0;
});

afterEach(() => {
  process.exitCode = 0;
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
});

// ---------------------------------------------------------------------------
// Valid import via --file
// ---------------------------------------------------------------------------

describe("conversations import — valid input", () => {
  test("calls conversations_import with conversations from --file", async () => {
    const payload = {
      conversations: [
        {
          title: "Test Chat",
          messages: [
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there!" },
          ],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { exitCode } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()).toBeDefined();
    expect(ipc.lastCall()?.method).toBe("conversations_import");
    expect(
      z
        .record(z.string(), z.unknown())
        .parse(jsonObjectSchema.parse(ipc.lastCall()?.params).body)
        .conversations,
    ).toHaveLength(1);
  });

  test("with sourceKey passes it through to IPC", async () => {
    const payload = {
      conversations: [
        {
          sourceKey: "chatgpt:abc123",
          title: "Exported Chat",
          createdAt: 1700000000000,
          messages: [{ role: "user", content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    await runCommand(["conversations", "import", "--file", filePath]);

    expect(ipc.lastCall()).toBeDefined();
    const convs = z
      .array(jsonObjectSchema)
      .parse(
        z
          .record(z.string(), z.unknown())
          .parse(requireObjectRecord(ipc.lastCall()?.params).body)
          .conversations,
      );
    expect(convs[0]!.sourceKey).toBe("chatgpt:abc123");
    expect(convs[0]!.title).toBe("Exported Chat");
  });
});

// ---------------------------------------------------------------------------
// Empty conversations array
// ---------------------------------------------------------------------------

describe("conversations import — empty array", () => {
  test("does not call cliIpcCall for empty conversations array", async () => {
    const payload = { conversations: [] };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { exitCode, stdout } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(0);
    expect(ipc.lastCall()).toBeUndefined();
    expect(stdout).toContain("No conversations to import");
  });

  test("--json outputs JSON for empty array without calling IPC", async () => {
    const payload = { conversations: [] };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { stdout } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
      "--json",
    ]);

    expect(ipc.lastCall()).toBeUndefined();
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.imported).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Invalid JSON
// ---------------------------------------------------------------------------

describe("conversations import — invalid JSON", () => {
  test("does not call cliIpcCall for invalid JSON, sets exitCode=1", async () => {
    const filePath = makeTmpFile("this is not json");

    const { exitCode, stderr } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
    expect(stderr).toContain("Error:");
  });

  test("--json outputs error JSON for invalid JSON", async () => {
    const filePath = makeTmpFile("{bad json}");

    const { stdout } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
      "--json",
    ]);

    expect(ipc.lastCall()).toBeUndefined();
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Validation errors
// ---------------------------------------------------------------------------

describe("conversations import — validation errors", () => {
  test("missing title sets exitCode=1 and does not call IPC", async () => {
    const payload = {
      conversations: [
        {
          messages: [{ role: "user", content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { exitCode } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
  });

  test("empty messages array sets exitCode=1", async () => {
    const payload = {
      conversations: [{ title: "Chat", messages: [] }],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { exitCode } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
  });

  test("missing message role sets exitCode=1", async () => {
    const payload = {
      conversations: [
        {
          title: "Chat",
          messages: [{ content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { exitCode } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
  });

  test("non-object input sets exitCode=1", async () => {
    const filePath = makeTmpFile(JSON.stringify([1, 2, 3]));

    const { exitCode } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Missing file
// ---------------------------------------------------------------------------

describe("conversations import — file errors", () => {
  test("missing --file path sets exitCode=1", async () => {
    const { exitCode, stderr } = await runCommand([
      "conversations",
      "import",
      "--file",
      "/nonexistent/path/import.json",
    ]);

    expect(exitCode).toBe(1);
    expect(ipc.lastCall()).toBeUndefined();
    expect(stderr).toContain("File not found");
  });
});

// ---------------------------------------------------------------------------
// IPC error
// ---------------------------------------------------------------------------

describe("conversations import — IPC error", () => {
  test("reports IPC failure on stderr and exits with code 10", async () => {
    mockIpcResult = {
      ok: false,
      error: "Daemon not running",
      statusCode: undefined,
    };

    const payload = {
      conversations: [
        {
          title: "Test",
          messages: [{ role: "user", content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const result = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(ipc.lastCall()).toBeDefined();
    expect(result.exitCode).toBe(10);
    expect(result.stderr).toContain("Daemon not running");
  });
});

// ---------------------------------------------------------------------------
// Success output formats
// ---------------------------------------------------------------------------

describe("conversations import — output formats", () => {
  test("success without --json outputs human-readable summary", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        ok: true,
        imported: 3,
        skipped: 1,
        messages: 10,
        errors: [],
      },
    };

    const payload = {
      conversations: [
        {
          title: "Chat 1",
          messages: [{ role: "user", content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { stdout } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(stdout).toContain("Imported 3 conversation(s)");
    expect(stdout).toContain("10 message(s)");
    expect(stdout).toContain("Skipped 1");
  });

  test("success with --json outputs structured JSON result", async () => {
    const resultPayload = {
      ok: true,
      imported: 2,
      skipped: 0,
      messages: 5,
      errors: [],
    };
    mockIpcResult = { ok: true, result: resultPayload };

    const payload = {
      conversations: [
        {
          title: "Chat",
          messages: [{ role: "user", content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { stdout } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
      "--json",
    ]);

    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.imported).toBe(2);
    expect(parsed.messages).toBe(5);
  });

  test("includes error count in human-readable output when errors exist", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        ok: false,
        imported: 1,
        skipped: 0,
        messages: 2,
        errors: [{ index: 1, error: "something failed" }],
      },
    };

    const payload = {
      conversations: [
        {
          title: "Chat",
          messages: [{ role: "user", content: "Hello" }],
        },
      ],
    };
    const filePath = makeTmpFile(JSON.stringify(payload));

    const { stdout } = await runCommand([
      "conversations",
      "import",
      "--file",
      filePath,
    ]);

    expect(stdout).toContain("Failed: 1 conversation(s)");
  });
});
