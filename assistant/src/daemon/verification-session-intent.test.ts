import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

import { resolveVerificationSessionIntent } from "./verification-session-intent.js";

// =====================================================================
// 1. Direct guardian setup phrases => forced skill flow
// =====================================================================

describe("direct guardian setup phrases trigger forced routing", () => {
  const directSetupPhrases = [
    "help me confirm myself as your guardian by phone",
    "verify me as guardian",
    "verify me as your guardian",
    "confirm me as guardian",
    "confirm me as your guardian",
    "set me as guardian for voice",
    "set me as guardian for telegram",
    "set me up as guardian",
    "set me up as your guardian",
    "set up guardian verification",
    "setup guardian verification",
    "guardian verification setup",
    "please verify me as guardian",
    "can you verify me as guardian",
    "I want to become your guardian",
    "register me as your guardian",
    "I need to set myself as guardian",
    "guardian verify",
  ];

  for (const phrase of directSetupPhrases) {
    test(`"${phrase}" => direct_setup`, () => {
      const result = resolveVerificationSessionIntent(phrase);
      expect(result.kind).toBe("direct_setup");
      if (result.kind === "direct_setup") {
        expect(result.rewrittenContent).toContain("guardian-verify-setup");
        expect(result.rewrittenContent).toContain("skill_load");
      }
    });
  }
});

// =====================================================================
// 2. Conceptual / security questions => no forced routing
// =====================================================================

describe("conceptual questions do NOT trigger forced routing", () => {
  const conceptualPhrases = [
    "why can't you verify over phone?",
    "what is guardian verification?",
    "how does guardian verification work?",
    "explain guardian verification to me",
    "tell me about the guardian system",
    "why do I need to be a guardian?",
    "what does a guardian do?",
    "how do I become a guardian? explain the process",
    "is there a way to skip verification?",
    "can you tell me about verification channels?",
    "when was guardian verification added?",
    "who can be a guardian?",
  ];

  for (const phrase of conceptualPhrases) {
    test(`"${phrase}" => none`, () => {
      const result = resolveVerificationSessionIntent(phrase);
      expect(result.kind).toBe("none");
    });
  }
});

// =====================================================================
// 3. Non-guardian unrelated messages => unchanged
// =====================================================================

describe("non-guardian messages are not intercepted", () => {
  const unrelatedPhrases = [
    "what is the weather today?",
    "help me write an email",
    "set a reminder for 3pm",
    "open Chrome and search for cats",
    "record my screen",
    "tell me a joke",
    "create a new task",
    "schedule a meeting for tomorrow",
    "send a message to John",
    "",
  ];

  for (const phrase of unrelatedPhrases) {
    test(`"${phrase}" => none`, () => {
      const result = resolveVerificationSessionIntent(phrase);
      expect(result.kind).toBe("none");
    });
  }
});

// =====================================================================
// 4. Ambiguous verify phrases without guardian context => no forced routing
// =====================================================================

describe("ambiguous verify phrases without guardian context do NOT trigger forced routing", () => {
  const ambiguousPhrases = [
    "verify my phone number",
    "verify my phone",
    "verify my Telegram account",
    "verify voice channel",
  ];

  for (const phrase of ambiguousPhrases) {
    test(`"${phrase}" => none`, () => {
      const result = resolveVerificationSessionIntent(phrase);
      expect(result.kind).toBe("none");
    });
  }
});

// =====================================================================
// 5. Slash commands are never intercepted
// =====================================================================

describe("slash commands are never intercepted", () => {
  const slashCommands = [
    "/guardian-verify-setup",
    "/model opus",
    "/status",
    "/commands",
  ];

  for (const cmd of slashCommands) {
    test(`"${cmd}" => none`, () => {
      const result = resolveVerificationSessionIntent(cmd);
      expect(result.kind).toBe("none");
    });
  }
});

// =====================================================================
// 6. Channel hint extraction
// =====================================================================

describe("channel hint extraction", () => {
  test("unsupported channel keyword triggers setup but yields no channel hint", () => {
    const result = resolveVerificationSessionIntent(
      "set me as guardian for text",
    );
    expect(result.kind).toBe("direct_setup");
    if (result.kind === "direct_setup") {
      // "text" matches the guardian setup pattern but is not a supported
      // channel, so no channel hint is extracted.
      expect(result.channelHint).toBeUndefined();
    }
  });

  test("detects voice channel hint", () => {
    const result = resolveVerificationSessionIntent(
      "set me as guardian for voice",
    );
    expect(result.kind).toBe("direct_setup");
    if (result.kind === "direct_setup") {
      expect(result.channelHint).toBe("phone");
      expect(result.rewrittenContent).toContain("phone channel");
    }
  });

  test("detects Telegram channel hint", () => {
    const result = resolveVerificationSessionIntent(
      "set me as guardian for telegram",
    );
    expect(result.kind).toBe("direct_setup");
    if (result.kind === "direct_setup") {
      expect(result.channelHint).toBe("telegram");
      expect(result.rewrittenContent).toContain("telegram channel");
    }
  });

  test("no channel hint when unspecified", () => {
    const result = resolveVerificationSessionIntent("verify me as guardian");
    expect(result.kind).toBe("direct_setup");
    if (result.kind === "direct_setup") {
      expect(result.channelHint).toBeUndefined();
    }
  });
});

/**
 * Regression tests for the guardian-verify-setup skill.
 *
 * The behaviour under guard is proactive auto-check polling: after a code is
 * delivered, the skill must poll for completion rather than leaving the user
 * to ask whether it worked. Originally that existed only for voice, and these
 * tests pinned the voice section. The three per-channel polling sections were
 * later merged into one parameterised section, so the assertions here pin the
 * behaviour in its shared form and cover every channel that polls.
 */

// ---------------------------------------------------------------------------
// Locate the skill SKILL.md
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const SKILL_PATH = resolve(
  REPO_ROOT,
  "skills",
  "guardian-verify-setup",
  "SKILL.md",
);

const skillContent = readFileSync(SKILL_PATH, "utf-8");

/**
 * The channels that poll. Telegram is deliberately absent: it confirms through
 * its own bot-driven flow, so polling it reports nothing.
 */
const POLLED_CHANNELS = ["phone", "slack", "discord", "email"] as const;

function section(from: string, to: string): string {
  const body = skillContent.split(from)[1]?.split(to)[0];
  // An empty slice would make every `toContain` below fail loudly rather than
  // silently pass, which is the intent: a renamed heading must break this.
  return body ?? "";
}

const pollingSection = () => section("## Auto-Check Polling", "## Step 6");

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("guardian-verify-setup skill: proactive auto-check polling", () => {
  test("the polling section exists", () => {
    expect(skillContent).toContain("## Auto-Check Polling");
  });

  test("Step 3 sends every polled channel into the loop", () => {
    const step3 = section("## Step 3", "## Step 4");
    for (const channel of POLLED_CHANNELS) {
      const bullet = step3
        .split("\n")
        .filter((line) =>
          new RegExp(
            `^\\s*-\\s+\\*\\*(Phone|Slack|Discord|Email)\\*\\*`,
            "i",
          ).test(line),
        )
        .find((line) => new RegExp(channel, "i").test(line));
      expect(bullet, `Step 3 has no bullet for ${channel}`).toBeDefined();
      expect(bullet).toContain("auto-check polling loop");
    }
  });

  test("Step 4 resend sends every polled channel back into the loop", () => {
    const resend = section("## Step 4", "## Step 5");
    for (const channel of POLLED_CHANNELS) {
      expect(
        new RegExp(`\\*\\*${channel}\\*\\*`, "i").test(resend),
        `Step 4 has no bullet for ${channel}`,
      ).toBe(true);
    }
    expect(resend).toContain("auto-check polling loop");
  });

  test("the polling section names every polled channel and excludes Telegram", () => {
    const body = pollingSection();
    for (const channel of POLLED_CHANNELS) {
      expect(body, `polling section omits ${channel}`).toContain(channel);
    }
    // Telegram may only appear as an exclusion, never as a channel to poll.
    expect(body).toContain("Never Telegram");
  });

  test("the polling command is guarded against an unset channel", () => {
    const body = pollingSection();
    // The command is parameterised, so the channel has to be assigned in the
    // same block. An unset CHANNEL would call the CLI with an empty value.
    expect(body).toContain('CHANNEL=""');
    expect(body).toContain('if [ -z "$CHANNEL" ]');
    expect(body).toContain(
      'channel-verification-sessions status --channel "$CHANNEL" --json',
    );
  });

  test("the polling section states an interval and a timeout per channel", () => {
    const body = pollingSection();
    expect(body).toContain("15s");
    expect(body).toContain("20s");
    expect(body).toContain("2 minutes");
    expect(body).toContain("3 minutes");
  });

  test("the polling section checks for bound: true", () => {
    expect(pollingSection()).toContain("bound: true");
  });

  test("success is reported proactively, not on request", () => {
    const body = pollingSection();
    expect(body).toContain("success message");
    expect(body).toContain("Do NOT require the user to ask");
  });

  test("timeout offers a resend rather than stopping silently", () => {
    const body = pollingSection();
    expect(body).toContain("timeout");
    expect(body).toContain("resend");
  });

  test("the rebind guard survives, with its false-success reasoning", () => {
    const body = pollingSection();
    expect(body).toContain("Rebind guard");
    expect(body).toContain("verificationSessionId");
    expect(body).toContain("Non-rebind flows");
  });

  test("no polled channel's Step 3 bullet tells the assistant to wait", () => {
    const step3 = section("## Step 3", "## Step 4");
    // Narrowed to the polled bullets: Telegram's "wait for the user to confirm
    // they clicked the link" is a real instruction for its own bootstrap flow.
    const bullets = step3
      .split("\n")
      .filter((line) =>
        /^\s*-\s+\*\*(Phone|Slack|Discord|Email)\*\*/i.test(line),
      );
    expect(bullets.length).toBe(POLLED_CHANNELS.length);
    for (const bullet of bullets) {
      expect(bullet).not.toContain("wait for the user to confirm");
      expect(bullet).not.toContain("ask the user if it worked");
    }
  });
});

describe("guardian-verify-setup skill: Discord DM code wording", () => {
  /**
   * A plain DM containing the code completes verification; Discord's reply
   * affordance is not required, and instructions that say "reply" made a
   * live-QA user hesitate over whether a plain message would count.
   */
  const discordBullets = (body: string) =>
    body.split("\n").filter((line) => /^\s*-\s+\*\*Discord\*\*/.test(line));

  for (const [step, from, to] of [
    ["Step 3", "## Step 3", "## Step 4"],
    ["Step 4", "## Step 4", "## Step 5"],
  ] as const) {
    test(`${step}'s Discord bullets say to send the code, not reply with it`, () => {
      const bullets = discordBullets(section(from, to));
      expect(bullets.length).toBeGreaterThanOrEqual(1);
      for (const bullet of bullets) {
        expect(bullet).toContain("send that 6-digit code in this DM");
        // The instruction forms are what misled: "reply with the code" /
        // "reply to the DM". Prose *about* the reply feature ("reply feature
        // is not required") is the clarification and stays.
        expect(bullet.toLowerCase()).not.toContain("reply with");
        expect(bullet.toLowerCase()).not.toContain("reply to the dm");
      }
    });
  }
});

describe("guardian-verify-setup skill: channel coverage", () => {
  test("every channel the CLI accepts is offered in Step 1", () => {
    const step1 = section("## Step 1", "## Step 2");
    for (const channel of [...POLLED_CHANNELS, "telegram"]) {
      expect(step1, `Step 1 does not offer ${channel}`).toContain(
        `**${channel}**`,
      );
    }
  });

  test("Step 2 collects a destination for every channel", () => {
    const step2 = section("## Step 2", "## Step 3");
    for (const channel of ["Phone", "Telegram", "Slack", "Discord", "Email"]) {
      expect(step2, `Step 2 has no destination for ${channel}`).toContain(
        `**${channel}**`,
      );
    }
  });

  test("the missing-secret guardrail names only its exception", () => {
    const guardrail = skillContent
      .split("\n")
      .find((line) => line.includes("Missing `secret` guardrail"));
    expect(guardrail).toBeDefined();
    // The rule covers every flow but one, so the line states that exception.
    // Naming any other channel makes it an enumeration, and an enumeration
    // drifts out of date the next time a channel is added.
    expect(guardrail).toContain("except");
    expect(guardrail).toContain("Telegram");
    const lower = guardrail!.toLowerCase();
    for (const channel of ["phone", "voice", "slack", "discord", "email"]) {
      expect(lower, `guardrail enumerates ${channel}`).not.toContain(channel);
    }
  });

  test("the status and revoke guards allow every supported channel", () => {
    // These enumerate valid CHANNEL values. A channel missing here reads to
    // the assistant as unsupported at exactly the point a user asks for it.
    const guards = skillContent
      .split("\n")
      .filter((line) => line.includes("MUST set to one of"));
    expect(guards.length).toBeGreaterThanOrEqual(2);
    for (const guard of guards) {
      expect(guard).toContain("discord");
    }
  });
});
