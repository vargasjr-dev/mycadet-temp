import {
  clearSignals,
  recordedSignals,
} from "../../../../__tests__/helpers/notifications.js";
import { waitFor } from "../../../../__tests__/helpers/wait-for.js";
import { useWorkspaceDatabase } from "../../../../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
/**
 * Tests for `substrate/sweep-job.ts`.
 *
 * Coverage matrix:
 *   - v2 disabled in config → no provider/DB calls, returns 0 (early bail).
 *   - sweep_enabled off → no provider call, returns 0.
 *   - v2 on + no recent messages → no provider call, returns 0.
 *   - v2 on + recent messages → provider invoked with rendered prompt;
 *     each entry is appended to `memory/buffer.md` AND today's archive.
 *   - Tool-call response shape mismatch → returns 0 without writes.
 *   - Empty entries are skipped (the model can't pad the buffer).
 *
 * Tests use temp workspaces (mkdtemp) and never touch `~/.cadet/`. Sample
 * content uses generic placeholders (Alice, Bob, user@example.com).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { z } from "zod";

import { useAnthropicRequests } from "../../../../__tests__/helpers/anthropic-requests.js";
import { jsonObjectSchema } from "../../../../__tests__/helpers/json-object-schema.js";
import { AssistantConfigSchema } from "../../../../config/schema.js";
import { findLatestDecisionByEventId } from "../../../../notifications/decisions-store.js";
import type { MessageRole } from "../../../../persistence/conversation-crud.js";
import { getObjectProperty } from "../../../../util/object.js";
const serve = useAnthropicRequests("memoryV2Sweep");
const providerCalls: Array<{
  systemPrompt: string | undefined;
  userText: string;
}> = [];

// Workspace setup — temp dir per test run, pinned via CADET_WORKSPACE_DIR
// so `getWorkspaceDir()` resolves to the tmpdir.
let tmpWorkspace: string;
let previousWorkspaceEnv: string | undefined;

beforeAll(() => {
  tmpWorkspace = mkdtempSync(join(tmpdir(), "memory-v2-sweep-test-"));
  previousWorkspaceEnv = process.env.CADET_WORKSPACE_DIR;
  process.env.CADET_WORKSPACE_DIR = tmpWorkspace;
});

afterAll(() => {
  if (previousWorkspaceEnv === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = previousWorkspaceEnv;
  }
  rmSync(tmpWorkspace, { recursive: true, force: true });
});

const { getDb } = await import("../../../../persistence/db-connection.js");
const { resetDbForTesting } =
  await import("../../../../__tests__/db-test-helpers.js");
const { initializeDb } = await import("../../../../persistence/db-init.js");
const { messages, conversations } = (
  await import("../../../../persistence/schema/index.js")
).schema;
const { memoryV2SweepJob } = await import("./sweep-job.js");

const CONFIG = AssistantConfigSchema.parse({
  memory: { v2: { enabled: true, sweep_enabled: true } },
});
const CONFIG_V2_OFF = AssistantConfigSchema.parse({
  memory: { v2: { enabled: false, sweep_enabled: true } },
});
const CONFIG_SWEEP_OFF = AssistantConfigSchema.parse({
  memory: { v2: { enabled: true, sweep_enabled: false } },
});

function makeJob(): Parameters<typeof memoryV2SweepJob>[0] {
  return {
    id: "sweep-1",
    type: "memory_v2_sweep",
    payload: {},
    status: "running",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function serveEntries(entries: string[]) {
  serve(({ body }) => {
    const request = z
      .object({
        system: z.unknown(),
        messages: z.array(z.object({ content: z.unknown() })),
      })
      .parse(body);
    providerCalls.push({
      systemPrompt: JSON.stringify(request.system),
      userText: extractFirstUserText(request.messages),
    });
    return [
      {
        type: "tool_use",
        id: "tu-1",
        name: "emit_remember_entries",
        input: { entries },
      },
    ];
  });
}
function extractFirstUserText(msgs: { content: unknown }[]): string {
  const first = msgs[0];
  if (!first || !Array.isArray(first.content)) {
    return "";
  }
  const block = z
    .looseObject({ text: z.string().optional() })
    .optional()
    .parse(
      first.content.find(
        (b: unknown) =>
          typeof b === "object" &&
          b !== null &&
          getObjectProperty(b, "type") === "text",
      ),
    );
  return block?.text ?? "";
}

/** Insert a conversation + N messages, with createdAt offsets in ms relative to now. */
function seedMessages(
  conversationId: string,
  rows: Array<{ role: MessageRole; content: string; offsetMs: number }>,
  conversationType: "standard" | "background" | "scheduled" = "standard",
): void {
  const db = getDb();
  const now = Date.now();
  db.insert(conversations)
    .values({
      id: conversationId,
      title: null,
      createdAt: now - 60_000,
      updatedAt: now,
      conversationType,
    })
    .run();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    db.insert(messages)
      .values({
        id: `${conversationId}-msg-${i}`,
        conversationId,
        role: row.role,
        content: row.content,
        createdAt: now + row.offsetMs,
        metadata: null,
      })
      .run();
  }
}

beforeEach(async () => {
  resetDbForTesting();
  await initializeDb();
  // Fresh memory dir per test — keeps assertions on file contents independent.
  rmSync(join(tmpWorkspace, "memory"), { recursive: true, force: true });
  mkdirSync(join(tmpWorkspace, "memory"), { recursive: true });
  providerCalls.length = 0;

  clearSignals();
  // initializeDb runs the full migration chain (hundreds of steps); under
  // parallel CI load it can exceed bun's default 5s hook timeout, so allow more.
}, 30_000);

// ---------------------------------------------------------------------------

describe("memoryV2SweepJob — v2 disabled", () => {
  test("returns 0 without invoking the provider when memory.v2.enabled is false", async () => {
    serveEntries(["should-not-be-written"]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG_V2_OFF);

    expect(written).toBe(0);
    expect(providerCalls).toHaveLength(0);
    expect(existsSync(join(tmpWorkspace, "memory", "buffer.md"))).toBe(false);
  });
});

describe("memoryV2SweepJob — sweep_enabled off", () => {
  test("returns 0 without invoking the provider when sweep_enabled is false", async () => {
    // No message seeding required — the sweep_enabled bail short-circuits
    // before any DB or workspace reads.
    serveEntries(["should-not-be-written"]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG_SWEEP_OFF);

    expect(written).toBe(0);
    expect(providerCalls).toHaveLength(0);
    expect(existsSync(join(tmpWorkspace, "memory", "buffer.md"))).toBe(false);
  });
});

describe("memoryV2SweepJob — no recent messages", () => {
  test("returns 0 when no messages exist in the recent window", async () => {
    serveEntries(["should-not-be-written"]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(0);
    expect(providerCalls).toHaveLength(0);
  });

  test("returns 0 when messages exist but are all outside the 30m window", async () => {
    seedMessages("conv-old", [
      { role: "user", content: "Hello.", offsetMs: -60 * 60 * 1000 }, // 1h ago
      { role: "assistant", content: "Hi!", offsetMs: -59 * 60 * 1000 },
    ]);
    serveEntries(["should-not-be-written"]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(0);
    expect(providerCalls).toHaveLength(0);
  });
});

// Give each test its own conversation in the shared database.
let convCounter = 0;

describe("memoryV2SweepJob — recent messages", () => {
  beforeEach(() => {
    seedMessages(`conv-${++convCounter}`, [
      {
        role: "user",
        content: "I just switched my editor to VS Code.",
        offsetMs: -60_000,
      },
      {
        role: "assistant",
        content: "Got it — VS Code it is.",
        offsetMs: -30_000,
      },
    ]);
  });

  test("appends each returned entry to buffer.md and today's archive", async () => {
    serveEntries([
      "Alice prefers VS Code over Vim.",
      "Alice ships at end of day.",
    ]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(2);
    expect(providerCalls).toHaveLength(1);

    const buffer = readFileSync(
      join(tmpWorkspace, "memory", "buffer.md"),
      "utf-8",
    );
    expect(buffer).toContain("Alice prefers VS Code over Vim.");
    expect(buffer).toContain("Alice ships at end of day.");

    const archivePath = join(
      tmpWorkspace,
      "memory",
      "archive",
      todaysArchiveBasename(),
    );
    expect(existsSync(archivePath)).toBe(true);
    const archive = readFileSync(archivePath, "utf-8");
    expect(archive).toContain("Alice prefers VS Code over Vim.");
    expect(archive).toContain("Alice ships at end of day.");
  });

  test("renders system prompt with assistant + user names from IDENTITY/persona", async () => {
    // The IDENTITY / persona files use markdown-bold name labels — the
    // production prompt-resolver greps for the same shape, so we have to
    // emit a literal markdown-bold "Name" marker here.
    const NAME_LABEL = `**${"Name"}:**`;
    writeFileSync(
      join(tmpWorkspace, "IDENTITY.md"),
      `${NAME_LABEL} Aria\n`,
      "utf-8",
    );
    mkdirSync(join(tmpWorkspace, "users"), { recursive: true });
    writeFileSync(
      join(tmpWorkspace, "users", "default.md"),
      `${NAME_LABEL} Alice\n`,
      "utf-8",
    );

    serveEntries(["entry"]);
    await memoryV2SweepJob(makeJob(), CONFIG);

    expect(providerCalls).toHaveLength(1);
    const [{ systemPrompt }] = providerCalls;
    expect(systemPrompt).toContain("Aria");
    expect(systemPrompt).toContain("Alice");
  });

  test("hands the model the existing buffer for dedup", async () => {
    writeFileSync(
      join(tmpWorkspace, "memory", "buffer.md"),
      "- [Apr 27, 9:00 AM] Existing entry that should be referenced as dedup signal.\n",
      "utf-8",
    );

    serveEntries(["new entry"]);
    await memoryV2SweepJob(makeJob(), CONFIG);

    expect(providerCalls).toHaveLength(1);
    const [{ userText }] = providerCalls;
    expect(userText).toContain("existingBuffer");
    expect(userText).toContain("Existing entry that should be referenced");
  });

  test("skips empty / whitespace-only entries the model returns", async () => {
    serveEntries([
      "Alice prefers VS Code.",
      "",
      "   ",
      "Alice ships at end of day.",
    ]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(2);
    const buffer = readFileSync(
      join(tmpWorkspace, "memory", "buffer.md"),
      "utf-8",
    );
    // Two timestamped bullets — count newlines that start with "- ".
    const bullets = buffer.split("\n").filter((line) => line.startsWith("- "));
    expect(bullets).toHaveLength(2);
  });

  test("returns 0 when the model returns no tool_use block", async () => {
    serve(() => [{ type: "text", text: "I have nothing to add." }]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(0);
    expect(existsSync(join(tmpWorkspace, "memory", "buffer.md"))).toBe(false);
  });

  test("returns 0 when the tool input is malformed", async () => {
    serve(() => [
      {
        type: "tool_use",
        name: "emit_remember_entries",
        id: "tu-1",
        input: { other: "shape" },
      },
    ]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(0);
    expect(existsSync(join(tmpWorkspace, "memory", "buffer.md"))).toBe(false);
  });

  test("returns 0 when no provider is configured", async () => {
    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(0);
  });

  test("emits an activity.failed notification when provider.sendMessage throws", async () => {
    // Simulate a transient provider failure once we're past the early
    // bail checks. The sweep must (a) preserve the existing silent-failure
    // contract by returning 0, and (b) surface the failure via the
    // centralized notifications pipeline so the user sees it instead of
    // the failure being silently swallowed.
    serve(() =>
      Response.json(
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "simulated provider failure",
          },
        },
        { status: 400 },
      ),
    );

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(0);
    expect(recordedSignals()).toHaveLength(1);
    const emitted = recordedSignals()[0]!;
    expect(emitted.sourceEventName).toBe("activity.failed");
    expect(emitted.sourceChannel).toBe("scheduler");
    const day = new Date().toISOString().slice(0, 10);
    expect(emitted.dedupeKey).toBe(`activity-failed:memory.v2.sweep:${day}`);
    const contextPayload = jsonObjectSchema.parse(emitted.contextPayload);
    expect(contextPayload.jobName).toBe("memory.v2.sweep");
    expect(contextPayload.errorKind).toBe("exception");
    expect(contextPayload.errorMessage).toContain("simulated provider failure");
    // Notification routing uses the same provider as the next sweep. Wait for
    // its decision before the next test replaces the HTTP mock.
    await waitFor(() => !!findLatestDecisionByEventId(emitted.id), {
      timeoutMs: 2000,
      message: "Expected a routing decision for the failed sweep",
    });
  });
});

describe("memoryV2SweepJob — background/scheduled conversation filter", () => {
  test("excludes background/scheduled conversation content from sweep input", async () => {
    seedMessages(
      `conv-bg-${++convCounter}`,
      [
        {
          role: "assistant",
          content:
            "[heartbeat] internal automation chatter that should not leak",
          offsetMs: -60_000,
        },
      ],
      "background",
    );
    seedMessages(
      `conv-sched-${++convCounter}`,
      [
        {
          role: "assistant",
          content:
            "[scheduled] scheduled-job chatter that should not leak either",
          offsetMs: -45_000,
        },
      ],
      "scheduled",
    );
    seedMessages(`conv-user-${++convCounter}`, [
      {
        role: "user",
        content: "Bob mentioned he prefers dark mode.",
        offsetMs: -30_000,
      },
    ]);

    serveEntries(["Bob prefers dark mode."]);

    const written = await memoryV2SweepJob(makeJob(), CONFIG);

    expect(written).toBe(1);
    expect(providerCalls).toHaveLength(1);
    const [{ userText }] = providerCalls;
    expect(userText).toContain("Bob mentioned he prefers dark mode.");
    expect(userText).not.toContain("internal automation chatter");
    expect(userText).not.toContain("scheduled-job chatter");
  });
});

function todaysArchiveBasename(now: Date = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}.md`;
}
