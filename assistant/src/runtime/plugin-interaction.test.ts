import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, expect, test } from "bun:test";

import { ensurePluginApiShim } from "../plugins/ensure-plugin-api-shim.js";
import { getWorkspaceDir } from "../util/layout.js";
import {
  clear,
  getByConversation,
  getByKind,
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
  accept: { label: "Save" },
  dismiss: { label: "Dismiss" },
};
const dir = join(getWorkspaceDir(), "plugins", "demo");

beforeAll(async () => {
  await ensurePluginApiShim();
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.ts"),
    `
import {requestInteraction} from "@mycadet/plugin-api";
console.log(JSON.stringify(await requestInteraction(${JSON.stringify(input)})));
`,
  );
});
afterEach(() => clear());

async function pending() {
  for (let i = 0; i < 120; i++) {
    const entry = getByConversation(conversationId).find(
      (row) => row.kind === "plugin",
    );
    if (entry) {
      return entry;
    }
    await Bun.sleep(25);
  }
  throw new Error("Plugin interaction did not register");
}

test("a separate plugin process and CLI share a single Guardian decision", async () => {
  const child = Bun.spawn([process.execPath, join(dir, "index.ts")], {
    env: { ...process.env, __CONVERSATION_ID: conversationId },
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    const { requestId } = await pending();
    const route = ROUTES.find(
      (r) => r.operationId === "plugin_interaction_response",
    )!;
    expect(route.requireGuardian).toBe(true);
    const list = ROUTES.find((r) => r.operationId === "pending_interactions")!;
    expect(
      await list.handler({ queryParams: { conversationId } }),
    ).toMatchObject({
      pendingPlugin: { requestId, ...input },
      pendingQuestion: null,
    });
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
    expect(resolvePluginInteraction(requestId, "other", null)).toBe(false);
    expect(() =>
      route.handler({
        body: {
          requestId,
          conversationId,
          decision: { accepted: true, text: "  " },
        },
      }),
    ).toThrow();
    await route.handler({
      body: {
        requestId,
        conversationId,
        decision: { accepted: true, text: "Edited" },
      },
    });
    expect(resolvePluginInteraction(requestId, conversationId, null)).toBe(
      false,
    );
    expect(listPending()).toEqual([]);
    expect(await child.exited).toBe(0);
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
      accepted: true,
      values: { feedback: "Edited" },
    });
  } finally {
    child.kill();
    await child.exited;
  }
}, 10000);

test("dismissal omits the draft", async () => {
  const result = requestInteraction(input, { conversationId });
  const { requestId } = await pending();
  expect(resolvePluginInteraction(requestId, conversationId, null)).toBe(true);
  expect(await result).toEqual({ accepted: false });
});
test("superseding the conversation releases a waiting plugin", async () => {
  const result = requestInteraction(input, { conversationId });
  await pending();
  removeByConversation(conversationId);
  expect(await result).toEqual({ accepted: false });
  expect(getByKind("plugin")).toHaveLength(0);
});
test("abort and expiry never accept", async () => {
  const controller = new AbortController();
  const result = requestInteraction(input, {
    conversationId,
    signal: controller.signal,
  });
  await pending();
  controller.abort();
  expect(await result).toEqual({ accepted: false });
  expect(
    await requestInteraction(input, { conversationId, timeoutMs: 30 }),
  ).toEqual({ accepted: false });
  expect(listPending()).toEqual([]);
});
test("rejects indistinguishable actions", async () => {
  await expect(
    requestInteraction({ ...input, accept: input.dismiss }, { conversationId }),
  ).rejects.toThrow("distinct");
});
