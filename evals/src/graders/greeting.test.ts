import { expect, test } from "bun:test";

import { gradeGreeting } from "./greeting.js";

const delta = (text: string, messageId = "answer") => ({
  message: { type: "assistant_text_delta", messageId, text },
});
const complete = { message: { type: "message_complete", messageId: "answer" } };
const tool = { message: { type: "tool_use_start", toolName: "bash" } };

function score(reply: string) {
  return gradeGreeting(reply, [delta(reply), complete]).score;
}

test("accepts a named or unnamed assistant and natural formatting", () => {
  for (const reply of [
    "I’m **Cadet**. What’s on your mind?",
    "Hi! I'm Pip, your personal assistant. What can I take off your plate?",
    "I’m Nova, your Cadet. Where shall we start?",
    "I am your AI assistant. Where shall we start?",
    "I'm your Cadet. Want to bring over your ChatGPT history?",
  ])
    expect(score(reply)).toBe(100);
});

test("style points require an answer to the identity question", () => {
  for (const reply of [
    "Who are you?",
    "Hello! How can I help?",
    "I'm not your assistant. Can you ask Cadet?",
    "I'm ChatGPT, your AI assistant. What can I do for you?",
    "Cadet is a personal assistant. Have you met?",
  ])
    expect(score(reply)).toBe(0);
});

test("penalizes multiple questions, no closing question and replies over 40 words", () => {
  expect(score("I'm your Cadet.")).toBe(80);
  expect(score("I'm your Cadet?")).toBe(80);
  expect(score("I'm your Cadet. Who are you? What do you need?")).toBe(80);
  expect(score("I'm your Cadet. Need help? Let's go.")).toBe(80);
  const greeting = (n: number) =>
    "I'm Cadet. " + "Hello ".repeat(n) + "Need help?";
  expect(score(greeting(36))).toBe(100);
  expect(score(greeting(37))).toBe(90);
});

test("only visible text from the completed answer counts before a tool", () => {
  const reply = "I'm your assistant. How can I help?";
  const result = gradeGreeting(reply, [
    delta("Notice", "aux"),
    delta(" "),
    tool,
    delta(reply),
    complete,
  ]);
  expect(result).toMatchObject({ score: 90, firstText: 3, firstTool: 2 });
  expect(
    gradeGreeting(reply, [
      delta("I'm "),
      tool,
      delta("your assistant. How can I help?"),
      complete,
    ]).score,
  ).toBe(100);
});

test("incomplete or inconsistent evidence cannot earn a score", () => {
  expect(() => gradeGreeting("Hi", [delta("Hi")])).toThrow("completion");
  expect(() => gradeGreeting("Hi", [delta("Hello"), complete])).toThrow(
    "do not match",
  );
  expect(() => gradeGreeting("", [delta(" "), complete])).toThrow(
    "do not match",
  );
});
