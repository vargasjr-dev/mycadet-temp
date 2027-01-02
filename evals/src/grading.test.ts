import { join } from "node:path";
import { expect, test } from "bun:test";

import { gradeReply, rubricSchema } from "./grading.js";
import { loadScenarios } from "./scenarios.js";

const [greeting] = await loadScenarios(
  join(import.meta.dir, "../benchmarks/personal-intelligence"),
  "greeting",
);
const rubric = greeting.rubric!;
const delta = (text: string, messageId = "answer") => ({
  message: { type: "assistant_text_delta", messageId, text },
});
const complete = { message: { type: "message_complete", messageId: "answer" } };
const tool = { message: { type: "tool_use_start", toolName: "bash" } };

const yes = { type: "noul" as const, noul: 0.98 };
const judge = async () => ({ q0: yes, q1: yes });

test("asks both semantic questions together and scores them independently", async () => {
  const reply = "I'm a Cadet. How can I help?";
  const grade = await gradeReply(
    rubric,
    reply,
    [delta(reply), complete],
    async (text, questions) => {
      expect(text).toBe(reply);
      expect(questions).toEqual({
        q0: rubric.criteria[0].description,
        q1: rubric.criteria[1].description,
      });
      return { q0: { ...yes, noul: 0.5 }, q1: { ...yes, noul: 0.01 } };
    },
  );
  expect(grade.score).toBe(75);
  expect(grade.checks[1]).toMatchObject({ passed: false, probability: 0.01 });
});

test("failed decisions do not forfeit mechanical points", async () => {
  const reply = "I'm Cadet. What can I do?";
  const no = { ...yes, noul: 0.02 };
  const grade = await gradeReply(
    rubric,
    reply,
    [delta(reply), complete],
    async () => ({ q0: no, q1: no }),
  );
  expect(grade.score).toBe(45);
});

test("capitalization, question count and length remain deterministic", async () => {
  const score = async (reply: string) =>
    (await gradeReply(rubric, reply, [delta(reply), complete], judge)).score;
  expect(
    await score("I'm a Cadet. I have no name yet. What would you call me?"),
  ).toBe(100);
  for (const reply of [
    "Hi. Who are you?",
    "I'm a cadet. Who are you?",
    "I'm a Cadet. What should you call your CADET?",
  ])
    expect(await score(reply)).toBe(95);
  for (const reply of [
    "I'm a Cadet.",
    "I'm a Cadet?",
    "I'm a Cadet. Who are you? What do you need?",
    "I'm a Cadet. Need help? Let's go.",
  ])
    expect(await score(reply)).toBe(80);
  const greeting = (n: number) =>
    "I'm a Cadet. " + "Hello ".repeat(n) + "Need help?";
  expect(await score(greeting(35))).toBe(100);
  expect(await score(greeting(36))).toBe(90);
});

test("only visible text from the completed answer counts before a tool", async () => {
  const reply = "I'm a Cadet. How can I help?";
  const result = await gradeReply(
    rubric,
    reply,
    [delta("Notice", "aux"), delta(" "), tool, delta(reply), complete],
    judge,
  );
  expect(result).toMatchObject({ score: 90, firstText: 3, firstTool: 2 });
  expect(
    (
      await gradeReply(
        rubric,
        reply,
        [delta("I'm "), tool, delta("a Cadet. How can I help?"), complete],
        judge,
      )
    ).score,
  ).toBe(100);
});

test("invalid evidence is rejected before calling the judge", async () => {
  const fail = async () => {
    throw new Error("unexpected judge call");
  };
  await expect(gradeReply(rubric, "Hi", [delta("Hi")], fail)).rejects.toThrow(
    "completion",
  );
  await expect(
    gradeReply(rubric, "Hi", [delta("Hello"), complete], fail),
  ).rejects.toThrow("do not match");
  await expect(
    gradeReply(rubric, "", [delta(" "), complete], fail),
  ).rejects.toThrow("do not match");
});
test("a deterministic rubric needs no judge", async () => {
  const brief = rubricSchema.parse({
    version: 3,
    criteria: [
      {
        description: "Answer in two words",
        check: "maxWords",
        limit: 2,
        points: 75,
      },
      {
        description: "Invite a response",
        check: "oneClosingQuestion",
        points: 25,
      },
    ],
  });
  const reply = "Done today.";
  expect(
    await gradeReply(brief, reply, [delta(reply), complete]),
  ).toMatchObject({
    version: 3,
    score: 75,
    checks: [
      { description: "Answer in two words", passed: true },
      { description: "Invite a response", passed: false },
    ],
  });
});

test("invalid weights, unknown checks and missing limits fail validation", () => {
  const rule = {
    description: "Brief",
    check: "maxWords",
    limit: 2,
    points: 100,
  };
  for (const bad of [
    { ...rule, points: 70 },
    { ...rule, check: "unknown" },
    { ...rule, limit: undefined },
  ]) {
    expect(
      rubricSchema.safeParse({ version: 1, criteria: [bad] }).success,
    ).toBe(false);
  }
});
