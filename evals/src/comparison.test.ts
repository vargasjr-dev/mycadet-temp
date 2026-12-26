import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { compare } from "./comparison.js";
import { profiles } from "./profile.js";
import { scenarioSchema } from "./scenarios.js";
import type { Evidence } from "./trial.js";

function answer(text: string): Evidence {
  return {
    receipt: { accepted: true, messageId: "user" },
    events: [
      { message: { type: "assistant_text_delta", text, messageId: "reply" } },
      { message: { type: "message_complete", messageId: "reply" } },
    ],
    conversationId: "test",
    history: {
      id: "test",
      messages: [
        { role: "user" },
        { role: "assistant", content: [{ type: "text", text }] },
      ],
    },
    reply: text,
  };
}

const short = scenarioSchema.parse({
  id: "short",
  prompt: "Reply in one word.",
  rubric: {
    version: 2,
    criteria: [
      { description: "One word", check: "maxWords", limit: 1, points: 100 },
    ],
  },
});

test("averages repeats including zero, then graded scenarios, with separate evidence for every trial", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comparison-"));
  let calls = 0;
  try {
    const scenarios = [
      short,
      { ...short, id: "another" },
      { id: "practice", prompt: "Hi" },
    ];
    const report = await compare(
      scenarios,
      profiles,
      {
        name: "fake",
        async run(scenario, profile) {
          calls++;
          expect(scenario).not.toHaveProperty("rubric");
          if (profile === profiles[1]) return answer("Too long");
          return answer(
            scenario.id === "short" && calls % 2 === 0 ? "Too long" : "OK",
          );
        },
      },
      2,
      dir,
    );
    expect(calls).toBe(12);
    expect(report.profiles.map((p) => p.score)).toEqual([75, 0]);
    expect(report.profiles[0].scenarios.map((s) => s.score)).toEqual([
      50,
      100,
      null,
    ]);
    expect(
      JSON.parse(await readFile(join(dir, "summary.json"), "utf8")),
    ).toMatchObject({ version: 1, trialsPerScenario: 2, world: "fake" });
    const paths = new Set<string>();
    for (const profile of report.profiles) {
      for (const scenario of profile.scenarios) {
        for (const trial of scenario.trials) {
          paths.add(trial.record);
          const evidence = JSON.parse(
            await readFile(join(dir, trial.record), "utf8"),
          );
          expect(evidence.profile.model).toBe(profile.model);
          expect(evidence.grade?.score ?? null).toBe(trial.score);
        }
      }
    }
    expect(paths.size).toBe(calls);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("one invalid attempt prevents a partial score without discarding the other profile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comparison-"));
  try {
    let calls = 0;
    const report = await compare(
      [short],
      profiles,
      {
        name: "fake",
        async run() {
          if (++calls === 1) throw new Error("offline");
          return answer("OK");
        },
      },
      2,
      dir,
    );
    expect(calls).toBe(4);
    expect(report.profiles[0]).toMatchObject({ invalid: 1, score: null });
    expect(report.profiles[0].scenarios[0].trials[0]).toMatchObject({
      error: "offline",
      score: null,
    });
    expect(report.profiles[1]).toMatchObject({ invalid: 0, score: 100 });
  } finally {
    await rm(dir, { recursive: true });
  }
});
