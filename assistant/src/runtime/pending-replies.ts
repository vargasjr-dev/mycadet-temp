import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";

import { and, eq, gt, isNotNull, isNull, lte } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "../persistence/db-connection.js";
import { pendingInteractions as rows } from "../persistence/schema/pending-interactions.js";
import { alive } from "./pending-store.js";
import { existingConversationNonce } from "./reveal-nonce.js";

// Store the expected responder and output preferences. Command text travels on the
// targeted event and is never queued in SQLite.
const bindingSchema = z.union([
  z.strictObject({
    targetClientId: z.literal("assistant-desktop"),
    capture: z.boolean().optional(),
  }),
  z.strictObject({
    targetClientId: z.string().min(1),
    targetActorPrincipalId: z.string().min(1),
    targetConnectionId: z.string().min(1),
    capture: z.boolean().optional(),
    windowId: z.number().int().positive().optional(),
  }),
]);
type Binding = z.infer<typeof bindingSchema>;

type Kind = "host_bash" | "host_cu";
type Scope = {
  requestId: string;
  conversationId: string;
  kind: Kind;
  resolverPid: number;
  expiresAt: number;
};
const ttl = 120_000;
// Leave five seconds for the device to return a timeout result.
export const hostShellTimeoutSeconds = ttl / 1000 - 5;

export function purgeExpiredReplies() {
  getDb().delete(rows).where(lte(rows.expiresAt, Date.now())).run();
}

// The same conversation secret already reaches the shell and the live turn.
// Never put it, shell input, observations or screenshots in plaintext in the DB
// (including its WAL). Bind both directions to this exact expiring request.
function key(nonce: string, s: Scope, direction: "request" | "reply") {
  return hkdfSync(
    "sha256",
    nonce,
    s.requestId,
    JSON.stringify([
      "cadet-pending-v1",
      direction,
      s.conversationId,
      s.kind,
      s.resolverPid,
      s.expiresAt,
    ]),
    32,
  );
}
function seal(secret: ArrayBuffer, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret), iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(value)),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}
function open(secret: ArrayBuffer, value: string): unknown {
  const bytes = Buffer.from(value, "base64");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(secret),
    bytes.subarray(0, 12),
  );
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([
      cipher.update(bytes.subarray(28)),
      cipher.final(),
    ]).toString(),
  );
}
function match(s: Scope) {
  return and(
    eq(rows.requestId, s.requestId),
    eq(rows.kind, s.kind),
    eq(rows.conversationId, s.conversationId),
    eq(rows.resolverPid, s.resolverPid),
    eq(rows.expiresAt, s.expiresAt),
  );
}

export function reserveReply(
  conversationId: string,
  kind: Kind,
  nonce: string,
  binding: Binding,
) {
  const db = getDb();
  const s = {
    requestId: randomUUID(),
    conversationId,
    kind,
    resolverPid: process.pid,
    expiresAt: Date.now() + ttl,
  };
  purgeExpiredReplies();
  db.insert(rows)
    .values({
      ...s,
      prompt: seal(key(nonce, s, "request"), bindingSchema.parse(binding)),
    })
    .run();
  function close() {
    db.delete(rows).where(match(s)).run();
  }
  return {
    requestId: s.requestId,
    close,
    async wait(signal?: AbortSignal) {
      try {
        const query = db
          .select({ reply: rows.reply, answer: rows.answer })
          .from(rows)
          .where(match(s))
          .prepare();
        while (Date.now() < s.expiresAt) {
          signal?.throwIfAborted();
          const row = query.get();
          if (!row) {
            throw new Error("Client request cancelled.");
          }
          if (row.answer === "replied" && row.reply !== null) {
            return open(key(nonce, s, "reply"), row.reply);
          }
          await Bun.sleep(50);
        }
        throw new Error("Timed out waiting for the client.");
      } finally {
        close();
      }
    },
  };
}

// Result routes also serve the native in-process proxies. Only look up
// expiring CLI reservations on a miss in the live registry.
export function pendingHostReply(requestId: string) {
  const db = getDb();
  const row = db
    .select({
      conversationId: rows.conversationId,
      expiresAt: rows.expiresAt,
      kind: rows.kind,
      resolverPid: rows.resolverPid,
      prompt: rows.prompt,
    })
    .from(rows)
    .where(
      and(
        eq(rows.requestId, requestId),
        gt(rows.expiresAt, Date.now()),
        isNotNull(rows.prompt),
        isNull(rows.reply),
        isNull(rows.answer),
      ),
    )
    .get();
  if (
    !row?.conversationId ||
    !row.expiresAt ||
    typeof row.prompt !== "string" ||
    (row.kind !== "host_cu" && row.kind !== "host_bash") ||
    !alive(row.resolverPid)
  ) {
    return;
  }
  const s: Scope = {
    requestId,
    conversationId: row.conversationId,
    kind: row.kind,
    expiresAt: row.expiresAt,
    resolverPid: row.resolverPid,
  };
  const nonce = existingConversationNonce(s.conversationId);
  if (!nonce) {
    throw new Error("Expired conversation.");
  }
  let binding: Binding;
  try {
    binding = bindingSchema.parse(open(key(nonce, s, "request"), row.prompt));
  } catch {
    throw new Error("Invalid host request binding.");
  }
  return {
    targetActorPrincipalId: undefined,
    windowId: undefined,
    targetConnectionId: undefined,
    ...binding,
    kind: s.kind,
    conversationId: s.conversationId,
    finish(value: unknown) {
      // The conditional write is the single winner even if two POST handlers
      // validated the same binding before asynchronous image processing.
      return !!db
        .update(rows)
        .set({ answer: "replied", reply: seal(key(nonce, s, "reply"), value) })
        .where(
          and(
            match(s),
            eq(rows.prompt, row.prompt),
            isNull(rows.answer),
            isNull(rows.reply),
            gt(rows.expiresAt, Date.now()),
          ),
        )
        .returning({ id: rows.requestId })
        .get();
    },
  };
}
