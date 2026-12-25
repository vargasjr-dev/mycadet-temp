import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { readReply, verifyHistory, runTrial } from "./trial.js";

async function* events(...messages: object[]) {
  for (const message of messages)
    yield JSON.stringify({ conversationId: "trial", message });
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
  const evidence = { events: [] };
  expect(await readReply(stream, "guardian", evidence)).toBe("Hi there");
  expect(evidence.events).toHaveLength(6);
  expect(evidence.events[0]).toMatchObject({ message: echo });
});

test("incomplete and empty replies are not completed trials", async () => {
  await expect(
    readReply(events(echo, delta), "guardian", { events: [] }),
  ).rejects.toThrow("stream ended");
  await expect(
    readReply(events(echo, complete), "guardian", { events: [] }),
  ).rejects.toThrow("without a text reply");
  await expect(
    readReply(events(echo, { type: "error", message: "offline" }), "guardian", {
      events: [],
    }),
  ).rejects.toThrow("offline");
});

test("a filtered stream can skip sequence numbers and unrelated conversations", async () => {
  async function* stream() {
    yield JSON.stringify({ conversationId: "trial", seq: 1, message: echo });
    yield JSON.stringify({
      conversationId: "other",
      seq: 2,
      message: complete,
    });
    yield JSON.stringify({ conversationId: "trial", seq: 3, message: delta });
    yield JSON.stringify({
      conversationId: "trial",
      seq: 4,
      message: complete,
    });
  }
  const evidence = { events: [] };
  expect(await readReply(stream(), "guardian", evidence)).toBe("Hi");
  expect(evidence.events).toHaveLength(3);
});

test("history must contain the same conversation and completed answer", () => {
  const history = {
    id: "trial",
    messages: [
      { role: "user" },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ],
  };
  verifyHistory(history, "trial", "Hi");
  expect(() => verifyHistory(history, "other", "Hi")).toThrow("Missing");
  expect(() => verifyHistory(history, "trial", "Hello")).toThrow(
    "does not match",
  );
});

test("setup failures release resources and leave an invalid trial record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "records-"));
  let cleaned = false;
  try {
    await expect(
      runTrial(
        { id: "example", prompt: "Hello" },
        {
          id: "offline",
          model: "example",
          async setup(cleanup) {
            cleanup.defer(() => {
              cleaned = true;
            });
            throw new Error("offline");
          },
        },
        directory,
      ),
    ).rejects.toThrow("offline");
    expect(cleaned).toBe(true);
    expect(
      JSON.parse(await readFile(join(directory, "example.json"), "utf8")),
    ).toMatchObject({
      profile: { id: "offline" },
      scenario: { id: "example" },
      status: "invalid",
      error: "offline",
      events: [],
    });
  } finally {
    await rm(directory, { recursive: true });
  }
});
