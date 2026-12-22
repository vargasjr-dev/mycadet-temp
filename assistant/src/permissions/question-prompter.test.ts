import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import type { QuestionRequestEvent } from "../api/events/question-request.js";
import type { AssistantEvent } from "../api/index.js";
import { initializeDb } from "../persistence/db-init.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import {
  clear as clearPendingInteractions,
  get as getPendingInteraction,
  resolvePendingInteraction,
} from "../runtime/pending-interactions.js";
import { readBatchMetadata } from "../runtime/question-resolution.js";
import type {
  QuestionBatchSubmission,
  QuestionPromptResult,
} from "./question-prompter.js";

await initializeDb();

afterEach(() => clearPendingInteractions());

// Use a tiny idle-timeout so the setTimeout backstop branch fires quickly in
// tests (the schema only requires a positive number of seconds).
function seedQuestionTimeout(): void {
  setConfig("timeouts", { questionResponseTimeoutSec: 0.05 });
}

let _sentBuffer: AssistantEvent[] = [];
setBroadcastOverrideForTesting((msg: AssistantEvent) => {
  if (msg.type === "question_request") {
    _sentBuffer.push(msg);
  }
});

const { QuestionPrompter, QuestionBatchValidationError, buildBatchEntries } =
  await import("./question-prompter.js");

function requireQuestionRequest(
  event: AssistantEvent | undefined,
): QuestionRequestEvent {
  if (event?.type !== "question_request") {
    throw new Error("Expected a question request event");
  }
  return event;
}

function makePrompter() {
  const sent: AssistantEvent[] = [];
  _sentBuffer = sent;
  const prompter = new QuestionPrompter();
  return { prompter, sent };
}

/**
 * Drive a pending question interaction the same way the
 * `/v1/question-response` route does: look up the metadata, run
 * `buildBatchEntries`, deregister, then fire `rpcResolve`. Centralizing the
 * sequence in one helper keeps the tests focused on observable behavior and
 * mirrors the production resolution path.
 */
function resolveBatch(
  requestId: string,
  submissions: QuestionBatchSubmission[],
): QuestionPromptResult {
  const interaction = getPendingInteraction(requestId);
  if (!interaction?.metadata) {
    throw new Error(`No pending question interaction for ${requestId}`);
  }
  const { orderedIds, optionsById } = readBatchMetadata(interaction);
  const entries = buildBatchEntries(
    orderedIds,
    (qid, oid) => (optionsById[qid] ?? []).includes(oid),
    new Set(Object.keys(optionsById)),
    submissions,
  );
  const result: QuestionPromptResult = { entries, overall: "completed" };
  resolvePendingInteraction(requestId, "answered");
  interaction.rpcResolve?.(result);
  return result;
}

/**
 * Close a pending question card: every entry reported as `skipped`, overall
 * status `closed`. Mirrors the route's `kind: "close"` branch.
 */
function closeBatch(requestId: string): QuestionPromptResult {
  const interaction = getPendingInteraction(requestId);
  if (!interaction?.metadata) {
    throw new Error(`No pending question interaction for ${requestId}`);
  }
  const result: QuestionPromptResult = {
    entries: readBatchMetadata(interaction).orderedIds.map((id) => ({
      questionId: id,
      decision: "skipped" as const,
    })),
    overall: "closed",
  };
  resolvePendingInteraction(requestId, "answered");
  interaction.rpcResolve?.(result);
  return result;
}

const fruitOptions = [
  { id: "a", label: "Apple" },
  { id: "b", label: "Banana" },
];

const singleQuestionParams = {
  conversationId: "conv-1",
  questions: [
    {
      question: "Pick one",
      options: fruitOptions,
    },
  ],
};

const threeQuestionParams = {
  conversationId: "conv-1",
  questions: [
    { question: "Q1?", options: fruitOptions },
    {
      question: "Q2?",
      options: [
        { id: "x", label: "X" },
        { id: "y", label: "Y" },
      ],
    },
    {
      question: "Q3?",
      options: [
        { id: "p", label: "P" },
        { id: "q", label: "Q" },
      ],
      freeTextPlaceholder: "or type",
    },
  ],
};

describe("QuestionPrompter", () => {
  beforeEach(() => {
    seedQuestionTimeout();
  });

  test("happy path: option resolution via the shared batch helpers", async () => {
    const { prompter, sent } = makePrompter();

    const promise = prompter.prompt(singleQuestionParams);

    expect(sent).toHaveLength(1);
    const req = requireQuestionRequest(sent[0]);
    expect(req.type).toBe("question_request");
    expect(req.questions).toHaveLength(1);
    expect(req.questions[0]?.id).toBe("q1");

    resolveBatch(req.requestId, [
      { questionId: "q1", kind: "option", optionId: "a" },
    ]);

    const result = await promise;
    expect(result).toEqual({
      requestId: req.requestId,
      questions: req.questions,
      entries: [{ questionId: "q1", decision: "option", optionId: "a" }],
      overall: "completed",
    });
    expect(getPendingInteraction(req.requestId)).toBeUndefined();
  });

  test("persists the full question entries on the interaction for rehydration", async () => {
    // GIVEN a batched prompt with a tool-use id
    const { prompter, sent } = makePrompter();

    const promise = prompter.prompt({
      ...threeQuestionParams,
      toolUseId: "tool-q",
    });
    const req = requireQuestionRequest(sent[0]);

    // THEN the registered interaction carries the full entries (not just the
    // id maps in `metadata`) so a history-load render can rehydrate the card
    const interaction = getPendingInteraction(req.requestId);
    assert(interaction?.kind === "question");
    expect(interaction.toolUseId).toBe("tool-q");
    expect(interaction.questionDetails?.entries).toHaveLength(3);
    expect(interaction.questionDetails?.entries).toEqual(req.questions);

    resolveBatch(req.requestId, [
      { questionId: "q1", kind: "option", optionId: "a" },
      { questionId: "q2", kind: "option", optionId: "x" },
      { questionId: "q3", kind: "skip" },
    ]);
    await promise;
  });

  test("free-text resolution", async () => {
    const { prompter, sent } = makePrompter();

    const promise = prompter.prompt({
      conversationId: "conv-1",
      questions: [
        {
          question: "Pick one",
          options: fruitOptions,
          freeTextPlaceholder: "Type a fruit",
        },
      ],
    });

    const req = requireQuestionRequest(sent[0]);
    expect(req.freeTextPlaceholder).toBe("Type a fruit");
    expect(req.questions[0]?.freeTextPlaceholder).toBe("Type a fruit");

    resolveBatch(req.requestId, [
      { questionId: "q1", kind: "free_text", text: "Cherry" },
    ]);

    const result = await promise;
    expect(result).toEqual({
      requestId: req.requestId,
      questions: req.questions,
      entries: [{ questionId: "q1", decision: "free_text", text: "Cherry" }],
      overall: "completed",
    });
  });

  test("batched broadcast: assigns sequential q1..qN ids and mirrors questions[0] in flat fields", async () => {
    const { prompter, sent } = makePrompter();

    void prompter.prompt(threeQuestionParams);

    expect(sent).toHaveLength(1);
    const req = requireQuestionRequest(sent[0]);
    expect(req.questions.map((q) => q.id)).toEqual(["q1", "q2", "q3"]);
    // Flat fields mirror the first entry for backwards compat.
    expect(req.question).toBe("Q1?");
    expect(req.options).toEqual(fruitOptions);
  });

  test("three-question batch: two options + one free-text → ordered entries", async () => {
    const { prompter, sent } = makePrompter();

    const promise = prompter.prompt(threeQuestionParams);
    const req = requireQuestionRequest(sent[0]);

    resolveBatch(req.requestId, [
      { questionId: "q2", kind: "option", optionId: "y" },
      { questionId: "q1", kind: "option", optionId: "a" },
      { questionId: "q3", kind: "free_text", text: "noon-ish" },
    ]);

    const result = await promise;
    expect(result.overall).toBe("completed");
    // Result entries are in the original questions[] order, regardless of
    // the order submissions arrive in.
    expect(result.entries).toEqual([
      { questionId: "q1", decision: "option", optionId: "a" },
      { questionId: "q2", decision: "option", optionId: "y" },
      { questionId: "q3", decision: "free_text", text: "noon-ish" },
    ]);
  });

  test("three-question batch: all skipped via submitted entries", async () => {
    const { prompter, sent } = makePrompter();

    const promise = prompter.prompt(threeQuestionParams);
    const req = requireQuestionRequest(sent[0]);

    resolveBatch(req.requestId, [
      { questionId: "q1", kind: "skip" },
      { questionId: "q2", kind: "skip" },
      { questionId: "q3", kind: "skip" },
    ]);

    const result = await promise;
    expect(result.overall).toBe("completed");
    expect(result.entries.every((e) => e.decision === "skipped")).toBe(true);
  });

  test("close path: all entries skipped with overall=closed", async () => {
    const { prompter, sent } = makePrompter();

    const promise = prompter.prompt(threeQuestionParams);
    const req = requireQuestionRequest(sent[0]);

    closeBatch(req.requestId);

    const result = await promise;
    expect(result.overall).toBe("closed");
    expect(result.entries).toEqual([
      { questionId: "q1", decision: "skipped" },
      { questionId: "q2", decision: "skipped" },
      { questionId: "q3", decision: "skipped" },
    ]);
  });

  test("buildBatchEntries rejects unknown questionId", () => {
    expect(() =>
      buildBatchEntries(["q1"], () => true, new Set(["q1"]), [
        { questionId: "qX", kind: "option", optionId: "a" },
      ]),
    ).toThrow(QuestionBatchValidationError);
  });

  test("buildBatchEntries rejects missing entry", () => {
    expect(() =>
      buildBatchEntries(
        ["q1", "q2", "q3"],
        () => true,
        new Set(["q1", "q2", "q3"]),
        [
          { questionId: "q1", kind: "option", optionId: "a" },
          { questionId: "q2", kind: "option", optionId: "x" },
        ],
      ),
    ).toThrow(QuestionBatchValidationError);
  });

  test("buildBatchEntries rejects unknown optionId", () => {
    expect(() =>
      buildBatchEntries(
        ["q1"],
        (qid, oid) => qid === "q1" && (oid === "a" || oid === "b"),
        new Set(["q1"]),
        [{ questionId: "q1", kind: "option", optionId: "nope" }],
      ),
    ).toThrow(QuestionBatchValidationError);
  });

  test("timeout fires with overall: timed_out and timed_out entries", async () => {
    const { prompter } = makePrompter();
    const result = await prompter.prompt(threeQuestionParams);
    expect(result.overall).toBe("timed_out");
    expect(result.entries).toEqual([
      { questionId: "q1", decision: "timed_out" },
      { questionId: "q2", decision: "timed_out" },
      { questionId: "q3", decision: "timed_out" },
    ]);
  });

  test("abort signal triggers overall: aborted with per-entry aborted decisions", async () => {
    const { prompter, sent } = makePrompter();
    const ac = new AbortController();

    const promise = prompter.prompt({
      ...threeQuestionParams,
      signal: ac.signal,
    });
    const req = requireQuestionRequest(sent[0]);
    expect(getPendingInteraction(req.requestId)).toBeDefined();

    ac.abort();
    const result = await promise;
    expect(result.overall).toBe("aborted");
    expect(result.entries).toEqual([
      { questionId: "q1", decision: "aborted" },
      { questionId: "q2", decision: "aborted" },
      { questionId: "q3", decision: "aborted" },
    ]);
    expect(getPendingInteraction(req.requestId)).toBeUndefined();
  });

  test("abort after the interaction has been removed still resolves the Promise (no hang)", async () => {
    const { prompter, sent } = makePrompter();
    const ac = new AbortController();

    const promise = prompter.prompt({
      ...threeQuestionParams,
      signal: ac.signal,
    });
    const req = requireQuestionRequest(sent[0]);
    expect(getPendingInteraction(req.requestId)).toBeDefined();

    resolvePendingInteraction(req.requestId);

    ac.abort();
    const result = await promise;
    expect(result.overall).toBe("aborted");
    expect(result.entries).toEqual([
      { questionId: "q1", decision: "aborted" },
      { questionId: "q2", decision: "aborted" },
      { questionId: "q3", decision: "aborted" },
    ]);
  });

  test("pre-aborted signal short-circuits before broadcasting with aborted entries", async () => {
    const { prompter, sent } = makePrompter();
    const ac = new AbortController();
    ac.abort();

    const result = await prompter.prompt({
      ...threeQuestionParams,
      signal: ac.signal,
    });
    expect(result.overall).toBe("aborted");
    expect(result.entries).toEqual([
      { questionId: "q1", decision: "aborted" },
      { questionId: "q2", decision: "aborted" },
      { questionId: "q3", decision: "aborted" },
    ]);
    expect(sent).toHaveLength(0);
  });
});

test("desktop help presentation survives broadcast and pending recovery until Done", async () => {
  const { prompter, sent } = makePrompter();
  const promise = prompter.prompt({
    conversationId: "conv-123",
    questions: [
      {
        question: "Please complete the CAPTCHA.",
        presentation: "virtual_desktop",
        options: [
          { id: "done", label: "Done" },
          { id: "skip", label: "Skip" },
        ],
      },
    ],
  });
  const request = sent.find((event) => event.type === "question_request");
  assert(request);
  expect(request.questions[0]?.presentation).toBe("virtual_desktop");
  const interaction = getPendingInteraction(request.requestId);
  assert(interaction?.kind === "question");
  expect(interaction.questionDetails?.entries).toEqual(request.questions);
  resolveBatch(request.requestId, [
    { questionId: "q1", kind: "option", optionId: "done" },
  ]);
  expect((await promise).entries).toEqual([
    { questionId: "q1", decision: "option", optionId: "done" },
  ]);
  expect(getPendingInteraction(request.requestId)).toBeUndefined();
});
