import { parseArgs } from "node:util";
import { z } from "zod";

import { saveLesson } from "./lesson.js";

const help = `Usage: gym <command>

Help your Cadet learn from Guardian feedback.

Commands:
  lessons    Propose a correction for the Guardian to review

Run gym lessons --help for guidance on when to propose a lesson.`;

const lessonsHelp = `Usage: gym lessons <command>

Fix the immediate mistake without waiting for a lesson decision.
Propose a lesson when the Guardian wants a correction applied in future.
For a one-time change like “Make today's lunch an hour,” just make the change.
If the scope is unclear, ask whether it should apply in future.

Commands:
  propose    Let the Guardian edit, save or dismiss a correction

Run gym lessons propose --help for usage and an example.`;

const proposeHelp = `Usage: gym lessons propose --feedback <text>

  --feedback <text>    Required. Use 1–4096 characters in one shell-quoted argument.
                       Keep the Guardian's wording and exceptions. Omit unrelated details.

Example:
  gym lessons propose --feedback 'Default lunch to 60 minutes unless I specify a duration.'

The command returns a request ID. Only the Guardian can decide whether to save
the lesson. Never run the acceptance callback yourself. A request ID does not
mean the lesson was saved or model weights changed.`;

const feedback = z.string().regex(/\S/).max(4096);
const acceptance = z.object({
  accepted: z.literal(true),
  requestId: z.uuid(),
  messageId: z.uuid(),
  conversationId: z
    .string()
    .regex(/\S/)
    .refine((id) => id === process.env.__CONVERSATION_ID),
  values: z.object({ feedback }),
});

async function main() {
  const [group, action, ...args] = process.argv.slice(2);
  if (!group || group === "--help") {
    console.log(help);
    return;
  }
  if (group !== "lessons") throw new Error(help);
  if (!action || action === "--help") {
    console.log(lessonsHelp);
    return;
  }

  if (action === "accept" && args.length === 0) {
    const result = acceptance.safeParse(await Bun.stdin.json());
    if (!result.success) throw new Error("Invalid lesson acceptance");
    const { requestId, messageId, conversationId, values } = result.data;
    saveLesson({
      id: requestId,
      createdAt: new Date().toISOString(),
      conversationId,
      messageId,
      feedback: { type: "tell", text: values.feedback },
    });
    return;
  }
  if (action !== "propose") throw new Error(lessonsHelp);
  const { values } = parseArgs({
    args,
    options: { help: { type: "boolean" }, feedback: { type: "string" } },
  });
  if (values.help) {
    console.log(proposeHelp);
    return;
  }
  const draft = feedback.safeParse(values.feedback?.trim());
  if (!draft.success) throw new Error(proposeHelp);

  const { requestInteraction } = await import("@mycadet/plugin-api");
  const result = await requestInteraction({
    title: "Save this correction as a lesson?",
    fields: [{ type: "textarea", name: "feedback", value: draft.data }],
    accept: { label: "Save lesson", command: ["gym", "lessons", "accept"] },
    dismiss: { label: "Dismiss" },
  });
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
