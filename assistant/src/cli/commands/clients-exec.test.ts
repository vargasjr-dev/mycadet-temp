import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";

import { makeContext } from "../../__tests__/helpers/subagent-tools.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import { startCliIpcServer } from "../../ipc/assistant-server.js";
import { invokeClientExec } from "../../ipc/client-exec.js";
import { initializeDb } from "../../persistence/db-init.js";
import { setHubClientsForTesting } from "../../runtime/assistant-event-hub.js";
import { bindForegroundShell } from "../../tools/terminal/cli-context.js";
import { shellTool } from "../../tools/terminal/shell.js";
import type { ToolContext } from "../../tools/types.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";
import { registerClientsCommand } from "./clients.js";
import { actionInput } from "./clients-exec.js";

useTestEnv("__CADET_SHELL_CALL", "IS_CLOUD", "IS_CONTAINERIZED");
let stop: () => void;
let binding: ReturnType<typeof bindForegroundShell>;
const calls: { name: string; input: Record<string, unknown> }[] = [];
const context: ToolContext = {
  ...makeContext("client-exec-test"),
  sourceActorPrincipalId: "alice",
  trustClass: "guardian",
  workingDir: import.meta.dir,
  executeClientAction: async (name, input) => {
    calls.push({ name, input });
    return {
      content: "tree",
      isError: false,
      contentBlocks: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/jpeg",
            data: "aW1hZ2U=",
          },
        },
      ],
    };
  },
};
function connect(...ids: string[]) {
  setHubClientsForTesting({
    listClientsByCapability: (capability) =>
      ids.map((clientId) => ({
        clientId,
        actorPrincipalId: clientId === "other" ? "bob" : "alice",
        interfaceId: "macos",
        capabilities: [capability],
      })),
  });
}
beforeAll(async () => {
  await initializeDb();
}, 30000);
beforeEach(async () => {
  finishMigrations();
  stop = await startCliIpcServer();
  calls.length = 0;
  connect("mac", "other");
  binding = bindForegroundShell(context);
  process.env.__CADET_SHELL_CALL = binding!.handle;
});
afterEach(() => {
  binding?.close();
  stop?.();
  resetReadinessForTest();
  setHubClientsForTesting();
});
const run = (...args: string[]) =>
  runCliCommand(registerClientsCommand, ["clients", "exec", ...args]);

test("action-specific flags, positional text and quote-safe host argv", async () => {
  expect(
    (await run("default", "click", "--element-id", "42", "--json")).exitCode,
  ).toBe(0);
  expect(calls[0]).toMatchObject({
    name: "computer_use_click",
    input: {
      target_client_id: "mac",
      element_id: 42,
      target: "connected-computer",
    },
  });
  expect((await run("mac", "type", "Hello world")).exitCode).toBe(0);
  expect(calls[1]?.input.text).toBe("Hello world");
  expect(
    (
      await run(
        "mac",
        "bash",
        "--",
        "git",
        "log",
        "--oneline",
        "-5",
        "a'b",
        "--json",
      )
    ).exitCode,
  ).toBe(0);
  expect(calls[2]).toEqual({
    name: "host_bash",
    input: {
      target_client_id: "mac",
      command: "'git' 'log' '--oneline' '-5' 'a'\\''b' '--json'",
    },
  });
  expect(
    (
      await run(
        "mac",
        "point-at",
        "--marks",
        '[{"target":"Save","caption":"Click Save"}]',
      )
    ).exitCode,
  ).toBe(0);
  expect(calls[3]?.input).toEqual({
    target_client_id: "mac",
    marks: [{ target: "Save", caption: "Click Save" }],
  });
});
test("invalid or conflicting destinations fail closed at both boundaries", async () => {
  connect("mac", "second", "other");
  for (const id of ["default", "other", "missing"]) {
    expect((await run(id, "observe")).exitCode).toBe(1);
  }
  expect(
    (await run("mac", "observe", "--target-client-id", "second")).exitCode,
  ).toBe(1);
  expect((await run("mac", "key", "enter", "--x", "4")).exitCode).toBe(1);
  expect(
    (await invokeClientExec("mac", "observe", { target: "assistant-desktop" }))
      .isError,
  ).toBe(true);
  expect(
    (
      await invokeClientExec("mac", "bash", {
        command: "pwd",
        target_client_id: "second",
      })
    ).isError,
  ).toBe(true);
  expect((await run("assistant-desktop", "bash", "pwd")).exitCode).toBe(1);
  expect((await run("mac", "sequence", "--actions", "[]")).exitCode).toBe(1);
  connect();
  expect((await run("default", "observe")).exitCode).toBe(1);
  binding?.close();
  connect("mac");
  expect((await run("mac", "observe")).exitCode).toBe(1);
  expect(calls).toEqual([]);
});
test("virtual input stays on the assistant desktop", async () => {
  process.env.IS_CLOUD = "true";
  process.env.IS_CONTAINERIZED = "true";
  const result = await run(
    "assistant-desktop",
    "key",
    "enter",
    "--observation-id",
    "obs",
  );
  expect(result.stderr).toBe("");
  expect(calls[0]).toMatchObject({
    name: "computer_use_key",
    input: { key: "enter", target: "assistant-desktop", observation_id: "obs" },
  });
  expect(calls[0]?.input).not.toHaveProperty("target_client_id");
});
test("foreground shell receives image alongside text, never encoded in stdout", async () => {
  const result = await shellTool.execute(
    {
      command:
        '"' +
        process.execPath +
        '" ../../cli.ts clients exec mac observe --include-screenshot',
      activity: "Inspect screen",
    },
    context,
  );
  expect(result.content.trim()).toBe("tree");
  expect(result.contentBlocks?.[0]).toMatchObject({
    type: "image",
    source: { data: "aW1hZ2U=" },
  });
  expect(result.computerUseToolName).toBe("computer_use_observe");
  expect(calls[0]?.input.include_screenshot).toBe(true);
}, 30000);
test("CLI parses action-specific arguments", async () => {
  expect(await actionInput("scroll", ["--direction", "down"])).toMatchObject({
    direction: "down",
    amount: 1,
  });
  expect(
    await actionInput("sequence", [
      "--actions",
      '[{"action":"key","key":"enter"}]',
    ]),
  ).toMatchObject({ actions: [{ action: "key", key: "enter" }] });
  await expect(actionInput("click", ["--x", "no"])).rejects.toThrow();
  await expect(actionInput("observe", ["--target", "mac"])).rejects.toThrow();
});
