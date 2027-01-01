import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { rubricSchema } from "./grading.js";
import { opus } from "./profile.js";
import { progress, trialCleanup } from "./progress.js";
import { bare } from "./worlds/bare.js";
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

test("conversation errors surface the provider rejection before an empty completion", async () => {
  const rejection = {
    type: "conversation_error",
    code: "PROVIDER_API",
    userMessage: "HTTP 400: prompt exceeds context length",
    debugDetails: "internal stack trace",
    retryable: true,
  };
  const evidence = { events: [] };
  await expect(
    readReply(events(echo, rejection, complete), "guardian", evidence),
  ).rejects.toThrow(/^PROVIDER_API: HTTP 400: prompt exceeds context length$/);
  expect(evidence.events.at(-1)).toMatchObject({ message: rejection });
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
      message: {
        type: "conversation_error",
        code: "UNKNOWN",
        userMessage: "unrelated",
      },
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

test("world failures leave an invalid trial record", async () => {
  const directory = await mkdtemp(join(tmpdir(), "records-"));

  try {
    await expect(
      runTrial(
        { id: "example", prompt: "Hello" },
        {
          name: "offline",
          async run() {
            throw new Error("offline");
          },
        },
        directory,
      ),
    ).rejects.toThrow("offline");

    expect(
      JSON.parse(await readFile(join(directory, "example.json"), "utf8")),
    ).toMatchObject({
      world: "offline",
      scenario: { id: "example" },
      status: "invalid",
      error: "offline",
      events: [],
    });
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("a world returns its evidence and the runner retains partial traces", async () => {
  const directory = await mkdtemp(join(tmpdir(), "records-"));
  const scenario = { id: "example", prompt: "Hi" };
  const rubric = rubricSchema.parse({
    version: 1,
    criteria: [
      {
        description: "Ask a question",
        check: "oneClosingQuestion",
        points: 100,
      },
    ],
  });
  const record = async () =>
    JSON.parse(await readFile(join(directory, "example.json"), "utf8"));
  try {
    const events = [echo, delta, complete].map((message) => ({ message }));
    const { grade, reply } = await runTrial(
      { ...scenario, rubric },
      {
        name: "test",
        async run(input, profile) {
          expect(profile).toBe(opus);
          expect(input).toEqual(scenario);
          return {
            receipt: { accepted: true, messageId: echo.messageId },
            events,
            conversationId: "trial",
            reply: delta.text,
            history: {
              id: "trial",
              messages: [
                { role: "user" },
                {
                  role: "assistant",
                  content: [{ type: "text", text: delta.text }],
                },
              ],
            },
          };
        },
      },
      directory,
      opus,
    );
    expect(reply).toBe(delta.text);
    expect(grade?.score).toBe(0);
    expect(await record()).toMatchObject({
      grade,
      profile: { id: "opus-5.6", model: "claude-opus-5-6" },
      status: "completed",
      events,
      reply: delta.text,
    });

    const partial = { events: [echo], error: "disconnected" };
    await expect(
      runTrial(
        { ...scenario, rubric },
        {
          name: "test",
          async run() {
            return partial;
          },
        },
        directory,
      ),
    ).rejects.toThrow("disconnected");
    expect(await record()).toMatchObject({ status: "invalid", ...partial });
    expect(await record()).not.toHaveProperty("grade");
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("profile setup failures preserve the stage and release trial resources", async () => {
  const directory = await mkdtemp(join(tmpdir(), "records-"));
  let cleaned = false;
  try {
    await expect(
      runTrial({ id: "example", prompt: "Hello" }, bare, directory, {
        ...opus,
        async setup() {
          progress("Starting test provider");
          trialCleanup().defer(async () => {
            cleaned = true;
          });
          throw new Error("provider unavailable");
        },
      }),
    ).rejects.toThrow("Starting test provider failed: provider unavailable");
    expect(cleaned).toBe(true);
    expect(
      JSON.parse(await readFile(join(directory, "example.json"), "utf8")),
    ).toMatchObject({
      status: "invalid",
      failedStage: "Starting test provider",
      error: "provider unavailable",
    });
  } finally {
    await rm(directory, { recursive: true });
  }
});
