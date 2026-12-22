import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { createMockProvider } from "../__tests__/helpers/mock-provider.js";
import { Conversation } from "../daemon/conversation.js";
import {
  deleteConversation,
  setConversation,
} from "../daemon/conversation-registry.js";
import {
  addMessage,
  createConversation,
  getMessages,
} from "../persistence/conversation-crud.js";
import { getDb, getSqliteFrom } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { pendingInteractions } from "../persistence/schema/pending-interactions.js";
import { ensurePluginApiShim } from "../plugins/ensure-plugin-api-shim.js";
import { runInPluginContext } from "../plugins/plugin-execution-context.js";
import { buildBashEnv } from "../tools/terminal/safe-env.js";
import { getWorkspaceDir } from "../util/layout.js";
import { setBroadcastOverrideForTesting } from "./assistant-event-hub.js";
import {
  clear,
  removeByConversation,
  resolvePluginInteraction,
} from "./pending-interactions.js";
import {
  claimPlugin,
  finishPlugin,
  listPending,
  pluginRequests,
  recordPluginDelivery,
} from "./pending-store.js";
import {
  dispatchInteractionResponse,
  type InteractionRequest,
  requestInteraction,
  storedInteractionSchema,
} from "./plugin-interaction.js";
import { ROUTES } from "./routes/approval-routes.js";
import { persistSystemCard } from "./routes/canned-message-complete.js";
import { handleListMessages } from "./routes/conversation-routes.js";

const conversationId = "plugin-test";
const owner = { kind: "plugin", id: "demo" };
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
  await initializeDb();
  createConversation({ id: conversationId });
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
    if (input.values?.feedback === "retry") { appendFileSync("retried",input.messageId); process.exit(1); }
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
  const output = execFileSync(process.execPath, [join(dir, "bin", "demo.ts")], {
    encoding: "utf8",
    env: { ...process.env, __CONVERSATION_ID: conversationId },
  });
  const { requestId } = JSON.parse(output);
  const pending = () => getDb().select().from(pendingInteractions).all();
  expect(pending()).toMatchObject([
    { requestId, conversationId, kind: "plugin" },
  ]);
  expect(JSON.parse(output)).toEqual({ requestId: expect.any(String) });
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
  expect(getMessages(conversationId)).toHaveLength(0);
  await addMessage(
    conversationId,
    "assistant",
    JSON.stringify([{ type: "text", text: "Another turn" }]),
  );
  const edited = 'Use "quotes" and $(echo literal)\nsecond line';
  const attempts = await Promise.allSettled([submit(edited), submit(edited)]);
  expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const rows = getMessages(conversationId);
  expect(pending()).toHaveLength(0);
  expect(rows).toHaveLength(3);
  const messageId = rows[2]!.id;
  expect(messageId).not.toBe(requestId);
  expect(readFileSync(join(dir, "retried"), "utf8")).toBe(messageId);
  const proposal = {
    id: requestId,
    name: "harness_request_interaction",
    input: { owner },
  };
  expect(rows[1]!.content).toEqual([{ type: "tool_use", ...proposal }]);
  const result = JSON.stringify({
    owner,
    accepted: true,
  });
  expect(rows[2]).toMatchObject({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: requestId, content: result }],
  });
  const history = await handleListMessages({ queryParams: { conversationId } });
  expect(history.messages).toHaveLength(1);
  expect(history.messages[0]).toMatchObject({
    id: rows[0]!.id,
    mergedMessageIds: [requestId, messageId],
    contentBlocks: [
      { type: "text", text: "Another turn" },
      { type: "tool_use", toolCall: { ...proposal, result } },
    ],
  });
  const latest = await handleListMessages({
    queryParams: { conversationId, page: "latest", limit: "1" },
  });
  expect(latest.messages).toHaveLength(1);
  expect(latest.messages[0]?.contentBlocks).toEqual(
    history.messages[0]?.contentBlocks,
  );
  for (const value of ["Original", "echo literal", "lessons"]) {
    expect(JSON.stringify(rows)).not.toContain(value);
  }
  expect(JSON.parse(readFileSync(decisions, "utf8"))).toEqual({
    messageId,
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
  expect(messages).toContainEqual({
    type: "sync_changed",
    tags: ["conversation:plugin-test:pending-interactions"],
  });
  await route.handler({
    body: { requestId, conversationId, decision: { accepted: false } },
  });
  const last = getMessages(conversationId).at(-1)!;
  expect(last.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: requestId,
      content: JSON.stringify({ owner, accepted: false }),
    },
  ]);
  expect(messages).not.toContainEqual(
    expect.objectContaining({ type: "message_complete" }),
  );
  expect(
    JSON.parse(readFileSync(decisions, "utf8").trim().split("\n").at(-1)!),
  ).toEqual({
    requestId,
    conversationId,
    messageId: last.id,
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

test("only the host can assign the owner and response message ID", async () => {
  for (const forged of [
    { ...input, owner: { kind: "plugin", id: "other" } },
    { ...input, responseMessageId: crypto.randomUUID() },
  ]) {
    await expect(
      runInPluginContext("demo", () =>
        requestInteraction(forged, { conversationId }),
      ),
    ).rejects.toThrow();
  }
  expect(
    storedInteractionSchema.safeParse({ owner, request: input }).success,
  ).toBe(false);
  expect(listPending()).toEqual([]);
});

test("retry after a failed history write finishes the receipt without repeating the CLI", async () => {
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(input, { conversationId }),
  );
  const db = getSqliteFrom(getDb());
  db.exec(
    "CREATE TEMP TRIGGER fail_history BEFORE INSERT ON messages WHEN NEW.role = 'user' BEGIN SELECT RAISE(ABORT, 'history unavailable'); END",
  );
  try {
    await expect(
      resolvePluginInteraction(requestId, conversationId, "approved"),
    ).rejects.toThrow();
  } finally {
    db.exec("DROP TRIGGER fail_history");
  }
  expect(getMessages(conversationId).some((row) => row.id === requestId)).toBe(
    false,
  );
  const before = readFileSync(decisions, "utf8");
  const decision = JSON.parse(before.trim().split("\n").at(-1)!);
  expect(decision.requestId).toBe(requestId);
  expect(
    await resolvePluginInteraction(requestId, conversationId, "approved"),
  ).toBe(true);
  expect(readFileSync(decisions, "utf8")).toBe(before);
  const receipts = getMessages(conversationId).filter(
    (row) => row.id === decision.messageId,
  );
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.content).toEqual([
    {
      type: "tool_result",
      tool_use_id: requestId,
      content: JSON.stringify({
        owner,
        accepted: true,
      }),
    },
  ]);
});

test("a decision waits for an active tool pair before writing either history row", async () => {
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(
      { ...input, dismiss: { label: "Skip" } },
      { conversationId },
    ),
  );
  const start = getMessages(conversationId).length;
  await addMessage(
    conversationId,
    "assistant",
    JSON.stringify([
      { type: "tool_use", id: "other", name: "bash", input: {} },
    ]),
  );
  let busy = true;
  let stale = false;
  setConversation(
    conversationId,
    asConversation({
      isProcessing: () => busy,
      waitForIdle: async () => {
        expect(getMessages(conversationId)).toHaveLength(start + 1);
        await addMessage(
          conversationId,
          "user",
          JSON.stringify([
            { type: "tool_result", tool_use_id: "other", content: "done" },
          ]),
        );
        busy = false;
        return true;
      },
      markHistoryStale: () => {
        stale = true;
      },
    }),
  );
  try {
    expect(
      await resolvePluginInteraction(requestId, conversationId, null),
    ).toBe(true);
    expect(stale).toBe(true);
    expect(
      getMessages(conversationId)
        .slice(start)
        .map((row) => row.content[0]),
    ).toMatchObject([
      { type: "tool_use", id: "other" },
      { type: "tool_result", tool_use_id: "other" },
      { type: "tool_use", id: requestId },
      { type: "tool_result", tool_use_id: requestId },
    ]);
  } finally {
    deleteConversation(conversationId);
  }
});

test("a delayed decision stays in the latest turn alongside a card and a real tool exchange", async () => {
  const id = "mixed-interaction";
  createConversation({ id });
  await addMessage(id, "user", "Original task");
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(input, { conversationId: id }),
  );
  await addMessage(id, "user", "Next task");
  const card = await persistSystemCard({
    conversationId: id,
    text: "Status",
    metadata: {},
    endsTurn: false,
  });
  await addMessage(
    id,
    "assistant",
    JSON.stringify([
      { type: "tool_use", name: "bash", id: "real", input: { command: "pwd" } },
    ]),
  );
  await addMessage(
    id,
    "user",
    JSON.stringify([
      { type: "tool_result", tool_use_id: "real", content: "/workspace" },
    ]),
  );
  await resolvePluginInteraction(requestId, id, "private feedback");
  const resultId = JSON.parse(
    readFileSync(decisions, "utf8").trim().split("\n").at(-1)!,
  ).messageId;
  const page = await handleListMessages({
    queryParams: { conversationId: id, page: "latest", limit: "1" },
  });
  expect(page.messages).toHaveLength(2);
  expect(page.messages[1]).toMatchObject({
    id: card.id,
    contentBlocks: [
      { type: "system_card", text: "Status" },
      {
        type: "tool_use",
        toolCall: { id: "real", name: "bash", result: "/workspace" },
      },
      {
        type: "tool_use",
        toolCall: {
          id: requestId,
          name: "harness_request_interaction",
          result: expect.any(String),
        },
      },
    ],
  });
  expect(page.messages[1]?.mergedMessageIds).toContain(resultId);
  const { provider } = createMockProvider([]);
  const conversation = new Conversation(
    id,
    provider,
    "system prompt",
    () => {},
    getWorkspaceDir(),
  );
  conversation.setTrustContext({
    trustClass: "guardian",
    sourceChannel: "cadet",
  });
  await conversation.loadFromDb();
  const history = conversation.getMessages();
  expect(JSON.stringify(history)).not.toContain("private feedback");
  const blocks = history.flatMap((m) => m.content);
  expect(
    blocks.filter((b) => b.type === "tool_use" || b.type === "tool_result"),
  ).toMatchObject([
    { type: "tool_use", id: "real" },
    { type: "tool_result", tool_use_id: "real" },
    { type: "tool_use", id: requestId, name: "harness_request_interaction" },
    {
      type: "tool_result",
      tool_use_id: requestId,
      content: JSON.stringify({
        owner,
        accepted: true,
      }),
    },
  ]);
  expect(blocks).toContainEqual({
    type: "text",
    text: "<system_card>Status</system_card>",
  });
});

test("retry after commit republishes history without another callback or exchange", async () => {
  const id = "interrupted-response";
  createConversation({ id });
  const { requestId } = await runInPluginContext("demo", () =>
    requestInteraction(input, { conversationId: id }),
  );
  const { pluginDetails } = pluginRequests(id, requestId)[0]!;
  expect(claimPlugin(requestId, id)).toBeTruthy();
  await dispatchInteractionResponse(requestId, id, pluginDetails, "approved");
  recordPluginDelivery(requestId, true);
  const { persistResponse } = await import("./interaction-history.js");
  await persistResponse(id, requestId, pluginDetails, true);
  // Simulate losing the resolver after committing both messages but before cleanup.
  finishPlugin(requestId, false);
  const calls = readFileSync(decisions, "utf8");
  const events: unknown[] = [];
  setBroadcastOverrideForTesting((event) => events.push(event));
  expect(await resolvePluginInteraction(requestId, id, "approved")).toBe(true);
  expect(events).toContainEqual({
    type: "sync_changed",
    tags: [`conversation:${id}:messages`],
  });
  expect(readFileSync(decisions, "utf8")).toBe(calls);
  expect(getMessages(id).map((row) => row.id)).toEqual([
    requestId,
    pluginDetails.responseMessageId,
  ]);
  expect(pluginRequests(id)).toEqual([]);
});

describe("Gym plugin", () => {
  const gymConversationId = "gym-test";
  const gymDir = join(getWorkspaceDir(), "plugins", "gym");
  const lessons = join(gymDir, "data", "lessons");

  beforeAll(() => {
    createConversation({ id: gymConversationId });
    cpSync(resolve(import.meta.dir, "../../../plugins/gym"), gymDir, {
      recursive: true,
    });
  });

  function propose() {
    const output = execFileSync(
      "gym",
      ["lessons", "propose", "--feedback", "Make lunch longer."],
      {
        encoding: "utf8",
        env: { ...buildBashEnv(), __CONVERSATION_ID: gymConversationId },
      },
    );
    return JSON.parse(output).requestId;
  }

  test("Tell saves only the accepted wording and links it to the decision", async () => {
    const dismissed = propose();
    expect(existsSync(lessons)).toBe(false);
    expect(
      await resolvePluginInteraction(dismissed, gymConversationId, null),
    ).toBe(true);
    expect(existsSync(lessons)).toBe(false);

    const id = propose();
    const pending = pluginRequests(gymConversationId, id)[0]!.pluginDetails;
    expect(pending.request.fields[0].value).toBe("Make lunch longer.");
    const text = 'Default "lunch" to 60 minutes.\nLeave other events alone.';
    await resolvePluginInteraction(id, gymConversationId, text);
    const decision = getMessages(gymConversationId).at(-1)!;
    expect(decision.content).toMatchObject([
      { type: "tool_result", tool_use_id: id },
    ]);
    const path = join(lessons, `${id}.json`);
    const saved = readFileSync(path, "utf8");
    expect(JSON.parse(saved)).toEqual({
      id,
      createdAt: expect.any(String),
      conversationId: gymConversationId,
      messageId: decision.id,
      feedback: { type: "tell", text },
    });

    // Simulate losing the callback acknowledgement after writing the lesson.
    await dispatchInteractionResponse(
      id,
      gymConversationId,
      pending,
      "Different wording",
    );
    expect(readFileSync(path, "utf8")).toBe(saved);
    expect(readdirSync(lessons)).toEqual([`${id}.json`]);
  }, 30000);

  test("Gym rejects blank proposals and invalid callback IDs", () => {
    const env = { ...buildBashEnv(), __CONVERSATION_ID: gymConversationId };
    const invalid = spawnSync(
      "gym",
      ["lessons", "propose", "--feedback", "  "],
      {
        env,
      },
    );
    expect(invalid.status).toBe(1);
    expect(invalid.stderr.toString()).toContain("Feedback");
    const callback = spawnSync("gym", ["lessons", "accept"], {
      env,
      input: JSON.stringify({
        requestId: "../outside",
        messageId: crypto.randomUUID(),
        conversationId: gymConversationId,
        accepted: true,
        values: { feedback: "Invalid request" },
      }),
    });
    expect(callback.status).toBe(1);
    expect(callback.stderr.toString()).toContain("Invalid lesson acceptance");
    expect(existsSync(join(gymDir, "data", "outside.json"))).toBe(false);
  });
});
