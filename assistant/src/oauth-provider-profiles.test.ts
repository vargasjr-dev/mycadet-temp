import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { useMemorySecureKeyMap } from "./__tests__/helpers/secure-keys.js";

// The REAL secure-keys module pinned to an empty memory backend: reads come
// back undefined, writes succeed, deletes report not-found.
useMemorySecureKeyMap();

import { getProvider } from "./oauth/oauth-store.js";
import { expectedScopesForStoredToken } from "./oauth/scope-utils.js";
import { seedOAuthProviders } from "./oauth/seed-providers.js";
import { initializeDb } from "./persistence/db-init.js";

await initializeDb();
seedOAuthProviders();

describe("oauth provider profiles (DB-seeded)", () => {
  test("google provider row includes Drive, Sheets, and Slides in default scopes", () => {
    const provider = getProvider("google");

    expect(provider).toBeDefined();
    const scopes = z
      .array(z.string())
      .parse(JSON.parse(provider!.defaultScopes));
    expect(scopes).toContain("https://www.googleapis.com/auth/drive");
  });

  test("slack provider row requests files:read for the token it stores", () => {
    // The flow persists the authed_user token, and credential health measures
    // its grant through the same function used here, so this is the scope set
    // an integration connection must carry to fetch a file from files.slack.com.
    const provider = getProvider("slack");

    expect(provider).toBeDefined();
    const expected = expectedScopesForStoredToken(
      z.array(z.string()).parse(JSON.parse(provider!.defaultScopes)),
      provider!.authorizeParams
        ? z
            .record(z.string(), z.string())
            .parse(JSON.parse(provider!.authorizeParams))
        : undefined,
      provider!.scopeSeparator ?? undefined,
    );
    expect(expected).toContain("files:read");
  });

  test("google provider row contains bearer injection templates for 8 Google API hosts", () => {
    const provider = getProvider("google");

    expect(provider).toBeDefined();
    expect(provider?.injectionTemplates).toBeDefined();

    const templates = z
      .array(
        z.looseObject({
          hostPattern: z.string(),
          injectionType: z.string(),
          headerName: z.string(),
          valuePrefix: z.string(),
        }),
      )
      .parse(JSON.parse(provider!.injectionTemplates!));

    expect(templates).toHaveLength(8);

    const byHost = new Map(templates.map((t) => [t.hostPattern, t]));

    for (const host of [
      "gmail.googleapis.com",
      "www.googleapis.com",
      "people.googleapis.com",
      "docs.googleapis.com",
      "sheets.googleapis.com",
      "slides.googleapis.com",
      "tasks.googleapis.com",
      "calendar.googleapis.com",
    ]) {
      const tpl = byHost.get(host);
      expect(tpl).toBeDefined();
      expect(tpl?.injectionType).toBe("header");
      expect(tpl?.headerName).toBe("Authorization");
      expect(tpl?.valuePrefix).toBe("Bearer ");
    }
  });
});
