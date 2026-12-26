import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { loadScenarios } from "./scenarios.js";

test("discovers YAML in filename order and rejects ambiguous or unsafe ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scenarios-"));
  const add = (file: string, id: string) =>
    writeFile(join(dir, file), `id: ${id}\nprompt: Hello`);
  try {
    expect(await loadScenarios(dir)).toEqual([]);
    await add("0002-a.yaml", "a");
    await add("0001-b.yaml", "b");
    await add("README.md", "ignored");
    expect((await loadScenarios(dir)).map((s) => s.id)).toEqual(["b", "a"]);
    expect(await loadScenarios(dir, "a")).toEqual([
      { id: "a", prompt: "Hello" },
    ]);
    await expect(loadScenarios(dir, "0002-a.yaml")).rejects.toThrow(
      "No scenario IDs match",
    );
    await add("0004-ab.yaml", "ab");
    expect((await loadScenarios(dir, "A")).map((s) => s.id)).toEqual([
      "a",
      "ab",
    ]);
    await expect(loadScenarios(dir, " ")).rejects.toThrow("empty");
    await add("0003-c.yaml", "a");
    await expect(loadScenarios(dir, "a")).rejects.toThrow("Duplicate");
    await expect(loadScenarios(dir)).rejects.toThrow("Duplicate");
    await add("0003-c.yaml", "../outside");
    await expect(loadScenarios(dir)).rejects.toThrow("Invalid");
  } finally {
    await rm(dir, { recursive: true });
  }
});
