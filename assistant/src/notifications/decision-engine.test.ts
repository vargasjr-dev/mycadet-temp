import { rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { clearSignals } from "../__tests__/helpers/notifications.js";
import { deleteContact, upsertContact } from "../contacts/contact-store.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  notificationDecisions,
  notificationEvents,
} from "../persistence/schema/notifications.js";
import type { Provider } from "../providers/types.js";
import { getWorkspacePromptPath } from "../util/layout.js";
import type {
  ConversationCandidate,
  ConversationCandidateSet,
} from "./conversation-candidates.js";
import {
  enforceGuardianRequestConversationAffinity,
  enforceRoutingIntent,
  evaluateSignal,
  validateConversationActions,
} from "./decision-engine.js";
import type { NotificationSignal } from "./signal.js";
import type {
  ConversationAction,
  NotificationChannel,
  NotificationDecision,
} from "./types.js";

/**
 * Tests for the pass-through paths in the notification decision engine. When a
 * producer hands us a verbatim message via contextPayload.requestedMessage, the
 * engine must skip the LLM call entirely and use the copy as-is.
 */

await initializeDb();
beforeEach(clearSignals);
function evaluateStoredSignal(...args: Parameters<typeof evaluateSignal>) {
  const [signal] = args;
  getDb()
    .insert(notificationEvents)
    .values({
      id: signal.signalId,
      sourceEventName: signal.sourceEventName,
      sourceChannel: signal.sourceChannel,
      sourceContextId: signal.sourceContextId,
      attentionHintsJson: JSON.stringify(signal.attentionHints),
      payloadJson: JSON.stringify(signal.contextPayload),
      createdAt: signal.createdAt,
      updatedAt: signal.createdAt,
    })
    .onConflictDoNothing()
    .run();
  return evaluateSignal(...args);
}

function seedIdentity(text: string | null) {
  const file = getWorkspacePromptPath("SOUL.md");
  if (text === null) {
    rmSync(file, { force: true });
  } else {
    writeFileSync(file, text);
  }
}

// Guardian binding (ACL) is resolved via the gateway pull; notes (INFO) are
// joined locally by contactId. Tests drive both via mutable slots.
let guardianDeliveryFixture: Array<{ contactId: string }> = [];

useGuardianDeliveryRequests(() =>
  guardianDeliveryFixture.map(({ contactId }) => ({
    contactId,
    channelType: "cadet",
    address: "local",
    status: "active",
  })),
);

// Provider mock. By default `sendMessage` throws so the pass-through paths
// (which must skip the LLM) fail loudly if they reach the provider. LLM-path
// tests override `providerSendMessage` to capture inputs.
type ProviderSendOptions = { systemPrompt?: string; tools?: unknown[] };

let providerSendMessage: (
  messages: unknown[],
  opts: ProviderSendOptions,
) => Promise<unknown> = () => {
  throw new Error(
    "provider.sendMessage should NOT be invoked for pass-through decisions",
  );
};

// Tool block the engine reads back from a provider response. Null drives the
// deterministic fallback, so LLM-path tests set it before calling in.
let toolUseBlock: unknown = null;

type DecisionProvider = {
  sendMessage: (
    ...args: Parameters<Provider["sendMessage"]>
  ) => Promise<unknown>;
};
let configuredProvider: DecisionProvider | null | undefined;
let capturedSystemPrompt: string | undefined;

mock.module("../providers/provider-send-message.js", () => ({
  getConfiguredProvider: async () => {
    if (configuredProvider !== undefined) {
      return configuredProvider;
    }
    return {
      sendMessage: (messages: unknown[], opts: ProviderSendOptions) =>
        providerSendMessage(messages, opts),
    };
  },
  createTimeout: () => ({
    signal: new AbortController().signal,
    cleanup: () => {},
  }),
  extractToolUse: () => toolUseBlock,
  userMessage: (text: string) => ({ role: "user", content: text }),
}));

// ── Imports (after all mocks) ─────────────────────────────────────────

// ── Helpers ───────────────────────────────────────────────────────────

function makeAssistantToolSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-assistant-tool-test-1",
    createdAt: Date.now(),
    sourceChannel: "assistant_tool",
    sourceContextId: "tool-call-1",
    sourceEventName: "assistant.share",
    contextPayload: {
      requestedMessage: "exact verbatim text here",
      requestedTitle: "Custom Title",
    },
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

function makeAssistantReplySignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-assistant-reply-test-1",
    createdAt: Date.now(),
    sourceChannel: "cadet",
    sourceContextId: "conv-1",
    sourceEventName: "chat.assistant_reply",
    contextPayload: {
      requestedMessage: "Here is your answer.",
      requestedTitle: "Assistant",
    },
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

/** A signal with no verbatim copy, so the engine takes the LLM path. */
function makeLlmSignal(): NotificationSignal {
  return {
    signalId: "sig-llm-1",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "schedule-1",
    sourceEventName: "schedule.notify",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────

describe("assistant_tool pass-through in notification decision engine", () => {
  test("uses producer-supplied title and body verbatim, no LLM call", async () => {
    const signal = makeAssistantToolSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    expect(decision.shouldNotify).toBe(true);
    expect(decision.selectedChannels).toContain("cadet");
    expect(decision.renderedCopy.cadet?.body).toBe("exact verbatim text here");
    expect(decision.renderedCopy.cadet?.title).toBe("Custom Title");
    expect(decision.conversationActions?.cadet?.action).toBe("start_new");
    expect(decision.reasoningSummary).toBe("assistant_tool pass-through");
    expect(decision.verbatimCopy).toBe(true);
    expect(decision.fallbackUsed).toBe(false);
    expect(decision.confidence).toBe(1.0);
    expect(decision.dedupeKey).toBe(signal.signalId);
  });

  // `notify --dedupe-key` reaches the signal, so the decision has to carry it
  // through; falling back to the per-emit signal id would collapse nothing.
  test("uses the producer-supplied dedupeKey", async () => {
    const signal = makeAssistantToolSignal({
      dedupeKey: "deploy-status:prod",
    });
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.dedupeKey).toBe("deploy-status:prod");
  });

  test("derives title from body when requestedTitle is not supplied", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "First sentence. Second sentence follows here.",
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.shouldNotify).toBe(true);
    expect(decision.renderedCopy.cadet?.body).toBe(
      "First sentence. Second sentence follows here.",
    );
    expect(decision.renderedCopy.cadet?.title).toBe("First sentence.");
    expect(decision.reasoningSummary).toBe("assistant_tool pass-through");
  });

  test("critical urgency selects all available channels", async () => {
    const signal = makeAssistantToolSignal({
      attentionHints: {
        requiresAction: true,
        urgency: "critical",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const availableChannels: NotificationChannel[] = ["cadet", "telegram"];
    const decision = await evaluateStoredSignal(signal, availableChannels);

    expect(decision.shouldNotify).toBe(true);
    expect(decision.selectedChannels).toEqual(
      expect.arrayContaining(availableChannels),
    );
    expect(decision.selectedChannels.length).toBe(availableChannels.length);
    expect(decision.renderedCopy.cadet?.body).toBe("exact verbatim text here");
    expect(decision.renderedCopy.telegram?.body).toBe(
      "exact verbatim text here",
    );
    expect(decision.conversationActions?.cadet?.action).toBe("start_new");
    expect(decision.conversationActions?.telegram?.action).toBe("start_new");
  });

  test("threads contextPayload.deepLinkMetadata through to decision.deepLinkTarget", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "with deep link",
        deepLinkMetadata: { route: "settings", anchor: "notifications" },
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.deepLinkTarget).toEqual({
      route: "settings",
      anchor: "notifications",
    });
  });

  test("omits deepLinkTarget when deepLinkMetadata is not a plain object", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "no deep link",
        deepLinkMetadata: ["not", "a", "plain", "object"],
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.deepLinkTarget).toBeUndefined();
  });

  test("preferredChannels adds to the default channel set (additive, not replacement)", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "also push to telegram",
        preferredChannels: ["telegram"],
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    // Cadet (canonical inbox) stays in selectedChannels; telegram is
    // added on top. `--preferred-channels` is additive push, never a
    // replacement for the inbox.
    expect(decision.selectedChannels).toContain("cadet");
    expect(decision.selectedChannels).toContain("telegram");
    expect(decision.selectedChannels.length).toBe(2);
    expect(decision.renderedCopy.cadet?.body).toBe("also push to telegram");
    expect(decision.renderedCopy.telegram?.body).toBe("also push to telegram");
  });

  test("urgent + preferredChannels keeps urgent's full broadcast intact", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "urgent broadcast",
        requestedTitle: "Heads up",
        preferredChannels: ["telegram"],
      },
      attentionHints: {
        requiresAction: true,
        urgency: "critical",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const available: NotificationChannel[] = ["cadet", "telegram", "slack"];
    const decision = await evaluateStoredSignal(signal, available);

    // Urgent broadcasts to every available channel; the additive union
    // with preferredChannels is idempotent (telegram already included).
    expect(decision.selectedChannels).toEqual(
      expect.arrayContaining(available),
    );
    expect(decision.selectedChannels.length).toBe(available.length);
    for (const ch of available) {
      expect(decision.renderedCopy[ch]?.body).toBe("urgent broadcast");
      expect(decision.renderedCopy[ch]?.title).toBe("Heads up");
    }
  });

  test("routing-intent expansion to all_channels preserves verbatim copy on added channels", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "verbatim broadcast body",
        requestedTitle: "verbatim broadcast title",
      },
      routingIntent: "all_channels",
    });
    const connected: NotificationChannel[] = ["cadet", "telegram"];
    const decision = await evaluateStoredSignal(signal, connected);
    const enforced = enforceRoutingIntent(
      decision,
      "all_channels",
      connected,
      "assistant_tool",
    );

    expect(enforced.selectedChannels).toEqual(
      expect.arrayContaining(["cadet", "telegram"]),
    );
    for (const ch of enforced.selectedChannels) {
      expect(enforced.renderedCopy[ch]?.body).toBe("verbatim broadcast body");
      expect(enforced.renderedCopy[ch]?.title).toBe("verbatim broadcast title");
    }
  });

  test("preferredChannels falls back to default channel set when no overlap with availableChannels", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "fyi",
        preferredChannels: ["disconnected_channel"],
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    expect(decision.selectedChannels).toEqual(["cadet"]);
    expect(decision.renderedCopy.cadet?.body).toBe("fyi");
  });

  test("channelAllowlist replaces the default channel set", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "telegram only",
        channelAllowlist: ["telegram"],
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    expect(decision.selectedChannels).toEqual(["telegram"]);
    expect(decision.shouldNotify).toBe(true);
    expect(decision.renderedCopy.telegram?.body).toBe("telegram only");
  });

  test("channelAllowlist wins over preferredChannels", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "exclusive telegram",
        preferredChannels: ["slack"],
        channelAllowlist: ["telegram"],
      },
    });
    const decision = await evaluateStoredSignal(signal, [
      "cadet",
      "telegram",
      "slack",
    ]);

    expect(decision.selectedChannels).toEqual(["telegram"]);
    expect(decision.selectedChannels).not.toContain("cadet");
    expect(decision.selectedChannels).not.toContain("slack");
  });

  test("urgent + channelAllowlist stays exclusive", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "urgent telegram only",
        channelAllowlist: ["telegram"],
      },
      attentionHints: {
        requiresAction: true,
        urgency: "critical",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const decision = await evaluateStoredSignal(signal, [
      "cadet",
      "telegram",
      "slack",
    ]);

    expect(decision.selectedChannels).toEqual(["telegram"]);
    expect(decision.shouldNotify).toBe(true);
  });

  test("channelAllowlist with no overlap yields an empty selection", async () => {
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: "nowhere to send",
        channelAllowlist: ["disconnected_channel"],
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    expect(decision.selectedChannels).toEqual([]);
    expect(decision.shouldNotify).toBe(false);
  });
});

describe("background completion pass-through in notification decision engine", () => {
  test("explicit user-facing completion selects local and mobile delivery", async () => {
    const decision = await evaluateStoredSignal(
      makeAssistantToolSignal({
        sourceEventName: "activity.complete",
        contextPayload: {
          requestedMessage: "The completed report is ready.",
          completion: {
            workId: "task-1",
            conversationId: "conv-1",
            recipientPrincipalId: "principal-1",
            owner: "parent_continuation",
          },
        },
      }),
      ["cadet", "platform", "telegram"],
    );

    expect(decision.selectedChannels).toEqual(["cadet", "platform"]);
    expect(decision.renderedCopy.cadet?.body).toBe(
      "The completed report is ready.",
    );
    expect(decision.reasoningSummary).toBe("background_result pass-through");
  });

  test("ordinary maintenance completion keeps assistant-tool routing", async () => {
    const decision = await evaluateStoredSignal(
      makeAssistantToolSignal({
        sourceEventName: "activity.complete",
      }),
      ["cadet", "platform"],
    );

    expect(decision.reasoningSummary).toBe("assistant_tool pass-through");
    expect(decision.selectedChannels).toEqual(["cadet"]);
  });
});

describe("chat.assistant_reply pass-through in notification decision engine", () => {
  beforeEach(() => {});

  test("uses producer-supplied title and body verbatim, no LLM call", async () => {
    const signal = makeAssistantReplySignal();
    const decision = await evaluateStoredSignal(signal, ["cadet", "platform"]);

    expect(decision.shouldNotify).toBe(true);
    expect(decision.renderedCopy.platform?.body).toBe("Here is your answer.");
    expect(decision.renderedCopy.platform?.title).toBe("Assistant");
    expect(decision.reasoningSummary).toBe("assistant_reply pass-through");
    expect(decision.verbatimCopy).toBe(true);
    expect(decision.fallbackUsed).toBe(false);
    expect(decision.confidence).toBe(1.0);
  });

  test("selects local and mobile completion delivery when both are available", async () => {
    const decision = await evaluateStoredSignal(makeAssistantReplySignal(), [
      "cadet",
      "telegram",
      "platform",
    ]);

    expect(decision.selectedChannels).toEqual(["cadet", "platform"]);
    expect(decision.shouldNotify).toBe(true);
  });

  test("delivers locally when mobile push is unavailable", async () => {
    const decision = await evaluateStoredSignal(makeAssistantReplySignal(), [
      "cadet",
      "telegram",
    ]);

    expect(decision.selectedChannels).toEqual(["cadet"]);
    expect(decision.shouldNotify).toBe(true);
  });

  test("does not reroute a completion to unrelated external channels", async () => {
    const decision = await evaluateStoredSignal(makeAssistantReplySignal(), [
      "telegram",
    ]);

    expect(decision.selectedChannels).toEqual([]);
    expect(decision.shouldNotify).toBe(false);
  });

  test("seeds rendered copy for every available channel, not just the selected one", async () => {
    // A channel added to COMPLETION_CHANNELS (or appended by a
    // downstream guard) inherits the verbatim copy instead of falling back.
    const available: NotificationChannel[] = ["cadet", "telegram", "platform"];
    const decision = await evaluateStoredSignal(
      makeAssistantReplySignal(),
      available,
    );

    for (const ch of available) {
      expect(decision.renderedCopy[ch]?.body).toBe("Here is your answer.");
      expect(decision.renderedCopy[ch]?.title).toBe("Assistant");
      expect(decision.conversationActions?.[ch]?.action).toBe("start_new");
    }
  });

  test("derives the title from the body when requestedTitle is not supplied", async () => {
    const signal = makeAssistantReplySignal({
      contextPayload: {
        requestedMessage: "First sentence. Second sentence follows here.",
      },
    });
    const decision = await evaluateStoredSignal(signal, ["platform"]);

    expect(decision.renderedCopy.platform?.title).toBe("First sentence.");
  });

  test("uses the producer-supplied dedupeKey", async () => {
    const signal = makeAssistantReplySignal({
      dedupeKey: "chat.assistant_reply:conv-1:msg-1",
    });
    const decision = await evaluateStoredSignal(signal, ["platform"]);

    expect(decision.dedupeKey).toBe("chat.assistant_reply:conv-1:msg-1");
  });

  test("falls back to the signal id when the producer supplies no dedupeKey", async () => {
    const signal = makeAssistantReplySignal();
    const decision = await evaluateStoredSignal(signal, ["platform"]);

    expect(decision.dedupeKey).toBe(signal.signalId);
  });

  test("threads contextPayload.deepLinkMetadata through to decision.deepLinkTarget", async () => {
    const signal = makeAssistantReplySignal({
      contextPayload: {
        requestedMessage: "Here is your answer.",
        deepLinkMetadata: { conversationId: "conv-1" },
      },
    });
    const decision = await evaluateStoredSignal(signal, ["platform"]);

    expect(decision.deepLinkTarget).toEqual({ conversationId: "conv-1" });
  });

  test("persists the decision", async () => {
    const signal = makeAssistantReplySignal();
    const decision = await evaluateStoredSignal(signal, ["platform"]);

    expect(decision.persistedDecisionId).toBeDefined();
    const persistedDecisions = getDb()
      .select()
      .from(notificationDecisions)
      .all();
    expect(persistedDecisions.length).toBe(1);
    expect(persistedDecisions[0]?.notificationEventId).toBe(signal.signalId);
    expect(persistedDecisions[0]?.reasoningSummary).toBe(
      "assistant_reply pass-through",
    );
  });

  test("an empty body skips the pass-through branch entirely", async () => {
    const signal = makeAssistantReplySignal({
      contextPayload: { requestedMessage: "   ", requestedTitle: "Assistant" },
    });
    const previousSendMessage = providerSendMessage;
    let providerCalled = false;
    providerSendMessage = async () => {
      providerCalled = true;
      return {};
    };

    try {
      const decision = await evaluateStoredSignal(signal, ["platform"]);

      expect(providerCalled).toBe(true);
      expect(decision.verbatimCopy).toBeUndefined();
      expect(decision.reasoningSummary).not.toBe(
        "assistant_reply pass-through",
      );
    } finally {
      providerSendMessage = previousSendMessage;
    }
  });
});

describe("recipient notes injection (ACL from gateway, notes joined locally)", () => {
  test("injects the guardian's local notes, resolved via the gateway contactId", async () => {
    guardianDeliveryFixture = [{ contactId: "contact-42" }];
    upsertContact({
      id: "contact-42",
      displayName: "Alex",
      notes: "Prefers terse updates.",
    });

    let capturedSystemPrompt: string | undefined;
    providerSendMessage = async (_messages, opts) => {
      capturedSystemPrompt = opts.systemPrompt;
      return {};
    };

    await evaluateStoredSignal(makeLlmSignal(), ["cadet"]);

    expect(capturedSystemPrompt).toContain("<recipient-context>");
    expect(capturedSystemPrompt).toContain("Prefers terse updates.");
  });

  test("omits recipient context when no guardian is bound", async () => {
    guardianDeliveryFixture = [];
    deleteContact("contact-42");
    deleteContact(GUARDIAN_CONTACT_ID);

    let capturedSystemPrompt: string | undefined;
    providerSendMessage = async (_messages, opts) => {
      capturedSystemPrompt = opts.systemPrompt;
      return {};
    };

    await evaluateStoredSignal(makeLlmSignal(), ["cadet"]);

    expect(capturedSystemPrompt).not.toContain("<recipient-context>");
  });
});

describe("decision tool title field specification", () => {
  test("pins the length, form, and no-echo constraints in the tool schema", async () => {
    guardianDeliveryFixture = [];
    deleteContact("contact-42");
    deleteContact(GUARDIAN_CONTACT_ID);

    let capturedTools: unknown[] | undefined;
    providerSendMessage = async (_messages, opts) => {
      capturedTools = opts.tools;
      return {};
    };

    await evaluateStoredSignal(makeLlmSignal(), ["cadet"]);

    const tool = z
      .looseObject({
        input_schema: z.looseObject({
          properties: z.looseObject({
            renderedCopy: z.looseObject({
              properties: z.record(
                z.string(),
                z.looseObject({
                  properties: z.looseObject({
                    title: z.looseObject({ description: z.string() }),
                  }),
                }),
              ),
            }),
          }),
        }),
      })
      .parse(capturedTools?.[0]);
    const description =
      tool.input_schema.properties.renderedCopy.properties.cadet.properties
        .title.description;

    expect(description).toContain("2 to 6 words");
    expect(description).toContain("40 characters");
    // The title carries a bell row on its own, so it states the outcome
    // rather than naming a topic the body then explains.
    expect(description).toContain("WHAT HAPPENED or WHAT IS NEEDED");
    expect(description).toContain("Lead with the outcome");
    expect(description).toContain("Do NOT restate the body word for word");
    expect(description).toContain("no markdown");
    expect(description).toContain("Missing context");
    expect(description.match(/NOT '/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});

describe("title normalization", () => {
  /** Run the LLM path with the given channel copy and return the kept title. */
  async function titleFromModelCopy(
    title: string,
    body: string,
  ): Promise<string | undefined> {
    guardianDeliveryFixture = [];
    deleteContact("contact-42");
    deleteContact(GUARDIAN_CONTACT_ID);
    const previousSendMessage = providerSendMessage;
    providerSendMessage = async () => ({});
    toolUseBlock = {
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "model decision",
        dedupeKey: "title-normalization-test",
        renderedCopy: { cadet: { title, body } },
      },
    };

    try {
      const decision = await evaluateStoredSignal(makeLlmSignal(), ["cadet"]);
      return decision.renderedCopy.cadet?.title;
    } finally {
      toolUseBlock = null;
      providerSendMessage = previousSendMessage;
    }
  }

  test("replaces a model title that restates the body with a derived one", async () => {
    const title = "The staging deploy finished and the build is live.";
    const body = `Deploy complete. ${title}`;

    expect(await titleFromModelCopy(title, body)).toBe("Deploy complete.");
  });

  test("keeps a clean model title verbatim", async () => {
    expect(
      await titleFromModelCopy(
        "Staging Deploy Status",
        "The staging deploy finished.",
      ),
    ).toBe("Staging Deploy Status");
  });

  test("truncates a model title longer than 40 characters", async () => {
    const kept = await titleFromModelCopy(
      "Quarterly Infrastructure Migration Status Report",
      "The migration is on track for the quarter.",
    );

    expect(kept).toBe("Quarterly Infrastructure Migration");
    expect(kept?.length).toBeLessThanOrEqual(40);
  });

  test("strips markdown from a model title", async () => {
    expect(
      await titleFromModelCopy(
        "**Deploy Status**",
        "The staging deploy finished.",
      ),
    ).toBe("Deploy Status");
  });

  test("replaces a pass-through requestedTitle that stutters against the body", async () => {
    const requestedTitle = "The nightly backup finished without any errors.";
    const signal = makeAssistantToolSignal({
      contextPayload: {
        requestedMessage: `Backup finished. ${requestedTitle}`,
        requestedTitle,
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.renderedCopy.cadet?.title).toBe("Backup finished.");
  });
});

function makeScheduleResultSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-schedule-result-test-1",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "conv-schedule-run",
    sourceEventName: "schedule.result",
    contextPayload: {
      requestedMessage: "- **3 new emails**\n- `deploy.sh` failed overnight",
      requestedTitle: "Morning briefing",
      scheduleName: "Morning briefing",
      scheduleId: "sched-1",
    },
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

describe("schedule.result pass-through in notification decision engine", () => {
  beforeEach(() => {});

  test("carries the run's own output verbatim rather than rewriting it", async () => {
    // The whole value of this notification is the digest itself. The
    // classifier compresses a signal into a short alert, which would throw
    // away the content the user set the schedule up to receive.
    const decision = await evaluateStoredSignal(makeScheduleResultSignal(), [
      "cadet",
      "platform",
    ]);

    expect(decision.renderedCopy.cadet?.body).toBe(
      "- **3 new emails**\n- `deploy.sh` failed overnight",
    );
    expect(decision.renderedCopy.cadet?.title).toBe("Morning briefing");
    expect(decision.reasoningSummary).toBe("schedule_result pass-through");
    expect(decision.verbatimCopy).toBe(true);
    expect(decision.fallbackUsed).toBe(false);
  });

  test("delivers to the notification center as well as push", async () => {
    // Unlike an unseen chat reply, a scheduled run's output has no
    // conversation the user is already in. `cadet` is where it persists.
    const decision = await evaluateStoredSignal(makeScheduleResultSignal(), [
      "cadet",
      "telegram",
      "platform",
    ]);

    expect(decision.selectedChannels).toEqual(["cadet", "platform"]);
    expect(decision.shouldNotify).toBe(true);
  });

  test("still reaches the inbox when push is unavailable", async () => {
    const decision = await evaluateStoredSignal(makeScheduleResultSignal(), [
      "cadet",
      "telegram",
    ]);

    expect(decision.selectedChannels).toEqual(["cadet"]);
    expect(decision.shouldNotify).toBe(true);
  });
});

const SCHEDULER_OWNED_REPORT = [
  "# Daily briefing",
  "",
  "## Overnight",
  "- Calendar is clear until 10:00.",
  "- Two pull requests are waiting on review.",
  "",
  "## Account security",
  "- Urgent: a sign-in from a new device needs confirmation before the weekly sync.",
  "",
  "## This week",
  "- Project kickoff on Wednesday.",
  "- Weekly planning on Friday.",
  "- Follow up on the draft status update.",
].join("\n");

function makeSchedulerShareSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-scheduler-share-test-1",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "conv-xyz",
    sourceEventName: "assistant.share",
    contextPayload: {
      requestedMessage: SCHEDULER_OWNED_REPORT,
      requestedBySource: "scheduler",
      requestedTitle: "Your day",
    },
    attentionHints: {
      requiresAction: true,
      urgency: "high",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

describe("scheduler requested-message pass-through in notification decision engine", () => {
  beforeEach(() => {});

  test("keeps a scheduler-owned report verbatim on every urgency-selected channel", async () => {
    const available: NotificationChannel[] = ["cadet", "telegram", "platform"];
    const decision = await evaluateStoredSignal(
      makeSchedulerShareSignal(),
      available,
    );

    expect(decision.shouldNotify).toBe(true);
    expect(decision.selectedChannels).toEqual(available);
    expect(decision.reasoningSummary).toBe(
      "scheduler requested-message pass-through",
    );
    expect(decision.verbatimCopy).toBe(true);
    expect(decision.fallbackUsed).toBe(false);
    for (const ch of available) {
      expect(decision.renderedCopy[ch]?.title).toBe("Your day");
      expect(decision.renderedCopy[ch]?.body).toBe(SCHEDULER_OWNED_REPORT);
      expect(decision.renderedCopy[ch]?.conversationSeedMessage).toBe(
        SCHEDULER_OWNED_REPORT,
      );
    }
  });

  test("copies the complete report onto the urgency-narrowed channel set", async () => {
    const available: NotificationChannel[] = ["cadet", "telegram", "platform"];
    const decision = await evaluateStoredSignal(
      makeSchedulerShareSignal({
        attentionHints: {
          requiresAction: false,
          urgency: "medium",
          isAsyncBackground: true,
          visibleInSourceNow: false,
        },
      }),
      available,
    );

    expect(decision.shouldNotify).toBe(true);
    expect(decision.selectedChannels).toEqual(["cadet"]);
    expect(decision.reasoningSummary).toBe(
      "scheduler requested-message pass-through",
    );
    expect(decision.renderedCopy.cadet?.body).toBe(SCHEDULER_OWNED_REPORT);
    expect(decision.renderedCopy.cadet?.conversationSeedMessage).toBe(
      SCHEDULER_OWNED_REPORT,
    );
    expect(decision.renderedCopy.telegram?.body).toBe(SCHEDULER_OWNED_REPORT);
    expect(decision.renderedCopy.platform?.body).toBe(SCHEDULER_OWNED_REPORT);
  });

  test("leaves an unowned scheduler requestedMessage on the model path", async () => {
    const previousSendMessage = providerSendMessage;
    let providerCalled = false;
    providerSendMessage = async () => {
      providerCalled = true;
      return {};
    };

    try {
      const decision = await evaluateStoredSignal(
        makeSchedulerShareSignal({
          contextPayload: {
            requestedMessage: SCHEDULER_OWNED_REPORT,
            requestedTitle: "Your day",
          },
        }),
        ["cadet", "telegram", "platform"],
      );

      expect(providerCalled).toBe(true);
      expect(decision.verbatimCopy).toBeUndefined();
      expect(decision.reasoningSummary).not.toBe(
        "scheduler requested-message pass-through",
      );
    } finally {
      providerSendMessage = previousSendMessage;
    }
  });

  test("leaves scheduler notify-mode without the ownership marker on the model path", async () => {
    const previousSendMessage = providerSendMessage;
    let providerCalled = false;
    providerSendMessage = async () => {
      providerCalled = true;
      return {};
    };

    try {
      const decision = await evaluateStoredSignal(
        {
          signalId: "sig-schedule-notify-test-1",
          createdAt: Date.now(),
          sourceChannel: "scheduler",
          sourceContextId: "sched-notify-1",
          sourceEventName: "schedule.notify",
          contextPayload: {
            scheduleId: "sched-notify-1",
            label: "Take out the trash",
            message: "Take out the trash",
          },
          attentionHints: {
            requiresAction: true,
            urgency: "high",
            isAsyncBackground: false,
            visibleInSourceNow: false,
          },
        },
        ["cadet", "telegram", "platform"],
      );

      expect(providerCalled).toBe(true);
      expect(decision.verbatimCopy).toBeUndefined();
      expect(decision.reasoningSummary).not.toBe(
        "scheduler requested-message pass-through",
      );
      expect(decision.reasoningSummary).not.toBe(
        "schedule_result pass-through",
      );
    } finally {
      providerSendMessage = previousSendMessage;
    }
  });
});

/**
 * Focused tests for conversation candidate validation in the notification decision
 * engine. Validates that:
 * - Valid reuse targets pass validation
 * - Invalid reuse targets are rejected and downgraded to start_new
 * - Candidate context is structurally correct and auditable
 */

// -- Helpers -----------------------------------------------------------------

function makeCandidate(
  overrides?: Partial<ConversationCandidate>,
): ConversationCandidate {
  return {
    conversationId: "conv-default",
    title: "Test Thread",
    updatedAt: Date.now(),
    latestSourceEventName: "test.event",
    channel: "cadet",
    ...overrides,
  };
}

/**
 * Simple candidate ID check equivalent to the removed isValidCandidateId.
 * Used in tests to verify candidate matching semantics.
 */
function isCandidateIdPresent(
  id: string,
  candidates: ConversationCandidate[],
): boolean {
  return candidates.some((c) => c.conversationId === id);
}

// -- Tests -------------------------------------------------------------------

describe("conversation candidate validation", () => {
  describe("candidate ID matching", () => {
    test("returns true when conversationId matches a candidate", () => {
      const candidates = [
        makeCandidate({ conversationId: "conv-001" }),
        makeCandidate({ conversationId: "conv-002" }),
      ];

      expect(isCandidateIdPresent("conv-001", candidates)).toBe(true);
      expect(isCandidateIdPresent("conv-002", candidates)).toBe(true);
    });

    test("returns false when conversationId does not match any candidate", () => {
      const candidates = [makeCandidate({ conversationId: "conv-001" })];

      expect(isCandidateIdPresent("conv-999", candidates)).toBe(false);
    });

    test("returns false for empty candidate list", () => {
      expect(isCandidateIdPresent("conv-001", [])).toBe(false);
    });

    test("returns false for empty string conversationId", () => {
      const candidates = [makeCandidate({ conversationId: "conv-001" })];

      expect(isCandidateIdPresent("", candidates)).toBe(false);
    });

    test("matching is exact (no substring or prefix matching)", () => {
      const candidates = [makeCandidate({ conversationId: "conv-001" })];

      expect(isCandidateIdPresent("conv-00", candidates)).toBe(false);
      expect(isCandidateIdPresent("conv-0011", candidates)).toBe(false);
      expect(isCandidateIdPresent("CONV-001", candidates)).toBe(false);
    });
  });

  describe("candidate metadata structure", () => {
    test("candidate without guardian context has no optional fields", () => {
      const candidate = makeCandidate();

      expect(candidate.guardianContext).toBeUndefined();
    });

    test("candidate with guardian context includes pending counts", () => {
      const candidate = makeCandidate({
        guardianContext: { pendingUnresolvedRequestCount: 3 },
      });

      expect(candidate.guardianContext?.pendingUnresolvedRequestCount).toBe(3);
    });

    test("candidate with null title is valid", () => {
      const candidate = makeCandidate({ title: null });
      expect(candidate.title).toBeNull();
    });

    test("candidate with null latestSourceEventName is valid", () => {
      const candidate = makeCandidate({ latestSourceEventName: null });
      expect(candidate.latestSourceEventName).toBeNull();
    });
  });

  describe("conversation action downgrade semantics", () => {
    test("start_new action does not require a conversationId", () => {
      const action: ConversationAction = { action: "start_new" };
      expect(action.action).toBe("start_new");
      expect("conversationId" in action).toBe(false);
    });

    test("reuse_existing with valid candidate is accepted via validateConversationActions", () => {
      const candidateSet: ConversationCandidateSet = {
        cadet: [makeCandidate({ conversationId: "conv-valid" })],
      };

      const result = validateConversationActions(
        { cadet: { action: "reuse_existing", conversationId: "conv-valid" } },
        ["cadet"],
        candidateSet,
      );

      expect(result.cadet?.action).toBe("reuse_existing");
      if (result.cadet?.action === "reuse_existing") {
        expect(result.cadet.conversationId).toBe("conv-valid");
      }
    });

    test("reuse_existing with invalid candidate is downgraded to start_new", () => {
      const candidateSet: ConversationCandidateSet = {
        cadet: [makeCandidate({ conversationId: "conv-valid" })],
      };

      const result = validateConversationActions(
        { cadet: { action: "reuse_existing", conversationId: "conv-hacked" } },
        ["cadet"],
        candidateSet,
      );

      expect(result.cadet?.action).toBe("start_new");
    });

    test("reuse_existing with empty candidate set is downgraded to start_new", () => {
      const result = validateConversationActions(
        { cadet: { action: "reuse_existing", conversationId: "conv-any" } },
        ["cadet"],
        undefined,
      );

      expect(result.cadet?.action).toBe("start_new");
    });
  });

  describe("candidate set per channel", () => {
    test("channels without candidates result in empty map entries", () => {
      const candidateMap: ConversationCandidateSet = {};

      // When no candidates exist for cadet, the map has no entry
      expect(candidateMap.cadet).toBeUndefined();
    });

    test("candidate set preserves channel association via validateConversationActions", () => {
      const cadetCandidates = [
        makeCandidate({
          conversationId: "conv-v1",
          channel: "cadet",
        }),
      ];
      const telegramCandidates = [
        makeCandidate({
          conversationId: "conv-t1",
          channel: "telegram",
        }),
      ];

      const candidateSet: ConversationCandidateSet = {
        cadet: cadetCandidates,
        telegram: telegramCandidates,
      };

      // Cadet candidate should not be valid for telegram and vice versa
      const validChannels: NotificationChannel[] = ["cadet", "telegram"];

      const result1 = validateConversationActions(
        { cadet: { action: "reuse_existing", conversationId: "conv-v1" } },
        validChannels,
        candidateSet,
      );
      expect(result1.cadet?.action).toBe("reuse_existing");

      const result2 = validateConversationActions(
        { cadet: { action: "reuse_existing", conversationId: "conv-t1" } },
        validChannels,
        candidateSet,
      );
      expect(result2.cadet?.action).toBe("start_new");

      const result3 = validateConversationActions(
        { telegram: { action: "reuse_existing", conversationId: "conv-t1" } },
        validChannels,
        candidateSet,
      );
      expect(result3.telegram?.action).toBe("reuse_existing");

      const result4 = validateConversationActions(
        { telegram: { action: "reuse_existing", conversationId: "conv-v1" } },
        validChannels,
        candidateSet,
      );
      expect(result4.telegram?.action).toBe("start_new");
    });
  });
});

afterEach(() => {
  configuredProvider = undefined;
  seedIdentity(null);
  toolUseBlock = null;
  setGuardian(undefined);
});

function makeSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-fallback-guardian-1",
    createdAt: Date.now(),
    sourceChannel: "phone",
    sourceContextId: "call-session-1",
    sourceEventName: "guardian.question",
    contextPayload: {
      questionText: "What is the gate code?",
    },
    attentionHints: {
      requiresAction: true,
      urgency: "high",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

describe("notification decision fallback copy", () => {
  beforeEach(() => {
    configuredProvider = null;
    toolUseBlock = null;
  });

  test("uses human-friendly template copy for guardian.question", async () => {
    const signal = makeSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(true);
    expect(decision.renderedCopy.cadet?.title).toBe("Guardian Question");
    expect(decision.renderedCopy.cadet?.body).toBe("What is the gate code?");
    expect(decision.renderedCopy.cadet?.title).not.toBe("guardian.question");
    expect(decision.renderedCopy.cadet?.body).not.toContain(
      "Action required: guardian.question",
    );
  });

  test("a question's copy carries no reply mechanics on any channel", async () => {
    const signal = makeSignal({
      contextPayload: {
        requestId: "req-pending-1",
        questionText: "What is the gate code?",
        requestCode: "A1B2C3",
        requestKind: "pending_question",
        callSessionId: "call-1",
        activeGuardianRequestCount: 1,
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    expect(decision.fallbackUsed).toBe(true);
    // The typed-reply instruction rides in the card's plainTextFallback and
    // joins the text only where a transport sends it without buttons.
    for (const channel of ["cadet", "telegram"] as const) {
      expect(decision.renderedCopy[channel]?.body).toBe(
        "What is the gate code?",
      );
      expect(decision.renderedCopy[channel]?.conversationSeedMessage).toBe(
        "What is the gate code?",
      );
    }
  });

  test("a question is pinned to its own words, whatever the model wrote about codes", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["telegram"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          telegram: {
            title: "Guardian Question",
            body: 'Reference code: A1B2C3. Reply "A1B2C3 approve" or "A1B2C3 reject".',
          },
        },
        dedupeKey: "guardian-question-wrong-instructions-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-pending-approve-phrasing",
        questionText: "What is the gate code?",
        requestCode: "A1B2C3",
        requestKind: "pending_question",
        callSessionId: "call-1",
        activeGuardianRequestCount: 1,
      },
    });

    const decision = await evaluateStoredSignal(signal, ["telegram"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.telegram?.body).toBe("What is the gate code?");
  });

  test("model-authored approval mechanics are stripped from a tool-grant request", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["telegram"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          telegram: {
            title: "Guardian Question",
            body: 'Allow running host_bash?\n\nReference code: A1B2C3. Reply "A1B2C3 approve" or "A1B2C3 reject".',
          },
        },
        dedupeKey: "guardian-question-tool-approval-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-1",
        questionText: "Allow running host_bash?",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const decision = await evaluateStoredSignal(signal, ["telegram"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.telegram?.body).toBe(
      "Allow running host_bash?",
    );
  });

  test("a paraphrased directive and a 'use reference code' sentence are stripped too", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Guardian Question",
            body: 'Allow running host_bash? Reply "A1B2C3 approve" to allow it. Use reference code A1B2C3 for this request.',
          },
        },
        dedupeKey: "guardian-question-paraphrase-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-3",
        questionText: "Allow running host_bash?",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.cadet?.body).toBe("Allow running host_bash?");
  });

  test("a model title that is only mechanics becomes the kind's headline", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Reply A1B2C3 approve",
            body: "Allow running host_bash?",
          },
        },
        dedupeKey: "guardian-question-title-mechanics-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-title",
        questionText: "Allow running host_bash?",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(false);
    // The banner shows the title, so the code cannot survive there either.
    expect(decision.renderedCopy.cadet?.title).toBe("Guardian Question");
    expect(decision.renderedCopy.cadet?.body).toBe("Allow running host_bash?");
  });

  test("copy that was nothing but mechanics becomes the request's own question", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["telegram"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          telegram: {
            title: "Guardian Question",
            body: 'Reference code: A1B2C3. Reply "A1B2C3 <your answer>".',
          },
        },
        dedupeKey: "guardian-question-approval-removes-answer-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-2",
        questionText: "Allow running host_bash?",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const decision = await evaluateStoredSignal(signal, ["telegram"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.telegram?.body).toBe(
      "Allow running host_bash?",
    );
  });

  test("every channel gets the same code-free copy for an approval request", async () => {
    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-slack-1",
        questionText: "Approve tool: bash (requested by Alice)",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "bash",
      },
    });

    const decision = await evaluateStoredSignal(signal, [
      "cadet",
      "telegram",
      "slack",
    ]);

    expect(decision.fallbackUsed).toBe(true);
    for (const channel of ["cadet", "telegram", "slack"] as const) {
      expect(decision.renderedCopy[channel]?.body).toBe(
        "Approve tool: bash (requested by Alice)",
      );
    }
  });

  test("slack copy strips LLM-authored approval-code phrasing for approval requests", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["slack"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          slack: {
            title: "Tool Grant Request",
            body: "Alice is asking to run ls /tmp.",
            deliveryText:
              'Alice is asking to run ls /tmp.\nApproval code: A1B2C3\nReference code: A1B2C3. Reply "A1B2C3 approve" or "A1B2C3 reject".',
          },
        },
        dedupeKey: "guardian-question-slack-llm-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-slack-2",
        questionText: "Approve tool: bash — ls /tmp (requested by Alice)",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "bash",
      },
    });

    const decision = await evaluateStoredSignal(signal, ["slack"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.slack?.deliveryText).toBe(
      "Alice is asking to run ls /tmp.",
    );
    expect(decision.renderedCopy.slack?.body).toBe(
      "Alice is asking to run ls /tmp.",
    );
  });

  test("a slack answer-mode question carries no code either; the instruction rides in the card fallback", async () => {
    const signal = makeSignal({
      contextPayload: {
        requestId: "req-pending-slack-1",
        questionText: "What is the gate code?",
        requestCode: "A1B2C3",
        requestKind: "pending_question",
        callSessionId: "call-1",
        activeGuardianRequestCount: 1,
      },
    });

    const decision = await evaluateStoredSignal(signal, ["slack"]);

    expect(decision.fallbackUsed).toBe(true);
    expect(decision.renderedCopy.slack?.body).toBe("What is the gate code?");
  });
});

// ── Reply mechanics never ride in copy ───────────────────────────────────

/**
 * The bell detail, the OS banner, the push, and every card with buttons show
 * the ask alone. The typed-reply instruction is the card's plainTextFallback,
 * appended by a transport only when it sends text without buttons, so no
 * channel's composed copy carries it.
 */
describe("guardian copy carries no reply mechanics", () => {
  beforeEach(() => {
    configuredProvider = null;
    toolUseBlock = null;
  });

  test("a question with options reaches the bell as the question and its options, nothing else", async () => {
    const signal = makeSignal({
      sourceChannel: "telegram",
      contextPayload: {
        requestId: "req-ask-bell-1",
        requestCode: "E96831",
        requestKind: "pending_question",
        questionText:
          "When you say it feels too harsh, what is the feeling exactly?",
        options: [
          { id: "heavy", label: "Lines too heavy" },
          { id: "showy", label: "Feels showy" },
          { id: "both", label: "Both, honestly" },
        ],
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    const expectedQuestion =
      "When you say it feels too harsh, what is the feeling exactly?\n\n1. Lines too heavy\n2. Feels showy\n3. Both, honestly";
    // The bell reads the seed; the banner reads the body. Line structure is
    // preserved so the options render as lines rather than one run-on blob.
    expect(decision.renderedCopy.cadet?.conversationSeedMessage).toBe(
      expectedQuestion,
    );
    expect(decision.renderedCopy.cadet?.body).toBe(expectedQuestion);
    expect(decision.renderedCopy.cadet?.deliveryText).toBe(expectedQuestion);
    // The chat channel is the same text: its buttons come from the card
    // context, and a transport without buttons appends the instruction.
    expect(decision.renderedCopy.telegram?.deliveryText).toBe(expectedQuestion);
  });

  test("model-authored code phrasing is stripped from cadet and platform copy", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet", "platform"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Tool Grant Request",
            body: 'Alice is asking to run ls /tmp.\nApproval code: A1B2C3\nReply "A1B2C3 approve" or "A1B2C3 reject".',
            conversationSeedMessage:
              "**Alice** is asking to run `ls /tmp`.\n\nReference code: A1B2C3.",
          },
          platform: {
            title: "Tool Grant Request",
            body: 'Alice is asking to run ls /tmp. Reply "A1B2C3 approve" or "A1B2C3 reject".',
          },
        },
        dedupeKey: "guardian-question-cadet-llm-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal({
      contextPayload: {
        requestId: "req-grant-cadet-1",
        questionText: "Approve tool: bash (requested by Alice)",
        requestCode: "A1B2C3",
        requestKind: "tool_grant_request",
        toolName: "bash",
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet", "platform"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.cadet?.body).toBe(
      "Alice is asking to run ls /tmp.",
    );
    expect(decision.renderedCopy.cadet?.conversationSeedMessage).toBe(
      "**Alice** is asking to run `ls /tmp`.",
    );
    expect(decision.renderedCopy.platform?.body).toBe(
      "Alice is asking to run ls /tmp.",
    );
  });
});

// ── Access-request instruction enforcement ──────────────────────────────

describe("access-request instruction enforcement", () => {
  beforeEach(() => {
    configuredProvider = null;
    toolUseBlock = null;
  });

  function makeAccessRequestSignal(
    overrides?: Partial<NotificationSignal>,
  ): NotificationSignal {
    return {
      signalId: "sig-access-req-1",
      createdAt: Date.now(),
      sourceChannel: "telegram",
      sourceContextId: "tg-session-1",
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Alice",
        requestCode: "A1B2C3",
        sourceChannel: "telegram",
      },
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
      ...overrides,
    };
  }

  test("fallback copy carries the requester context and no reply mechanics", async () => {
    const signal = makeAccessRequestSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet", "telegram"]);

    expect(decision.fallbackUsed).toBe(true);
    for (const channel of ["cadet", "telegram"] as const) {
      const body = decision.renderedCopy[channel]?.body ?? "";
      expect(body).toContain("Alice");
      expect(body).not.toContain("A1B2C3");
      // Context, not mechanics: no surface offers an invite button.
      expect(body).toContain('Reply "open invite flow"');
    }
  });

  test("model copy with no mechanics keeps its text and gains the invite sentence", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Access Request",
            body: "Someone wants access to your assistant.",
          },
        },
        dedupeKey: "access-req-missing-code",
        confidence: 0.9,
      },
    };

    const signal = makeAccessRequestSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.cadet?.body).toBe(
      'Someone wants access to your assistant.\nReply "open invite flow" to start Trusted Contacts invite flow.',
    );
  });

  test("model-authored code directives are stripped, leaving the ask", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Access Request",
            body: 'Alice wants access. Reply "A1B2C3 approve" or "A1B2C3 reject".',
          },
        },
        dedupeKey: "access-req-missing-invite",
        confidence: 0.9,
      },
    };

    const signal = makeAccessRequestSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.cadet?.body).toBe(
      'Alice wants access.\nReply "open invite flow" to start Trusted Contacts invite flow.',
    );
  });

  test("the code directive is stripped from model copy and the invite directive stays", async () => {
    const fullBody =
      'Alice wants access.\nReply "A1B2C3 verify" to send them a verification code, "A1B2C3 trust" to trust them without one, "A1B2C3 reject" to leave them unverified, or "A1B2C3 block" to block them.\nReply "open invite flow" to start Trusted Contacts invite flow.';
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Access Request",
            body: fullBody,
          },
        },
        dedupeKey: "access-req-already-valid",
        confidence: 0.9,
      },
    };

    const signal = makeAccessRequestSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.cadet?.body).toBe(
      'Alice wants access.\nReply "open invite flow" to start Trusted Contacts invite flow.',
    );
  });

  test("the strip covers deliveryText and conversationSeedMessage too", async () => {
    const withMechanics =
      'Someone wants access.\nReply "A1B2C3 trust" to trust them, "A1B2C3 reject" to leave them unverified, or "A1B2C3 block" to block them.';
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["telegram"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          telegram: {
            title: "Access Request",
            body: withMechanics,
            deliveryText: withMechanics,
            conversationSeedMessage: withMechanics,
          },
        },
        dedupeKey: "access-req-multi-field",
        confidence: 0.9,
      },
    };

    const signal = makeAccessRequestSignal();
    const decision = await evaluateStoredSignal(signal, ["telegram"]);

    const expected =
      'Someone wants access.\nReply "open invite flow" to start Trusted Contacts invite flow.';
    expect(decision.renderedCopy.telegram?.body).toBe(expected);
    expect(decision.renderedCopy.telegram?.deliveryText).toBe(expected);
    expect(decision.renderedCopy.telegram?.conversationSeedMessage).toBe(
      expected,
    );
  });

  test("model copy that leaves the invite sentence out gets it appended", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["telegram"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          telegram: {
            title: "Access Request",
            body: "Alice wants access.",
            deliveryText: "Alice wants access.",
          },
        },
        dedupeKey: "access-req-invite-ensured",
        confidence: 0.9,
      },
    };

    const decision = await evaluateStoredSignal(makeAccessRequestSignal(), [
      "telegram",
    ]);

    expect(decision.fallbackUsed).toBe(false);
    const expected =
      'Alice wants access.\nReply "open invite flow" to start Trusted Contacts invite flow.';
    expect(decision.renderedCopy.telegram?.body).toBe(expected);
    expect(decision.renderedCopy.telegram?.deliveryText).toBe(expected);
    expect(decision.renderedCopy.telegram?.title).toBe("Access Request");
  });

  test("the invite directive stays even when the request has no code", async () => {
    configuredProvider = {
      sendMessage: async () => ({ content: [] }),
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision",
        renderedCopy: {
          cadet: {
            title: "Access Request",
            body: 'Someone wants access to your assistant.\nReply "open invite flow" to start Trusted Contacts invite flow.',
          },
        },
        dedupeKey: "access-req-no-code-invite",
        confidence: 0.9,
      },
    };

    const signal = makeAccessRequestSignal({
      contextPayload: {
        senderIdentifier: "Alice",
        sourceChannel: "telegram",
        // No requestCode
      },
    });
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.cadet?.body).toBe(
      'Someone wants access to your assistant.\nReply "open invite flow" to start Trusted Contacts invite flow.',
    );
  });
});

/**
 * A question is the one payload whose copy cannot be composed: the guardian is
 * choosing between the words it carries. The engine replaces title / body /
 * deliveryText wholesale with the model's version, which is how a question
 * reached a channel as a summary of itself with its options missing.
 */
describe("ask_question copy is pinned to the question", () => {
  const askQuestionSignal = (): NotificationSignal => ({
    signalId: "sig-ask-question-1",
    createdAt: Date.now(),
    sourceChannel: "slack",
    sourceContextId: "conv-1",
    sourceEventName: "guardian.question",
    contextPayload: {
      requestId: "req-ask-1",
      requestCode: "08B619",
      requestKind: "pending_question",
      questionText: "What should I dig into?",
      options: [
        { id: "opt-thread", label: "This Slack thread" },
        { id: "opt-pr", label: "The pull request" },
      ],
    },
    attentionHints: {
      requiresAction: true,
      urgency: "high",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
  });

  beforeEach(() => {
    configuredProvider = { sendMessage: async () => ({ content: [] }) };
    // The tool-use envelope `classifyWithLLM` reads, not the decision fields
    // alone: it takes `toolBlock.input`, and the field names inside must be
    // the ones `validateDecisionOutput` requires. Either mismatch drops the
    // decision to the fallback path, where this suite's own copy is correct
    // and the pin under test never runs.
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["slack"],
        reasoningSummary: "guardian needs to answer",
        dedupeKey: "ask-question-req-ask-1",
        confidence: 0.9,
        renderedCopy: {
          slack: {
            title: "Guardian question",
            body: "Guardian wants to know where to focus",
            deliveryText: "Guardian wants to know where to focus",
          },
        },
      },
    };
  });

  test("the composed paraphrase does not replace the question", async () => {
    const decision = await evaluateStoredSignal(askQuestionSignal(), ["slack"]);

    // Guards the fixture itself: a shape the validator rejects would fall
    // back, and the assertions below would then be testing the fallback copy
    // rather than the pin that overrides a composed paraphrase.
    expect(decision.fallbackUsed).toBe(false);

    const copy = decision.renderedCopy.slack;
    // `deliveryText` is what the Slack adapter sends, ahead of body and title.
    expect(copy?.deliveryText).toContain("What should I dig into?");
    expect(copy?.deliveryText).not.toContain("wants to know where to focus");
    expect(copy?.body).toContain("What should I dig into?");
  });

  test("the options ride along, numbered as the resolver orders them", async () => {
    const decision = await evaluateStoredSignal(askQuestionSignal(), ["slack"]);

    expect(decision.fallbackUsed).toBe(false);
    const delivered = decision.renderedCopy.slack?.deliveryText ?? "";
    expect(delivered).toContain("1. This Slack thread");
    expect(delivered).toContain("2. The pull request");
    // The typed-reply instruction is the card's plainTextFallback, not copy.
    expect(delivered).not.toContain("08B619");
  });

  test("a voice tool approval keeps its composed copy", async () => {
    const signal = askQuestionSignal();
    // A `pending_question` carrying a tool name is an approval, not a
    // question, so composing its copy is correct.
    signal.contextPayload = {
      ...signal.contextPayload,
      toolName: "bash",
      options: undefined,
    };
    const decision = await evaluateStoredSignal(signal, ["slack"]);

    expect(decision.fallbackUsed).toBe(false);
    expect(decision.renderedCopy.slack?.deliveryText).toBe(
      "Guardian wants to know where to focus",
    );
  });
});

describe("identity context in notification decision engine", () => {
  beforeEach(() => {
    configuredProvider = null;
    toolUseBlock = null;
    seedIdentity(null);
    capturedSystemPrompt = undefined;
  });

  test("identity context appears in system prompt when available", async () => {
    seedIdentity("I am Jarvis, a helpful assistant");

    configuredProvider = {
      sendMessage: async (_messages, options) => {
        capturedSystemPrompt = options?.systemPrompt;
        return { content: [] };
      },
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision with identity",
        renderedCopy: {
          cadet: {
            title: "Guardian Question",
            body: "What is the gate code?",
          },
        },
        dedupeKey: "identity-present-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).toContain("<assistant-identity>");
    expect(capturedSystemPrompt).toContain("I am Jarvis, a helpful assistant");
    expect(capturedSystemPrompt).toContain("</assistant-identity>");
  });

  test("identity context is omitted when buildCoreIdentityContext returns null", async () => {
    seedIdentity(null);

    configuredProvider = {
      sendMessage: async (_messages, options) => {
        capturedSystemPrompt = options?.systemPrompt;
        return { content: [] };
      },
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision without identity",
        renderedCopy: {
          cadet: {
            title: "Guardian Question",
            body: "What is the gate code?",
          },
        },
        dedupeKey: "identity-absent-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).not.toContain("<assistant-identity>");
    expect(capturedSystemPrompt).not.toContain("</assistant-identity>");
  });

  test("large identity context is truncated in system prompt", async () => {
    // Create an identity context that exceeds the 2000-char budget
    seedIdentity("A".repeat(3000));

    configuredProvider = {
      sendMessage: async (_messages, options) => {
        capturedSystemPrompt = options?.systemPrompt;
        return { content: [] };
      },
    };
    toolUseBlock = {
      name: "record_notification_decision",
      input: {
        shouldNotify: true,
        selectedChannels: ["cadet"],
        reasoningSummary: "LLM decision with truncated identity",
        renderedCopy: {
          cadet: {
            title: "Guardian Question",
            body: "What is the gate code?",
          },
        },
        dedupeKey: "identity-truncated-test",
        confidence: 0.9,
      },
    };

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).toContain("<assistant-identity>");
    // The identity block should exist but should NOT contain the full 3000-char string
    expect(capturedSystemPrompt).not.toContain("A".repeat(3000));
    // It should contain the truncation marker
    expect(capturedSystemPrompt).toContain("…[truncated]");
    // The identity content within the block should be at most 2000 chars
    const identityMatch = capturedSystemPrompt!.match(
      /<assistant-identity>([\s\S]*?)<\/assistant-identity>/,
    );
    expect(identityMatch).toBeTruthy();
    // The identity block includes the instruction text + the truncated context.
    // Verify the raw identity portion is bounded.
    const identityBlock = identityMatch![1];
    expect(identityBlock).toContain("…[truncated]");
    expect(identityBlock).not.toContain("A".repeat(2001));
  });

  test("fallback path does not include identity context", async () => {
    seedIdentity("I am Jarvis, a helpful assistant");

    // configuredProvider = null forces the fallback path
    configuredProvider = null;

    const signal = makeSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    // Fallback should produce valid copy regardless of identity context
    expect(decision.fallbackUsed).toBe(true);
    expect(decision.shouldNotify).toBe(true);
    expect(decision.renderedCopy.cadet?.title).toBeDefined();
    expect(decision.renderedCopy.cadet?.body).toBeDefined();

    // No LLM call was made so no system prompt was captured
    expect(capturedSystemPrompt).toBeUndefined();
  });
});

const GUARDIAN_CONTACT_ID = "guardian-contact-1";

/** Bind a guardian with the given notes (or no guardian when notes is null). */
function setGuardian(notes: string | null | undefined): void {
  if (notes === undefined) {
    guardianDeliveryFixture = [];
    deleteContact("contact-42");
    deleteContact(GUARDIAN_CONTACT_ID);
    return;
  }
  guardianDeliveryFixture = [{ contactId: GUARDIAN_CONTACT_ID }];
  upsertContact({ id: GUARDIAN_CONTACT_ID, displayName: "Guardian", notes });
}

function setupLLMProvider() {
  configuredProvider = {
    sendMessage: async (_messages, options) => {
      capturedSystemPrompt = options?.systemPrompt;
      return { content: [] };
    },
  };
  toolUseBlock = {
    name: "record_notification_decision",
    input: {
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "LLM decision with recipient context",
      renderedCopy: {
        cadet: {
          title: "Guardian Question",
          body: "What is the gate code?",
        },
      },
      dedupeKey: "recipient-ctx-test",
      confidence: 0.9,
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────

describe("recipient context in notification decision engine", () => {
  beforeEach(() => {
    configuredProvider = null;
    toolUseBlock = null;
    setGuardian(undefined);
    capturedSystemPrompt = undefined;
  });

  test("guardian contact notes appear in system prompt as <recipient-context>", async () => {
    setGuardian("Prefers formal tone. Address as Dr. Smith.");
    setupLLMProvider();

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).toContain("<recipient-context>");
    expect(capturedSystemPrompt).toContain(
      "Prefers formal tone. Address as Dr. Smith.",
    );
    expect(capturedSystemPrompt).toContain("</recipient-context>");
  });

  test("recipient-context is omitted when no guardian exists", async () => {
    setGuardian(undefined);
    setupLLMProvider();

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).not.toContain("<recipient-context>");
    expect(capturedSystemPrompt).not.toContain("</recipient-context>");
  });

  test("recipient-context is omitted when guardian notes are null", async () => {
    setGuardian(null);
    setupLLMProvider();

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).not.toContain("<recipient-context>");
    expect(capturedSystemPrompt).not.toContain("</recipient-context>");
  });

  test("recipient-context is omitted when guardian notes are empty string", async () => {
    setGuardian("");
    setupLLMProvider();

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).not.toContain("<recipient-context>");
    expect(capturedSystemPrompt).not.toContain("</recipient-context>");
  });

  test("large guardian notes are truncated to prevent oversized prompts", async () => {
    setGuardian("N".repeat(3000));
    setupLLMProvider();

    const signal = makeSignal();
    await evaluateStoredSignal(signal, ["cadet"]);

    expect(capturedSystemPrompt).toBeDefined();
    expect(capturedSystemPrompt).toContain("<recipient-context>");
    // Full 3000-char string should NOT appear
    expect(capturedSystemPrompt).not.toContain("N".repeat(3000));
    // Truncation marker should be present
    expect(capturedSystemPrompt).toContain("\u2026[truncated]");

    const match = capturedSystemPrompt!.match(
      /<recipient-context>([\s\S]*?)<\/recipient-context>/,
    );
    expect(match).toBeTruthy();
    const block = match![1];
    expect(block).toContain("\u2026[truncated]");
    // The notes portion within the block should not exceed 2000 chars
    expect(block).not.toContain("N".repeat(2001));
  });

  test("fallback path works correctly without recipient context", async () => {
    setGuardian("Prefers formal tone.");
    // null provider forces fallback path
    configuredProvider = null;

    const signal = makeSignal();
    const decision = await evaluateStoredSignal(signal, ["cadet"]);

    expect(decision.fallbackUsed).toBe(true);
    expect(decision.shouldNotify).toBe(true);
    expect(decision.renderedCopy.cadet?.title).toBeDefined();
    expect(decision.renderedCopy.cadet?.body).toBeDefined();
    // No LLM call, so no system prompt captured
    expect(capturedSystemPrompt).toBeUndefined();
  });

  test("recipient-context appears after user-preferences in prompt", async () => {
    setGuardian("Prefers brief updates.");
    setupLLMProvider();

    const signal = makeSignal();
    await evaluateStoredSignal(
      signal,
      ["cadet"],
      "Notify only for urgent items",
    );

    expect(capturedSystemPrompt).toBeDefined();
    const prefsIdx = capturedSystemPrompt!.indexOf("</user-preferences>");
    const recipientIdx = capturedSystemPrompt!.indexOf("<recipient-context>");
    expect(prefsIdx).toBeGreaterThan(-1);
    expect(recipientIdx).toBeGreaterThan(-1);
    expect(recipientIdx).toBeGreaterThan(prefsIdx);
  });
});

function strategySignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-test-001",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "sess-001",
    sourceEventName: "test.event",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

describe("conversation action validation", () => {
  const validChannels: NotificationChannel[] = ["cadet", "telegram"];
  const candidateSet: ConversationCandidateSet = {
    cadet: [
      {
        conversationId: "conv-001",
        title: "Reminder conversation",
        updatedAt: Date.now(),
        latestSourceEventName: "schedule.notify",
        channel: "cadet",
      },
      {
        conversationId: "conv-002",
        title: "Guardian conversation",
        updatedAt: Date.now(),
        latestSourceEventName: "guardian.question",
        channel: "cadet",
        guardianContext: { pendingUnresolvedRequestCount: 2 },
      },
    ],
    telegram: [
      {
        conversationId: "conv-003",
        title: "Telegram conversation",
        updatedAt: Date.now(),
        latestSourceEventName: "schedule.notify",
        channel: "telegram",
      },
    ],
  };

  test("accepts start_new action", () => {
    const result = validateConversationActions(
      { cadet: { action: "start_new" } },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({ action: "start_new" });
  });

  test("accepts reuse_existing with valid candidate conversationId", () => {
    const result = validateConversationActions(
      { cadet: { action: "reuse_existing", conversationId: "conv-001" } },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({
      action: "reuse_existing",
      conversationId: "conv-001",
    });
  });

  test("downgrades reuse_existing with invalid conversationId to start_new", () => {
    const result = validateConversationActions(
      {
        cadet: { action: "reuse_existing", conversationId: "conv-INVALID" },
      },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({ action: "start_new" });
  });

  test("downgrades reuse_existing without conversationId to start_new", () => {
    const result = validateConversationActions(
      { cadet: { action: "reuse_existing" } },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({ action: "start_new" });
  });

  test("downgrades reuse_existing with empty conversationId to start_new", () => {
    const result = validateConversationActions(
      { cadet: { action: "reuse_existing", conversationId: "  " } },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({ action: "start_new" });
  });

  test("rejects reuse_existing targeting a different channel candidate", () => {
    // conv-003 is a telegram candidate, not a cadet candidate
    const result = validateConversationActions(
      { cadet: { action: "reuse_existing", conversationId: "conv-003" } },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({ action: "start_new" });
  });

  test("ignores conversation actions for channels not in validChannels", () => {
    const result = validateConversationActions(
      { voice: { action: "start_new" } },
      validChannels,
      candidateSet,
    );
    expect(result).toEqual({});
  });

  test("handles null/undefined input gracefully", () => {
    expect(
      validateConversationActions(null, validChannels, candidateSet),
    ).toEqual({});
    expect(
      validateConversationActions(undefined, validChannels, candidateSet),
    ).toEqual({});
  });

  test("handles missing candidate set — all reuse_existing downgrade to start_new", () => {
    const result = validateConversationActions(
      { cadet: { action: "reuse_existing", conversationId: "conv-001" } },
      validChannels,
      undefined,
    );
    expect(result.cadet).toEqual({ action: "start_new" });
  });

  test("supports multiple channels simultaneously", () => {
    const result = validateConversationActions(
      {
        cadet: { action: "reuse_existing", conversationId: "conv-002" },
        telegram: { action: "start_new" },
      },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toEqual({
      action: "reuse_existing",
      conversationId: "conv-002",
    });
    expect(result.telegram).toEqual({ action: "start_new" });
  });

  test("ignores unknown action values", () => {
    const result = validateConversationActions(
      { cadet: { action: "unknown_action" } },
      validChannels,
      candidateSet,
    );
    expect(result.cadet).toBeUndefined();
  });
});

describe("guardian request conversation affinity enforcement", () => {
  function makeDecision(
    overrides?: Partial<NotificationDecision>,
  ): NotificationDecision {
    return {
      shouldNotify: true,
      selectedChannels: ["cadet"],
      reasoningSummary: "test",
      renderedCopy: {
        cadet: { title: "Test", body: "Body" },
      },
      dedupeKey: "test-key",
      confidence: 0.8,
      fallbackUsed: false,
      ...overrides,
    };
  }

  test("guardian.question with callSessionId and no affinity hint forces start_new for cadet", () => {
    const decision = makeDecision();
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "req-1",
        requestCode: "A1B2C3",
        questionText: "What is the gate code?",
        requestKind: "pending_question",
        callSessionId: "call-session-1",
        activeGuardianRequestCount: 1,
      },
    });

    const result = enforceGuardianRequestConversationAffinity(decision, signal);
    expect(result.conversationActions?.cadet).toEqual({
      action: "start_new",
    });
  });

  test("guardian.question with callSessionId and existing affinity hint does not override", () => {
    const decision = makeDecision({
      conversationActions: {
        cadet: { action: "reuse_existing", conversationId: "conv-123" },
      },
    });
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "req-2",
        requestCode: "D4E5F6",
        questionText: "Should I let them in?",
        requestKind: "pending_question",
        callSessionId: "call-session-2",
        activeGuardianRequestCount: 2,
      },
      conversationAffinityHint: { cadet: "conv-123" },
    });

    const result = enforceGuardianRequestConversationAffinity(decision, signal);
    // Should remain unchanged — the affinity hint takes precedence
    expect(result.conversationActions?.cadet).toEqual({
      action: "reuse_existing",
      conversationId: "conv-123",
    });
  });

  test("non-guardian event is not affected by guardian call conversation affinity", () => {
    const decision = makeDecision({
      conversationActions: {
        cadet: { action: "reuse_existing", conversationId: "conv-456" },
      },
    });
    const signal = strategySignal({
      sourceEventName: "schedule.notify",
      contextPayload: { message: "Take out the trash" },
    });

    const result = enforceGuardianRequestConversationAffinity(decision, signal);
    expect(result.conversationActions?.cadet).toEqual({
      action: "reuse_existing",
      conversationId: "conv-456",
    });
  });

  test("guardian.question without callSessionId and no hint still forces start_new", () => {
    const decision = makeDecision({
      conversationActions: {
        cadet: { action: "reuse_existing", conversationId: "conv-catchall" },
      },
    });
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "req-3",
        requestCode: "G7H8I9",
        questionText: "Allow this?",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const result = enforceGuardianRequestConversationAffinity(decision, signal);
    // Un-pinned guardian requests must never reuse an LLM-chosen conversation
    expect(result.conversationActions?.cadet).toEqual({
      action: "start_new",
    });
  });

  test("ingress.access_request without hint forces start_new over LLM reuse", () => {
    const decision = makeDecision({
      conversationActions: {
        cadet: { action: "reuse_existing", conversationId: "conv-catchall" },
      },
    });
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        requestId: "access-req-1",
        senderIdentifier: "Alice",
      },
    });

    const result = enforceGuardianRequestConversationAffinity(decision, signal);
    expect(result.conversationActions?.cadet).toEqual({
      action: "start_new",
    });
  });

  test("ingress.access_request with affinity hint is left to affinity enforcement", () => {
    const decision = makeDecision({
      conversationActions: {
        cadet: { action: "reuse_existing", conversationId: "conv-origin" },
      },
    });
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        requestId: "access-req-2",
        senderIdentifier: "Bob",
      },
      conversationAffinityHint: { cadet: "conv-origin" },
    });

    const result = enforceGuardianRequestConversationAffinity(decision, signal);
    expect(result.conversationActions?.cadet).toEqual({
      action: "reuse_existing",
      conversationId: "conv-origin",
    });
  });

  test("two unrelated un-pinned guardian requests never share a reuse target", () => {
    // Simulates the LUM-2870 catch-all: the LLM offers the same recent
    // guardian conversation as a reuse candidate for two unrelated
    // requests. The guard must force each to start its own conversation.
    const llmDecisionForRequest = () =>
      makeDecision({
        conversationActions: {
          cadet: {
            action: "reuse_existing",
            conversationId: "conv-catchall",
          },
        },
      });

    const accessRequest = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: { requestId: "access-req-3" },
    });
    const toolGrant = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "tool-grant-9",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    for (const signal of [accessRequest, toolGrant]) {
      const result = enforceGuardianRequestConversationAffinity(
        llmDecisionForRequest(),
        signal,
      );
      expect(result.conversationActions?.cadet).toEqual({
        action: "start_new",
      });
    }
  });
});

/**
 * Tests for fire-time routing intent enforcement.
 *
 * Validates that the post-decision enforcement step correctly overrides
 * the decision engine's channel selection based on the routing intent
 * persisted on the reminder at create time.
 */

// -- Helpers -----------------------------------------------------------------

function makeDecision(
  overrides?: Partial<NotificationDecision>,
): NotificationDecision {
  return {
    shouldNotify: true,
    selectedChannels: ["cadet"],
    reasoningSummary: "LLM selected cadet only",
    renderedCopy: {
      cadet: { title: "Reminder", body: "Test reminder" },
    },
    dedupeKey: "routing-test-001",
    confidence: 0.9,
    fallbackUsed: false,
    ...overrides,
  };
}

// -- Tests -------------------------------------------------------------------

describe("routing intent enforcement", () => {
  describe("all_channels intent", () => {
    test("forces selection to all connected channels", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["cadet", "telegram"]);
      expect(enforced.reasoningSummary).toContain(
        "routing_intent=all_channels",
      );
    });

    test("selects all channels even when LLM picked none", () => {
      const decision = makeDecision({ selectedChannels: [] });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      // shouldNotify must be true for enforcement to apply
      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );
      expect(enforced.selectedChannels).toEqual(["cadet", "telegram"]);
    });

    test("does not modify decision when shouldNotify is false", () => {
      const decision = makeDecision({
        shouldNotify: false,
        selectedChannels: [],
      });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );

      expect(enforced.shouldNotify).toBe(false);
      expect(enforced.selectedChannels).toEqual([]);
    });

    test("single connected channel selects that channel", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet"];

      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );
      expect(enforced.selectedChannels).toEqual(["cadet"]);
    });

    test("includes all connected channels in all_channels mode", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet", "telegram", "slack"];

      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["cadet", "telegram", "slack"]);
      expect(enforced.reasoningSummary).toContain(
        "routing_intent=all_channels",
      );
    });

    test("excludes disconnected channels from all_channels", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["cadet", "telegram"]);
      expect(enforced.selectedChannels).not.toContain("slack");
    });
  });

  describe("multi_channel intent", () => {
    test("expands to at least two channels when LLM picked fewer than 2 and 2+ are connected", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "multi_channel",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["cadet", "telegram"]);
      expect(enforced.reasoningSummary).toContain(
        "routing_intent=multi_channel",
      );
    });

    test("does not expand to all channels when 3+ are connected", () => {
      const decision = makeDecision({ selectedChannels: ["telegram"] });
      const connected: NotificationChannel[] = ["cadet", "telegram", "slack"];

      const enforced = enforceRoutingIntent(
        decision,
        "multi_channel",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["telegram", "cadet"]);
      expect(enforced.selectedChannels).not.toContain("slack");
    });

    test("does not override when LLM already picked 2+ channels", () => {
      const decision = makeDecision({
        selectedChannels: ["cadet", "telegram"],
      });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "multi_channel",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["cadet", "telegram"]);
      // No enforcement annotation since decision already satisfied the intent
      expect(enforced.reasoningSummary).not.toContain(
        "routing_intent=multi_channel",
      );
    });

    test("does not expand when only 1 channel is connected", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet"];

      const enforced = enforceRoutingIntent(
        decision,
        "multi_channel",
        connected,
      );

      // Cannot expand to 2+ when only 1 is available
      expect(enforced.selectedChannels).toEqual(["cadet"]);
    });

    test("does not modify decision when shouldNotify is false", () => {
      const decision = makeDecision({
        shouldNotify: false,
        selectedChannels: [],
      });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "multi_channel",
        connected,
      );

      expect(enforced.shouldNotify).toBe(false);
      expect(enforced.selectedChannels).toEqual([]);
    });
  });

  describe("single_channel intent", () => {
    test("does not modify the decision", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "single_channel",
        connected,
      );

      expect(enforced.selectedChannels).toEqual(["cadet"]);
      expect(enforced.reasoningSummary).toBe(decision.reasoningSummary);
    });
  });

  describe("undefined routing intent", () => {
    test("does not modify the decision", () => {
      const decision = makeDecision({ selectedChannels: ["cadet"] });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(decision, undefined, connected);

      expect(enforced.selectedChannels).toEqual(["cadet"]);
    });
  });

  describe("copy generation at fire time", () => {
    test("existing rendered copy is preserved through enforcement", () => {
      const decision = makeDecision({
        selectedChannels: ["cadet"],
        renderedCopy: {
          cadet: { title: "Reminder", body: "Pick up groceries" },
        },
      });
      const connected: NotificationChannel[] = ["cadet", "telegram"];

      const enforced = enforceRoutingIntent(
        decision,
        "all_channels",
        connected,
      );

      // Channels expanded but copy from LLM is preserved
      expect(enforced.selectedChannels).toEqual(["cadet", "telegram"]);
      expect(enforced.renderedCopy.cadet?.body).toBe("Pick up groceries");
    });
  });
});
