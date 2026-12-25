import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { createJobTable } from "../../../__tests__/helpers/memory-job-queue.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import { useTestDatabases } from "../../../__tests__/helpers/test-database.js";
import type { MessageRole } from "../../../persistence/conversation-crud.js";

// ---------------------------------------------------------------------------
// Mock state — reset between tests.
// ---------------------------------------------------------------------------

type ConvRow = {
  id: string;
  source: string | null;
  last_message_at: number | null;
  fork_parent_conversation_id: string | null;
  created_at: number;
};
type JobRow = {
  type: string;
  status: string;
  payload: string;
};
type MessageRow = {
  role: MessageRole;
  createdAt: number;
  metadata: string | null;
};

let conversations: ConvRow[] = [];
let jobs: JobRow[] = [];
let messages: Record<string, MessageRow[]> = {};

function readMessageFixtures(
  conversationId: string,
): Awaited<ReturnType<typeof pluginApi.getMessages>> {
  return (messages[conversationId] ?? []).map((row, index) => ({
    ...row,
    conversationId,
    id: `${conversationId}-${index}`,
    content: [],
    clientMessageId: null,
    finalized: 1,
  }));
}
let deletedIds: string[] = [];

const open = useTestDatabases();
async function sweep(now?: number) {
  const main = open("main");
  main.exec(
    "CREATE TABLE conversations(id TEXT PRIMARY KEY, source TEXT, last_message_at INTEGER, fork_parent_conversation_id TEXT, created_at INTEGER)",
  );
  for (const c of conversations) {
    main.run("INSERT INTO conversations VALUES(?,?,?,?,?)", [
      c.id,
      c.source,
      c.last_message_at,
      c.fork_parent_conversation_id,
      c.created_at,
    ]);
  }
  const memory = open("memory");
  createJobTable(memory);
  for (const job of jobs) {
    memory.run("INSERT INTO memory_jobs(type,status,payload) VALUES(?,?,?)", [
      job.type,
      job.status,
      job.payload,
    ]);
  }
  return sweepOrphanMemoryRetrospectiveConversations(now);
}
// The contract fns the code under test calls are stubbed per-test with spyOn
// (restored in afterEach) rather than mock.module — a module mock here would
// replace the plugin-api registry for every other test file sharing the
// process.
import * as pluginApi from "@mycadet/plugin-api";

import { sweepOrphanMemoryRetrospectiveConversations } from "./memory-retrospective-startup-cleanup.js";

const ORPHAN_AGE_MS = 60 * 60 * 1000;

describe("sweepOrphanMemoryRetrospectiveConversations", () => {
  beforeEach(() => {
    conversations = [];
    jobs = [];
    messages = {};
    deletedIds = [];
    setConfig("memory", { retrospective: { keepSupersededRuns: false } });
    spyOn(pluginApi, "deleteConversation").mockImplementation(
      async (id: string) => {
        deletedIds.push(id);
        conversations = conversations.filter((c) => c.id !== id);
      },
    );
    spyOn(pluginApi, "getMessages").mockImplementation(
      async (conversationId: string) => readMessageFixtures(conversationId),
    );
  });

  afterEach(() => {
    mock.restore();
    conversations = [];
    jobs = [];
    messages = {};
  });

  test("sweeps an old memory-retrospective orphan that has been superseded by a newer retro for the same source", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "old-orphan",
        source: "memory-retrospective",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      // Newer successful retro for the same source — this one is preserved.
      {
        id: "newer-retro",
        source: "memory-retrospective",
        last_message_at: now - 90 * 60 * 1000,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(1);
    expect(deletedIds).toEqual(["old-orphan"]);
  });

  test("does NOT sweep recent memory-retrospective conversations", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "fresh-bg",
        source: "memory-retrospective",
        last_message_at: now - 60_000,
        fork_parent_conversation_id: "source-A",
        created_at: now - 60_000,
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(0);
    expect(deletedIds).toEqual([]);
  });

  test("does NOT sweep conversations of OTHER sources, even when old", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "auto-analysis-old",
        source: "auto-analysis",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(0);
  });

  // Regression test for the previously-broken active-job guard. Before the
  // fix, the predicate compared `conversations.id` (the BACKGROUND-conv id)
  // to source-conv ids extracted from job payloads — two different identifier
  // spaces — so the guard never matched and in-flight retros were swept.
  test("does NOT sweep a background conversation whose SOURCE has an active job (different identifier spaces)", async () => {
    const now = Date.now();
    // The background conv has its own id, distinct from the source it forks
    // from. The active job's payload references the SOURCE, not the
    // background.
    conversations = [
      {
        id: "background-conv-id",
        source: "memory-retrospective",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-conv-id",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];
    jobs = [
      {
        type: "memory_retrospective",
        status: "pending",
        payload: JSON.stringify({ conversationId: "source-conv-id" }),
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(0);
    expect(deletedIds).toEqual([]);
  });

  test("sweeps a superseded background conversation whose source has NO active job, even when another unrelated job is pending", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "background-A",
        source: "memory-retrospective",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      {
        id: "newer-A",
        source: "memory-retrospective",
        last_message_at: now - 90 * 60 * 1000,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];
    // Active job references a DIFFERENT source — neither retro above is
    // protected by the active-job guard.
    jobs = [
      {
        type: "memory_retrospective",
        status: "pending",
        payload: JSON.stringify({ conversationId: "source-B" }),
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(1);
    expect(deletedIds).toEqual(["background-A"]);
  });

  // Regression test for Devin's concern on PR #30331: the sweep used to
  // delete every memory-retrospective conversation older than 1h, including
  // the most-recent successful one per source. That broke
  // `findMostRecentRetrospectiveFor` on the next run — the next retro had
  // no dedup context and could re-save facts the prior pass already captured.
  test("PRESERVES the most-recent retro per source even when older than the orphan cutoff", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "successful-retro",
        source: "memory-retrospective",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(0);
    expect(deletedIds).toEqual([]);
  });

  test("running across an empty workspace returns swept=0 without errors", async () => {
    const result = await sweep();
    expect(result.swept).toBe(0);
    expect(deletedIds).toEqual([]);
  });

  test("keepSupersededRuns=true skips the sweep entirely — sweepable orphans are retained", async () => {
    setConfig("memory", { retrospective: { keepSupersededRuns: true } });
    const now = Date.now();
    // Same shape as the first test's sweepable orphan — with the flag off
    // this would be swept (older retro superseded by a newer one for the
    // same source).
    conversations = [
      {
        id: "old-orphan",
        source: "memory-retrospective",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      {
        id: "newer-retro",
        source: "memory-retrospective",
        last_message_at: now - 90 * 60 * 1000,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];

    const result = await sweep(now);

    expect(result.swept).toBe(0);
    expect(deletedIds).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Dedup-baseline selection: prefer rows that actually produced output.
  // -------------------------------------------------------------------------

  /**
   * Build a fork-kind retrospective's message rows: a copied source prefix
   * (stamped with `forkSourceMessageId`, ending in an assistant turn AT the
   * boundary — exercising the strictly-greater check), the post-fork
   * user-role instruction, and optionally the retrospective's own assistant
   * output after the boundary.
   */
  function forkKindMessages(opts: {
    boundaryAt: number;
    withOutput: boolean;
  }): MessageRow[] {
    const rows: MessageRow[] = [
      {
        role: "user",
        createdAt: opts.boundaryAt - 1000,
        metadata: JSON.stringify({ forkSourceMessageId: "src-msg-1" }),
      },
      {
        role: "assistant",
        createdAt: opts.boundaryAt,
        metadata: JSON.stringify({ forkSourceMessageId: "src-msg-2" }),
      },
      {
        role: "user",
        createdAt: opts.boundaryAt + 500,
        metadata: JSON.stringify({ kind: "memory_retrospective_instruction" }),
      },
    ];
    if (opts.withOutput) {
      rows.push({
        role: "assistant",
        createdAt: opts.boundaryAt + 1000,
        metadata: null,
      });
    }
    return rows;
  }

  test("sweeps an orphan MOST-RECENT fork-kind row (no post-fork output) and preserves an older row WITH output as the dedup baseline", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "fork-with-output",
        source: "memory-retrospective-fork",
        last_message_at: now - 3 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      // Most recent for source-A, but a crash orphan: its only post-fork
      // message is the instruction — no assistant output after the boundary.
      // The copied prefix DOES contain an assistant turn (at the boundary),
      // which must not count.
      {
        id: "fork-orphan",
        source: "memory-retrospective-fork",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];
    messages = {
      "fork-with-output": forkKindMessages({
        boundaryAt: now - 3 * ORPHAN_AGE_MS,
        withOutput: true,
      }),
      "fork-orphan": forkKindMessages({
        boundaryAt: now - 2 * ORPHAN_AGE_MS,
        withOutput: false,
      }),
    };

    const result = await sweep(now);

    expect(result.swept).toBe(1);
    expect(deletedIds).toEqual(["fork-orphan"]);
  });

  test("falls back to preserving the plain most-recent row when EVERY row is an orphan", async () => {
    const now = Date.now();
    conversations = [
      {
        id: "older-orphan",
        source: "memory-retrospective-fork",
        last_message_at: now - 3 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      {
        id: "newest-orphan",
        source: "memory-retrospective-fork",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];
    messages = {
      "older-orphan": forkKindMessages({
        boundaryAt: now - 3 * ORPHAN_AGE_MS,
        withOutput: false,
      }),
      "newest-orphan": forkKindMessages({
        boundaryAt: now - 2 * ORPHAN_AGE_MS,
        withOutput: false,
      }),
    };

    const result = await sweep(now);

    // Current behavior preserved: the most-recent row survives even though
    // it has no output; the older orphan is swept.
    expect(result.swept).toBe(1);
    expect(deletedIds).toEqual(["older-orphan"]);
  });

  // Regression test for the detached-sweep interleaving: a retrospective
  // forked while the sweep awaits baseline message loads inherits the copied
  // source prefix's old lastMessageAt, so only its pending/running job
  // protects it — the sweep must read the active-job set AFTER the awaited
  // baseline phase, in the same synchronous block as the orphan query.
  test("protects a retrospective forked mid-sweep by a concurrent tick (active jobs re-read after the baseline awaits)", async () => {
    const now = Date.now();
    // Source-A has two fork rows with messages so the baseline selector
    // performs awaited getMessages loads during the sweep.
    conversations = [
      {
        id: "fork-with-output",
        source: "memory-retrospective-fork",
        last_message_at: now - 3 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      {
        id: "fork-orphan",
        source: "memory-retrospective-fork",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];
    messages = {
      "fork-with-output": forkKindMessages({
        boundaryAt: now - 3 * ORPHAN_AGE_MS,
        withOutput: true,
      }),
      "fork-orphan": forkKindMessages({
        boundaryAt: now - 2 * ORPHAN_AGE_MS,
        withOutput: false,
      }),
    };
    // On the first awaited baseline load, simulate a concurrent tick claiming
    // a new job for source-B and bootstrapping its fork: the fork's
    // lastMessageAt is OLD (inherited from the copied prefix), so the age
    // cutoff alone would classify it as an orphan.
    let injected = false;
    spyOn(pluginApi, "getMessages").mockImplementation(
      async (conversationId: string) => {
        if (!injected) {
          injected = true;
          conversations.push({
            id: "mid-sweep-fork",
            source: "memory-retrospective-fork",
            last_message_at: now - 2 * ORPHAN_AGE_MS,
            fork_parent_conversation_id: "source-B",
            created_at: now,
          });
          jobs.push({
            type: "memory_retrospective",
            status: "running",
            payload: JSON.stringify({ conversationId: "source-B" }),
          });
        }
        return readMessageFixtures(conversationId);
      },
    );

    const result = await sweep(now);

    expect(deletedIds).not.toContain("mid-sweep-fork");
    expect(result.swept).toBe(1);
    expect(deletedIds).toEqual(["fork-orphan"]);
  });

  test("legacy-kind selection: ANY assistant message counts as output (no fork boundary required)", async () => {
    const now = Date.now();
    conversations = [
      // Older legacy retro that produced output — preserved.
      {
        id: "legacy-with-output",
        source: "memory-retrospective",
        last_message_at: now - 3 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 3 * ORPHAN_AGE_MS,
      },
      // Most-recent legacy retro with no assistant message — a wake that
      // never produced output. Swept.
      {
        id: "legacy-orphan",
        source: "memory-retrospective",
        last_message_at: now - 2 * ORPHAN_AGE_MS,
        fork_parent_conversation_id: "source-A",
        created_at: now - 2 * ORPHAN_AGE_MS,
      },
    ];
    messages = {
      "legacy-with-output": [
        // Legacy rows carry no forkSourceMessageId stamps — any assistant
        // message qualifies.
        {
          role: "assistant",
          createdAt: now - 3 * ORPHAN_AGE_MS,
          metadata: null,
        },
      ],
      "legacy-orphan": [],
    };

    const result = await sweep(now);

    expect(result.swept).toBe(1);
    expect(deletedIds).toEqual(["legacy-orphan"]);
  });
});
