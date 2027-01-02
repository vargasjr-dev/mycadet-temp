import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const templatesDir = join(import.meta.dirname, "templates");
const identity = readFileSync(join(templatesDir, "IDENTITY.md"), "utf-8");

describe("onboarding template contracts", () => {
  describe("IDENTITY.md", () => {
    test("contains canonical fields: Name, Nature, Personality, Emoji", () => {
      expect(identity).toContain("**Name:**");
      expect(identity).toContain("**Nature:**");
      expect(identity).toContain("**Personality:**");
      expect(identity).toContain("**Emoji:**");
    });

    test("does not invite assistant-owned identity restructuring", () => {
      expect(identity).not.toContain("This file is yours");
      expect(identity).not.toContain("parsed by the app");
    });
  });

  // Legacy `templates/USER.md` was removed by workspace migration
  // `031-drop-user-md`. Guardian persona content is now seeded via
  // `GUARDIAN_PERSONA_TEMPLATE` in `prompts/persona-resolver.ts` and
  // lives on disk at `users/<slug>.md`.
});
