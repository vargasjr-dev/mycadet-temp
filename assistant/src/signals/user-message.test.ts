import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useCompletedMigrations } from "../__tests__/helpers/completed-migrations.js";
import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { getOrCreateConversation } from "../persistence/conversation-key-store.js";
import { initializeDb } from "../persistence/db-init.js";

useCompletedMigrations();

useMemorySecureKeys();
/**
 * Where the CLI signal path sends a message once the interrupt has answered.
 *
 * Only `released` means the conversation is idle AND its history is whole. The
 * two `busy` answers that arrive after the interrupted turn has already ended
 * (the repair could not be persisted, another waiter took the lock) leave a
 * conversation that reads idle and a durable `tool_use` with no result behind
 * it, so running the message there would persist a user row after it. Every
 * outcome but `released` takes the queue.
 */

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

let conversationProcessing = false;
let lockAvailable = true;
let running: ReturnType<typeof registry.register>;
/** Held open by the acknowledgement-timing test to stall the handover. */
let interruptGate: Promise<void> = Promise.resolve();

const enqueued: string[] = [];
const drainKicks: string[] = [];

const registry = useConversationRegistry();
beforeEach(() => {
  running = registry.register(
    getOrCreateConversation("conv-key").conversationId,
    {
      isProcessing: () => conversationProcessing,

      messages: [],
      setChannelCapabilities: () => {},
      skillProjectionState: new Map(),
      ensureActorScopedHistory: async () => {},
      persistUserMessage: async () => {
        if (backgroundDispatchError) {
          throw backgroundDispatchError;
        }
        return { id: crypto.randomUUID(), deduplicated: false };
      },
      runAgentLoop: async (content) => {
        backgroundDispatches.push(content);
      },
      hasAnyPendingConfirmation: () => false,
      denyAllPendingConfirmations: () => {},
      waitForIdle: async () => {
        await interruptGate;
        conversationProcessing = false;
        return true;
      },
      acquireProcessingFenced: async () => (lockAvailable ? 1 : null),
      releaseProcessing: () => true,
      enqueueMessage: ({ content }: { content: string }) => {
        enqueued.push(content);
        return { queued: true, requestId: "req-1" };
      },
      kickDrainQueue: async (_reason?: string, origin?: string) => {
        drainKicks.push(origin ?? "");
      },
    },
  );
});

const backgroundDispatches: string[] = [];
/** Set to make the direct dispatch refuse, as it does when it loses the lock. */
let backgroundDispatchError: Error | null = null;

// The preload's workspace is where getSignalsDir() resolves <workspace>/signals.
const signalsRoot = process.env.CADET_WORKSPACE_DIR!;
const signalsDir = join(signalsRoot, "signals");
mkdirSync(signalsDir, { recursive: true });

await initializeDb();
const { handleUserMessageSignal } = await import("./user-message.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let signalSeq = 0;

/** Drop a signal file the way the CLI does, and let the handler consume it. */
async function sendSignal(content: string): Promise<void> {
  const filename = `user-message.sig-${++signalSeq}`;
  writeFileSync(
    join(signalsDir, filename),
    JSON.stringify({
      requestId: `req-${signalSeq}`,
      conversationKey: "conv-key",
      content,
      sourceChannel: "cadet",
      interface: "cli",
      bypassSecretCheck: true,
    }),
  );
  await handleUserMessageSignal(filename);
}

/**
 * Let the detached handover run. An eligible interrupt is acknowledged before
 * the abort, the wait, the repair and the dispatch, so anything they do lands
 * after `sendSignal` has already returned.
 */
async function settleHandover(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(() => {
  running.abortController = new AbortController();
  lockAvailable = true;
  interruptGate = Promise.resolve();
  conversationProcessing = false;
  enqueued.length = 0;
  drainKicks.length = 0;
  backgroundDispatches.length = 0;
  backgroundDispatchError = null;
});

describe("CLI signal send after an interrupt", () => {
  test("runs the message when the interrupt hands the conversation over", async () => {
    await sendSignal("run it");

    expect(backgroundDispatches).toEqual(["run it"]);
    expect(enqueued).toEqual([]);
  });

  test("queues on `busy` even though the conversation now reads idle", async () => {
    // The shape the repair failure and the lost-lock race both produce: the
    // conversation was busy at the check, the interrupted turn then ended, so
    // `isProcessing()` reads false while the history still carries a
    // `tool_use` nothing answered.
    lockAvailable = false;
    conversationProcessing = true;

    await sendSignal("what time is it");
    await settleHandover();

    expect(enqueued).toEqual(["what time is it"]);
    expect(backgroundDispatches).toEqual([]);
    // Nothing is running to drain it, so the enqueue kicks one itself.
    expect(drainKicks).toEqual(["signal_send_idle"]);
  });

  test("queues a released send that loses the conversation before it dispatches", async () => {
    // `released` proves the interrupted turn let go, not that this send got the
    // conversation: an idle waiter registered earlier can take it on the same
    // transition. The direct dispatch then refuses, and the CLI's message must
    // land on the queue rather than be lost to an internal error.
    const { CONVERSATION_BUSY_MESSAGE } =
      await import("../daemon/conversation-messaging.js");
    conversationProcessing = true;
    backgroundDispatchError = new Error(CONVERSATION_BUSY_MESSAGE);

    await sendSignal("answer me");
    await settleHandover();

    expect(backgroundDispatches).toEqual([]);
    expect(enqueued).toEqual(["answer me"]);
    expect(drainKicks).toEqual(["signal_send_idle"]);
  });

  test("surfaces a dispatch failure on the idle path, where nothing was promised", async () => {
    // No interrupt, so the acknowledgement is still the dispatch's own answer
    // and a failure can be reported honestly rather than queued.
    conversationProcessing = false;
    backgroundDispatchError = new Error("disk on fire");

    await sendSignal("hello");
    await settleHandover();

    expect(enqueued).toEqual([]);
  });

  test("queues any failure that lands after the send was acknowledged", async () => {
    // Once accepted, the message is this handler's responsibility. The queue is
    // the one place that survives, so even an unrecognised failure lands there
    // rather than being dropped.
    conversationProcessing = true;
    backgroundDispatchError = new Error("disk on fire");

    await sendSignal("still deliver me");
    await settleHandover();

    expect(enqueued).toEqual(["still deliver me"]);
  });

  test("writes the result before the handover, not after it", async () => {
    // The CLI stops waiting for the result file after 10 s, and the handover
    // alone can spend the abort budget plus the turn-boundary commit wait.
    // Awaiting it here made the CLI report a failure for a send that went on to
    // land, so the acknowledgement has to be written first.
    conversationProcessing = true;
    let releaseHandover = () => {};
    interruptGate = new Promise<void>((resolve) => {
      releaseHandover = resolve;
    });

    const filename = `user-message.sig-${++signalSeq}`;
    writeFileSync(
      join(signalsDir, filename),
      JSON.stringify({
        requestId: "req-ack-first",
        conversationKey: "conv-key",
        content: "answer me",
        sourceChannel: "cadet",
        interface: "cli",
        bypassSecretCheck: true,
      }),
    );

    await handleUserMessageSignal(filename);

    // Back with the handover still stalled: the result file is already written
    // and the dispatch has not run.
    const written = z
      .looseObject({
        ok: z.boolean(),
        accepted: z.boolean(),
        requestId: z.string(),
      })
      .parse(
        JSON.parse(
          readFileSync(join(signalsDir, `${filename}.result`), "utf-8"),
        ),
      );
    expect(written).toMatchObject({
      ok: true,
      accepted: true,
      requestId: "req-ack-first",
    });
    expect(backgroundDispatches).toEqual([]);

    releaseHandover();
    await settleHandover();
    expect(backgroundDispatches).toEqual(["answer me"]);
  });

  test("queues when the running work has no abort controller", async () => {
    running.abortController = null;
    conversationProcessing = true;

    await sendSignal("hello");

    expect(enqueued).toEqual(["hello"]);
    expect(backgroundDispatches).toEqual([]);
    // The running turn's own `finally` drains it, so no kick here.
    expect(drainKicks).toEqual([]);
  });
});
