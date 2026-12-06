import { beforeEach, describe, expect, test } from "bun:test";

import { createConversation } from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { createGroup, listGroups } from "../../persistence/group-crud.js";
import { ROUTES } from "./group-routes.js";

await initializeDb();

function handlerFor(operationId: string) {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`route ${operationId} not registered`);
  }
  return route.handler;
}

function callSetConversationGroup(conversationId: string, group: unknown) {
  return handlerFor("setConversationGroup")({
    pathParams: { id: conversationId },
    body: { group },
  });
}

describe("setConversationGroup route", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM conversations`);
    listGroups();
    db.run(`DELETE FROM conversation_groups WHERE is_system_group = 0`);
  });

  test("files a conversation into a custom group by name", () => {
    const group = createGroup("Work");
    const conv = createConversation("filing test");
    const result = callSetConversationGroup(conv.id, "work");
    expect(result).toMatchObject({
      ok: true,
      conversationId: conv.id,
      groupId: group.id,
      groupName: "Work",
      alreadyInGroup: false,
      pinned: false,
      demoted: false,
      surfacedConversation: false,
    });
  });

  test("reports already-in-group without re-writing placement", () => {
    const group = createGroup("Travel");
    const conv = createConversation({
      title: "already there",
      groupId: group.id,
    });
    const result = callSetConversationGroup(conv.id, group.id);
    expect(result).toMatchObject({
      ok: true,
      alreadyInGroup: true,
      groupId: group.id,
    });
  });

  test("flags pin and demotion moves", () => {
    const conv = createConversation("pin me");
    expect(callSetConversationGroup(conv.id, "system:pinned")).toMatchObject({
      pinned: true,
      demoted: false,
    });
    const conv2 = createConversation("demote me");
    expect(
      callSetConversationGroup(conv2.id, "system:scheduled"),
    ).toMatchObject({ pinned: false, demoted: true });
  });

  test("rejects unknown references and missing conversations", () => {
    const conv = createConversation("exists");
    expect(() => callSetConversationGroup(conv.id, "no-such-group")).toThrow(
      /No group named/,
    );
    createGroup("Work");
    expect(() =>
      callSetConversationGroup("00000000-0000-0000-0000-000000000000", "Work"),
    ).toThrow(/No conversation found/);
  });

  test("system groups stay available to the resolver", () => {
    const names = listGroups()
      .filter((g) => g.isSystemGroup)
      .map((g) => g.id);
    expect(names).toContain("system:pinned");
    expect(names).toContain("system:all");
  });
});
