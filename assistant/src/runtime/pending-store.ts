import { and, eq, isNull, ne, sql } from "drizzle-orm";

import { getDb } from "../persistence/db-connection.js";
import { pendingInteractions as interactions } from "../persistence/schema/pending-interactions.js";
import type { PendingInteraction } from "./pending-interactions.js";
import { storedInteractionSchema } from "./plugin-interaction.js";

const ownedLive = and(
  isNull(interactions.expiresAt),
  eq(interactions.resolverPid, process.pid),
  ne(interactions.kind, "plugin"),
);

export function insertPending(requestId: string, entry: PendingInteraction) {
  const confirmation =
    entry.kind === "confirmation" || entry.kind === "acp_confirmation"
      ? entry.confirmationDetails
      : undefined;
  const fields = {
    conversationId: entry.conversationId ?? null,
    kind: entry.kind,
    toolName: confirmation?.toolName ?? null,
    riskLevel: confirmation?.riskLevel ?? null,
  };
  const plugin = entry.kind === "plugin" ? entry.pluginDetails : null;
  const insert = getDb()
    .insert(interactions)
    .values({
      requestId,
      ...fields,
      resolverPid: plugin ? 0 : process.pid,
      prompt: plugin,
    });
  const upsert = plugin
    ? insert.onConflictDoNothing()
    : insert.onConflictDoUpdate({
        target: interactions.requestId,
        set: fields,
        setWhere: ownedLive,
      });
  if (!upsert.returning({ requestId: interactions.requestId }).get()) {
    throw new Error("Duplicate pending interaction");
  }
}

export function forgetPending(requestId: string) {
  getDb()
    .delete(interactions)
    .where(and(ownedLive, eq(interactions.requestId, requestId)))
    .run();
}

export function clearOwnedPending() {
  getDb().delete(interactions).where(ownedLive).run();
}

export function alive(pid: number) {
  if (pid === process.pid) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function listPending() {
  const { requestId, conversationId, kind, resolverPid, toolName, riskLevel } =
    interactions;
  const rows = getDb()
    .select({
      requestId,
      conversationId,
      kind,
      resolverPid,
      toolName,
      riskLevel,
    })
    .from(interactions)
    .where(isNull(interactions.expiresAt))
    .orderBy(sql`rowid`)
    .all();
  const live = new Map<number, boolean>();
  return rows.flatMap(
    ({ resolverPid, requestId, conversationId, kind, toolName, riskLevel }) => {
      if (kind !== "plugin" && !live.has(resolverPid)) {
        live.set(resolverPid, alive(resolverPid));
      }
      return kind === "plugin" || live.get(resolverPid)
        ? [
            {
              requestId,
              conversationId: conversationId ?? undefined,
              kind,
              toolName: toolName ?? undefined,
              riskLevel: riskLevel ?? undefined,
            },
          ]
        : [];
    },
  );
}

export function pluginRequests(conversationId?: string, requestId?: string) {
  const rows = getDb()
    .select({
      requestId: interactions.requestId,
      conversationId: interactions.conversationId,
      prompt: interactions.prompt,
    })
    .from(interactions)
    .where(
      and(
        eq(interactions.kind, "plugin"),
        conversationId === undefined
          ? undefined
          : eq(interactions.conversationId, conversationId),
        requestId === undefined
          ? undefined
          : eq(interactions.requestId, requestId),
      ),
    )
    .orderBy(sql`rowid`)
    .all();
  return rows.map((row) => {
    if (!row.conversationId) {
      throw new Error("Missing interaction conversation");
    }
    return {
      requestId: row.requestId,
      conversationId: row.conversationId,
      kind: "plugin" as const,
      pluginDetails: storedInteractionSchema.parse(row.prompt),
    };
  });
}

// Claim through callback delivery and transcript persistence. A dead resolver's
// claim can be recovered by the next Guardian submission.
export function claimPlugin(requestId: string, conversationId: string) {
  const db = getDb();
  const target = and(
    eq(interactions.requestId, requestId),
    eq(interactions.conversationId, conversationId),
    eq(interactions.kind, "plugin"),
  );
  const row = db
    .select({
      resolverPid: interactions.resolverPid,
      answer: interactions.answer,
    })
    .from(interactions)
    .where(target)
    .get();
  if (!row || (row.resolverPid !== 0 && alive(row.resolverPid))) {
    return false;
  }
  // Compare both values so a concurrent delivery followed by release can't
  // turn a stale read into a second callback.
  const claimed = db
    .update(interactions)
    .set({ resolverPid: process.pid })
    .where(
      and(
        target,
        eq(interactions.resolverPid, row.resolverPid),
        row.answer === null
          ? isNull(interactions.answer)
          : eq(interactions.answer, row.answer),
      ),
    )
    .returning({ delivered: interactions.answer })
    .get();
  return claimed ?? false;
}

function claimedPlugin(requestId: string) {
  return and(
    eq(interactions.requestId, requestId),
    eq(interactions.resolverPid, process.pid),
    eq(interactions.kind, "plugin"),
  );
}

// The submitted text belongs to the plugin. Store just enough to resume
// the transcript write without repeating the callback.
export function recordPluginDelivery(requestId: string, accepted: boolean) {
  const result = getDb()
    .update(interactions)
    .set({ answer: accepted ? "accepted" : "dismissed" })
    .where(and(claimedPlugin(requestId), isNull(interactions.answer)))
    .returning({ requestId: interactions.requestId })
    .get();
  if (!result) {
    throw new Error("Lost interaction claim");
  }
}

export function finishPlugin(requestId: string, success: boolean) {
  const db = getDb();
  if (success) {
    db.delete(interactions).where(claimedPlugin(requestId)).run();
  } else {
    db.update(interactions)
      .set({ resolverPid: 0 })
      .where(claimedPlugin(requestId))
      .run();
  }
}
