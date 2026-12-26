import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CadetProfile } from "./profile.js";
import type { Scenario } from "./scenarios.js";
import { runTrial, type World } from "./trial.js";

interface TrialResult {
  record: string;
  score: number | null;
  error?: string;
}

function mean(scores: number[]) {
  return scores.length
    ? scores.reduce((sum, score) => sum + score, 0) / scores.length
    : null;
}

export async function compare(
  scenarios: Scenario[],
  profiles: CadetProfile[],
  world: World,
  trials: number,
  directory: string,
) {
  const results = [];
  for (const profile of profiles) {
    const cases = [];
    let invalid = 0;
    for (const scenario of scenarios) {
      const records: TrialResult[] = [];
      for (let attempt = 1; attempt <= trials; attempt++) {
        const relative = join(profile.id, String(attempt));
        const path = join(directory, relative);
        await mkdir(path, { recursive: true, mode: 0o700 });
        const record = join(relative, scenario.id + ".json");
        try {
          const grade = await runTrial(scenario, world, profile, path);
          records.push({ record, score: grade?.score ?? null });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          records.push({ record, score: null, error: message });
          invalid++;
          console.error(`${record} failed: ${message}`);
        }
      }
      const scores = records.flatMap((r) =>
        r.score === null ? [] : [r.score],
      );
      cases.push({
        scenario: scenario.id,
        rubricVersion: scenario.rubric?.version,
        score: scores.length === trials ? mean(scores) : null,
        trials: records,
      });
    }
    // Give each graded scenario equal weight. Never average away missing trials.
    const scores = cases.flatMap((c) => (c.score === null ? [] : [c.score]));
    results.push({
      id: profile.id,
      model: profile.model,
      score: invalid ? null : mean(scores),
      invalid,
      scenarios: cases,
    });
  }
  const summary = {
    benchmark: "personal-intelligence",
    version: 1,
    scenarioDigest: createHash("sha256")
      .update(JSON.stringify(scenarios))
      .digest("hex"),
    world: world.name,
    trialsPerScenario: trials,
    profiles: results,
  };
  await writeFile(
    join(directory, "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
    { mode: 0o600 },
  );
  return summary;
}
