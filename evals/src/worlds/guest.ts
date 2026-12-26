import { z } from "zod";

import { profiles, type CadetProfile } from "../profile.js";
import { scenarioSchema, type Scenario } from "../scenarios.js";
import { evidenceSchema, execute, type Evidence } from "../trial.js";

const requestSchema = z.object({
  scenario: scenarioSchema,
  profile: z.object({ id: z.string(), model: z.string() }),
});
const resultSchema = requestSchema.extend({ evidence: evidenceSchema });

export function encodeRequest(scenario: Scenario, profile: CadetProfile) {
  const request = {
    scenario,
    profile: { id: profile.id, model: profile.model },
  };
  return Buffer.from(JSON.stringify(request)).toString("base64");
}

export function collect(
  output: string,
  scenario: Scenario,
  profile: CadetProfile,
): Evidence {
  const result = resultSchema.parse(JSON.parse(output));
  if (
    result.scenario.id !== scenario.id ||
    result.scenario.prompt !== scenario.prompt
  )
    throw new Error("Guest returned a different scenario");
  if (
    result.profile.id !== profile.id ||
    result.profile.model !== profile.model
  )
    throw new Error("Guest returned a different profile");
  return result.evidence;
}

if (import.meta.main) {
  const request = requestSchema.parse(
    JSON.parse(Buffer.from(process.argv[2], "base64").toString()),
  );
  const profile = profiles.find(
    (p) => p.id === request.profile.id && p.model === request.profile.model,
  );
  if (!profile)
    throw new Error("Unknown profile in guest image. Rebuild the image.");
  const evidence = await execute(request.scenario, profile);
  console.log(JSON.stringify({ ...request, evidence }));
}
