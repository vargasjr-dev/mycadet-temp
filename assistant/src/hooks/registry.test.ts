import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
  addMessage,
  deleteLastExchange,
  deleteMessageById,
  getMessages,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  conversations,
  messages,
} from "../persistence/schema/conversations.js";
import { HookFunction } from "../plugin-api/types.js";
import { resetPluginCacheForTests } from "../plugins/mtime-cache.js";
import {
  registerPlugin,
  resetPluginRegistryForTests,
} from "../plugins/registry.js";
import type { Plugin } from "../plugins/types.js";
import { getWorkspacePluginsDir } from "../util/layout.js";
import {
  collectUserHookEntries,
  resetHookCacheForTests,
} from "./hook-loader.js";
import {
  getHooksFor,
  getUserHooksFor,
  registerPluginHooks,
} from "./registry.js";
import type { MessageDeletedContext } from "./types.js";

/**
 * The `message-deleted` hook is dispatched by every primitive that removes
 * individual message rows, carrying each row's `(createdAt, id)`, so a plugin
 * keeping a cursor on a row learns where it sat once the row is gone.
 * DB-backed: exercises the real delete primitives against the test database.
 */

await initializeDb();

const CONV_ID = "conv-message-deleted-hook";

const received: Array<{
  conversationId: string;
  messageId: string;
  createdAt: number;
}> = [];
registerPluginHooks("test-message-deleted-spy", {
  "message-deleted": async (ctx: MessageDeletedContext) => {
    received.push({
      conversationId: ctx.conversationId,
      messageId: ctx.messageId,
      createdAt: ctx.createdAt,
    });
  },
});

/** Poll until the fire-and-forget hook chain has delivered `count` calls for
 * `ids`. Counting (and asserting, below) only these tests' own message ids
 * keeps the wait honest across CI contention: hook dispatch starts with an
 * async, DB-backed discovery step, so delivery time is unbounded — a straggler
 * dispatched for a previous test's rows can cross a `beforeEach` boundary and
 * land in a later test's `received`. */
async function waitForCalls(count: number, ids: string[]): Promise<void> {
  const want = new Set(ids);
  const deadline = Date.now() + 10_000;
  while (
    received.filter((r) => want.has(r.messageId)).length < count &&
    Date.now() < deadline
  ) {
    await Bun.sleep(10);
  }
}

/** `received` scoped to `ids` — the assertions' contention shield. */
function receivedFor(ids: string[]): typeof received {
  const want = new Set(ids);
  return received.filter((r) => want.has(r.messageId));
}

const text = (t: string) => JSON.stringify([{ type: "text", text: t }]);

describe("message-deleted hook dispatch", () => {
  beforeEach(() => {
    received.length = 0;
    getDb().delete(messages).run();
    getDb().delete(conversations).run();
    const now = Date.now();
    getDb()
      .insert(conversations)
      .values({
        id: CONV_ID,
        title: "message-deleted hook",
        createdAt: now,
        updatedAt: now,
        source: "test",
        conversationType: "standard",
      })
      .run();
  });

  test("deleteMessageById dispatches once with the row's position", async () => {
    await addMessage(CONV_ID, "user", text("hello"));
    const reply = await addMessage(CONV_ID, "assistant", text("hi"));
    const replyCreatedAt = getMessages(CONV_ID).find(
      (m) => m.id === reply.id,
    )!.createdAt;

    deleteMessageById(reply.id);
    await waitForCalls(1, [reply.id]);

    expect(receivedFor([reply.id])).toEqual([
      {
        conversationId: CONV_ID,
        messageId: reply.id,
        createdAt: replyCreatedAt,
      },
    ]);
  });

  test("deleteLastExchange dispatches for every row of the undone tail", async () => {
    await addMessage(CONV_ID, "user", text("first"));
    await addMessage(CONV_ID, "assistant", text("one"));
    const user2 = await addMessage(CONV_ID, "user", text("second"));
    const reply2 = await addMessage(CONV_ID, "assistant", text("two"));
    const byId = new Map(getMessages(CONV_ID).map((m) => [m.id, m.createdAt]));

    expect(deleteLastExchange(CONV_ID)).toBe(2);
    await waitForCalls(2, [user2.id, reply2.id]);

    expect(
      [...receivedFor([user2.id, reply2.id])].sort(
        (a, b) => a.createdAt - b.createdAt,
      ),
    ).toEqual([
      {
        conversationId: CONV_ID,
        messageId: user2.id,
        createdAt: byId.get(user2.id)!,
      },
      {
        conversationId: CONV_ID,
        messageId: reply2.id,
        createdAt: byId.get(reply2.id)!,
      },
    ]);
  });

  test("a delete of a missing row dispatches nothing", async () => {
    deleteMessageById("no-such-row");
    await Bun.sleep(50);

    // Scoped to the missing row's id: a straggler dispatched for a previous
    // test's rows may still be in flight, but nothing may ever claim this id.
    expect(receivedFor(["no-such-row"])).toEqual([]);
  });
});

// `getHooksFor` resolves the per-chat scope from a conversationId via this
// module; stub it so the hook tests can drive the effective set directly.
const scope = await import("../daemon/conversation-plugin-scope.js");
function stubScope() {
  return spyOn(scope, "resolveConversationPluginScope").mockReturnValue(null);
}
let resolveScopeMock: ReturnType<typeof stubScope>;

function buildPlugin(
  name: string,
  hooks: Record<string, HookFunction>,
): Plugin {
  return { manifest: { name, version: "1.0.0" }, hooks };
}

describe("getHooksFor per-chat plugin scope (in-process default hooks)", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    resetPluginCacheForTests();
    resolveScopeMock = stubScope();
  });
  afterEach(() => {
    resolveScopeMock.mockRestore();
    resetPluginRegistryForTests();
  });

  test("no conversationId (or an unrestricted one) runs both plugins' hooks", async () => {
    registerPlugin(
      buildPlugin("default-a", {
        "user-prompt-submit": () => Promise.resolve(),
      }),
    );
    registerPlugin(
      buildPlugin("default-b", {
        "user-prompt-submit": () => Promise.resolve(),
      }),
    );

    // No conversationId → the resolver is never consulted.
    expect(await getHooksFor("user-prompt-submit")).toHaveLength(2);
    expect(resolveScopeMock).not.toHaveBeenCalled();
    // A conversationId whose scope resolves to null (no restriction).
    expect(
      await getHooksFor("user-prompt-submit", { conversationId: "c1" }),
    ).toHaveLength(2);
  });

  test("a scope excluding plugin b drops b's hooks and keeps a's", async () => {
    let aRan = 0;
    let bRan = 0;
    registerPlugin(
      buildPlugin("default-a", {
        "user-prompt-submit": () => {
          aRan++;
          return Promise.resolve();
        },
      }),
    );
    registerPlugin(
      buildPlugin("default-b", {
        "user-prompt-submit": () => {
          bRan++;
          return Promise.resolve();
        },
      }),
    );
    resolveScopeMock.mockImplementation(() => new Set(["default-a"]));

    const hooks = await getHooksFor("user-prompt-submit", {
      conversationId: "c1",
    });
    expect(hooks).toHaveLength(1);
    expect(resolveScopeMock).toHaveBeenCalledWith("c1");

    // The surviving hook is a's, not b's.
    await hooks[0]!({});
    expect(aRan).toBe(1);
    expect(bRan).toBe(0);
  });

  test("an empty scope excludes every plugin's hooks", async () => {
    registerPlugin(
      buildPlugin("default-a", {
        "user-prompt-submit": () => Promise.resolve(),
      }),
    );
    resolveScopeMock.mockImplementation(() => new Set<string>());
    expect(
      await getHooksFor("user-prompt-submit", { conversationId: "c1" }),
    ).toHaveLength(0);
  });

  test("getUserHooksFor returns in-process default plugin hooks", async () => {
    registerPlugin(
      buildPlugin("default-memory", {
        "user-prompt-submit": () => Promise.resolve(),
      }),
    );
    expect(await getUserHooksFor("user-prompt-submit")).toHaveLength(1);
  });

  test("a first-party default plugin's hooks run even when the chat scope omits it", async () => {
    let ran = 0;
    registerPlugin(
      buildPlugin("default-memory", {
        "user-prompt-submit": () => {
          ran++;
          return Promise.resolve();
        },
      }),
    );
    resolveScopeMock.mockImplementation(() => new Set(["user-a"]));

    const hooks = await getHooksFor("user-prompt-submit", {
      conversationId: "c1",
    });
    expect(hooks).toHaveLength(1);
    await hooks[0]!({});
    expect(ran).toBe(1);
  });

  test("a workspace-disabled first-party default is still excluded", async () => {
    registerPlugin(
      buildPlugin("default-memory", {
        "user-prompt-submit": () => Promise.resolve(),
      }),
    );
    const dir = join(getWorkspacePluginsDir(), "default-memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".disabled"), "");
    try {
      expect(await getHooksFor("user-prompt-submit")).toHaveLength(0);
      expect(await getUserHooksFor("user-prompt-submit")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("collectUserHookEntries per-chat plugin scope (user-land hooks)", () => {
  const pluginsDir = getWorkspacePluginsDir();

  beforeEach(() => {
    resetHookCacheForTests();
    rmSync(pluginsDir, { recursive: true, force: true });
    mkdirSync(pluginsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(pluginsDir, { recursive: true, force: true });
  });

  // `collectUserHookEntries` takes plugin *names* and derives each owner's
  // hooks directory as `<workspace>/plugins/<name>/hooks` — the same layout the
  // installer enforces — so the fixture lays files down there and returns the
  // name. Each hook resolves lazily on its first read, so the fixture only has
  // to write the file; the read fills the cache.
  function pluginWithHook(name: string): string {
    const hooksDir = join(pluginsDir, name, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(
      join(hooksDir, "user-prompt-submit.ts"),
      "export default () => ({});\n",
    );
    return name;
  }

  test("null set runs both user plugins' hooks (unchanged)", async () => {
    const names = [pluginWithHook("uplug-a"), pluginWithHook("uplug-b")];

    expect(
      await collectUserHookEntries("user-prompt-submit", names),
    ).toHaveLength(2);
    expect(
      await collectUserHookEntries("user-prompt-submit", names, null),
    ).toHaveLength(2);
  });

  test("a set excluding plugin b drops b's user-land hook", async () => {
    const names = [pluginWithHook("uplug-a"), pluginWithHook("uplug-b")];

    expect(
      await collectUserHookEntries(
        "user-prompt-submit",
        names,
        new Set(["uplug-a"]),
      ),
    ).toHaveLength(1);
  });
});
