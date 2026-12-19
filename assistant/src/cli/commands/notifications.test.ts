import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";

// ---------------------------------------------------------------------------
// Test isolation: mock logger and IPC client
// ---------------------------------------------------------------------------

// Track cliIpcCall invocations and control responses
const ipcCalls: Array<{ method: string; params?: Record<string, unknown> }> =
  [];
let ipcResponse: {
  ok: boolean;
  result?: unknown;
  error?: string;
  statusCode?: number;
} = {
  ok: true,
  result: {},
};

const exitCodeFromIpcResult = (r: { statusCode?: number }): number => {
  if (r.statusCode === undefined) {
    return 10;
  }
  if (r.statusCode >= 500) {
    return 3;
  }
  if (r.statusCode >= 400) {
    return 2;
  }
  return 1;
};

mock.module("../../ipc/cli-client.js", () => ({
  cliIpcCall: async (method: string, params?: Record<string, unknown>) => {
    ipcCalls.push({ method, params });
    return ipcResponse;
  },
  exitFromIpcResult: (r: {
    ok: false;
    error?: string;
    statusCode?: number;
  }) => {
    process.stderr.write((r.error ?? "Unknown error") + "\n");
    process.exitCode = exitCodeFromIpcResult(r);
  },
  exitCodeFromIpcResult,
}));

import { Command } from "commander";

import { registerNotificationsCommand } from "./notifications.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface CommandResult {
  parsed: Record<string, unknown>;
  stderr: string;
  exitCode: number;
}

interface RawCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Run a notifications subcommand and capture the JSON output.
 * Always passes --json to get compact, single-line JSON output and suppress log messages.
 *
 * Follows the same process.exitCode pattern as credential-cli.test.ts:
 * reset to 0, capture, then reset back to 0 so bun test exits cleanly.
 */
async function runCommand(args: string[]): Promise<CommandResult> {
  const raw = await runRawCommand(["notifications", "--json", ...args]);

  const firstLine = raw.stdout.trim().split("\n")[0];
  const parsed = firstLine ? jsonObjectSchema.parse(JSON.parse(firstLine)) : {};

  return { parsed, stderr: raw.stderr, exitCode: raw.exitCode };
}

async function runRawCommand(args: string[]): Promise<RawCommandResult> {
  const chunks: string[] = [];
  const stderrChunks: string[] = [];
  const originalWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;

  process.exitCode = 0;

  process.stdout.write = (chunk: string | Buffer) => {
    chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    return true;
  };

  process.stderr.write = (chunk: string | Buffer) => {
    stderrChunks.push(typeof chunk === "string" ? chunk : chunk.toString());
    return true;
  };

  try {
    const program = new Command();
    program.exitOverride();
    registerNotificationsCommand(program);
    await program.parseAsync(["node", "test", ...args]);
  } catch {
    // Commander throws on .exitOverride() for --help/errors; ignore
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalStderrWrite;
  }

  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;

  return {
    stdout: chunks.join(""),
    stderr: stderrChunks.join(""),
    exitCode,
  };
}

function lastSendBody(): Record<string, unknown> {
  expect(ipcCalls).toHaveLength(1);
  expect(ipcCalls[0].method).toBe("emit_notification_signal");
  return jsonObjectSchema.parse(ipcCalls[0].params?.body);
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  ipcCalls.length = 0;
  ipcResponse = {
    ok: true,
    result: {
      signalId: "mock-id",
      dispatched: true,
      deduplicated: false,
      reason: "ok",
    },
  };
  process.exitCode = 0;
});

afterAll(() => {
  process.exitCode = 0;
});

// ---------------------------------------------------------------------------
// send subcommand
// ---------------------------------------------------------------------------

describe("notifications send", () => {
  test("send with valid args calls emit_notification_signal via IPC", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hello",
    ]);

    expect(exitCode).toBe(0);
    expect(parsed.ok).toBe(true);
    expect(parsed.signalId).toBe("mock-id");

    const body = lastSendBody();
    expect(body.sourceChannel).toBe("assistant_tool");
    expect(body.sourceEventName).toBe("schedule.notify");
    const payload = jsonObjectSchema.parse(body.contextPayload);
    expect(payload.requestedMessage).toBe("Hello");
  });

  test("send passes urgency and attention hints", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "scheduler",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Test",
      "--urgency",
      "high",
      "--requires-action",
      "--is-async-background",
    ]);

    expect(exitCode).toBe(0);
    expect(parsed.ok).toBe(true);

    const hints = jsonObjectSchema.parse(lastSendBody().attentionHints);
    expect(hints.urgency).toBe("high");
    expect(hints.requiresAction).toBe(true);
    expect(hints.isAsyncBackground).toBe(true);
  });

  test("send passes preferred channels", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hello",
      "--preferred-channels",
      "telegram,slack",
    ]);

    expect(exitCode).toBe(0);
    expect(parsed.ok).toBe(true);

    const payload = jsonObjectSchema.parse(lastSendBody().contextPayload);
    expect(payload.preferredChannels).toEqual(["telegram", "slack"]);
  });

  test("send passes exclusive channel allowlist", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "user.send_notification",
      "--message",
      "Alarm",
      "--channels",
      "telegram",
      "--urgent",
    ]);

    expect(exitCode).toBe(0);
    expect(parsed.ok).toBe(true);
    expect(parsed.selectedChannels).toEqual([]);
    expect(parsed.deliveryResults).toEqual([]);
    expect(parsed.receiptClass).toBe("unknown");

    const payload = jsonObjectSchema.parse(lastSendBody().contextPayload);
    expect(payload.channelAllowlist).toEqual(["telegram"]);
    expect(payload.preferredChannels).toBeUndefined();
  });

  test("send rejects invalid urgency", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hello",
      "--urgency",
      "invalid",
    ]);

    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("invalid");
    expect(parsed.error).toContain("low");
    expect(parsed.error).toContain("medium");
    expect(parsed.error).toContain("high");

    // Urgency validation is local — no IPC call should have been made
    expect(ipcCalls).toHaveLength(0);
  });

  test("send rejects invalid source-channel", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "water_reminder",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hello",
    ]);

    expect(exitCode).toBe(1);
    expect(parsed).toEqual({
      ok: false,
      error:
        'Invalid source-channel "water_reminder". Must be one of: assistant_tool, cadet, phone, telegram, slack, scheduler, watcher',
    });
    expect(ipcCalls).toHaveLength(0);
  });

  test("send help lists source-channel values", async () => {
    const { stdout, exitCode } = await runRawCommand([
      "notifications",
      "send",
      "--help",
    ]);

    expect(exitCode).toBe(0);
    const normalizedHelp = stdout.replace(/\s+/g, " ");
    expect(normalizedHelp).toContain(
      "One of: assistant_tool, cadet, phone, telegram, slack, scheduler, watcher",
    );
    expect(normalizedHelp).toContain("(default: assistant_tool)");
  });

  test("send --conversation-id pins the cadet affinity hint", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hi",
      "--conversation-id",
      "conv-123",
    ]);

    expect(exitCode).toBe(0);
    expect(parsed.ok).toBe(true);

    const body = lastSendBody();
    expect(body.conversationAffinityHint).toEqual({ cadet: "conv-123" });
  });

  test("send omits conversationAffinityHint when --conversation-id not passed", async () => {
    await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hi",
    ]);

    const body = lastSendBody();
    expect(body.conversationAffinityHint).toBeUndefined();
  });

  test("send rejects empty --conversation-id", async () => {
    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hi",
      "--conversation-id",
      "   ",
    ]);

    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("Conversation ID must be a non-empty string");
    expect(ipcCalls).toHaveLength(0);
  });

  test("send surfaces IPC error response as JSON envelope in --json mode", async () => {
    ipcResponse = {
      ok: false,
      error: "Could not connect to assistant daemon. Is it running?",
    };

    const { parsed, stderr, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hello",
    ]);

    // Transport failure (no statusCode) maps to exit 10 per exitFromIpcResult.
    expect(exitCode).toBe(10);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Could not connect");
    // --json mode keeps error on stdout envelope, not stderr.
    expect(stderr).toBe("");
  });

  test("send maps daemon 4xx to exit 2 while preserving --json envelope", async () => {
    ipcResponse = {
      ok: false,
      error: "Invalid signal payload",
      statusCode: 422,
    };

    const { parsed, exitCode } = await runCommand([
      "send",
      "--source-channel",
      "assistant_tool",
      "--source-event-name",
      "schedule.notify",
      "--message",
      "Hello",
    ]);

    expect(exitCode).toBe(2);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("Invalid signal payload");
  });
});

// ---------------------------------------------------------------------------
// send — minimal-surface ergonomics (--urgent and source defaults)
// ---------------------------------------------------------------------------

describe("notifications send — minimal-surface ergonomics", () => {
  test("--urgent maps to urgency=critical + requiresAction=true", async () => {
    const { exitCode } = await runCommand([
      "send",
      "--message",
      "Pager: prod is down",
      "--urgent",
    ]);

    expect(exitCode).toBe(0);
    const hints = jsonObjectSchema.parse(lastSendBody().attentionHints);
    expect(hints.urgency).toBe("critical");
    expect(hints.requiresAction).toBe(true);
  });

  test("missing --source-channel defaults to 'assistant_tool'", async () => {
    const { exitCode } = await runCommand(["send", "--message", "hello"]);

    expect(exitCode).toBe(0);
    const body = lastSendBody();
    expect(body.sourceChannel).toBe("assistant_tool");
    // The context payload echoes the source channel via requestedBySource.
    const payload = jsonObjectSchema.parse(body.contextPayload);
    expect(payload.requestedBySource).toBe("assistant_tool");
  });

  test("missing --source-event-name defaults to 'assistant.share'", async () => {
    const { exitCode } = await runCommand(["send", "--message", "hello"]);

    expect(exitCode).toBe(0);
    expect(lastSendBody().sourceEventName).toBe("assistant.share");
  });

  test("explicit --urgency high still overrides defaults when --urgent is absent", async () => {
    const { exitCode } = await runCommand([
      "send",
      "--message",
      "stand-up reminder",
      "--urgency",
      "high",
    ]);

    expect(exitCode).toBe(0);
    const hints = jsonObjectSchema.parse(lastSendBody().attentionHints);
    expect(hints.urgency).toBe("high");
    // Without --urgent or --requires-action, requiresAction stays at the new
    // default of false.
    expect(hints.requiresAction).toBe(false);
  });

  test("explicit --urgency wins even when --urgent is also passed (back-compat)", async () => {
    const { exitCode } = await runCommand([
      "send",
      "--message",
      "deploy complete",
      "--urgent",
      "--urgency",
      "medium",
    ]);

    expect(exitCode).toBe(0);
    const hints = jsonObjectSchema.parse(lastSendBody().attentionHints);
    expect(hints.urgency).toBe("medium");
    // --urgent still flips requiresAction since no explicit flag was passed.
    expect(hints.requiresAction).toBe(true);
  });

  test("explicit --no-requires-action wins even when --urgent is passed", async () => {
    const { exitCode } = await runCommand([
      "send",
      "--message",
      "fyi only",
      "--urgent",
      "--no-requires-action",
    ]);

    expect(exitCode).toBe(0);
    const hints = jsonObjectSchema.parse(lastSendBody().attentionHints);
    expect(hints.urgency).toBe("critical");
    expect(hints.requiresAction).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// list subcommand
// ---------------------------------------------------------------------------

describe("notifications list", () => {
  beforeEach(async () => {
    const { getDb, getSqlite } =
      await import("../../persistence/db-connection.js");
    const { migrateNotificationInbox } =
      await import("../../persistence/migrations/392-notification-inbox.js");
    migrateNotificationInbox(getDb());
    getSqlite().exec("DELETE FROM notification_inbox");
  });

  test("lists the local inbox without contacting the daemon", async () => {
    const { appendFeedItem } =
      await import("../../notifications/inbox-store.js");
    const item = {
      id: "new",
      type: "notification",
      priority: 50,
      title: "Hello",
      summary: "Background sync done",
      timestamp: "2026-05-28T10:00:00.000Z",
      status: "new",
      createdAt: "2026-05-28T10:00:00.000Z",
      urgency: "medium",
      category: "email",
      fromAssistant: true,
      noteworthy: true,
      conversationId: "conv-abc",
    } as const;
    await appendFeedItem(item);
    await appendFeedItem({
      ...item,
      id: "dismissed",
      status: "dismissed",
      priority: 25,
    });
    await appendFeedItem({
      ...item,
      id: "seen",
      status: "seen",
      urgency: "high",
      priority: 10,
    });
    const ordinary = await runCommand(["list"]);
    expect(ordinary.exitCode).toBe(0);
    expect(ordinary.parsed.total).toBe(2);
    expect((await runCommand(["list", "--all"])).parsed.total).toBe(3);
    const filtered = await runCommand([
      "list",
      "--status",
      "new",
      "--status",
      "dismissed",
      "--urgency",
      "high",
      "--urgency",
      "medium",
      "--category",
      "scheduling",
      "--category",
      "email",
      "--conversation-id",
      "conv-abc",
      "--from-assistant",
      "--noteworthy",
      "--after",
      "2026-05-28T00:00:00Z",
      "--before",
      "2026-05-29T00:00:00Z",
      "--limit",
      "1",
      "--offset",
      "1",
    ]);
    expect(filtered.parsed).toMatchObject({
      ok: true,
      total: 2,
      returned: 1,
      items: [{ id: "dismissed", title: "Hello" }],
    });
    expect(
      (await runCommand(["list", "--category", "system"])).parsed.total,
    ).toBe(0);
    expect(ipcCalls).toHaveLength(0);
  });

  test("rejects invalid dates locally", async () => {
    const { parsed, exitCode } = await runCommand([
      "list",
      "--before",
      "invalid",
    ]);
    expect(exitCode).toBe(2);
    expect(parsed.ok).toBe(false);
    expect(ipcCalls).toHaveLength(0);
  });
  test("list help disambiguates Cadet notifications from email inboxes", async () => {
    const { stdout, exitCode } = await runRawCommand([
      "notifications",
      "list",
      "--help",
    ]);

    expect(exitCode).toBe(0);
    const normalizedHelp = stdout.replace(/\s+/g, " ");
    expect(normalizedHelp).toContain("Cadet notification inbox");
    expect(normalizedHelp).toContain("does not read email inboxes");
    expect(normalizedHelp).toContain("Gmail");
    expect(normalizedHelp).toContain("Outlook");
  });

  test("--status rejects invalid value locally", async () => {
    const { parsed, exitCode } = await runCommand([
      "list",
      "--status",
      "bogus",
    ]);

    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("status");
    expect(ipcCalls).toHaveLength(0);
  });

  test("--urgency rejects invalid value", async () => {
    const { exitCode, parsed } = await runCommand([
      "list",
      "--urgency",
      "extreme",
    ]);

    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("urgency");
    expect(ipcCalls).toHaveLength(0);
  });

  test("--limit rejects non-positive integers", async () => {
    const { exitCode, parsed } = await runCommand(["list", "--limit", "0"]);
    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("limit");
    expect(ipcCalls).toHaveLength(0);
  });

  test("--limit rejects values above 200", async () => {
    const { exitCode, parsed } = await runCommand(["list", "--limit", "500"]);
    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("200");
    expect(ipcCalls).toHaveLength(0);
  });

  test("--offset rejects negative values", async () => {
    const { exitCode, parsed } = await runCommand(["list", "--offset", "-1"]);
    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("offset");
    expect(ipcCalls).toHaveLength(0);
  });

  test("empty --conversation-id is rejected", async () => {
    const { exitCode, parsed } = await runCommand([
      "list",
      "--conversation-id",
      "   ",
    ]);
    expect(exitCode).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("Conversation ID");
    expect(ipcCalls).toHaveLength(0);
  });
});
