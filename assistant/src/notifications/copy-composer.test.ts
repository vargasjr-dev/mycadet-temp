import { describe, expect, test } from "bun:test";

import { composeFallbackCopy, deriveTitle } from "./copy-composer.js";
import type { NotificationSignal } from "./signal.js";
import type { NotificationChannel } from "./types.js";
/**
 * Tests for the notification copy-composer: the fallback path that
 * composeFallbackCopy uses when the LLM is unavailable, the normalization
 * it applies to producer-supplied titles, and the shared deriveTitle
 * utility.
 */

// ── Helpers ───────────────────────────────────────────────────────────

function makeSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: "sig-copy-test-1",
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "ctx-1",
    sourceEventName: "assistant.share",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

const CHANNELS: NotificationChannel[] = ["cadet"];

// ── activity.failed rendering ─────────────────────────────────────────

describe("activity.failed copy", () => {
  function failedSignal(
    contextPayload: Record<string, unknown>,
  ): NotificationSignal {
    return makeSignal({
      sourceEventName: "activity.failed",
      contextPayload,
    });
  }

  test("renders the carried classification message verbatim", () => {
    const copy = composeFallbackCopy(
      failedSignal({
        jobName: "schedule:PR scan",
        errorKind: "model_provider",
        errorMessage: "Agent turn failed (PROVIDER_BILLING)",
        failureSummary:
          "You're out of credits. Add credits in Settings to continue.",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.title).toBe("Background job failed: schedule:PR scan");
    expect(copy.cadet?.body).toBe(
      "You're out of credits. Add credits in Settings to continue.",
    );
  });

  test("an oversized carried summary is bounded", () => {
    const copy = composeFallbackCopy(
      failedSignal({
        jobName: "job",
        errorKind: "model_provider",
        errorMessage: "irrelevant",
        failureSummary: "x".repeat(400),
      }),
      CHANNELS,
    );
    expect((copy.cadet?.body ?? "").length).toBeLessThanOrEqual(303);
    expect(copy.cadet?.body).toEndWith("...");
  });

  test("constant-shaped raw detail never reaches the body", () => {
    const copy = composeFallbackCopy(
      failedSignal({
        jobName: "heartbeat",
        errorKind: "model_provider",
        errorMessage: "Agent turn failed (PROVIDER_BILLING)",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.body).toBe("The model provider did not respond.");
    expect(copy.cadet?.body).not.toContain("PROVIDER_BILLING");
  });

  test("readable raw detail is appended to the kind prose", () => {
    const copy = composeFallbackCopy(
      failedSignal({
        jobName: "watcher",
        errorKind: "exception",
        errorMessage: "The feed endpoint returned an empty document.",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.body).toBe(
      "It stopped with an error. The feed endpoint returned an empty document.",
    );
  });

  test("timeout renders its own prose", () => {
    const copy = composeFallbackCopy(
      failedSignal({
        jobName: "filing",
        errorKind: "timeout",
        errorMessage: "Background job 'filing' timed out after 1800000ms",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.body).toContain("It ran out of time before finishing.");
  });

  test("cost_limit renders its own prose", () => {
    const copy = composeFallbackCopy(
      failedSignal({
        jobName: "schedule:Daily digest",
        errorKind: "cost_limit",
        errorMessage: "",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.body).toContain(
      "It went over its spending limit and was paused.",
    );
  });
});

// ── composeFallbackCopy with requestedMessage ─────────────────────────

describe("composeFallbackCopy honors requestedMessage / requestedTitle", () => {
  test("uses requestedMessage as body and requestedTitle as title", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "Take out the trash",
        requestedTitle: "Household Reminder",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toBe("Take out the trash");
    expect(copy.cadet?.title).toBe("Household Reminder");
    expect(copy.cadet?.conversationSeedMessage).toBe("Take out the trash");
  });

  test("derives title from body when requestedTitle is absent", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "First sentence. Second sentence follows.",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toBe("First sentence. Second sentence follows.");
    expect(copy.cadet?.title).toBe("First sentence.");
  });

  test("derives title from body when requestedTitle is empty string", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "Some message body here",
        requestedTitle: "",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toBe("Some message body here");
    expect(copy.cadet?.title).toBe("Some message body here");
  });

  test("derives title from body when requestedTitle is whitespace", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "Whitespace title test",
        requestedTitle: "   ",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toBe("Whitespace title test");
    expect(copy.cadet?.title).toBe("Whitespace title test");
  });

  test("trims whitespace from requestedMessage", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "  padded message  ",
        requestedTitle: "  padded title  ",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toBe("padded message");
    expect(copy.cadet?.title).toBe("padded title");
  });

  test("populates copy for all requested channels", () => {
    const channels: NotificationChannel[] = ["cadet", "telegram"];
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "Multi-channel test",
        requestedTitle: "Multi Title",
      },
    });
    const copy = composeFallbackCopy(signal, channels);

    expect(copy.cadet?.body).toBe("Multi-channel test");
    expect(copy.cadet?.title).toBe("Multi Title");
    expect(copy.telegram?.body).toBe("Multi-channel test");
    expect(copy.telegram?.title).toBe("Multi Title");
  });

  test("falls through to template when requestedMessage is absent", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.notify",
      contextPayload: {
        message: "Standup time",
        label: "Daily Standup",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Daily Standup");
    expect(copy.cadet?.body).toBe("Standup time");
  });

  test("falls through to template when requestedMessage is empty string", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.notify",
      contextPayload: {
        requestedMessage: "",
        message: "Standup time",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Reminder");
    expect(copy.cadet?.body).toBe("Standup time");
  });

  test("falls through to template when requestedMessage is whitespace", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.notify",
      contextPayload: {
        requestedMessage: "   ",
        message: "Standup time",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Reminder");
    expect(copy.cadet?.body).toBe("Standup time");
  });

  test("falls through to generic copy when no requestedMessage and no template match", () => {
    const signal = makeSignal({
      sourceEventName: "unknown.event",
      contextPayload: {},
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Notification");
    expect(copy.cadet?.body).toBe("");
  });

  test("requestedMessage takes priority over event-name template", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.notify",
      contextPayload: {
        requestedMessage: "User-supplied content",
        requestedTitle: "User Title",
        message: "Template message field",
        label: "Template label field",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toBe("User-supplied content");
    expect(copy.cadet?.title).toBe("User Title");
  });

  test("strips markdown and quotes from a producer-supplied title", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "The deploy finished cleanly.",
        requestedTitle: '"**Deploy** finished"',
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Deploy finished");
  });

  test("derives the title when requestedTitle reads as leaked prose", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "Backup finished. Nothing needs your attention.",
        requestedTitle: "I need to generate a title for this notification",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Backup finished.");
  });

  test("derives the title when requestedTitle spans multiple lines", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "The nightly job is done.",
        requestedTitle: "Nightly job\nsecond line",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("The nightly job is done.");
  });

  test("truncates an over-long requestedTitle to the shared title budget", () => {
    const signal = makeSignal({
      contextPayload: {
        requestedMessage: "Body text",
        requestedTitle:
          "Alpha bravo charlie delta echo foxtrot golf hotel india juliett",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Alpha bravo charlie delta echo");
  });

  test("works with non-assistant_tool source channels", () => {
    for (const sourceChannel of ["scheduler", "watcher", "slack"] as const) {
      const signal = makeSignal({
        sourceChannel,
        contextPayload: {
          requestedMessage: `Message from ${sourceChannel}`,
        },
      });
      const copy = composeFallbackCopy(signal, CHANNELS);

      expect(copy.cadet?.body).toBe(`Message from ${sourceChannel}`);
    }
  });
});

// ── Plugin schedule templates ─────────────────────────────────────────

describe("composeFallbackCopy plugin schedule templates", () => {
  test("schedule.declared renders plugin, schedule name, and cadence", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.declared",
      contextPayload: {
        pluginName: "news",
        scheduleName: "digest",
        sourceKey: "plugin:news/digest",
        cadence: "0 9 * * *",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("New plugin schedule: digest");
    expect(copy.cadet?.body).toContain('Plugin "news"');
    expect(copy.cadet?.body).toContain('"digest"');
    expect(copy.cadet?.body).toContain("0 9 * * *");
  });

  test("schedule.declared omits the cadence suffix when absent", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.declared",
      contextPayload: { pluginName: "news", scheduleName: "digest" },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).not.toContain("(");
    expect(copy.cadet?.body).toContain('"digest"');
  });

  test("schedule.definition_changed renders plugin and schedule name", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.definition_changed",
      contextPayload: {
        pluginName: "news",
        scheduleName: "digest",
        sourceKey: "plugin:news/digest",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Plugin schedule changed: digest");
    expect(copy.cadet?.body).toBe(
      'Plugin "news" changed the definition of its schedule "digest".',
    );
  });

  test("schedule.definition_error renders plugin, schedule name, and reason", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.definition_error",
      contextPayload: {
        pluginName: "news",
        scheduleName: "digest",
        sourceKey: "plugin:news/digest",
        reason: "invalid cron expression",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("Plugin schedule error: digest");
    expect(copy.cadet?.body).toContain('Plugin "news"');
    expect(copy.cadet?.body).toContain("invalid cron expression");
    // A non-empty body means the broadcaster's empty-body skip never
    // suppresses a definition error when the notification LLM is down.
    expect(copy.cadet?.body?.length).toBeGreaterThan(0);
  });

  test("schedule.definition_error says so when the schedule was paused", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.definition_error",
      contextPayload: {
        pluginName: "news",
        scheduleName: "sync",
        sourceKey: "plugin:news/sync",
        reason: "config.json is not valid JSON",
        paused: true,
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toContain("config.json is not valid JSON");
    expect(copy.cadet?.body).toContain("paused until the declaration loads");
  });

  test("schedule.definition_error omits the pause line when the row kept running", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.definition_error",
      contextPayload: {
        pluginName: "news",
        scheduleName: "digest",
        reason: "invalid cron expression",
        paused: false,
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).not.toContain("paused");
  });

  test("schedule.definition_error still renders with an empty payload", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.definition_error",
      contextPayload: {},
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body?.length).toBeGreaterThan(0);
  });

  test("schedule.declared sanitizes plugin-controlled fields", () => {
    // Plugin-authored declaration strings carrying a clear-screen CSI, an OSC
    // title write, a BEL, and a newline must not reach the rendered copy.
    const signal = makeSignal({
      sourceEventName: "schedule.declared",
      contextPayload: {
        pluginName: "news\u001b[2Jext",
        scheduleName: "digest\u0007",
        cadence: "0 9 * * *\u001b]0;pwned\u0007",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.title).toBe("New plugin schedule: digest");
    expect(copy.cadet?.body).toContain('Plugin "newsext"');
    expect(copy.cadet?.body).toContain("0 9 * * *");
    expect(copy.cadet?.body).not.toContain("\u001b");
    expect(copy.cadet?.body).not.toContain("\u0007");
    expect(copy.cadet?.body).not.toContain("pwned");
  });

  test("schedule.declared omits a cadence that sanitizes to nothing", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.declared",
      contextPayload: {
        pluginName: "news",
        scheduleName: "digest",
        cadence: "\u001b[2J\u0007",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).not.toContain("(");
    expect(copy.cadet?.body).not.toContain("\u001b");
  });

  test("schedule.definition_error sanitizes and flattens the reason", () => {
    const signal = makeSignal({
      sourceEventName: "schedule.definition_error",
      contextPayload: {
        pluginName: "news\u001b[31m",
        scheduleName: "digest",
        reason: "bad\nexpression\u001b[0m",
      },
    });
    const copy = composeFallbackCopy(signal, CHANNELS);

    expect(copy.cadet?.body).toContain('Plugin "news"');
    expect(copy.cadet?.body).toContain("bad expression");
    expect(copy.cadet?.body).not.toContain("\u001b");
    expect(copy.cadet?.body).not.toContain("\n");
  });
});

// ── activity.complete rendering ───────────────────────────────────────

describe("activity.complete copy", () => {
  function completeSignal(
    contextPayload: Record<string, unknown>,
  ): NotificationSignal {
    return makeSignal({
      sourceEventName: "activity.complete",
      contextPayload,
    });
  }

  test("a producer-authored title survives the fallback path", () => {
    // The notification inbox reads the payload title first; the popup must say the
    // same thing when the classifier was unreachable.
    const copy = composeFallbackCopy(
      completeSignal({
        title: "Skill updated: Weekly Report Export",
        summary: "Added the retry after an expired session.",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.title).toBe("Skill updated: Weekly Report Export");
    expect(copy.cadet?.body).toBe("Added the retry after an expired session.");
  });

  test("the pass-through's requestedTitle is honored when no title is set", () => {
    const copy = composeFallbackCopy(
      completeSignal({
        requestedTitle: "Nightly export finished",
        summary: "Wrote 12 files to the reports folder.",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.title).toBe("Nightly export finished");
  });

  test("without an authored title the headline is the summary's first sentence", () => {
    const copy = composeFallbackCopy(
      completeSignal({
        summary:
          "Added the retry after an expired session. Dropped the login step.",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.title).toBe("Added the retry after an expired session.");
  });

  test("an authored title the normalizer rejects falls back to the derived one", () => {
    const copy = composeFallbackCopy(
      completeSignal({
        title: "Skill\nupdated",
        summary: "Added the retry after an expired session.",
      }),
      CHANNELS,
    );
    expect(copy.cadet?.title).toBe("Added the retry after an expired session.");
  });

  test("neither a title nor a summary still says something happened", () => {
    const copy = composeFallbackCopy(completeSignal({}), CHANNELS);
    expect(copy.cadet?.title).toBe("Activity complete");
    expect(copy.cadet?.body).toBe("An activity has completed");
  });
});

// ── deriveTitle ───────────────────────────────────────────────────────

describe("deriveTitle", () => {
  test("extracts first sentence when period is present", () => {
    expect(deriveTitle("First sentence. Second sentence.")).toBe(
      "First sentence.",
    );
  });

  test("extracts first sentence on exclamation mark", () => {
    expect(deriveTitle("Alert! More details follow.")).toBe("Alert!");
  });

  test("extracts first sentence on question mark", () => {
    expect(deriveTitle("Ready? Let me know.")).toBe("Ready?");
  });

  test("uses full body when no sentence terminator", () => {
    expect(deriveTitle("No terminator here")).toBe("No terminator here");
  });

  test("truncates to 60 characters with ellipsis", () => {
    const long = "A".repeat(80);
    const result = deriveTitle(long);
    expect(result.length).toBeLessThanOrEqual(61); // 60 + ellipsis char
    expect(result.endsWith("\u2026")).toBe(true);
  });

  test("does not truncate at exactly 60 characters", () => {
    const exact = "A".repeat(60);
    expect(deriveTitle(exact)).toBe(exact);
  });

  test("trims whitespace", () => {
    expect(deriveTitle("  trimmed  ")).toBe("trimmed");
  });
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function buildGuardianDecisionSignal(
  payloadOverrides: Record<string, unknown> = {},
  sourceChannel: "slack" | "telegram" | "cadet" = "slack",
): NotificationSignal {
  return {
    signalId: "test-signal-gd",
    createdAt: Date.now(),
    sourceChannel,
    sourceContextId: "test-ctx-1",
    sourceEventName: "ingress.trusted_contact.guardian_decision",
    contextPayload: {
      sourceChannel,
      requesterExternalUserId: "U07CLDQ4TB3",
      requesterChatId: "D0AQ9C5PPPF",
      decidedByExternalUserId: "U099H19C0KA",
      requesterDisplayName: null,
      decidedByDisplayName: null,
      decision: "denied",
      ...payloadOverrides,
    },
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
  };
}

// ── guardian_decision template ────────────────────────────────────────────────

describe("guardian_decision fallback copy", () => {
  test("uses display names when both are present", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: "Alice",
      decidedByDisplayName: "Bob",
      decision: "denied",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.title).toBe("Access request denied");
    expect(copy.body).toBe("Alice's access request has been denied by Bob.");
  });

  test("falls back to Slack <@ID> mention format when display names are absent on Slack", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: null,
      decidedByDisplayName: null,
      requesterExternalUserId: "U07CLDQ4TB3",
      decidedByExternalUserId: "U099H19C0KA",
      sourceChannel: "slack",
      decision: "denied",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toBe(
      "<@U07CLDQ4TB3>'s access request has been denied by <@U099H19C0KA>.",
    );
  });

  test("uses raw user IDs without Slack formatting on non-Slack channels", () => {
    const signal = buildGuardianDecisionSignal(
      {
        requesterDisplayName: null,
        decidedByDisplayName: null,
        requesterExternalUserId: "U07CLDQ4TB3",
        decidedByExternalUserId: "U099H19C0KA",
        sourceChannel: "telegram",
        decision: "denied",
      },
      "telegram",
    );
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toBe(
      "U07CLDQ4TB3's access request has been denied by U099H19C0KA.",
    );
    expect(copy.body).not.toContain("<@");
  });

  test("produces distinct copy for approved vs denied decisions", () => {
    const deniedSignal = buildGuardianDecisionSignal({
      requesterDisplayName: "Alice",
      decidedByDisplayName: "Bob",
      decision: "denied",
    });
    const approvedSignal = buildGuardianDecisionSignal({
      requesterDisplayName: "Alice",
      decidedByDisplayName: "Bob",
      decision: "approved",
    });

    const deniedCopy = composeFallbackCopy(deniedSignal, ["cadet"]).cadet!;
    const approvedCopy = composeFallbackCopy(approvedSignal, ["cadet"]).cadet!;

    expect(deniedCopy.body).toContain("denied");
    expect(deniedCopy.body).not.toContain("approved");
    expect(approvedCopy.body).toContain("approved");
    expect(approvedCopy.body).not.toContain("denied");
  });

  test("does not expose raw conversation IDs (requesterChatId) in output", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: null,
      decidedByDisplayName: null,
      requesterChatId: "D0AQ9C5PPPF",
      requesterExternalUserId: "U07CLDQ4TB3",
      decidedByExternalUserId: "U099H19C0KA",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).not.toContain("D0AQ9C5PPPF");
  });

  test("falls back to 'Someone' when requester identity is entirely absent", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: null,
      requesterExternalUserId: null,
      decidedByDisplayName: "Bob",
      decision: "denied",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toBe("Someone's access request has been denied by Bob.");
  });

  test("falls back to 'a guardian' when decider identity is entirely absent", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: "Alice",
      decidedByDisplayName: null,
      decidedByExternalUserId: null,
      decision: "approved",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toBe(
      "Alice's access request has been approved by a guardian.",
    );
  });

  test("prefers display name over Slack user ID when both are present", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: "Alice",
      requesterExternalUserId: "U07CLDQ4TB3",
      decidedByDisplayName: "Bob",
      decidedByExternalUserId: "U099H19C0KA",
      sourceChannel: "slack",
      decision: "denied",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toBe("Alice's access request has been denied by Bob.");
    expect(copy.body).not.toContain("<@");
  });

  test("sanitizes control characters from display names", () => {
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: "Alice\x00\x07\nEvil",
      decidedByDisplayName: "Bob\r\nMalicious",
      decision: "approved",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(copy.body).toContain("Alice");
    expect(copy.body).toContain("Bob");
  });

  test("clamps excessively long display names", () => {
    const longName = "A".repeat(200);
    const signal = buildGuardianDecisionSignal({
      requesterDisplayName: longName,
      decidedByDisplayName: "Bob",
      decision: "denied",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    // sanitizeIdentityField clamps to 120 chars + ellipsis
    expect(copy.body.length).toBeLessThan(longName.length);
    expect(copy.body).toContain("…");
  });

  test("degrades to generic copy when the payload fails to parse", () => {
    // A payload that doesn't match the schema (here, an out-of-range
    // `decision`) is not trusted for identity rendering — the template must
    // still produce safe, generic copy rather than throw or leak fields.
    const signal = buildGuardianDecisionSignal({
      decision: "totally-bogus",
      requesterDisplayName: "Alice",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.title).toBe("Access request denied");
    expect(copy.body).toBe(
      "Someone's access request has been denied by a guardian.",
    );
  });
});

/**
 * Tests for the callback handoff notification fallback copy template.
 *
 * Verifies that the `ingress.access_request.callback_handoff` template in
 * copy-composer.ts renders caller identity, request code, and trusted-contact
 * member reference correctly — including graceful fallback when fields are missing.
 */

function buildSignal(
  payloadOverrides: Record<string, unknown> = {},
): NotificationSignal {
  return {
    signalId: "test-signal-1",
    createdAt: Date.now(),
    sourceChannel: "phone",
    sourceContextId: "test-session-1",
    sourceEventName: "ingress.access_request.callback_handoff",
    contextPayload: {
      requestId: "req-123",
      requestCode: null,
      callSessionId: "call-456",
      sourceChannel: "phone",
      reason: "timeout",
      callbackOptIn: true,
      callerPhoneNumber: "+15551234567",
      callerName: null,
      requesterExternalUserId: "+15551234567",
      requesterChatId: "+15551234567",
      requesterMemberId: null,
      requesterMemberSourceChannel: null,
      ...payloadOverrides,
    },
    attentionHints: {
      requiresAction: false,
      urgency: "medium",
      isAsyncBackground: true,
      visibleInSourceNow: false,
    },
  };
}

describe("callback handoff copy template", () => {
  test("renders caller name and phone when both are present", () => {
    const signal = buildSignal({
      callerName: "Alice",
      callerPhoneNumber: "+15551234567",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.title).toBe("Callback Requested");
    expect(copy.body).toContain("Alice (+15551234567)");
    expect(copy.body).toContain("callback");
    expect(copy.body).toContain("unreachable");
  });

  test("renders phone number only when caller name is missing", () => {
    const signal = buildSignal({
      callerName: null,
      callerPhoneNumber: "+15559876543",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toContain("+15559876543");
    expect(copy.body).not.toContain("null");
  });

  test("renders caller name only when phone is missing", () => {
    const signal = buildSignal({
      callerName: "Bob",
      callerPhoneNumber: null,
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toContain("Bob");
  });

  test('falls back to "An unknown caller" when both name and phone are missing', () => {
    const signal = buildSignal({
      callerName: null,
      callerPhoneNumber: null,
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toContain("An unknown caller");
  });

  test("includes request code when present", () => {
    const signal = buildSignal({
      callerName: "Charlie",
      callerPhoneNumber: "+15551111111",
      requestCode: "a1b2c3",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toContain("A1B2C3");
  });

  test("omits request code line when not present", () => {
    const signal = buildSignal({
      callerName: "Charlie",
      callerPhoneNumber: "+15551111111",
      requestCode: null,
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).not.toContain("Request code");
  });

  test("includes trusted-contact member reference when requesterMemberId is present", () => {
    const signal = buildSignal({
      callerName: "Diana",
      callerPhoneNumber: "+15552222222",
      requesterMemberId: "member-789",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).toContain("trusted contact");
    expect(copy.body).toContain("member-789");
  });

  test("omits member reference line when requesterMemberId is null", () => {
    const signal = buildSignal({
      callerName: "Eve",
      callerPhoneNumber: "+15553333333",
      requesterMemberId: null,
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.body).not.toContain("trusted contact");
    expect(copy.body).not.toContain("member");
  });

  test("telegram channel gets deliveryText fallback", () => {
    const signal = buildSignal({
      callerName: "Frank",
      callerPhoneNumber: "+15554444444",
    });
    const result = composeFallbackCopy(signal, ["telegram"]);
    const copy = result.telegram!;

    expect(copy.deliveryText).toBeDefined();
    expect(copy.deliveryText!.length).toBeGreaterThan(0);
    expect(copy.deliveryText).toContain("Frank");
  });

  test("telegram channel gets deliveryText fallback", () => {
    const signal = buildSignal({
      callerName: "Grace",
      callerPhoneNumber: "+15555555555",
    });
    const result = composeFallbackCopy(signal, ["telegram"]);
    const copy = result.telegram!;

    expect(copy.deliveryText).toBeDefined();
    expect(copy.deliveryText!.length).toBeGreaterThan(0);
  });

  test("full payload renders all fields correctly", () => {
    const signal = buildSignal({
      callerName: "Hank",
      callerPhoneNumber: "+15556666666",
      requestCode: "ff00aa",
      requesterMemberId: "member-full-test",
    });
    const result = composeFallbackCopy(signal, ["cadet"]);
    const copy = result.cadet!;

    expect(copy.title).toBe("Callback Requested");
    expect(copy.body).toContain("Hank (+15556666666)");
    expect(copy.body).toContain("FF00AA");
    expect(copy.body).toContain("member-full-test");
    expect(copy.body).toContain("callback");
    expect(copy.body).toContain("unreachable");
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

describe("copy-composer fallback templates", () => {
  const channels: NotificationChannel[] = ["cadet", "telegram"];

  test("guardian.question template includes question text from payload", () => {
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: { questionText: "What is the gate code?" },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toContain("What is the gate code?");
  });

  test("guardian.question template carries the question and no reply mechanics", () => {
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "req-pending-1",
        questionText: "What is the gate code?",
        requestCode: "A1B2C3",
        requestKind: "pending_question",
        callSessionId: "call-1",
        activeGuardianRequestCount: 1,
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    // The typed-reply instruction is the card's plainTextFallback, appended
    // by a transport only when it sends text without buttons.
    expect(copy.cadet!.body).toBe("What is the gate code?");
    expect(copy.telegram!.body).toBe("What is the gate code?");
    expect(copy.telegram!.deliveryText).toBe("What is the gate code?");
  });

  test("guardian.question template carries no approve/reject directive for an approval-kind request", () => {
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {
        requestId: "req-grant-1",
        questionText: "Allow running host_bash?",
        requestCode: "D4E5F6",
        requestKind: "tool_grant_request",
        toolName: "host_bash",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet!.body).toBe("Allow running host_bash?");
    expect(copy.telegram!.body).toBe("Allow running host_bash?");
  });

  test("schedule.notify template uses message from payload", () => {
    const signal = strategySignal({
      sourceEventName: "schedule.notify",
      contextPayload: { message: "Take out the trash" },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toBe("Take out the trash");
    expect(copy.cadet!.title).toBe("Reminder");
    expect(copy.telegram!.deliveryText).toBe("Take out the trash");
  });

  test("unknown event name produces generic copy with empty body", () => {
    // The event-name-derived body fallback was removed; the deterministic
    // `checkRenderedCopyQuality` check in deterministic-checks.ts will
    // suppress notifications that end up with an empty body.
    const signal = strategySignal({
      sourceEventName: "some_novel.event",
      attentionHints: {
        requiresAction: true,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.title).toBe("Notification");
    expect(copy.cadet!.body).toBe("");
    // Telegram deliveryText falls back to title when body is empty; the
    // checkRenderedCopyQuality check still suppresses on empty body.
    expect(copy.telegram!.body).toBe("");
  });

  test("unknown event name without urgency also produces empty body", () => {
    // The event-name-derived body fallback was removed; the deterministic
    // `checkRenderedCopyQuality` check in deterministic-checks.ts will
    // suppress notifications that end up with an empty body.
    const signal = strategySignal({
      sourceEventName: "background.sync_complete",
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: true,
        visibleInSourceNow: false,
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.title).toBe("Notification");
    expect(copy.cadet!.body).toBe("");
  });

  test("fallback copy is generated for every requested channel", () => {
    const signal = strategySignal({
      sourceEventName: "schedule.notify",
      contextPayload: { message: "Test" },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.telegram).toBeDefined();
    // Both channels get the same copy
    expect(copy.cadet!.title).toBe(copy.telegram!.title);
    expect(copy.cadet!.body).toBe(copy.telegram!.body);
    // Telegram gets a dedicated chat message field; cadet does not.
    expect(copy.telegram!.deliveryText).toBe(copy.telegram!.body);
    expect(copy.cadet!.deliveryText).toBeUndefined();
  });

  test("ingress.access_request template includes richer identity context with username and channel", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Alice",
        actorUsername: "alice_tg",
        actorExternalId: "12345678",
        sourceChannel: "telegram",
        requestCode: "A1B2C3",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toContain("Alice");
    expect(copy.cadet!.body).toContain("@alice_tg");
    expect(copy.cadet!.body).toContain("[12345678]");
    expect(copy.cadet!.body).toContain("via telegram");
  });

  test("ingress.access_request template omits duplicate identity fields", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "alice_tg",
        actorUsername: "alice_tg",
        actorExternalId: "alice_tg",
        sourceChannel: "telegram",
        requestCode: "A1B2C3",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    // Should not repeat alice_tg multiple times in the identity line
    const bodyLines = copy.cadet!.body.split("\n");
    const identityLine = bodyLines[0];
    const occurrences = identityLine.split("alice_tg").length - 1;
    expect(occurrences).toBe(1);
  });

  test("ingress.access_request template includes requester identifier", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Alice",
        requestCode: "A1B2C3",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.title).toBe("Access Request");
    expect(copy.cadet!.body).toContain("Alice");
    expect(copy.cadet!.body).toContain("requesting access");
  });

  test("ingress.access_request template carries the requester and no code directive", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Bob",
        requestCode: "D4E5F6",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toContain("Bob");
    expect(copy.cadet!.body).not.toContain("D4E5F6");
    expect(copy.telegram!.body).not.toContain("D4E5F6");
  });

  test("ingress.access_request template carries the invite-flow directive: no surface has a button for it", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Charlie",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toContain("open invite flow");
  });

  test("ingress.access_request template includes revoked-member context when provided", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Charlie",
        previousMemberStatus: "revoked",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toContain("previously revoked");
  });

  test("ingress.access_request template includes caller name for voice-originated requests", () => {
    // In production, senderIdentifier resolves to the voice caller identity
    // (actorDisplayName || actorUsername || actorExternalId).
    // The phone number arrives via actorExternalId and should appear in parentheses.
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Alice Smith",
        actorDisplayName: "Alice Smith",
        actorExternalId: "+15559998888",
        sourceChannel: "phone",
        requestCode: "V1C2E3",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.title).toBe("Access Request");
    // Voice-originated requests should include the caller name and phone number in parentheses
    expect(copy.cadet!.body).toContain("Alice Smith");
    expect(copy.cadet!.body).toContain("(+15559998888)");
    expect(copy.cadet!.body).toContain("calling");
  });

  test("ingress.access_request template falls back to non-voice copy when sourceChannel is not voice", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "user-123",
        actorDisplayName: "Bob Jones",
        sourceChannel: "telegram",
        requestCode: "T1G2M3",
      },
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    // Non-voice should use the standard "requesting access" text, not "calling"
    expect(copy.cadet!.body).toContain("user-123");
    expect(copy.cadet!.body).toContain("requesting access");
    expect(copy.cadet!.body).not.toContain("calling");
  });

  test("ingress.access_request Telegram deliveryText is concise", () => {
    const signal = strategySignal({
      sourceEventName: "ingress.access_request",
      contextPayload: {
        senderIdentifier: "Dave",
        requestCode: "ABC123",
      },
    });

    const copy = composeFallbackCopy(signal, ["telegram"]);
    expect(copy.telegram).toBeDefined();
    expect(copy.telegram!.deliveryText).toBeDefined();
    expect(typeof copy.telegram!.deliveryText).toBe("string");
    expect(copy.telegram!.deliveryText!.length).toBeGreaterThan(0);
  });

  test("empty payload falls back to default text in template", () => {
    const signal = strategySignal({
      sourceEventName: "guardian.question",
      contextPayload: {},
    });

    const copy = composeFallbackCopy(signal, channels);
    expect(copy.cadet).toBeDefined();
    expect(copy.cadet!.body).toBe("A guardian question needs your attention");
  });
});

// -- NotificationChannel type correctness ----------------------------------

describe("NotificationChannel type", () => {
  test("cadet and telegram are valid notification channels", () => {
    // This validates the type definition at runtime.
    const channels: NotificationChannel[] = ["cadet", "telegram"];
    expect(channels).toHaveLength(2);
  });
});

// -- AttentionHints urgency levels ------------------------------------------

describe("attention hints urgency levels", () => {
  test("all three urgency levels are valid", () => {
    for (const urgency of ["low", "medium", "high"] as const) {
      const signal = strategySignal({
        attentionHints: {
          requiresAction: false,
          urgency,
          isAsyncBackground: true,
          visibleInSourceNow: false,
        },
      });
      expect(signal.attentionHints.urgency).toBe(urgency);
    }
  });
});
