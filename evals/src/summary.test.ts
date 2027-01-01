import { expect, test } from "bun:test";
import { formatSummary } from "./summary.js";

const trial = {
  scenario: { id: "greeting", prompt: "Who are you?" },
  profile: { model: "qwen3.5:4b" },
};

test("the job summary shows the exchange and checks even at zero points", () => {
  const summary = formatSummary({
    ...trial,
    status: "completed",
    reply: "Hi!\n\n# Heading\r\n<img src='external'>",
    grade: {
      version: 1,
      wordCount: 5,
      score: 0,
      firstText: 0,
      firstTool: null,
      checks: [
        {
          check: "oneClosingQuestion",
          description: "Ask a question.",
          points: 100,
          passed: false,
        },
      ],
    },
  });
  expect(summary).toContain("## greeting · 0/100");
  expect(summary).toContain("Guardian\n      Who are you?");
  expect(summary).toContain("Cadet\n      Hi!");
  expect(summary).toContain("\n      # Heading\n      <img");
  expect(summary).toContain("FAIL  Ask a question. (100 pts)");
});

test("invalid trials explain the failed stage without a score", () => {
  const summary = formatSummary({
    ...trial,
    status: "invalid",
    failedStage: "Hatching Cadet",
    error: "no space left on device",
  });
  expect(summary).toContain("## greeting · Invalid");
  expect(summary).toContain("Hatching Cadet\n    no space left on device");
  expect(summary).not.toContain("/100");
});
