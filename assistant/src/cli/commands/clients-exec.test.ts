import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mock, spyOn } from "bun:test";

import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import * as desktop from "../../clients/desktop.js";
import {
  deleteConversation,
  setConversation,
} from "../../daemon/conversation-registry.js";
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import { startCliIpcServer } from "../../ipc/assistant-server.js";
import { invokeClientExec } from "../../ipc/client-exec.js";
import { initializeDb } from "../../persistence/db-init.js";
import { setHubClientsForTesting } from "../../runtime/assistant-event-hub.js";
import { conversationRevealNonce } from "../../runtime/reveal-nonce.js";
import { ToolExecutor } from "../../tools/executor.js";
import { initializeTools } from "../../tools/registry.js";
import { shellTool } from "../../tools/terminal/shell.js";
import type { ToolContext } from "../../tools/types.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";
import { registerClientsCommand } from "./clients.js";
import { actionInput } from "./clients-exec.js";

useTestEnv(
  "__CONVERSATION_ID",
  "__REVEAL_NONCE",
  "IS_CLOUD",
  "IS_CONTAINERIZED",
);
let stop: () => void;
const id = "client-exec-test";
let guardian = true;
let controller: AbortController;
const calls: { name: string; input: Record<string, unknown> }[] = [];
const context: ToolContext = {
  conversationId: id,
  sourceActorPrincipalId: "alice",
  trustClass: "guardian",
  workingDir: import.meta.dir,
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
  await initializeTools();
}, 30000);
beforeEach(async () => {
  finishMigrations();
  stop = await startCliIpcServer();
  calls.length = 0;
  connect("mac", "other");
  guardian = true;
  controller = new AbortController();
  setConversation(
    id,
    asConversation({
      conversationId: id,
      getTurnActorPrincipalId: () => "alice",
      getTurnTrust: () => ({
        trustClass: guardian ? "guardian" : "unknown",
        sourceChannel: "cadet",
      }),
      transportInterface: "macos",
      allowedToolNames: new Set(["bash", "host_bash"]),
      hasNoClient: false,
      skillProjectionState: new Map(),
      abortController: controller,
      workingDir: import.meta.dir,
    }),
  );
  process.env.__CONVERSATION_ID = id;
  process.env.__REVEAL_NONCE = conversationRevealNonce(id);
  spyOn(ToolExecutor.prototype, "execute").mockImplementation(
    async (name, input) => {
      calls.push({ name, input });
      return { content: "ok", isError: false };
    },
  );
  spyOn(desktop, "dispatchDesktopAction").mockImplementation(
    async (_ctx, name, input) => {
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
  );
});
afterEach(() => {
  deleteConversation(id);
  mock.restore();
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
  process.env.__REVEAL_NONCE = "wrong";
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
test("untrusted turns cannot dispatch desktop or host commands", async () => {
  guardian = false;
  expect((await run("mac", "observe")).exitCode).toBe(1);
  expect((await run("mac", "bash", "pwd")).exitCode).toBe(1);
  expect(calls).toEqual([]);
});
test("cancelled and expired conversations cannot dispatch", async () => {
  controller.abort();
  expect((await run("mac", "observe")).exitCode).toBe(1);
  deleteConversation(id);
  expect((await run("mac", "observe")).exitCode).toBe(1);
  expect(calls).toEqual([]);
});
test("screenshots are opt-in files, never shell content blocks", async () => {
  const output = join(process.env.CADET_WORKSPACE_DIR!, "test-shot.jpg");
  const result = await shellTool.execute(
    {
      command:
        '"' +
        process.execPath +
        '" ../../cli.ts clients exec mac observe --output "' +
        output +
        '"',
      activity: "Inspect screen",
    },
    context,
  );
  expect(result.content.trim()).toBe("tree");
  expect(result.contentBlocks).toBeUndefined();
  expect(await Bun.file(output).text()).toBe("image");
  expect(calls[0]?.input.include_screenshot).toBe(true);
  expect(calls[0]?.input).not.toHaveProperty("output");
  expect((await run("mac", "observe", "--output", output)).exitCode).toBe(1);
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
