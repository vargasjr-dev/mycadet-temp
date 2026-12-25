import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { captureSyncEvents } from "../../../__tests__/helpers/capture-broadcasts.js";
import { seedHistory } from "../../../__tests__/helpers/conversation-history.js";
import { jsonObjectSchema } from "../../../__tests__/helpers/json-object-schema.js";
import {
  queuedJobs,
  useMemoryJobQueue,
} from "../../../__tests__/helpers/memory-job-queue.js";
import { useWorkspaceDatabase } from "../../../__tests__/helpers/workspace-database.js";
import {
  getConversation,
  getMessages,
  setConversationProcessingStartedAt,
} from "../../../persistence/conversation-crud.js";
import { getResolvedConversationDirPath } from "../../../persistence/conversation-directories.js";
import { getSqlite } from "../../../persistence/db-connection.js";
useWorkspaceDatabase();
const { openQueue } = useMemoryJobQueue();
function pendingJobs() {
  return queuedJobs().filter((j) => j.type === "skill_card_insert");
}

let messageTags: string[] = [];
function cards() {
  return getMessages("src-conv-9");
}
let offset = 0;
function diskRows() {
  const path = join(
    getResolvedConversationDirPath(
      "src-conv-9",
      getConversation("src-conv-9")!.createdAt,
    ),
    "messages.jsonl",
  );
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .slice(offset)
        .map((line) => jsonObjectSchema.parse(JSON.parse(line)))
    : [];
}
function blockInserts() {
  getSqlite().exec(
    "CREATE TEMP TRIGGER block_card BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'insert failed for src-conv-9'); END;",
  );
}
captureSyncEvents((tags) => {
  messageTags.push(...tags.filter((tag) => tag.endsWith(":messages")));
});

import type { MemoryJob } from "../../../persistence/jobs-store.js";
import {
  insertSkillCardMessage,
  SKILL_CARD_INSERT_RETRY_DELAY_MS,
  skillCardInsertJob,
} from "./memory-retrospective-skill-card.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A claimed `skill_card_insert` job carrying the given payload. */
function makeInsertJob(payload: Record<string, unknown>): MemoryJob {
  return {
    id: "insert-job-1",
    type: "skill_card_insert",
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

describe("memory-retrospective skill card", () => {
  beforeEach(() => {
    getSqlite().exec("DROP TRIGGER IF EXISTS block_card");
    seedHistory("src-conv-9", []);
    seedHistory("run-conv-1", []);
    offset = 0;
    offset = diskRows().length;
    messageTags = [];
    openQueue();
  });

  // -------------------------------------------------------------------------
  // insertSkillCardMessage
  // -------------------------------------------------------------------------

  test("insert writes one assistant message with the exact contract shape", async () => {
    await insertSkillCardMessage("src-conv-9", "run-conv-1", [
      {
        skillId: "skill-a",
        name: "Skill A",
        description: "Does A",
        emoji: "🧭",
      },
      { skillId: "skill-b", name: "Skill B", description: "Does B" },
    ]);

    expect(cards()).toHaveLength(1);
    const call = cards()[0]!;
    expect(call.conversationId).toBe("src-conv-9");
    expect(call.role).toBe("assistant");
    expect(call.content).toEqual([
      {
        type: "ui_surface",
        surfaceId: "skill-card-run-conv-1",
        surfaceType: "skill_card",
        title: "I just learned how to do 2 new things",
        display: "inline",
        data: {
          skills: [
            {
              skillId: "skill-a",
              name: "Skill A",
              description: "Does A",
              emoji: "🧭",
            },
            {
              skillId: "skill-b",
              name: "Skill B",
              description: "Does B",
              emoji: null,
            },
          ],
        },
      },
      // Plain-text fallback: fed to the model and flat-text consumers;
      // surface-capable clients skip it via the `_surfaceFallback` flag.
      {
        type: "text",
        text: "I just learned how to do Skill A, Skill B",
        _surfaceFallback: true,
      },
    ]);
    expect({ ...call, metadata: JSON.parse(call.metadata!) }).toMatchObject({
      metadata: { kind: "skill-authored-card", automated: true },

      clientMessageId: "skill-card-run-conv-1",
    });
    // Disk view sync mirrors the wake-persist path, then clients are told to
    // refetch the message list.
    expect(diskRows()).toMatchObject([
      { role: "assistant", metadata: { kind: "skill-authored-card" } },
    ]);
    expect(messageTags).toEqual(["conversation:src-conv-9:messages"]);
  });

  test("insert is a no-op when the source conversation was deleted", async () => {
    await insertSkillCardMessage("gone-conv", "run-conv-1", [
      { skillId: "skill-a", name: "Skill A", description: "Does A" },
    ]);

    expect(cards()).toHaveLength(0);
    expect(diskRows()).toHaveLength(0);
    expect(messageTags).toHaveLength(0);
  });

  test("mid-turn insert defers: no message is written, a skill_card_insert job is upserted with the full payload", async () => {
    // A card row landing between a persisted tool_use and its later
    // tool_result would wedge strict linear-translation providers, so a
    // mid-turn source must queue the delivery instead of inserting — the
    // durable job carries everything needed to insert once the turn ends.
    setConversationProcessingStartedAt("src-conv-9", Date.now());
    const skills = [
      { skillId: "skill-a", name: "Skill A", description: "Does A" },
    ];
    const before = Date.now();

    await insertSkillCardMessage("src-conv-9", "run-conv-1", skills);

    expect(cards()).toHaveLength(0);
    expect(diskRows()).toHaveLength(0);
    expect(messageTags).toHaveLength(0);
    expect(pendingJobs()).toHaveLength(1);
    expect(pendingJobs()[0]!.payload).toEqual({
      sourceConversationId: "src-conv-9",
      runConversationId: "run-conv-1",
      skills,
    });
    expect(pendingJobs()[0]!.runAfter).toBeGreaterThanOrEqual(
      before + SKILL_CARD_INSERT_RETRY_DELAY_MS,
    );
  });

  test("distinct run ids on the same source produce one card each; a retried run id stays deduped", async () => {
    const skills = [
      { skillId: "skill-a", name: "Skill A", description: "Does A" },
    ];

    await insertSkillCardMessage("src-conv-9", "run-conv-1", skills);
    await insertSkillCardMessage("src-conv-9", "run-conv-2", skills);
    // Retried delivery of run 1: same clientMessageId → persistence dedups.
    await insertSkillCardMessage("src-conv-9", "run-conv-1", skills);

    // Multiple cards over a conversation's life are expected — one per
    expect(cards().map((c) => c.clientMessageId)).toEqual([
      "skill-card-run-conv-1",
      "skill-card-run-conv-2",
    ]);
    expect(diskRows()).toHaveLength(2);
    expect(messageTags).toEqual([
      "conversation:src-conv-9:messages",
      "conversation:src-conv-9:messages",
    ]);
  });

  test("insert is best-effort: a persistence failure never throws", async () => {
    blockInserts();

    await insertSkillCardMessage("src-conv-9", "run-conv-1", [
      { skillId: "skill-a", name: "Skill A", description: "Does A" },
    ]);

    expect(cards()).toHaveLength(0);
    expect(messageTags).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // skillCardInsertJob (delivery handler)
  // -------------------------------------------------------------------------

  function insertJobPayload(): Record<string, unknown> {
    return {
      sourceConversationId: "src-conv-9",
      runConversationId: "run-conv-1",
      skills: [
        {
          skillId: "skill-a",
          name: "Skill A",
          description: "Does A",
          emoji: "🧭",
        },
      ],
    };
  }

  test("handler with an idle source inserts the card with the contract shape intact", async () => {
    await skillCardInsertJob(makeInsertJob(insertJobPayload()));

    expect(cards()).toHaveLength(1);
    const call = cards()[0]!;
    expect(call.conversationId).toBe("src-conv-9");
    expect(call.role).toBe("assistant");
    expect(call.content).toEqual([
      {
        type: "ui_surface",
        surfaceId: "skill-card-run-conv-1",
        surfaceType: "skill_card",
        title: "I just learned how to do Skill A",
        display: "inline",
        data: {
          skills: [
            {
              skillId: "skill-a",
              name: "Skill A",
              description: "Does A",
              emoji: "🧭",
            },
          ],
        },
      },
      {
        type: "text",
        text: "I just learned how to do Skill A",
        _surfaceFallback: true,
      },
    ]);
    expect({ ...call, metadata: JSON.parse(call.metadata!) }).toMatchObject({
      metadata: { kind: "skill-authored-card", automated: true },

      clientMessageId: "skill-card-run-conv-1",
    });
    expect(diskRows()).toHaveLength(1);
    expect(messageTags).toEqual(["conversation:src-conv-9:messages"]);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("multi-skill run: A's job defers mid-run, B merges, the post-run attempt delivers ONE card with both skills", async () => {
    // The creation-site sequence end to end. Skill A's enqueue fires DURING
    // the fork run (the source is idle between turns), so the worker can
    // claim it before skill B's enqueue lands — delivering there would let
    // B's job dedup against the inserted message and vanish. The handler
    // must defer while the run is processing; B then merges into the
    // re-upserted pending row (the jobs-store coalesce is covered by
    // jobs-store-skill-card-upsert.test.ts), and the post-run attempt
    // renders every skill in a single ui_surface block.
    setConversationProcessingStartedAt("run-conv-1", Date.now());
    const skillA = {
      skillId: "skill-a",
      name: "Skill A",
      description: "Does A",
    };
    const skillB = {
      skillId: "skill-b",
      name: "Skill B",
      description: "Does B",
    };

    // Skill A's job is claimed mid-run: no insert, deferral re-upserted.
    await skillCardInsertJob(
      makeInsertJob({
        sourceConversationId: "src-conv-9",
        runConversationId: "run-conv-1",
        skills: [skillA],
      }),
    );
    expect(cards()).toHaveLength(0);
    expect(pendingJobs()).toHaveLength(1);
    const deferred = pendingJobs()[0]!.payload;
    expect(deferred.skills).toEqual([skillA]);
    const deferredSkills: unknown = deferred.skills;
    if (!Array.isArray(deferredSkills)) {
      throw new Error("Expected a list of deferred skills");
    }

    // Skill B's creation-site enqueue merges into that pending row.
    const merged = {
      ...deferred,
      skills: [...deferredSkills, skillB],
    };

    // The run finishes; the deferred job fires with the merged payload.
    setConversationProcessingStartedAt("run-conv-1", null);
    await skillCardInsertJob(makeInsertJob(merged));

    expect(pendingJobs()).toHaveLength(1); // no further deferral
    expect(cards()).toHaveLength(1);
    const blocks = z
      .array(
        z.looseObject({
          type: z.string(),
          data: z
            .looseObject({
              skills: z.array(z.looseObject({ skillId: z.string() })),
            })
            .optional(),
          text: z.string().optional(),
          _surfaceFallback: z.boolean().optional(),
        }),
      )
      .parse(cards()[0]!.content);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.type).toBe("ui_surface");
    expect(blocks[0]!.data!.skills.map((s) => s.skillId)).toEqual([
      "skill-a",
      "skill-b",
    ]);
    expect(blocks[1]).toEqual({
      type: "text",
      text: "I just learned how to do Skill A, Skill B",
      _surfaceFallback: true,
    });
    expect(messageTags).toEqual(["conversation:src-conv-9:messages"]);
  });

  test("handler defers while the run conversation is still processing: no insert, re-upsert at the same delay", async () => {
    // Enqueues fire at the creation site DURING the fork run; the source is
    // usually idle then, so without the run gate the card would deliver
    // before later creations from the same run merge in (see module header).
    setConversationProcessingStartedAt("run-conv-1", Date.now());
    const before = Date.now();

    await skillCardInsertJob(makeInsertJob(insertJobPayload()));

    expect(cards()).toHaveLength(0);
    expect(messageTags).toHaveLength(0);
    expect(pendingJobs()).toHaveLength(1);
    expect(pendingJobs()[0]!.payload).toEqual(insertJobPayload());
    expect(pendingJobs()[0]!.runAfter).toBeGreaterThanOrEqual(
      before + SKILL_CARD_INSERT_RETRY_DELAY_MS,
    );
  });

  test("handler delivers when the run conversation is missing: a GC'd fork counts as finished", async () => {
    // Superseded-fork GC can delete the run conversation before delivery. A
    // fork can't be processing once its row is gone, so a missing run must
    // never strand the card — even against a stale processing read (the
    // explicit getConversation check wins over isConversationProcessing).
    getSqlite().exec("DELETE FROM conversations WHERE id='run-conv-1'");
    setConversationProcessingStartedAt("run-conv-1", Date.now());

    await skillCardInsertJob(makeInsertJob(insertJobPayload()));

    expect(cards()).toHaveLength(1);
    expect(diskRows()).toHaveLength(1);
    expect(messageTags).toEqual(["conversation:src-conv-9:messages"]);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("handler with a still-mid-turn source re-upserts itself at the same delay and inserts nothing", async () => {
    setConversationProcessingStartedAt("src-conv-9", Date.now());
    const before = Date.now();

    await skillCardInsertJob(makeInsertJob(insertJobPayload()));

    expect(cards()).toHaveLength(0);
    expect(messageTags).toHaveLength(0);
    expect(pendingJobs()).toHaveLength(1);
    expect(pendingJobs()[0]!.payload).toEqual(insertJobPayload());
    expect(pendingJobs()[0]!.runAfter).toBeGreaterThanOrEqual(
      before + SKILL_CARD_INSERT_RETRY_DELAY_MS,
    );
  });

  test("handler with a deleted source drops the delivery without re-upserting", async () => {
    await skillCardInsertJob(
      makeInsertJob({
        ...insertJobPayload(),
        sourceConversationId: "gone-conv",
      }),
    );

    expect(cards()).toHaveLength(0);
    expect(messageTags).toHaveLength(0);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("handler retried after a successful insert is deduped by clientMessageId", async () => {
    await skillCardInsertJob(makeInsertJob(insertJobPayload()));
    await skillCardInsertJob(makeInsertJob(insertJobPayload()));

    expect(cards()).toHaveLength(1);
    // A retry must leave just one disk entry and client broadcast.
    expect(diskRows()).toHaveLength(1);
    expect(messageTags).toEqual(["conversation:src-conv-9:messages"]);
  });

  test("handler drops a malformed payload without inserting, re-upserting, or throwing", async () => {
    await skillCardInsertJob(
      makeInsertJob({ sourceConversationId: "src-conv-9", skills: [] }),
    );

    expect(cards()).toHaveLength(0);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("handler propagates persistence failures so the jobs worker retries", async () => {
    // Unlike the best-effort `insertSkillCardMessage` entry point, the job
    // handler must surface transient insert errors to the worker's retry
    // machinery — the card is only droppable when the source conversation is
    // gone.
    blockInserts();

    await expect(
      skillCardInsertJob(makeInsertJob(insertJobPayload())),
    ).rejects.toThrow("insert failed for src-conv-9");
  });
});
