import { z } from "zod";

import { withTrial } from "../progress.js";
import { profiles, type CadetProfile } from "../profile.js";
import { scenarioSchema, type Scenario } from "../scenarios.js";
import { evidenceSchema, execute, type Evidence } from "../trial.js";

const requestSchema = z.object({
  scenario: scenarioSchema,
  profile: z.string(),
});
const resultSchema = requestSchema.extend({ evidence: evidenceSchema });

export function encodeRequest(scenario: Scenario, profile: CadetProfile) {
  return Buffer.from(
    JSON.stringify({ scenario, profile: profile.id }),
  ).toString("base64");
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
  if (result.profile !== profile.id)
    throw new Error("Guest returned a different profile");
  return result.evidence;
}

if (import.meta.main) {
  const request = requestSchema.parse(
    JSON.parse(Buffer.from(process.argv[2], "base64").toString()),
  );
  const profile = profiles.find((p) => p.id === request.profile);
  if (!profile)
    throw new Error("Unknown profile in guest image. Rebuild the image.");
  if (profile.provider === "anthropic") {
    // Baseten forwards the key via stdin, separately from the public request.
    process.env.ANTHROPIC_API_KEY = (await Bun.stdin.text()).trim();
    if (!process.env.ANTHROPIC_API_KEY)
      throw new Error("Missing Anthropic key in guest");
  }
  const evidence = await withTrial(() => execute(request.scenario, profile), {
    guest: true,
  });
  console.log(JSON.stringify({ ...request, evidence }));
}
