/**
 * Guard: the DEFAULT consolidation prompt must not leak flag-gated feature
 * content to installs that don't have the feature enabled.
 *
 * Why this exists: the consolidation prompt ships to every assistant with no
 * `memory.v2.consolidation_prompt_path` override, and it is processed without
 * any flag check at run time — so flag-gated instructions added to the shared
 * template reach the entire default population at their next consolidation.
 * That happened once: the memory-v3 `core-pages.md` curation step landed
 * inline and instructed v2-only installs to curate a file nothing on their
 * install reads, under premises ("kept in reach every turn", "the hot set")
 * that are false without the v3 lanes. This is the same leak class
 * `workspace-release-notes-feature-flag-guard.test.ts` blocks for UPDATES.md,
 * via a path that guard doesn't cover.
 *
 * The rule this enforces: flag-gated content enters the template only via a
 * `{{...}}` placeholder substituted by `renderConsolidationPrompt` under a
 * `ConsolidationPromptOptions` gate. When you add a gated section, register
 * it in GATED_SECTIONS below so the guard covers it.
 */
import { describe, expect, test } from "bun:test";

import { deleteMemoryPageTool } from "../../tools.js";
import {
  CONSOLIDATION_PROMPT_V3,
  CORE_PAGES_CONSOLIDATION_SECTION,
  renderBufferEntriesSection,
  renderConsolidationPrompt,
  renderDanglingLinksSection,
  renderParseFailuresSection,
} from "./consolidation.js";

/**
 * Every flag-gated section of the consolidation prompt, with a short
 * distinctive marker that would survive light rewording of the section body.
 * The guard asserts neither appears in the all-gates-off rendering.
 */
const GATED_SECTIONS: Array<{
  name: string;
  section: string;
  marker: string;
}> = [
  {
    name: "memory-v3 core-pages curation (gate: memory-v3-shadow|live)",
    section: CORE_PAGES_CONSOLIDATION_SECTION,
    marker: "core-pages",
  },
  {
    name: "buffer entries for this pass (gate: the job's pass selection)",
    section: renderBufferEntriesSection("- [Jan 1, 12:00 AM] example fact\n"),
    marker: "<buffer_entries>",
  },
  {
    name: "parse-failure repair step (gate: index-reported parse failures)",
    section: renderParseFailuresSection([
      { slug: "example-page", error: "example parse error", dropped: true },
    ]),
    marker: "repair unreadable pages",
  },
  {
    name: "dangling-link repair step (gate: index-reported dangling links)",
    section: renderDanglingLinksSection([
      { from: "example-page", to: "example-target", kind: "links" },
    ]),
    marker: "resolve dangling links",
  },
];

/** All `ConsolidationPromptOptions` gates forced off — the v2-only rendering. */
const ALL_GATES_OFF = {
  includeCorePagesSection: false,
  articleShape: "v2" as const,
  bufferEntries: "",
};

/**
 * Phrases distinctive to the v3 article-shape template. The all-gates-off
 * rendering must contain none of them — the v3 shape drops the `summary:`
 * field that v2 injection depends on, so leaking it to a v2 install corrupts
 * the corpus the install actually serves prompts from.
 */
const V3_SHAPE_MARKERS = [
  "The lead IS the card",
  "status: cc-draft",
  "kind: index",
];

describe("default consolidation prompt flag-gating guard", () => {
  const rendered = renderConsolidationPrompt("Jan 1, 12:00 AM", ALL_GATES_OFF);

  test("leaves no unsubstituted {{...}} placeholders", () => {
    // A placeholder added to the template but not wired into
    // renderConsolidationPrompt's substitutions would ship raw braces to
    // every default-prompt install.
    const residue = rendered.match(/\{\{[A-Z0-9_]+\}\}/g) ?? [];
    expect(
      residue,
      "Unsubstituted placeholder(s) in the default consolidation prompt — " +
        "wire them through renderConsolidationPrompt and gate them via " +
        "ConsolidationPromptOptions.",
    ).toEqual([]);
  });

  test("contains no flag-gated section content when all gates are off", () => {
    const violations: string[] = [];
    for (const { name, section, marker } of GATED_SECTIONS) {
      if (rendered.includes(section)) {
        violations.push(`${name}: full section text present`);
      }
      if (rendered.includes(marker)) {
        violations.push(`${name}: marker "${marker}" present`);
      }
    }

    const message = [
      "The default consolidation prompt reaches every install with no prompt",
      "override, regardless of feature flags. Flag-gated feature instructions",
      "must enter via a {{...}} placeholder substituted under a",
      "ConsolidationPromptOptions gate (see CORE_PAGES_PLACEHOLDER for the",
      "pattern) — never inline in CONSOLIDATION_PROMPT.",
      "",
      "Violations:",
      ...violations.map((violation) => `  - ${violation}`),
    ].join("\n");
    expect(violations, message).toEqual([]);
  });

  test("contains no v3 article-shape content when the shape gate is v2", () => {
    const violations = V3_SHAPE_MARKERS.filter((marker) =>
      rendered.includes(marker),
    );
    expect(
      violations,
      "The v2 (all-gates-off) rendering must not teach the v3 article shape — " +
        "v2 installs depend on `summary:` fragment pages. v3-shape content " +
        "belongs only in CONSOLIDATION_PROMPT_V3, selected via " +
        "options.articleShape.\nLeaked markers: " +
        violations.join(", "),
    ).toEqual([]);
  });

  test("the v3 rendering teaches the v3 shape and drops the v2 summary requirement", () => {
    const v3 = renderConsolidationPrompt("Jan 1, 12:00 AM", {
      includeCorePagesSection: true,
      bufferEntries: "",
      articleShape: "v3",
    });
    for (const marker of V3_SHAPE_MARKERS) {
      expect(v3).toContain(marker);
    }
    // The v3 shape must not instruct a required `summary:` field — its absence
    // is the wiki↔v2 coupling the deploy sequence is built around.
    expect(v3).not.toContain("The `summary` field is required");
    // §10 rides along under the live flag.
    expect(v3).toContain(CORE_PAGES_CONSOLIDATION_SECTION);
    // The raw template keeps all placeholders wired.
    expect(CONSOLIDATION_PROMPT_V3).toContain("{{CUTOFF}}");
    expect(CONSOLIDATION_PROMPT_V3).toContain("{{CORE_PAGES_SECTION}}");
    expect(v3.match(/\{\{[A-Z0-9_]+\}\}/g) ?? []).toEqual([]);
  });

  test("the core-pages section renders only when its own gate is on", () => {
    const on = renderConsolidationPrompt("Jan 1, 12:00 AM", {
      includeCorePagesSection: true,
      bufferEntries: "",
      articleShape: "v3",
    });
    expect(on).toContain(CORE_PAGES_CONSOLIDATION_SECTION);
    expect(on.match(/\{\{[A-Z0-9_]+\}\}/g) ?? []).toEqual([]);

    const off = renderConsolidationPrompt("Jan 1, 12:00 AM", {
      includeCorePagesSection: false,
      bufferEntries: "",
      articleShape: "v3",
    });
    expect(off).not.toContain(CORE_PAGES_CONSOLIDATION_SECTION);
    expect(off.match(/\{\{[A-Z0-9_]+\}\}/g) ?? []).toEqual([]);
  });
});

/**
 * The daily archive (`memory/archive/`) holds raw buffer entries only. Per-turn
 * injection reads concept pages and never the archive, and text a pass
 * composes or derives on a page is not in it. So nothing the consolidation
 * agent reads may present the archive as making removal safe: that framing
 * licenses deleting filed content that exists nowhere else.
 *
 * The check is sentence-level: no sentence may pair the archive with
 * reassurance that removing content loses nothing. A sentence warning that
 * removed text IS lost stays allowed.
 */
function archiveSafetyClaims(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .filter(
      (sentence) =>
        /archive/i.test(sentence) &&
        /don.t worry|no need to worry|never los|nothing is lost|won.t lose|safe to (?:delete|remove|cut|drop)/i.test(
          sentence,
        ),
    );
}

describe("the archive is never framed as making removal safe", () => {
  test("neither consolidation article shape makes the claim", () => {
    const v2 = renderConsolidationPrompt("May 1, 12:00 PM", {
      includeCorePagesSection: false,
      articleShape: "v2",
      bufferEntries: "",
    });
    // The over-long-sections step carries the one legitimate archive
    // sentence, so the v3 render includes it.
    const v3 = renderConsolidationPrompt("May 1, 12:00 PM", {
      includeCorePagesSection: true,
      articleShape: "v3",
      bufferEntries: "",
      overlongSections: {
        windowChars: 6000,
        sections: [{ slug: "journal", title: "", chars: 7200 }],
      },
    });

    expect(v3).toContain("the archive is a record");
    expect(archiveSafetyClaims(v2)).toEqual([]);
    expect(archiveSafetyClaims(v3)).toEqual([]);
  });

  test("a warning that removed text is lost is not the claim", () => {
    expect(
      archiveSafetyClaims(
        "Text you cut from a page is lost to retrieval: the archive does not bring it back.",
      ),
    ).toEqual([]);
  });

  test("the delete_memory_page description does not make the claim", () => {
    expect(archiveSafetyClaims(deleteMemoryPageTool.description)).toEqual([]);
  });
});
