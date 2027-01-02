import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";

import {
  injectSubagent,
  makeContext,
} from "../../__tests__/helpers/subagent-tools.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import { startCliIpcServer } from "../../ipc/assistant-server.js";
import { initializeDb } from "../../persistence/db-init.js";
import { getSubagentManager } from "../../subagent/manager.js";
import { bindForegroundShell } from "../../tools/terminal/cli-context.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";
import { registerSubagentCommand } from "./subagent.js";

useTestEnv("__CADET_SHELL_CALL", "__CONVERSATION_ID");
let stop: () => void;
beforeAll(async () => {
  await initializeDb();
}, 30000);
// The preload snapshots the workspace before each test. Sockets must
// belong to the individual test rather than the baseline directory.
beforeEach(async () => {
  finishMigrations();
  stop = await startCliIpcServer();
});
afterEach(() => {
  stop?.();
  resetReadinessForTest();
});

let binding: ReturnType<typeof bindForegroundShell>;
afterEach(() => binding?.close());

function allow(operations: string[], signal?: AbortSignal) {
  binding = bindForegroundShell({
    ...makeContext("cli-parent"),
    subagentOperations: new Set(operations),
    cronRunId: "schedule-1",
    toolUseId: "bash-1",
    sendToClient: () => {},
    signal,
  });
  process.env.__CADET_SHELL_CALL = binding!.handle;
}

function run(...args: string[]) {
  return runCliCommand(registerSubagentCommand, [
    "subagent",
    ...args,
    "--json",
  ]);
}

test("spawn uses the bound parent, role, output contract and billing context", async () => {
  allow(["spawn"]);
  process.env.__CONVERSATION_ID = "different-parent";
  const spawn = spyOn(getSubagentManager(), "spawn").mockResolvedValue(
    "new-child",
  );
  try {
    const result = await run(
      "spawn",
      "--label",
      "audit",
      "--objective",
      "Check the diff",
      "--role",
      "researcher",
      "--output-contract",
      "verdict",
      "--send-result-to-user",
      "false",
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).subagentId).toBe("new-child");
    expect(spawn.mock.calls[0]?.[0]).toMatchObject({
      label: "audit",
      objective: "Check the diff",
      role: "researcher",
      outputContract: "verdict",
      parentConversationId: "cli-parent",
      parentToolUseId: "bash-1",
      cronRunId: "schedule-1",
      sendResultToUser: false,
    });
  } finally {
    spawn.mockRestore();
  }
});

test("conversation IDs, expired handles, and status permission cannot authorize spawn", async () => {
  process.env.__CONVERSATION_ID = "cli-parent";
  const args = ["spawn", "--label", "blocked", "--objective", "blocked"];
  expect((await run(...args)).exitCode).toBe(1);
  allow(["status"]);
  const denied = await run(...args);
  expect(JSON.parse(denied.stdout).error).toContain(
    "unavailable for this turn",
  );
  binding?.close();
  expect((await run("list")).exitCode).toBe(1);
  const controller = new AbortController();
  allow(["spawn"], controller.signal);
  controller.abort();
  expect((await run(...args)).exitCode).toBe(1);
});

test("list, status, read, message and abort stay scoped to the parent", async () => {
  allow(["status", "read", "message", "abort"]);
  const manager = getSubagentManager();
  const id = "25ad1273-147a-44b2-a681-478cd14bb047";
  const foreign = "21c31779-eecc-40aa-bd31-25a2535a75c9";
  injectSubagent(manager, id, "cli-parent");
  injectSubagent(manager, foreign, "other-parent");
  expect(JSON.parse((await run("list")).stdout)).toMatchObject([
    { subagentId: id },
  ]);
  expect(JSON.parse((await run("status", "test")).stdout).subagentId).toBe(id);
  expect(
    JSON.parse((await run("read", id, "--last-n", "1")).stdout).output,
  ).toContain("still running");
  expect((await run("read", id, "--last-n", "-1")).exitCode).toBe(1);
  expect((await run("read", foreign)).exitCode).toBe(1);
  expect((await run("abort", foreign)).exitCode).toBe(1);
  expect((await run("message", "Test", "More context")).exitCode).toBe(0);
  expect(JSON.parse((await run("abort", id)).stdout).status).toBe("aborted");
});

test("foreground bash passes its scoped grant to the installed CLI and revokes it on exit", async () => {
  const { shellTool } = await import("../../tools/terminal/shell.js");
  const context = {
    ...makeContext("shell-parent"),
    workingDir: import.meta.dir,
    subagentOperations: new Set(["status"]),
  };
  const result = await shellTool.execute(
    {
      command: `"${process.execPath}" ../../cli.ts subagent list --json`,
      activity: "List background agents",
    },
    context,
  );
  expect(result.isError).toBe(false);
  expect(result.content.trim()).toBe("[]");
  const capture = await shellTool.execute(
    {
      command: `"${process.execPath}" -e "console.log(process.env.__CADET_SHELL_CALL)"`,
      activity: "Check shell lifetime",
    },
    context,
  );
  const handle = capture.content.trim();
  expect(handle).toMatch(/^[0-9a-f-]{36}$/);
  process.env.__CADET_SHELL_CALL = handle;
  expect((await run("list")).exitCode).toBe(1);
}, 30000);
