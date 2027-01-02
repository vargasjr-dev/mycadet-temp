import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { OnboardingContext } from "./onboarding-context.js";

const TEST_DIR = process.env.CADET_WORKSPACE_DIR!;

const { buildSystemPrompt } = await import("../prompts/system-prompt.js");

describe("pre-chat onboarding contract", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
  });

  afterEach(() => {
    for (const name of [
      "IDENTITY.md",
      "SOUL.md",
      "USER.md",
      "users",
      "channels",
    ]) {
      const p = join(TEST_DIR, name);
      if (existsSync(p)) {
        rmSync(p, { recursive: true, force: true });
      }
    }
  });

  describe("handleSendMessage body.onboarding field", () => {
    test("onboarding field shape matches OnboardingContext interface", () => {
      // Validate that the expected shape accepted by conversation-routes
      // matches the OnboardingContext type definition.
      const context = {
        tools: ["slack", "linear"],
        tasks: ["code-building", "writing"],
        tone: "grounded",
        userName: "Alex",
        assistantName: "Pax",
      };

      // tools and tasks must be arrays of strings
      expect(Array.isArray(context.tools)).toBe(true);
      expect(context.tools.every((t: unknown) => typeof t === "string")).toBe(
        true,
      );
      expect(Array.isArray(context.tasks)).toBe(true);
      expect(context.tasks.every((t: unknown) => typeof t === "string")).toBe(
        true,
      );

      // tone must be a string
      expect(typeof context.tone).toBe("string");

      // userName and assistantName are optional strings
      expect(typeof context.userName).toBe("string");
      expect(typeof context.assistantName).toBe("string");
    });

    test("onboarding field allows omitting optional userName and assistantName", () => {
      const context: OnboardingContext = {
        tools: ["figma"],
        tasks: ["design"],
        tone: "energetic",
      };

      expect(context.userName).toBeUndefined();
      expect(context.assistantName).toBeUndefined();
    });
  });

  describe("system prompt injection with onboarding context", () => {
    test("injects onboarding context when provided", () => {
      const context = {
        tools: ["slack", "linear"],
        tasks: ["code-building"],
        tone: "warm",
        userName: "Alex",
        assistantName: "Nova",
      };

      const result = buildSystemPrompt({ onboardingContext: context });

      expect(result).toContain("## First-Run User Context");
      expect(result).toContain(
        "The user completed setup before this conversation.",
      );
      expect(result).toContain("- Daily tools: Slack, Linear");
      expect(result).toContain("- Common work: builds code, apps, or tools");
      expect(result).toContain("- Name: Alex");
      expect(result).toContain("- Chosen assistant name: Nova");
      expect(result).toContain("Apply this context quietly.");

      // Raw JSON must NOT be present
      expect(result).not.toContain("```json");
    });

    test("omits onboarding when context is absent", () => {
      expect(buildSystemPrompt()).not.toContain("## First-Run User Context");
    });
    test("accepts all four personality tones", () => {
      const tones = ["grounded", "warm", "energetic", "poetic"] as const;

      for (const tone of tones) {
        const context = {
          tools: ["slack"],
          tasks: ["writing"],
          tone,
          userName: "Alex",
        };

        const result = buildSystemPrompt({ onboardingContext: context });

        expect(result).toContain("## First-Run User Context");
        expect(result).toContain("## Voice");
        expect(result).toContain(`- Preferred initial voice: ${tone}`);
      }
    });

    test("renders compact markdown, not JSON", () => {
      const context = {
        tools: ["notion"],
        tasks: ["project-management"],
        tone: "warm",
        userName: "Jane",
        assistantName: "Kit",
      };

      const result = buildSystemPrompt({ onboardingContext: context });

      // Should contain compact markdown lines
      expect(result).toContain("## First-Run User Context");
      expect(result).toContain("- Name: Jane");
      expect(result).toContain("- Common work: plans and coordinates work");
      expect(result).toContain("- Daily tools: Notion");
      expect(result).toContain("- Chosen assistant name: Kit");
      expect(result).toContain("- Preferred initial voice: warm");

      // Must NOT contain JSON output
      expect(result).not.toContain("```json");
      const expectedJson = JSON.stringify(context, null, 2);
      expect(result).not.toContain(expectedJson);
    });

    test("renders prior assistants in first-run context", () => {
      const context: OnboardingContext = {
        tools: [],
        tasks: [],
        tone: "warm",
        userName: "Alex",
        priorAssistants: ["chatgpt", "claude", "perplexity"],
      };

      const result = buildSystemPrompt({ onboardingContext: context });

      expect(result).toContain("## First-Run User Context");
      expect(result).toContain(
        "- Prior AI assistants used: ChatGPT, Claude, Perplexity",
      );
    });

    test("empty tools/tasks arrays result in no Daily tools / Common work lines", () => {
      const context: OnboardingContext = {
        tools: [],
        tasks: [],
        tone: "warm",
        userName: "Alex",
      };

      const result = buildSystemPrompt({ onboardingContext: context });

      expect(result).toContain("## First-Run User Context");
      expect(result).toContain("- Name: Alex");
      expect(result).not.toContain("- Daily tools:");
      expect(result).not.toContain("- Common work:");
    });

    test("absent userName results in no Name line", () => {
      const context: OnboardingContext = {
        tools: ["slack"],
        tasks: ["writing"],
        tone: "warm",
      };

      const result = buildSystemPrompt({ onboardingContext: context });

      expect(result).toContain("## First-Run User Context");
      expect(result).not.toContain("- Name:");
      // Other fields should still be present
      expect(result).toContain("- Daily tools: Slack");
      expect(result).toContain(
        "- Common work: writes docs, emails, or content",
      );
      expect(result).toContain("- Preferred initial voice: warm");
    });
  });

  describe("end-to-end onboarding integration", () => {
    test("onboarding context produces compact markdown with normalized labels", () => {
      const context: OnboardingContext = {
        tools: ["slack", "notion", "linear"],
        tasks: ["code-building", "writing", "project-management"],
        tone: "grounded",
        userName: "Alice",
        assistantName: "Pax",
      };

      const result = buildSystemPrompt({ onboardingContext: context });

      // Heading is present
      expect(result).toContain("## First-Run User Context");

      // Normalized labels appear (capitalised tool names, human-readable task descriptions)
      expect(result).toContain("- Daily tools: Slack, Notion, Linear");
      expect(result).toContain("- Name: Alice");
      expect(result).toContain("- Chosen assistant name: Pax");
      expect(result).toContain("- Preferred initial voice: grounded");
      // Common work descriptions are normalised from task IDs
      expect(result).toContain("- Common work:");

      // No raw JSON anywhere in the onboarding context
      expect(result).not.toContain("```json");
      expect(result).not.toContain('"tools"');
      expect(result).not.toContain('"tasks"');
      expect(result).not.toContain('"tone"');
      expect(result).not.toContain('"userName"');
      expect(result).not.toContain('"assistantName"');
    });

    test("userPersona is included independently of onboarding context", () => {
      // User persona content now lives in `users/<slug>.md` and renders
      // via the `10-user-persona` bundled section in the static prefix.
      mkdirSync(join(TEST_DIR, "users"), { recursive: true });
      writeFileSync(
        join(TEST_DIR, "users", "default.md"),
        "# User Persona\n\nPrefers concise answers. Works in fintech.",
      );

      const result = buildSystemPrompt({
        // No onboardingContext — simulates post-onboarding conversation
      });

      expect(result).toContain("Prefers concise answers. Works in fintech.");
      expect(result).toContain("# User Persona");

      // No onboarding section should be present
      expect(result).not.toContain("## First-Run User Context");
      expect(result).not.toContain("First-Run Ritual");
    });

    test("userPersona appears alongside onboarding context during first run", () => {
      mkdirSync(join(TEST_DIR, "users"), { recursive: true });
      writeFileSync(
        join(TEST_DIR, "users", "default.md"),
        "# User Persona\n\nEarly-stage startup founder. Likes bullet points.",
      );
      const context: OnboardingContext = {
        tools: ["slack"],
        tasks: ["writing"],
        tone: "warm",
        userName: "Dana",
      };

      const result = buildSystemPrompt({
        onboardingContext: context,
      });

      expect(result).toContain("# User Persona");
      expect(result).toContain("Likes bullet points.");
      expect(result).toContain("## First-Run User Context");
      expect(result).toContain("- Name: Dana");
      expect(result).toContain("- Daily tools: Slack");
    });
  });
});
