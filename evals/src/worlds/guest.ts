import { z } from "zod";

import { scenarioSchema, type Scenario } from "../scenarios.js";
import { evidenceSchema, execute, type Evidence } from "../trial.js";

const resultSchema = z.object({
  scenario: scenarioSchema,
  evidence: evidenceSchema,
  error: z.string().optional(),
});

export function collect(
  output: string,
  scenario: Scenario,
  evidence: Evidence,
) {
  const result = resultSchema.parse(JSON.parse(output));
  if (
    result.scenario.id !== scenario.id ||
    result.scenario.prompt !== scenario.prompt
  )
    throw new Error("Guest returned a different scenario");
  Object.assign(evidence, result.evidence);
  if (result.error !== undefined) throw new Error(result.error);
  if (!evidence.receipt?.accepted || !evidence.events.length)
    throw new Error("Missing guest evidence");
}

if (import.meta.main) {
  const scenario = scenarioSchema.parse(
    JSON.parse(Buffer.from(process.argv[2], "base64").toString()),
  );
  const evidence: Evidence = { events: [] };
  let error: string | undefined;
  try {
    await execute(scenario, "local", evidence);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  console.log(JSON.stringify({ scenario, evidence, error }));
}
