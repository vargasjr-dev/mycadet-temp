import { expect, test } from "bun:test";

import { createMockProvider } from "../__tests__/helpers/mock-provider.js";
import { Conversation } from "./conversation.js";
import { runPostExecutionSideEffects } from "./tool-side-effects.js";

test("DoorDash progress advances even when the conversation sink fails", async () => {
  const events: string[] = [];
  const ctx = new Conversation(
    "tool-side-effect-test",
    createMockProvider([]).provider,
    "",
    (event) => {
      events.push(event.type);
      throw new Error("progress subscriber unavailable");
    },
    process.cwd(),
  );
  await expect(
    runPostExecutionSideEffects(
      "bash",
      { command: "doordash search pizza" },
      { content: "{}", isError: false },
      { ctx },
    ),
  ).resolves.toBeUndefined();
  expect(events).toEqual(["ui_surface_show", "ui_surface_update"]);
  expect(ctx.surfaceState.get("doordash-progress")?.data).toMatchObject({
    templateData: {
      steps: expect.arrayContaining([
        { label: "Search restaurants", status: "completed" },
        { label: "Browse menu", status: "waiting" },
      ]),
    },
  });
});
