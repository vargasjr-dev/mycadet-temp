/**
 * Tests for `assistant channels failures` and `assistant channels retry`.
 *
 * The commands call the persistence layer directly, so these run against the
 * real database.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb } from "../../../persistence/db-connection.js";
import { initializeDb } from "../../../persistence/db-init.js";
import {
  recordInbound,
  storePayload,
} from "../../../persistence/delivery-crud.js";
import {
  getDeadLetterEvents,
  getRetryableEvents,
  recordProcessingFailure,
} from "../../../persistence/delivery-status.js";
import { channelInboundEvents } from "../../../persistence/schema/conversations.js";
import { runCliCommand } from "../__tests__/cli-test-harness.js";
import { registerChannelsCommand } from "./index.js";

await initializeDb();

const HOUR_MS = 60 * 60 * 1000;

function seedFailure(
  channel: string,
  hoursAgo: number,
  { replayable = true } = {},
): string {
  const { eventId } = recordInbound(channel, "chat-1", crypto.randomUUID());
  if (replayable) {
    storePayload(eventId, { content: "hello" });
  }
  recordProcessingFailure(eventId, { status: 400 });
  getDb()
    .update(channelInboundEvents)
    .set({ createdAt: Date.now() - hoursAgo * HOUR_MS })
    .where(eq(channelInboundEvents.id, eventId))
    .run();
  return eventId;
}

function run(args: string[]) {
  return runCliCommand(registerChannelsCommand, ["channels", ...args]);
}

/** The messages now waiting for the daemon's retry sweep. */
function queuedIds(): string[] {
  return getRetryableEvents()
    .map(({ id }) => id)
    .sort();
}

let recent: string;
let slack: string;
let gone: string;
let old: string;

beforeEach(() => {
  getDb().run("DELETE FROM channel_inbound_events");
  recent = seedFailure("telegram", 1);
  slack = seedFailure("slack", 2);
  gone = seedFailure("telegram", 3, { replayable: false });
  old = seedFailure("telegram", 40);
});

describe("channels failures", () => {
  test("lists every failure, filtered by channel and age when asked", async () => {
    const ids = async (args: string[]) => {
      const r = await run(["failures", "--json", ...args]);
      expect(r.exitCode).toBe(0);
      return JSON.parse(r.stdout).events.map((e: { id: string }) => e.id);
    };
    expect(await ids([])).toEqual([recent, slack, gone, old]);
    expect(await ids(["--channel", "slack"])).toEqual([slack]);
    expect(await ids(["--since", "90m"])).toEqual([recent]);
  });

  test("refuses a duration it cannot read", async () => {
    const r = await run(["failures", "--since", "yesterday"]);
    expect(r.exitCode).toBe(1);
  });
});

describe("channels retry", () => {
  test("queues the messages it is given, whatever their age", async () => {
    const r = await run(["retry", old, slack, "--json"]);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ queued: 2 });
    expect(queuedIds()).toEqual([old, slack].sort());
  });

  test("queues nothing when one of the ids cannot be retried", async () => {
    for (const bad of ["unknown", gone]) {
      const r = await run(["retry", recent, bad]);
      expect(r.exitCode).toBe(1);
    }
    expect(getDeadLetterEvents()).toHaveLength(4);
  });

  test("--all leaves out messages older than a day", async () => {
    await run(["retry", "--all"]);
    expect(queuedIds()).toEqual([recent, slack].sort());
  });

  test("--all reaches further back, on one channel, when asked", async () => {
    await run(["retry", "--all", "--since", "48h", "--channel", "telegram"]);
    expect(queuedIds()).toEqual([recent, old].sort());
  });

  test("needs either ids or --all, and filters only with --all", async () => {
    for (const args of [
      ["retry"],
      ["retry", recent, "--all"],
      ["retry", recent, "--since", "1h"],
    ]) {
      const r = await run(args);
      expect(r.exitCode).toBe(1);
    }
    expect(queuedIds()).toEqual([]);
  });
});
