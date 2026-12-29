/**
 * Tests for the `assistant conversations groups` CLI commands.
 *
 * The commands invoke the persistence layer directly (no daemon IPC), so
 * these run against the real DB: registration shape, create's dedupe and
 * system-group guards, and move's conversation resolution and notes.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import {
  createConversation,
  getDisplayMetaForConversations,
} from "../../persistence/conversation-crud.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { createGroup, listGroups } from "../../persistence/group-crud.js";
import { registerConversationsCommand } from "./conversations.js";

await initializeDb();

async function runCommand(args: string[]): Promise<{ exitCode: number }> {
  process.stderr.write = () => true;
  process.exitCode = 0;
  try {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerConversationsCommand(program);
    await program.parseAsync(["node", "assistant", "conversations", ...args]);
  } catch {
    if (process.exitCode === 0) {
      process.exitCode = 1;
    }
  }

  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { exitCode };
}

useTestEnv("__CONVERSATION_ID");
beforeEach(() => {
  const db = getDb();
  db.run(`DELETE FROM conversations`);
  listGroups();
  db.run(`DELETE FROM conversation_groups WHERE is_system_group = 0`);
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("subcommand registration", () => {
  test("registers list, create, move under conversations groups", () => {
    const program = new Command();
    registerConversationsCommand(program);
    const conversations = program.commands.find(
      (c) => c.name() === "conversations",
    );
    const groups = conversations!.commands.find((c) => c.name() === "groups");
    expect(groups).toBeDefined();
    const names = groups!.commands.map((c) => c.name()).sort();
    expect(names).toEqual(["create", "list", "move"]);
  });
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

describe("groups list", () => {
  test("exits 0 with groups present", async () => {
    createGroup("Work");
    const { exitCode } = await runCommand(["groups", "list"]);
    expect(exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

describe("groups create", () => {
  test("creates a custom group", async () => {
    const { exitCode } = await runCommand([
      "groups",
      "create",
      "Travel",
      "--icon",
      "plane",
    ]);
    expect(exitCode).toBe(0);
    const created = findExisting();
    expect(created?.name).toBe("Travel");
    expect(created?.icon).toBe("plane");
  });

  function findExisting() {
    return listGroups().find((g) => g.name === "Travel");
  }

  test("reuses an existing group case-insensitively instead of duplicating", async () => {
    const original = createGroup("Work");
    const { exitCode } = await runCommand(["groups", "create", "  work "]);
    expect(exitCode).toBe(0);
    const matches = listGroups().filter(
      (g) => g.name.trim().toLowerCase() === "work",
    );
    expect(matches.length).toBe(1);
    expect(matches[0]!.id).toBe(original.id);
  });

  test("refuses to shadow a system group", async () => {
    const before = listGroups().length;
    const { exitCode } = await runCommand(["groups", "create", "pinned"]);
    expect(exitCode).toBe(1);
    expect(listGroups().length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// move
// ---------------------------------------------------------------------------

describe("groups move", () => {
  test("files the current conversation (env default) by group name", async () => {
    const group = createGroup("Work");
    const conv = createConversation("env default");
    process.env.__CONVERSATION_ID = conv.id;

    const { exitCode } = await runCommand(["groups", "move", "work"]);
    expect(exitCode).toBe(0);
    const meta = getDisplayMetaForConversations([conv.id]).get(conv.id);
    expect(meta?.groupId).toBe(group.id);
  });

  test("honors --conversation over the env default", async () => {
    createGroup("Work");
    const conv = createConversation("explicit target");
    process.env.__CONVERSATION_ID = "00000000-0000-0000-0000-000000000000";

    const { exitCode } = await runCommand([
      "groups",
      "move",
      "Work",
      "--conversation",
      conv.id,
    ]);
    expect(exitCode).toBe(0);
    const meta = getDisplayMetaForConversations([conv.id]).get(conv.id);
    expect(meta?.groupId).not.toBeNull();
  });

  test("fails without any conversation source", async () => {
    createGroup("Work");
    const { exitCode } = await runCommand(["groups", "move", "Work"]);
    expect(exitCode).toBe(1);
  });

  test("fails on an unknown group without writing placement", async () => {
    const conv = createConversation("untouched");
    const { exitCode } = await runCommand([
      "groups",
      "move",
      "no-such-group",
      "--conversation",
      conv.id,
    ]);
    expect(exitCode).toBe(1);
    const meta = getDisplayMetaForConversations([conv.id]).get(conv.id);
    expect(meta?.groupId).not.toBe("no-such-group");
  });
});
