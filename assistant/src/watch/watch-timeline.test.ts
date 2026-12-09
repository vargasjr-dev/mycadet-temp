import { randomUUID } from "node:crypto";
import type { SQLQueryBindings } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { beforeAll, mock, spyOn } from "bun:test";

import { z } from "zod";

import {
  createConversation,
  deleteConversation,
} from "../persistence/conversation-crud.js";
import {
  clearAll,
  deleteConversationGently,
} from "../persistence/conversation-crud.js";
import * as dbAsyncQuery from "../persistence/db-async-query.js";
import { getSqlite } from "../persistence/db-connection.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { attachments } from "../persistence/schema/conversations.js";
import type { WatchAppendResult } from "./watch-timeline.js";
import {
  appendNarration,
  appendObservation,
  DEFAULT_MAX_AX_TREES,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_RENDER_BYTES,
  drainOrphanedWatchTimelineEntries,
  purgeAllWatchTimelines,
  purgeWatchTimelineForConversation,
  readWatchScreenshot,
  renderWatchTimeline,
  sweepOrphanedWatchTimelineEntries,
  WATCH_SCREENSHOT_MIME,
} from "./watch-timeline.js";

await initializeDb();

/** A 1x1 JPEG, the shape the host hands over on every observe. */
const SCREENSHOT_BASE64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==";

const SCREENSHOT_BYTES = Buffer.from(SCREENSHOT_BASE64, "base64");

/**
 * A fresh session against a real conversation row, so entries from one test are
 * invisible to the next and appends are not refused as orphans.
 */
function newSession() {
  const conversation = createConversation(`watch-${randomUUID()}`);
  return { sessionId: randomUUID(), conversationId: conversation.id };
}

/** The SQL every statement drizzle prepares while `run` executes. */
function captureSql<T>(run: () => T): { result: T; statements: string[] } {
  const sqlite = getSqlite();
  const statements: string[] = [];
  const original = sqlite.prepare.bind(sqlite);
  const patched = sqlite;
  patched.prepare = <Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(
    sql: string,
    params?: Params,
  ) => {
    statements.push(sql);
    return original<Row, Params>(sql, params);
  };
  try {
    return { result: run(), statements };
  } finally {
    patched.prepare = original;
  }
}

describe("watch timeline", () => {
  test("reads entries back in timestamp order, not append order", () => {
    const { sessionId, conversationId } = newSession();

    appendObservation(sessionId, {
      conversationId,
      atMs: 4_000,
      observation: { axTree: "window Mail" },
    });
    appendNarration(sessionId, {
      conversationId,
      atMs: 2_000,
      text: "this is the inbox",
    });
    appendNarration(sessionId, {
      conversationId,
      atMs: 12_000,
      text: "and this is where I file it",
    });

    const rendered = renderWatchTimeline(sessionId);

    expect(rendered.entries.map((e) => e.atMs)).toEqual([2_000, 4_000, 12_000]);
    expect(rendered.totalEntries).toBe(3);
    expect(rendered.truncated).toBe(false);
    expect(rendered.text).toContain("[t+00:02] narration: this is the inbox");
    expect(rendered.text).toContain("[t+00:04] screen:");
    expect(rendered.text).toContain("<ax-tree>\nwindow Mail\n</ax-tree>");
    expect(rendered.text.indexOf("[t+00:04]")).toBeGreaterThan(
      rendered.text.indexOf("[t+00:02]"),
    );
    expect(rendered.text.indexOf("[t+00:12]")).toBeGreaterThan(
      rendered.text.indexOf("[t+00:04]"),
    );
  });

  test("renders hours only once the session has any", () => {
    const { sessionId, conversationId } = newSession();
    appendNarration(sessionId, {
      conversationId,
      atMs: 3_723_000,
      text: "still going",
    });

    expect(renderWatchTimeline(sessionId).text).toContain("[t+01:02:03]");
  });

  test("appends nothing for an observation that failed", () => {
    const { sessionId, conversationId } = newSession();

    const result = appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: {
        axTree: "window Mail",
        screenshot: SCREENSHOT_BASE64,
        executionError: "screen recording permission denied",
      },
      attachScreenshot: true,
    });

    expect(result).toEqual({ ok: false, reason: "observation_failed" });
    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
  });

  test("appends nothing for a screenshot the caller did not ask to keep", () => {
    const { sessionId, conversationId } = newSession();

    const result = appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { screenshot: SCREENSHOT_BASE64 },
    });

    expect(result).toEqual({ ok: false, reason: "empty" });
    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
  });

  test("keeps a screenshot-only observation the host fell back to", () => {
    // No focused window means no AX tree, and the host answers with a bare
    // screenshot. Discarding that would leave a session spent in an
    // inaccessible app with an entirely empty timeline.
    const { sessionId, conversationId } = newSession();

    const result = appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { screenshot: SCREENSHOT_BASE64 },
      attachScreenshot: true,
    });

    expect(result.ok).toBe(true);

    const rendered = renderWatchTimeline(sessionId);
    expect(rendered.totalEntries).toBe(1);
    expect(rendered.screenshotEntryIds).toHaveLength(1);
    expect(rendered.text).toContain("[t+00:01] screen:");
    // The retrospective can tell a screen it cannot read from a screen with
    // nothing on it, and knows an image of it exists.
    expect(rendered.text).toContain("<ax-tree-unavailable />");
    expect(rendered.text).toContain(
      "a screenshot of this moment was captured.",
    );
  });

  test("appends nothing for a narration that is only whitespace", () => {
    const { sessionId, conversationId } = newSession();

    const result = appendNarration(sessionId, {
      conversationId,
      atMs: 1_000,
      text: "   \n ",
    });

    expect(result).toEqual({ ok: false, reason: "empty" });
    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
  });

  test("stores a screenshot only when attachScreenshot asks for it", () => {
    const { sessionId, conversationId } = newSession();
    const observation = {
      axTree: "window Mail",
      screenshot: SCREENSHOT_BASE64,
    };

    appendObservation(sessionId, { conversationId, atMs: 1_000, observation });
    appendObservation(sessionId, {
      conversationId,
      atMs: 2_000,
      observation,
      attachScreenshot: false,
    });
    appendObservation(sessionId, {
      conversationId,
      atMs: 3_000,
      observation,
      attachScreenshot: true,
    });

    const rendered = renderWatchTimeline(sessionId);
    expect(rendered.entries.map((e) => e.screenshotBytes)).toEqual([
      null,
      null,
      SCREENSHOT_BYTES.length,
    ]);
    expect(rendered.screenshotEntryIds).toEqual([rendered.entries[2]?.id]);
    expect(rendered.text).toContain(
      "a screenshot of this moment was captured.",
    );
  });

  test("hands back the exact frame the observation carried", () => {
    const { sessionId, conversationId } = newSession();
    appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "window Mail", screenshot: SCREENSHOT_BASE64 },
      attachScreenshot: true,
    });

    const [entryId] = renderWatchTimeline(sessionId).screenshotEntryIds;

    const frame = readWatchScreenshot(entryId);
    expect(frame?.mimeType).toBe(WATCH_SCREENSHOT_MIME);
    expect(Buffer.from(z.instanceof(Buffer).parse(frame?.bytes))).toEqual(
      SCREENSHOT_BYTES,
    );
  });

  test("has no frame to hand back for an entry that carries none", () => {
    const { sessionId, conversationId } = newSession();
    appendNarration(sessionId, { conversationId, atMs: 1_000, text: "hello" });

    const [entry] = renderWatchTimeline(sessionId).entries;

    expect(readWatchScreenshot(entry?.id)).toBeNull();
    expect(readWatchScreenshot("no-such-entry")).toBeNull();
  });

  test("drops a frame over the per-entry size cap and keeps the rest", () => {
    const { sessionId, conversationId } = newSession();
    const oversized = Buffer.alloc(2_000_001, 0x41).toString("base64");

    const result = appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "window Mail", screenshot: oversized },
      attachScreenshot: true,
    });

    expect(result.ok).toBe(true);
    const rendered = renderWatchTimeline(sessionId);
    expect(rendered.entries[0]?.screenshotBytes).toBeNull();
    expect(rendered.screenshotEntryIds).toHaveLength(0);
    expect(rendered.text).toContain("<ax-tree>\nwindow Mail\n</ax-tree>");
  });

  test("refuses an observation whose only content is an oversized frame", () => {
    const { sessionId, conversationId } = newSession();
    const oversized = Buffer.alloc(2_000_001, 0x41).toString("base64");

    const result = appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { screenshot: oversized },
      attachScreenshot: true,
    });

    expect(result).toEqual({ ok: false, reason: "empty" });
    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
  });

  test("bounds the rendered entries by default and reports the truncation", () => {
    const { sessionId, conversationId } = newSession();
    const total = DEFAULT_MAX_ENTRIES + 5;
    for (let i = 0; i < total; i++) {
      appendNarration(sessionId, {
        conversationId,
        atMs: i * 1_000,
        text: `line ${i}`,
      });
    }

    const rendered = renderWatchTimeline(sessionId);

    expect(rendered.totalEntries).toBe(total);
    expect(rendered.entries).toHaveLength(DEFAULT_MAX_ENTRIES);
    expect(rendered.truncated).toBe(true);
    expect(rendered.entries[0]?.text).toBe("line 5");
    expect(rendered.text).not.toContain("line 4\n");
    expect(rendered.text).toContain(`line ${total - 1}`);

    const unbounded = renderWatchTimeline(sessionId, { maxEntries: total });
    expect(unbounded.entries).toHaveLength(total);
    expect(unbounded.truncated).toBe(false);
  });

  test("spells out only the most recent AX trees and collapses the rest", () => {
    const { sessionId, conversationId } = newSession();
    const treeCount = DEFAULT_MAX_AX_TREES + 2;
    for (let i = 0; i < treeCount; i++) {
      appendObservation(sessionId, {
        conversationId,
        atMs: i * 1_000,
        observation: { axTree: `tree-${i}`, axDiff: `diff-${i}` },
      });
    }

    const rendered = renderWatchTimeline(sessionId);

    for (let i = 0; i < treeCount; i++) {
      const spelledOut = i >= treeCount - DEFAULT_MAX_AX_TREES;
      expect(rendered.text.includes(`<ax-tree>\ntree-${i}\n</ax-tree>`)).toBe(
        spelledOut,
      );
      // The offset and the diff survive a collapsed tree, so a compacted entry
      // still says when it happened and what moved.
      expect(rendered.text).toContain(`diff-${i}`);
    }
    expect(rendered.text).toContain("<ax-tree-omitted />");
  });

  test("escapes a closing ax-tree tag inside captured content", () => {
    const { sessionId, conversationId } = newSession();
    appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "text </ax-tree> more" },
    });

    const { text } = renderWatchTimeline(sessionId);
    expect(text).toContain("text &lt;/ax-tree&gt; more");
    expect(text.match(/<\/ax-tree>/g)).toHaveLength(1);
  });

  test("bounds the rendered text by bytes, keeping the newest entries", () => {
    const { sessionId, conversationId } = newSession();
    const total = 20;
    for (let i = 0; i < total; i++) {
      appendNarration(sessionId, {
        conversationId,
        atMs: i * 1_000,
        text: `entry-${i} ${"x".repeat(2_000)}`,
      });
    }

    const rendered = renderWatchTimeline(sessionId, {
      maxEntries: total,
      maxRenderBytes: 10_000,
    });

    expect(rendered.totalEntries).toBe(total);
    expect(Buffer.byteLength(rendered.text, "utf8")).toBeLessThanOrEqual(
      10_000,
    );
    // The count bound admitted every entry, so the byte budget is the only
    // thing that could have dropped one.
    expect(rendered.entries.length).toBeLessThan(total);
    expect(rendered.truncated).toBe(true);
    // Spent newest first, so the last thing that happened always survives.
    expect(rendered.entries.at(-1)?.atMs).toBe((total - 1) * 1_000);
    expect(rendered.text).toContain(`entry-${total - 1}`);
    expect(rendered.text).not.toContain("entry-0 ");
  });

  test("a single oversized AX tree cannot blow the budget", () => {
    const { sessionId, conversationId } = newSession();

    appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "e".repeat(2_000_000) },
    });

    const rendered = renderWatchTimeline(sessionId);

    expect(rendered.entries).toHaveLength(1);
    expect(Buffer.byteLength(rendered.text, "utf8")).toBeLessThanOrEqual(
      DEFAULT_MAX_RENDER_BYTES,
    );
    expect(rendered.truncated).toBe(true);
    // Clipped in place rather than dropped, and the wrapper still closes so the
    // block reads as one tree.
    expect(rendered.text).toContain("[truncated]");
    expect(rendered.text).toContain("<ax-tree>");
    expect(rendered.text.match(/<\/ax-tree>/g)).toHaveLength(1);
  });

  test("gives up the tree before the offset and the diff", () => {
    const { sessionId, conversationId } = newSession();

    appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "e".repeat(50_000), axDiff: "row added" },
    });

    const rendered = renderWatchTimeline(sessionId, { maxRenderBytes: 320 });

    expect(rendered.text).toContain("[t+00:01] screen:");
    expect(rendered.text).toContain("row added");
    expect(rendered.text).not.toContain("e".repeat(1_000));
    expect(rendered.truncated).toBe(true);
  });

  test("reports nothing truncated when everything fits", () => {
    const { sessionId, conversationId } = newSession();
    appendNarration(sessionId, {
      conversationId,
      atMs: 1_000,
      text: "short enough",
    });

    expect(renderWatchTimeline(sessionId).truncated).toBe(false);
  });

  test("bounds the read itself, not a slice of the whole session", () => {
    const { sessionId, conversationId } = newSession();
    const total = 12;
    for (let i = 0; i < total; i++) {
      appendNarration(sessionId, {
        conversationId,
        atMs: i * 1_000,
        text: `line ${i}`,
      });
    }

    const { result: rendered, statements } = captureSql(() =>
      renderWatchTimeline(sessionId, { maxEntries: 3 }),
    );

    // The entries the render reasoned over are the newest three, and the count
    // it reports is the session's real one rather than what it read.
    expect(rendered.entries.map((e) => e.text)).toEqual([
      "line 9",
      "line 10",
      "line 11",
    ]);
    expect(rendered.totalEntries).toBe(total);
    expect(rendered.truncated).toBe(true);

    // The bound is in the query, so the rows never read are never hydrated.
    const selects = statements.filter((sql) =>
      sql.includes("watch_timeline_entries"),
    );
    const rowRead = selects.find((sql) => sql.includes('"ax_tree"'));
    expect(rowRead).toBeDefined();
    expect(rowRead).toContain("limit");
    // The screenshot is measured rather than selected, so reading a session
    // never pulls its pixels into memory.
    expect(rowRead).toContain("length(");
    expect(selects.some((sql) => sql.includes("count("))).toBe(true);
  });

  test("reports the true total when the count bound admits nothing", () => {
    const { sessionId, conversationId } = newSession();
    appendNarration(sessionId, { conversationId, atMs: 1_000, text: "hello" });

    const rendered = renderWatchTimeline(sessionId, { maxEntries: 0 });

    expect(rendered.entries).toHaveLength(0);
    expect(rendered.totalEntries).toBe(1);
    expect(rendered.truncated).toBe(true);
  });

  test("refuses an append whose conversation is gone", () => {
    const { sessionId, conversationId } = newSession();
    deleteConversation(conversationId);

    const result = appendNarration(sessionId, {
      conversationId,
      atMs: 1_000,
      text: "too late",
    });

    expect(result).toEqual({ ok: false, reason: "conversation_missing" });
    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
  });

  test("purges a conversation's rows and the frames they carry", () => {
    const { sessionId, conversationId } = newSession();
    const other = newSession();

    appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "window Mail", screenshot: SCREENSHOT_BASE64 },
      attachScreenshot: true,
    });
    appendNarration(sessionId, {
      conversationId,
      atMs: 2_000,
      text: "filing it here",
    });
    appendNarration(other.sessionId, {
      conversationId: other.conversationId,
      atMs: 1_000,
      text: "a different conversation",
    });

    const [entryId] = renderWatchTimeline(sessionId).screenshotEntryIds;
    expect(readWatchScreenshot(entryId)).not.toBeNull();

    expect(purgeWatchTimelineForConversation(conversationId)).toBe(2);

    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
    expect(readWatchScreenshot(entryId)).toBeNull();
    expect(renderWatchTimeline(other.sessionId).totalEntries).toBe(1);
  });

  test("purges every session's rows and frames", () => {
    const first = newSession();
    const second = newSession();

    for (const session of [first, second]) {
      appendObservation(session.sessionId, {
        conversationId: session.conversationId,
        atMs: 1_000,
        observation: { axTree: "window Mail", screenshot: SCREENSHOT_BASE64 },
        attachScreenshot: true,
      });
    }

    const entryIds = [first, second].map(
      (session) => renderWatchTimeline(session.sessionId).screenshotEntryIds[0],
    );
    for (const id of entryIds) {
      expect(readWatchScreenshot(id)).not.toBeNull();
    }

    expect(purgeAllWatchTimelines()).toBeGreaterThanOrEqual(2);

    expect(renderWatchTimeline(first.sessionId).totalEntries).toBe(0);
    expect(renderWatchTimeline(second.sessionId).totalEntries).toBe(0);
    for (const id of entryIds) {
      expect(readWatchScreenshot(id)).toBeNull();
    }
  });
});

describe("watch timeline orphan sweep", () => {
  /**
   * Delete the conversation row without going through `deleteConversation`,
   * which purges the timeline on its way out. This is the state a purge that
   * failed after the row was committed as deleted leaves behind, and the state
   * a crash between the two writes leaves behind.
   */
  function orphanConversation(conversationId: string): void {
    getSqlite()
      .query("DELETE FROM conversations WHERE id = ?")
      .run(conversationId);
  }

  test("drains a backlog larger than one sweep page", async () => {
    // A single sweep is deliberately one page. Startup drains, because on an
    // install where database maintenance never runs it is the only pass the
    // residue will ever see.
    await drainOrphanedWatchTimelineEntries();

    const { sessionId, conversationId } = newSession();
    const PAGE = 5_000;
    // More than two pages on purpose: with a single leftover page, a `drain`
    // that never looped would still clear the remainder in its one sweep and
    // the test would pass without exercising the loop at all.
    const TOTAL = PAGE * 2 + 25;
    const sqlite = getSqlite();
    const insert = sqlite.query(
      "INSERT INTO watch_timeline_entries (id, session_id, conversation_id, at_ms, kind, text, created_at) VALUES (?, ?, ?, ?, 'narration', ?, ?)",
    );
    sqlite.exec("BEGIN");
    for (let i = 0; i < TOTAL; i += 1) {
      insert.run(`drain-${i}`, sessionId, conversationId, i, "step", i);
    }
    sqlite.exec("COMMIT");
    orphanConversation(conversationId);

    // One page, and the remainder is still there: this is what a single
    // startup sweep would have left behind for good.
    expect(sweepOrphanedWatchTimelineEntries()).toBe(PAGE);
    expect(
      sqlite
        .query<
          { n: number },
          SQLQueryBindings[]
        >("SELECT count(*) AS n FROM watch_timeline_entries WHERE conversation_id = ?")
        .get(conversationId)!,
    ).toEqual({ n: TOTAL - PAGE });

    // The drain finishes the job, which takes two more pages.
    expect(await drainOrphanedWatchTimelineEntries()).toBe(TOTAL - PAGE);
    expect(
      sqlite
        .query<
          { n: number },
          SQLQueryBindings[]
        >("SELECT count(*) AS n FROM watch_timeline_entries WHERE conversation_id = ?")
        .get(conversationId)!,
    ).toEqual({ n: 0 });
  });

  test("sweeps entries whose conversation is gone, frames included", () => {
    // Drain anything earlier tests orphaned so the count below is this
    // session's rows and nothing else.
    sweepOrphanedWatchTimelineEntries();

    const { sessionId, conversationId } = newSession();
    appendObservation(sessionId, {
      conversationId,
      atMs: 1_000,
      observation: { axTree: "window Mail", screenshot: SCREENSHOT_BASE64 },
      attachScreenshot: true,
    });
    appendNarration(sessionId, {
      conversationId,
      atMs: 2_000,
      text: "filing it here",
    });
    const [entryId] = renderWatchTimeline(sessionId).screenshotEntryIds;
    expect(readWatchScreenshot(entryId)).not.toBeNull();

    orphanConversation(conversationId);

    expect(sweepOrphanedWatchTimelineEntries()).toBe(2);
    expect(renderWatchTimeline(sessionId).totalEntries).toBe(0);
    expect(readWatchScreenshot(entryId)).toBeNull();
  });

  test("leaves entries whose conversation still exists", () => {
    sweepOrphanedWatchTimelineEntries();

    const live = newSession();
    const orphaned = newSession();
    appendNarration(live.sessionId, {
      conversationId: live.conversationId,
      atMs: 1_000,
      text: "still here",
    });
    appendNarration(orphaned.sessionId, {
      conversationId: orphaned.conversationId,
      atMs: 1_000,
      text: "conversation deleted",
    });

    orphanConversation(orphaned.conversationId);

    expect(sweepOrphanedWatchTimelineEntries()).toBe(1);
    expect(renderWatchTimeline(orphaned.sessionId).totalEntries).toBe(0);
    expect(renderWatchTimeline(live.sessionId).totalEntries).toBe(1);
  });

  test("reports nothing swept when there is nothing to sweep", () => {
    sweepOrphanedWatchTimelineEntries();

    expect(sweepOrphanedWatchTimelineEntries()).toBe(0);
  });

  test("reports nothing swept rather than throwing when the table is gone", () => {
    const sqlite = getSqlite();
    sqlite
      .query(
        "ALTER TABLE watch_timeline_entries RENAME TO watch_timeline_entries_hidden",
      )
      .run();
    try {
      expect(sweepOrphanedWatchTimelineEntries()).toBe(0);
    } finally {
      sqlite
        .query(
          "ALTER TABLE watch_timeline_entries_hidden RENAME TO watch_timeline_entries",
        )
        .run();
    }
  });
});

/**
 * A watch session's timeline is the most sensitive thing a conversation owns:
 * what the user narrated, and frames of their screen while they narrated it.
 * Both live in the timeline row, so every path that removes a conversation has
 * to take those rows with it.
 *
 * `clearAll` is the sharpest case. Its bulk deletes run in a sqlite3
 * subprocess, so the daemon's event loop is free between them and an append
 * can land mid-wipe. The timeline purge is the wipe's last statement, after
 * `conversations` is emptied: an append that beat it is a row it deletes, and
 * one that follows it has no conversation to key itself to.
 */

// Keep the rest of the module real; only the Qdrant collection drop is
// replaced, so `clearAll` does not reach for a lexical index that is not
// running here.
const actualLexical =
  await import("../persistence/job-handlers/message-lexical.js");

/**
 * An append to run from inside the wipe, on the statement it is keyed to.
 *
 * Which interleaving a race test runs is otherwise up to whichever subprocess
 * happens to be slow, and the interleaving that matters is a narrow one: the
 * append has to write its row while `conversations` is still populated, so its
 * own existence check has nothing to catch and only the wipe's ordering keeps
 * the row from outliving the wipe.
 */
let appendDuringWipe: { onStatement: string; run: () => void } | null = null;

// Every bulk delete in `clearAll` goes through `runAsyncSqlite`, which spawns
// a sqlite3 subprocess and yields the event loop. A pass-through spy on the
// live module namespace lets the real subprocess run while the race hook below
// schedules an append onto the statement it is keyed to.

beforeAll(async () => {
  await initializeDb();
  const realRunAsyncSqlite = dbAsyncQuery.runAsyncSqlite;
  spyOn(dbAsyncQuery, "runAsyncSqlite").mockImplementation(
    async (
      sql: string,
      label: string,
      options?: Parameters<typeof realRunAsyncSqlite>[2],
    ) => {
      const result = await realRunAsyncSqlite(sql, label, options);
      if (appendDuringWipe && appendDuringWipe.onStatement === sql) {
        const pending = appendDuringWipe;
        appendDuringWipe = null;
        pending.run();
      }
      return result;
    },
  );
});

interface WatchedConversation {
  readonly conversationId: string;
  readonly sessionId: string;
  readonly entryId: string;
}

/** A conversation with one narration and one screenshot-carrying observation. */
function seedWatchedConversation(title: string): WatchedConversation {
  const conversation = createConversation(title);
  const sessionId = `watch-${conversation.id}`;

  appendObservation(sessionId, {
    conversationId: conversation.id,
    atMs: 1_000,
    observation: { axTree: "window Mail", screenshot: SCREENSHOT_BASE64 },
    attachScreenshot: true,
  });
  appendNarration(sessionId, {
    conversationId: conversation.id,
    atMs: 2_000,
    text: "this is how I file it",
  });

  const rendered = renderWatchTimeline(sessionId);
  expect(rendered.totalEntries).toBe(2);
  const entryId = rendered.screenshotEntryIds[0];
  expect(entryId).toBeDefined();
  expect(readWatchScreenshot(entryId)).not.toBeNull();

  return { conversationId: conversation.id, sessionId, entryId: entryId ?? "" };
}

function expectPurged(watched: WatchedConversation): void {
  expect(renderWatchTimeline(watched.sessionId).totalEntries).toBe(0);
  expect(readWatchScreenshot(watched.entryId)).toBeNull();
}

/** Every attachment row in the store. */
function attachmentCount(): number {
  return getDb().select({ id: attachments.id }).from(attachments).all().length;
}

describe("deleteConversation purges the watch timeline", () => {
  test("takes the entries and the frames they carry", () => {
    const watched = seedWatchedConversation("watched-sync");
    const other = seedWatchedConversation("watched-sync-other");

    // A timeline keeps its screenshots in its own rows, so watching a session
    // stages nothing in the attachment store for a delete to chase.
    expect(attachmentCount()).toBe(0);

    deleteConversation(watched.conversationId);

    expectPurged(watched);
    // Scoped to the conversation being deleted, not the whole store.
    expect(renderWatchTimeline(other.sessionId).totalEntries).toBe(2);
    expect(readWatchScreenshot(other.entryId)).not.toBeNull();
  });
});

describe("deleteConversationGently purges the watch timeline", () => {
  test("the off-loop path clears the same state as the synchronous one", async () => {
    const watched = seedWatchedConversation("watched-gentle");

    await deleteConversationGently(watched.conversationId);

    expectPurged(watched);
  });
});

describe("an append that lands after the delete", () => {
  test("is refused and leaves no row", () => {
    const watched = seedWatchedConversation("watched-late-append");

    deleteConversation(watched.conversationId);
    const result = appendObservation(watched.sessionId, {
      conversationId: watched.conversationId,
      atMs: 3_000,
      observation: { axTree: "window Mail", screenshot: SCREENSHOT_BASE64 },
      attachScreenshot: true,
    });

    expect(result).toEqual({ ok: false, reason: "conversation_missing" });
    expect(renderWatchTimeline(watched.sessionId).totalEntries).toBe(0);
  });
});

describe("clearAll purges every watch timeline", () => {
  test("wipes the entries and the frames they carry", async () => {
    const first = seedWatchedConversation("watched-clear-all-a");
    const second = seedWatchedConversation("watched-clear-all-b");

    await clearAll();

    expectPurged(first);
    expectPurged(second);
  });
});

describe("an append that lands inside a clear-all", () => {
  test("does not outlive the wipe that overtook it", async () => {
    const watched = seedWatchedConversation("watched-clear-all-race");

    // The append runs where the wipe is most exposed: mid-sequence, with
    // `conversations` still populated so its existence check has nothing to
    // catch. Only the timeline purge coming after `conversations` keeps the
    // row from surviving.
    let landed: WatchAppendResult | null = null;
    appendDuringWipe = {
      onStatement: "DELETE FROM messages",
      run: () => {
        landed = appendObservation(watched.sessionId, {
          conversationId: watched.conversationId,
          atMs: 3_000,
          observation: {
            axTree: "window Mail",
            screenshot: SCREENSHOT_BASE64,
          },
          attachScreenshot: true,
        });
      },
    };

    await clearAll();

    // The row really did land, so the wipe had something to sweep.
    const result = z
      .looseObject({ ok: z.boolean().optional(), entryId: z.string() })
      .parse(landed);
    expect(result?.ok).toBe(true);
    expect(renderWatchTimeline(watched.sessionId).totalEntries).toBe(0);
    expect(
      readWatchScreenshot(result?.ok === true ? result.entryId : ""),
    ).toBeNull();
  });
});

describe("an append that arrives once the clear-all is done", () => {
  test("is refused, because there is no conversation left to key it to", async () => {
    const watched = seedWatchedConversation("watched-clear-all-after");

    await clearAll();
    const result = appendNarration(watched.sessionId, {
      conversationId: watched.conversationId,
      atMs: 3_000,
      text: "too late",
    });

    expect(result).toEqual({ ok: false, reason: "conversation_missing" });
    expect(renderWatchTimeline(watched.sessionId).totalEntries).toBe(0);
  });
});

mock.module("../persistence/job-handlers/message-lexical.js", () => ({
  ...actualLexical,
  clearMessagesLexicalIndex: async () => {},
}));
