import { beforeAll, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { pendingInteractions as rows } from "../persistence/schema/pending-interactions.js";
import { pendingHostReply, reserveReply } from "./pending-replies.js";
import { listPending } from "./pending-store.js";
import { conversationRevealNonce } from "./reveal-nonce.js";
beforeAll(async () => {
  await initializeDb();
}, 30000);
const read = (id: string) =>
  getDb().select().from(rows).where(eq(rows.requestId, id)).get();
const reserve = () =>
  reserveReply(
    "conversation",
    "host_cu",
    conversationRevealNonce("conversation"),
    {
      targetClientId: "private-device",
      targetActorPrincipalId: "alice",
      targetConnectionId: "connection",
    },
  );

test("the result and replied decision are atomic, encrypted and single use", async () => {
  const pending = reserve();
  const id = pending.requestId;
  expect(JSON.stringify(read(id))).not.toContain("private-device");
  expect(listPending().some((row) => row.requestId === id)).toBe(false);
  const a = pendingHostReply(id)!,
    b = pendingHostReply(id)!;
  expect(a.targetClientId).toBe("private-device");
  expect(a.finish({ content: "sensitive-output" })).toBe(true);
  expect(b.finish({ content: "duplicate" })).toBe(false);
  expect(read(id)?.answer).toBe("replied");
  expect(JSON.stringify(read(id))).not.toContain("sensitive-output");
  expect(pendingHostReply(id)).toBeUndefined();
  expect(await pending.wait()).toEqual({ content: "sensitive-output" });
  expect(read(id)).toBeUndefined();
});
test("misbound requests fail closed", () => {
  const { requestId } = reserve();
  getDb()
    .update(rows)
    .set({ kind: "host_bash" })
    .where(eq(rows.requestId, requestId))
    .run();
  expect(() => pendingHostReply(requestId)).toThrow();
  getDb().delete(rows).where(eq(rows.requestId, requestId)).run();
});
test("cancellation removes the request and discards late replies", async () => {
  const pending = reserve();
  const claim = pendingHostReply(pending.requestId)!;
  const controller = new AbortController();
  const result = pending.wait(controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(claim.finish({ content: "late" })).toBe(false);
  expect(read(pending.requestId)).toBeUndefined();
});
test("expired rows cannot accept replies", () => {
  const { requestId } = reserve();
  getDb()
    .update(rows)
    .set({ expiresAt: Date.now() - 10 })
    .where(eq(rows.requestId, requestId))
    .run();
  expect(pendingHostReply(requestId)).toBeUndefined();
  reserve().close();
  expect(read(requestId)).toBeUndefined();
});
test("concurrent callers can receive replies in reverse order", async () => {
  const a = reserve(),
    b = reserve();
  pendingHostReply(b.requestId)!.finish("b");
  pendingHostReply(a.requestId)!.finish("a");
  expect(await Promise.all([a.wait(), b.wait()])).toEqual(["a", "b"]);
});
test("a forged reply is rejected and discarded", async () => {
  const pending = reserve();
  getDb()
    .update(rows)
    .set({ reply: "fabricated", answer: "replied" })
    .where(eq(rows.requestId, pending.requestId))
    .run();
  await expect(pending.wait()).rejects.toThrow();
  expect(read(pending.requestId)).toBeUndefined();
});
