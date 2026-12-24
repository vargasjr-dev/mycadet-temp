/**
 * Tests for `hasNotifiedSourceContextSince`, the probe the schedule-result
 * producer uses to ask "did this run already notify?".
 *
 * Two things are worth pinning down. The `since` bound: a recurring schedule
 * with `reuseConversation` runs every firing in the same conversation, so an
 * unbounded probe would find run #1's notification forever and silence every
 * run after it. And the outcome test: `emitNotificationSignal` persists the
 * event before the pipeline can fail, so an event row alone proves an attempt,
 * not a notification — counting it would suppress the fallback in exactly the
 * case it exists for.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import {
  clearSignals,
  seedSignalAt,
} from "../__tests__/helpers/notifications.js";
import { initializeDb } from "../persistence/db-init.js";
import { hasNotifiedSourceContextSince } from "./events-store.js";

await initializeDb();
const CONVERSATION_ID = "conv-schedule-run";
beforeEach(clearSignals);
describe("hasNotifiedSourceContextSince", () => {
  const runStartedAt = 1_700_000_000_000;

  test("result-only probes ignore approval cards while the scheduler keeps its broad contract", () => {
    seedSignalAt(
      CONVERSATION_ID,
      runStartedAt + 100,
      "sent",
      "guardian.question",
    );
    const resultEvents = ["assistant.share", "activity.complete"];
    expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
      true,
    );
    expect(
      hasNotifiedSourceContextSince(
        CONVERSATION_ID,
        runStartedAt,
        resultEvents,
      ),
    ).toBe(false);
    seedSignalAt(
      CONVERSATION_ID,
      runStartedAt + 200,
      "failed",
      "activity.complete",
    );
    expect(
      hasNotifiedSourceContextSince(
        CONVERSATION_ID,
        runStartedAt,
        resultEvents,
      ),
    ).toBe(false);
    seedSignalAt(
      CONVERSATION_ID,
      runStartedAt + 300,
      "declined",
      "assistant.share",
    );
    expect(
      hasNotifiedSourceContextSince(
        CONVERSATION_ID,
        runStartedAt,
        resultEvents,
      ),
    ).toBe(true);
  });

  describe("the since bound", () => {
    test("finds a notification sent during the run", () => {
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500);

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        true,
      );
    });

    test("ignores a notification from a prior run in the same conversation", () => {
      // The reused-conversation case: yesterday's firing notified, today's did
      // not. Today's run still owes the user a notification.
      const todaysRunStartedAt = runStartedAt + 86_400_000;
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500);

      expect(
        hasNotifiedSourceContextSince(CONVERSATION_ID, todaysRunStartedAt),
      ).toBe(false);
    });

    test("counts a notification landing exactly at the run's start", () => {
      // The bound is inclusive: a notification stamped in the same millisecond
      // the run began belongs to that run.
      seedSignalAt(CONVERSATION_ID, runStartedAt);

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        true,
      );
    });

    test("ignores a notification from a different conversation", () => {
      seedSignalAt("some-other-conversation", runStartedAt + 500);

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        false,
      );
    });

    test("returns false when nothing was ever emitted", () => {
      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        false,
      );
    });
  });

  describe("the outcome test", () => {
    test("ignores an event whose pipeline never reached a verdict", () => {
      // The audit row of an emit that threw before the decision stage. Nobody
      // was told, so the run still owes its notification.
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500, "no-verdict");

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        false,
      );
    });

    test("ignores an event whose only delivery failed", () => {
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500, "failed");

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        false,
      );
    });

    test("ignores an event whose only delivery was skipped", () => {
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500, "skipped");

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        false,
      );
    });

    test("counts a delivery still pending", () => {
      // Something is on its way; the fallback must not race it.
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500, "pending");

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        true,
      );
    });

    test("counts a decision not to notify", () => {
      // The engine ruled on the run's own signal. The fallback covers runs that
      // never asked; it does not appeal verdicts the user's settings produced.
      seedSignalAt(CONVERSATION_ID, runStartedAt + 500, "declined");

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        true,
      );
    });

    test("one delivered signal among failed ones is enough", () => {
      seedSignalAt(CONVERSATION_ID, runStartedAt + 100, "failed");
      seedSignalAt(CONVERSATION_ID, runStartedAt + 200, "sent");

      expect(hasNotifiedSourceContextSince(CONVERSATION_ID, runStartedAt)).toBe(
        true,
      );
    });
  });
});
