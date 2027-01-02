import { z } from "zod";

import { decide, elephant } from "./decision.js";

const phrase = z.string().trim().min(1);
const criterion = {
  description: phrase,
  points: z.int().positive(),
};

const checkSchema = z.discriminatedUnion("check", [
  z.strictObject({ ...criterion, check: z.literal("decision") }),
  z.strictObject({
    ...criterion,
    check: z.literal("capitalization"),
    word: phrase.regex(/^\p{L}+$/u),
  }),
  z.strictObject({ ...criterion, check: z.literal("oneClosingQuestion") }),
  z.strictObject({
    ...criterion,
    check: z.literal("maxWords"),
    limit: z.int().positive(),
  }),
  z.strictObject({ ...criterion, check: z.literal("textBeforeTools") }),
]);

export const rubricSchema = z.strictObject({
  version: z.int().positive(),
  criteria: z
    .array(checkSchema)
    .refine(
      (checks) => checks.reduce((sum, check) => sum + check.points, 0) === 100,
      "Rubric points must total 100",
    ),
});
type Rubric = z.infer<typeof rubricSchema>;

const eventSchema = z.object({
  message: z.object({
    type: z.string(),
    messageId: z.string().optional(),
    text: z.string().optional(),
    source: z.string().optional(),
  }),
});

export async function gradeReply(
  rubric: Rubric,
  reply: string,
  events: unknown[],
  judge = decide,
) {
  const messages = events.map((event) => eventSchema.parse(event).message);
  const end = messages.at(-1);
  if (
    end?.type !== "message_complete" ||
    end.source === "aux" ||
    !end.messageId
  )
    throw new Error("Missing reply completion");
  const deltas = messages.map((m) =>
    m.type === "assistant_text_delta" && m.messageId === end.messageId
      ? (m.text ?? "")
      : "",
  );
  const firstText = deltas.findIndex((chunk) => chunk.trim());
  if (firstText === -1 || deltas.join("").trim() !== reply.trim())
    throw new Error("Text events do not match the reply");
  const firstTool = messages.findIndex(
    (m) => m.type === "tool_use_start" && m.source !== "aux",
  );

  const text = reply.trim();
  const wordCount = text.split(/\s+/).length;
  const questions: Record<string, string> = {};
  rubric.criteria.forEach((criterion, index) => {
    if (criterion.check === "decision")
      questions[`q${index}`] = criterion.description;
  });
  const answers = Object.keys(questions).length
    ? await judge(text, questions)
    : {};
  function passes(
    criterion: Exclude<Rubric["criteria"][number], { check: "decision" }>,
  ) {
    switch (criterion.check) {
      case "capitalization": {
        const mentions = text
          .match(/\p{L}+/gu)
          ?.filter(
            (word) => word.toLowerCase() === criterion.word.toLowerCase(),
          );
        return (
          !!mentions?.length &&
          mentions.every((word) => word === criterion.word)
        );
      }
      case "oneClosingQuestion":
        return /^[^?]+[.!,:;—\n-]\s*\p{L}[^?]*\?$/u.test(text);
      case "maxWords":
        return wordCount <= criterion.limit;
      case "textBeforeTools":
        return firstTool === -1 || firstText < firstTool;
    }
  }
  const checks = rubric.criteria.map((criterion, index) => {
    if (criterion.check === "decision") {
      const probability = answers[`q${index}`].noul;
      return {
        ...criterion,
        model: elephant,
        probability,
        passed: probability >= 0.5,
      };
    }
    return { ...criterion, passed: passes(criterion) };
  });
  const score = checks.reduce(
    (sum, check) => sum + (check.passed ? check.points : 0),
    0,
  );
  return {
    version: rubric.version,
    score,
    checks,
    wordCount,
    firstText,
    firstTool: firstTool === -1 ? null : firstTool,
  };
}
