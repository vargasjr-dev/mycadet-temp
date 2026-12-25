import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
useWorkspaceDatabase();
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useClientPresence } from "../__tests__/helpers/client-presence.js";

const capturedStringSchema = z.string();

const presence = useClientPresence();

const { emitBackgroundFailureSignal } =
  await import("./background-failure-signal.js");

describe("emitBackgroundFailureSignal", () => {
  beforeEach(() => {
    clearSignals();
  });

  test("carried connection leads the dedupe scope and rides the payload", () => {
    emitBackgroundFailureSignal({
      jobName: "schedule:job-1",
      displayName: "schedule:PR scan",
      sourceChannel: "scheduler",
      sourceContextId: "job-1",
      errorKind: "model_provider",
      errorMessage: "Agent turn failed (PROVIDER_BILLING)",
      failureCode: "PROVIDER_BILLING",
      failureSummary: "You're out of credits.",
      errorCategory: "credits_exhausted",
      connectionName: "conn-a",
      profileName: "balanced",
      fallbackProviderScope: "cost-optimized",
    });

    expect(recordedSignals()).toHaveLength(1);
    const emitted = recordedSignals()[0];
    expect(emitted.sourceEventName).toBe("activity.failed");
    expect(capturedStringSchema.parse(emitted.dedupeKey)).toMatch(
      /^activity-failed:cause:PROVIDER_BILLING:conn-a:\d{4}-\d{2}-\d{2}$/,
    );
    expect(emitted.contextPayload).toMatchObject({
      jobName: "schedule:PR scan",
      errorKind: "model_provider",
      failureCode: "PROVIDER_BILLING",
      failureSummary: "You're out of credits.",
      errorCategory: "credits_exhausted",
      connectionName: "conn-a",
    });
  });

  test("carried profile scopes when no connection is carried", () => {
    emitBackgroundFailureSignal({
      jobName: "heartbeat",
      sourceChannel: "assistant_tool",
      sourceContextId: "conv-1",
      errorKind: "model_provider",
      errorMessage: "rate limited",
      failureCode: "PROVIDER_RATE_LIMIT",
      profileName: "balanced",
      fallbackProviderScope: "cost-optimized",
    });

    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:cause:PROVIDER_RATE_LIMIT:balanced:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("recomputed fallback scopes when nothing is carried", () => {
    emitBackgroundFailureSignal({
      jobName: "watcher-a",
      sourceChannel: "assistant_tool",
      sourceContextId: "conv-2",
      errorKind: "model_provider",
      errorMessage: "provider returned 401",
      fallbackProviderScope: "cost-optimized",
    });

    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:cause:model_provider:cost-optimized:\d{4}-\d{2}-\d{2}$/,
    );
  });

  test("no scope at all keys per job", () => {
    emitBackgroundFailureSignal({
      jobName: "memory.v2.sweep",
      sourceChannel: "scheduler",
      sourceContextId: "job-9",
      errorKind: "exception",
      errorMessage: "boom",
    });

    expect(capturedStringSchema.parse(recordedSignals()[0].dedupeKey)).toMatch(
      /^activity-failed:memory\.v2\.sweep:\d{4}-\d{2}-\d{2}$/,
    );
    expect(recordedSignals()[0].contextPayload).toMatchObject({
      jobName: "memory.v2.sweep",
      errorKind: "exception",
    });
  });
});

describe("emitBackgroundFailureSignal source-active suppression", () => {
  beforeEach(() => {
    clearSignals();
    presence.focusedConversationId = null;
  });

  function emitWithPresence(presenceConversationId: string): void {
    emitBackgroundFailureSignal({
      jobName: "watcher-a",
      sourceChannel: "assistant_tool",
      sourceContextId: "conv-3",
      errorKind: "exception",
      errorMessage: "boom",
      presenceConversationId,
    });
  }

  test("reports the source as visible when the carried conversation is focused", () => {
    presence.focusedConversationId = "conv-3";

    emitWithPresence("conv-3");

    expect(recordedSignals()[0].attentionHints).toMatchObject({
      visibleInSourceNow: true,
    });
    expect(presence.reads).toEqual(["web"]);
  });

  test("reports the source as not visible when the conversation is unfocused", () => {
    presence.focusedConversationId = null;

    emitWithPresence("conv-3");

    expect(recordedSignals()[0].attentionHints).toMatchObject({
      visibleInSourceNow: false,
    });
    expect(presence.reads).toEqual(["web"]);
  });

  test("the scheduler and sweep-job reports carry no presence conversation", () => {
    presence.focusedConversationId = "conv-3";

    emitBackgroundFailureSignal({
      jobName: "schedule:job-1",
      sourceChannel: "scheduler",
      sourceContextId: "job-1",
      errorKind: "exception",
      errorMessage: "retries exhausted",
    });
    emitBackgroundFailureSignal({
      jobName: "memory.v2.sweep",
      sourceChannel: "scheduler",
      sourceContextId: "job-9",
      errorKind: "exception",
      errorMessage: "boom",
    });

    expect(recordedSignals()).toHaveLength(2);
    for (const emitted of recordedSignals()) {
      expect(emitted.attentionHints).toMatchObject({
        visibleInSourceNow: false,
      });
    }
    expect(presence.reads).not.toContain("web");
  });
});
