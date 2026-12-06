import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

process.env.DISABLE_HTTP_AUTH = "true";

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadManifest(skillDir: string) {
  const manifestPath = resolve(
    __dirname,
    `./config/bundled-skills/${skillDir}/TOOLS.json`,
  );
  return JSON.parse(readFileSync(manifestPath, "utf-8"));
}

const messagingManifest = loadManifest("messaging");
describe("Messaging skill split", () => {
  const expectedMessagingToolNames = [
    "messaging_auth_test",
    "messaging_list_conversations",
    "messaging_read",
    "messaging_search",
    "messaging_send",
    "messaging_mark_read",
    "messaging_analyze_style",
    "messaging_draft",
    "messaging_sender_digest",
    "messaging_archive_by_sender",
  ];

  test("messaging/TOOLS.json contains all expected messaging_* tool names", () => {
    const names: string[] = messagingManifest.tools.map(
      (t: { name: string }) => t.name,
    );
    for (const name of expectedMessagingToolNames) {
      expect(names).toContain(name);
    }
  });

  test("messaging/TOOLS.json contains NO gmail_*, sequence_*, or google_contacts tools", () => {
    const names: string[] = messagingManifest.tools.map(
      (t: { name: string }) => t.name,
    );
    for (const name of names) {
      expect(name).not.toMatch(/^gmail_/);
      expect(name).not.toMatch(/^sequence_/);
      expect(name).not.toBe("google_contacts");
    }
  });
});
