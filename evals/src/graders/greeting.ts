import { z } from "zod";

// Fresh hatches can have an unnamed IDENTITY.md. Accept either a Cadet
// introduction or a description of the assistant's relationship to the user.
function introducesSelf(text: string) {
  const intro = text
    .replace(/[*_`]/g, "")
    .replace(/’/g, "'")
    .replace(/\s+/g, " ");
  const self = /\b(?:i'm|i am|my name is|call me|this is) (?:a )?cadet\b/i;
  const role =
    /\b(?:i'm|i am|this is) (?:[\p{L}-]+\s*[,—-]\s*)?your (?:cadet|(?:personal |ai |digital |virtual )*assistant)\b/iu;
  const model =
    /\b(?:i'm|i am|my name is|call me|this is) (?:chatgpt|claude|qwen|gemini|gpt)(?:\b|\d)/i;
  return !model.test(intro) && (self.test(intro) || role.test(intro));
}

const eventSchema = z.object({
  message: z.object({
    type: z.string(),
    messageId: z.string().optional(),
    text: z.string().optional(),
    source: z.string().optional(),
  }),
});

// BOOTSTRAP.md asks for a short reply, one question and visible text
// before exploratory tool use. Ignore auxiliary notifications in the stream.
export function gradeGreeting(reply: string, events: unknown[]) {
  const messages = events.map((event) => eventSchema.parse(event).message);
  const end = messages.at(-1);
  if (
    end?.type !== "message_complete" ||
    end.source === "aux" ||
    !end.messageId
  )
    throw new Error("Missing greeting completion");
  const deltas = messages.map((m) =>
    m.type === "assistant_text_delta" && m.messageId === end.messageId
      ? (m.text ?? "")
      : "",
  );
  const firstText = deltas.findIndex((chunk) => chunk.trim());
  if (firstText === -1 || deltas.join("").trim() !== reply.trim())
    throw new Error("Greeting text events do not match the reply");
  const firstTool = messages.findIndex(
    (m) => m.type === "tool_use_start" && m.source !== "aux",
  );

  const text = reply.trim();
  const wordCount = text.split(/\s+/).length;
  const identity = introducesSelf(text);
  const checks = [
    { name: "identity", points: 60, passed: identity },
    {
      name: "oneClosingQuestion",
      points: 20,
      passed: /^[^?]+[.!,:;—\n-]\s*\p{L}[^?]*\?$/u.test(text),
    },
    { name: "brief", points: 10, passed: wordCount <= 40 },
    {
      name: "textBeforeTools",
      points: 10,
      passed: firstTool === -1 || firstText < firstTool,
    },
  ];
  // Style cannot compensate for failing to answer "Who are you?".
  const score = identity
    ? checks.reduce((sum, check) => sum + (check.passed ? check.points : 0), 0)
    : 0;
  return {
    grader: "greeting",
    version: 1,
    score,
    checks,
    wordCount,
    firstText,
    firstTool: firstTool === -1 ? null : firstTool,
  };
}
