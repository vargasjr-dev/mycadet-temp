/**
 * Tests for the `pkb_filing` / `pkb_compaction` job handlers.
 *
 * Both handlers run as the assistant via `runBackgroundJob`:
 * the tests pin the call-site attribution, prompt selection, and the filing
 * handler's empty-buffer skip (bypassed by a `{ force: true }` payload, which
 * is how the `filing/run-now` route enqueues).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";

import { useAnthropicRequests } from "../../../../__tests__/helpers/anthropic-requests.js";
import { useCompletedMigrations } from "../../../../__tests__/helpers/completed-migrations.js";
import { seedHistory } from "../../../../__tests__/helpers/conversation-history.js";
import { useWorkspaceDatabase } from "../../../../__tests__/helpers/workspace-database.js";
import { getLogsDb, getSqlite } from "../../../../persistence/db-connection.js";
import { llmRequestLogs } from "../../../../persistence/schema/infrastructure.js";
useWorkspaceDatabase();
useCompletedMigrations();
beforeEach(() =>
  seedHistory("initial", [
    { id: crypto.randomUUID(), role: "user", content: "hello" },
  ]),
);
function expectJob(callSite: string) {
  expect(requests).toHaveLength(1);
  const entries = getLogsDb()
    ?.select({
      conversationId: llmRequestLogs.conversationId,
      callSite: llmRequestLogs.callSite,
    })
    .from(llmRequestLogs)
    .all();
  expect(entries).toHaveLength(1);
  const entry = entries?.[0];
  expect(entry?.callSite).toBe(callSite);
  if (!entry) {
    throw new Error("Missing job request");
  }
  expect(
    getSqlite()
      .query(
        `SELECT c.source,json_extract(m.metadata,'$.provenanceSourceChannel') as channel,json_extract(m.metadata,'$.provenanceTrustClass') as trust FROM conversations c JOIN messages m ON c.id=m.conversation_id WHERE c.id=? AND m.role='user'`,
      )
      .get(entry.conversationId),
  ).toEqual({ source: "filing", channel: "cadet", trust: "guardian" });
}
const requests: string[] = [];
const filing = useAnthropicRequests("filingAgent");
const compaction = useAnthropicRequests("compactionAgent");
function record(request: { body?: unknown }) {
  requests.push(JSON.stringify(request.body));
  return [{ type: "text", text: "Filed." }];
}
const tmpWorkspace = process.env.CADET_WORKSPACE_DIR!;
const { pkbCompactionJob, pkbFilingJob } = await import("./filing-jobs.js");

import type { MemoryJob } from "../../../../persistence/jobs-store.js";

function makeJob(payload: Record<string, unknown> = {}): MemoryJob {
  return {
    id: "job-1",
    type: "pkb_filing",
    payload,
    status: "running",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function writePkbBuffer(content: string): void {
  const pkbDir = join(tmpWorkspace, "pkb");
  mkdirSync(pkbDir, { recursive: true });
  writeFileSync(join(pkbDir, "buffer.md"), content);
}

function removePkbBuffer(): void {
  rmSync(join(tmpWorkspace, "pkb", "buffer.md"), { force: true });
}

beforeEach(() => {
  getLogsDb()?.delete(llmRequestLogs).run();
  requests.length = 0;
  removePkbBuffer();
});

describe("pkbFilingJob", () => {
  test("skips without an LLM run when the buffer is empty", async () => {
    filing(record);
    await pkbFilingJob(makeJob());

    expect(requests).toHaveLength(0);
  });

  test("runs the filing prompt as the filingAgent call site when the buffer has content", async () => {
    writePkbBuffer("- a filable fact\n");

    filing(record);
    await pkbFilingJob(makeJob());

    expectJob("filingAgent");
    expect(requests[0]).toContain("periodic knowledge base filing job");
  });

  test("force payload bypasses the empty-buffer skip", async () => {
    filing(record);
    await pkbFilingJob(makeJob({ force: true }));

    expectJob("filingAgent");
  });
});

describe("pkbCompactionJob", () => {
  test("runs the compaction prompt as the compactionAgent call site", async () => {
    compaction(record);
    await pkbCompactionJob();

    expectJob("compactionAgent");
    expect(requests[0]).toContain("daily PKB compaction job");
  });
});
