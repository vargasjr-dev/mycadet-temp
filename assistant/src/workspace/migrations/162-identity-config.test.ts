import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { identityConfigMigration as migration } from "./162-identity-config.js";

let dir: string;
let config: string;
let identity: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "identity-config-"));
  config = join(dir, "config.json");
  identity = join(dir, "IDENTITY.md");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("keeps existing settings, emoji and custom prose across retries", async () => {
  writeFileSync(
    config,
    JSON.stringify({ identity: { name: "New" }, other: true }),
  );
  writeFileSync(
    identity,
    "# Identity\n- Name: Old\n- **Emoji:** 🌱\n- **Role:** Tutor\n\n## Avatar\nA tree.\n",
  );
  await migration.run(dir);
  await migration.run(dir);
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
    identity: { name: "New", emoji: "🌱" },
    other: true,
  });
  const text = readFileSync(identity, "utf8");
  expect(text).toContain("{{assistantName}}");
  expect(text).toContain("- **Role:** Tutor\n\n## Avatar\nA tree.");
  expect(text).not.toContain("Old");
});
test("replaces the old scaffold without persisting placeholders", async () => {
  writeFileSync(
    identity,
    "# Identity\n{{^hasAssistantName}}old{{/hasAssistantName}}\n{{#hasSavedName}}\n- **Name:** _(not yet chosen)_\n{{/hasSavedName}}\n_ - **Emoji:**\n## Avatar\n",
  );
  await migration.run(dir);
  expect(readFileSync(identity, "utf8")).toBe(
    readFileSync(
      join(import.meta.dirname, "../../prompts/templates/IDENTITY.md"),
      "utf8",
    ),
  );
  expect(existsSync(config)).toBe(false);
});
test("leaves a name recoverable if config is malformed", async () => {
  writeFileSync(config, "{");
  writeFileSync(identity, "- **Name:** Pax");
  await expect(async () => await migration.run(dir)).toThrow();
  expect(readFileSync(identity, "utf8")).toBe("- **Name:** Pax");
  writeFileSync(config, "{}");
  await migration.run(dir);
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
    identity: { name: "Pax" },
  });
});
