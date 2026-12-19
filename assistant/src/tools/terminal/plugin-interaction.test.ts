import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, expect, test } from "bun:test";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import { requestInteraction } from "../../plugin-api/request-interaction.js";
import { ensurePluginApiShim } from "../../plugins/ensure-plugin-api-shim.js";
import { listPendingIndex } from "../../runtime/pending-index.js";
import {
  clear,
  getByConversation,
} from "../../runtime/pending-interactions.js";
import { resolvePendingQuestion } from "../../runtime/question-resolution.js";
import { getWorkspaceDir } from "../../util/layout.js";
import { openPluginInteraction } from "./plugin-interaction.js";
import { shellTool } from "./shell.js";

const context = {
  conversationId: "interaction-test",
  toolUseId: "tool-1",
  workingDir: getWorkspaceDir(),
  trustClass: "guardian",
  supportsDynamicUi: true,
  isInteractive: true,
} as const;

beforeAll(async () => {
  setConfig("timeouts", { questionResponseTimeoutSec: 20 });
  await ensurePluginApiShim();
  const dir = join(getWorkspaceDir(), "plugins", "demo");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"demo","type":"module"}');
  writeFileSync(
    join(dir, "bin", "demo-interaction"),
    `#!${process.execPath}
import { requestInteraction } from "@mycadet/plugin-api";
const result = await requestInteraction({
  title: "Save this?", fields: [{type: "textarea", name: "feedback", value: "Original"}],
  accept: {label:"Save"}, dismiss: {label:"Dismiss"}
});
console.log(JSON.stringify(result));
`,
    { mode: 0o755 },
  );
});
afterEach(() => clear());

async function launch() {
  const controller = new AbortController();
  const finished = shellTool.execute(
    { command: "demo-interaction" },
    { ...context, signal: controller.signal },
  );
  for (let i = 0; i < 100; i++) {
    const pending = getByConversation(context.conversationId)[0];
    if (pending) {
      return { pending, finished, controller };
    }
    await Promise.race([
      Bun.sleep(40),
      finished.then((result) => {
        throw new Error(result.content);
      }),
    ]);
  }
  controller.abort();
  throw new Error("Missing interaction");
}

test("a plugin executable gets the edited value only after explicit acceptance", async () => {
  const { pending, finished, controller } = await launch();
  try {
    expect(pending.toolUseId).toBe("tool-1");
    expect(pending.questionDetails?.entries[0].initialValue).toBe("Original");
    const cli = execFileSync(
      process.execPath,
      [
        resolve(import.meta.dir, "../../cli.ts"),
        "pending",
        "list",
        "--kind",
        "question",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(cli)).toEqual([
      {
        conversationId: context.conversationId,
        kind: "question",
        requestId: pending.requestId,
      },
    ]);
    expect(
      resolvePendingQuestion(pending.requestId, {
        kind: "submit",
        submissions: [
          { questionId: "q1", kind: "free_text", text: "Edited" },
          { questionId: "q2", kind: "option", optionId: "accept" },
        ],
      }).status,
    ).toBe("resolved");
    expect(
      resolvePendingQuestion(pending.requestId, { kind: "close" }).status,
    ).toBe("not_found");
    expect((await finished).content).toContain('"feedback":"Edited"');
    expect(listPendingIndex()).toEqual([]);
  } finally {
    controller.abort();
  }
});

test("dismissal discards the draft", async () => {
  const { pending, finished } = await launch();
  resolvePendingQuestion(pending.requestId, {
    kind: "submit",
    submissions: [
      { questionId: "q1", kind: "skip" },
      { questionId: "q2", kind: "option", optionId: "dismiss" },
    ],
  });
  const result = await finished;
  expect(result.content).toContain('"accepted":false');
  expect(result.content).not.toContain("Original");
});

test("a normal chat reply cannot accept the proposed edit", async () => {
  const { pending, finished } = await launch();
  resolvePendingQuestion(pending.requestId, {
    kind: "chat_reply",
    text: "yes",
  });
  expect((await finished).content).toContain('"accepted":false');
});

test("aborting the turn releases both the prompt and its index entry", async () => {
  const { controller, finished } = await launch();
  controller.abort();
  await finished;
  expect(getByConversation(context.conversationId)).toEqual([]);
  expect(listPendingIndex()).toEqual([]);
});

test("non-guardian calls cannot start a prompt", () => {
  const env = {};
  openPluginInteraction({ ...context, trustClass: "unknown" }, env, 500)();
  expect(env).toEqual({});
});

test("rejects invalid action labels before opening a request", async () => {
  await expect(
    requestInteraction({
      title: "Example",
      fields: [{ type: "textarea", name: "feedback", value: "test" }],
      accept: { label: "OK" },
      dismiss: { label: "OK" },
    }),
  ).rejects.toThrow("distinct");
});

test("an expired prompt returns no edited values", async () => {
  setConfig("timeouts", { questionResponseTimeoutSec: 0.3 });
  try {
    const { finished } = await launch();
    expect((await finished).content).toContain('"accepted":false');
    expect(listPendingIndex()).toEqual([]);
  } finally {
    setConfig("timeouts", { questionResponseTimeoutSec: 20 });
  }
});
