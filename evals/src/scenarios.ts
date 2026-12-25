import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Scenario {
  id: string;
  prompt: string;
}

export async function loadScenarios(directory: string) {
  const files = (await readdir(directory))
    .filter((file) => file.endsWith(".yaml"))
    .sort();
  const scenarios: Scenario[] = [];
  const ids = new Set<string>();
  for (const file of files) {
    const value = Bun.YAML.parse(await readFile(join(directory, file), "utf8"));
    if (
      !value ||
      typeof value !== "object" ||
      !("id" in value) ||
      typeof value.id !== "string" ||
      !/^[a-z0-9][a-z0-9-]*$/.test(value.id) ||
      !("prompt" in value) ||
      typeof value.prompt !== "string" ||
      !value.prompt.trim()
    )
      throw new Error(`Invalid scenario in ${file}`);
    if (ids.has(value.id)) throw new Error(`Duplicate scenario id in ${file}`);
    ids.add(value.id);
    scenarios.push({ id: value.id, prompt: value.prompt });
  }
  return scenarios;
}
