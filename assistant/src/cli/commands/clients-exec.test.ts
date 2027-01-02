import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mock, spyOn } from "bun:test";

import { eq } from "drizzle-orm";

import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { useTestEnv } from "../../__tests__/helpers/test-env.js";
import * as desktop from "../../clients/desktop.js";
import { invokeClientExec } from "../../clients/exec.js";
import { findConversation } from "../../daemon/conversation-registry.js";
import {
  deleteConversation,
  setConversation,
} from "../../daemon/conversation-registry.js";
import {
  finishMigrations,
  resetReadinessForTest,
} from "../../daemon/daemon-readiness.js";
import { startCliIpcServer } from "../../ipc/assistant-server.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { pendingInteractions } from "../../persistence/schema/pending-interactions.js";
import { assistantEventHub } from "../../runtime/assistant-event-hub.js";
import * as identity from "../../runtime/local-actor-identity.js";
import { conversationRevealNonce } from "../../runtime/reveal-nonce.js";
import { ForbiddenError } from "../../runtime/routes/errors.js";
import { ROUTES as bashRoutes } from "../../runtime/routes/host-bash-routes.js";
import { ROUTES as hostRoutes } from "../../runtime/routes/host-cu-routes.js";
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
let subs: { dispose(): void }[] = [];
let skipReply = false;
const events: string[] = [];
function connect(...ids: string[]) {
  for (const sub of subs) {
    sub.dispose();
  }
  subs = ids.map((clientId) =>
    assistantEventHub.subscribe({
      type: "client",
      clientId,
      actorPrincipalId: clientId === "other" ? "bob" : "alice",
      interfaceId: "macos",
      capabilities: ["host_cu", "host_bash", "host_cu_annotate"],
      async callback({ message }) {
        events.push(message.type);
        if (
          message.type !== "host_bash_request" &&
          message.type !== "host_cu_request"
        ) {
          return;
        }
        const { requestId } = message;
        const headers = {
          "x-cadet-client-id": clientId,
          "x-cadet-actor-principal-id": "alice",
        };
        if (message.type === "host_bash_request") {
          calls.push({
            name: "host_bash",
            input: { target_client_id: clientId, command: message.command },
          });
          if (!skipReply) {
            await bashRoutes[0].handler({
              headers,
              body: { requestId, stdout: "shell result", exitCode: 0 },
            });
          }
        } else {
          calls.push({ name: message.toolName, input: message.input });
          if (!skipReply) {
            await hostRoutes[0].handler({
              headers,
              body: { requestId, executionResult: "tree" },
            });
          }
        }
      },
    }),
  );
}
beforeAll(async () => {
  await initializeDb();
}, 30000);
beforeEach(async () => {
  finishMigrations();
  stop = await startCliIpcServer();
  spyOn(identity, "findLocalGuardianPrincipalId").mockResolvedValue("alice");
  skipReply = false;
  events.length = 0;
  calls.length = 0;
  connect("mac", "other");
  guardian = true;
  controller = new AbortController();
  setConversation(
    id,
    asConversation({
      conversationId: id,
      currentTurnSourceActorPrincipalId: "alice",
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
  connect();
  deleteConversation(id);
  mock.restore();
  stop?.();
  resetReadinessForTest();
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
      element_id: 42,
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
  connect();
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
        '" ../../cli.ts clients exec assistant-desktop observe --output "' +
        output +
        '"',
      activity: "Inspect screen",
    },
    context,
  );
  expect(result.content.trim()).toBe("tree");
  expect(result.contentBlocks).toBeUndefined();
  expect(await Bun.file(output).text()).toBe("image");

  expect(calls[0]?.input).not.toHaveProperty("output");
  expect(
    (await run("assistant-desktop", "observe", "--output", output)).exitCode,
  ).toBe(1);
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

test("a shell subprocess receives only the bound desktop's HTTP result", async () => {
  connect();
  const seen: string[] = [];
  let refused = false;
  const sub = assistantEventHub.subscribe({
    type: "client",
    clientId: "mac",
    interfaceId: "macos",
    capabilities: ["host_cu"],
    actorPrincipalId: "alice",
    async callback({ message }) {
      seen.push(message.type);
      if (message.type !== "host_cu_request") {
        return;
      }
      const submit = (actor: string) =>
        hostRoutes[0].handler({
          headers: {
            "x-cadet-client-id": "mac",
            "x-cadet-actor-principal-id": actor,
          },
          body: { requestId: message.requestId, axTree: "Desktop reply" },
        });
      try {
        await submit("bob");
      } catch (error) {
        refused = error instanceof ForbiddenError;
      }
      await submit("alice");
    },
  });
  try {
    const result = await shellTool.execute(
      {
        command:
          '"' +
          process.execPath +
          '" ../../cli.ts clients exec default observe',
        activity: "Inspect screen",
      },
      context,
    );
    expect(result.content).toContain("Desktop reply");
    expect(refused).toBe(true);
    expect(seen.filter((type) => type === "host_cu_request")).toHaveLength(1);
    expect(seen).not.toContain("sync_changed");
  } finally {
    sub.dispose();
  }
}, 30000);

test("interrupted host requests withdraw the same request and cancel on the desktop", async () => {
  skipReply = true;
  const cancel = new AbortController();
  const pending = invokeClientExec(
    "mac",
    "bash",
    { command: "pwd" },
    false,
    cancel.signal,
  );
  for (let i = 0; i < 200 && !calls.length; i++) {
    await Bun.sleep(10);
  }
  cancel.abort();
  await expect(pending).rejects.toThrow();
  expect(events).toEqual(["host_bash_request", "host_bash_cancel"]);
  expect(
    getDb()
      .select()
      .from(pendingInteractions)
      .where(eq(pendingInteractions.conversationId, id))
      .all(),
  ).toEqual([]);
});
test("Bash returns stdout directly and desktop actions do not publish sync events", async () => {
  const result = await invokeClientExec("mac", "bash", { command: "pwd" });
  expect(result.content).toBe("shell result");
  await invokeClientExec("mac", "observe", {});
  expect(events).toEqual(["host_bash_request", "host_cu_request"]);
});
test("done restores the pointer and resets the conversation step budget", async () => {
  await invokeClientExec("mac", "observe", {});
  expect(findConversation(id)?.hostCuProxy?.stepCount).toBe(1);
  expect(
    (await invokeClientExec("mac", "done", { summary: "finished" })).content,
  ).toBe("finished");
  expect(findConversation(id)?.hostCuProxy?.stepCount).toBe(0);
  expect(events).toEqual(["host_cu_request", "host_cu_cancel"]);
});
test("Zod rejects invalid nested actions before a host event can be sent", async () => {
  for (const [action, input] of [
    ["sequence", { actions: [{ action: "unknown" }], reasoning: "test" }],
    ["point-at", { marks: [{}] }],
    ["observe", { capture_window_id: -1 }],
  ] as const) {
    expect((await invokeClientExec("mac", action, input)).isError).toBe(true);
  }
  expect(events).toEqual([]);
});
