import { beforeEach, describe, expect, test } from "bun:test";

import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import { usePersonaFile } from "../__tests__/helpers/persona-file.js";
import { getGuardianDelivery } from "../contacts/guardian-delivery-reader.js";
import { initializeDb } from "../persistence/db-init.js";
const setPersona = usePersonaFile("guardian.md");
useGuardianDeliveryRequests(() => [
  {
    channelType: "cadet",
    contactId: "guardian-contact",
    principalId: "test-user",
    address: "test-user",
    status: "active",
  },
]);
await initializeDb();
beforeEach(async () => {
  await getGuardianDelivery();
});
const {
  resolveUserReference,
  resolveUserPronouns,
  resolveGuardianName,
  DEFAULT_USER_REFERENCE,
} = await import("./user-reference.js");

describe("resolveUserReference", () => {
  beforeEach(() => {
    setPersona(null);
  });

  test('returns "my human" when no guardian persona exists', () => {
    setPersona(null);
    expect(resolveUserReference()).toBe("my human");
  });

  test('returns "my human" when preferred name field is empty', () => {
    setPersona(
      [
        "## Onboarding Snapshot",
        "",
        "- Preferred name/reference:",
        "- Goals:",
        "- Locale:",
      ].join("\n"),
    );
    expect(resolveUserReference()).toBe("my human");
  });

  test("returns the configured name when it is set", () => {
    setPersona(
      [
        "## Onboarding Snapshot",
        "",
        "- Preferred name/reference: John",
        "- Goals: ship fast",
        "- Locale: en-US",
      ].join("\n"),
    );
    expect(resolveUserReference()).toBe("John");
  });

  test("trims whitespace around the configured name", () => {
    setPersona("- Preferred name/reference:   Alice   \n");
    expect(resolveUserReference()).toBe("Alice");
  });
});

describe("resolveUserPronouns", () => {
  beforeEach(() => {
    setPersona(null);
  });

  test("returns null when no guardian persona exists", () => {
    setPersona(null);
    expect(resolveUserPronouns()).toBeNull();
  });

  test("returns pronouns from flat persona file (no Onboarding Snapshot)", () => {
    setPersona(
      [
        "# User Profile",
        "",
        "- Preferred name/reference: Alice",
        "- Pronouns: she/her",
        "- Locale: en-US",
      ].join("\n"),
    );
    expect(resolveUserPronouns()).toBe("she/her");
  });

  test("returns null when pronouns field is empty in flat format", () => {
    setPersona(
      [
        "# User Profile",
        "",
        "- Preferred name/reference: Alice",
        "- Pronouns:",
        "- Locale: en-US",
      ].join("\n"),
    );
    expect(resolveUserPronouns()).toBeNull();
  });

  test("returns pronouns from legacy Onboarding Snapshot section", () => {
    setPersona(
      ["## Onboarding Snapshot", "", "- Pronouns: they/them"].join("\n"),
    );
    expect(resolveUserPronouns()).toBe("they/them");
  });

  test("prefers pronouns above Onboarding Snapshot over inside it", () => {
    setPersona(
      [
        "Pronouns: he/him",
        "",
        "## Onboarding Snapshot",
        "",
        "- Pronouns: she/her",
      ].join("\n"),
    );
    expect(resolveUserPronouns()).toBe("he/him");
  });

  test("returns null for declined_by_user", () => {
    setPersona(
      [
        "- Preferred name/reference: Alice",
        "- Pronouns: declined_by_user",
      ].join("\n"),
    );
    expect(resolveUserPronouns()).toBeNull();
  });

  test("strips inferred: prefix", () => {
    setPersona(
      [
        "- Preferred name/reference: Alice",
        "- Pronouns: inferred: she/her",
      ].join("\n"),
    );
    expect(resolveUserPronouns()).toBe("she/her");
  });
});

describe("resolveGuardianName", () => {
  beforeEach(() => {
    setPersona(null);
  });

  test("returns persona name when present, ignoring guardianDisplayName", () => {
    setPersona(
      ["## Onboarding Snapshot", "", "- Preferred name/reference: John"].join(
        "\n",
      ),
    );
    expect(resolveGuardianName("Jane")).toBe("John");
  });

  test('returns "my human" when persona explicitly sets name to default value', () => {
    setPersona(
      [
        "## Onboarding Snapshot",
        "",
        "- Preferred name/reference: my human",
      ].join("\n"),
    );
    // The user's explicit choice must be respected even though it matches the default sentinel
    expect(resolveGuardianName("Jane")).toBe("my human");
  });

  test("falls back to guardianDisplayName when persona is empty", () => {
    setPersona(null);
    expect(resolveGuardianName("Jane")).toBe("Jane");
  });

  test("falls back to DEFAULT_USER_REFERENCE when both are empty", () => {
    setPersona(null);
    expect(resolveGuardianName()).toBe(DEFAULT_USER_REFERENCE);
    expect(resolveGuardianName(null)).toBe(DEFAULT_USER_REFERENCE);
    expect(resolveGuardianName("")).toBe(DEFAULT_USER_REFERENCE);
  });

  test("trims whitespace on guardianDisplayName fallback", () => {
    setPersona(null);
    expect(resolveGuardianName("  Jane  ")).toBe("Jane");
  });
});
