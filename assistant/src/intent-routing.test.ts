import { describe, expect, test } from "bun:test";

const noopLogger = new Proxy<Record<string, unknown>>(
  {},
  {
    get: (_target, prop) => (prop === "child" ? () => noopLogger : () => {}),
  },
);

// ── Import after mocks ───────────────────────────────────────────────
const { buildSystemPrompt } = await import("./prompts/system-prompt.js");

// =====================================================================
// 1. Routing section removed from system prompt — guidance in tool descriptions
// =====================================================================

describe("Task/Schedule routing NOT in system prompt (moved to tool descriptions)", () => {
  test("system prompt does not contain the old routing section", () => {
    const prompt = buildSystemPrompt();
    expect(prompt).not.toContain(
      "## Tool Routing: Tasks vs Schedules vs Notifications",
    );
  });
});

// =====================================================================
// 3. Activation hints in skills catalog (replaces domain routing sections)
// =====================================================================

describe("Skills catalog and routing sections removed from system prompt", () => {
  test("domain routing sections are no longer in system prompt", () => {
    const prompt = buildSystemPrompt();
    expect(prompt).not.toContain("## Routing: Guardian Verification");
    expect(prompt).not.toContain("## Routing: Phone Calls");
    expect(prompt).not.toContain("## Routing: Voice Setup");
    expect(prompt).not.toContain("## Routing: Starter Tasks");
  });

  test("skills catalog is no longer in system prompt", () => {
    const prompt = buildSystemPrompt();
    expect(prompt).not.toContain("## Available Skills");
  });
});
