import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { rubricSchema } from "./grading.js";

export const scenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  rubric: rubricSchema.optional(),
  prompt: z.string().refine((value) => value.trim().length > 0),
});
export type Scenario = z.infer<typeof scenarioSchema>;

export async function loadScenarios(directory: string, filter?: string) {
  const files = (await readdir(directory))
    .filter((file) => file.endsWith(".yaml"))
    .sort();
  const scenarios: Scenario[] = [];
  const ids = new Set<string>();
  for (const file of files) {
    const result = scenarioSchema.safeParse(
      Bun.YAML.parse(await readFile(join(directory, file), "utf8")),
    );
    if (!result.success)
      throw new Error(`Invalid scenario in ${file}: ${result.error.message}`);
    const value = result.data;
    if (ids.has(value.id)) throw new Error(`Duplicate scenario id in ${file}`);
    ids.add(value.id);
    scenarios.push(value);
  }
  if (filter === undefined) return scenarios;
  const query = filter.trim().toLowerCase();
  if (!query) throw new Error("The scenario filter cannot be empty.");
  const selected = scenarios.filter((scenario) => scenario.id.includes(query));
  if (!selected.length) throw new Error(`No scenario IDs match "${filter}".`);
  return selected;
}
