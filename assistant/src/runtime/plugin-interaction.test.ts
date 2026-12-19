import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, expect, test } from "bun:test";

import { ensurePluginApiShim } from "../plugins/ensure-plugin-api-shim.js";
import { populateCacheAtBoot } from "../plugins/mtime-cache.js";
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
  type InteractionRequest,
  requestInteraction,
} from "./plugin-interaction.js";
import { ROUTES } from "./routes/approval-routes.js";

const conversationId = "plugin-test";
const input: InteractionRequest = {
  title: "Save this?",
  fields: [{ type: "textarea", name: "feedback", value: "Original" }],
  accept: { label: "Save", action: "lessons.accept" },
  dismiss: { label: "Dismiss", action: "lessons.dismiss" },
};
const dir = join(getWorkspaceDir(), "plugins", "demo");
const decisions = join(dir, "decisions");
const route = ROUTES.find(
  (r) => r.operationId === "plugin_interaction_response",
)!;

beforeAll(async () => {
  await ensurePluginApiShim();
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "hooks"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.0.0",
      peerDependencies: { "@mycadet/plugin-api": "*" },
    }),
  );
  writeFileSync(
    join(dir, "hooks", "interaction-response.ts"),
    `
    import { appendFileSync } from "node:fs";
    export default async function respond(ctx) {
      if (ctx.values?.feedback === "retry") throw new Error("Try again");
      appendFileSync(${JSON.stringify(decisions)}, JSON.stringify(ctx)+"\\n");
    }`,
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
  await populateCacheAtBoot();
  const list = ROUTES.find((r) => r.operationId === "pending_interactions")!;
  const snapshot = await list.handler({ queryParams: { conversationId } });
  expect(snapshot).toMatchObject({
    pendingPlugin: { requestId, title: input.title },
    pendingQuestion: null,
  });
  expect(JSON.stringify(snapshot)).not.toContain("lessons.accept");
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
          decision: { accepted: true, text, action: "forged" },
        },
      }),
    );
  await expect(submit("  ")).rejects.toThrow("Invalid plugin response");
  await expect(submit("retry")).rejects.toThrow("Try again");
  const attempts = await Promise.allSettled([
    submit("Edited"),
    submit("Edited"),
  ]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(JSON.parse(readFileSync(decisions, "utf8"))).toEqual({
    requestId,
    conversationId,
    accepted: true,
    action: "lessons.accept",
    values: { feedback: "Edited" },
  });
  expect(await resolvePluginInteraction(requestId, conversationId, null)).toBe(
    false,
  );
  expect(listPending()).toEqual([]);
}, 15000);

test("registration invalidates the conversation and dismissal never delivers the draft", async () => {
  await populateCacheAtBoot();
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
    action: "lessons.dismiss",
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
      { ...input, accept: { label: input.dismiss.label, action: "save" } },
      { conversationId },
    ),
  ).rejects.toThrow("distinct");
});
