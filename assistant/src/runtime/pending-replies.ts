import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";

import { and, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";

import { getDb } from "../persistence/db-connection.js";
import { pendingInteractions as rows } from "../persistence/schema/pending-interactions.js";
import { alive } from "./pending-store.js";

export const pendingReplyTag = "pending-interactions:requests";
type Kind = "host_bash" | "host_cu";
type Scope = {
  requestId: string;
  conversationId: string;
  kind: Kind;
  resolverPid: number;
  expiresAt: number;
};
const ttl = 120_000;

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
  request: unknown,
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
    .values({ ...s, prompt: seal(key(nonce, s, "request"), request) })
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
          .select({
            reply: rows.reply,
            unclaimed: sql<number>`${rows.prompt} is not null`,
          })
          .from(rows)
          .where(match(s))
          .prepare();
        while (Date.now() < s.expiresAt) {
          signal?.throwIfAborted();
          const row = query.get();
          if (!row) {
            throw new Error("Client request cancelled.");
          }
          // The hub calls subscribers synchronously before acknowledging the wake.
          if (row.unclaimed) {
            throw new Error("The daemon did not claim the client request.");
          }
          if (row.reply !== null) {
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

// Only the first wake can take the prompt. A duplicate notification or late
// completion cannot dispatch again, create a row, or replace a delivered reply.
export function claimReply(
  requestId: string,
  nonceFor: (conversationId: string) => string | undefined,
) {
  const db = getDb();
  const row = db
    .select()
    .from(rows)
    .where(
      and(
        eq(rows.requestId, requestId),
        gt(rows.expiresAt, Date.now()),
        isNotNull(rows.prompt),
        isNull(rows.reply),
      ),
    )
    .get();
  if (
    !row ||
    !row.conversationId ||
    !row.expiresAt ||
    typeof row.prompt !== "string" ||
    (row.kind !== "host_cu" && row.kind !== "host_bash")
  ) {
    return;
  }
  const s: Scope = {
    ...row,
    conversationId: row.conversationId,
    expiresAt: row.expiresAt,
    kind: row.kind,
  };
  const pending = and(match(s), isNull(rows.reply));
  const drop = () => db.delete(rows).where(pending).run();
  const nonce = nonceFor(s.conversationId);
  if (!nonce || !alive(s.resolverPid)) {
    drop();
    return;
  }
  let payload: unknown;
  try {
    payload = open(key(nonce, s, "request"), row.prompt);
  } catch {
    drop();
    return;
  }

  if (
    !db
      .update(rows)
      .set({ prompt: null })
      .where(
        and(
          pending,
          eq(rows.prompt, row.prompt),
          gt(rows.expiresAt, Date.now()),
        ),
      )
      .returning({ id: rows.requestId })
      .get()
  ) {
    return;
  }
  const exists = db
    .select({ id: rows.requestId })
    .from(rows)
    .where(pending)
    .prepare();
  const active = () =>
    Date.now() < s.expiresAt && alive(s.resolverPid) && !!exists.get();
  return {
    expiresAt: s.expiresAt,
    conversationId: s.conversationId,
    kind: s.kind,
    payload,
    active,
    drop,
    finish(value: unknown) {
      if (!active()) {
        drop();
        return;
      }
      db.update(rows)
        .set({ reply: seal(key(nonce, s, "reply"), value) })
        .where(
          and(pending, isNull(rows.prompt), gt(rows.expiresAt, Date.now())),
        )
        .run();
    },
  };
}
