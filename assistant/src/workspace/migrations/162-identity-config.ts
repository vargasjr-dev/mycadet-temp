import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "@mycadet/shared/atomic-write";

import { isTemplatePlaceholder } from "../../daemon/handlers/identity.js";
import { resolveBundledDir } from "../../util/bundled-asset.js";
import { isPlainObject } from "../../util/object.js";
import type { WorkspaceMigration } from "./types.js";

const scaffold = new Set([
  "# Identity",
  "# IDENTITY.md",
  "_ Lines starting with _ are comments - they won't appear in the system prompt",
  "{{#hasSavedName}}",
  "{{/hasSavedName}}",
  "_ - **Emoji:**",
  ...["Nature", "Personality", "Role"].flatMap((label) => [
    `_ - **${label}:**`,
    `- **${label}:** _(not yet established)_`,
  ]),
]);

export const identityConfigMigration: WorkspaceMigration = {
  id: "162-identity-config",
  description:
    "Move the Cadet name and emoji from IDENTITY.md into config.json",
  retryFailedCheckpoint: true,
  run(workspaceDir) {
    const path = join(workspaceDir, "IDENTITY.md");
    if (!existsSync(path)) {
      return;
    }
    const original = readFileSync(path, "utf8");
    if (original.includes("{{assistantName}}")) {
      return;
    }

    // Only interpret labels in the identity header. A later section might
    // describe someone else or include examples of the old format.
    const [header = "", ...sections] = original.split(/(?=^## )/m);
    const saved: Record<string, string> = {};
    let found = false;
    const prose = header
      .replace(/{{\^hasAssistantName}}[\s\S]*?{{\/hasAssistantName}}/g, "")
      .split(/\r?\n/)
      .filter((line) => {
        const text = line.trim();
        const field = /^(?:- )?(?:\*\*)?(Name|Emoji):(?:\*\*)?\s*(.*)$/i.exec(
          text,
        );
        if (field) {
          found = true;
          const value = field[2].trim();
          if (value && !isTemplatePlaceholder(value)) {
            saved[field[1].toLowerCase()] = value;
          }
          return false;
        }
        return !scaffold.has(text);
      })
      .join("\n")
      .trim();
    if (!found) {
      return;
    }
    const remaining = [
      prose,
      ...sections.filter((section) => section.trim() !== "## Avatar"),
    ]
      .filter(Boolean)
      .join("\n\n")
      .trim();
    const templates = resolveBundledDir(
      import.meta.dirname ?? __dirname,
      "../../prompts/templates",
      "templates",
    );
    const template = readFileSync(
      join(templates, "IDENTITY.md"),
      "utf8",
    ).trimEnd();

    // Commit values first so a retry after interruption never loses a name.
    if (Object.keys(saved).length) {
      const configPath = join(workspaceDir, "config.json");
      const config: unknown = existsSync(configPath)
        ? JSON.parse(readFileSync(configPath, "utf8"))
        : {};
      if (
        !isPlainObject(config) ||
        (config.identity !== undefined && !isPlainObject(config.identity))
      ) {
        throw new Error("Invalid workspace identity config");
      }
      config.identity = { ...saved, ...config.identity };
      writeFileAtomic(configPath, JSON.stringify(config, null, 2) + "\n");
    }
    writeFileAtomic(
      path,
      template + (remaining ? "\n\n" + remaining : "") + "\n",
    );
  },
  down() {
    // Retain the user's settings and any subsequent prompt edits.
  },
};
