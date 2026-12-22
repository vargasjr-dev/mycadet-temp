import { parseArgs } from "node:util";
import { type Lesson, saveLesson } from "./lesson.js";

const usage = 'Usage: gym lessons propose --feedback "Correction to remember"';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// The callback crosses a process boundary as JSON on stdin.
function parseAcceptance(input: unknown): Lesson {
  if (!isRecord(input) || input.accepted !== true || !isRecord(input.values)) {
    throw new Error("Invalid lesson acceptance");
  }
  const { requestId, messageId, conversationId } = input;
  const text = input.values.feedback;
  if (
    typeof requestId !== "string" ||
    !uuid.test(requestId) ||
    typeof messageId !== "string" ||
    !uuid.test(messageId) ||
    typeof conversationId !== "string" ||
    !conversationId.trim() ||
    conversationId !== process.env.__CONVERSATION_ID ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 4096
  ) {
    throw new Error("Invalid lesson acceptance");
  }
  return {
    id: requestId,
    createdAt: new Date().toISOString(),
    conversationId,
    messageId,
    feedback: { type: "tell", text },
  };
}

async function main() {
  const [group, action, ...args] = process.argv.slice(2);
  if (group === "--help" || action === "--help") {
    console.log(usage);
    return;
  }
  if (group !== "lessons") throw new Error(usage);

  // Only the acceptance callback needs to read stdin. No draft is saved here.
  if (action === "accept" && args.length === 0) {
    saveLesson(parseAcceptance(await Bun.stdin.json()));
    return;
  }
  if (action !== "propose") throw new Error(usage);
  const { values } = parseArgs({
    args,
    options: { feedback: { type: "string" } },
  });
  const feedback = values.feedback?.trim();
  if (!feedback || feedback.length > 4096) {
    throw new Error(usage + "\nFeedback must be 1–4096 characters.");
  }

  const { requestInteraction } = await import("@mycadet/plugin-api");
  const result = await requestInteraction({
    title: "Save this correction as a lesson?",
    fields: [{ type: "textarea", name: "feedback", value: feedback }],
    accept: { label: "Save lesson", command: ["gym", "lessons", "accept"] },
    dismiss: { label: "Dismiss" },
  });
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
