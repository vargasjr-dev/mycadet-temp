/**
 * An assistant restart that cuts workflow runs short tells the guardian.
 *
 * Runs the real startup step and notification pipeline against the test
 * database.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { listEvents } from "../notifications/events-store.js";
import { createConversation } from "../persistence/conversation-crud.js";
import { getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { createRun, getRun } from "./journal-store.js";
import { startWorkflowManager } from "./run-manager.js";

await initializeDb();

const payloadSchema = z.object({
  requestedTitle: z.string(),
  requestedMessage: z.string(),
});

function seedRun(
  id: string,
  name: string,
  overrides: Partial<Parameters<typeof createRun>[0]> = {},
): void {
  createRun({
    id,
    name,
    scriptSource: "export default async () => {}",
    scriptHash: "hash",
    status: "running",
    ...overrides,
  });
}

function storedNotices() {
  return listEvents({ sourceEventName: "workflow.interrupted" });
}

/** The stored notices. Startup does not wait for the notice, so this does. */
async function notices(expected: number) {
  const deadline = Date.now() + 4_000;
  while (storedNotices().length < expected && Date.now() < deadline) {
    await Bun.sleep(10);
  }
  await Bun.sleep(50);
  return storedNotices().map((event) => ({
    contextId: event.sourceContextId,
    ...payloadSchema.parse(JSON.parse(event.payloadJson)),
  }));
}

beforeEach(() => {
  getSqlite().run("DELETE FROM notification_events");
  getSqlite().run("DELETE FROM workflow_runs");
});

describe("interrupted workflow notice", () => {
  test("names the interrupted run and links to its conversation", async () => {
    const conversation = createConversation("Research");
    seedRun("run-1", "Weekly report", { conversationId: conversation.id });
    seedRun("run-2", "Finished earlier", { status: "completed" });

    startWorkflowManager();

    expect(getRun("run-1")?.status).toBe("interrupted");
    const [notice, ...rest] = await notices(1);
    expect(rest).toHaveLength(0);
    expect(notice?.contextId).toBe(conversation.id);
    expect(notice?.requestedTitle).toBe("A workflow was interrupted");
    expect(notice?.requestedMessage).toContain('"Weekly report"');
    expect(notice?.requestedMessage).not.toContain("Finished earlier");
  });

  test("several interrupted runs make one notice", async () => {
    for (let i = 1; i <= 7; i++) {
      seedRun(`run-${i}`, `Job ${i}`);
    }

    startWorkflowManager();

    const [notice, ...rest] = await notices(1);
    expect(rest).toHaveLength(0);
    expect(notice?.requestedTitle).toBe("7 workflows were interrupted");
    expect(notice?.requestedMessage).toContain("2 more");
  });

  test("a restart with nothing running says nothing", async () => {
    seedRun("run-1", "Cut short last time", { status: "interrupted" });

    startWorkflowManager();

    expect(await notices(0)).toHaveLength(0);
  });
});
