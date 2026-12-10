import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { afterEach } from "bun:test";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import { getConfigValidationResetNoticePath } from "../../util/layout.js";
import { getConfigQuarantineNoticePath } from "../../util/layout.js";
import type { Injector, TurnContext } from "../types.js";
import { DEFAULT_INJECTOR_ORDER } from "./injector-order.js";
import { sessionInjectors } from "./session/injectors.js";
import { workspaceInjectors } from "./workspace/injectors.js";

/** Seed `conversations.backgroundInjection` into the workspace config. */
function seedBackgroundInjection(text: string): void {
  setConfig("conversations", { backgroundInjection: text });
}

function findInjector(name: string): Injector {
  const injector = sessionInjectors.find(
    (candidate) => candidate.name === name,
  );
  if (!injector) {
    throw new Error(`injector '${name}' not registered`);
  }
  return injector;
}

function makeContext(overrides: Partial<TurnContext> = {}): TurnContext {
  return {
    requestId: "req-test",
    conversationId: "conv-test",
    turnIndex: 0,
    trust: { sourceChannel: "cadet", trustClass: "guardian" },
    ...overrides,
  };
}

const backgroundInjector = findInjector("background-turn");

const DEFAULT_INJECTION_TEXT =
  "This is a background turn — your guardian isn't watching. If anything noteworthy comes up, send them a notification so they see it when they're back by invoking the `notifications` skill (`assistant notifications send --message \"...\"`)";

describe("background-turn injector", () => {
  beforeEach(() => {
    seedBackgroundInjection(DEFAULT_INJECTION_TEXT);
  });

  test("returns null when isBackgroundConversation is false", async () => {
    const result = await backgroundInjector.produce(
      makeContext({
        isBackgroundConversation: false,
        isNonInteractive: true,
      }),
    );
    expect(result).toBeNull();
  });

  test("returns null when isBackgroundConversation is unset", async () => {
    const result = await backgroundInjector.produce(
      makeContext({ isNonInteractive: true }),
    );
    expect(result).toBeNull();
  });

  test("returns null when the guardian is actively connected (interactive turn)", async () => {
    const result = await backgroundInjector.produce(
      makeContext({
        isBackgroundConversation: true,
        isNonInteractive: false,
      }),
    );
    expect(result).toBeNull();
  });

  test("returns null when isNonInteractive is unset", async () => {
    const result = await backgroundInjector.produce(
      makeContext({ isBackgroundConversation: true }),
    );
    expect(result).toBeNull();
  });

  test("wraps configured text in <background_turn> tags when active and non-interactive", async () => {
    const block = await backgroundInjector.produce(
      makeContext({
        isBackgroundConversation: true,
        isNonInteractive: true,
      }),
    );

    expect(block).toEqual({
      id: "background-turn",
      text: `<background_turn>\n${DEFAULT_INJECTION_TEXT}\n</background_turn>`,
      placement: "prepend-user-tail",
    });
    expect(backgroundInjector.order).toBe(
      DEFAULT_INJECTOR_ORDER.backgroundTurn,
    );
  });

  test("returns null when configured text is the empty string", async () => {
    seedBackgroundInjection("");

    const result = await backgroundInjector.produce(
      makeContext({
        isBackgroundConversation: true,
        isNonInteractive: true,
      }),
    );
    expect(result).toBeNull();
  });

  test("uses operator-configured override text verbatim", async () => {
    seedBackgroundInjection("Custom reminder body.");

    const block = await backgroundInjector.produce(
      makeContext({
        isBackgroundConversation: true,
        isNonInteractive: true,
      }),
    );

    expect(block?.text).toBe(
      "<background_turn>\nCustom reminder body.\n</background_turn>",
    );
  });
});

function findInjectorInjectorConfigValidationResetNotice(
  name: string,
): Injector {
  const injector = workspaceInjectors.find(
    (candidate) => candidate.name === name,
  );
  if (!injector) {
    throw new Error(`injector '${name}' not registered`);
  }
  return injector;
}

const NOTICE_PATH = getConfigValidationResetNoticePath();

function writeNotice(resetAt: string, invalidPaths: string[]): void {
  const dir = dirname(NOTICE_PATH);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    NOTICE_PATH,
    JSON.stringify({ resetAt, invalidPaths }, null, 2),
    "utf-8",
  );
}

function clearNotice(): void {
  rmSync(NOTICE_PATH, { force: true });
}

const injector = findInjectorInjectorConfigValidationResetNotice(
  "config-validation-reset-notice",
);

describe("config-validation-reset-notice injector", () => {
  beforeEach(() => {
    clearNotice();
  });

  afterEach(() => {
    clearNotice();
  });

  test("registered at the expected order with prepend-user-tail placement", async () => {
    expect(injector.order).toBe(
      DEFAULT_INJECTOR_ORDER.configValidationResetNotice,
    );
    writeNotice(new Date().toISOString(), [
      "llm.callSites.proactiveArtifactDecision",
    ]);
    const block = await injector.produce(makeContext());
    expect(block?.placement).toBe("prepend-user-tail");
  });

  test("returns null when no sentinel is present", async () => {
    const block = await injector.produce(makeContext());
    expect(block).toBeNull();
  });

  test("injects a config-reset block naming the invalid paths when fresh", async () => {
    writeNotice(new Date().toISOString(), [
      "llm.callSites.proactiveArtifactDecision",
      "llm.activeProfile",
    ]);

    const block = await injector.produce(makeContext());
    expect(block).not.toBeNull();
    expect(block?.id).toBe("config-validation-reset-notice");
    expect(block?.text).toContain("<config_reset_notice>");
    expect(block?.text).toContain("</config_reset_notice>");
    // Names the offending config paths so the agent can guide recovery.
    expect(block?.text).toContain("llm.activeProfile");
    // Steers away from trusting stale memory for the connection status.
    expect(block?.text).toContain("assistant oauth status");
    // The sentinel is left in place until the config re-validates or it ages out.
    expect(existsSync(NOTICE_PATH)).toBe(true);
  });

  test("renders a fallback label when the invalid-path list is empty", async () => {
    writeNotice(new Date().toISOString(), []);
    const block = await injector.produce(makeContext());
    expect(block?.text).toContain("(top-level)");
  });

  test("injects nothing on non-guardian turns even when the sentinel is fresh", async () => {
    writeNotice(new Date().toISOString(), ["llm.activeProfile"]);

    for (const trustClass of ["trusted_contact", "unknown"] as const) {
      const block = await injector.produce(
        makeContext({ trust: { sourceChannel: "slack", trustClass } }),
      );
      expect(block).toBeNull();
    }
    // The sentinel is untouched — it remains for guardian turns.
    expect(existsSync(NOTICE_PATH)).toBe(true);
  });

  test("deletes the sentinel and injects nothing when it is stale (>7 days)", async () => {
    const eightDaysAgo = new Date(
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    writeNotice(eightDaysAgo, ["llm.activeProfile"]);

    const block = await injector.produce(makeContext());
    expect(block).toBeNull();
    expect(existsSync(NOTICE_PATH)).toBe(false);
  });
});

function findInjectorInjectorConfigQuarantineNotice(name: string): Injector {
  const injectorInjectorConfigQuarantineNotice = workspaceInjectors.find(
    (candidate) => candidate.name === name,
  );
  if (!injectorInjectorConfigQuarantineNotice) {
    throw new Error(`injector '${name}' not registered`);
  }
  return injectorInjectorConfigQuarantineNotice;
}

const NOTICE_PATHInjectorConfigQuarantineNotice =
  getConfigQuarantineNoticePath();

function writeNoticeInjectorConfigQuarantineNotice(
  quarantinedAt: string,
): void {
  const dir = dirname(NOTICE_PATHInjectorConfigQuarantineNotice);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    NOTICE_PATHInjectorConfigQuarantineNotice,
    JSON.stringify(
      {
        quarantinedAt,
        quarantinePath: "/ws/config.json.corrupt-x.json",
        originalPath: "/ws/config.json",
      },
      null,
      2,
    ),
    "utf-8",
  );
}

const injectorInjectorConfigQuarantineNotice =
  findInjectorInjectorConfigQuarantineNotice("config-quarantine-notice");

describe("config-quarantine-notice injector", () => {
  beforeEach(() => {
    rmSync(NOTICE_PATHInjectorConfigQuarantineNotice, { force: true });
  });

  afterEach(() => {
    rmSync(NOTICE_PATHInjectorConfigQuarantineNotice, { force: true });
  });

  test("registered at the expected order with prepend-user-tail placement", async () => {
    expect(injectorInjectorConfigQuarantineNotice.order).toBe(
      DEFAULT_INJECTOR_ORDER.configQuarantineNotice,
    );
    writeNoticeInjectorConfigQuarantineNotice(new Date().toISOString());
    const block =
      await injectorInjectorConfigQuarantineNotice.produce(makeContext());
    expect(block?.placement).toBe("prepend-user-tail");
  });

  test("returns null when no sentinel is present", async () => {
    const block =
      await injectorInjectorConfigQuarantineNotice.produce(makeContext());
    expect(block).toBeNull();
  });

  test("injects a config-reset block when the sentinel is present and fresh", async () => {
    writeNoticeInjectorConfigQuarantineNotice(new Date().toISOString());

    const block =
      await injectorInjectorConfigQuarantineNotice.produce(makeContext());
    expect(block).not.toBeNull();
    expect(block?.id).toBe("config-quarantine-notice");
    expect(block?.text).toContain("<config_reset_notice>");
    expect(block?.text).toContain("</config_reset_notice>");
    expect(block?.text).toContain("/ws/config.json.corrupt-x.json");
    // The sentinel is left in place for subsequent turns until it ages out.
    expect(existsSync(NOTICE_PATHInjectorConfigQuarantineNotice)).toBe(true);
  });

  test("injects nothing on non-guardian turns even when the sentinel is fresh", async () => {
    writeNoticeInjectorConfigQuarantineNotice(new Date().toISOString());

    for (const trustClass of ["trusted_contact", "unknown"] as const) {
      const block = await injectorInjectorConfigQuarantineNotice.produce(
        makeContext({ trust: { sourceChannel: "slack", trustClass } }),
      );
      expect(block).toBeNull();
    }
    // The sentinel is untouched — it remains for guardian turns.
    expect(existsSync(NOTICE_PATHInjectorConfigQuarantineNotice)).toBe(true);
  });

  test("deletes the sentinel and injects nothing when it is stale (>7 days)", async () => {
    const eightDaysAgo = new Date(
      Date.now() - 8 * 24 * 60 * 60 * 1000,
    ).toISOString();
    writeNoticeInjectorConfigQuarantineNotice(eightDaysAgo);

    const block =
      await injectorInjectorConfigQuarantineNotice.produce(makeContext());
    expect(block).toBeNull();
    expect(existsSync(NOTICE_PATHInjectorConfigQuarantineNotice)).toBe(false);
  });
});
