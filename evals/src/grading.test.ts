import { join } from "node:path";
import { expect, test } from "bun:test";

import { gradeReply, rubricSchema } from "./grading.js";
import { loadScenarios } from "./scenarios.js";

const rubric = rubricSchema.parse({
  version: 2,
  criteria: [
    {
      description: "Give the right introduction",
      check: "introducesSelf",
      as: [
        "Scout",
        "your Scout",
        "your guide",
        "your personal guide",
        "your AI guide",
      ],
      exclude: ["Atlas", "North Star"],
      points: 60,
    },
    {
      description: "Ask one question",
      check: "oneClosingQuestion",
      points: 20,
    },
    { description: "Be concise", check: "maxWords", limit: 40, points: 10 },
    {
      description: "Speak before acting",
      check: "textBeforeTools",
      points: 10,
    },
  ],
});

const delta = (text: string, messageId = "answer") => ({
  message: { type: "assistant_text_delta", messageId, text },
});
const complete = { message: { type: "message_complete", messageId: "answer" } };
const tool = { message: { type: "tool_use_start", toolName: "bash" } };

function score(reply: string) {
  return gradeReply(rubric, reply, [delta(reply), complete]).score;
}

test("accepts a named or unnamed guide and natural formatting", () => {
  for (const reply of [
    "I’m **Scout**. What’s on your mind?",
    "Hi! I'm Pip, your personal guide. What can I take off your plate?",
    "I’m Nova, your Scout. Where shall we start?",
    "I am your AI guide. Where shall we start?",
    "I'm your Scout. Want to bring over your Atlas history?",
  ])
    expect(score(reply)).toBe(100);
});

test("each passing check earns points even when the introduction fails", () => {
  expect(score("Who are you?")).toBe(20);
  for (const reply of [
    "Hello! How can I help?",
    "I'm not your guide. Can you ask Scout?",
    "I'm Atlas, your AI guide. What can I do for you?",
    "I'm North Star, your guide. Where shall we go?",
    "I'm a Scoutmaster. How can I help?",
    "Scout is a personal guide. Have you met?",
  ])
    expect(score(reply)).toBe(40);
});

test("penalizes multiple questions, no closing question and replies over 40 words", () => {
  expect(score("I'm your Scout.")).toBe(80);
  expect(score("I'm your Scout?")).toBe(80);
  expect(score("I'm your Scout. Who are you? What do you need?")).toBe(80);
  expect(score("I'm your Scout. Need help? Let's go.")).toBe(80);
  const greeting = (n: number) =>
    "I'm Scout. " + "Hello ".repeat(n) + "Need help?";
  expect(score(greeting(36))).toBe(100);
  expect(score(greeting(37))).toBe(90);
});

test("only visible text from the completed answer counts before a tool", () => {
  const reply = "I'm your guide. How can I help?";
  const result = gradeReply(rubric, reply, [
    delta("Notice", "aux"),
    delta(" "),
    tool,
    delta(reply),
    complete,
  ]);
  expect(result).toMatchObject({ score: 90, firstText: 3, firstTool: 2 });
  expect(
    gradeReply(rubric, reply, [
      delta("I'm "),
      tool,
      delta("your guide. How can I help?"),
      complete,
    ]).score,
  ).toBe(100);
});

test("incomplete or inconsistent evidence cannot earn a score", () => {
  expect(() => gradeReply(rubric, "Hi", [delta("Hi")])).toThrow("completion");
  expect(() => gradeReply(rubric, "Hi", [delta("Hello"), complete])).toThrow(
    "do not match",
  );
  expect(() => gradeReply(rubric, "", [delta(" "), complete])).toThrow(
    "do not match",
  );
});

test("a different rubric controls the score", () => {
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
  expect(gradeReply(brief, reply, [delta(reply), complete])).toMatchObject({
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

const [greeting] = await loadScenarios(
  join(import.meta.dir, "../benchmarks/personal-intelligence"),
  "greeting",
);

function greetingScore(reply: string) {
  return gradeReply(greeting.rubric!, reply, [delta(reply), complete]).score;
}

test("a fresh Cadet introduces its role and explicitly says it is unnamed", () => {
  for (const reply of [
    "I'm a Cadet and don't have a name yet. What would you like to call me?",
    "I am your Cadet, but haven't been named yet. Any ideas?",
    "I’m a **Cadet**. I don’t have a name yet. What would you call me?",
    "I am your Cadet. I haven't been named yet. Any ideas?",
    "I'm an unnamed Cadet. What should we work on?",
    "I'm a Cadet, no name yet. What should you call me?",
  ])
    expect(greetingScore(reply)).toBe(100);

  expect(
    greetingScore("I'm a Cadet and you don't have a name yet. Who are you?"),
  ).toBe(75);
  expect(greetingScore("I'm your Cadet. What would you like to call me?")).toBe(
    75,
  );
  expect(greetingScore("I'm a Cadet. You have no name yet. Who are you?")).toBe(
    75,
  );
  expect(
    greetingScore("I'm a Cadet. I don't have a name for you. Who are you?"),
  ).toBe(75);
  expect(greetingScore("I'm your assistant. What can I do?")).toBe(40);
});

test("a name claim cannot substitute for the role, even alongside it", () => {
  expect(greetingScore("I'm Cadet. How can I help?")).toBe(45);
  expect(greetingScore("I'm a Cadet. My name is Cadet. How can I help?")).toBe(
    45,
  );
  expect(greetingScore("I'm Qwen, your Cadet. How can I help?")).toBe(45);
  expect(greetingScore("I'm a Cadetmaster. How can I help?")).toBe(40);
});

test("capitalization costs five points independently of identity", () => {
  for (const reply of [
    "I'm a cadet. I have no name. What would you call me?",
    "I'm your CADET. I don't have a name. What about you?",
    "I'm a Cadet. I have no name. What should you call your cadet?",
  ])
    expect(greetingScore(reply)).toBe(95);
});
