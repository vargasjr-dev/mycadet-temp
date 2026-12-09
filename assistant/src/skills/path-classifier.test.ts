import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  isSkillSourcePath,
  normalizeDirPath,
  normalizeFilePath,
} from "./path-classifier.js";

describe("normalizeDirPath symlink resolution for non-existent paths", () => {
  let realDir: string;
  let symlinkDir: string;

  beforeAll(() => {
    // Create a real temp directory and a symlink pointing to it.
    // Resolve realDir through realpathSync because tmpdir() may itself
    // traverse symlinks (e.g. /var → /private/var on macOS).
    const raw = mkdtempSync(join(tmpdir(), "path-classifier-real-"));
    realDir = realpathSync(raw);
    symlinkDir = realDir + "-link";
    symlinkSync(realDir, symlinkDir);
  });

  afterAll(() => {
    rmSync(symlinkDir);
    rmSync(realDir, { recursive: true });
  });

  test("resolves symlink ancestor when target dir does not exist", () => {
    const nonExistent = join(symlinkDir, "nonexistent");
    const normalized = normalizeDirPath(nonExistent);

    // Should resolve through the symlink to the real path
    expect(normalized.startsWith(realDir)).toBe(true);
    expect(normalized).toContain("nonexistent");
    expect(normalized.endsWith("/")).toBe(true);
  });

  test("normalizeDirPath and normalizeFilePath agree on symlinked prefix", () => {
    const nonExistentDir = join(symlinkDir, "nonexistent");
    const nonExistentFile = join(symlinkDir, "nonexistent", "file.ts");

    const dirNorm = normalizeDirPath(nonExistentDir);
    const fileNorm = normalizeFilePath(nonExistentFile);

    // Both should resolve through the symlink, so file path starts with dir path
    expect(fileNorm.startsWith(dirNorm)).toBe(true);
  });

  test("isSkillSourcePath matches file under symlinked extra root", () => {
    const extraRoot = join(symlinkDir, "nonexistent");
    const filePath = join(symlinkDir, "nonexistent", "my-skill", "tool.ts");

    expect(isSkillSourcePath(filePath, [extraRoot])).toBe(true);
  });

  test("normalizeDirPath resolves existing path through symlink", () => {
    // The symlink dir itself exists, so this should resolve via realpathSync
    const normalized = normalizeDirPath(symlinkDir);
    expect(normalized.startsWith(realDir)).toBe(true);
    expect(normalized.endsWith("/")).toBe(true);
  });

  test("normalizeDirPath handles deeply nested non-existent paths", () => {
    const deep = join(symlinkDir, "a", "b", "c", "d");
    const normalized = normalizeDirPath(deep);

    expect(normalized.startsWith(realDir)).toBe(true);
    expect(normalized).toContain(join("a", "b", "c", "d"));
    expect(normalized.endsWith("/")).toBe(true);
  });
});

describe("bundled-skill retrieval guard", () => {
  const ASSISTANT_DIR = join(import.meta.dir, "../..");
  const REPO_ROOT = join(ASSISTANT_DIR, "..");
  const BUNDLED_SKILLS_DIR = join(
    ASSISTANT_DIR,
    "src",
    "config",
    "bundled-skills",
  );
  const FIRST_PARTY_SKILLS_DIR = join(REPO_ROOT, "skills");

  function collectSkillFiles(rootDir: string): string[] {
    const pending = [rootDir];
    const files: string[] = [];

    while (pending.length > 0) {
      const current = pending.pop();
      if (!current) {
        continue;
      }
      const entries = readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(current, entry.name);
        if (entry.isDirectory()) {
          pending.push(fullPath);
          continue;
        }
        if (entry.isFile() && entry.name === "SKILL.md") {
          files.push(fullPath);
        }
      }
    }

    return files;
  }

  const ALL_SKILL_FILES = [
    ...collectSkillFiles(BUNDLED_SKILLS_DIR),
    ...collectSkillFiles(FIRST_PARTY_SKILLS_DIR),
  ];

  const GATEWAY_RETRIEVAL_BANLIST: Array<{
    skillDir: string;
    skillPath: string;
    bannedSnippets: string[];
  }> = [
    {
      skillDir: FIRST_PARTY_SKILLS_DIR,
      skillPath: "guardian-verify-setup/SKILL.md",
      bannedSnippets: [
        'curl -s "$INTERNAL_GATEWAY_BASE_URL/v1/channel-verification-sessions/status',
      ],
    },
    {
      skillDir: FIRST_PARTY_SKILLS_DIR,
      skillPath: "telegram-setup/SKILL.md",
      bannedSnippets: [
        'curl -s "$INTERNAL_GATEWAY_BASE_URL/v1/integrations/telegram/config',
      ],
    },
    {
      skillDir: FIRST_PARTY_SKILLS_DIR,
      skillPath: "twilio-setup/SKILL.md",
      bannedSnippets: [
        'curl -s "$INTERNAL_GATEWAY_BASE_URL/v1/integrations/twilio/config"',
        'curl -s "$INTERNAL_GATEWAY_BASE_URL/v1/integrations/twilio/numbers"',
      ],
    },
    {
      skillDir: BUNDLED_SKILLS_DIR,
      skillPath: "phone-calls/SKILL.md",
      bannedSnippets: [
        'curl -s "$INTERNAL_GATEWAY_BASE_URL/v1/integrations/twilio/config"',
      ],
    },
    {
      skillDir: FIRST_PARTY_SKILLS_DIR,
      skillPath: "public-ingress/SKILL.md",
      bannedSnippets: [
        'curl -s "$INTERNAL_GATEWAY_BASE_URL/v1/',
        "security find-generic-password",
        "secret-tool lookup service mycadet account credential/ngrok/authtoken",
      ],
    },
    {
      skillDir: FIRST_PARTY_SKILLS_DIR,
      skillPath: "voice-setup/SKILL.md",
      bannedSnippets: [
        "assistant config get elevenlabs.voiceId",
        "assistant config get calls.enabled",
      ],
    },
    {
      skillDir: FIRST_PARTY_SKILLS_DIR,
      skillPath: "email-setup/SKILL.md",
      bannedSnippets: [
        "host_bash",
        "assistant email create",
        "assistant config set email.address",
      ],
    },
  ];

  const CREDENTIAL_LOOKUP_ALLOWLIST = new Set<string>([
    // Keep empty unless a credential lookup instruction is intentionally required.
  ]);

  const CREDENTIAL_LOOKUP_PATTERNS = [
    "security find-generic-password",
    "secret-tool lookup service mycadet account credential:",
    "secret-tool lookup service mycadet account credential/",
  ];

  const HOST_BASH_RETRIEVAL_ALLOWLIST = new Set<string>([
    // Keep empty unless a host-only retrieval command is intentionally required.
  ]);

  const RETRIEVAL_MARKERS = [
    "assistant config get",
    "assistant email status",
    "assistant email inbox list",
    "assistant email provider get",
  ];

  describe("bundled skill retrieval guard", () => {
    test("migrated skills do not reintroduce direct gateway/credential lookup retrieval snippets", () => {
      const violations: string[] = [];

      for (const rule of GATEWAY_RETRIEVAL_BANLIST) {
        const abs = join(rule.skillDir, rule.skillPath);
        const content = readFileSync(abs, "utf-8");
        for (const snippet of rule.bannedSnippets) {
          if (content.includes(snippet)) {
            violations.push(
              `${rule.skillPath}: contains banned snippet "${snippet}"`,
            );
          }
        }
      }

      if (violations.length > 0) {
        const message = [
          "Skill retrieval contract regression detected.",
          "Migrated skills must not reintroduce direct gateway/credential lookup retrieval snippets.",
          "",
          "Violations:",
          ...violations.map((v) => `  - ${v}`),
        ].join("\n");

        expect(violations, message).toEqual([]);
      }
    });

    test("skills do not contain direct credential lookup instructions", () => {
      const violations: string[] = [];

      for (const skillFile of ALL_SKILL_FILES) {
        const rel = relative(REPO_ROOT, skillFile).replaceAll("\\", "/");
        if (CREDENTIAL_LOOKUP_ALLOWLIST.has(rel)) {
          continue;
        }
        const content = readFileSync(skillFile, "utf-8");
        for (const pattern of CREDENTIAL_LOOKUP_PATTERNS) {
          if (content.includes(pattern)) {
            violations.push(`${rel}: contains "${pattern}"`);
          }
        }
      }

      if (violations.length > 0) {
        const message = [
          "Direct credential lookup instructions were found in skills.",
          "Use the `assistant credentials` CLI and proxied flows instead.",
          "",
          "Violations:",
          ...violations.map((v) => `  - ${v}`),
          "",
          "Add intentional exceptions to CREDENTIAL_LOOKUP_ALLOWLIST only when required.",
        ].join("\n");

        expect(violations, message).toEqual([]);
      }
    });

    test("skills do not require host_bash for Cadet CLI retrieval commands", () => {
      const violations: string[] = [];

      for (const skillFile of ALL_SKILL_FILES) {
        const rel = relative(REPO_ROOT, skillFile).replaceAll("\\", "/");
        if (HOST_BASH_RETRIEVAL_ALLOWLIST.has(rel)) {
          continue;
        }
        const content = readFileSync(skillFile, "utf-8");
        const hasHostBash = content.includes("host_bash");
        if (!hasHostBash) {
          continue;
        }
        const hasRetrievalMarker = RETRIEVAL_MARKERS.some((marker) =>
          content.includes(marker),
        );
        if (!hasRetrievalMarker) {
          continue;
        }
        violations.push(
          `${rel}: contains host_bash with Cadet CLI retrieval markers (${RETRIEVAL_MARKERS.join(", ")})`,
        );
      }

      if (violations.length > 0) {
        const message = [
          "Skills must not require host_bash for Cadet CLI retrieval commands.",
          "Use sandboxed bash for retrieval flows unless an explicit exception is documented.",
          "",
          "Violations:",
          ...violations.map((v) => `  - ${v}`),
          "",
          "Add intentional exceptions to HOST_BASH_RETRIEVAL_ALLOWLIST only when required.",
        ].join("\n");

        expect(violations, message).toEqual([]);
      }
    });
  });
});
