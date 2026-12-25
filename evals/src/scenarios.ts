import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

export const scenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  prompt: z.string().refine((value) => value.trim().length > 0),
});
export type Scenario = z.infer<typeof scenarioSchema>;

// Grading stays on the host. Only the public scenario goes to a world.
const benchmarkScenarioSchema = scenarioSchema.extend({
  grader: z.literal("greeting").optional(),
});
export type BenchmarkScenario = z.infer<typeof benchmarkScenarioSchema>;

export async function loadScenarios(directory: string) {
  const files = (await readdir(directory))
    .filter((file) => file.endsWith(".yaml"))
    .sort();
  const scenarios: BenchmarkScenario[] = [];
  const ids = new Set<string>();
  for (const file of files) {
    const result = benchmarkScenarioSchema.safeParse(
      Bun.YAML.parse(await readFile(join(directory, file), "utf8")),
    );
    if (!result.success)
      throw new Error(`Invalid scenario in ${file}: ${result.error.message}`);
    const value = result.data;
    if (ids.has(value.id)) throw new Error(`Duplicate scenario id in ${file}`);
    ids.add(value.id);
    scenarios.push(value);
  }
  return scenarios;
}
