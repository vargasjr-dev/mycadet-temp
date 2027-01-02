import { beforeAll, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { pendingInteractions as rows } from "../persistence/schema/pending-interactions.js";
import { claimReply, reserveReply } from "./pending-replies.js";
import { listPending } from "./pending-store.js";

beforeAll(async () => {
  await initializeDb();
}, 30000);
const nonce = "test-conversation-secret";
const read = (id: string) =>
  getDb().select().from(rows).where(eq(rows.requestId, id)).get();
const reserve = () =>
  reserveReply("conversation", "host_cu", nonce, { text: "sensitive-input" });

test("one claim, one reply and no plaintext or duplicate live listing", async () => {
  const pending = reserve();
  const id = pending.requestId;
  expect(JSON.stringify(read(id))).not.toContain("sensitive-input");
  expect(listPending().some((row) => row.requestId === id)).toBe(false);
  const claim = claimReply(id, () => nonce)!;
  expect(claim.payload).toEqual({ text: "sensitive-input" });
  expect(read(id)?.prompt).toBeNull();
  expect(claimReply(id, () => nonce)).toBeUndefined();
  claim.finish({ content: "sensitive-output" });
  claim.finish({ content: "duplicate" });
  expect(JSON.stringify(read(id))).not.toContain("sensitive-output");
  expect(await pending.wait()).toEqual({ content: "sensitive-output" });
  expect(read(id)).toBeUndefined();
});
test("misbound requests cannot dispatch", () => {
  for (const change of [
    { conversationId: "other" },
    { kind: "host_bash" },
    { resolverPid: process.pid + 1 },
    { expiresAt: Date.now() + 5000 },
  ]) {
    const { requestId } = reserve();
    getDb().update(rows).set(change).where(eq(rows.requestId, requestId)).run();
    expect(claimReply(requestId, () => nonce)).toBeUndefined();
    expect(read(requestId)).toBeUndefined();
  }
});
test("cancellation removes the request and late replies stay discarded", async () => {
  const pending = reserve();
  const claim = claimReply(pending.requestId, () => nonce)!;
  const controller = new AbortController();
  const result = pending.wait(controller.signal);
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(claim.active()).toBe(false);
  claim.finish({ content: "late" });
  expect(read(pending.requestId)).toBeUndefined();
});
test("expired rows are never dispatched and are collected at the next reservation", () => {
  const { requestId } = reserve();
  getDb()
    .update(rows)
    .set({ expiresAt: Date.now() - 10 })
    .where(eq(rows.requestId, requestId))
    .run();
  expect(claimReply(requestId, () => nonce)).toBeUndefined();
  reserve().close();
  expect(read(requestId)).toBeUndefined();
});
test("concurrent callers can receive replies in reverse order", async () => {
  const a = reserve(),
    b = reserve();
  const first = claimReply(a.requestId, () => nonce)!;
  const second = claimReply(b.requestId, () => nonce)!;
  second.finish("b");
  first.finish("a");
  expect(await Promise.all([a.wait(), b.wait()])).toEqual(["a", "b"]);
});

test("a wake without a consumer fails immediately and releases the request", async () => {
  const pending = reserve();
  await expect(pending.wait()).rejects.toThrow("did not claim");
  expect(read(pending.requestId)).toBeUndefined();
});

test("a forged reply is rejected and discarded", async () => {
  const pending = reserve();
  claimReply(pending.requestId, () => nonce);
  getDb()
    .update(rows)
    .set({ reply: "fabricated" })
    .where(eq(rows.requestId, pending.requestId))
    .run();
  await expect(pending.wait()).rejects.toThrow();
  expect(read(pending.requestId)).toBeUndefined();
});
