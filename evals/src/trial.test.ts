import { expect, test } from "bun:test";
import { readReply } from "./trial.js";

async function* events(...messages: object[]) {
  for (const message of messages) yield JSON.stringify({ message });
}

const echo = { type: "user_message_echo", messageId: "guardian" };
const delta = { type: "assistant_text_delta", messageId: "answer", text: "Hi" };
const complete = { type: "message_complete", messageId: "answer" };

test("only returns the main reply following this Guardian message", async () => {
  const stream = events(
    { ...echo, messageId: "older" },
    delta,
    complete,
    echo,
    delta,
    { ...delta, messageId: "notification", text: "unrelated" },
    { ...complete, messageId: "notification", source: "aux" },
    { ...delta, text: " there" },
    complete,
  );
  expect(await readReply(stream, "guardian")).toBe("Hi there");
});

test("incomplete and empty replies are not completed trials", async () => {
  await expect(readReply(events(echo, delta), "guardian")).rejects.toThrow(
    "stream ended",
  );
  await expect(readReply(events(echo, complete), "guardian")).rejects.toThrow(
    "without a text reply",
  );
  await expect(
    readReply(events(echo, { type: "error", message: "offline" }), "guardian"),
  ).rejects.toThrow("offline");
});
