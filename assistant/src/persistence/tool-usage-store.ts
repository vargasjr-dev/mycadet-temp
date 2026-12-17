import { and, count, desc, eq, lt, notInArray, or } from "drizzle-orm";
import { v4 as uuid } from "uuid";

import { runAsyncSqlite } from "../persistence/db-async-query.js";
import { getDb } from "../persistence/db-connection.js";
import {
  conversations,
  toolInvocations,
} from "../persistence/schema/conversations.js";
import { getLogger } from "../util/logger.js";

export interface ToolInvocationRecord {
  conversationId: string;
  toolName: string;
  input: string;
  result: string;
  decision: string;
  riskLevel: string;
  matchedTrustRuleId?: string;
  durationMs: number;
  /** Serialized input size in bytes, computed before any redaction. */
  argBytes?: number | null;
  /** Full serialized result size in bytes, computed before truncation/redaction. */
  resultBytes?: number | null;
  provider?: string | null;
  model?: string | null;
  inferenceProfile?: string | null;
  inferenceProfileSource?: string | null;
}

export function recordToolInvocation(record: ToolInvocationRecord): void {
  const db = getDb();
  db.insert(toolInvocations)
    .values({
      id: uuid(),
      conversationId: record.conversationId,
      toolName: record.toolName,
      input: record.input,
      result: record.result,
      decision: record.decision,
      riskLevel: record.riskLevel,
      matchedTrustRuleId: record.matchedTrustRuleId,
      durationMs: record.durationMs,
      createdAt: Date.now(),
      argBytes: record.argBytes,
      resultBytes: record.resultBytes,
      provider: record.provider,
      model: record.model,
      inferenceProfile: record.inferenceProfile,
      inferenceProfileSource: record.inferenceProfileSource,
    })
    .run();
}

/** Whether any tool call was recorded for the conversation. */
export function hasToolInvocations(conversationId: string): boolean {
  const row = getDb()
    .select({ id: toolInvocations.id })
    .from(toolInvocations)
    .where(eq(toolInvocations.conversationId, conversationId))
    .limit(1)
    .get();
  return row !== undefined;
}

export function getRecentInvocations(limit: number) {
  const db = getDb();
  return db
    .select()
    .from(toolInvocations)
    .orderBy(desc(toolInvocations.createdAt))
    .limit(limit)
    .all();
}

/**
 * What came of a tool call, as a person reads it. `decision` holds how the
 * call was allowed ("allow", "prompt", "guardian_auto_approve", …) for calls
 * that ran, and "error" or "denied" for the two that did not finish.
 */
export type ToolInvocationOutcome = "ran" | "failed" | "blocked";

const FAILED_DECISION = "error";
const BLOCKED_DECISION = "denied";

export function toolInvocationOutcome(decision: string): ToolInvocationOutcome {
  if (decision === FAILED_DECISION) {
    return "failed";
  }
  if (decision === BLOCKED_DECISION) {
    return "blocked";
  }
  return "ran";
}

/** Where a page of {@link listToolInvocations} ends: its last row. */
export interface ToolInvocationCursor {
  createdAt: number;
  id: string;
}

export interface ToolInvocationFilter {
  limit: number;
  /** Return rows older than this one only. */
  before?: ToolInvocationCursor;
  conversationId?: string;
  toolName?: string;
  outcome?: ToolInvocationOutcome;
}

/**
 * Tool calls, newest first, each with its conversation's title. Rows that
 * share a timestamp are ordered by id, so a page boundary between them
 * neither repeats nor drops one.
 */
export function listToolInvocations(filter: ToolInvocationFilter) {
  const conditions = [];
  if (filter.before) {
    conditions.push(
      or(
        lt(toolInvocations.createdAt, filter.before.createdAt),
        and(
          eq(toolInvocations.createdAt, filter.before.createdAt),
          lt(toolInvocations.id, filter.before.id),
        ),
      ),
    );
  }
  if (filter.conversationId) {
    conditions.push(eq(toolInvocations.conversationId, filter.conversationId));
  }
  if (filter.toolName) {
    conditions.push(eq(toolInvocations.toolName, filter.toolName));
  }
  if (filter.outcome === "failed") {
    conditions.push(eq(toolInvocations.decision, FAILED_DECISION));
  } else if (filter.outcome === "blocked") {
    conditions.push(eq(toolInvocations.decision, BLOCKED_DECISION));
  } else if (filter.outcome === "ran") {
    conditions.push(
      notInArray(toolInvocations.decision, [FAILED_DECISION, BLOCKED_DECISION]),
    );
  }
  return getDb()
    .select({
      invocation: toolInvocations,
      conversationTitle: conversations.title,
    })
    .from(toolInvocations)
    .leftJoin(
      conversations,
      eq(conversations.id, toolInvocations.conversationId),
    )
    .where(and(...conditions))
    .orderBy(desc(toolInvocations.createdAt), desc(toolInvocations.id))
    .limit(filter.limit)
    .all()
    .map(({ invocation, conversationTitle }) => ({
      ...invocation,
      conversationTitle,
      outcome: toolInvocationOutcome(invocation.decision),
    }));
}

/** Every tool name in the log, for a filter to offer. */
export function listInvokedToolNames(): string[] {
  return getDb()
    .selectDistinct({ toolName: toolInvocations.toolName })
    .from(toolInvocations)
    .orderBy(toolInvocations.toolName)
    .all()
    .map((row) => row.toolName);
}

const log = getLogger("audit-log");

/**
 * Delete tool invocation records older than the specified number of
 * days. Returns the number of deleted records. Does nothing if
 * `retentionDays` is zero, negative, or non-finite.
 *
 * The DELETE runs through {@link runAsyncSqlite}: when the host has a
 * `sqlite3` CLI it executes in a subprocess and the daemon's main
 * event loop stays responsive. On hosts without the CLI the
 * abstraction falls back to in-process blocking execution — the same
 * behaviour the daemon had before this abstraction existed.
 */
export async function rotateToolInvocations(
  retentionDays: number,
): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return 0;
  }

  // Math.floor guarantees a plain integer literal in the inlined SQL
  // below; no decimal, no exponent, no surprise characters.
  const cutoffMs = Math.floor(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const db = getDb();

  // Count before delete so we can return + log the affected row count
  // (`runAsyncSqlite` does not surface SQLite's `changes()` value).
  const [countRow] = db
    .select({ value: count() })
    .from(toolInvocations)
    .where(lt(toolInvocations.createdAt, cutoffMs))
    .all();
  const toDelete = countRow?.value ?? 0;
  if (toDelete === 0) {
    return 0;
  }

  // `runAsyncSqlite` takes a raw SQL string — sqlite3 CLI subprocesses
  // see SQL on stdin without a binding layer. `cutoffMs` is a plain
  // integer (see Math.floor above), so inlining it here is safe.
  const result = await runAsyncSqlite(
    `DELETE FROM tool_invocations WHERE created_at < ${cutoffMs}`,
    "tool-usage-store:prune-tool-invocations",
  );
  if (!result.ok) {
    log.error(
      { error: result.error, backend: result.backend, toDelete },
      "tool_invocations purge failed",
    );
    return 0;
  }

  log.info(
    `Rotated ${toDelete} audit log entries older than ${retentionDays} day(s)`,
  );
  return toDelete;
}
