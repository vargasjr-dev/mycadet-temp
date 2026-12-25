import { z } from "zod";

import { scenarioSchema, type Scenario } from "../scenarios.js";
import { evidenceSchema, execute, type Evidence } from "../trial.js";

const resultSchema = z.object({
  scenario: scenarioSchema,
  evidence: evidenceSchema,
});

export function collect(output: string, scenario: Scenario): Evidence {
  const result = resultSchema.parse(JSON.parse(output));
  if (
    result.scenario.id !== scenario.id ||
    result.scenario.prompt !== scenario.prompt
  )
    throw new Error("Guest returned a different scenario");
  return result.evidence;
}

if (import.meta.main) {
  const scenario = scenarioSchema.parse(
    JSON.parse(Buffer.from(process.argv[2], "base64").toString()),
  );
  const evidence = await execute(scenario);
  console.log(JSON.stringify({ scenario, evidence }));
}
