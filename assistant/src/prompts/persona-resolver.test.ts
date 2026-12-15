import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { getGuardianDelivery } from "../contacts/guardian-delivery-reader.js";
import { resolveUserName } from "../daemon/identity-helpers.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import {
  ensureGuardianPersonaFile,
  resolveGuardianPersona,
  resolveGuardianPersonaPath,
  resolveGuardianPersonaStrict,
  resolveUserSlug,
  writeOnboardingSection,
} from "./persona-resolver.js";
/**
 * Tests for persona-resolver helpers used by the drop-user-md migration:
 * `resolveGuardianPersonaPath` and `ensureGuardianPersonaFile`.
 *
 * The module under test reads/writes files under `getWorkspaceDir()`,
 * so these tests stub `util/layout.js` to point at an ephemeral temp
 * directory and stub `contacts/contact-store.js` to control which
 * guardian (if any) is returned by the resolver.
 */

// Captured at module scope: the preload cleans up its env var between suites.
const PRELOAD_WS = process.env.CADET_WORKSPACE_DIR!;

// ── Mock state ────────────────────────────────────────────────────

interface GuardianDeliveryStub {
  channelType: string;
  address: string;
  status: string;
}

let mockWorkspaceDir: string = "";
// Gateway guardian delivery cache, keyed by the same source the production
// peek reads; the guardian's userFile (local INFO) is joined separately via
// findContactByAddress on the delivery's address.
let mockGuardianDeliveries: GuardianDeliveryStub[] = [];
let mockContactsByAddress: Record<string, { userFile: string | null }> = {};
// Simulates a cold sync cache: the sync `peek` returns nothing until the async
// `getGuardianDelivery` warm runs and populates `mockGuardianDeliveries`. The
// pending list is what the warm reveals.
let pendingWarmDeliveries: GuardianDeliveryStub[] | null = null;

/**
 * Seed a cadet guardian: a gateway delivery for the cadet channel plus the
 * local contact (by address) carrying its userFile.
 */
function seedCadetGuardian(userFile: string | null): void {
  mockGuardianDeliveries = [
    { channelType: "cadet", address: "cadet:self", status: "active" },
  ];
  mockContactsByAddress["cadet:cadet:self"] = { userFile };
}

// ── Mock modules (must precede imports from the module under test) ──

mock.module("../contacts/contact-store.js", () => ({
  findContactByAddress: (channelType: string, address: string) =>
    mockContactsByAddress[`${channelType}:${address}`] ?? null,
}));

mock.module("../contacts/guardian-delivery-reader.js", () => ({
  peekCachedGuardianDelivery: (input?: { channelTypes?: string[] }) => {
    if (!input?.channelTypes) {
      return mockGuardianDeliveries;
    }
    return mockGuardianDeliveries.filter((g) =>
      input.channelTypes!.includes(g.channelType),
    );
  },
  // Warming the cache: reveals the pending guardian to the sync peek above,
  // mirroring how the production single-flight read populates the cache key.
  getGuardianDelivery: async (_input?: { channelTypes?: string[] }) => {
    if (pendingWarmDeliveries) {
      mockGuardianDeliveries = pendingWarmDeliveries;
      pendingWarmDeliveries = null;
    }
    return mockGuardianDeliveries;
  },
  guardianForChannel: (list: GuardianDeliveryStub[], channelType: string) =>
    list.find((g) => g.channelType === channelType && g.status === "active"),
  anyGuardian: (list: GuardianDeliveryStub[]) => list[0],
}));

// Import AFTER mocks so the module under test binds to the stubbed
// implementations.

// ── Temp workspace scaffold ───────────────────────────────────────

beforeEach(() => {
  // The preload owns CADET_WORKSPACE_DIR (a real temp workspace); give this
  // test a clean one by wiping its contents.
  mockWorkspaceDir = PRELOAD_WS;
  rmSync(mockWorkspaceDir, { recursive: true, force: true });
  mkdirSync(mockWorkspaceDir, { recursive: true });
  mockGuardianDeliveries = [];
  mockContactsByAddress = {};
  pendingWarmDeliveries = null;
});

// ── resolveGuardianPersonaPath ─────────────────────────────────────

describe("resolveGuardianPersonaPath", () => {
  test("returns null when no guardian exists", () => {
    expect(resolveGuardianPersonaPath()).toBeNull();
  });

  test("returns absolute path when guardian has userFile set", () => {
    seedCadetGuardian("alice.md");

    const result = resolveGuardianPersonaPath();
    expect(result).toBe(join(mockWorkspaceDir, "users", "alice.md"));
  });

  test("falls back to default (null path) on a cold cache, but resolves the guardian after a warm", async () => {
    // Cold start: the guardian binding exists upstream but the sync cache is
    // empty, so a bare sync resolution misses it and falls back to default.
    pendingWarmDeliveries = [
      { channelType: "cadet", address: "cadet:self", status: "active" },
    ];
    mockContactsByAddress["cadet:cadet:self"] = { userFile: "alice.md" };

    expect(resolveGuardianPersonaPath()).toBeNull();

    // Async callers warm the cadet guardian-delivery cache before the sync
    // resolution; afterwards the guardian slug resolves instead of default.md.
    await getGuardianDelivery({ channelTypes: ["cadet"] });

    expect(resolveGuardianPersonaPath()).toBe(
      join(mockWorkspaceDir, "users", "alice.md"),
    );
  });
});

// ── ensureGuardianPersonaFile ──────────────────────────────────────

describe("ensureGuardianPersonaFile", () => {
  test("writes the template when the file is missing", () => {
    const userFile = "alice.md";
    const filePath = join(mockWorkspaceDir, "users", userFile);

    expect(existsSync(filePath)).toBe(false);

    ensureGuardianPersonaFile(userFile);

    expect(existsSync(filePath)).toBe(true);
    const content = readFileSync(filePath, "utf-8");
    expect(content).toContain("# User Profile");
    expect(content).toContain("Preferred name/reference:");
    expect(content).toContain("Daily tools:");
    // Sanity check the comment-line prefix survives verbatim.
    expect(content.startsWith("_ Lines starting with _ are comments")).toBe(
      true,
    );
  });

  test("is a no-op when the file already exists (does not clobber)", () => {
    const userFile = "alice.md";
    const dir = join(mockWorkspaceDir, "users");
    const filePath = join(dir, userFile);
    const existingContent =
      "# Existing user notes\n\n- Likes sparkling water\n";

    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, existingContent, "utf-8");

    ensureGuardianPersonaFile(userFile);

    const content = readFileSync(filePath, "utf-8");
    expect(content).toBe(existingContent);
  });
});

// ── resolveGuardianPersonaStrict ───────────────────────────────────

describe("resolveGuardianPersonaStrict", () => {
  test("returns null when no guardian contact exists", () => {
    expect(resolveGuardianPersonaStrict()).toBeNull();
  });

  test("returns null when the guardian's own file is missing, even if default.md exists", () => {
    seedCadetGuardian("alice.md");

    // default.md is populated but alice.md is not on disk.
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(
      join(usersDir, "default.md"),
      "- Preferred name/reference: DefaultName\n",
      "utf-8",
    );

    // Strict variant must not leak default.md content.
    expect(resolveGuardianPersonaStrict()).toBeNull();
    // Sanity: the non-strict variant DOES fall back to default.md, which
    // is the documented divergence these tests pin down.
    expect(resolveGuardianPersona()).toContain("DefaultName");
  });

  test("returns guardian file content when present", () => {
    seedCadetGuardian("alice.md");

    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(
      join(usersDir, "alice.md"),
      "- Preferred name/reference: Alice\n",
      "utf-8",
    );

    expect(resolveGuardianPersonaStrict()).toContain("Alice");
  });
});

// ── resolveUserSlug — background/scheduled guardian turns ──────────
//
// Background and scheduled turns carry a guardian trust context with no
// `requesterExternalUserId`. They must resolve the guardian's user file
// (parity with foreground guardian turns), not fall through to default.

describe("resolveUserSlug (guardian trust, no requester identity)", () => {
  test("guardian trust context without requesterExternalUserId resolves the guardian user file", () => {
    seedCadetGuardian("alice.md");

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
    };

    expect(resolveUserSlug(trustContext)).toBe("alice");
  });

  test("non-guardian trust context without requesterExternalUserId does not borrow the guardian persona", () => {
    seedCadetGuardian("alice.md");

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "trusted_contact",
    };

    expect(resolveUserSlug(trustContext)).toBeNull();
  });

  test("guardian identity from the verdict keys the guardian user-file info read", () => {
    // The verdict-bound guardian is looked up by its address, not by the
    // most-recently-verified channel guardian, so a different channel guardian
    // does not shadow the verdict's binding.
    seedCadetGuardian("wrong-guardian.md");
    mockContactsByAddress["telegram:guardian-tg"] = {
      userFile: "alice.md",
    };

    const trustContext: TrustContext = {
      sourceChannel: "telegram",
      trustClass: "guardian",
      guardianExternalUserId: "guardian-tg",
    };

    expect(resolveUserSlug(trustContext)).toBe("alice");
  });

  test("falls back to the channel guardian when the verdict carries no guardian identity", () => {
    seedCadetGuardian("alice.md");

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
    };

    expect(resolveUserSlug(trustContext)).toBe("alice");
  });
});

// ── resolveUserSlug — guardian turns WITH a requester identity ─────
//
// A foreground guardian turn (e.g. the local desktop app after hatch) carries
// both a `requesterExternalUserId` (the principal id) and a
// `guardianExternalUserId`. The requester lookup can find the guardian's own
// contact row whose `userFile` column is still null — the normal post-hatch
// state, since onboarding writes users/guardian.md on disk but not the column.
// That null must not strand the read on users/default.md: it has to fall
// through to the guardian file the onboarding profile was written to.

describe("resolveUserSlug (guardian trust WITH requester identity)", () => {
  test("null-userFile guardian contact falls through to the guardian file, not default", () => {
    // Guardian contact exists but has no explicit userFile (post-hatch state).
    seedCadetGuardian(null);
    // The requester principal id resolves to that same null-userFile contact.
    mockContactsByAddress["cadet:principal-123"] = { userFile: null };

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
      requesterExternalUserId: "principal-123",
      guardianExternalUserId: "cadet:self",
    };

    expect(resolveUserSlug(trustContext)).toBe("guardian");
  });

  test("an explicit requester userFile still wins over the guardian fallback", () => {
    seedCadetGuardian(null);
    mockContactsByAddress["cadet:principal-123"] = { userFile: "alice.md" };

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
      requesterExternalUserId: "principal-123",
      guardianExternalUserId: "cadet:self",
    };

    expect(resolveUserSlug(trustContext)).toBe("alice");
  });

  test("non-guardian turn with a null-userFile contact does not borrow the guardian persona", () => {
    seedCadetGuardian(null);
    mockContactsByAddress["cadet:principal-123"] = { userFile: null };

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "trusted_contact",
      requesterExternalUserId: "principal-123",
      guardianExternalUserId: "cadet:self",
    };

    expect(resolveUserSlug(trustContext)).toBeNull();
  });
});

// ── resolveUserSlug — guardian bound on a non-cadet channel ───────
//
// warmGuardianBindings warms both the channel-filtered and unfiltered cache
// keys, but a guardian may be bound only on a non-cadet channel (phone,
// Telegram). A guardian-class turn sourced elsewhere must still resolve that
// guardian instead of silently landing on users/default.md.

describe("resolveUserSlug (guardian bound on a non-cadet channel)", () => {
  test("falls back to the any-channel guardian when the source channel has none", () => {
    mockGuardianDeliveries = [
      { channelType: "telegram", address: "guardian-tg", status: "active" },
    ];
    mockContactsByAddress["telegram:guardian-tg"] = { userFile: "alice.md" };

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
    };

    expect(resolveUserSlug(trustContext)).toBe("alice");
  });

  test("any-channel guardian with no userFile resolves the guardian.md fallback", () => {
    mockGuardianDeliveries = [
      { channelType: "telegram", address: "guardian-tg", status: "active" },
    ];
    mockContactsByAddress["telegram:guardian-tg"] = { userFile: null };

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
    };

    expect(resolveUserSlug(trustContext)).toBe("guardian");
  });
});

// ── resolveUserSlug — cold cache then construction-time warm ───────
//
// The exact shape scheduled tasks and memory consolidation pass through
// resolveInitialSystemPrompt: guardian class, no requester identity, built in
// a worker process whose guardian-delivery cache starts cold.

describe("resolveUserSlug (cold cache, background shape)", () => {
  test("misses on a cold cache, resolves the guardian after the construction-time warm", async () => {
    pendingWarmDeliveries = [
      { channelType: "cadet", address: "cadet:self", status: "active" },
    ];
    mockContactsByAddress["cadet:cadet:self"] = { userFile: "alice.md" };

    const trustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
    };

    // Cold: the sync peek finds nothing and the slug falls back to default.
    expect(resolveUserSlug(trustContext)).toBeNull();

    // resolveInitialSystemPrompt warms guardian bindings for guardian-class
    // contexts before building; afterwards the same resolution succeeds.
    await getGuardianDelivery({ channelTypes: ["cadet"] });

    expect(resolveUserSlug(trustContext)).toBe("alice");
  });
});

// ── resolveUserName — guardian-preferred display name ──────────────
//
// The sweep job and v2 router address the user by name in their prompts. The
// name must come from the guardian's own persona file when one is resolvable,
// falling back to users/default.md.

describe("resolveUserName", () => {
  test("prefers the Name label from the guardian's own persona file over default.md", () => {
    seedCadetGuardian("alice.md");
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(join(usersDir, "alice.md"), "**Name:** Alice\n", "utf-8");
    writeFileSync(
      join(usersDir, "default.md"),
      "**Name:** Default User\n",
      "utf-8",
    );

    expect(resolveUserName(mockWorkspaceDir)).toBe("Alice");
  });

  test("reads the onboarding-written Preferred name bullet", () => {
    seedCadetGuardian("alice.md");
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(
      join(usersDir, "alice.md"),
      "# User Profile\n\n## Onboarding Context\n\n- **Preferred name:** Ali\n",
      "utf-8",
    );

    expect(resolveUserName(mockWorkspaceDir)).toBe("Ali");
  });

  test("reads the scaffold's filled Preferred name/reference line", () => {
    seedCadetGuardian("alice.md");
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(
      join(usersDir, "alice.md"),
      "- Preferred name/reference: Alice\n- Pronouns: she/her\n",
      "utf-8",
    );

    expect(resolveUserName(mockWorkspaceDir)).toBe("Alice");
  });

  test("an unfilled scaffold does not swallow the next line and falls back to default.md", () => {
    seedCadetGuardian("alice.md");
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    // The bare scaffold: every label present, every value unfilled.
    ensureGuardianPersonaFile("alice.md");
    writeFileSync(join(usersDir, "default.md"), "**Name:** Bob\n", "utf-8");

    expect(resolveUserName(mockWorkspaceDir)).toBe("Bob");
  });

  test("a declined_by_user sentinel is not used as a name", () => {
    seedCadetGuardian("alice.md");
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(
      join(usersDir, "alice.md"),
      "- Preferred name/reference: declined_by_user\n",
      "utf-8",
    );
    writeFileSync(join(usersDir, "default.md"), "**Name:** Bob\n", "utf-8");

    expect(resolveUserName(mockWorkspaceDir)).toBe("Bob");
  });

  test("falls back to default.md when no guardian resolves", () => {
    const usersDir = join(mockWorkspaceDir, "users");
    mkdirSync(usersDir, { recursive: true });
    writeFileSync(join(usersDir, "default.md"), "**Name:** Bob\n", "utf-8");

    expect(resolveUserName(mockWorkspaceDir)).toBe("Bob");
  });

  test("returns null when neither file yields a name", () => {
    expect(resolveUserName(mockWorkspaceDir)).toBeNull();
  });
});

function workspacePath(file: string): string {
  return join(mockWorkspaceDir, file);
}

describe("writeOnboardingSection", () => {
  test("writes section to guardian persona file when it exists", () => {
    seedCadetGuardian("alice.md");
    const guardianPath = workspacePath("users/alice.md");
    mkdirSync(workspacePath("users"), { recursive: true });
    writeFileSync(guardianPath, "# User Profile\n\n- **Name:** Alice\n");

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: ["builds code, apps, or tools", "plans and coordinates work"],
      dailyTools: ["GitHub", "Linear", "Slack"],
    });

    const content = readFileSync(guardianPath, "utf-8");
    expect(content).toContain("- **Name:** Alice");
    expect(content).toContain("## Onboarding Context");
    expect(content).toContain("- **Preferred name:** Alice");
    expect(content).toContain(
      "- **Common work:** builds code, apps, or tools; plans and coordinates work",
    );
    expect(content).toContain("- **Daily tools:** GitHub, Linear, Slack");
  });

  test("renders user-confirmed research findings as nested bullets", () => {
    seedCadetGuardian("alice.md");
    const guardianPath = workspacePath("users/alice.md");
    mkdirSync(workspacePath("users"), { recursive: true });
    writeFileSync(guardianPath, "# User Profile\n\n- **Name:** Alice\n");

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: [],
      dailyTools: [],
      researchFindings: [
        "Maintains a popular open-source charting library",
        "Climbs at Movement on Tuesdays",
      ],
    });

    const content = readFileSync(guardianPath, "utf-8");
    expect(content).toContain(
      "- **Research findings** (surfaced during onboarding, confirmed by the user):",
    );
    expect(content).toContain(
      "  - Maintains a popular open-source charting library",
    );
    expect(content).toContain("  - Climbs at Movement on Tuesdays");
  });

  test("falls back to users/default.md when guardian path is null", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};
    mkdirSync(workspacePath("users"), { recursive: true });
    writeFileSync(
      workspacePath("users/default.md"),
      "# User Profile\n\n- **Name:** Default User\n",
    );

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: [],
      dailyTools: ["Slack"],
    });

    const content = readFileSync(workspacePath("users/default.md"), "utf-8");
    expect(content).toContain("- **Name:** Default User");
    expect(content).toContain("## Onboarding Context");
    expect(content).toContain("- **Preferred name:** Alice");
    expect(content).toContain("- **Daily tools:** Slack");

    // USER.md should not be created
    expect(existsSync(workspacePath("USER.md"))).toBe(false);
  });

  test("falls back to USER.md when no users/ files exist", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: [],
      dailyTools: [],
    });

    expect(existsSync(workspacePath("USER.md"))).toBe(true);
    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).toContain("## Onboarding Context");
    expect(content).toContain("- **Preferred name:** Alice");
  });

  test("creates file with header + section when target doesn't exist", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: ["builds code, apps, or tools"],
      dailyTools: ["GitHub", "Linear", "Slack"],
    });

    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).toContain("# User Profile");
    expect(content).toContain("## Onboarding Context");
    expect(content).toContain("- **Preferred name:** Alice");
    expect(content).toContain("- **Common work:** builds code, apps, or tools");
    expect(content).toContain("- **Daily tools:** GitHub, Linear, Slack");
  });

  test("idempotent: calling twice produces the same file content", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};
    const normalized = {
      preferredName: "Alice",
      commonWork: ["builds code, apps, or tools"],
      dailyTools: ["GitHub", "Linear"],
    };

    writeOnboardingSection(normalized);
    const first = readFileSync(workspacePath("USER.md"), "utf-8");

    writeOnboardingSection(normalized);
    const second = readFileSync(workspacePath("USER.md"), "utf-8");

    expect(first).toBe(second);
  });

  test("replaces existing onboarding section with updated data", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: ["builds code, apps, or tools"],
      dailyTools: ["GitHub"],
    });

    writeOnboardingSection({
      preferredName: "Bob",
      commonWork: ["writes docs, emails, or content"],
      dailyTools: ["Notion", "Slack"],
    });

    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).toContain("- **Preferred name:** Bob");
    expect(content).toContain(
      "- **Common work:** writes docs, emails, or content",
    );
    expect(content).toContain("- **Daily tools:** Notion, Slack");
    // Old values should be gone
    expect(content).not.toContain("**Preferred name:** Alice");
    expect(content).not.toContain("GitHub");
  });

  test("preserves content outside the cloud section", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};
    writeFileSync(
      workspacePath("USER.md"),
      "# User Profile\n\n- **Name:** Alice\n- **Role:** Engineer\n",
    );

    writeOnboardingSection({
      preferredName: "Alice",
      commonWork: [],
      dailyTools: ["GitHub"],
    });

    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).toContain("- **Name:** Alice");
    expect(content).toContain("- **Role:** Engineer");
    expect(content).toContain("## Onboarding Context");
    expect(content).toContain("- **Daily tools:** GitHub");
  });

  test("omits empty fields", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};

    writeOnboardingSection({
      commonWork: [],
      dailyTools: [],
    });

    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).toContain("## Onboarding Context");
    expect(content).not.toContain("Preferred name");
    expect(content).not.toContain("Common work");
    expect(content).not.toContain("Daily tools");
  });

  test("omits preferredName when undefined", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};

    writeOnboardingSection({
      preferredName: undefined,
      commonWork: ["builds code, apps, or tools"],
      dailyTools: ["GitHub"],
    });

    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).not.toContain("Preferred name");
    expect(content).toContain("- **Common work:** builds code, apps, or tools");
    expect(content).toContain("- **Daily tools:** GitHub");
  });

  test("preserves content after onboarding section when followed by another heading", () => {
    mockGuardianDeliveries = [];
    mockContactsByAddress = {};
    writeFileSync(
      workspacePath("USER.md"),
      [
        "# User Profile",
        "",
        "- **Name:** Alice",
        "",
        "## Onboarding Context",
        "",
        "- **Preferred name:** Alice",
        "",
        "## Preferences",
        "",
        "- Likes dark mode",
        "",
      ].join("\n"),
    );

    writeOnboardingSection({
      preferredName: "Bob",
      commonWork: [],
      dailyTools: ["Slack"],
    });

    const content = readFileSync(workspacePath("USER.md"), "utf-8");
    expect(content).toContain("- **Preferred name:** Bob");
    expect(content).toContain("- **Daily tools:** Slack");
    expect(content).toContain("## Preferences");
    expect(content).toContain("- Likes dark mode");
    // Old preferred name should be gone from the onboarding section
    expect(content).not.toContain("**Preferred name:** Alice");
  });
});
