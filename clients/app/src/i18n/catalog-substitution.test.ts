import { describe, expect, test } from "bun:test";

import { initI18n } from "@app/i18n/i18n";
import { i18next } from "@app/i18n/instance";

// The catalogs are authored in ICU MessageFormat, so a placeholder must be
// single-braced; i18next-style `{{var}}` parses as nested ICU (or fails to
// parse at all) and renders raw. These cases pin the syntax on strings that
// shipped broken — the vellum migration consent screen showed literal
// `{{count}}`/`{{size}}` in production.
describe("catalog placeholders substitute", () => {
  test("vellum migration body renders count and size", async () => {
    await initI18n();
    const text = i18next.t("vellumMigration.body", {
      ns: "account",
      count: 2,
      size: "1.2 MB",
    });
    expect(text).toContain("2");
    expect(text).toContain("1.2 MB");
    expect(text).not.toContain("{{");
  });

  test("assistant health badge renders the detail", async () => {
    await initI18n();
    const text = i18next.t("assistantsPage.healthUnhealthy", {
      ns: "account",
      detail: "the runtime is unreachable",
    });
    expect(text).toContain("the runtime is unreachable");
    expect(text).not.toContain("{{");
  });
});
