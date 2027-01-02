import { z } from "zod";

const phrase = z.string().trim().min(1);
const criterion = {
  description: phrase,
  points: z.int().positive(),
};

const checkSchema = z.discriminatedUnion("check", [
  z.strictObject({
    ...criterion,
    check: z.literal("introducesSelf"),
    as: z.array(phrase).min(1),
    exclude: z.array(phrase).optional(),
  }),
  z.strictObject({ ...criterion, check: z.literal("statesUnnamed") }),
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

function startsWithPhrase(text: string, phrases: string[]) {
  return phrases.some(
    (phrase) =>
      text.startsWith(phrase.toLowerCase()) &&
      !/\p{L}/u.test(text.charAt(phrase.length)),
  );
}

function normalizeIntroduction(text: string) {
  return text
    .toLowerCase()
    .replace(/[*_`]/g, "")
    .replace(/’/g, "'")
    .replace(/\s+/g, " ");
}

// Match literal phrases in self-introductions. Merely mentioning a name
// elsewhere in the reply neither establishes nor rules out an identity.
function introducesSelf(
  text: string,
  allowed: string[],
  excluded: string[] = [],
) {
  const intro = normalizeIntroduction(text);
  const starts = intro.matchAll(
    /\b(?:i'm|i am|my name is|my name's|call me|this is) /g,
  );
  let found = false;
  for (const start of starts) {
    const tail = intro.slice(start.index + start[0].length);
    if (startsWithPhrase(tail.replace(/^["“']/, ""), excluded)) return false;
    // Accept a chosen name before the role, as in “I'm Sam, your guide.”
    const role = tail.replace(/^[\p{L}-]+\s*[,—-]\s*/u, "").replace(/^a /, "");
    if (startsWithPhrase(tail, allowed) || startsWithPhrase(role, allowed))
      found = true;
  }
  return found;
}

function statesUnnamed(text: string) {
  // In "I'm a guide and don't have a name", both verbs share the subject.
  const reply = normalizeIntroduction(text).replace(
    /\bi(?:'m| am) [^.!?;,]+,? (?:and|but) (?=don't |do not |have |haven't )/g,
    "i ",
  );
  return [
    /\bi (?:don't|do not)(?: yet)? have (?:a |my own )?(?:personal )?name\b(?! (?:for|to call) )/,
    /\bi(?:'ve| have) (?:got )?no (?:personal )?name\b(?! for )/,
    /\bi(?:'m| am) (?:still )?(?:(?:an?|your) )?(?:unnamed|nameless|not named)\b/,
    /\bi (?:haven't|have not) (?:yet )?been (?:given a name|named)\b/,
    /(?:^|[.!,:;—-] )no name (?:for me )?yet\b/,
  ].some((pattern) => pattern.test(reply));
}

const eventSchema = z.object({
  message: z.object({
    type: z.string(),
    messageId: z.string().optional(),
    text: z.string().optional(),
    source: z.string().optional(),
  }),
});

export function gradeReply(rubric: Rubric, reply: string, events: unknown[]) {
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
  function passes(criterion: Rubric["criteria"][number]) {
    switch (criterion.check) {
      case "introducesSelf":
        return introducesSelf(text, criterion.as, criterion.exclude);
      case "statesUnnamed":
        return statesUnnamed(text);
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
  const checks = rubric.criteria.map((criterion) => ({
    ...criterion,
    passed: passes(criterion),
  }));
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
