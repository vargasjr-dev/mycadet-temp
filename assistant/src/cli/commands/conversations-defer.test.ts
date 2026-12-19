import { describe, expect, mock, test } from "bun:test";

import { parseDuration } from "../utils/parse-duration.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";

// ---------------------------------------------------------------------------
// Mocks for CLI command tests — declared before importing registerCommand
// ---------------------------------------------------------------------------

mock.module("../../ipc/cli-client.js", () => ({
  cliIpcCall: async () => ({ ok: true, result: { defers: [] } }),
}));

describe("parseDuration", () => {
  test("bare number treated as seconds", () => {
    expect(parseDuration("60")).toBe(60);
  });

  test("seconds suffix", () => {
    expect(parseDuration("60s")).toBe(60);
  });

  test("minutes suffix", () => {
    expect(parseDuration("5m")).toBe(300);
  });

  test("hours suffix", () => {
    expect(parseDuration("1h")).toBe(3600);
  });

  test("composite hours and minutes", () => {
    expect(parseDuration("1h30m")).toBe(5400);
  });

  test("seconds only with suffix", () => {
    expect(parseDuration("90s")).toBe(90);
  });

  test("throws on invalid string", () => {
    expect(() => parseDuration("invalid")).toThrow(
      'Invalid duration: "invalid"',
    );
  });

  test("throws on empty string", () => {
    expect(() => parseDuration("")).toThrow('Invalid duration: ""');
  });
});

// ---------------------------------------------------------------------------
// defer CLI option inheritance
// ---------------------------------------------------------------------------

import { Command } from "commander";

import { applyCommandHelp } from "../lib/cli-command-help.js";
import { conversationsHelp } from "./conversations.help.js";
import { registerConversationsDeferCommand } from "./conversations-defer.js";

describe("defer CLI option inheritance", () => {
  function register(program: Command) {
    const conversations = program.command("conversations");
    applyCommandHelp(conversations, conversationsHelp);
    registerConversationsDeferCommand(conversations);
  }

  test("list subcommand can be parsed without --hint", async () => {
    const { exitCode } = await runCliCommand(register, [
      "conversations",
      "defer",
      "list",
    ]);
    // Should not set a failure exit code — the command parsed successfully
    expect(exitCode).toBe(0);
  });

  test("cancel subcommand can be parsed without --hint", async () => {
    const { exitCode } = await runCliCommand(register, [
      "conversations",
      "defer",
      "cancel",
      "--all",
    ]);
    // Should not set a failure exit code — the command parsed successfully
    expect(exitCode).toBe(0);
  });

  test("create action errors when --hint is omitted", async () => {
    // Provide --in so we get past the --in/--at check, but omit --hint
    // Also set a conversation ID env var so we get past that check
    const origConvId = process.env.__CONVERSATION_ID;
    process.env.__CONVERSATION_ID = "conv-test-123";
    try {
      const { exitCode, stderr } = await runCliCommand(register, [
        "conversations",
        "defer",
        "--in",
        "30s",
      ]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain(
        "--hint is required when creating a deferred wake",
      );
    } finally {
      if (origConvId === undefined) {
        delete process.env.__CONVERSATION_ID;
      } else {
        process.env.__CONVERSATION_ID = origConvId;
      }
    }
  });
});
