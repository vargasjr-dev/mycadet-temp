import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, expect, test } from "bun:test";

import { ensurePluginApiShim } from "../plugins/ensure-plugin-api-shim.js";
import { runInPluginContext } from "../plugins/plugin-execution-context.js";
import { getWorkspaceDir } from "../util/layout.js";
import { setBroadcastOverrideForTesting } from "./assistant-event-hub.js";
import {
  clear,
  removeByConversation,
  resolvePluginInteraction,
} from "./pending-interactions.js";
import { listPending } from "./pending-store.js";
import {
  dispatchInteractionResponse,
  type InteractionRequest,
  requestInteraction,
  storedInteractionSchema,
} from "./plugin-interaction.js";
import { ROUTES } from "./routes/approval-routes.js";

const conversationId = "plugin-test";
const input: InteractionRequest = {
  title: "Save this?",
  fields: [{ type: "textarea", name: "feedback", value: "Original" }],
  accept: { label: "Save", command: ["demo", "lessons", "accept"] },
  dismiss: { label: "Dismiss", command: ["demo", "lessons", "dismiss"] },
};
const dir = join(getWorkspaceDir(), "plugins", "demo");
const decisions = join(dir, "decisions");
const route = ROUTES.find(
  (r) => r.operationId === "plugin_interaction_response",
)!;

beforeAll(async () => {
  await ensurePluginApiShim();
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      peerDependencies: { "@mycadet/plugin-api": "*" },
    }),
  );
  writeFileSync(
    join(dir, "bin", "demo"),
    `#!${process.execPath}
    import { appendFileSync } from "node:fs";
    const input = JSON.parse(await Bun.stdin.text());
    if (input.values?.feedback === "retry") process.exit(1);
    appendFileSync("decisions", JSON.stringify({argv:process.argv.slice(2), ...input})+"\\n");
    `,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, "bin", "demo.ts"),
    `
    import {requestInteraction} from "@mycadet/plugin-api";
    console.log(JSON.stringify(await requestInteraction(${JSON.stringify(input)})));
  `,
  );
});
afterEach(() => {
  setBroadcastOverrideForTesting();
  clear();
});

test("a plugin exits before a later Guardian response and only the stored action runs", async () => {
  const result = execFileSync(process.execPath, [join(dir, "bin", "demo.ts")], {
    encoding: "utf8",
    env: { ...process.env, __CONVERSATION_ID: conversationId },
  });
  const { requestId } = JSON.parse(result);
  expect(JSON.parse(result)).toEqual({ requestId: expect.any(String) });
  removeByConversation(conversationId);
  const cli = execFileSync(
    process.execPath,
    [
      resolve(import.meta.dir, "../cli.ts"),
      "pending",
      "list",
      "--kind",
      "plugin",
      "--json",
    ],
    { encoding: "utf8", env: { ...process.env } },
  );
  expect(JSON.parse(cli)).toEqual([
    { requestId, conversationId, kind: "plugin" },
  ]);
  const list = ROUTES.find((r) => r.operationId === "pending_interactions")!;
  const snapshot = await list.handler({ queryParams: { conversationId } });
  expect(snapshot).toMatchObject({
    pendingPlugin: { requestId, title: input.title },
    pendingQuestion: null,
  });
  expect(JSON.stringify(snapshot)).not.toContain("lessons");
  expect(route.requireGuardian).toBe(true);
  const confirm = ROUTES.find((r) => r.operationId === "confirm")!;
  expect(() =>
    confirm.handler({ body: { requestId, decision: "allow" } }),
  ).toThrow("No pending interaction");
  expect(await resolvePluginInteraction(requestId, "other", null)).toBe(false);
  const submit = (text: string) =>
    Promise.resolve(
      route.handler({
        body: {
          requestId,
          conversationId,
          decision: { accepted: true, text, command: ["forged"] },
        },
      }),
    );
  await expect(submit("  ")).rejects.toThrow("Invalid plugin response");
  await expect(submit("retry")).rejects.toThrow("Interaction command failed");
  const edited = 'Use "quotes" and $(echo literal)\nsecond line';
  const attempts = await Promise.allSettled([submit(edited), submit(edited)]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(JSON.parse(readFileSync(decisions, "utf8"))).toEqual({
    requestId,
    conversationId,
    accepted: true,
    argv: ["lessons", "accept"],
    values: { feedback: edited },
  });
  expect(await resolvePluginInteraction(requestId, conversationId, null)).toBe(
    false,
  );
  expect(listPending()).toEqual([]);
}, 15000);

test("registration invalidates the conversation and dismissal never delivers the draft", async () => {
  const messages: unknown[] = [];
  setBroadcastOverrideForTesting((message) => messages.push(message));
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(input, { conversationId }),
  );
  expect(messages).toEqual([
    {
      type: "sync_changed",
      tags: ["conversation:plugin-test:pending-interactions"],
    },
  ]);
  await route.handler({
    body: { requestId, conversationId, decision: { accepted: false } },
  });
  expect(
    JSON.parse(readFileSync(decisions, "utf8").trim().split("\n").at(-1)!),
  ).toEqual({
    requestId,
    conversationId,
    argv: ["lessons", "dismiss"],
    accepted: false,
  });
  expect(messages.at(-1)).toMatchObject({
    type: "interaction_resolved",
    requestId,
    conversationId,
    kind: "plugin",
  });
});

test("rejects indistinguishable actions", async () => {
  await expect(
    requestInteraction(
      { ...input, accept: { label: input.dismiss.label, command: ["demo"] } },
      { conversationId },
    ),
  ).rejects.toThrow("distinct");
});

test("a command must stay inside the enabled owner's bin directory", async () => {
  await expect(
    runInPluginContext("demo", () =>
      requestInteraction(
        {
          ...input,
          accept: { label: "Save", command: ["../demo"] },
        },
        { conversationId },
      ),
    ),
  ).rejects.toThrow();
  const link = join(dir, "bin", "escape");
  symlinkSync(process.execPath, link);
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(
      {
        ...input,
        accept: { label: "Save", command: ["escape"] },
        dismiss: { label: "Skip" },
      },
      { conversationId },
    ),
  );
  await expect(
    resolvePluginInteraction(requestId, conversationId, "edit"),
  ).rejects.toThrow("Invalid interaction command");
  unlinkSync(link);
  expect(await resolvePluginInteraction(requestId, conversationId, null)).toBe(
    true,
  );
});

test("disabling a plugin after registration prevents execution and permits retry", async () => {
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(input, { conversationId }),
  );
  const disabled = join(dir, ".disabled");
  writeFileSync(disabled, "");
  try {
    await expect(
      resolvePluginInteraction(requestId, conversationId, "edit"),
    ).rejects.toThrow("unavailable");
  } finally {
    unlinkSync(disabled);
  }
  expect(await resolvePluginInteraction(requestId, conversationId, null)).toBe(
    true,
  );
});

test("old action names never become executable commands", async () => {
  const legacy = storedInteractionSchema.parse({
    plugin: "demo",
    request: {
      ...input,
      accept: { label: "Save", action: "demo" },
      dismiss: { label: "Discard", action: "demo" },
    },
  });
  await expect(
    dispatchInteractionResponse("old", conversationId, legacy, "save"),
  ).rejects.toThrow("predates CLI callbacks");
  await expect(
    dispatchInteractionResponse("old", conversationId, legacy, null),
  ).resolves.toBeUndefined();
});
